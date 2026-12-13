import type {Plan,Step} from './plan.ts';
import {publicInputReference,WorkflowInputError} from './workflow-parameters.ts';
import {validateGitHubActionInputs,GitHubActionInputError,isSessionDurationInputRef,resolveSessionActionInputs} from './github-action-inputs.ts';
import {reviewedGitHubAction,isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';

/** An ordinary Task or Session uses the same immutable Run values at admission, execution
 * and the independent dispatch-registration fence. Historical scalar-only Plans and
 * Foreach retain their original frozen-input semantics. */
export function hasPublicGitHubInputs(plan:Plan,step:Step):boolean{
 const raw=step.with.action as {type?:unknown;inputs?:Record<string,unknown>}|undefined;
 return (plan.parameters!==undefined||(raw?.type==='task'&&
   Object.values(raw.inputs??{}).some(Array.isArray)))&&step.uses==='github.run'&&
   ['task','session'].includes(String((step.with.action as {type?:unknown}|undefined)?.type))&&
   plan.steps.some(s=>s.id===step.id&&s.uses==='github.run');
}
export async function resolvePublicGitHubInputs(plan:Plan,step:Step,supplied:Record<string,unknown>):Promise<Record<string,string>>{
 const raw=step.with.action as ReviewedGitHubAction & {inputs:Record<string,unknown>};
 const contract=plan.github_dynamic_input_contracts?.[step.id];
 if(!contract||contract.type!==raw.type)throw Error('github_action_input_contract_missing');
 const reviewed=await reviewedGitHubAction({...raw,contract});
 const identity:ReviewedGitHubAction={repository:raw.repository,repositoryId:raw.repositoryId,
   workflowId:raw.workflowId,workflowPath:raw.workflowPath,commitSha:raw.commitSha,
   type:raw.type,contractDigest:raw.contractDigest};
 if(!isPublishedGitHubActionApproved([reviewed],identity)||
    !isPublishedGitHubActionApproved(plan.github_action_approvals,identity))
   throw Error('github_action_input_contract_changed');
 return mapPublicGitHubInputs(plan,step,supplied);
}
/** Pure parameter mapping, independent of publication grants. */
export function mapPublicGitHubInputs(plan:Plan,step:Step,supplied:Record<string,unknown>):Record<string,string>{
 const raw=step.with.action as ReviewedGitHubAction & {inputs:Record<string,unknown>};
 const contract=plan.github_dynamic_input_contracts?.[step.id];
 if(!contract||contract.type!==raw.type)throw Error('github_action_input_contract_missing');
 const values:Record<string,unknown>=Object.create(null);
 for(const [key,value] of Object.entries(raw.inputs)){
   const name=publicInputReference(value);
   if(name){
     if(!Object.hasOwn(plan.parameters??{},name))throw Error('github_action_input_contract_changed');
     if(Object.hasOwn(supplied,name))values[key]=supplied[name];
   }else values[key]=value;
 }
 try{return validateGitHubActionInputs(contract,values);}
 catch(error){
   if(error instanceof GitHubActionInputError){
     const field=error.field?publicInputReference(raw.inputs[error.field])??undefined:undefined;
     throw new WorkflowInputError(error.message,field);
   }
   throw error;
 }
}

export type SessionTiming={mode:unknown;minutes:unknown};

/** Resolve the exact Published native inputs, not the name of a public
 * parameter or a mutable repository default. Old Plans keep their original
 * literal/bound duration semantics. Both the watcher and authorization use
 * this same duration source. */
export async function resolvePublishedSessionTiming(
 plan:Plan,step:Step,supplied:Record<string,unknown>,
):Promise<SessionTiming>{
 const pinned=(step.with.action as {type:string;inputs:Record<string,unknown>}).inputs;
 if(hasPublicGitHubInputs(plan,step)){
  const inputs=await resolvePublicGitHubInputs(plan,step,supplied);
  return {mode:inputs.duration_mode,minutes:Number(inputs.duration_minutes)};
 }
 const minutes=isSessionDurationInputRef(pinned.duration_minutes)
  ?Number(resolveSessionActionInputs(pinned,plan.inputs,supplied).duration_minutes)
  :pinned.duration_minutes;
 return {mode:pinned.duration_mode,minutes};
}
