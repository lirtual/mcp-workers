import {validSessionLocator} from './session-entry.ts';
import {resolvePublishedSessionTiming} from './github-action-public-inputs.ts';
/** Shared physical Session facts; device and web admissions remain separate.
 * Called only by the named private Workflow WorkerEntrypoint.
 * Never an HTTP endpoint, public bearer check or independent GitHub OIDC engine.
 */
import {verifyPinnedGitHubActionIdentity} from './github-action-oidc-claim.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {actionForAttempt,isDynamicMainAction} from './github-action-main.ts';
import {inspectGitHubActionRun} from './github-action-run-inspection.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import {publishedGitHubActionStep,type Plan,type Step} from './plan.ts';
import {inspectSessionJobStart,resolveSessionDeadline} from './session-device-admission.ts';
import type {Env} from './store.ts';
import {readWorkflowGitHubExecutor,isCurrentWorkflowGitHubAction} from './workflow-github-executor.ts';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const DENY={allowed:false} as const;
export type SessionAdmission=typeof DENY | {
  allowed:true;attempt_id:string;github_run_id:number;github_run_attempt:number;
  expires_at:number;workflow_name:'windows'|'ubuntu';
};
export type WebSessionAdmission=typeof DENY | {
  allowed:true;attempt_id:string;github_run_id:number;github_run_attempt:number;
  expires_at:number;session_url:string;workflow_name:'code-server'|'chrome';
};
const DEVICE_PATHS=['.github/workflows/windows.yml','.github/workflows/ubuntu.yml'];
const WEB_PATHS=['.github/workflows/code-server.yml','.github/workflows/chrome.yml'];
type Row={
 fixed_key:string|null;
 attempt_id:string;run_id:string;step_id:string;state:string;session_state:string;
 capability_id:string;repository:string;repository_id:string;workflow_ref:string;
 ref:string;resolved_sha:string|null;candidate_run_id:number|null;candidate_run_attempt:number|null;
 owner_run_id:number|null;owner_run_attempt:number|null;
 plan:string;run_inputs:string;run_outcome:string;
 rca_duration_minutes:number|null;session_url:string|null;
};
type AdmissionServices={
 oidc:(env:Env,attemptId:string,jwt:string)=>Promise<boolean>;
 physical:(env:Env,attemptId:string)=>Promise<{state:string}>;
 jobStart:(action:ReviewedGitHubAction,runId:number,runAttempt:number,token:string)=>Promise<number|null>;
 approval:(approvals:Plan['github_action_approvals'],action:ReviewedGitHubAction)=>boolean;
};
const boundedHttp=(request:Request)=>fetch(new Request(request,{signal:AbortSignal.timeout(5_000)}));
const services:AdmissionServices={
 oidc:async(env,attemptId,jwt)=>{
   if(!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)return false;
   const verified=await verifyPinnedGitHubActionIdentity(env.DB,attemptId,jwt,
     env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE,undefined,{allowSettledReadyReplay:true});
   return verified?.action.type==='session' && verified.row.state==='claimed';
 },
 physical:async(env,attemptId)=>{
   if(!env.WORKFLOW_GITHUB_DISPATCH_TOKEN)return {state:'unknown'};
   return inspectPersistedGitHubActionAttempt(env.DB,attemptId,
     env.WORKFLOW_GITHUB_DISPATCH_TOKEN,
     (action,runId,runAttempt,token,ref)=>inspectGitHubActionRun(
       action,runId,runAttempt,token,ref,boundedHttp));
 },
 jobStart:inspectSessionJobStart,
 approval:isPublishedGitHubActionApproved,
};
const read=async(db:D1Database,attemptId:string)=>db.prepare(
  `SELECT a.attempt_id,a.run_id,a.step_id,a.state,a.capability_id,
    a.repository,a.repository_id,a.workflow_ref,a.ref,a.resolved_sha,
    a.candidate_run_id,a.candidate_run_attempt,a.owner_run_id,a.owner_run_attempt,
    s.state AS session_state,s.fixed_key,s.rca_duration_minutes,s.session_url,r.outcome AS run_outcome,
    r.inputs AS run_inputs,v.plan
   FROM step_attempts a JOIN runs r ON r.id=a.run_id
   JOIN workflow_versions v ON v.id=r.version_id
   JOIN session_executions s ON s.run_id=a.run_id AND s.step_id=a.step_id
   WHERE a.attempt_id=? AND a.capability_id='github.action' AND a.state='claimed'
    AND s.state='ready'
    AND a.owner_run_id=a.candidate_run_id
    AND a.owner_run_attempt=a.candidate_run_attempt
    AND a.owner_run_id IS NOT NULL AND a.owner_run_attempt IS NOT NULL
    AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c WHERE c.attempt_id=a.attempt_id)`)
 .bind(attemptId).first<Row>();

