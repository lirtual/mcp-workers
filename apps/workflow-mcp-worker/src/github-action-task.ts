import {encodeLiteralTaskInputs} from './github-action-inputs.ts';
import {taskOutputContract,checkedTaskOutput} from './github-action-task-output.ts';
import {hasPublicGitHubInputs,resolvePublicGitHubInputs,readGitHubTaskInputSources} from './github-action-public-inputs.ts';
import {WorkflowInputError} from './workflow-parameters.ts';
import type {WorkflowStep} from 'cloudflare:workers';
import {verifyPinnedGitHubActionIdentity,type GithubActionKeys} from './github-action-oidc-claim.ts';
import type {Env} from './store.ts';
import type {Plan,Step} from './plan.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import {registerAndDispatchGitHubAction} from './github-action-orchestration.ts';
import {reconcilePersistedGitHubActionAttempt} from './github-action-attempt-reconcile.ts';
import type {TerminalCasResult} from './github-action-terminal-cas.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {inspectGitHubActionRun} from './github-action-run-inspection.ts';
import {isDynamicMainAction} from './github-action-main.ts';
import {hasRetiredGitHubFileAction} from './github-file-retirement.ts';
import {readWorkflowGitHubExecutor,isCurrentWorkflowGitHubAction} from './workflow-github-executor.ts';
import {isActiveGitHubActionSource} from './github-action-discovery.ts';
import {openListTaskExecutionBudget,OPENLIST_TASK_QUEUE_MS,OPENLIST_TASK_QUEUE_POLL_MS,
 OPENLIST_TASK_EXECUTION_POLL_MS,OPENLIST_TASK_TERMINAL_GRACE_MS} from './github-action-openlist-resource.ts';
import {requestGitHubActionCancellation} from './github-action-cancel.ts';

type Outcome={status:'succeeded'|'failed'|'indeterminate'|'skipped';error_code?:string;output?:unknown};
type Http=(request:Request)=>Promise<Response>;
// Bounded wait includes GitHub queueing. A missing GitHub observation is NEVER
// a reason to re-dispatch, declare success, or issue an implicit cancellation.
const MAX_TASK_POLLS=420;

