import {publicInputReference} from './workflow-parameters.ts';
import {hasPublicGitHubInputs,resolvePublicGitHubInputs} from './github-action-public-inputs.ts';
import type {WorkflowStep} from 'cloudflare:workers';
import type {Env} from './store.ts';
import type {Step} from './plan.ts';
import {isOpenListSession,openListResourceAdmission,openListResourceBlocksRun} from './github-action-openlist-resource.ts';
import {requestGitHubActionCancellation} from './github-action-cancel.ts';
import {registerAndDispatchGitHubAction} from './github-action-orchestration.ts';
import {reconcilePersistedGitHubActionAttempt} from './github-action-attempt-reconcile.ts';
import {inspectGitHubActionRun} from './github-action-run-inspection.ts';
import {verifyPinnedGitHubActionIdentity,type GithubActionKeys} from './github-action-oidc-claim.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import type {Plan} from './plan.ts';
import {resolveSessionActionInputs,CHROME_ACTION_PATH} from './github-action-inputs.ts';
import {isDynamicMainAction} from './github-action-main.ts';
import {readWorkflowGitHubExecutor,isCurrentWorkflowGitHubAction,isWellFormedWorkflowGitHubRepository} from './workflow-github-executor.ts';

import {WEB_SESSION_PATHS as WEB_PATHS,validSessionLocator} from './session-entry.ts';

type Db=Pick<D1Database,'prepare'>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const STEP=/^[A-Za-z][A-Za-z0-9_-]{0,63}$/;

// One in-flight physical Session per supported action type. The existing
// partial UNIQUE index and atomic slot INSERT enforce physical admission.
// Keep this separate from the Runner's Tailnet hostname choice.
const UBUNTU_PATH='.github/workflows/ubuntu.yml';
function isAdditionalUbuntuReader(path:string,inputs:Record<string,unknown>,allowBinding=false):boolean{
 if(path!==UBUNTU_PATH||inputs.session_mode!=='temporary')return false;
 const profile=inputs.profile_directory;
 return (typeof profile==='string'&&/^(?:Default|Profile [1-9][0-9]{0,8})(?![\s\S])/.test(profile))||
  (allowBinding&&publicInputReference(profile)!==null);
}
const SINGLETON_PATHS=new Set([...WEB_PATHS,
  '.github/workflows/ubuntu.yml','.github/workflows/windows.yml']);
function hasSingletonSessionKey(path:string,inputs:Record<string,unknown>):boolean{
 return !isAdditionalUbuntuReader(path,inputs,true)&&(inputs.session_mode==='fixed'||SINGLETON_PATHS.has(path));
}
/** Only a Published Plan containing a single physically singleton Session can
 * use a resource switch. Multiple Sessions remain independently operable. */
export function isSingletonSessionPlan(plan:Plan):boolean{
 if(!Array.isArray(plan.steps))return false;
 const sessions=plan.steps.filter(step=>step?.uses==='github.run'&&
   step.with?.capability==='github.action'&&
   (step.with.action as {type?:unknown}|undefined)?.type==='session');
 if(sessions.length!==1)return false;
 const action=sessions[0]!.with.action as {workflowPath?:unknown;inputs?:Record<string,unknown>};
 return typeof action.workflowPath==='string'&&!!action.inputs&&
   hasSingletonSessionKey(action.workflowPath,action.inputs);
}

// During cutover, an admitted old shared Profile writer still fences Ubuntu
// until its physical terminal state is verified. Never allocate a shared key.
function sessionKeys(repositoryId:number|string,path:string,inputs:Record<string,string>):
 [string|null,string|null,string|null,string|null]{
 if(isAdditionalUbuntuReader(path,inputs))return [null,null,null,null];
 const prefix=String(repositoryId)+':';
 const ubuntu=prefix+'.github/workflows/ubuntu.yml';
 if(path===CHROME_ACTION_PATH)return [prefix+path,null,null,ubuntu];
 if(path==='.github/workflows/ubuntu.yml')
  return [ubuntu,'session:shared',prefix+CHROME_ACTION_PATH+':shared',null];
 return [hasSingletonSessionKey(path,inputs)?prefix+path:null,null,null,null];
}
// Historical holders remain fenced until verified termination during cutover.
// The fourth key is checked only for independent Chrome during transition
// from the former combined key. A proven Ubuntu holder does not conflict;
// an old Chrome or unrecognized holder still fences the Chrome singleton.
const SESSION_HOLDER=`holder.state!='terminated' AND (
 holder.fixed_key IN (?,?,?) OR
 (holder.fixed_key=? AND NOT EXISTS (
  SELECT 1 FROM runs r JOIN workflow_versions v ON v.id=r.version_id
   JOIN json_each(v.plan,'$.steps') AS step
  WHERE r.id=holder.run_id AND json_extract(step.value,'$.id')=holder.step_id
   AND json_extract(step.value,'$.with.action.workflowPath')='.github/workflows/ubuntu.yml'
 ))
)`;
export type SessionReservation='reserved'|'existing'|'fixed_conflict'|'full'|'denied';
export type SessionRelease='released'|'already_released'|'held';

