import {evaluateArguments, evaluateCondition} from './basic-expressions.ts';
import {PlanError, type Plan, type Step} from './plan.ts';
import {invalidWorkflowProjection} from './workflow-output.ts';

export type StepContext=Parameters<typeof evaluateArguments>[1];
export type StepOutcome={status:'succeeded'|'failed'|'skipped'|'indeterminate';output?:any;error_code?:string};
export function dependenciesPermitRun(step:Step,completed:StepContext['steps']):boolean{
 const states=step.needs.map(id=>completed[id]?.status);
 if(step.needs_policy!=='allow_skipped')return states.every(status=>status==='succeeded');
 return states.some(status=>status==='succeeded')&&states.every(status=>status==='succeeded'||status==='skipped');
}
export function stepSkipReason(step:Step,ctx:StepContext,strict=false):string|undefined{
 if(!dependenciesPermitRun(step,ctx.steps))return 'dependency_blocked';
 if(step.if!==undefined&&!evaluateCondition(step.if,ctx,strict))return 'condition_false';
}
export const hasUnresolvedArgument=(value:unknown):boolean=>
 value===undefined||(Array.isArray(value)?value.some(hasUnresolvedArgument):
 value!==null&&typeof value==='object'&&Object.values(value).some(hasUnresolvedArgument));
export function evaluateEmit(plan:Plan,step:Step,ctx:StepContext,
 limit:<T>(value:T)=>T,strict=false):StepOutcome{
 if(step.with.require!==undefined){
  try{
   if(!evaluateCondition(step.with.require,ctx,true))return {status:'failed',error_code:'result_condition_failed'};
  }catch(error){
   if(strict&&error instanceof PlanError&&error.code==='unresolved_required_reference')throw error;
   return {status:'failed',error_code:'result_condition_failed'};
  }
 }
 const output=evaluateArguments(step.with.data,ctx,strict);
 if(invalidWorkflowProjection(plan,step,output))return {status:'failed',error_code:'workflow_output_invalid'};
 try{return {status:'succeeded',output:limit(output)};}
 catch(error){
  if(plan.output?.step===step.id)return {status:'failed',error_code:'workflow_output_invalid'};
  throw error;
 }
}
export function evaluateMcpArguments(step:Step,ctx:StepContext,strict=false):Record<string,unknown>{
 const args=evaluateArguments(step.with.arguments,ctx,strict);
 if(!args||typeof args!=='object'||Array.isArray(args)||hasUnresolvedArgument(args))
  throw new PlanError('invalid_arguments');
 return args;
}