function reviewedAction(row:Row, approval:AdmissionServices['approval'],currentExecutor:unknown,paths:readonly string[]):
  {action:ReviewedGitHubAction;plan:Plan;step:Step;supplied:Record<string,unknown>}|null{
 try{
  const plan=JSON.parse(row.plan) as Plan;
  const supplied=JSON.parse(row.run_inputs) as Record<string,unknown>;
  if(!plan||plan.github_execution_approved!==true||!Array.isArray(plan.steps)||
    !supplied||typeof supplied!=='object'||Array.isArray(supplied))return null;
  const step=publishedGitHubActionStep(plan,row.step_id);
  if(!step||step.uses!=='github.run'||step.with?.capability!=='github.action')return null;
  const raw=step.with.action as (ReviewedGitHubAction & {inputs?:Record<string,unknown>;ref?:string})|undefined;
  if(!raw||raw.type!=='session'||!isCurrentWorkflowGitHubAction(readWorkflowGitHubExecutor(currentExecutor),raw)||
    !paths.includes(raw.workflowPath)||
    !raw.inputs||typeof raw.inputs!=='object'||Array.isArray(raw.inputs))return null;
  const action:ReviewedGitHubAction={
    repository:raw.repository,repositoryId:raw.repositoryId,workflowId:raw.workflowId,
    workflowPath:raw.workflowPath,commitSha:raw.commitSha,
    type:raw.type,contractDigest:raw.contractDigest,
  };
  // Approve the immutable published identity, then inspect the Attempt-frozen main SHA.
  const tagged=/^refs\/tags\/[A-Za-z0-9][A-Za-z0-9._/-]{0,190}$/.test(row.ref);
  const runtime=actionForAttempt(action,row.ref,plan.name,row.resolved_sha);
  if(!runtime||(!tagged&&!isDynamicMainAction(action,row.ref,plan.name)))return null;
  if(!approval(plan.github_action_approvals,action) ||
    row.repository!==action.repository||row.repository_id!==String(action.repositoryId)||
    row.ref!==raw.ref||row.workflow_ref!==action.repository+'/'+action.workflowPath+'@'+row.ref||
    row.ref.includes('..')||row.ref.includes('//'))return null;
  return {action:runtime,plan,step,supplied};
 }catch{return null;}
}

/** A successful result admits only ONE new action at this instant.
 * Cancellation committed before the FINAL D1 read necessarily denies.
 * In-flight actions already admitted before cancellation retain their receipts.
 */