/**
 * Reserve one of four durable physical Session slots in a single SQL write.
 * Reservation never follows a callback, an ACK, or parent Workflow success.
 * It must happen before the corresponding physical Session dispatch.
 */
export async function reservePublishedSessionSlot(
 db:Db,runId:string,stepId:string,
):Promise<SessionReservation>{
 if(!UUID.test(runId)||!STEP.test(stepId))return 'denied';
 const source=await db.prepare(`SELECT r.outcome,r.inputs,v.plan
   FROM runs r JOIN workflow_versions v ON v.id=r.version_id WHERE r.id=?`)
  .bind(runId).first<{outcome:string;inputs:string;plan:string}>();
 if(!source||!['queued','running'].includes(source.outcome))return 'denied';
 let plan:Plan;
 try{plan=JSON.parse(source.plan) as Plan;}
 catch{return 'denied';}
 if(plan.github_execution_approved!==true||!Array.isArray(plan.steps))return 'denied';
 const step=plan.steps.find(x=>x.id===stepId);
 if(!step||step.uses!=='github.run'||step.with.capability!=='github.action')return 'denied';
 const raw=step.with.action as (ReviewedGitHubAction & {ref?:unknown;inputs?:unknown})|undefined;
 if(!raw||raw.type!=='session')return 'denied';
 const reviewed:ReviewedGitHubAction={
  repository:raw.repository,repositoryId:raw.repositoryId,workflowId:raw.workflowId,
  workflowPath:raw.workflowPath,commitSha:raw.commitSha,
  type:raw.type,contractDigest:raw.contractDigest,
 };
 if(!isPublishedGitHubActionApproved(plan.github_action_approvals,reviewed))return 'denied';
 let keys:ReturnType<typeof sessionKeys>;
 try{
  if(!raw.inputs||typeof raw.inputs!=='object'||Array.isArray(raw.inputs))return 'denied';
  const supplied=JSON.parse(source.inputs);
  if(!supplied||typeof supplied!=='object'||Array.isArray(supplied))return 'denied';
  const inputs=hasPublicGitHubInputs(plan,step)?await resolvePublicGitHubInputs(plan,step,supplied):resolveSessionActionInputs(raw.inputs as Record<string,unknown>,plan.inputs,supplied);
  if(inputs.session_mode!==undefined&&inputs.session_mode!=='fixed'&&inputs.session_mode!=='temporary')return 'denied';
  keys=sessionKeys(reviewed.repositoryId,reviewed.workflowPath,inputs);
 }catch{return 'denied';}
 const [fixedKey]=keys;
 const created=await db.prepare(`INSERT OR IGNORE INTO session_executions
   (run_id,step_id,slot,fixed_key,state,created_at,updated_at)
   SELECT ?,?,free.slot,?,'queued',?,? FROM (
     SELECT 1 AS slot UNION ALL SELECT 2 UNION ALL SELECT 3 UNION ALL SELECT 4
   ) AS free
   WHERE NOT EXISTS (
      SELECT 1 FROM session_executions AS active
      WHERE active.slot=free.slot AND active.state!='terminated'
   )
   AND NOT EXISTS (SELECT 1 FROM session_executions AS holder
    WHERE ${SESSION_HOLDER})
   AND EXISTS (SELECT 1 FROM runs WHERE id=? AND outcome IN ('queued','running') AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested')
   ORDER BY free.slot LIMIT 1`)
  .bind(runId,stepId,fixedKey,Date.now(),Date.now(),...keys,runId).run();
 if(created.meta.changes===1)return 'reserved';
 const prior=await db.prepare(`SELECT state FROM session_executions
   WHERE run_id=? AND step_id=?`)
  .bind(runId,stepId).first<{state:string}>();
 // Duplicate admission must never reserve a second slot; the original
 // reservation remains authoritative even when a transport reply is lost.
 if(prior)return prior.state==='terminated'?'denied':'existing';
 const owner=await db.prepare('SELECT error_code FROM runs WHERE id=?').bind(runId).first<{error_code:string|null}>();
 if(owner?.error_code==='cloudflare_action_cancel_requested')return 'denied';
 // The DB unique index, not this read, closes concurrent admissions.
 if(fixedKey!==null){
  const holder=await db.prepare(`SELECT 1 AS present FROM session_executions AS holder
   WHERE ${SESSION_HOLDER} LIMIT 1`)
   .bind(...keys).first<{present:number}>();
  if(holder)return 'fixed_conflict';
 }
 return 'full';
}

