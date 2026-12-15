import type {Env} from './store.ts';
import {verifyPinnedGitHubActionIdentity,type GithubActionKeys,type PinnedActionRow} from './github-action-oidc-claim.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {isCurrentWorkflowGitHubAction,readWorkflowGitHubExecutor} from './workflow-github-executor.ts';
import {publishedGitHubActionStep,type Plan} from './plan.ts';
import {hasPublicGitHubInputs,resolvePublicGitHubInputs,resolvePublishedSessionTiming} from './github-action-public-inputs.ts';
import {resolveSessionActionInputs} from './github-action-inputs.ts';
import {sessionEntryOrigin,sessionService,UBUNTU_SESSION_PATH} from './session-entry.ts';

import {inspectSessionJobStart,resolveSessionDeadline} from './session-device-admission.ts';

type Http=(request:Request)=>Promise<Response>;
type Config={account:string;apiToken:string};
type Stage='list'|'token';
type CredentialResult={status:200;origin:string;token:string}|{status:403|503;code:string};
const TUNNEL_ID=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
class TunnelError extends Error{}
const fail=(code:string):never=>{throw new TunnelError(code);};

/** Read-only native Cloudflare calls. Never forward upstream bodies, headers or
 * exceptions to logs or receipts, and never follow redirects with credentials. */
async function readCloudflare(url:string,stage:Stage,config:Config,http:Http,deadline:number):Promise<Record<string,unknown>>{
 for(let attempt=0;attempt<2;attempt++){
  if(deadline<=Date.now())return fail('tunnel_access_denied');
  let response:Response|undefined;
  try{
   response=await http(new Request(url,{redirect:'manual',signal:AbortSignal.timeout(5000),
    headers:{authorization:'Bearer '+config.apiToken,accept:'application/json'}}));
  }catch{}
  const code=response?.status;
  if(code===429||code===undefined||code>=500){
   const retryAfter=response?.headers.get('retry-after');
   if(attempt===0&&(!retryAfter||(/^[0-9]+$/.test(retryAfter)&&Number(retryAfter)<=2))){
    await new Promise(resolve=>setTimeout(resolve,Math.max(1,Number(retryAfter??1))*1000));
    continue;
   }
   return fail('tunnel_'+stage+(code===429?'_rate_limited':'_unavailable'));
  }
  if(code===401||code===403)return fail('tunnel_'+stage+'_denied');
  if(code!==200||!response)return fail('tunnel_'+stage+'_failed');
  try{
   const body:unknown=await response.json();
   if(!body||typeof body!=='object'||Array.isArray(body)||
      (body as {success?:unknown}).success!==true)return fail('tunnel_'+stage+'_invalid');
   return body as Record<string,unknown>;
  }catch{return fail('tunnel_'+stage+'_invalid');}
 }
 return fail('tunnel_'+stage+'_unavailable');
}

async function cloudflareToken(service:string,config:Config,http:Http,deadline:number):Promise<string>{
 const root='https://api.cloudflare.com/client/v4/accounts/'+config.account+'/cfd_tunnel';
 const query=new URLSearchParams({name:'session-'+service,is_deleted:'false'});
 const list=await readCloudflare(root+'?'+query,'list',config,http,deadline);
 const rows=list.result;
 if(!Array.isArray(rows))return fail('tunnel_list_invalid');
 const info=list.result_info as {total_count?:unknown}|undefined;
 if(info?.total_count!==undefined&&(!Number.isSafeInteger(info.total_count)||
   Number(info.total_count)!==rows.length))return fail('tunnel_list_incomplete');
 if(rows.length===0)return fail('tunnel_missing');
 if(rows.length!==1)return fail('tunnel_conflict');
 const tunnel=rows[0];
 if(!tunnel||tunnel.name!=='session-'+service||tunnel.config_src!=='cloudflare'||
    (tunnel.deleted_at!=null)||typeof tunnel.id!=='string'||!TUNNEL_ID.test(tunnel.id))
   return fail('tunnel_configuration_mismatch');
 const result=await readCloudflare(root+'/'+tunnel.id+'/token','token',config,http,deadline);
 if(typeof result.result!=='string'||!result.result||result.result.length>8192||
    /\s/.test(result.result))return fail('tunnel_token_invalid');
 return result.result;
}

type Holder={state:string;outcome:string;inputs:string;plan:string;rca_duration_minutes:number|null};
async function readHolder(db:D1Database,attemptId:string,row:PinnedActionRow,fixedKey:string,ubuntu:boolean):Promise<Holder|null>{
 const current=await db.prepare(`SELECT s.state,r.outcome,r.inputs,v.plan,s.rca_duration_minutes
   FROM session_executions s JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
   JOIN runs r ON r.id=s.run_id JOIN workflow_versions v ON v.id=r.version_id
   WHERE a.attempt_id=? AND a.run_id=? AND a.step_id=? AND a.capability_id='github.action'
    AND a.state='claimed' AND a.owner_run_id=a.candidate_run_id
    AND a.owner_run_attempt=a.candidate_run_attempt AND a.owner_run_id=? AND a.owner_run_attempt=?
    AND a.workflow_ref=? AND a.resolved_sha IS ? AND s.fixed_key=? AND s.slot BETWEEN 1 AND 4
    AND ((s.state IN ('queued','starting') AND r.outcome IN ('queued','running'))
      OR (?=1 AND s.state='ready' AND r.outcome IN ('queued','running','succeeded')))
    AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c WHERE c.attempt_id=a.attempt_id)`)
   .bind(attemptId,row.run_id,row.step_id,row.owner_run_id,row.owner_run_attempt,
    row.workflow_ref,row.resolved_sha??null,fixedKey,ubuntu?1:0).first<Holder>();
 return current?.plan===row.plan?current:null;
}

