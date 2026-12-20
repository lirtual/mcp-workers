import {taskConfigurationSchema,type TaskConfiguration} from './runtime-config.ts';
import { parseDocument, isMap } from 'yaml';
import {validateActionFieldValue} from './action-input-schema.ts';
import {normalizePublicOutputSchema} from './workflow-parameters.ts';

export type ActionInput = {
  type: 'string' | 'choice' | 'boolean' | 'number';
  required: boolean;
  description?: string;
  default?: string | boolean | number;
  options?: string[];
  /** Semantics not expressible in native workflow_dispatch. */
  rules?: Record<string,unknown>;
};
export type DiscoveredAction = {
  name: string;
  type: 'task' | 'session';
  inputs: Record<string, ActionInput>;
  publicMain?: boolean;
  outputKind?: 'tailnet'|'web'|'none'|'structured';
  outputSchema?: Record<string,unknown>;
  configuration?:TaskConfiguration;
};

/** The pre-declaration Session contract. Retain this only for older native
 * revisions and persisted Action contracts that did not carry explicit rules. */
export const LEGACY_SESSION_DURATION_RULES={type:'integer',minimum:1,maximum:300} as const;

/** Derive the shared public JSON Schema from native workflow_dispatch inputs. */
export function githubActionInputSchema(action:Pick<DiscoveredAction,'inputs'|'type'>):Record<string,unknown>{
  const {inputs}=action;
  const properties:Record<string,Record<string,unknown>>={};
  const required:string[]=[];
  for(const [name,input] of Object.entries(inputs)){
    const property:Record<string,unknown>={type:input.type==='choice'?'string':input.type};
    if(input.type==='choice'&&input.options)property.enum=input.options;
    if(input.description!==undefined)property.description=input.description;
    const rules=input.rules??(action.type==='session'&&name==='duration_minutes'
      ?LEGACY_SESSION_DURATION_RULES:undefined);
    if(rules)Object.assign(property,rules);
    if(input.default!==undefined)property.default=githubActionDefault(input);
    properties[name]=property;
    if(input.required&&input.default===undefined)required.push(name);
  }
  return {type:'object',additionalProperties:false,properties,required};
}

export function githubActionDefault(input:ActionInput):unknown{
  if(input.default===undefined)return undefined;
  return input.rules?.type==='array'?JSON.parse(String(input.default)):input.default;
}

const outputLeaf=(type:string)=>({type});
const sessionOutput=(properties:Record<string,unknown>)=>({
 type:'object',additionalProperties:false,required:['session'],properties:{
  session:{type:'object',additionalProperties:false,required:Object.keys(properties),properties},
 },
});
const REVIEWED_OUTPUTS={
 tailnet:sessionOutput({recorded_state:outputLeaf('string'),private_hostname:outputLeaf('string'),github_run_id:outputLeaf('number')}),
 web:sessionOutput({recorded_state:outputLeaf('string'),session_url:outputLeaf('string')}),
} as const;
const RESERVED = new Set(['attempt_id', 'dispatch_id', 'capability_id']);
const allowedTypes = new Set(['string', 'choice', 'boolean', 'number']);
const own = (value: unknown, key: string): unknown =>
  value && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)[key] : undefined;
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);
const literal = (value: unknown): value is string =>
  typeof value === 'string' && !value.includes('${{');
function fail(reason: string): never { throw Error('github_action_' + reason); }

const RULES_ENV='WORKFLOW_ACTION_INPUT_RULES';
const OUTPUT_SCHEMA_ENV='WORKFLOW_ACTION_OUTPUT_SCHEMA';
const CONFIGURATION_ENV='WORKFLOW_ACTION_CONFIGURATION';
/** Closed JSON object of reviewed scalar/string-array business fields. */
function taskOutputSchema(value:unknown):Record<string,unknown>{
 if(!literal(value)||new TextEncoder().encode(value).byteLength>4096)fail('invalid_output_declaration');
 let raw:unknown;
 try{raw=JSON.parse(value);}catch{fail('invalid_output_declaration');}
 try{return normalizePublicOutputSchema(raw);}
 catch{fail('invalid_output_declaration');}
}