/**
 * Reclaim quota only after durable physical terminal evidence was already
 * verified and persisted by the exact Action Attempt reconciliation path.
 * A successful parent Workflow step, Ready or GitHub cancel ACK is insufficient.
 */
export async function releaseVerifiedSessionSlot(
 db:Db,runId:string,stepId:string,
):Promise<SessionRelease>{
 if(!UUID.test(runId)||!STEP.test(stepId))return 'held';
 const changed=await db.prepare(`UPDATE session_executions SET state='terminated',session_url=NULL,
   updated_at=? WHERE run_id=? AND step_id=? AND state!='terminated'
   AND EXISTS (
     SELECT 1 FROM step_attempts AS a
     WHERE a.run_id=session_executions.run_id
       AND a.step_id=session_executions.step_id
       AND a.capability_id='github.action'
       AND a.state IN ('succeeded','failed','cancelled')
       AND a.candidate_run_id IS NOT NULL AND a.candidate_run_attempt IS NOT NULL
       AND (
         (a.owner_run_id=a.candidate_run_id
           AND a.owner_run_attempt=a.candidate_run_attempt)
         OR (a.owner_run_id IS NULL AND a.owner_run_attempt IS NULL
           AND a.state IN ('failed','cancelled'))
       )
   )`).bind(Date.now(),runId,stepId).run();
 const prior=await db.prepare(`SELECT state FROM session_executions
   WHERE run_id=? AND step_id=?`).bind(runId,stepId)
  .first<{state:string}>();
 return changed.meta.changes===1?'released':prior?.state==='terminated'?'already_released':'held';
}

/** Recover a Session slot only if GitHub *definitively rejected* dispatch
 * and no physical Run was ever registered. A transport-unknown dispatch
 * cannot use this path, even if a GitHub Run is not yet visible.
 */
export async function releaseRejectedSessionSlot(
 db:Db,runId:string,stepId:string,
):Promise<boolean>{
 if(!UUID.test(runId)||!STEP.test(stepId))return false;
 const written=await db.prepare(`UPDATE session_executions
   SET state='terminated',updated_at=?
   WHERE run_id=? AND step_id=?
     AND state IN ('queued','starting')
     AND EXISTS (
       SELECT 1 FROM step_attempts AS a
       WHERE a.run_id=session_executions.run_id
         AND a.step_id=session_executions.step_id
         AND a.capability_id='github.action'
         AND a.state='rejected'
         AND a.candidate_run_id IS NULL
         AND a.candidate_run_attempt IS NULL
         AND a.owner_run_id IS NULL
         AND a.owner_run_attempt IS NULL
     )`).bind(Date.now(),runId,stepId).run();
 return written.meta.changes===1;
}

/** Recover a reservation interrupted BEFORE the durable Action Attempt INSERT.
 * Registration always persists the Attempt before any outbound GitHub POST.
 * Never reclaim when an Attempt exists, even dispatch_unknown or rejected,
 * and never reclaim an active parent that could still resume dispatch.
 */
