import {runGenericJsonAction} from './generic-action-executor.ts';
import {runBarkAction} from './bark-action-executor.ts';
import type {Env} from './store.ts';
import type {Plan,Step} from './plan.ts';
import {isRetiredWeixinAction} from './cloudflare-action-contract.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';

type Result={status:'succeeded'|'failed'|'indeterminate'|'skipped';error_code?:string;output?:{status:string}};
// Bark retains its Session and download-specific checks. Other reviewed bounded JSON Actions
// use the shared Provider contract and durable one-shot D1 fence.
export async function runPublishedCloudflareAction(
 env:Env,plan:Plan,action:Step,runId:string,
 inspect:typeof inspectPersistedGitHubActionAttempt=inspectPersistedGitHubActionAttempt,
 ctx?:{inputs:Record<string,unknown>;steps:Record<string,{status:string;output?:unknown}>},
):Promise<Result>{
 if(action.with.action==='bark.send_notification')return {status:'failed',error_code:'bark_action_retired'};
 if(isRetiredWeixinAction(action))return {status:'failed',error_code:'weixin_action_retired'};
 if(action.with.provider==='litterbox'||action.with.action==='litterbox.upload_file')
   return {status:'failed',error_code:'litterbox_action_retired'};
 if(plan.cloudflare_action_contracts?.[action.id] &&
   action.with.provider!=='bark')
   return runGenericJsonAction(env,plan,action,runId,ctx);
 if(action.with.provider==='bark'&&action.with.action==='bark.send')
   return runBarkAction(env,plan,action,runId,ctx,inspect);
 return {status:'failed',error_code:'cloudflare_action_not_reviewed'};
}