function inputRules(value:unknown,field:ActionInput,item=false):Record<string,unknown>{
 if(!record(value)||!Object.keys(value).length)fail('invalid_input_rules');
 const type=value.type??field.type;
 const array=type==='array';
 if(value.type!==undefined&&!((type==='integer'&&field.type==='number')||
   (array&&field.type==='string')))fail('invalid_input_rules');
 if(field.type==='choice'||field.type==='boolean')fail('invalid_input_rules');
 const allowed=type==='integer'||type==='number'?['type','minimum','maximum']:
   array?['type','items','minItems','maxItems']:
   ['minLength','maxLength','pattern','format',...(item?['enum']:['examples'])];
 if(Object.keys(value).some(key=>!allowed.includes(key)))fail('invalid_input_rules');
 const bounds=(min:string,max:string,count:boolean)=>{
   for(const key of [min,max]){
     const n=value[key];
     if(n!==undefined&&(typeof n!=='number'||!Number.isFinite(n)||
       (count&&(!Number.isSafeInteger(n)||n<0))))fail('invalid_input_rules');
   }
   const lo=value[min],hi=value[max];
   if(typeof lo==='number'&&typeof hi==='number'&&lo>hi)fail('invalid_input_rules');
 };
 if(type==='integer'||type==='number')bounds('minimum','maximum',false);
 if(type==='integer'&&Math.max(Number.MIN_SAFE_INTEGER,Math.ceil(Number(value.minimum??Number.MIN_SAFE_INTEGER)))>
   Math.min(Number.MAX_SAFE_INTEGER,Math.floor(Number(value.maximum??Number.MAX_SAFE_INTEGER))))fail('invalid_input_rules');
 if(array){
   bounds('minItems','maxItems',true);
   if(!record(value.items)||value.items.type!=='string')fail('invalid_input_rules');
   const {type:_,...itemRules}=value.items;
   if(Object.keys(itemRules).length)inputRules(itemRules,{type:'string',required:false},true);
 }else if(type==='string'){
   bounds('minLength','maxLength',true);
   if(value.format!==undefined&&value.format!=='date')fail('invalid_input_rules');
   if(value.examples!==undefined&&(!Array.isArray(value.examples)||!value.examples.length||
     value.examples.some(example=>!literal(example)||!example.trim()||validateActionFieldValue({type:'string',...value},example))))
     fail('invalid_input_rules');
   if(value.pattern!==undefined){
     if(!literal(value.pattern))fail('invalid_input_rules');
     try{new RegExp(value.pattern);}catch{fail('invalid_input_rules');}
   }
   if(value.enum!==undefined&&(!Array.isArray(value.enum)||!value.enum.length||
     new Set(value.enum).size!==value.enum.length||value.enum.some(choice=>
       !literal(choice)||validateActionFieldValue({type:'string',...value},choice))))fail('invalid_input_rules');
 }
 return value;
}

function applyInputRules(raw:unknown,inputs:Record<string,ActionInput>){
 if(raw===undefined)return;
 if(!literal(raw))fail('invalid_input_rules');
 let rules:unknown;
 try{rules=JSON.parse(raw);}catch{fail('invalid_input_rules');}
 if(!record(rules)||!Object.keys(rules).length)fail('invalid_input_rules');
 for(const [name,value] of Object.entries(rules)){
   if(!Object.hasOwn(inputs,name))fail('invalid_input_rules');
   const field=inputs[name]!;
   field.rules=inputRules(value,field);
   if(field.default!==undefined){
     let valid=false;
     try{valid=validateActionFieldValue({type:field.type,...field.rules},githubActionDefault(field))===null;}
     catch{/* malformed native JSON default */}
     if(!valid)fail('invalid_default');
   }
 }
}

