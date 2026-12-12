import {PlanError,auxiliaryBarkStepId,type Plan,type Step} from './plan.ts';
import {validateActionInputValues} from './action-input-schema.ts';

/** Task Step errors which preserve independently confirmed physical success. */
export const TASK_OUTPUT_ERRORS=['task_output_missing','task_output_invalid','task_output_unconfirmed'] as const;
export const isOutputContractError=(code:unknown):boolean=>
 TASK_OUTPUT_ERRORS.some(value=>value===code)||
 code==='workflow_output_missing'||code==='workflow_output_invalid';

/** Resolve only the explicitly selected source after the exact Action reviews.
 * Persist the schema with the Plan; never rediscover it for a running Workflow. */
export function resolveWorkflowOutput(plan:Plan):void{
 if(!plan.output)return;
 const source=plan.steps.find(s=>s.id===plan.output!.step);
 if(!source)throw new PlanError('invalid_output_source','/output/step');
 if(auxiliaryBarkStepId(plan)&&source.id!==plan.steps[0]?.id)
   throw new PlanError('invalid_output_source','/output/step');
 if(source.uses==='result.emit')return;
 const schema=source.uses==='github.run'?
   plan.github_dynamic_input_contracts?.[source.id]?.outputSchema:
   plan.cloudflare_action_contracts?.[source.id]?.output_schema;
 if(!schema||typeof schema!=='object'||Array.isArray(schema))
   throw new PlanError('output_schema_not_declared','/output/step');
 plan.output={step:source.id,schema:schema as Record<string,unknown>};
}
export function workflowOutputInterface(plan:Plan){
 if(plan.output===undefined)return {};
 if(plan.output===null)return {output_schema_status:'none' as const};
 return {output_schema_status:'declared' as const,output_step_id:plan.output.step,
   output_schema:plan.output.schema};
}
export function explicitWorkflowOutput(plan:Plan,steps:Record<string,{status:string;output?:unknown}>):
 {output:unknown;error_code?:string}{
 if(!plan.output)return {output:null};
 const source=plan.steps.find(s=>s.id===plan.output!.step);
 const selected=steps[plan.output.step];
 if(selected?.status!=='succeeded'||selected.output===undefined||selected.output===null)
   return {output:null,error_code:'workflow_output_missing'};
 // The selected projection or Action adapter has already validated the
 // output at its Step boundary, before any dependent Step could consume it.
 if(!source||!plan.output.schema)
   return {output:null,error_code:'workflow_output_invalid'};
 return {output:selected.output};
}


/** Validate the explicitly public emit before any dependent Step can run. */
export function invalidWorkflowProjection(plan:Plan,step:Step,value:unknown):boolean{
 return plan.output?.step===step.id&&step.uses==='result.emit'&&
   Boolean(validateActionInputValues(plan.output.schema,value));
}
