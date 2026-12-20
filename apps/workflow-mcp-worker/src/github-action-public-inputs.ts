import type {Plan,Step} from './plan.ts';
import {publicInputReference,WorkflowInputError} from './workflow-parameters.ts';
import {validateGitHubActionInputs,GitHubActionInputError,isSessionDurationInputRef,resolveSessionActionInputs,taskStepOutputReference} from './github-action-inputs.ts';
import {evaluateArguments,type EvaluationContext} from './basic-expressions.ts';
import {reviewedGitHubAction,isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';

/** An ordinary Task or Session uses the same immutable Run values and, for
 * Task output references, durable dependency results at execution
 * and the independent dispatch-registration fence. Historical scalar-only Plans and
 * Foreach retain their original frozen-input semantics. */
export function hasPublicGitHubInputs(plan:Plan,step:Step):boolean{
 const raw=step.with.action as {type?:unknown;inputs?:Record<string,unknown>}|undefined;
 return (plan.parameters!==undefined||(raw?.type==='task'&&
   Object.values(raw.inputs??{}).some(value=>Array.isArray(value)||taskStepOutputReference(value)!==null)))&&step.uses==='github.run'&&
   ['task','session'].includes(String((step.with.action as {type?:unknown}|undefined)?.type))&&
   plan.steps.some(s=>s.id===step.id&&s.uses==='github.run');
}
export async function resolvePublicGitHubInputs(plan:Plan,step:Step,supplied:Record<string,unknown>,steps?:EvaluationContext['steps'],deferOutputs=false):Promise<Record<string,string>>{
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
 return mapPublicGitHubInputs(plan,step,supplied,steps,deferOutputs);
}
/** Pure parameter mapping, independent of publication grants. */
export function mapPublicGitHubInputs(plan:Plan,step:Step,supplied:Record<string,unknown>,steps?:EvaluationContext['steps'],deferOutputs=false):Record<string,string>{
 const raw=step.with.action as ReviewedGitHubAction & {inputs:Record<string,unknown>};
 const contract=plan.github_dynamic_input_contracts?.[step.id];
 if(!contract||contract.type!==raw.type)throw Error('github_action_input_contract_missing');
 const values:Record<string,unknown>=Object.create(null);
 for(const [key,value] of Object.entries(raw.inputs)){
   const name=publicInputReference(value);
   if(name){
     if(!Object.hasOwn(plan.parameters??{},name))throw Error('github_action_input_contract_changed');
     if(Object.hasOwn(supplied,name))values[key]=supplied[name];
   }else{
     const ref=taskStepOutputReference(value);
     if(!ref){values[key]=value;continue;}
     const source=ref.split('.')[1]!;
     if(raw.type!=='task'||!step.needs.includes(source))
       throw new WorkflowInputError('github_action_invalid_dynamic_input');
     if(deferOutputs){values[key]=value;continue;}
     if(steps?.[source]?.status!=='succeeded')
       throw new WorkflowInputError('github_action_input_source_unavailable');
     try{values[key]=evaluateArguments(value,{inputs:supplied,steps},true);}
     catch{throw new WorkflowInputError('github_action_input_source_unavailable');}
   }
 }
 // Opting into the independent temporary reader requires a resolved
 // selection. Never silently fall back to an ordinary temporary Session.
 if(raw.type==='session'&&raw.workflowPath==='.github/workflows/ubuntu.yml'&&
    raw.inputs.session_mode==='temporary'&&Object.hasOwn(raw.inputs,'profile_directory')&&
    !Object.hasOwn(values,'profile_directory'))
   throw new WorkflowInputError('github_session_profile_required',
     publicInputReference(raw.inputs.profile_directory)??undefined);
 try{return validateGitHubActionInputs(contract,values,deferOutputs?value=>taskStepOutputReference(value)!==null:undefined);}
 catch(error){
   if(error instanceof GitHubActionInputError){
     const field=error.field?publicInputReference(raw.inputs[error.field])??undefined:undefined;
     throw new WorkflowInputError(error.message,field);
   }
   throw error;
 }
}

/** Only durable successful dependency outputs are authoritative at execution
 * and at the independent dispatch-registration fence. No caller-provided data. */
export async function readGitHubTaskInputSources(db:Pick<D1Database,'prepare'>,runId:string,step:Step):Promise<EvaluationContext['steps']>{
 const inputs=(step.with.action as {inputs:Record<string,unknown>}).inputs;
 const sources=new Set(Object.values(inputs).map(taskStepOutputReference).filter((r):r is string=>r!==null).map(r=>r.split('.')[1]!));
 const steps:EvaluationContext['steps']=Object.create(null);
 for(const id of sources){
   if(!step.needs.includes(id))throw new WorkflowInputError('github_action_invalid_dynamic_input');
   const row=await db.prepare('SELECT status,output FROM run_steps WHERE run_id=? AND step_id=?')
     .bind(runId,id).first<{status:string;output:string|null}>();
   if(row?.status!=='succeeded'||row.output===null)
     throw new WorkflowInputError('github_action_input_source_unavailable');
   steps[id]={status:row.status,output:JSON.parse(row.output)};
 }
 return steps;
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
