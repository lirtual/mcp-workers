import {hasPublicGitHubInputs,resolvePublicGitHubInputs,readGitHubTaskInputSources} from './github-action-public-inputs.ts';
import {resolveSessionActionInputs} from './github-action-inputs.ts';
import type { ReviewedGitHubAction } from './github-action-review.ts';
import { dispatchReviewedGitHubAction } from './github-action-dispatch.ts';
import {isDynamicMainAction} from './github-action-main.ts';
import {hasRetiredGitHubFileAction} from './github-file-retirement.ts';
import {isCurrentWorkflowGitHubAction,type WorkflowGitHubExecutor} from './workflow-github-executor.ts';
import {resolveApprovedMainAction,mainPreflightErrorCode} from './github-action-main-preflight.ts';
import { recordGithubDispatchResult } from './github-claim.ts';
import type { DispatchOutcome } from './github-dispatch.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction as PublishedAction} from './github-action-review.ts';
import {publishedGitHubActionStep,publishedForeachTaskController,type Plan} from './plan.ts';
import {usesFrozenForeachTaskInputs,reviewedForeachTaskContract,frozenTaskInputDigest} from './github-action-foreach-inputs.ts';

type Db=Pick<D1Database,'prepare'>;
type Http=(request:Request)=>Promise<Response>;
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type RequestData={
  runId:string;stepId:string;attemptId:string;dispatchId:string;
  action:ReviewedGitHubAction;ref:string;token:string;inputs:Record<string,string>;
  executorIdentity:WorkflowGitHubExecutor|null;
};

/**
 * Internal orchestration only. Atomically registers a single logical attempt
 * before making the one outbound dispatch. Neither a duplicate nor an
 * uncertain outcome can automatically issue another POST.
 *
 * The caller must obtain action/ref/inputs from the approved published plan,
 * never from a new client request. Runtime execution remains disabled until
 * verified Action OIDC Claim and terminal recovery are integrated.
 */
