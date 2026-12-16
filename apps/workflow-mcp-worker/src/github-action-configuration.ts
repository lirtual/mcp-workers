import type {Env} from './store.ts';
import {verifyPinnedGitHubActionIdentity,isClaimedPinnedGitHubAction,type GithubActionKeys} from './github-action-oidc-claim.ts';
import {inspectPersistedGitHubActionAttempt} from './github-action-attempt-inspection.ts';
import {publishedGitHubActionStep,publishedForeachTaskController,type Plan} from './plan.ts';
import {reviewedGitHubAction,isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import {isCurrentWorkflowGitHubAction,readWorkflowGitHubExecutor} from './workflow-github-executor.ts';
import {ConfigurationError,taskConfigurationSchema} from '../../configuration-worker/src/contract.ts';
import {readSelectedConfiguration} from './configuration-read.ts';

const denied={status:403,code:'configuration_access_denied'} as const;
type Result={status:200;values:Record<string,string>}|{status:403|503;code:string};

/** No requested keys or scope are accepted from the Runner. Its exact
 * approved Task contract is the grant; the response is never persisted. */
export async function readGitHubTaskConfiguration(env:Env,attemptId:string,jwt:string,
 keys?:GithubActionKeys,inspect=inspectPersistedGitHubActionAttempt):Promise<Result>{
 if(!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)return denied;
 const verified=await verifyPinnedGitHubActionIdentity(env.DB,attemptId,jwt,env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE,keys);
 if(!verified||verified.action.type!=='task'||
    !isCurrentWorkflowGitHubAction(readWorkflowGitHubExecutor(env.WORKFLOW_GITHUB_ACTION_IDENTITY),verified.action))return denied;
 const {row}=verified;
 if(!await isClaimedPinnedGitHubAction(env.DB,attemptId,row))return denied;
 const plan=JSON.parse(row.plan) as Plan;
 const step=publishedGitHubActionStep(plan,row.step_id);
 if(!step)return denied;
 const controller=publishedForeachTaskController(plan,row.step_id);
 const contract=plan.github_dynamic_input_contracts?.[controller?.id??row.step_id];
 const grant=taskConfigurationSchema.safeParse(contract?.configuration);
 if(!contract||contract.type!=='task'||!grant.success)return denied;
 const raw=step.with.action as ReviewedGitHubAction;
 const identity:ReviewedGitHubAction={repository:raw.repository,repositoryId:raw.repositoryId,workflowId:raw.workflowId,
  workflowPath:raw.workflowPath,commitSha:raw.commitSha,type:raw.type,contractDigest:raw.contractDigest};
 if(!isPublishedGitHubActionApproved([await reviewedGitHubAction({...identity,contract})],identity)||
    !isPublishedGitHubActionApproved(plan.github_action_approvals,identity))return denied;
 if(!env.WORKFLOW_GITHUB_DISPATCH_TOKEN)return {status:503,code:'configuration_physical_unconfirmed'};
 const physical=await inspect(env.DB,attemptId,env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 if(physical.state!=='running')return physical.state==='queued'||physical.state==='unknown'?
  {status:503,code:'configuration_physical_unconfirmed'}:denied;
 try{
  const values=await readSelectedConfiguration(env,grant.data,grant.data.keys);
  // Recheck the durable cancellation/terminal fence after the storage read.
  if(!await isClaimedPinnedGitHubAction(env.DB,attemptId,row))return denied;
  return {status:200,values};
 }catch(error){return {status:503,code:error instanceof ConfigurationError?error.code:'configuration_storage_unavailable'};}
}