export async function releaseNeverDispatchedSessionSlot(
 db:Db,runId:string,stepId:string,expiredBefore:number,
):Promise<boolean>{
 if(!UUID.test(runId)||!STEP.test(stepId)||
    !Number.isSafeInteger(expiredBefore)||expiredBefore<0)return false;
 const written=await db.prepare(`UPDATE session_executions
   SET state='terminated',updated_at=?
   WHERE run_id=? AND step_id=? AND state='queued'
     AND created_at<=?
     AND NOT EXISTS(
       SELECT 1 FROM step_attempts a
       WHERE a.run_id=session_executions.run_id
         AND a.step_id=session_executions.step_id
     )
     AND EXISTS(
       SELECT 1 FROM runs r WHERE r.id=session_executions.run_id
         AND (r.outcome IN ('succeeded','failed','indeterminate','cancelled')
           OR r.error_code='cloudflare_action_cancel_requested')
     )`).bind(Date.now(),runId,stepId,expiredBefore).run();
 return written.meta.changes===1;
}

export type SessionReadyResult='ready'|'already_ready'|'denied'|'physical_unconfirmed';
/**
 * OIDC-signed Ready: the already-claimed physical GitHub job must still be
 * running under the exact immutable published Session identity. Readback is
 * advisory proof of current liveness; the CAS and later terminal reconciliation
 * protect the persisted state against callbacks racing with cancellation.
 */
export async function recordSignedSessionReady(
 db:Db,attemptId:string,jwt:string,audience:string,token:string,
 keys?:GithubActionKeys,
 inspect:typeof inspectPersistedGitHubActionAttempt=inspectPersistedGitHubActionAttempt,
 sessionUrl?:string,sessionDurationMinutes?:number,sessionDeadlineAt?:number,sessionDomain?:string,
):Promise<SessionReadyResult>{
 const verified=await verifyPinnedGitHubActionIdentity(
   db,attemptId,jwt,audience,keys,{allowSettledReadyReplay:true});
 if(!verified||verified.action.type!=='session')return 'denied';
 if(sessionDurationMinutes!==undefined &&
    (!Number.isSafeInteger(sessionDurationMinutes)||sessionDurationMinutes<1||
     sessionDurationMinutes>300||!isWellFormedWorkflowGitHubRepository(verified.action.repository)||
     !['.github/workflows/windows.yml','.github/workflows/ubuntu.yml','.github/workflows/code-server.yml',
       '.github/workflows/chrome.yml'].includes(verified.action.workflowPath)))return 'denied';
 if(sessionUrl!==undefined &&
    (!isWellFormedWorkflowGitHubRepository(verified.action.repository)||
     !WEB_PATHS.has(verified.action.workflowPath)||
     !validSessionLocator(sessionUrl,sessionDomain,verified.action.workflowPath)))return 'denied';
 const {row}=verified;
 if(row.state!=='claimed'||row.owner_run_id!==row.candidate_run_id||
    row.owner_run_attempt!==row.candidate_run_attempt)return 'denied';
 const physical=await inspect(db,attemptId,token);
 if(physical.state!=='running')
  return physical.state==='unknown'||physical.state==='queued'
   ?'physical_unconfirmed':'denied';
 const updated=await db.prepare(`UPDATE session_executions
   SET state='ready',session_url=?,rca_duration_minutes=?,deadline_at=?,updated_at=?
   WHERE run_id=? AND step_id=? AND state IN ('queued','starting')
   AND EXISTS (
     SELECT 1 FROM step_attempts a
     WHERE a.attempt_id=? AND a.run_id=session_executions.run_id
       AND a.step_id=session_executions.step_id
       AND a.capability_id='github.action' AND a.state='claimed'
       AND a.candidate_run_id=? AND a.candidate_run_attempt=?
       AND a.owner_run_id=a.candidate_run_id
       AND a.owner_run_attempt=a.candidate_run_attempt
   ) AND NOT EXISTS (
     SELECT 1 FROM github_action_cancellations c
     WHERE c.attempt_id=?
   ) AND EXISTS (
     SELECT 1 FROM runs r WHERE r.id=session_executions.run_id
       AND r.outcome IN ('queued','running')
   )`).bind(sessionUrl??null,sessionDurationMinutes??null,
   Number.isSafeInteger(sessionDeadlineAt)&&(sessionDeadlineAt??0)>0?sessionDeadlineAt:null,Date.now(),row.run_id,row.step_id,attemptId,
   row.candidate_run_id,row.candidate_run_attempt,attemptId).run();
 if(updated.meta.changes===1)return 'ready';
 const state=await db.prepare(`SELECT state,session_url,rca_duration_minutes FROM session_executions
  WHERE run_id=? AND step_id=?`).bind(row.run_id,row.step_id)
  .first<{state:string;session_url:string|null;rca_duration_minutes:number|null}>();
 if(state?.state!=='ready'||state.session_url!==(sessionUrl??null)||
    state.rca_duration_minutes!==(sessionDurationMinutes??null))return 'denied';
 // HTTP 200 replay is only valid for the original healthy Ready, not after
 // a cancellation intent has been durably recorded but before 'stopping'.
 const cancelling=await db.prepare(`SELECT 1 AS present
   FROM github_action_cancellations WHERE attempt_id=?`)
   .bind(attemptId).first<{present:number}>();
 return cancelling?'denied':'already_ready';
}