async function decidePhysicalSession(
 env:Env,input:{attempt_id:unknown;oidc_jwt?:unknown},
 paths:readonly string[],overrides:Partial<AdmissionServices>,origin?:string,requireFixed=false,
):Promise<{row:Row;deadline:number;workflowPath:string}|null>{
 const deps={...services,...overrides};
 if(!env.DB||!env.WORKFLOW_GITHUB_DISPATCH_TOKEN||
    typeof input?.attempt_id!=='string'||!UUID.test(input.attempt_id)||
    (input.oidc_jwt!==undefined&&
      (typeof input.oidc_jwt!=='string'||input.oidc_jwt.length>8192)))return null;
 const attemptId=input.attempt_id;
 try{
  const row=await read(env.DB,attemptId);
  if(!row||row.session_state!=='ready'||row.state!=='claimed'||
     row.owner_run_id!==row.candidate_run_id||
     row.owner_run_attempt!==row.candidate_run_attempt||
     !row.candidate_run_id||!row.candidate_run_attempt)return null;
  const approved=reviewedAction(row,deps.approval,env.WORKFLOW_GITHUB_ACTION_IDENTITY,paths);
  if(!approved || (requireFixed && (!row.fixed_key || row.rca_duration_minutes===null)) || (origin!==undefined && (row.rca_duration_minutes===null ||
    (row.session_url!==origin && row.session_url!==origin+'/'))))return null;
  if(input.oidc_jwt!==undefined&&
     !await deps.oidc(env,attemptId,input.oidc_jwt))return null;
  const physical=await deps.physical(env,attemptId);
  if(physical.state!=='running')return null;
  const started=await deps.jobStart(approved.action,row.candidate_run_id,
    row.candidate_run_attempt,env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
  if(started===null)return null;
  const timing=await resolvePublishedSessionTiming(approved.plan,approved.step,approved.supplied);
  const deadline=resolveSessionDeadline(timing,started,row.rca_duration_minutes);
  if(deadline===null||deadline<=Date.now())return null;
  // Physical and admission reads are intentionally NOT cross-storage atomic;
  // this final D1 read is the logical cancellation admission fence.
  const current=await read(env.DB,attemptId);
  if(!current||current.state!=='claimed'||current.session_state!=='ready'||
     current.candidate_run_id!==row.candidate_run_id||
     current.candidate_run_attempt!==row.candidate_run_attempt||
     current.owner_run_id!==row.owner_run_id||
     current.owner_run_attempt!==row.owner_run_attempt||
     current.plan!==row.plan||current.run_inputs!==row.run_inputs||
     current.resolved_sha!==row.resolved_sha||
     current.rca_duration_minutes!==row.rca_duration_minutes||
     (requireFixed&&current.fixed_key!==row.fixed_key)||
     (origin!==undefined&&current.session_url!==row.session_url)||
     deadline<=Date.now())return null;
  return {row,deadline,workflowPath:approved.action.workflowPath};
 }catch{return null;}
}

/** Existing device grant admission stays Ubuntu/Windows only. */
export async function decideSessionAdmission(
 env:Env,input:{attempt_id:unknown;oidc_jwt?:unknown},overrides:Partial<AdmissionServices>={},
):Promise<SessionAdmission>{
 const result=await decidePhysicalSession(env,input,DEVICE_PATHS,overrides);
 if(!result)return DENY;
 const {row,deadline,workflowPath}=result;
 return {allowed:true,attempt_id:row.attempt_id,
   github_run_id:row.candidate_run_id!,github_run_attempt:row.candidate_run_attempt!,
   expires_at:deadline,workflow_name:workflowPath.endsWith('/windows.yml')?'windows':'ubuntu'};
}

/** Private browser admission: exact signed Chrome/code-server Ready origin.
 * Does not grant device rights or admit Ubuntu's on-demand GUI.
 */
export async function decideWebSessionAdmission(
 env:Env,input:{attempt_id:unknown;session_url:unknown},overrides:Partial<AdmissionServices>={},
):Promise<WebSessionAdmission>{
 if(!validSessionLocator(input?.session_url,env.SESSION_DOMAIN)||input.session_url.endsWith('/'))return DENY;
 const result=await decidePhysicalSession(env,{attempt_id:input.attempt_id},WEB_PATHS,overrides,input.session_url);
 if(!result||!validSessionLocator(input.session_url,env.SESSION_DOMAIN,result.workflowPath))return DENY;
 const {row,deadline}=result;
 return {allowed:true,attempt_id:row.attempt_id,
   github_run_id:row.candidate_run_id!,github_run_attempt:row.candidate_run_attempt!,
   expires_at:deadline,session_url:input.session_url,
   workflow_name:result.workflowPath.endsWith('/chrome.yml')?'chrome':'code-server'};
}

/** Physical parent of an RCA-owned on-demand GUI. This is NOT a locator
 * authorization: RCA must independently prove the current GUI generation and
 * exact origin on the authenticated Agent connection. Never admits a temporary
 * Ubuntu Session, Windows, or a different web Session.
 */
export async function decideUbuntuBrowserParent(
 env:Env,input:{attempt_id:unknown},overrides:Partial<AdmissionServices>={},
):Promise<SessionAdmission>{
 const result=await decidePhysicalSession(env,input,['.github/workflows/ubuntu.yml'],overrides,undefined,true);
 if(!result)return DENY;
 const {row,deadline}=result;
 return {allowed:true,attempt_id:row.attempt_id,github_run_id:row.candidate_run_id!,
   github_run_attempt:row.candidate_run_attempt!,expires_at:deadline,workflow_name:'ubuntu'};
}
