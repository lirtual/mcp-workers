import {validateActionInputValues} from './action-input-schema.ts';
import {publishedForeachTaskController,type Plan,type Step} from './plan.ts';
import {reviewedGitHubAction,isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import {resolvePersistedGitHubAction,type PersistedGitHubAttemptIdentity} from './github-action-attempt-inspection.ts';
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
 // Missing evidence does not prove the physical Task failed; its side effect may already have completed.
 if(receipt===null)return {status:'indeterminate',error_code:'task_output_missing'};
 try{
   const output:unknown=JSON.parse(receipt);
   if(new TextEncoder().encode(receipt).byteLength>4096||
      validateActionInputValues(contract.outputSchema,output))
     return {status:'failed',error_code:'task_output_invalid'};
   return {status:'succeeded',output};
 }catch{return {status:'failed',error_code:'task_output_invalid'};}
}


/** A report is evidence from the selected, published Task, not a successful
 * Workflow result. A terminal parent may expose a late report from an already
 * claimed Attempt with physical_state='unknown'; it never authorizes dependent
 * effects. No report is exposed for implicit/private outputs. */
export async function selectedTaskReport(db:Pick<D1Database,'prepare'>,plan:Plan,runId:string){
 const selected=plan.output;
 if(!selected?.schema)return undefined;
 const source=plan.steps.find(s=>s.id===selected.step);
 if(source?.uses!=='github.run'||source.with.capability!=='github.action'||
    (source.with.action as {type?:unknown}|undefined)?.type!=='task')return undefined;
 try{
   const contract=await taskOutputContract(plan,source);
   if(contract?.outputKind!=='structured')return undefined;
   const row=await db.prepare(`SELECT a.*,c.result_json FROM step_attempts a
     JOIN callback_receipts c ON c.attempt_id=a.attempt_id
     JOIN runs r ON r.id=a.run_id
     WHERE a.run_id=? AND a.step_id=? AND a.capability_id='github.action'
       AND (a.state IN ('succeeded','failed','cancelled') OR
         (a.state='claimed' AND r.outcome IN ('succeeded','failed','cancelled','indeterminate')))
       AND c.outcome='succeeded'
       AND a.owner_run_id=a.candidate_run_id AND a.owner_run_attempt=a.candidate_run_attempt`)
     .bind(runId,source.id).first<PersistedGitHubAttemptIdentity&{result_json:string}>();
   if(!row||!row.owner_run_id||!row.owner_run_attempt||!resolvePersistedGitHubAction(plan,row))return undefined;
   const report=checkedTaskOutput(contract,row.result_json);
   if(report.status!=='succeeded'||validateActionInputValues(selected.schema,report.output))return undefined;
   return {step_id:source.id,physical_state:row.state==='claimed'?'unknown':row.state,result:report.output};
 }catch{return undefined;}
}