export async function runPublishedGitHubActionTask(
 env:Env,plan:Plan,stepPlan:Step,runId:string,step:WorkflowStep,
 http:Http=fetch,
 now:()=>number=Date.now,
):Promise<Outcome>{
 const raw=stepPlan.with.action as (ReviewedGitHubAction & {
  ref?:unknown;inputs?:unknown;
 })|undefined;
 if(hasRetiredGitHubFileAction(plan))return {status:'failed',error_code:'github_file_action_retired'};
 if(!raw||raw.type!=='task')return {status:'failed',error_code:'github_action_task_required'};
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
 if(!env.WORKFLOW_GITHUB_DISPATCH_TOKEN||!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)
  return {status:'failed',error_code:'github_action_executor_not_configured'};
 if(typeof raw.ref!=='string'||!(
    raw.ref.startsWith('refs/tags/')||
    isDynamicMainAction(identity,raw.ref,plan.name))||
    !raw.inputs||typeof raw.inputs!=='object'||Array.isArray(raw.inputs))
  return {status:'failed',error_code:'github_action_invalid_publication'};
 let inputs:Record<string,string>={};
 if(hasPublicGitHubInputs(plan,stepPlan)){
  try{
   const row=await env.DB.prepare('SELECT inputs FROM runs WHERE id=?')
     .bind(runId).first<{inputs:string}>();
   if(!row)return {status:'failed',error_code:'github_action_publication_missing'};
   inputs=await resolvePublicGitHubInputs(plan,stepPlan,JSON.parse(row.inputs),
     await readGitHubTaskInputSources(env.DB,runId,stepPlan));
  }catch(error){
   return error instanceof WorkflowInputError
     ?{status:'failed',error_code:error.code}
     :{status:'indeterminate',error_code:'github_action_input_snapshot_unconfirmed'};
  }
 }else{
  try{inputs=encodeLiteralTaskInputs(raw.inputs as Record<string,unknown>);}
  catch{return {status:'failed',error_code:'github_action_invalid_publication'};}
 }
 let contract:Awaited<ReturnType<typeof taskOutputContract>>;
 try{contract=await taskOutputContract(plan,stepPlan);}
 catch{return {status:'failed',error_code:'github_action_output_contract_changed'};}
 const db=env.DB,token=env.WORKFLOW_GITHUB_DISPATCH_TOKEN;
 const dispatched=await step.do('github-action-dispatch-'+stepPlan.id,{
  retries:{limit:0,delay:'1 second'},timeout:'45 seconds',
 },async()=>{
  if(!isDynamicMainAction(identity,raw.ref as string,plan.name)&&
     !await isActiveGitHubActionSource(identity,token,http))
   return {status:'source_missing' as const};
  const attemptId=crypto.randomUUID(),dispatchId=crypto.randomUUID();
  const ack=await registerAndDispatchGitHubAction(db,{
   runId,stepId:stepPlan.id,attemptId,dispatchId,
   action:identity,ref:raw.ref as string,token,inputs,executorIdentity,
  },http);
  return {attemptId,...ack};
 });
 if(dispatched.status==='source_missing')
  return {status:'failed',error_code:'github_action_source_not_available'};
 if(dispatched.status==='rejected')return dispatched.error_code==='run_cancelled'
  ?{status:'skipped',error_code:'run_cancelled'}
  :{status:'failed',error_code:dispatched.error_code??'github_action_dispatch_rejected'};
 if(dispatched.status!=='confirmed')return {status:'indeterminate',error_code:'github_action_dispatch_unknown'};
 const attemptId=dispatched.attemptId;
 const executionBudget=openListTaskExecutionBudget(identity);
 // A native retry repeats only observation of the original Attempt. It
 // does not allocate a new Workflow Step or repeat dispatch.
 const maxPolls=executionBudget===null?MAX_TASK_POLLS:
  Math.ceil(OPENLIST_TASK_QUEUE_MS/OPENLIST_TASK_QUEUE_POLL_MS)+
  Math.ceil((executionBudget+OPENLIST_TASK_TERMINAL_GRACE_MS)/OPENLIST_TASK_EXECUTION_POLL_MS)+4;
 type Observation=TerminalCasResult|'parent_terminal'|'queue_deadline'|'execution_deadline'|'check_unknown';
 const inspect=(database:Pick<D1Database,'prepare'>,id:string,credential:string)=>
  inspectPersistedGitHubActionAttempt(database,id,credential,
   (action,run,attempt,bearer,ref)=>inspectGitHubActionRun(action,run,attempt,bearer,ref,http));
 // Durable phase result identifies an automatic cancellation without
 // guessing its origin from a native cancelled conclusion or timestamp.
 const observe=async(phase:'normal'|'after-queue'|'expiry')=>{
  try{
   return await step.do('github-action-observe-'+stepPlan.id+'-'+phase,{
    retries:{limit:maxPolls-1,delay:({error})=>{
     const match=/^github_action_wait:(\d+)$/.exec(error.message);
     return match?Number(match[1]):60_000;
    }},timeout:'45 seconds',
   },async(ctx):Promise<Observation>=>{
    const snapshot=await db.prepare(`SELECT r.outcome AS parent_outcome,
      a.state AS attempt_state,a.created_at,a.updated_at
      FROM runs r JOIN step_attempts a ON a.run_id=r.id
      WHERE r.id=? AND a.attempt_id=? AND a.capability_id='github.action'`)
     .bind(runId,attemptId).first<{parent_outcome:string;attempt_state:string;created_at:number;updated_at:number}>();
    if(!snapshot)return 'conflict';
    if(!['queued','running'].includes(snapshot.parent_outcome)&&
       ['succeeded','failed','cancelled'].includes(snapshot.attempt_state))return 'parent_terminal';
    const reconciled=await reconcilePersistedGitHubActionAttempt(db,attemptId,token,inspect);
    if(reconciled!=='held')return reconciled;
    let delay=60_000;
    if(executionBudget!==null){
     // Re-read ownership AFTER inspection: Claim may have won meanwhile.
     const row=await db.prepare('SELECT state,created_at,updated_at FROM step_attempts WHERE attempt_id=?')
      .bind(attemptId).first<{state:string;created_at:number;updated_at:number}>();
     if(!row)return 'conflict';
     const queued=row.state==='confirmed';
     const deadline=queued?row.created_at+OPENLIST_TASK_QUEUE_MS:
      row.state==='claimed'?row.updated_at+executionBudget:null;
     if(deadline===null)return 'held';
     const limit=deadline+(phase==='expiry'?OPENLIST_TASK_TERMINAL_GRACE_MS:0);
     if(now()>=limit)return queued?'queue_deadline':'execution_deadline';
     delay=Math.max(1,Math.min(queued&&phase!=='expiry'?OPENLIST_TASK_QUEUE_POLL_MS:
      OPENLIST_TASK_EXECUTION_POLL_MS,limit-now()));
    }
    if(ctx.attempt>=maxPolls)return 'held';
    throw Error('github_action_wait:'+delay);
   });
  }catch{return 'check_unknown' as const;}
 };
 let state=await observe('normal');
 let queueExpired=false;
 for(const phase of ['queue','execution'] as const){
  if(state!==phase+'_deadline')continue;
  const expired=state;
  let cancellation;
  try{
   cancellation=await step.do('github-action-expire-'+stepPlan.id+'-'+phase,{
    retries:{limit:0,delay:'1 second'},timeout:'45 seconds',
   },async()=>{
    const row=await db.prepare('SELECT state,candidate_run_id,candidate_run_attempt FROM step_attempts WHERE attempt_id=?')
     .bind(attemptId).first<{state:string;candidate_run_id:number|null;candidate_run_attempt:number|null}>();
    if(!row)return {result:'physical_unconfirmed' as const,claimed:false};
    const result=expired==='queue_deadline'?
     row.candidate_run_id&&row.candidate_run_attempt?
      await requestGitHubActionCancellation(db,runId,stepPlan.id,token,false,http,inspect,now,
       {attemptId,runId:row.candidate_run_id,runAttempt:row.candidate_run_attempt}):
      'physical_unconfirmed' as const:
     await requestGitHubActionCancellation(db,runId,stepPlan.id,token,false,http,inspect,now);
    const after=await db.prepare('SELECT state FROM step_attempts WHERE attempt_id=?')
     .bind(attemptId).first<{state:string}>();
    return {result,claimed:after?.state==='claimed'};
   });
  }catch{return {status:'indeterminate',error_code:'github_action_native_check_unconfirmed'};}
  queueExpired=queueExpired||(expired==='queue_deadline'&&
   (cancellation.result==='cancel_requested'||cancellation.result==='cancel_unknown'));
  if(cancellation.result==='terminal_confirmed')state='already_settled';
  // A Claim that won before the queue fence retains its full execution
  // window and an independent execution expiry action.
  else state=await observe(phase==='queue'&&cancellation.claimed?'after-queue':'expiry');
 }
  if(state==='check_unknown')return {status:'indeterminate',error_code:'github_action_native_check_unconfirmed'};
  if(state==='queue_deadline')return {status:'indeterminate',error_code:'github_action_queue_expiry_unconfirmed'};
  if(state==='execution_deadline')return {status:'indeterminate',error_code:'github_action_execution_expiry_unconfirmed'};
  if(state==='parent_terminal')return {status:'indeterminate',error_code:'github_action_parent_not_active'};
  if(state==='conflict')return {status:'indeterminate',error_code:'github_action_identity_conflict'};
  if(state==='updated'||state==='already_settled'){
   const settled=await db.prepare(`SELECT a.state,r.outcome AS parent_outcome,
     EXISTS(SELECT 1 FROM github_action_cancellations c WHERE c.attempt_id=a.attempt_id) AS cancellation_requested
     FROM step_attempts a JOIN runs r ON r.id=a.run_id
     WHERE a.attempt_id=? AND a.capability_id='github.action'`)
     .bind(attemptId).first<{state:string;parent_outcome:string;cancellation_requested:number}>();
   if(!settled||!['queued','running'].includes(settled.parent_outcome))
    return {status:'indeterminate',error_code:'github_action_parent_not_active'};
   if(settled.state==='succeeded'){
    if(contract&&contract.outputKind!=='structured')return {status:'succeeded',output:null};
    // A signed JSON receipt is only business output. Native GitHub success
    // is still the sole positive Task termination evidence.
    try{
     const receipt=await db.prepare(`SELECT c.result_json FROM callback_receipts c
      JOIN step_attempts a ON a.attempt_id=c.attempt_id
      WHERE a.attempt_id=? AND a.capability_id='github.action'
        AND a.state='succeeded' AND c.outcome='succeeded'`)
      .bind(attemptId).first<{result_json:string}>();
     return checkedTaskOutput(contract,receipt?.result_json??null);
    }catch(error){
     // A failed D1 read cannot turn a physically successful Task into a proven business failure.
     if(contract)return {status:'indeterminate',error_code:'task_output_unconfirmed'};
     throw error;
    }
   }
   if(settled.state==='failed'||settled.state==='cancelled')
    return {status:'failed',error_code:settled.state==='cancelled'?
     (queueExpired?'github_action_queue_expired':executionBudget!==null&&!settled.cancellation_requested?'github_action_cancelled_reason_unknown':'github_action_cancelled'):'github_action_failed'};
   return {status:'indeterminate',error_code:'github_action_terminal_unconfirmed'};
  }
 return {status:'indeterminate',error_code:'github_action_terminal_unconfirmed'};
}

