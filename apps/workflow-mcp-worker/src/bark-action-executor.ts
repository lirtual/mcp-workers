import {dispatchReviewedJsonAction,type JsonActionResult} from './generic-action-executor.ts';
import {validSessionLocator} from './session-entry.ts';
import {evaluateCloudflareInput} from './cloudflare-public-inputs.ts';
import type {Env} from './store.ts';
import {type Plan,type Step} from './plan.ts';
import {reviewedActionDeployment,canonical,cloudflareActionManifest,TRUSTED_BARK_SESSION_WORKFLOW_PATHS} from './cloudflare-action-contract.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {isDynamicMainAction} from './github-action-main.ts';
import {isWellFormedWorkflowGitHubRepository,isCurrentWorkflowGitHubAction,readWorkflowGitHubExecutor} from './workflow-github-executor.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';

/** Stateless Bark: the existing D1 reservation is the only send admission.
 * A prior reservation can never trigger another RPC; without receipts it is unknown.
 */
// The approved Plan and persisted physical Attempt establish the precise
// workflow ID. Only these existing business paths may carry signed receipts.
const NOTIFICATION_PATHS=new Set([
 '.github/workflows/chrome.yml',
 '.github/workflows/openlist.yml',
 '.github/workflows/ubuntu.yml',
 '.github/workflows/windows.yml',
 '.github/workflows/code-server.yml',
]);
const trustedNotificationIdentity=(pinned:unknown,plan:Plan):boolean=>{
 if(!pinned||typeof pinned!=='object'||Array.isArray(pinned))return false;
 const action=pinned as ReviewedGitHubAction;
 return isWellFormedWorkflowGitHubRepository(action.repository)&&
   Number.isSafeInteger(action.repositoryId)&&action.repositoryId>0&&
   Number.isSafeInteger(action.workflowId)&&action.workflowId>0&&
   NOTIFICATION_PATHS.has(action.workflowPath)&&
   isPublishedGitHubActionApproved(plan.github_action_approvals,{
     repository:action.repository,repositoryId:action.repositoryId,
     workflowId:action.workflowId,workflowPath:action.workflowPath,
     commitSha:action.commitSha,type:action.type,contractDigest:action.contractDigest,
   });
};
type Result={status:'succeeded'|'failed'|'indeterminate'|'skipped';error_code?:string;output?:{status:string}};
const deny=(error_code:string):Result=>({status:'failed',error_code});
const unknown=(error_code='bark_outcome_unknown'):Result=>({status:'indeterminate',error_code});
function normalize(value:unknown){
 if(typeof value==='string')return value;
 if(value===null||typeof value!=='object')throw Error('invalid_bark_content');
 return JSON.stringify(canonical(value));
}
export function checkedBarkNotification(values:Record<string,unknown>,schema:{properties:Record<string,unknown>}){
 if(typeof values.body!=='string')values.body=normalize(values.body);
 if(Object.keys(values).some(k=>!Object.hasOwn(schema.properties,k)))
  throw Error('invalid_bark_notification');
 // Pre-dispatch cap; Provider repeats strict field and transport validation.
 if(new TextEncoder().encode(JSON.stringify(values)).byteLength>2900)
  throw Error('invalid_bark_notification');
 return values;
}
export async function runBarkAction(env:Env,plan:Plan,action:Step,runId:string,
 ctx?:{inputs:Record<string,unknown>;steps:Record<string,{status:string;output?:unknown}>},
 inspect:typeof inspectPersistedGitHubActionAttempt=inspectPersistedGitHubActionAttempt):Promise<JsonActionResult>{
 const provider=env.ACTIONS;
 const manifest=await cloudflareActionManifest('bark');
 const grant=plan.cloudflare_action_approvals?.find(g=>g.executor==='cloudflare'&&
  g.provider==='bark'&&g.action===manifest.action&&
  g.contract_digest===manifest.contract_digest);
 if(plan.cloudflare_execution_approved!==true||action.uses!=='action.run'||
  action.with.executor!=='cloudflare'||action.with.provider!=='bark'||
  action.with.action!==manifest.action)return deny('cloudflare_action_approval_required');
 const db=env.DB;
 const existing=()=>db.prepare(`SELECT invocation_id,source_attempt_id,input_digest,
    binding_generation,contract_digest,deployment_id
    FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?`)
    .bind(runId,action.id).first<{invocation_id:string;source_attempt_id:string;
      binding_generation:number;input_digest:string;contract_digest:string;deployment_id:string}>();
 try{
  const prior=await existing();
  if(prior){
   // Historical identity comes from immutable original grant, never current deployment.
   const approved=plan.cloudflare_action_approvals?.some(g=>g.executor==='cloudflare'&&
     g.provider==='bark'&&g.action==='bark.send_notification'&&
     g.contract_digest===prior.contract_digest&&g.deployment_id===prior.deployment_id);
   return unknown(approved&&prior.binding_generation===0?'bark_receipt_unavailable':'cloudflare_invocation_conflict');
  }
  if(!grant||action.with.contract_digest!==manifest.contract_digest)
   return deny('cloudflare_action_approval_required');
  if(!provider)return deny('cloudflare_provider_not_configured');
  // Grant's original deployment_id remains immutable audit evidence, not a new-send pin.
  // Optional reviewed Session: resolve its signed Ready URL from D1,
  // not from a caller-supplied URL or an undeclared Step output.
  const sourceId=(action.with.input as {session_step_id?:unknown}|undefined)?.session_step_id;
  // Historical Download notifications remain readable, not executable.
  if(Object.hasOwn(action.with.input as object,'download_step_id'))return deny('download_notification_retired');
  let ready:{attempt_id:string;session_url:string|null;repository:string;workflow_ref:string;
    candidate_run_id:number|null;candidate_run_attempt:number|null}|undefined;
  let tailnet:{hostname:string;githubRunId:number}|undefined;
  let codeServerReady=false;
  let trustedWorkflowRef:string|undefined;
  if(sourceId!==undefined){
   const source=plan.steps.find(x=>x.id===sourceId);
   const pinned=source?.with.action as {repository?:unknown;repositoryId?:unknown;
     workflowId?:unknown;workflowPath?:unknown;type?:unknown;ref?:unknown;commitSha?:unknown;inputs?:unknown}|undefined;
   if(!isCurrentWorkflowGitHubAction(readWorkflowGitHubExecutor(env.WORKFLOW_GITHUB_ACTION_IDENTITY),pinned as {repository:unknown;repositoryId:unknown}|undefined))
     return deny('github_action_executor_changed');
   // Keep immutable Tag grants, and allow only the five existing reviewed
   // main-branch identities. Bark's trusted path list further limits this to
   // Chrome; the physical Attempt inspector verifies the frozen main SHA.
   const trustedRef=typeof pinned?.ref==='string'&&
     (/^refs\/tags\/[A-Za-z0-9][A-Za-z0-9._/-]*$/.test(pinned.ref)||
      (typeof pinned.workflowPath==='string'&&
       isDynamicMainAction(pinned as Parameters<typeof isDynamicMainAction>[0],pinned.ref,plan.name)&&
       typeof pinned.commitSha==='string'&&/^[a-f0-9]{40}$/.test(pinned.commitSha)));
   if(typeof sourceId!=='string'||!action.needs.includes(sourceId)||
      source?.uses!=='github.run'||!isWellFormedWorkflowGitHubRepository(pinned?.repository)||
      (pinned?.ref==='refs/heads/main'&&(!trustedNotificationIdentity(pinned,plan)||
       plan.name!==String(pinned.workflowPath).split('/').at(-1)?.replace(/\.ya?ml$/,'')))||
      (typeof pinned.workflowPath!=='string'||!TRUSTED_BARK_SESSION_WORKFLOW_PATHS.has(pinned.workflowPath))||pinned.type!=='session'||
      !trustedRef)
    return deny('untrusted_session_reference');
   const cli=pinned.workflowPath==='.github/workflows/ubuntu.yml'||
     pinned.workflowPath==='.github/workflows/windows.yml';
   const webCode=pinned.workflowPath==='.github/workflows/code-server.yml';
   if((cli||webCode)&&(
      !isDynamicMainAction(pinned as Parameters<typeof isDynamicMainAction>[0],String(pinned.ref),plan.name)||
      plan.github_dynamic_input_contracts?.[sourceId]?.outputKind!==(cli?'tailnet':'web')))
     return deny('untrusted_session_reference');
   trustedWorkflowRef=pinned.repository+'/'+pinned.workflowPath+'@'+pinned.ref;
   const current=await db.prepare(`SELECT a.attempt_id,s.session_url,a.repository,a.workflow_ref,
      a.candidate_run_id,a.candidate_run_attempt
     FROM session_executions s JOIN step_attempts a
     ON a.run_id=s.run_id AND a.step_id=s.step_id
     WHERE s.run_id=? AND s.step_id=? AND s.state='ready'
      AND a.capability_id='github.action' AND a.state='claimed'
      AND a.owner_run_id=a.candidate_run_id
      AND a.owner_run_attempt=a.candidate_run_attempt
      AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c
        WHERE c.attempt_id=a.attempt_id)`)
    .bind(runId,sourceId).first<typeof ready>();
   const raw=current?.session_url;
   if(!current||current.repository!==pinned.repository||
      current.workflow_ref!==trustedWorkflowRef)
    return deny('session_ready_not_trusted');
   if(cli){
    const inputs=pinned.inputs&&typeof pinned.inputs==='object'&&!Array.isArray(pinned.inputs)
      ?pinned.inputs as Record<string,unknown>:null;
    const run=current.candidate_run_id,attempt=current.candidate_run_attempt;
    if(raw!==null||!inputs||!['fixed','temporary'].includes(String(inputs.session_mode))||
       !Number.isSafeInteger(run)||!Number.isSafeInteger(attempt)||
       (run??0)<1||(attempt??0)<1)return deny('session_ready_not_trusted');
    const fixed=pinned.workflowPath==='.github/workflows/ubuntu.yml'?'session-ubuntu':'session-windows';
    tailnet={hostname:inputs.session_mode==='fixed'?fixed:'sa-'+run+'-a'+attempt,githubRunId:run!};
   }else{
    if(!validSessionLocator(raw,env.SESSION_DOMAIN,pinned.workflowPath))
      return deny('session_ready_not_trusted');
    const canonical=new URL(raw).href;
    if(canonical!==raw&&canonical!==raw+'/')
      return deny('session_ready_not_trusted');
    codeServerReady=webCode;
   }
   if(!env.GITHUB_DISPATCH_TOKEN)return deny('session_physical_unconfirmed');
   let live;
   try{live=await inspect(db,current.attempt_id,env.GITHUB_DISPATCH_TOKEN);}
   catch{return deny('session_physical_unconfirmed');}
   if(live.state!=='running')return deny('session_physical_unconfirmed');
   ready=current;
  }
  let notification:Record<string,unknown>;
  try{
   if(!ctx)throw Error('missing_context');
   const source=(action.with.input as {notification?:unknown}|undefined)?.notification;
   const values=evaluateCloudflareInput(source,ctx,plan.parameters!==undefined&&!ready);
   if(ready){
    if(Object.hasOwn(values,'url'))throw Error('untrusted_session_url');
    if(tailnet){
      if(Object.keys(values).length!==1||values.body!=='Completed')
        throw Error('untrusted_tailnet_notification');
      values.title=tailnet.hostname==='session-windows'||
        String(tailnet.hostname).startsWith('sa-')&&plan.name==='windows'
        ?'Windows Session ready':'Ubuntu Session ready';
      values.body='Private hostname: '+tailnet.hostname+'; GitHub Run ID: '+tailnet.githubRunId;
    }else{
      values.url=new URL(ready.session_url!).href;
      if(codeServerReady){
        if(Object.keys(values).length!==2||values.body!=='Completed')
          throw Error('untrusted_code_server_notification');
        values.title='Code-server ready';
        values.body='Temporary access link is ready';
      }
    }
   }
   notification=checkedBarkNotification(values,manifest.input_schema);
  }catch{return deny('invalid_bark_notification');}
  let bound;
  try{bound=await provider.getContract(manifest.action);}catch{return deny('cloudflare_provider_identity_unconfirmed');}
  const version=reviewedActionDeployment(bound,manifest.contract_digest);
  if(!version)return deny('cloudflare_provider_identity_mismatch');
  // Reuse existing D1 fence. A signed Session URL may dispatch only while
  // that same immutable physical Attempt is still claimed and Ready.
  const sourceFence=ready?`AND EXISTS(
      SELECT 1 FROM session_executions s JOIN step_attempts a
       ON a.run_id=s.run_id AND a.step_id=s.step_id
      WHERE s.run_id=? AND s.step_id=? AND s.state='ready'
       AND ${tailnet?'s.session_url IS NULL':'s.session_url=?'} AND a.attempt_id=? AND a.state='claimed'
       AND a.capability_id='github.action'
       AND a.repository=? AND a.workflow_ref=?
       AND a.owner_run_id=a.candidate_run_id
       AND a.owner_run_attempt=a.candidate_run_attempt
       AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c
        WHERE c.attempt_id=a.attempt_id))`:'';
  // Source-specific proof and input normalization end here. Ordinary and
  // trusted notifications share the JSON executor's reservation and RPC.
  const source=ready?{attemptId:ready.attempt_id,predicate:sourceFence,
    bindings:[runId,sourceId,...(tailnet?[]:[ready.session_url]),ready.attempt_id,ready.repository,trustedWorkflowRef]}:undefined;
  const result=await dispatchReviewedJsonAction(env,action,runId,manifest,notification,version,source,bound.execution_closure==='synchronous-v1');
  // Preserve the established public Bark diagnostic codes for historical
  // Plans and current consumers; no separate dispatch implementation.
  const evidence=result.execution_closure?{execution_closure:result.execution_closure}:{};
  switch(result.error_code){
   case 'cloudflare_receipt_unavailable':return {...unknown('bark_receipt_unavailable'),...evidence};
   case 'cloudflare_digest_conflict':return {...unknown('bark_digest_conflict'),...evidence};
   case 'cloudflare_provider_rejected':return {...deny('bark_rejected'),...evidence};
   case 'cloudflare_outcome_unknown':return {...unknown(),...evidence};
   default:return result;
  }
 }catch{return unknown('cloudflare_dispatch_unconfirmed');}
}
