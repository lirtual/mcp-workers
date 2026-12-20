import {validateActionFieldValue} from './action-input-schema.ts';
import {PlanError,canonicalJsonString,type Plan} from './plan.ts';

const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
const NAME=/^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const RESERVED=new Set(['constructor','prototype','__proto__','github','attempt_id','dispatch_id','capability_id']);
export type ParameterRule=Record<string,unknown>&{type:'string'|'number'|'integer'|'boolean'|'array';required:boolean};
export type ParameterContract=Record<string,ParameterRule>;
export class WorkflowInputError extends Error{
 readonly code:string;readonly field?:string;
 constructor(code:string,field?:string){super(code);this.code=code;this.field=field;}
}
function fail(field:string,code='invalid_parameter_declaration'):never{throw new PlanError(code,'/parameters/'+field);}
export function publicParameterName(name:string):boolean{
 return NAME.test(name)&&!RESERVED.has(name.toLowerCase())&&!name.toLowerCase().startsWith('workflow_');
}
function fieldRules(raw:Record<string,unknown>,name:string,item=false):ParameterRule{
 const type=raw.type;
 if(!['string','number','integer','boolean','array'].includes(String(type))||(item&&type!=='string'))fail(name);
 const keys=['type','description',...(!item?['required','default']:[]),
  ...(type==='string'?['enum','minLength','maxLength','pattern','format',...(!item?['examples']:[])]:
    type==='array'?['items','minItems','maxItems']:
    type==='boolean'?[]:['minimum','maximum'])];
 if(Object.keys(raw).some(k=>!keys.includes(k)))fail(name);
 if(raw.description!==undefined&&typeof raw.description!=='string')fail(name);
 if(raw.required!==undefined&&typeof raw.required!=='boolean')fail(name);
 for(const [min,max,count] of [['minimum','maximum',false],['minLength','maxLength',true],['minItems','maxItems',true]] as const){
  for(const key of [min,max]){
   const v=raw[key];
   if(v!==undefined&&(typeof v!=='number'||!Number.isFinite(v)||(count&&(!Number.isSafeInteger(v)||v<0))))fail(name);
  }
  const lo=raw[min],hi=raw[max];
  if(typeof lo==='number'&&typeof hi==='number'&&lo>hi)fail(name,'empty_parameter_constraints');
 }
 if(type==='integer'&&Math.max(Number.MIN_SAFE_INTEGER,Math.ceil(Number(raw.minimum??Number.MIN_SAFE_INTEGER)))>
  Math.min(Number.MAX_SAFE_INTEGER,Math.floor(Number(raw.maximum??Number.MAX_SAFE_INTEGER))))fail(name,'empty_parameter_constraints');
 if(raw.enum!==undefined&&(!Array.isArray(raw.enum)||!raw.enum.length||
  raw.enum.some(v=>typeof v!=='string')||new Set(raw.enum).size!==raw.enum.length))fail(name);
 if(raw.pattern!==undefined){if(typeof raw.pattern!=='string')fail(name);
  try{new RegExp(raw.pattern);}catch{fail(name);}}
 if(raw.format!==undefined&&raw.format!=='date')fail(name);
 let items:Record<string,unknown>|undefined;
 if(type==='array'){
  if(!record(raw.items))fail(name);
  const {required:_,...normalizedItems}=fieldRules(raw.items,name,true);
  items=normalizedItems;
 }
 if(raw.examples!==undefined&&(!Array.isArray(raw.examples)||!raw.examples.length||
  raw.examples.some(v=>typeof v!=='string'||!v.trim())))fail(name);
 const normalized={...raw,...(items?{items}:{}),required:raw.required===true&&!Object.hasOwn(raw,'default')} as ParameterRule;
 // An inherited example may cease to fit a narrowed parameter. It is a hint,
 // not a runtime constraint or a value to supply on behalf of the caller.
 if(Array.isArray(raw.examples)){
  const examples=raw.examples.filter(v=>!validateActionFieldValue(normalized,v));
  if(examples.length)normalized.examples=examples;
  else delete normalized.examples;
 }
 if(Object.hasOwn(raw,'default')&&validateActionFieldValue(normalized,raw.default))fail(name,'invalid_parameter_default');
 if(Array.isArray(raw.enum)){
  const choices=raw.enum.filter(v=>!validateActionFieldValue(normalized,v));
  if(!choices.length)fail(name,'empty_parameter_constraints');
  normalized.enum=choices;
 }
 return normalized;
}
export function normalizeParameterContract(raw:unknown):ParameterContract{
 if(!record(raw)||Object.keys(raw).length>32)throw new PlanError('invalid_parameters','/parameters');
 const out:ParameterContract=Object.create(null);
 for(const [name,rule] of Object.entries(raw)){
  if(!publicParameterName(name))throw new PlanError('invalid_parameter_name','/parameters');
  if(!record(rule))fail(name);
  out[name]=fieldRules(rule,name);
 }
 return Object.fromEntries(Object.entries(out));
}