export async function registerAndDispatchGitHubAction(
 db:Db,data:RequestData,http:Http=fetch,
):Promise<DispatchOutcome>{
 if(!isCurrentWorkflowGitHubAction(data.executorIdentity,data.action))
   throw Error('github_action_executor_changed');
 if(!UUID.test(data.attemptId)||!UUID.test(data.dispatchId)||
    !UUID.test(data.runId)||!/^[a-zA-Z0-9_-]{1,64}$/.test(data.stepId)||
    !Number.isSafeInteger(data.action.repositoryId)||data.action.repositoryId<=0||
    !(/^refs\/tags\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,190}$/.test(data.ref)||
      isDynamicMainAction(data.action,data.ref))||
    data.ref.includes('..')||data.ref.includes('//')||
    !data.action.workflowPath.startsWith('.github/workflows/')||
    !/^[a-z0-9_-]+\.ya?ml$/.test(data.action.workflowPath.slice('.github/workflows/'.length)))
   throw Error('github_action_registration_invalid');
 // A private caller cannot create dispatch authority merely by supplying
 // an Action object. Bind this attempt to its already-published immutable
 // Workflow version, exact Step, and exact reviewed Action grant.
 const origin=await db.prepare(`SELECT r.outcome,r.inputs,v.plan
   FROM runs r JOIN workflow_versions v ON v.id=r.version_id
   WHERE r.id=?`).bind(data.runId).first<{outcome:string;inputs:string;plan:string}>();
 if(!origin||!['queued','running'].includes(origin.outcome))
  throw Error('github_action_publication_missing');
 let plan:Plan;
 try{plan=JSON.parse(origin.plan) as Plan;}
 catch{throw Error('github_action_publication_missing');}
 if(hasRetiredGitHubFileAction(plan))throw Error('github_file_action_retired');
 if(plan.github_execution_approved!==true||!Array.isArray(plan.steps))
  throw Error('github_action_publication_missing');
 const step=publishedGitHubActionStep(plan,data.stepId);
 if(!step||step.uses!=='github.run'||step.with?.capability!=='github.action')
  throw Error('github_action_publication_missing');
 const raw=step.with.action as (PublishedAction & {inputs?:unknown;ref?:string})|undefined;
 if(!raw)throw Error('github_action_publication_missing');
 const identity:PublishedAction={
  repository:raw.repository,repositoryId:raw.repositoryId,
  workflowId:raw.workflowId,workflowPath:raw.workflowPath,
  commitSha:raw.commitSha,type:raw.type,contractDigest:raw.contractDigest,
 };
 const pinned=raw.inputs;
 if(raw.ref!==data.ref || !pinned || typeof pinned!=='object'||Array.isArray(pinned))
  throw Error('github_action_publication_missing');
 // For dynamic Foreach, the complete evaluated input map is frozen in the
 // native snapshot and its digest is written to D1 before an Attempt/POST.
 // The original source expression and approved Action identity stay immutable.
 const controller=publishedForeachTaskController(plan,data.stepId);
 if(controller&&usesFrozenForeachTaskInputs(controller)){
  await reviewedForeachTaskContract(plan,controller);
  const digest=await frozenTaskInputDigest(data.inputs);
  const snapshot=await db.prepare(`SELECT status,output FROM run_steps
    WHERE run_id=? AND step_id=?`).bind(data.runId,data.stepId)
    .first<{status:string;output:string|null}>();
  if(snapshot?.status!=='running'||
     snapshot.output!==JSON.stringify({input_sha256:digest}))
   throw Error('github_action_input_snapshot_mismatch');
 }else{
  // Legacy literal-input paths must still match their immutable Plan values
  // byte-for-byte; an external caller cannot choose an arbitrary input map.
  let expectedInputs:Record<string,string>;
  if(hasPublicGitHubInputs(plan,step)){
   expectedInputs=await resolvePublicGitHubInputs(plan,step,JSON.parse(origin.inputs),
     await readGitHubTaskInputSources(db,data.runId,step));
  }else if(raw.type==='session'){
   let supplied:Record<string,unknown>;
   try{supplied=JSON.parse(origin.inputs) as Record<string,unknown>;}
   catch{throw Error('github_action_publication_missing');}
   if(!supplied||typeof supplied!=='object'||Array.isArray(supplied))
    throw Error('github_action_publication_missing');
   expectedInputs=resolveSessionActionInputs(pinned as Record<string,unknown>,
     plan.inputs,supplied);
  }else{
   expectedInputs=Object.fromEntries(Object.entries(pinned as Record<string,unknown>).map(([key,value])=>{
    if(typeof value!=='string'&&typeof value!=='boolean'&&
       (typeof value!=='number'||!Number.isFinite(value)))
     throw Error('github_action_publication_missing');
    return [key,String(value)];
   }));
  }
  if(Object.keys(expectedInputs).length!==Object.keys(data.inputs).length||
     Object.entries(expectedInputs).some(([key,value])=>data.inputs[key]!==value))
   throw Error('github_action_publication_missing');
 }
 if(!isPublishedGitHubActionApproved(plan.github_action_approvals,identity)||
    !isPublishedGitHubActionApproved([identity],data.action))
  throw Error('github_action_publication_missing');
 const moving=data.ref==='refs/heads/main';
 if(moving&&!isDynamicMainAction(identity,data.ref,plan.name))
  throw Error('github_action_publication_missing');
 // Freeze the selected SHA before any physical dispatch.
 let runtimeAction=identity;
 let preflightError:string|undefined;
 if(moving){
  try{runtimeAction=await resolveApprovedMainAction(identity,data.token,data.executorIdentity!,http);}
  catch(error){preflightError=mainPreflightErrorCode(error);}
 }
 const saved=await db.prepare(`INSERT OR IGNORE INTO step_attempts
 (attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,
 repository_id,workflow_ref,ref,resolved_sha,created_at,updated_at)
 SELECT ?,?,?, 'github.action',?,'created',?,?,?,?,?,?,?
 WHERE EXISTS(SELECT 1 FROM runs WHERE id=? AND outcome IN ('queued','running') AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested')`)
  .bind(data.attemptId,data.runId,data.stepId,data.dispatchId,
   data.action.repository,String(data.action.repositoryId),
   data.action.repository+'/'+data.action.workflowPath+'@'+data.ref,
   data.ref,moving&&!preflightError?runtimeAction.commitSha:null,
   Date.now(),Date.now(),data.runId).run();
 if(saved.meta.changes!==1){
  const cancelled=await db.prepare(`SELECT 1 AS present FROM runs r WHERE r.id=?
    AND r.error_code='cloudflare_action_cancel_requested'
    AND NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=r.id AND a.step_id=?)`)
   .bind(data.runId,data.stepId).first();
  if(cancelled)return {status:'rejected',httpStatus:422,reason:'policy',error_code:'run_cancelled'};
  throw Error('github_action_attempt_not_registered');
 }
 let outcome:DispatchOutcome;
 if(preflightError){
  // This is definite pre-dispatch denial, not an Unknown POST outcome.
  outcome={status:'rejected',httpStatus:422,reason:'policy',error_code:preflightError};
 }else try{
  outcome=await dispatchReviewedGitHubAction(runtimeAction,data.ref,data.token,
   {attemptId:data.attemptId,dispatchId:data.dispatchId},data.inputs,http);
 }catch(error){
  // GitHub explicitly resolved this tag to a different SHA before any POST.
  // This is a definitive policy rejection, not an ambiguous dispatch ACK.
  // An unavailable ref lookup remains uncertain and is never retried.
  outcome=error instanceof Error&&error.message==='github_action_ref_mismatch'
   ?{status:'rejected',httpStatus:422,reason:'policy'}
   :{status:'dispatch_unknown'};
 }
 // Synthetic preflight denials are not HTTP responses. Correlate actual
 // GitHub rejection evidence with the existing durable Attempt; never log raw bodies.
 if(outcome.status==='rejected'&&outcome.reason!=='policy')
  console.warn('workflow_github_dispatch_rejected',JSON.stringify({run_id:data.runId,
   step_id:data.stepId,attempt_id:data.attemptId,http_status:outcome.httpStatus,
   reason:outcome.reason,...(outcome.request_id?{request_id:outcome.request_id}:{})}));
 const persisted=await recordGithubDispatchResult(db,data.attemptId,outcome);
 if(!persisted)throw Error('github_action_dispatch_result_unconfirmed');
 return outcome;
}
