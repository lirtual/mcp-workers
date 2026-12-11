import {PlanError} from './plan.ts';
const object=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function actionInputReference(value:unknown):boolean{
 return object(value)&&Object.keys(value).length===1&&typeof value.ref==='string'&&
   /^(?:inputs\.[A-Za-z][A-Za-z0-9_-]{0,63}|steps\.[A-Za-z][A-Za-z0-9_-]{0,63}\.output(?:\.[A-Za-z][A-Za-z0-9_-]{0,63}){1,4})$/.test(value.ref);
}

// Input-only override. Existing output validation uses the legacy 4096-byte default.
export function jsonActionInputBudget(value:unknown):number{
 if(value===undefined)return 4096;
 if(typeof value!=='number'||!Number.isSafeInteger(value)||value<1||value>24576)
   throw new PlanError('invalid_json_action_budget');
 return value;
}
export type ActionInputIssue = {kind:'schema'|'unknown'|'required'|'too_many'|'serialized_size'|'wrong_type'|'invalid_choice'|'constraint';field?:string};

/** Validate the shared JSON Schema value rules; executors keep their own budgets and serialization. */
export function validateActionInputValues(schema:unknown,input:unknown,allowRefs:boolean|((value:unknown)=>boolean)=false):ActionInputIssue|null{
 if(!object(schema)||!object(schema.properties)||!Array.isArray(schema.required)||!object(input))
   return {kind:'schema'};
 const fields=schema.properties as Record<string,unknown>;
 for(const key of Object.keys(input))if(!Object.hasOwn(fields,key))return {kind:'unknown',field:key};
 for(const key of schema.required){
   if(typeof key!=='string')return {kind:'schema'};
   if(!Object.hasOwn(input,key))return {kind:'required',field:key};
 }
 for(const [name,value] of Object.entries(input)){
   const rule=fields[name];
   if(!object(rule))return {kind:'schema',field:name};
   if(typeof allowRefs==='function'&&allowRefs(value))continue;
   if(allowRefs===true&&actionInputReference(value))continue;
   const kind=validateActionFieldValue(rule,value);
   if(kind)return {kind,field:name};
 }
 return null;
}

type FieldIssue='schema'|'wrong_type'|'invalid_choice'|'constraint';

/** Value rules shared by public parameters and native Action values. */
export function validateActionFieldValue(rule:Record<string,unknown>,value:unknown):FieldIssue|null{
 const type=rule.type;
 if((type==='string'&&typeof value!=='string')||
    (type==='boolean'&&typeof value!=='boolean')||
    (type==='number'&&(typeof value!=='number'||!Number.isFinite(value)))||
    (type==='integer'&&!Number.isSafeInteger(value))||
    (type==='array'&&!Array.isArray(value))||
    !['string','boolean','number','integer','array',undefined].includes(type as string))
   return 'wrong_type';
 if(Array.isArray(rule.enum)&&!rule.enum.includes(value))return 'invalid_choice';
 if(typeof value==='string'){
   if(typeof rule.minLength==='number'&&value.length<rule.minLength||
      typeof rule.maxLength==='number'&&value.length>rule.maxLength)return 'constraint';
   if(typeof rule.pattern==='string'){
     try{if(!new RegExp(rule.pattern).test(value))return 'constraint';}
     catch{return 'schema';}
   }
   if(rule.format==='date'){
     if(!/^\d{4}-\d{2}-\d{2}$/.test(value))return 'constraint';
     const date=new Date(value+'T00:00:00Z');
     if(!Number.isFinite(date.getTime())||date.toISOString().slice(0,10)!==value)return 'constraint';
   }else if(rule.format!==undefined)return 'schema';
 }
 if(typeof value==='number'&&(
    typeof rule.minimum==='number'&&value<rule.minimum||
    typeof rule.maximum==='number'&&value>rule.maximum))return 'constraint';
 if(type==='array'){
   if(!object(rule.items)||rule.items.type!=='string')return 'schema';
   const values=value as unknown[];
   if(typeof rule.minItems==='number'&&values.length<rule.minItems||
      typeof rule.maxItems==='number'&&values.length>rule.maxItems)return 'constraint';
   for(const item of values){
     const issue=validateActionFieldValue(rule.items,item);
     if(issue)return issue;
   }
 }
 return null;
}

export function validateJsonActionInput(schema:unknown,input:unknown,path='/steps',allowRefs=false,maxInputBytes?:unknown){
 const budget=jsonActionInputBudget(maxInputBytes);
 const issue=validateActionInputValues(schema,input,allowRefs);
 if(issue?.kind==='schema')throw new PlanError('invalid_json_action_schema',path);
 const known=allowRefs&&object(input)
   ?Object.fromEntries(Object.entries(input).filter(([,value])=>!actionInputReference(value))):input;
 if(issue||!object(input)||Object.keys(input).length>32||
    new TextEncoder().encode(JSON.stringify(known)).byteLength>budget)
   throw new PlanError('invalid_json_action_input',issue?.field?path+'/'+issue.field:path);
}