/** Only the already-claimed, currently held physical Session can obtain its
 * own connector credential. The final D1 read fences cancellation/termination
 * while the native read-only API calls are in flight. No credential persistence. */
export async function readSessionTunnelCredentials(env:Env,attemptId:string,jwt:string,
 keys?:GithubActionKeys,inspect=inspectPersistedGitHubActionAttempt,http:Http=fetch,
 durationMinutes?:number,jobStart=inspectSessionJobStart):Promise<CredentialResult>{
 const denied={status:403,code:'tunnel_access_denied'} as const;
 if(!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)return denied;
 const verified=await verifyPinnedGitHubActionIdentity(env.DB,attemptId,jwt,
  env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE,keys,{allowSettledReadyReplay:true});
 if(!verified||verified.action.type!=='session'||
    !isCurrentWorkflowGitHubAction(readWorkflowGitHubExecutor(env.WORKFLOW_GITHUB_ACTION_IDENTITY),verified.action))return denied;
 const {row,action}=verified;
 const service=sessionService(action.workflowPath);
 if(!service||row.state!=='claimed'||!row.owner_run_id||!row.owner_run_attempt||
   row.owner_run_id!==row.candidate_run_id||row.owner_run_attempt!==row.candidate_run_attempt)return denied;
 const ubuntu=action.workflowPath===UBUNTU_SESSION_PATH;
 const fixedKey=String(action.repositoryId)+':'+action.workflowPath;
 const holder=await readHolder(env.DB,attemptId,row,fixedKey,ubuntu);
 if(!holder)return denied;
 const plan=JSON.parse(row.plan) as Plan;
 const step=publishedGitHubActionStep(plan,row.step_id);
 if(!step)return denied;
 const supplied=JSON.parse(holder.inputs);
 if(!supplied||typeof supplied!=='object'||Array.isArray(supplied))return denied;
 if(ubuntu){
  const raw=step.with.action as {inputs:Record<string,unknown>};
  const inputs=hasPublicGitHubInputs(plan,step)?await resolvePublicGitHubInputs(plan,step,supplied):
   resolveSessionActionInputs(raw.inputs,plan.inputs,supplied);
  if(inputs.session_mode!=='fixed')return denied;
 }
 const origin=sessionEntryOrigin(action.workflowPath,env.SESSION_DOMAIN);
 const account=env.CLOUDFLARE_ACCOUNT_ID,apiToken=env.TUNNEL_API_TOKEN;
 if(!origin||!account||!/^[a-f0-9]{32}$/.test(account)||!apiToken||/\s/.test(apiToken)||
    !env.WORKFLOW_GITHUB_DISPATCH_TOKEN)return {status:503,code:'tunnel_unconfigured'};
 const physical=await inspect(env.DB,attemptId,env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 if(physical.state!=='running')return physical.state==='unknown'||physical.state==='queued'?
   {status:503,code:'tunnel_physical_unconfirmed'}:denied;
 try{
  // Startup precedes Ready. Repository-mode startup uses the existing
  // reviewed Runner duration attestation, carried by this OIDC-authenticated
  // request. After Ready only the already frozen duration is authoritative.
  if(durationMinutes!==undefined&&(!Number.isSafeInteger(durationMinutes)||durationMinutes<1||durationMinutes>300))return denied;
  const timing=await resolvePublishedSessionTiming(plan,step,supplied);
  const frozen=holder.rca_duration_minutes;
  if(holder.state==='ready'&&(frozen===null||(durationMinutes!==undefined&&durationMinutes!==frozen)))return denied;
  const started=await jobStart(action,row.owner_run_id,row.owner_run_attempt,env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
  if(started===null)return {status:503,code:'tunnel_physical_unconfirmed'};
  const deadline=resolveSessionDeadline(timing,started,frozen??durationMinutes);
  if(deadline===null||deadline<=Date.now())return denied;
  const token=await cloudflareToken(service,{account,apiToken},http,deadline);
  const current=await readHolder(env.DB,attemptId,row,fixedKey,ubuntu);
  if(!current||current.inputs!==holder.inputs||current.rca_duration_minutes!==holder.rca_duration_minutes||deadline<=Date.now())return denied;
  return {status:200,origin,token};
 }catch(error){
  if(error instanceof TunnelError&&error.message==='tunnel_access_denied')return denied;
  return {status:503,code:error instanceof TunnelError?error.message:'tunnel_unavailable'};
 }
}