/** Store a small optional Task value, never a terminal conclusion. The
 * published source, exact physical Run, signed JWT and active Claim are all
 * revalidated before an immutable, bounded D1 receipt is inserted. A terminal
 * parent permits only a report from an already-claimed exact Task owner; this
 * records evidence without reviving the Run or authorizing further effects.
 * Reuses the existing authenticated callback storage; no new service or migration.
 */
export async function recordSignedGitHubActionTaskResult(
 db:Pick<D1Database,'prepare'>,attemptId:string,jwt:string,audience:string,
 result:Record<string,unknown>,keys?:GithubActionKeys,
):Promise<'recorded'|'already_recorded'|'denied'>{
 if(!result||typeof result!=='object'||Array.isArray(result))return 'denied';
 const incoming=JSON.stringify(result);
 if(new TextEncoder().encode(incoming).byteLength>4096)return 'denied';
 const verified=await verifyPinnedGitHubActionIdentity(db,attemptId,jwt,audience,keys,{allowTerminalTaskReport:true});
 if(!verified||verified.action.type!=='task')return 'denied';
 const {row}=verified;
 // A signed report from an already-owned OpenList Task is still business
 // evidence during normal timeout cancellation, never a new Claim.
 const retainOwnedReport=openListTaskExecutionBudget(verified.action)!==null;
 if(row.state!=='claimed'||row.owner_run_id!==row.candidate_run_id||
    row.owner_run_attempt!==row.candidate_run_attempt)return 'denied';
 // The retired encrypted-locator claim protocol cannot be revived by a
 // historical signed callback. Ordinary task output remains supported.
 if(['sealed_claim','drop_claim_v','claim_receipt_ref'].some(k=>Object.hasOwn(result,k)))
   return 'denied';
 const savedResult:Record<string,unknown>=result;
 const serialized=JSON.stringify(savedResult);
 const inserted=await db.prepare(`INSERT OR IGNORE INTO callback_receipts
  (callback_id,attempt_id,outcome,result_json,notification_delivered,created_at)
  SELECT ?,?,'succeeded',?,1,? WHERE EXISTS (
    SELECT 1 FROM step_attempts a JOIN runs r ON r.id=a.run_id
    WHERE a.attempt_id=? AND a.capability_id='github.action'
      AND a.state='claimed'
      AND a.candidate_run_id=? AND a.candidate_run_attempt=?
      AND a.owner_run_id=a.candidate_run_id
      AND a.owner_run_attempt=a.candidate_run_attempt
      AND r.outcome IN ('queued','running','succeeded','failed','cancelled','indeterminate')
      AND (r.outcome IN ('succeeded','failed','cancelled','indeterminate') OR ?=1
        OR NOT EXISTS(SELECT 1 FROM github_action_cancellations c
          WHERE c.attempt_id=a.attempt_id))
  )`).bind(crypto.randomUUID(),attemptId,serialized,Date.now(),attemptId,
    row.candidate_run_id,row.candidate_run_attempt,retainOwnedReport?1:0).run();
 const persisted=await db.prepare(`SELECT outcome,result_json FROM callback_receipts
   WHERE attempt_id=?`).bind(attemptId).first<{outcome:string;result_json:string}>();
 if(!persisted||persisted.outcome!=='succeeded'||persisted.result_json!==serialized)
  return 'denied';
 // UNIQUE(attempt_id) permits exactly one receipt. Return the INSERT
 // outcome only after verifying the persisted content: identical replays are
 // acknowledged without overwriting the original, conflicts fail closed.
 return inserted.meta.changes===1?'recorded':'already_recorded';
}
