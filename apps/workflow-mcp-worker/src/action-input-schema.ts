import {PlanError} from './plan.ts';
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
// Input-only override. Existing output validation uses the legacy 4096-byte default.
export function jsonActionInputBudget(value:unknown):number{
 if(value===undefined)return 4096;
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>24576)
   throw new PlanError('invalid_json_action_budget');
 return value;
}
export type ActionInputIssue = {kind:'schema'|'unknown'|'required'|'too_many'|'serialized_size'|'wrong_type'|'invalid_choice'|'constraint';field?:string};

/** Validate the shared JSON Schema value rules; executors keep their own budgets and serialization. */
export function validateActionInputValues(schema:unknown,input:unknown,allowRefs=false):ActionInputIssue|null{
 if(!object(schema)||!object(schema.properties)||!Array.isArray(schema.required)||!object(input))
   return {kind:'schema'};
 const fields=schema.properties as Record<string,unknown>;
 if(Object.keys(input).some(k=>!Object.hasOwn(fields,k)))return {kind:'unknown'};
 if(schema.required.some(k=>typeof k!=='string'||!Object.hasOwn(input,k)))return {kind:'required'};
 for(const [name,value] of Object.entries(input)){
   const rule=fields[name];
   if(allowRefs&&object(value)&&Object.keys(value).length===1&&typeof value.ref==='string'&&
      /^(?:inputs\.[A-Za-z][A-Za-z0-9_-]{0,63}|steps\.[A-Za-z][A-Za-z0-9_-]{0,63}\.output(?:\.[A-Za-z][A-Za-z0-9_-]{0,63}){1,4})$/.test(value.ref))continue;
   if(!object(rule))return {kind:'schema',field:name};
   const type=rule.type;
   if((type==='string'&&typeof value!=='string')||
      (type==='boolean'&&typeof value!=='boolean')||
      (type==='number'&&(typeof value!=='number'||!Number.isFinite(value)))||
      (type==='integer'&&!Number.isSafeInteger(value))||
      !['string','boolean','number','integer',undefined].includes(type as string))
     return {kind:'wrong_type',field:name};
   if(Array.isArray(rule.enum)&&!rule.enum.includes(value))return {kind:'invalid_choice',field:name};
   if(typeof value==='string'&&(
      typeof rule.minLength==='number'&&value.length<rule.minLength||
      typeof rule.maxLength==='number'&&value.length>rule.maxLength||
      typeof rule.pattern==='string'&&!new RegExp(rule.pattern).test(value)))
      return {kind:'constraint',field:name};
   if(typeof value==='number'&&(
      typeof rule.minimum==='number'&&value<rule.minimum||
      typeof rule.maximum==='number'&&value>rule.maximum))
      return {kind:'constraint',field:name};
 }
 return null;
}

export function validateJsonActionInput(schema:unknown,input:unknown,path='/steps',allowRefs=false,maxInputBytes?:unknown){
 const budget=jsonActionInputBudget(maxInputBytes);
 const issue=validateActionInputValues(schema,input,allowRefs);
 if(issue?.kind==='schema')throw new PlanError('invalid_json_action_schema',path);
 if(issue||!object(input)||Object.keys(input).length>32||
    new TextEncoder().encode(JSON.stringify(input)).byteLength>budget)
   throw new PlanError('invalid_json_action_input',issue?.field?path+'/'+issue.field:path);
}
