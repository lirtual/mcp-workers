import {validateActionInputValues} from './action-input-schema.ts';
import {checkedBarkNotification} from './bark-action-executor.ts';
import {evaluateCloudflareInput} from './cloudflare-public-inputs.ts';
import {cloudflareActionManifest} from './cloudflare-action-contract.ts';
import {evaluateGenericActionInput} from './generic-action-executor.ts';
import {hasPublicGitHubInputs,mapPublicGitHubInputs} from './github-action-public-inputs.ts';
import {resolveSessionActionInputs,encodeLiteralTaskInputs} from './github-action-inputs.ts';
import {evaluateArguments} from './basic-expressions.ts';
import {PlanError, type Plan} from './plan.ts';
import {resolveWorkflowParameters,WorkflowInputError} from './workflow-parameters.ts';
import {evaluateEmit,evaluateMcpArguments,stepSkipReason,type StepContext} from './step-logic.ts';
import {resolveHttpFields,HttpDispatchError} from './http-action.ts';
import type {Env} from './store.ts';

export type StepSample={
 step_id:string;inputs?:Record<string,unknown>;steps?:StepContext['steps'];trigger?:StepContext['trigger'];time?:StepContext['time'];
};
/** A sample is caller-owned data, never a Run, publication or effect receipt. */
export async function evaluateStepSample(plan:Plan,sample:StepSample,limit:<T>(value:T)=>T){
 const base={step_id:sample.step_id,mode:'sample' as const};
 const unverified=(reason:string)=>({...base,status:'unverified' as const,reason});
 const failed=(reason:string)=>({...base,status:'failed' as const,reason});
 const step=plan.steps.find(s=>s.id===sample.step_id);
 if(!step)return unverified('step_not_found');
 if(plan.saga||step.approval||step.callback_step||!['result.emit','mcp.call','http.request','github.run','action.run'].includes(step.uses))
  return unverified('sample_step_unsupported');
 const steps=sample.steps??{};
 if(Object.keys(steps).some(id=>!step.needs.includes(id)))return unverified('unexpected_dependency_sample');
 if(step.needs.some(id=>!Object.hasOwn(steps,id)))return unverified('missing_dependency_sample');
 try{
  limit(sample);
  const provided=sample.inputs??{};
  let trigger=sample.trigger??{type:'manual' as const};
  const scheduled=sample.time?.cron_scheduled_at;
  if(scheduled!==undefined){
   if(trigger.type!=='cron')return unverified('sample_cron_time_without_cron');
   const instant=new Date(scheduled);
   if(!Number.isSafeInteger(scheduled)||!Number.isFinite(instant.getTime()))return unverified('sample_cron_time_invalid');
   const utc_date=instant.toISOString().slice(0,10);
   if(trigger.utc_date!==undefined&&trigger.utc_date!==utc_date)return unverified('sample_cron_date_mismatch');
   trigger={...trigger,utc_date};
  }
  const {email,github,...business}=provided;
  const inputs=plan.parameters===undefined?provided:
   trigger.type==='email'?{...resolveWorkflowParameters(plan,{...business,...(github===undefined?{}:{github})}),...(email===undefined?{}:{email})}:
   trigger.source_type==='github_event'?{...resolveWorkflowParameters(plan,{...business,...(email===undefined?{}:{email})}),...(github===undefined?{}:{github})}:
   resolveWorkflowParameters(plan,provided);
  const ctx={inputs,steps,trigger,expressions:plan.expressions,time:sample.time};
  const skip=stepSkipReason(step,ctx,true);
  if(skip)return {...base,status:'skipped' as const,reason:skip};
  if(step.uses==='result.emit'){
   const result=evaluateEmit(plan,step,ctx,limit,true);
   return result.status==='succeeded'?limit({...base,status:'checked' as const,output:result.output}):
    failed(result.error_code??'sample_output_invalid');
  }
  if(step.uses==='mcp.call')return limit({...base,status:'checked' as const,arguments:evaluateMcpArguments(step,ctx,true)});
  if(step.uses==='action.run'){
   if(step.with.provider==='bark'){
    const source=step.with.input as {notification?:unknown;session_step_id?:unknown;download_step_id?:unknown};
    if(source.session_step_id!==undefined||source.download_step_id!==undefined)return unverified('sample_step_unsupported');
    const manifest=await cloudflareActionManifest('bark');
    const values=evaluateCloudflareInput(source.notification,ctx,plan.parameters!==undefined,true);
    const input=checkedBarkNotification(values,manifest.input_schema);
    if(validateActionInputValues(manifest.input_schema,input))return failed('invalid_bark_notification');
    return limit({...base,status:'checked' as const,input});
   }
   if(!plan.cloudflare_action_contracts?.[step.id]||plan.cloudflare_action_contracts[step.id]?.selected_file!==undefined)
    return unverified('sample_step_unsupported');
   return limit({...base,status:'checked' as const,input:evaluateGenericActionInput(plan,step,ctx,true)});
  }
  if(step.uses==='github.run'){
   const action=step.with.action as {type:string;inputs:Record<string,unknown>};
   const contract=plan.github_dynamic_input_contracts?.[step.id];
   if(!contract)return unverified('sample_step_unsupported');
   const mapped=hasPublicGitHubInputs(plan,step)?mapPublicGitHubInputs(plan,step,inputs,steps):
    action.type==='session'?resolveSessionActionInputs(action.inputs,plan.inputs,inputs):
    encodeLiteralTaskInputs(action.inputs);
   return limit({...base,status:'checked' as const,inputs:mapped});
  }
  // Never pass the runtime environment to a sample.
  const request=resolveHttpFields(step.with,{} as Env,v=>evaluateArguments(v,ctx,true),false,plan.expressions==='extended');
  return limit({...base,status:'checked' as const,request:{url:request.url.href,method:request.method,
    headers:Object.fromEntries(request.headers),body:request.body,timeout_ms:request.timeout,redirect:request.redirect}});
 }catch(error){
  if(error instanceof HttpDispatchError)
   return ['http_secret_unavailable','http_configuration_unavailable'].includes(error.code)?unverified('runtime_secret_not_resolved'):failed(error.code);
  if(error instanceof PlanError)return error.code==='unresolved_required_reference'?unverified(error.code):failed(error.code);
  if(error instanceof WorkflowInputError)return failed(error.code);
  return failed('sample_evaluation_failed');
 }
}
