import {evaluateArguments} from './basic-expressions.ts';
import {PlanError} from './plan.ts';
import type {Plan,Step} from './plan.ts';
import {publicInputReference,WorkflowInputError} from './workflow-parameters.ts';
import {validateActionInputValues,jsonActionInputBudget} from './action-input-schema.ts';

const object=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);

/** New business inputs must not vary the reviewed recipient or effect identity.
 * Additional provider effects can expose fields when their actual contract
 * and approval boundary are reviewed. */
export function cloudflareBusinessInput(action:string,effect:string,key:string):boolean{
 if(effect==='none'||effect==='read_only')return true;
 if(action==='agent.send')return effect==='send_message_to_configured_agent'&&key==='message';
 if(action==='email.send')return ['subject','text','html'].includes(key);
 if(action==='bark.send')return ['body','title','subtitle','markdown'].includes(key);
 return false;
}

export function publicCloudflareSource(step:Step):Record<string,unknown>|null{
 if(step.uses!=='action.run'||step.with.executor!=='cloudflare'||!object(step.with.input))return null;
 if(step.with.provider==='bark'){
  if(Object.hasOwn(step.with.input,'session_step_id')||Object.hasOwn(step.with.input,'download_step_id'))return null;
  return object(step.with.input.notification)?step.with.input.notification:null;
 }
 return step.with.input;
}

/** Replace only exact direct public refs. An absent optional input is
 * omitted from native JSON rather than sent as undefined. Upstream refs
 * still resolve at execution through the existing expression evaluator. */
export function materializeCloudflarePublicInput(source:Record<string,unknown>,supplied:Record<string,unknown>,evaluated=source){
 return Object.fromEntries(Object.entries(source).flatMap(([key,value])=>{
  const name=publicInputReference(value);
  return name?(Object.hasOwn(supplied,name)?[[key,supplied[name]]]:[]):[[key,evaluated[key]]];
 }));
}

/** Evaluate the real Action mapping. Only declared optional direct inputs may be
 * absent in a strict sample; other unresolved references are unverified. */
export function evaluateCloudflareInput(source:unknown,ctx:Parameters<typeof evaluateArguments>[1]|undefined,typed:boolean,strict=false):Record<string,unknown>{
 if(!object(source))throw new PlanError('invalid_json_action_input');
 const evaluated=ctx?(typed&&strict?
  Object.fromEntries(Object.entries(source).filter(([,value])=>!publicInputReference(value))
   .map(([key,value])=>[key,evaluateArguments(value,ctx,true)])):
  evaluateArguments(source,ctx,strict)):source;
 if(!object(evaluated))throw new PlanError('invalid_json_action_input');
 return typed&&ctx?materializeCloudflarePublicInput(source,ctx.inputs,evaluated):evaluated;
}

export function checkCloudflarePublicAdmission(plan:Plan,step:Step,supplied:Record<string,unknown>):void{
 if(plan.parameters===undefined)return;
 const source=publicCloudflareSource(step);
 if(!source||!Object.values(source).some(v=>publicInputReference(v)))return;
 const manifest=plan.cloudflare_action_contracts?.[step.id];
 if(!manifest)throw Error('cloudflare_action_not_reviewed');
 const values=materializeCloudflarePublicInput(source,supplied);
 const issue=validateActionInputValues(manifest.input_schema,values,true);
 if(issue){
  const name=issue.field?publicInputReference(source[issue.field]):null;
  throw new WorkflowInputError('invalid_input_'+issue.kind,name??undefined);
 }
 // Only known data contributes to the pre-admission size check; refs
 // whose actual values depend on another Step are checked at execution.
 const known=Object.fromEntries(Object.entries(values).filter(([,v])=>!(object(v)&&Object.keys(v).length===1&&typeof v.ref==='string')));
 const limit=step.with.provider==='bark'?2900:jsonActionInputBudget(manifest.max_input_bytes);
 if(new TextEncoder().encode(JSON.stringify(known)).byteLength>limit)
   throw new WorkflowInputError('invalid_input_serialized_size');
}