/** Parse the selected revision, not a default-branch copy. Never grants execution. */
export function parseGitHubAction(yaml: string): DiscoveredAction {
  if (new TextEncoder().encode(yaml).byteLength > 65536) fail('too_large');
  const doc = parseDocument(yaml, { uniqueKeys: true, strict: true, version: '1.2' });
  if (doc.errors.length || !isMap(doc.contents)) fail('invalid_yaml');
  const root = doc.toJS({ maxAliasCount: 0 }) as unknown;
  if (!record(root)) fail('invalid_yaml');
  const env = root.env;
  if (!record(env) || !literal(env.WORKFLOW_ACTION_TYPE) ||
      !['task', 'session'].includes(env.WORKFLOW_ACTION_TYPE)) fail('invalid_type');
  const kind=env.WORKFLOW_ACTION_OUTPUT_KIND;
  if(kind!==undefined&&(!literal(kind)||!['tailnet','web','none','structured'].includes(kind)||
      (env.WORKFLOW_ACTION_TYPE==='task'&&!['none','structured'].includes(kind))||
      (env.WORKFLOW_ACTION_TYPE==='session'&&!['tailnet','web'].includes(kind))))
    fail('invalid_output_declaration');
  if((kind==='structured')!==(env[OUTPUT_SCHEMA_ENV]!==undefined))fail('invalid_output_declaration');
  const structured=kind==='structured'?taskOutputSchema(env[OUTPUT_SCHEMA_ENV]):undefined;
  let configuration:TaskConfiguration|undefined;
  if(env[CONFIGURATION_ENV]!==undefined){
    const raw=env[CONFIGURATION_ENV];
    if(env.WORKFLOW_ACTION_TYPE!=='task'||!literal(raw)||raw.length>8192)fail('invalid_configuration_declaration');
    try{configuration=taskConfigurationSchema.parse(JSON.parse(raw));}
    catch{fail('invalid_configuration_declaration');}
  }
  if (env.WORKFLOW_ACTION_PUBLIC !== undefined && env.WORKFLOW_ACTION_PUBLIC !== 'true')
    fail('invalid_public_declaration');
  if (!record(root.on) || !record(root.on.workflow_dispatch)) fail('missing_dispatch');
  const triggers = Object.keys(root.on);
  if (triggers.length !== 1 || triggers[0] !== 'workflow_dispatch') fail('unsupported_trigger');
  if (!literal(root.name) || !root.name.trim() || root.name.length > 128) fail('invalid_name');
  if (!record(root.jobs) || Object.keys(root.jobs).length === 0) fail('missing_jobs');
  for (const job of Object.values(root.jobs)) {
    if (!record(job)) fail('invalid_job');
    if (own(job.env,RULES_ENV)!==undefined || own(job.env,OUTPUT_SCHEMA_ENV)!==undefined || own(job.env,CONFIGURATION_ENV)!==undefined ||
        own(job.env, 'WORKFLOW_ACTION_SELECTED_FILE') !== undefined ||
        own(job.env, 'WORKFLOW_ACTION_OUTPUT_KIND') !== undefined ||
        own(job.env, 'WORKFLOW_ACTION_PUBLIC') !== undefined ||
        own(job.env, 'WORKFLOW_ACTION_TYPE') !== undefined ||
        (record(job.steps) && own(job.steps, 'WORKFLOW_ACTION_TYPE') !== undefined)) fail('shadowed_type');
    if (Array.isArray(job.steps)) {
      for (const step of job.steps) {
        if (own(own(step,'env'),RULES_ENV)!==undefined || own(own(step,'env'),OUTPUT_SCHEMA_ENV)!==undefined || own(own(step,'env'),CONFIGURATION_ENV)!==undefined ||
            own(own(step, 'env'), 'WORKFLOW_ACTION_SELECTED_FILE') !== undefined ||
            own(own(step, 'env'), 'WORKFLOW_ACTION_TYPE') !== undefined ||
            own(own(step, 'env'), 'WORKFLOW_ACTION_PUBLIC') !== undefined ||
            own(own(step, 'env'), 'WORKFLOW_ACTION_OUTPUT_KIND') !== undefined) fail('shadowed_type');
      }
    }
  }
  const declared = root.on.workflow_dispatch.inputs ?? {};
  if (!record(declared) || Object.keys(declared).length > 13) fail('invalid_inputs');
  // GitHub rejects dispatch inputs not declared in workflow_dispatch. The
  // three agent-owned identifiers must be declared but never exposed as
  // caller-controlled Action inputs or defaults.
  if([...RESERVED].some(name=>!Object.hasOwn(declared,name))) fail('missing_identity_inputs');
  const inputs: Record<string, ActionInput> = {};
  for (const [name, raw] of Object.entries(declared)) {
    if (!/^[A-Za-z][A-Za-z0-9_]{0,63}$/.test(name)) fail('reserved_input');
    if (RESERVED.has(name.toLowerCase())) {
      if (name!==name.toLowerCase() || !record(raw) ||
          raw.type!=='string' || raw.required!==true ||
          raw.default!==undefined || raw.options!==undefined)
        fail('reserved_input');
      if(raw.description!==undefined&&
         (!literal(raw.description)||raw.description.length>1024))
        fail('reserved_input');
      continue;
    }
    if (name.toLowerCase().startsWith('workflow_')) fail('reserved_input');
    if (!record(raw) || !allowedTypes.has(raw.type as string)) fail('invalid_input_type');
    if (raw.required !== undefined && typeof raw.required !== 'boolean') fail('invalid_required');
    if (raw.description !== undefined && (!literal(raw.description) || raw.description.length > 1024)) fail('invalid_description');
    const type = raw.type as ActionInput['type'];
    const input: ActionInput = { type, required: raw.required === true };
    if (typeof raw.description === 'string') input.description = raw.description;
    if (type === 'choice') {
      if (!Array.isArray(raw.options) || raw.options.length === 0 ||
          raw.options.some(x => !literal(x)) || new Set(raw.options).size !== raw.options.length) fail('invalid_choices');
      input.options = raw.options;
    } else if (raw.options !== undefined) fail('invalid_choices');
    if (raw.default !== undefined) {
      const value = raw.default;
      if ((type === 'boolean' && typeof value !== 'boolean') ||
          (type === 'number' && (typeof value !== 'number' || !Number.isFinite(value))) ||
          ((type === 'string' || type === 'choice') && !literal(value)) ||
          (type === 'choice' && !input.options?.includes(value as string))) fail('invalid_default');
      input.default = value as string | boolean | number;
    }
    inputs[name] = input;
    if (Object.keys(inputs).length > 10) fail('invalid_inputs');
  }
  applyInputRules(env[RULES_ENV],inputs);
  if (env.WORKFLOW_ACTION_TYPE === 'session') {
    // One physical Job owns Ready, Tailscale and cleanup. The Runner itself
    // must stop the session at or before 300 minutes FROM JOB START, not
    // depend on best-effort Worker polling or a second scheduling service.
    const jobs=Object.values(root.jobs);
    if (jobs.length!==1) fail('session_requires_one_job');
    const job=jobs[0];
    const timeout=own(job,'timeout-minutes');
    // 360-minute GitHub Job guard leaves time for first-step 300-minute
    // expiry, normal shutdown, and best-effort cleanup.
    if(timeout !== 360)fail('invalid_session_timeout');
    const duration=inputs.duration_minutes;
    if(!duration || duration.type!=='number' ||
       duration.required || !Number.isSafeInteger(duration.default) ||
       (duration.default as number)<1 || (duration.default as number)>300)
      fail('invalid_session_duration');
    // A declaration may narrow the public lifetime, but cannot promise a
    // fractional or unbounded Session outside the Runner's real limits.
    if(duration.rules&&(duration.rules.type!=='integer'||
      typeof duration.rules.minimum!=='number'||duration.rules.minimum<1||
      typeof duration.rules.maximum!=='number'||duration.rules.maximum>300))
      fail('invalid_session_duration');
  }
  // No native GitHub workflow currently consumes the old encrypted-locator
  // selected-file capability; reject attempts to reintroduce it.
  if(env.WORKFLOW_ACTION_SELECTED_FILE!==undefined)fail('retired_selected_file');
  return { name: root.name, type: env.WORKFLOW_ACTION_TYPE as 'task' | 'session', inputs,
    publicMain: env.WORKFLOW_ACTION_PUBLIC === 'true',
    ...(configuration?{configuration}:{}),
    ...(kind===undefined?{}:{outputKind:kind as 'tailnet'|'web'|'none'|'structured'}),
    ...(kind==='tailnet'||kind==='web'?{outputSchema:REVIEWED_OUTPUTS[kind]}:structured?{outputSchema:structured}:{}),
};
}