type SessionOutcome={status:'succeeded'|'failed'|'indeterminate'|'skipped';error_code?:string;output?:unknown};
type Http=(request:Request)=>Promise<Response>;

/**
 * The Session step resolves on a *signed and physically verified* Ready,
 * not on GitHub job completion. D1 Session reservation continues occupying
 * one of four slots independently of the parent Workflow's business outcome.
 * Dispatch and wake waits are native, durable Cloudflare Workflow steps.
 *
 * This path is internally wired, but WorkflowService.start continues denying
 * Session admission until user cancellation and post-Ready physical recovery
 * are implemented and independently accepted.
 */
export async function runPublishedGitHubActionSession(
 env:Env,plan:Plan,stepPlan:Step,runId:string,step:WorkflowStep,
 http:Http=fetch,
):Promise<SessionOutcome>{
 const raw=stepPlan.with.action as (ReviewedGitHubAction & {
  ref?:unknown;inputs?:unknown;
 })|undefined;
 if(!raw||raw.type!=='session')
  return {status:'failed',error_code:'github_action_session_required'};
 const identity:ReviewedGitHubAction={
  repository:raw.repository,repositoryId:raw.repositoryId,
  workflowId:raw.workflowId,workflowPath:raw.workflowPath,
  commitSha:raw.commitSha,type:raw.type,contractDigest:raw.contractDigest,
 };
 if(plan.github_execution_approved!==true||
    !isPublishedGitHubActionApproved(plan.github_action_approvals,identity))
  return {status:'failed',error_code:'github_action_approval_missing'};
 const executorIdentity=readWorkflowGitHubExecutor(env.WORKFLOW_GITHUB_ACTION_IDENTITY);
 if(!isCurrentWorkflowGitHubAction(executorIdentity,identity))
  return {status:'failed',error_code:'github_action_executor_changed'};
 if(!env.GITHUB_DISPATCH_TOKEN||!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)
  return {status:'failed',error_code:'github_action_executor_not_configured'};
 if(typeof raw.ref!=='string'||!(
    raw.ref.startsWith('refs/tags/')||
    isDynamicMainAction(identity,raw.ref,plan.name))||
    !raw.inputs||typeof raw.inputs!=='object'||Array.isArray(raw.inputs))
  return {status:'failed',error_code:'github_action_invalid_publication'};
 const db=env.DB,token=env.GITHUB_DISPATCH_TOKEN;
 let inputs:Record<string,string>;
 try{
  const row=await db.prepare('SELECT inputs FROM runs WHERE id=?')
   .bind(runId).first<{inputs:string}>();
  if(!row)throw Error('missing_run_inputs');
  const supplied=JSON.parse(row.inputs) as Record<string,unknown>;
  if(!supplied||typeof supplied!=='object'||Array.isArray(supplied))
   throw Error('invalid_run_inputs');
  inputs=hasPublicGitHubInputs(plan,stepPlan)?await resolvePublicGitHubInputs(plan,stepPlan,supplied):resolveSessionActionInputs(raw.inputs as Record<string,unknown>,
    plan.inputs,supplied);
 }catch{
  return {status:'failed',error_code:'github_session_inputs_invalid'};
 }
 const dispatched=await step.do('github-session-dispatch-'+stepPlan.id,{
  retries:{limit:0,delay:'1 second'},timeout:'45 seconds',
 },async()=>{
  if(isOpenListSession(identity)){
   // Preserve the existing local singleton response, even if the remote
   // group is busy or its read is temporarily unavailable.
   const keys=sessionKeys(identity.repositoryId,identity.workflowPath,inputs);
   const holder=await db.prepare(`SELECT 1 AS present FROM session_executions AS holder
    WHERE ${SESSION_HOLDER} AND NOT (holder.run_id=? AND holder.step_id=?) LIMIT 1`)
    .bind(...keys,runId,stepPlan.id).first();
   if(holder)return {status:'fixed_conflict'} as const;
   const admission=await openListResourceAdmission(identity,token,http);
   if(admission==='busy')return {status:'resource_busy'} as const;
   if(admission==='unknown')return {status:'resource_unknown'} as const;
  }
  const slot=await reservePublishedSessionSlot(db,runId,stepPlan.id);
  if(slot==='full')return {status:'quota_full'} as const;
  if(slot==='fixed_conflict')return {status:'fixed_conflict'} as const;
  if(slot!=='reserved'&&slot!=='existing')return {status:'denied'} as const;
  const attemptId=crypto.randomUUID(),dispatchId=crypto.randomUUID();
  const ack=await registerAndDispatchGitHubAction(db,{
   runId,stepId:stepPlan.id,attemptId,dispatchId,action:identity,
   ref:raw.ref as string,token,inputs,executorIdentity,
  },http);
  return {attemptId,...ack};
 });
 if(dispatched.status==='resource_busy')
  return {status:'failed',error_code:'github_session_resource_busy'};
 if(dispatched.status==='resource_unknown')
  return {status:'indeterminate',error_code:'github_session_resource_unconfirmed'};
 if(dispatched.status==='quota_full')
  return {status:'failed',error_code:'github_session_capacity_exceeded'};
 if(dispatched.status==='fixed_conflict'){
  const keys=sessionKeys(identity.repositoryId,identity.workflowPath,inputs);
  const holder=await db.prepare(`SELECT run_id,step_id FROM session_executions AS holder
   WHERE ${SESSION_HOLDER} LIMIT 1`)
   .bind(...keys).first<{run_id:string;step_id:string}>();
  // No duplicate physical dispatch; expose the existing run for status lookup.
  return {status:'failed',error_code:'github_session_fixed_already_active',
   output:{existing_session:holder??null}};
 }
 if(dispatched.status==='denied'){
  const cancelled=await db.prepare(`SELECT 1 AS present FROM runs r
    WHERE r.id=? AND r.error_code='cloudflare_action_cancel_requested'
    AND NOT EXISTS(SELECT 1 FROM session_executions s WHERE s.run_id=r.id AND s.step_id=?)
    AND NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=r.id AND a.step_id=?)`)
    .bind(runId,stepPlan.id,stepPlan.id).first();
  return cancelled?{status:'skipped',error_code:'run_cancelled'}:
    {status:'failed',error_code:'github_session_admission_denied'};
 }
 if(dispatched.status==='rejected'){
  if(dispatched.error_code==='run_cancelled'){
   await releaseNeverDispatchedSessionSlot(db,runId,stepPlan.id,Date.now());
   return {status:'skipped',error_code:'run_cancelled'};
  }
  await releaseRejectedSessionSlot(db,runId,stepPlan.id);
  return {status:'failed',error_code:dispatched.error_code??'github_session_dispatch_rejected'};
 }
 if(dispatched.status!=='confirmed')
  return {status:'indeterminate',error_code:'github_session_dispatch_unknown'};
 const attemptId=dispatched.attemptId;
 await db.prepare(`UPDATE session_executions SET state='starting',updated_at=?
   WHERE run_id=? AND step_id=? AND state='queued'`)
  .bind(Date.now(),runId,stepPlan.id).run();

 let resourceCancellation=false;
 for(let i=0;i<30;i++){
  const snapshot=await db.prepare(`SELECT s.state,s.session_url,a.state AS attempt_state,
      a.candidate_run_id,a.candidate_run_attempt
    FROM session_executions s JOIN step_attempts a
    ON a.run_id=s.run_id AND a.step_id=s.step_id
    WHERE s.run_id=? AND s.step_id=? AND a.attempt_id=?`)
    .bind(runId,stepPlan.id,attemptId)
    .first<{state:string;attempt_state:string;session_url:string|null;
      candidate_run_id:number|null;candidate_run_attempt:number|null}>();
  if(snapshot?.state==='ready'&&snapshot.attempt_state==='claimed'){
   const kind=plan.github_dynamic_input_contracts?.[stepPlan.id]?.outputKind;
   const session={recorded_state:'ready'} as Record<string,unknown>;
   if(kind==='web'){
    if(!validSessionLocator(snapshot.session_url,env.SESSION_DOMAIN,identity.workflowPath))
      return {status:'indeterminate',error_code:'github_session_output_unverified'};
    session.session_url=new URL(snapshot.session_url).href;
   }else if(kind==='tailnet'){
    const candidate=snapshot.candidate_run_id,attempt=snapshot.candidate_run_attempt;
    const path=identity.workflowPath;
    const name=path==='.github/workflows/ubuntu.yml'?'session-ubuntu':
      path==='.github/workflows/windows.yml'?'session-windows':null;
    const mode=inputs.session_mode;
    if(!name||!Number.isSafeInteger(candidate)||!Number.isSafeInteger(attempt)||
       (candidate??0)<1||(attempt??0)<1||!['fixed','temporary'].includes(mode))
      return {status:'indeterminate',error_code:'github_session_output_unverified'};
    session.private_hostname=mode==='fixed'?name:'sa-'+candidate+'-a'+attempt;
    session.github_run_id=candidate;
   }
   return {status:'succeeded',output:{session}};
  }
  // A verified physical terminal may race the native Ready waiter.
  // Inspect the durable Attempt first: a terminated Session paired with a
  // *verified* failed/cancelled physical job is a definite pre-Ready failure,
  // not an unknown outcome that would unnecessarily block future releases.
  if(snapshot&&['succeeded','failed','cancelled'].includes(snapshot.attempt_state)){
   await releaseVerifiedSessionSlot(db,runId,stepPlan.id);
   return {status:'failed',error_code:resourceCancellation?'github_session_resource_busy':'github_session_ended_before_ready'};
  }
  // Cancellation intent fences Ready, but is not physical termination. Keep
  // reconciling a stopping Session within the existing bounded Ready window.
  if(!snapshot||snapshot.state==='terminated')
   return {status:'indeterminate',error_code:'github_session_no_ready'};
  if(isOpenListSession(identity)&&snapshot.attempt_state==='confirmed'&&
     snapshot.state!=='stopping'&&snapshot.candidate_run_id&&snapshot.candidate_run_attempt&&
     !resourceCancellation){
   const physicalRunId=snapshot.candidate_run_id,physicalRunAttempt=snapshot.candidate_run_attempt;
   const cancelled=await step.do('github-session-resource-check-'+stepPlan.id+'-'+i,{
    retries:{limit:0,delay:'1 second'},timeout:'45 seconds',
   },async()=>{
    if(!await openListResourceBlocksRun(identity,physicalRunId,token,http))return false;
    const result=await requestGitHubActionCancellation(db,runId,stepPlan.id,token,false,http,
     (database,id,credential)=>inspectPersistedGitHubActionAttempt(database,id,credential,
      (action,run,attempt,bearer,ref)=>inspectGitHubActionRun(action,run,attempt,bearer,ref,http)),
     Date.now,{attemptId,runId:physicalRunId,runAttempt:physicalRunAttempt});
    return result==='cancel_requested'||result==='cancel_unknown';
   });
   resourceCancellation=cancelled;
  }
  const physical=await step.do('github-session-check-'+stepPlan.id+'-'+i,{
   retries:{limit:0,delay:'1 second'},timeout:'45 seconds',
  },()=>reconcilePersistedGitHubActionAttempt(db,attemptId,token,
   (database,id,credential)=>inspectPersistedGitHubActionAttempt(database,id,credential,
    (action,run,attempt,bearer,ref)=>
     inspectGitHubActionRun(action,run,attempt,bearer,ref,http))));
  if(physical==='conflict')
   return {status:'indeterminate',error_code:'github_session_identity_conflict'};
  if(physical==='updated'||physical==='already_settled'){
   await releaseVerifiedSessionSlot(db,runId,stepPlan.id);
   return {status:'failed',error_code:resourceCancellation?'github_session_resource_busy':'github_session_ended_before_ready'};
  }
  try{
   await step.waitForEvent('github-session-wait-'+stepPlan.id+'-'+i,{
    type:'github-session-ready-'+stepPlan.id,timeout:'30 seconds',
   });
  }catch{
   // Read the durable record on timeout or lost wake; never re-dispatch.
  }
 }
 await db.prepare(`UPDATE session_executions SET state='uncertain',updated_at=?
   WHERE run_id=? AND step_id=? AND state IN ('queued','starting')`)
  .bind(Date.now(),runId,stepPlan.id).run();
 return {status:'indeterminate',error_code:'github_session_ready_unconfirmed'};
}
