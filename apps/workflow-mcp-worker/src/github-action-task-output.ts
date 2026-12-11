import {validateActionInputValues} from './action-input-schema.ts';
import {publishedForeachTaskController,type Plan,type Step} from './plan.ts';
import {reviewedGitHubAction,isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import type {DiscoveredAction} from './github-action-contract.ts';

export async function taskOutputContract(plan:Plan,step:Step):Promise<DiscoveredAction|undefined>{
 const controller=publishedForeachTaskController(plan,step.id);
 const contract=plan.github_dynamic_input_contracts?.[controller?.id??step.id];
 if(contract?.outputKind!=='structured'&&plan.output===undefined)return undefined;
 if(!contract)throw Error('github_action_output_contract_missing');
 const raw=step.with.action as ReviewedGitHubAction;
 const identity:ReviewedGitHubAction={repository:raw.repository,repositoryId:raw.repositoryId,
   workflowId:raw.workflowId,workflowPath:raw.workflowPath,commitSha:raw.commitSha,
   type:raw.type,contractDigest:raw.contractDigest};
 const reviewed=await reviewedGitHubAction({...identity,contract});
 if(!isPublishedGitHubActionApproved([reviewed],identity)||
    !isPublishedGitHubActionApproved(plan.github_action_approvals,identity))
   throw Error('github_action_output_contract_changed');
 return contract;
}
type TaskOutput={status:'succeeded'|'failed'|'indeterminate';output?:unknown;error_code?:string};
export function checkedTaskOutput(contract:DiscoveredAction|undefined,receipt:string|null):TaskOutput{
 if(!contract){
   try{return {status:'succeeded',output:receipt===null?null:JSON.parse(receipt)};}
   catch{return {status:'indeterminate',error_code:'github_action_task_result_invalid'};}
 }
 if(contract.outputKind!=='structured')return {status:'succeeded',output:null};
 if(receipt===null)return {status:'failed',error_code:'task_output_missing'};
 try{
   const output:unknown=JSON.parse(receipt);
   if(new TextEncoder().encode(receipt).byteLength>4096||
      validateActionInputValues(contract.outputSchema,output))
     return {status:'failed',error_code:'task_output_invalid'};
   return {status:'succeeded',output};
 }catch{return {status:'failed',error_code:'task_output_invalid'};}
}