/** Intersect a business parameter with an independently reviewed Action field. */
export function intersectParameterRule(name:string,base:Record<string,unknown>,extra:Record<string,unknown>):ParameterRule{
 const a=fieldRules(base,name),b=extra;
 const type=b.type??a.type;
 if(type!==a.type&&!(type==='integer'&&a.type==='number')&&!(type==='number'&&a.type==='integer'))fail(name,'incompatible_parameter_type');
 const merged:Record<string,unknown>={...a,...b,type:a.type==='integer'?'integer':type,
  required:a.required||b.required===true};
 // Check the additional declaration, including overridden bounds and choices.
 const candidate={...merged};delete candidate.default;
 if(Object.hasOwn(b,'default'))candidate.default=b.default;
 if(a.items&&b.items){
  if(!record(b.items)||!record(a.items))fail(name);
  const {required:_,...item}=intersectParameterRule(name,a.items,b.items);
  merged.items=item;candidate.items=item;
 }
 fieldRules(candidate,name);
 for(const key of ['minimum','minLength','minItems'] as const)
  if(a[key]!==undefined&&b[key]!==undefined)merged[key]=Math.max(Number(a[key]),Number(b[key]));
 for(const key of ['maximum','maxLength','maxItems'] as const)
  if(a[key]!==undefined&&b[key]!==undefined)merged[key]=Math.min(Number(a[key]),Number(b[key]));
 if(Array.isArray(a.enum)&&Array.isArray(b.enum)){
  merged.enum=a.enum.filter(v=>(b.enum as unknown[]).includes(v));
  if(!(merged.enum as unknown[]).length)fail(name,'empty_parameter_constraints');
 }
 if(a.pattern!==undefined&&b.pattern!==undefined&&a.pattern!==b.pattern)
  fail(name,'multiple_parameter_patterns_unsupported');
 return fieldRules(merged,name);
}
export function reviewedActionParameter(schema:unknown,key:string,name:string):ParameterRule{
 if(!record(schema)||!record(schema.properties)||!Object.hasOwn(schema.properties,key)||
    !record(schema.properties[key])||!Array.isArray(schema.required))fail(name,'unknown_action_parameter');
 return fieldRules({...schema.properties[key],required:schema.required.includes(key)},name);
}
export function publicInputReference(value:unknown):string|null{
 if(!record(value)||Object.keys(value).length!==1||typeof value.ref!=='string'||!value.ref.startsWith('inputs.'))return null;
 const name=value.ref.slice(7);
 return publicParameterName(name)?name:null;
}
export function resolveWorkflowParameters(plan:Pick<Plan,'parameters'>,supplied:Record<string,unknown>):Record<string,unknown>{
 if(plan.parameters===undefined)return supplied;
 if(!record(supplied))throw new WorkflowInputError('invalid_inputs');
 for(const key of Object.keys(supplied)){
  if(!Object.hasOwn(plan.parameters,key))throw new WorkflowInputError('unknown_input',publicParameterName(key)?key:undefined);
 }
 const out:Record<string,unknown>=Object.create(null);
 for(const [name,rule] of Object.entries(plan.parameters)){
  if(Object.hasOwn(supplied,name))out[name]=supplied[name];
  else if(Object.hasOwn(rule,'default'))out[name]=rule.default;
  else if(rule.required)throw new WorkflowInputError('required_input',name);
  else continue;
  const issue=validateActionFieldValue(rule,out[name]);
  if(issue)throw new WorkflowInputError('invalid_input_'+issue,name);
 }
 return Object.fromEntries(Object.entries(out));
}
export function sameParameterRule(a:ParameterRule,b:ParameterRule):boolean{
 return canonicalJsonString(a)===canonicalJsonString(b);
}


/** The explicit result projection and Task output share the same closed
 * scalar/string-array shape. No defaults or inferred fields in results. */
export function normalizePublicOutputSchema(raw:unknown):Record<string,unknown>{
 if(!record(raw)||raw.type!=='object'||raw.additionalProperties!==false||
    !record(raw.properties)||!Array.isArray(raw.required)||
    Object.keys(raw).some(k=>!['type','additionalProperties','properties','required'].includes(k))||
    raw.required.some(k=>typeof k!=='string'||!Object.hasOwn(raw.properties as object,k))||
    new Set(raw.required).size!==raw.required.length)throw new PlanError('invalid_output_declaration','/output/schema');
 const required=raw.required;
 const fields=Object.fromEntries(Object.entries(raw.properties).map(([key,rule])=>{
   if(!record(rule)||Object.hasOwn(rule,'default')||Object.hasOwn(rule,'required')||Object.hasOwn(rule,'examples'))throw new PlanError('invalid_output_declaration','/output/schema');
   return [key,{...rule,required:required.includes(key)}];
 }));
 try{
   const checked=normalizeParameterContract(fields);
   return {type:'object',additionalProperties:false,
     properties:Object.fromEntries(Object.entries(checked).map(([key,{required:_,...rule}])=>[key,rule])),
     required};
 }catch{throw new PlanError('invalid_output_declaration','/output/schema');}
}
