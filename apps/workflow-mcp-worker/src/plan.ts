import {cloudflareBusinessInput} from './cloudflare-public-inputs.ts';
import {normalizeParameterContract,normalizePublicOutputSchema,publicInputReference,type ParameterContract} from './workflow-parameters.ts';
import {validateJsonActionInput} from './action-input-schema.ts';
import YAML from 'yaml';
import {DOWNLOAD_COMPLETED_TEXT} from './download-notification-executor.ts';
import {HTTP_FIELDS,isHttpSecretRef,prepareHttp} from './http-action.ts';
import {cloudflareActionManifest,TRUSTED_BARK_SESSION_WORKFLOW_PATHS,TRUSTED_WEIXIN_SESSION_WORKFLOW_PATHS,isRetiredWeixinAction} from './cloudflare-action-contract.ts';
import {parseUtcCron, type CronTrigger} from './cron.ts';
import { publicMcpEndpoint, PRODUCTION_PORTAL_ENDPOINT } from './mcp-public-fetch.ts';
import {reviewedWriteArguments,reviewedDispatchCallback} from './mcp-write-contract.ts';
import {isForeachTaskInputRef,isSessionDurationInputRef} from './github-action-inputs.ts';
import type {DiscoveredAction} from './github-action-contract.ts';
import {isDynamicMainAction} from './github-action-main.ts';
import {isWellFormedWorkflowGitHubRepository} from './workflow-github-executor.ts';

/** Compiler-owned supported Action kinds; discovery must not invent others. */
export const SUPPORTED_STEP_USES = ['result.emit','mcp.call','github.run','action.run','http.request'] as const;
/** New Draft definitions advertise only the public syntax; internal Plans retain github.run. */
export const PUBLIC_STEP_USES = SUPPORTED_STEP_USES.filter(use=>use!=='github.run');
export const PLAN_LIMITS = Object.freeze({definitionBytes:32768,maxSteps:32,maxInputs:32,maxParallel:8,maxRepeat:8,maxForeachItems:8,maxForeachTemplateSteps:4,maxWaitSeconds:300,maxEventWaitSeconds:3600});
export function isSupportedStepUse(value:unknown):value is (typeof SUPPORTED_STEP_USES)[number]{
  return typeof value==='string' && (SUPPORTED_STEP_USES as readonly string[]).includes(value);
}

export class PlanError extends Error {
  code: string;
  path: string;
  constructor(message: string, path = '/') {
    super(message);
    this.name = 'PlanError';
    this.path = path;
    // Keep a known compiler code. Do not replace it with the generic label,
    // or Publish hides the reason behind invalid_definition.
    this.code = /^[a-z0-9_]{1,80}$/.test(message) ? message : 'invalid_definition';
  }
}
/** Narrow source-syntax check used by Draft writes without requiring a valid Plan. */
function rejectRetiredPublicActions(steps:unknown[]){
  // A published Plan is immutable and executed directly. Only new source
  // definitions pass this gate; nested Foreach/repeat templates are included.
  for(const [i,entry] of steps.entries()){
    if(!entry||typeof entry!=='object'||Array.isArray(entry))continue;
    const step=entry as Record<string,unknown>;
    if(step.approval!==undefined)
      throw new PlanError('runtime_approval_retired','/steps/'+i+'/approval');
    if(step.uses==='github.run')
      throw new PlanError('github_run_retired_use_action_run','/steps/'+i+'/uses');
    const template=step.template;
    if(!template||typeof template!=='object'||Array.isArray(template))continue;
    const body=template as Record<string,unknown>;
    if(body.uses==='github.run')
      throw new PlanError('github_run_retired_use_action_run','/steps/'+i+'/template/uses');
    if(Array.isArray(body.steps))for(const [j,child] of body.steps.entries()){
      if(child&&typeof child==='object'&&!Array.isArray(child)&&
         (child as {uses?:unknown}).uses==='github.run')
        throw new PlanError('github_run_retired_use_action_run',
          '/steps/'+i+'/template/steps/'+j+'/uses');
    }
  }

}

export function assertPublicActionSyntax(source:string){
  // Drafts may be incomplete or invalid while editing. Validation still owns
  // full compilation; only obsolete executable syntax is rejected on write.
  if(new TextEncoder().encode(source).byteLength>PLAN_LIMITS.definitionBytes)return;
  let raw:unknown;
  try{
    const doc=YAML.parseDocument(source,{uniqueKeys:true,strict:true});
    if(doc.errors.length)return;
    raw=doc.toJS({maxAliasCount:16});
  }catch{return;}
  if(raw&&typeof raw==='object'&&!Array.isArray(raw)&&
     Array.isArray((raw as {steps?:unknown}).steps))
    rejectRetiredPublicActions((raw as {steps:unknown[]}).steps);
}

export type Step = {
  id: string; uses: 'result.emit' | 'mcp.call' | 'github.run' | 'action.run' | 'http.request' | 'flow.foreach' | 'flow.child' | 'flow.wait' | 'flow.wait_event' | 'flow.loop'; needs: string[];
  needs_policy?: 'allow_skipped';
  callback_step?: string;
  with: Record<string, unknown>; if?: unknown; approval?: {required:true};
  compensate?: {kind:'github.session.cancel'};
};
/** The only permitted two-Cloudflare-Action Plan: a manual business effect followed
 * by one optional, source-bound owner notification. No generic action chaining. */
/** Only the three new Ready notifications are auxiliary. Existing Chrome,
 * OpenList and download Plans retain their original result semantics. */
export function isAuxiliarySessionBark(plan:Pick<Plan,'name'|'steps'|'triggers'|'saga'>):boolean{
 if(plan.steps.length!==2||plan.triggers?.length||plan.saga)return false;
 const allowed:Record<string,string>={
  ubuntu:'.github/workflows/ubuntu.yml',
  windows:'.github/workflows/windows.yml',
  'code-server':'.github/workflows/code-server.yml',
 };
 const [business,notify]=plan.steps;
 if(business?.uses!=='github.run'||business.needs?.length||business.if!==undefined||
    business.approval!==undefined||business.needs_policy!==undefined||
    business.with.capability!=='github.action'||
    (business.with.action as {type?:unknown;workflowPath?:unknown}|undefined)?.type!=='session'||
    (business.with.action as {workflowPath?:unknown}|undefined)?.workflowPath!==allowed[plan.name]||
    notify?.uses!=='action.run'||notify.with.executor!=='cloudflare'||
    notify.with.provider!=='bark'||notify.with.action!=='bark.send_notification'||
    notify.needs?.length!==1||notify.needs[0]!==business.id||notify.if!==undefined||
    notify.approval!==undefined||notify.needs_policy!==undefined)return false;
 const input=notify.with.input;
 if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).sort().join(',')!=='notification,session_step_id'||
    (input as {session_step_id?:unknown}).session_step_id!==business.id)return false;
 const notification=(input as {notification?:unknown}).notification;
 return notification!==null&&typeof notification==='object'&&!Array.isArray(notification)&&
    Object.keys(notification).length===1&&
    (notification as {body?:unknown}).body==='Completed';
}
export function auxiliaryBarkStepId(plan:Plan):string|null{
 return isAuxiliarySessionBark(plan)?
  plan.steps[1]!.id:null;
}
export type ReadonlyOperation = { endpoint:string; tool:string; scope:'read'|'write'; schema_digest:string };
export type WebhookTrigger = {type:'webhook';id?:string;token_sha256:string};
export type GithubEventName='push'|'release'|'issues'|'pull_request'|'workflow_run'|'repository_dispatch';
export type GithubEventTrigger = {type:'github_event';id?:string;repository:string;repository_id:number;event:GithubEventName;ref:string;workflow_ref?:string;workflow_path:string};
export const GITHUB_EVENT_PATTERNS=Object.freeze({
  repository:/^(?!.*\.\.)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  ref:/^(?:(?:refs\/(?:heads|tags)\/(?:\*|(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}))|refs\/pull\/(?:\*|[1-9][0-9]{0,8})\/merge)$/,
  workflow_ref:/^refs\/(?:heads|tags)\/(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}$/,
  workflow_path:/^\.github\/workflows\/(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,100}\.ya?ml$/,
});
export type EmailTrigger = {type:'email';id?:string;address:string};
export type PollTrigger={type:'poll';id:string;interval_minutes:number;source:Record<string,unknown>;items_path:string;id_field:string;initial:'baseline'|'process';watch_fields:string[];batch_size:number;input?:string;pagination?:{cursor_field:string;request_field:string;max_pages:number;progress_field?:string;progress_request_field?:string}};
export const emailAddressPattern=/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export type WorkflowTrigger = CronTrigger | WebhookTrigger | GithubEventTrigger | EmailTrigger | PollTrigger;
export type PublicWorkflowOutput={step:string;schema?:Record<string,unknown>}|null;
export type Plan = { version: 1; output?:PublicWorkflowOutput; name: string; steps: Step[]; saga?:{on:('failure'|'cancel')[]}; saga_compensation_approved?:true; inputs?: Record<string, unknown>; parameters?:ParameterContract; triggers?: WorkflowTrigger[]; mcp_approvals?: ReadonlyOperation[]; mcp_target_risks_accepted?: true; mcp_write_execution_approved?:true; mcp_connection_generation?: number; github_execution_approved?: true; cloudflare_execution_approved?: true; cloudflare_action_approvals?:Array<{executor:'cloudflare';provider:string;action:string;contract_digest:string;deployment_id:string}>;  github_action_approvals?: Array<{repository:string;repositoryId:number;workflowId:number;workflowPath:string;commitSha:string;type:'task'|'session';contractDigest:string}>; github_dynamic_input_contracts?:Record<string,DiscoveredAction>; child_approvals?:Array<{workflow_id:string;version_id:string;digest:string}>; cloudflare_action_contracts?:Record<string,Record<string,unknown>> };
const SAFE_ID = /^[a-zA-Z][a-zA-Z0-9_-]{0,63}$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const OBJECT_PROTOTYPE_KEYS = new Set(['constructor','toString','toLocaleString','valueOf','hasOwnProperty','isPrototypeOf','propertyIsEnumerable']);
const RESERVED = new Set(['eval','javascript','script','code','shell','endpoint','url','command','function']);
const KNOWN_UNSUPPORTED_FIELDS = new Set([
  'saga','repeat','expand','approval','foreach','while',
  'child','child_workflow','wait','sleep','delay','steps',
]);
const keys = (o: Record<string, unknown>, allowed: string[], basePath = '/') => {
  for (const key of Object.keys(o)) if (!allowed.includes(key)) {
    // Keep arbitrary user-supplied keys out of API paths and messages.
    const path = KNOWN_UNSUPPORTED_FIELDS.has(key)
      ? (basePath === '/' ? '' : basePath) + '/' + key : basePath;
    throw new PlanError('unsupported_field:'+key,path);
  }
};
function object(value: unknown, message: string): Record<string, unknown> {
  if(!value || typeof value !== 'object' || Array.isArray(value)) throw new PlanError(message);
  return value as Record<string, unknown>;
}
function refCheck(ref: string, step?: {id:string;needs:string[]}, allowItem=false, path='/', allowTrigger=false, allowTriggerCondition=false) {
  const parts=ref.split('.');
  if(parts.length<2 || parts.slice(1).some(p=>!SAFE_ID.test(p)||['__proto__','constructor','prototype'].includes(p))) throw new PlanError('invalid_reference',path);
  if(parts[0]==='inputs') return;
  if(allowTriggerCondition&&['trigger.type','trigger.utc_date'].includes(ref))return;
  if(allowTrigger&&( /^trigger\.(?:source_id|source_type|event_id)(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})*$/.test(ref)||
      /^trigger\.(?:event|events|previous|changed_fields)(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})*$/.test(ref)))return;
  if(allowItem&&parts[0]==='item'&&['value','index'].includes(parts[1])&&
     (parts[1]==='value'||parts.length===2))return;
  if(parts[0]==='steps' && step && step.needs.includes(parts[1]) && parts.length>=3 && ['status','output'].includes(parts[2])) return;
  throw new PlanError('invalid_step_reference',path);
}
function expression(v: unknown, step?: {id:string; needs:string[]}, depth=0, opaqueKeys=false, allowItem=false, path='/', allowTrigger=false, allowTriggerCondition=false): void {
  if(depth>15) throw new PlanError('expression_too_deep',path);
  if(v===null || typeof v==='string'||typeof v==='number'||typeof v==='boolean') return;
  if(Array.isArray(v)) { if(v.length>100) throw new PlanError('expression_too_large',path); for(const [index,x] of v.entries()) expression(x,step,depth+1,opaqueKeys,allowItem,path+'/'+index,allowTrigger,allowTriggerCondition); return; }
  if(!v||typeof v!=='object')throw new PlanError('invalid_expression',path);
  const o=object(v,'invalid_expression');
  const names=Object.keys(o);
  if(names.length===1 && names[0]==='ref'){
    if(typeof o.ref!=='string') throw new PlanError('invalid_reference',path+'/ref');
    refCheck(o.ref,step,allowItem,path+'/ref',allowTrigger,allowTriggerCondition);return;
  }
  if(names.length===1 && ['matches','extract','concat'].includes(names[0])){
    const op=names[0],arg=o[op];
    if(op==='concat'){
      if(!Array.isArray(arg)||!arg.length||arg.length>100)throw new PlanError('invalid_operator',path+'/concat');
      for(const [index,x] of arg.entries())expression(x,step,depth+1,opaqueKeys,allowItem,path+'/concat/'+index,allowTrigger,allowTriggerCondition);
    }else{
      if(!Array.isArray(arg)||arg.length<2||arg.length>3)throw new PlanError('invalid_operator',path+'/'+op);
      textPattern(arg[1],arg.length===3?arg[2]:'',path+'/'+op);
      expression(arg[0],step,depth+1,opaqueKeys,allowItem,path+'/'+op+'/0',allowTrigger,allowTriggerCondition);
    }
    return;
  }
  if(names.length===1 && ['eq','ne','gt','lt','and','or','not'].includes(names[0])) {
    const op=names[0], arg=o[op];
    if(op==='not'){expression(arg,step,depth+1,opaqueKeys,allowItem,path+'/not',allowTrigger,allowTriggerCondition);return;}
    if(!Array.isArray(arg)||arg.length<(op==='and'||op==='or'?1:2)||arg.length>(op==='and'||op==='or'?16:2))throw new PlanError('invalid_operator',path+'/'+op);
    for(const [index,x] of arg.entries())expression(x,step,depth+1,opaqueKeys,allowItem,path+'/'+op+'/'+index,allowTrigger,allowTriggerCondition);
    return;
  }
  for(const [name,x] of Object.entries(o)){
    if(name==='__proto__'||name==='prototype'||name==='constructor')throw new PlanError('invalid_argument_key',path);
    if(!opaqueKeys&&RESERVED.has(name.toLowerCase()))throw new PlanError('unsafe_expression',path);
    // Arbitrary object keys may contain secrets; only include a known schema key in a public path.
    expression(x,step,depth+1,opaqueKeys,allowItem,
      ['data','arguments','inputs','notification'].includes(name)?path+'/'+name:path,allowTrigger,allowTriggerCondition);
  }
}
// Only prove facts about locally literal outputs or a source-reviewed, closed
// Provider schema. In particular an inline MCP output_schema is caller supplied
// and is NOT evidence of the remote tool result until Publish/runtime review.
type KnownOutput = {known:false}|{known:true;type:string};
const unknownOutput:KnownOutput={known:false};
const typeOf=(value:unknown)=>value===null?'null':Array.isArray(value)?'array':typeof value;
const expressionOperators=new Set(['ref','eq','ne','gt','lt','and','or','not','matches','extract','concat']);
function textPattern(pattern:unknown,flags:unknown,path='/'):RegExp{
  // Patterns are authored in the immutable Plan, never supplied by external input.
  if(typeof pattern!=='string'||typeof flags!=='string'||!/^[imsu]*$/.test(flags))
    throw new PlanError('invalid_text_pattern',path);
  try{return new RegExp(pattern,flags);}catch{throw new PlanError('invalid_text_pattern',path);}
}
function literalOutputAt(value:unknown,fields:string[],path:string):KnownOutput {
  for(const field of fields){
    if(value&&typeof value==='object'&&!Array.isArray(value)){
      const record=value as Record<string,unknown>;
      if(Object.keys(record).length===1&&expressionOperators.has(Object.keys(record)[0]!))return unknownOutput;
      if(!Object.hasOwn(record,field))throw new PlanError('unknown_output_field',path);
      value=record[field];
    }else throw new PlanError('unknown_output_field',path);
  }
  if(value&&typeof value==='object'&&!Array.isArray(value)&&
     Object.keys(value).length===1&&expressionOperators.has(Object.keys(value)[0]!))return unknownOutput;
  return {known:true,type:typeOf(value)};
}
function declaredOutputAt(schema:unknown,fields:string[],path:string):KnownOutput {
  let current:unknown=schema;
  for(const field of fields){
    if(!current||typeof current!=='object'||Array.isArray(current))return unknownOutput;
    const shape=current as Record<string,unknown>;
    if(shape.type!=='object'||!shape.properties||typeof shape.properties!=='object'||
       Array.isArray(shape.properties)||shape.additionalProperties!==false)return unknownOutput;
    if(!Object.hasOwn(shape.properties,field))throw new PlanError('unknown_output_field',path);
    current=(shape.properties as Record<string,unknown>)[field];
  }
  if(!current||typeof current!=='object'||Array.isArray(current))return unknownOutput;
  const shape=current as Record<string,unknown>;
  if(typeof shape.type==='string')return {known:true,type:shape.type};
  if(Array.isArray(shape.enum)&&shape.enum.length>0){
    const types=new Set(shape.enum.map(typeOf));
    if(types.size===1)return {known:true,type:[...types][0]!};
  }
  return unknownOutput;
}
export async function validateStaticOutputReferences(steps:Step[],trustedManifests:Record<string,Record<string,unknown>>={},
  trustedGitHubContracts:Record<string,DiscoveredAction>={}):Promise<void>{
  const manifests=new Map<string,Record<string,unknown>>();
  for(const s of steps)if(s.uses==='action.run'){
    const kind=s.with.action==='weixin.notify_download'?'download':s.with.provider==='bark'?'bark':'unified-generic';
    manifests.set(s.id,trustedManifests[s.id]??await cloudflareActionManifest(kind));
  }
  type Scope={steps:Step[];contracts:Record<string,DiscoveredAction>};
  const knownRef=(ref:string,path:string,scope?:Scope):KnownOutput=>{
    const parts=ref.split('.');
    if(parts[0]!=='steps'||parts[2]!=='output'||parts.length<3)return unknownOutput;
    const local=scope?.steps.find(s=>s.id===parts[1]);
    const producer=local??steps.find(s=>s.id===parts[1]);
    if(producer?.uses==='result.emit')return literalOutputAt(producer.with.data,parts.slice(3),path);
    if(producer?.uses==='github.run'){
      const source=local?scope?.contracts[producer.id]:trustedGitHubContracts[producer.id];
      if(!source)return unknownOutput; // Historic no-schema contracts stay readable.
      if(!source.outputSchema)throw new PlanError('unknown_output_field',path);
      return declaredOutputAt(source.outputSchema,parts.slice(3),path);
    }
    if(producer?.uses==='action.run'){
      const schema=manifests.get(producer.id)?.output_schema;
      if(schema===undefined)throw new PlanError('unknown_output_field',path);
      return declaredOutputAt(schema,parts.slice(3),path);
    }
    return unknownOutput;
  };
  const visit=(value:unknown,path:string,expectedNumeric=false,scope?:Scope):void=>{
    if(!value||typeof value!=='object')return;
    if(Array.isArray(value)){
      value.forEach((entry,i)=>visit(entry,path+'/'+i,expectedNumeric,scope));return;
    }
    const record=value as Record<string,unknown>, names=Object.keys(record);
    if(names.length===1&&names[0]==='ref'&&typeof record.ref==='string'){
      const known=knownRef(record.ref,path+'/ref',scope);
      if(expectedNumeric&&known.known&&!['number','integer'].includes(known.type))
        throw new PlanError('incompatible_output_type',path+'/ref');
      return;
    }
    for(const [key,child] of Object.entries(record)){
      if((key==='gt'||key==='lt')&&names.length===1&&Array.isArray(child)){
        child.forEach((item,i)=>visit(item,path+'/'+key+'/'+i,true,scope));
      }else visit(child,['ref','eq','ne','gt','lt','and','or','not','data','arguments','inputs','notification'].includes(key)?path+'/'+key:path,false,scope);
    }
  };
  for(const [index,s] of steps.entries()){
    const path='/steps/'+index;
    if(s.uses==='result.emit'){visit(s.with.data,path+'/with/data');if(s.with.require!==undefined)visit(s.with.require,path+'/with/require');}
    else if(s.uses==='mcp.call')visit(s.with.arguments,path+'/with/arguments');
    else if(s.uses==='github.run')visit((s.with.action as Record<string,unknown>).inputs,path+'/with/action/inputs');
    else if(s.uses==='flow.child')visit(s.with.inputs,path+'/with/inputs');
    else if(s.uses==='http.request')visit(s.with,path+'/with');
    else if(s.uses==='action.run'){
      if(s.with.provider==='bark')visit((s.with.input as Record<string,unknown>).notification,path+'/with/input/notification');
      else if(trustedManifests[s.id])visit(s.with.input,path+'/with/input');
    }
    if(s.if!==undefined)visit(s.if,path+'/if');
    if(s.uses==='flow.foreach'&&Array.isArray(s.with.templates)){
      const children=s.with.templates as Step[];
      const contract=trustedGitHubContracts[s.id];
      // Historical untyped template receipts have no provable field schema.
      // Apply the existing static checker only to declared Task output.
      if(contract?.outputKind==='structured'||contract?.outputKind==='none'){
        const contracts=Object.fromEntries(children.filter(c=>c.uses==='github.run').map(c=>[c.id,contract]));
        for(const [i,child] of children.entries()){
          const scope={steps:children.slice(0,i),contracts};
          const childPath=path+'/with/templates/'+i;
          if(child.uses==='result.emit')visit(child.with.data,childPath+'/with/data',false,scope);
          if(child.uses==='mcp.call')visit(child.with.arguments,childPath+'/with/arguments',false,scope);
          if(child.if!==undefined)visit(child.if,childPath+'/if',false,scope);
        }
      }
    }
  }
}
// YAML accepts .nan/.inf, but JSON persistence silently changes them to null.
// Reject these before computing an immutable Published Plan digest.
function validateFiniteNumbers(v: unknown, depth=0): void {
  if(depth>32)throw new PlanError('definition_too_deep');
  if(typeof v==='number' && !Number.isFinite(v))throw new PlanError('non_finite_number');
  if(Array.isArray(v)) {for(const child of v)validateFiniteNumbers(child,depth+1);}
  else if(v && typeof v==='object') {
    for(const child of Object.values(v))validateFiniteNumbers(child,depth+1);
  }
}
function canonical(v: unknown): unknown {
  if(Array.isArray(v)) return v.map(canonical);
  if(v && typeof v==='object') return Object.fromEntries(Object.entries(v as Record<string,unknown>).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>[k,canonical(x)]));
  return v;
}
export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonical(value));
}

// Bind an owner's reviewed MCP tool contract to a Published Plan. Key order
// is irrelevant; changes in either schema fail closed before tools/call.
export async function toolSchemaDigest(inputSchema:unknown, outputSchema?:unknown):Promise<string>{
  if(!inputSchema||typeof inputSchema!=='object'||Array.isArray(inputSchema)||
     (inputSchema as Record<string,unknown>).type!=='object'||
     (outputSchema!==undefined&&(!outputSchema||typeof outputSchema!=='object'||Array.isArray(outputSchema)||
       (outputSchema as Record<string,unknown>).type!=='object')))
    throw new PlanError('invalid_tool_schema');
  validateFiniteNumbers(inputSchema);
  if(outputSchema!==undefined)validateFiniteNumbers(outputSchema);
  const serial=canonicalJsonString({inputSchema,outputSchema:outputSchema??null});
  if(new TextEncoder().encode(serial).byteLength>8192)throw new PlanError('tool_schema_too_large');
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(serial));
  return [...new Uint8Array(hash)].map(v=>v.toString(16).padStart(2,'0')).join('');
}
export function evaluateExpression(v: unknown, ctx: {inputs:Record<string,unknown>;steps:Record<string,{status:string;output?:unknown}>;item?:{value:unknown;index:number};trigger?:{type:'cron'|'manual'|'other'|'email';utc_date?:string;source_id?:string;source_type?:string;event_id?:string;event?:unknown;events?:unknown[];previous?:unknown;changed_fields?:string[]}},requireResolvedRefs=false): any {
  if(Array.isArray(v))return v.map(x=>evaluateExpression(x,ctx,requireResolvedRefs));
  if(v===null||typeof v!=='object')return v;
  const o=v as Record<string,unknown>;
  if(Object.keys(o).length===1){
    if('ref' in o) {let parts=String(o.ref).split('.');let value:any=parts[0]==='inputs'?ctx.inputs:parts[0]==='item'?ctx.item:parts[0]==='steps'?ctx.steps:parts[0]==='trigger'?ctx.trigger:undefined; for(const p of parts.slice(1)) {if(value===null||(typeof value!=='object'&&typeof value!=='function')||!Object.hasOwn(value,p)){if(requireResolvedRefs)throw new PlanError('unresolved_required_reference');return undefined;}value=value[p];}if(value===undefined&&requireResolvedRefs)throw new PlanError('unresolved_required_reference');return value;}
    if('matches' in o||'extract' in o){
      const match='matches' in o;
      const args=o[match?'matches':'extract'];
      if(!Array.isArray(args)||args.length<2||args.length>3)throw new PlanError('invalid_operator');
      const input=evaluateExpression(args[0],ctx,requireResolvedRefs);
      const pattern=textPattern(args[1],args.length===3?args[2]:'');
      if(typeof input!=='string')throw new PlanError('invalid_text_operand');
      if(match)return pattern.test(input);
      const result=pattern.exec(input);
      return result===null?null:result.length>1?result[1]??null:result[0];
    }
    if('concat' in o){
      if(!Array.isArray(o.concat)||!o.concat.length||o.concat.length>100)throw new PlanError('invalid_operator');
      return o.concat.map(x=>{
        const value=evaluateExpression(x,ctx,requireResolvedRefs);
        if(typeof value!=='string'&&typeof value!=='boolean'&&!(typeof value==='number'&&Number.isFinite(value)))
          throw new PlanError('invalid_text_operand');
        return String(value);
      }).join('');
    }
    if('eq' in o) {const [a,b]=(o.eq as unknown[]).map(x=>evaluateExpression(x,ctx,requireResolvedRefs));return a===b;}
    if('ne' in o) {const [a,b]=(o.ne as unknown[]).map(x=>evaluateExpression(x,ctx,requireResolvedRefs));return a!==b;}
    if('gt' in o) {const [a,b]=(o.gt as unknown[]).map(x=>evaluateExpression(x,ctx,requireResolvedRefs));return typeof a==='number'&&typeof b==='number'&&a>b;}
    if('lt' in o) {const [a,b]=(o.lt as unknown[]).map(x=>evaluateExpression(x,ctx,requireResolvedRefs));return typeof a==='number'&&typeof b==='number'&&a<b;}
    if('and' in o)return (o.and as unknown[]).every(x=>evaluateCondition(x,ctx,requireResolvedRefs));
    if('or' in o)return (o.or as unknown[]).some(x=>evaluateCondition(x,ctx,requireResolvedRefs));
    if('not' in o)return !evaluateCondition(o.not,ctx,requireResolvedRefs);
  }
  return Object.fromEntries(Object.entries(o).map(([k,x])=>[k,evaluateExpression(x,ctx,requireResolvedRefs)]));
}
export function evaluateCondition(condition: unknown, ctx: {inputs:Record<string,unknown>;steps:Record<string,{status:string;output?:unknown}>;item?:{value:unknown;index:number};trigger?:{type:'cron'|'manual'|'other'|'email';utc_date?:string;source_id?:string;source_type?:string;event_id?:string;event?:unknown;events?:unknown[];previous?:unknown;changed_fields?:string[]}},requireResolvedRefs=false): boolean {
  const value=evaluateExpression(condition,ctx,requireResolvedRefs);
  if(typeof value!=='boolean')throw new PlanError('non_boolean_condition');
  return value;
}
export const evaluateArguments=evaluateExpression;
/** Resolve exactly one reviewer-pinned Task child, never an arbitrary caller ID.
 * The compiler already reserves all possible identities and prevents collisions.
 * Session Action lifecycle is deliberately not supported here.
 */
export function publishedForeachTaskController(plan:Plan,stepId:string):Step|undefined{
  if(!Array.isArray(plan.steps))return undefined;
  for(const controller of plan.steps){
    if(controller.uses!=='flow.foreach')continue;
    const config=controller.with,child=(Array.isArray(config.templates)?
      (config.templates as Array<{id?:unknown;uses?:unknown;with?:unknown}>).find(c=>c.uses==='github.run'):
      config.template) as {id?:unknown;uses?:unknown;with?:unknown}|undefined;
    if(child?.uses!=='github.run'||typeof child.id!=='string'||
       !Number.isSafeInteger(config.max_items)||Number(config.max_items)<1||
       Number(config.max_items)>PLAN_LIMITS.maxForeachItems)continue;
    for(let i=0;i<Number(config.max_items);i++)
      if(stepId===controller.id+'_'+i+'_'+child.id)return controller;
  }
  return undefined;
}
export function publishedGitHubActionStep(plan:Plan,stepId:string):Step|undefined{
  if(!Array.isArray(plan.steps))return undefined;
  const ordinary=plan.steps.find(s=>s.id===stepId);
  if(ordinary)return ordinary.uses==='github.run'?ordinary:undefined;
  for(const controller of plan.steps){
    if(controller.uses!=='flow.foreach')continue;
    const config=controller.with;
    const child=(Array.isArray(config.templates)?
      (config.templates as Array<{id?:unknown;uses?:unknown;with?:unknown}>)
        .find(c=>c.uses==='github.run'):config.template) as
      {id?:unknown;uses?:unknown;with?:unknown}|undefined;
    if(child?.uses!=='github.run'||typeof child.id!=='string'||
       !Number.isSafeInteger(config.max_items)||Number(config.max_items)<1||
       Number(config.max_items)>PLAN_LIMITS.maxForeachItems)continue;
    const withData=child.with as Record<string,unknown>|undefined;
    if(withData?.capability!=='github.action'||!withData.action||
       (withData.action as {type?:unknown}).type!=='task')continue;
    for(let i=0;i<Number(config.max_items);i++){
      if(stepId===controller.id+'_'+i+'_'+child.id)
        return {id:stepId,uses:'github.run',needs:controller.needs,with:withData};
    }
  }
  return undefined;
}

function checkGitHubActionWith(withData:Record<string,unknown>,path:string,parameters?:ParameterContract):void{
  keys(withData,['capability','action'],path);
  if(withData.capability!=='github.action')
    throw new PlanError('unsupported_github_capability',path+'/capability');
  const action=object(withData.action,'invalid_github_action');
  keys(action,['repository','repositoryId','workflowId','workflowPath','commitSha','type','contractDigest','ref','inputs'],path+'/action');
  if(typeof action.repository!=='string'||!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(action.repository)||
     !Number.isSafeInteger(action.repositoryId)||Number(action.repositoryId)<=0||
     !Number.isSafeInteger(action.workflowId)||Number(action.workflowId)<=0||
     typeof action.workflowPath!=='string'||!/^\.github\/workflows\/[A-Za-z0-9_.-]+\.ya?ml$/.test(action.workflowPath)||
     typeof action.commitSha!=='string'||!/^[a-f0-9]{40}$/i.test(action.commitSha)||
     typeof action.ref!=='string'||!(
       /^refs\/tags\/[A-Za-z0-9][A-Za-z0-9._\/-]{0,190}$/.test(action.ref)||
       isDynamicMainAction(action as Parameters<typeof isDynamicMainAction>[0],action.ref))||
     action.ref.includes('..')||action.ref.includes('//')||action.ref.endsWith('/')||
     !['task','session'].includes(String(action.type))||
     typeof action.contractDigest!=='string'||!/^[a-f0-9]{64}$/i.test(action.contractDigest))
    throw new PlanError('invalid_github_action',path+'/action');
  const inputs=object(action.inputs,'invalid_github_action_inputs');
  for(const [name,value] of Object.entries(inputs)){
    if(action.type==='session'&&name==='profile_mode')throw new PlanError('session_profile_mode_retired',path+'/action/inputs/'+name);
    if(typeof value==='string'||typeof value==='boolean'||
       (typeof value==='number'&&Number.isFinite(value)))continue;
    if(action.type==='session'&&name==='duration_minutes'&&
       (parameters===undefined?isSessionDurationInputRef(value):publicInputReference(value)!==null))continue;
    // Foreach Task templates have their own exact item-ref validator,
    // preserving its detailed fail-closed rejection errors.
    if(action.type==='task')continue;
    throw new PlanError('invalid_github_action_inputs',path+'/action/inputs/'+name);
  }
}

// HTTP uses the regular expression grammar plus literal business-secret
// references and string concatenation for URL/header composition.
function httpExpression(value:unknown,step:Step,path:string,staticBody=false):void{
  let dynamic=false;
  const walk=(v:unknown,depth=0,inOperator=false,literal=false):unknown=>{
    if(depth>15)throw new PlanError('expression_too_deep',path);
    if(Array.isArray(v))return v.map(x=>walk(x,depth+1,inOperator,literal));
    if(!v||typeof v!=='object')return v;
    const o=v as Record<string,unknown>;
    const names=Object.keys(o);
    if(names.length===1&&names[0]==='secret'){
      if(inOperator||!isHttpSecretRef(o))throw new PlanError('invalid_http_secret_reference',path);
      dynamic=true;return null;
    }
    if(names.length===1&&names[0]==='concat'){
      if(!Array.isArray(o.concat)||!o.concat.length||o.concat.length>100)throw new PlanError('invalid_http_concat',path);
      dynamic=true;
      return {concat:o.concat.map(part=>walk(part,depth+1,inOperator,literal))};
    }
    const operator=!literal&&names.length===1&&expressionOperators.has(names[0]!);
    if(operator)dynamic=true;
    return Object.fromEntries(Object.entries(o).map(([k,x])=>[k,walk(x,depth+1,inOperator||operator,literal||(staticBody&&depth===0&&k==='body'))]));
  };
  const walked=walk(value);
  // A Poll has no Run expression context. Its JSON body is literal data;
  // still validate its depth and reserved Secret/concat syntax above.
  expression(staticBody&&walked&&typeof walked==='object'?{...walked,body:null}:walked,step,0,true,false,path);
  if(!dynamic){
    try{prepareHttp(value as Record<string,unknown>);}
    catch(error){throw new PlanError(error instanceof Error?error.message:'invalid_http_operation',path);}
  }
}

export async function compilePlan(source: string|unknown, publicDefinition=false, trustedManifests:Record<string,Record<string,unknown>>={}): Promise<{plan:Plan; digest:string}>{
  let raw:unknown=source;
  if(typeof source==='string'){
    if(new TextEncoder().encode(source).byteLength>PLAN_LIMITS.definitionBytes)throw new PlanError('definition_too_large');
    try{ const doc=YAML.parseDocument(source,{uniqueKeys:true,strict:true});if(doc.errors.length)throw Error('invalid_yaml');raw=doc.toJS({maxAliasCount:16}); }
    catch{throw new PlanError('invalid_yaml_or_json');}
  }
  validateFiniteNumbers(raw);
  const o=object(raw,'invalid_definition');keys(o,['version','name','inputs','parameters','triggers','steps','saga','output']);
  const parameters=o.parameters===undefined?undefined:normalizeParameterContract(o.parameters);
  if(parameters!==undefined&&o.inputs!==undefined)throw new PlanError('legacy_inputs_with_parameters','/inputs');
  let saga:{on:('failure'|'cancel')[]}|undefined;
  if(o.saga!==undefined){
    const spec=object(o.saga,'invalid_saga');
    keys(spec,['on'],'/saga');
if(!Array.isArray(spec.on)||spec.on.length<1||spec.on.length>2||
       new Set(spec.on).size!==spec.on.length||
       spec.on.some(x=>x!=='failure'&&x!=='cancel'))
      throw new PlanError('invalid_saga','/saga/on');
    saga={on:spec.on as ('failure'|'cancel')[]};
  }
  if(o.version!==1)throw new PlanError('invalid_version');
  if(typeof o.name!=='string'||!o.name.trim()||o.name.length>120)throw new PlanError('invalid_name');
  if(!Array.isArray(o.steps)||o.steps.length<1||o.steps.length>PLAN_LIMITS.maxSteps)throw new PlanError('invalid_step_count');
  if(publicDefinition)rejectRetiredPublicActions(o.steps);

  if(o.inputs!==undefined) {const inp=object(o.inputs,'invalid_inputs');if(Object.keys(inp).length>PLAN_LIMITS.maxInputs)throw new PlanError('too_many_inputs');}
  let triggers:WorkflowTrigger[]|undefined;
  if(o.triggers!==undefined){
    if(!Array.isArray(o.triggers)||o.triggers.length<1||o.triggers.length>16)
      throw new PlanError('invalid_triggers','/triggers');
    const ids=new Set<string>();
    const emailAddresses=new Set<string>(),webhookTokens=new Set<string>();
    triggers=[];
    for(const [triggerIndex,rawTrigger] of o.triggers.entries()){
      const path='/triggers/'+triggerIndex;
      const item=object(rawTrigger,'invalid_trigger');
      const id=item.id;
      if(id!==undefined&&(typeof id!=='string'||!SAFE_ID.test(id)))
        throw new PlanError('invalid_trigger_id',path+'/id');
      if(o.triggers.length>1&&id===undefined)
        throw new PlanError('trigger_id_required',path+'/id');
      if(typeof id==='string'){
        if(ids.has(id))throw new PlanError('duplicate_trigger_id',path+'/id');
        ids.add(id);
      }
      const baseId=id===undefined?{}:{id};
      if(item.type==='cron'){
        keys(item,['type','id','schedule'],path);
        try{parseUtcCron(item.schedule);}
        catch{throw new PlanError('invalid_cron_schedule',path+'/schedule');}
        if(parameters&&Object.values(parameters).some(rule=>rule.required))
          throw new PlanError('cron_required_parameters','/parameters');
        triggers.push({type:'cron',schedule:item.schedule as string,...baseId});
      }else if(item.type==='webhook'){
        keys(item,['type','id','token_sha256'],path);
        if(typeof item.token_sha256!=='string'||!/^[a-f0-9]{64}$/.test(item.token_sha256))
          throw new PlanError('invalid_webhook_token_hash',path+'/token_sha256');
        if(webhookTokens.has(item.token_sha256))throw new PlanError('duplicate_webhook_source',path);
        webhookTokens.add(item.token_sha256);
        triggers.push({type:'webhook',token_sha256:item.token_sha256,...baseId});
      }else if(item.type==='email'){
        keys(item,['type','id','address'],path);
        if(typeof item.address!=='string'||item.address.length>254||!emailAddressPattern.test(item.address))
          throw new PlanError('invalid_email_address',path+'/address');
        const address=item.address.toLowerCase();
        if(emailAddresses.has(address))throw new PlanError('duplicate_email_route',path+'/address');
        emailAddresses.add(address);
        if(parameters&&Object.values(parameters).some(rule=>rule.required))throw new PlanError('email_required_parameters','/parameters');
        if(parameters&&Object.hasOwn(parameters,'email'))throw new PlanError('invalid_parameter_name','/parameters/email');
        if(o.inputs&&Object.hasOwn(o.inputs,'email'))throw new PlanError('reserved_email_input','/inputs/email');
        triggers.push({type:'email',address,...baseId});
      }else if(item.type==='github_event'){
        keys(item,['type','id','repository','repository_id','event','ref','workflow_ref','workflow_path'],path);
        const repo=typeof item.repository==='string'&&GITHUB_EVENT_PATTERNS.repository.test(item.repository);
        if(!repo)throw new PlanError('invalid_github_event_repository',path+'/repository');
        if(!Number.isSafeInteger(item.repository_id)||Number(item.repository_id)<=0)
          throw new PlanError('invalid_github_event_repository_id',path+'/repository_id');
        if(!['push','release','issues','pull_request','workflow_run','repository_dispatch'].includes(String(item.event)))throw new PlanError('unsupported_github_event',path+'/event');
        if(item.event==='push'&&!String(item.ref).startsWith('refs/heads/'))throw new PlanError('invalid_github_event_ref',path+'/ref');
        const ref=typeof item.ref==='string'&&GITHUB_EVENT_PATTERNS.ref.test(item.ref);
        if(!ref)throw new PlanError('invalid_github_event_ref',path+'/ref');
        const workflowRef=item.workflow_ref===undefined?(String(item.ref).startsWith('refs/heads/')&&!String(item.ref).includes('*')?item.ref:undefined):item.workflow_ref;
        if(workflowRef!==undefined&&(typeof workflowRef!=='string'||!GITHUB_EVENT_PATTERNS.workflow_ref.test(workflowRef)))
          throw new PlanError('invalid_github_event_workflow_ref',path+'/workflow_ref');
        if(item.event!=='push'&&workflowRef===undefined)
          throw new PlanError('github_event_workflow_ref_required',path+'/workflow_ref');
        const workflow=typeof item.workflow_path==='string'&&GITHUB_EVENT_PATTERNS.workflow_path.test(item.workflow_path);
        if(!workflow)throw new PlanError('invalid_github_event_workflow',path+'/workflow_path');
        if(parameters===undefined&&(!o.inputs||typeof o.inputs!=='object'||Array.isArray(o.inputs)||!Object.hasOwn(o.inputs,'github')))
          throw new PlanError('invalid_github_event_inputs','/inputs/github');
        if(parameters&&Object.values(parameters).some(rule=>rule.required))throw new PlanError('github_event_required_parameters','/parameters');
        triggers.push({type:'github_event',repository:item.repository as string,
          repository_id:item.repository_id as number,event:item.event as GithubEventName,ref:item.ref as string,
          ...(workflowRef===undefined?{}:{workflow_ref:workflowRef as string}),workflow_path:item.workflow_path as string,...baseId});
      }else if(item.type==='poll'){
        keys(item,['type','id','interval_minutes','source','items_path','id_field','initial','watch_fields','batch_size','input','pagination'],path);
        if(typeof id!=='string')throw new PlanError('trigger_id_required',path+'/id');
        const interval=item.interval_minutes??5;
        if(!Number.isSafeInteger(interval)||![5,10,15,30,60].includes(Number(interval)))
          throw new PlanError('invalid_poll_interval',path+'/interval_minutes');
        const source=object(item.source,'invalid_poll_source');
        let compiledSource:Record<string,unknown>;
        if(source.type==='http'){
          keys(source,['type','request'],path+'/source');
          const request=object(source.request,'invalid_poll_request');
          keys(request,['url','method','headers','query','body','body_format','timeout_ms','redirect'],path+'/source/request');
          const hasDynamicRef=(value:unknown):boolean=>Array.isArray(value)?value.some(hasDynamicRef):!!value&&typeof value==='object'&&!Array.isArray(value)?(Object.keys(value as Record<string,unknown>).length===1&&['ref','eq','ne','gt','lt','and','or','not','matches','extract'].includes(Object.keys(value as Record<string,unknown>)[0]!)||Object.values(value as Record<string,unknown>).some(hasDynamicRef)):false;
          const requestFields=Object.fromEntries(Object.entries(request).filter(([key])=>key!=='body'));
          if(hasDynamicRef(requestFields))throw new PlanError('poll_request_requires_static_fields',path+'/source/request');
          if(typeof request.url!=='string')throw new PlanError('invalid_http_url',path+'/source/request/url');
          const method=String(request.method??'GET').toUpperCase();
          if(!['GET','POST'].includes(method))
            throw new PlanError('invalid_poll_method',path+'/source/request/method');
          try{httpExpression(request,{id:'poll',uses:'http.request',needs:[],with:{}},path+'/source/request',true);}
          catch(error){throw error instanceof PlanError?error:new PlanError('invalid_poll_request',path+'/source/request');}
          compiledSource={type:'http',request};
        }else if(source.type==='feed'){
          keys(source,['type','url'],path+'/source');
          if(typeof source.url!=='string'||!/^https?:\/\//.test(source.url)||source.url.length>2048)
            throw new PlanError('invalid_feed_url',path+'/source/url');
          try{const url=new URL(source.url);if(url.username||url.password||url.hash)throw Error();}
          catch{throw new PlanError('invalid_feed_url',path+'/source/url');}
          compiledSource={type:'feed',url:source.url};
        }else if(source.type==='mcp'){
          keys(source,['type','endpoint','tool','arguments','input_schema','output_schema'],path+'/source');
          if(typeof source.endpoint!=='string')throw new PlanError('invalid_endpoint',path+'/source/endpoint');
          try{if(publicMcpEndpoint(source.endpoint).href!==source.endpoint)throw Error('noncanonical');}
          catch{throw new PlanError('invalid_endpoint',path+'/source/endpoint');}
          if(source.endpoint!==PRODUCTION_PORTAL_ENDPOINT)
            throw new PlanError('poll_mcp_portal_only',path+'/source/endpoint');
          if(typeof source.tool!=='string'||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(source.tool))
            throw new PlanError('invalid_tool',path+'/source/tool');
          if(!object(source.arguments,'invalid_step_arguments'))throw new PlanError('invalid_step_arguments',path+'/source/arguments');
          const schema_digest=await toolSchemaDigest(source.input_schema,source.output_schema);
          compiledSource={...source,schema_digest};
        }else throw new PlanError('invalid_poll_source_type',path+'/source/type');
        const items_path=item.items_path??(compiledSource.type==='feed'?'items':'');
        const id_field=item.id_field??'id';
        if(typeof items_path!=='string'||items_path.length>240||items_path.split('.').some(k=>k&&!SAFE_ID.test(k)))
          throw new PlanError('invalid_poll_items_path',path+'/items_path');
        if(typeof id_field!=='string'||id_field.length>240||id_field.split('.').some(k=>!SAFE_ID.test(k)))
          throw new PlanError('invalid_poll_id_field',path+'/id_field');
        const initial=item.initial??'baseline';
        if(initial!=='baseline'&&initial!=='process')throw new PlanError('invalid_poll_initial',path+'/initial');
        const watchFields=item.watch_fields??[];
        if(!Array.isArray(watchFields)||watchFields.length>8||watchFields.some(f=>typeof f!=='string'||f.length>240||f.split('.').some(k=>!SAFE_ID.test(k)))||new Set(watchFields).size!==watchFields.length)
          throw new PlanError('invalid_poll_watch_fields',path+'/watch_fields');
        const batchSize=item.batch_size??1;
        if(!Number.isSafeInteger(batchSize)||Number(batchSize)<1||Number(batchSize)>8)
          throw new PlanError('invalid_poll_batch_size',path+'/batch_size');
        if(item.input!==undefined&&(!SAFE_ID.test(String(item.input))||String(item.input)==='trigger'))
          throw new PlanError('invalid_poll_input',path+'/input');
        if(item.input!==undefined&&parameters&&!Object.hasOwn(parameters,String(item.input)))
          throw new PlanError('invalid_poll_input',path+'/input');
        if(item.input!==undefined&&o.inputs&&!Object.hasOwn(o.inputs,String(item.input)))
          throw new PlanError('invalid_poll_input',path+'/input');
        if(parameters&&Object.entries(parameters).some(([name,rule])=>rule.required&&item.input!==name))
          throw new PlanError('poll_required_parameters',path+'/input');
        let pagination:PollTrigger['pagination'];
        if(item.pagination!==undefined){
          const page=object(item.pagination,'invalid_poll_pagination');
          keys(page,['cursor_field','request_field','max_pages','progress_field','progress_request_field'],path+'/pagination');
          if(typeof page.cursor_field!=='string'||!page.cursor_field.split('.').every(k=>SAFE_ID.test(k))||
             typeof page.request_field!=='string'||!SAFE_ID.test(page.request_field)||
             (page.progress_field!==undefined&&(typeof page.progress_field!=='string'||!page.progress_field.split('.').every(k=>SAFE_ID.test(k))))||
             (page.progress_request_field!==undefined&&(typeof page.progress_request_field!=='string'||!SAFE_ID.test(page.progress_request_field)))||
             ((page.progress_field===undefined)!==(page.progress_request_field===undefined))||
             (page.progress_field!==undefined&&page.progress_field===page.cursor_field)||
             (page.progress_request_field!==undefined&&page.progress_request_field===page.request_field)||
             !Number.isSafeInteger(page.max_pages)||Number(page.max_pages)<1||Number(page.max_pages)>4)
            throw new PlanError('invalid_poll_pagination',path+'/pagination');
          pagination={cursor_field:page.cursor_field,request_field:page.request_field,max_pages:Number(page.max_pages),...(page.progress_field?{progress_field:page.progress_field as string,progress_request_field:page.progress_request_field as string}:{})};
        }
        if(compiledSource.type==='feed'&&pagination)throw new PlanError('feed_pagination_unsupported',path+'/pagination');
        if(compiledSource.type==='mcp'&&pagination){
          const schema=object(compiledSource.input_schema,'invalid_poll_mcp_schema'),properties=object(schema.properties,'invalid_poll_mcp_schema');
          const field=properties[pagination.request_field];
          const fieldSchema=field&&typeof field==='object'&&!Array.isArray(field)?field as Record<string,unknown>:undefined;
          const types=fieldSchema?(Array.isArray(fieldSchema.type)?fieldSchema.type:[fieldSchema.type]):[];
          if(!fieldSchema||!types.includes('string'))throw new PlanError('poll_mcp_cursor_field_unavailable',path+'/pagination/request_field');
          if(pagination.progress_request_field){const progress=properties[pagination.progress_request_field],schema=progress&&typeof progress==='object'&&!Array.isArray(progress)?progress as Record<string,unknown>:undefined,progressTypes=schema?(Array.isArray(schema.type)?schema.type:[schema.type]):[];if(!schema||!progressTypes.includes('string'))throw new PlanError('poll_mcp_progress_field_unavailable',path+'/pagination/progress_request_field');}
        }
        triggers.push({type:'poll',id,interval_minutes:Number(interval),source:compiledSource,
          items_path,id_field,initial,watch_fields:watchFields as string[],batch_size:Number(batchSize),
          ...(item.input===undefined?{}:{input:String(item.input)}),...(pagination?{pagination}:{})});
      }else throw new PlanError('unsupported_trigger',path+'/type');
    }
  }

  // Literal repeat compiles to ordinary DAG Steps. Dynamic foreach/loop
  // reserve the full possible expansion budget before any execution.
  const expanded:unknown[]=[];
  let dynamicReserved=0;
  const foreachChildren=new Set<string>();
  for(let i=0;i<o.steps.length;i++){
    const candidate=object(o.steps[i],'invalid_step');
    if(!Object.hasOwn(candidate,'flow')){
      // Source callers cannot masquerade as an internal compiled Flow Step.
      // Only validated source Flow branches may produce these internal opcodes.
      if(candidate.uses==='flow.foreach'||candidate.uses==='flow.child'||candidate.uses==='flow.wait'||candidate.uses==='flow.wait_event'||candidate.uses==='flow.loop')
        throw new PlanError('unsupported_capability','/steps/'+i+'/uses');
      expanded.push(candidate);
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    const path='/steps/'+i;
    if(candidate.flow==='wait'){
      // A source-level relative wait uses only literal integer seconds.
      // Bound total delay across the whole Plan to protect the 8 Run slots.
      keys(candidate,['id','flow','duration_seconds','needs'],path);
      if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||
         OBJECT_PROTOTYPE_KEYS.has(candidate.id))
        throw new PlanError('invalid_step_id',path+'/id');
      if(!Number.isSafeInteger(candidate.duration_seconds)||
         Number(candidate.duration_seconds)<1||
         Number(candidate.duration_seconds)>PLAN_LIMITS.maxWaitSeconds)
        throw new PlanError('invalid_wait_duration',path+'/duration_seconds');
      const deps=candidate.needs??[];
      if(!Array.isArray(deps)||deps.some(d=>typeof d!=='string'||!SAFE_ID.test(d))||
         new Set(deps).size!==deps.length)
        throw new PlanError('invalid_dependencies',path+'/needs');
      expanded.push({id:candidate.id,uses:'flow.wait',needs:deps,
        with:{duration_seconds:candidate.duration_seconds}});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    if(candidate.flow==='wait_event'){
      keys(candidate,['id','flow','token_sha256','timeout_seconds','needs'],path);
      if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||
         OBJECT_PROTOTYPE_KEYS.has(candidate.id))
        throw new PlanError('invalid_step_id',path+'/id');
      if(typeof candidate.token_sha256!=='string'||!/^[a-f0-9]{64}$/.test(candidate.token_sha256))
        throw new PlanError('invalid_event_token_hash',path+'/token_sha256');
      if(!Number.isSafeInteger(candidate.timeout_seconds)||
         Number(candidate.timeout_seconds)<1||
         Number(candidate.timeout_seconds)>PLAN_LIMITS.maxEventWaitSeconds)
        throw new PlanError('invalid_event_wait_timeout',path+'/timeout_seconds');
      const deps=candidate.needs??[];
      if(!Array.isArray(deps)||deps.some(d=>typeof d!=='string'||!SAFE_ID.test(d))||
         new Set(deps).size!==deps.length)
        throw new PlanError('invalid_dependencies',path+'/needs');
      expanded.push({id:candidate.id,uses:'flow.wait_event',needs:deps,
        with:{token_sha256:candidate.token_sha256,timeout_seconds:candidate.timeout_seconds}});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    if(candidate.flow==='child'){
      keys(candidate,['id','flow','workflow_id','version_id','inputs','needs','mode'],path);
      if(candidate.mode!==undefined&&candidate.mode!=='detached')
        throw new PlanError('invalid_child_mode',path+'/mode');
      if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||OBJECT_PROTOTYPE_KEYS.has(candidate.id))
        throw new PlanError('invalid_step_id',path+'/id');
      if(typeof candidate.workflow_id!=='string'||!UUID_RE.test(candidate.workflow_id)||
         typeof candidate.version_id!=='string'||!UUID_RE.test(candidate.version_id))
        throw new PlanError('invalid_child_identity',path+'/workflow_id');
      const inputs=object(candidate.inputs,'invalid_child_inputs');
      if(Object.keys(inputs).length>PLAN_LIMITS.maxInputs)
        throw new PlanError('invalid_child_inputs',path+'/inputs');
      const deps=candidate.needs??[];
      if(!Array.isArray(deps)||deps.some(d=>typeof d!=='string'||!SAFE_ID.test(d))||new Set(deps).size!==deps.length)
        throw new PlanError('invalid_dependencies',path+'/needs');
      expanded.push({id:candidate.id,uses:'flow.child',needs:deps,
        with:{workflow_id:candidate.workflow_id,version_id:candidate.version_id,inputs,
          ...(candidate.mode==='detached'?{mode:'detached'}:{})}});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    if(candidate.flow==='while'||candidate.flow==='until'){
      // Each bounded iteration reserves an existing Plan budget unit.
      // Only pure emit or one specifically reviewed read-only MCP Action may
      // run per iteration; nested/other effects remain unsupported.
      keys(candidate,['id','flow','needs','condition','max_iterations','template'],path);
      if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||
         OBJECT_PROTOTYPE_KEYS.has(candidate.id))
        throw new PlanError('invalid_step_id',path+'/id');
      const deps=candidate.needs??[];
      if(!Array.isArray(deps)||deps.some(d=>typeof d!=='string'||!SAFE_ID.test(d))||
         new Set(deps).size!==deps.length)
        throw new PlanError('invalid_dependencies',path+'/needs');
      if(!Number.isSafeInteger(candidate.max_iterations)||
         Number(candidate.max_iterations)<1||
         Number(candidate.max_iterations)>PLAN_LIMITS.maxRepeat)
        throw new PlanError('invalid_loop_limit',path+'/max_iterations');
      const template=object(candidate.template,'invalid_loop_template');
      keys(template,['uses','with'],path+'/template');
      if(template.uses!=='result.emit'&&template.uses!=='mcp.call')
        throw new PlanError('unsupported_loop_action',path+'/template/uses');
      const withData=object(template.with,'invalid_loop_template');
      let compiledTemplate:{uses:'result.emit'|'mcp.call';with:Record<string,unknown>};
      if(template.uses==='result.emit'){
        keys(withData,['data'],path+'/template/with');
        if(!Object.hasOwn(withData,'data'))
          throw new PlanError('invalid_loop_template',path+'/template/with/data');
        compiledTemplate={uses:'result.emit',with:{data:withData.data}};
      }else{
        const target=path+'/template/with';
        keys(withData,['endpoint','tool','scope','arguments','input_schema','output_schema'],target);
        if(typeof withData.endpoint!=='string')throw new PlanError('invalid_endpoint',target+'/endpoint');
        try{if(publicMcpEndpoint(withData.endpoint).href!==withData.endpoint)throw Error('noncanonical');}
        catch{throw new PlanError('invalid_endpoint',target+'/endpoint');}
        if(typeof withData.tool!=='string'||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(withData.tool))
          throw new PlanError('invalid_tool',target+'/tool');
        if(withData.scope!=='read')throw new PlanError('unsupported_operation_scope',target+'/scope');
        object(withData.arguments,'invalid_step_arguments');
        compiledTemplate={uses:'mcp.call',with:{...withData,
          schema_digest:await toolSchemaDigest(withData.input_schema,withData.output_schema)}};
      }
      const ctx={id:candidate.id,needs:deps};
      const check=(value:unknown,field:string)=>
        expression(value,ctx,0,false,true,path+field);
      check(candidate.condition,'/condition');
      const op=candidate.condition&&typeof candidate.condition==='object'&&
        !Array.isArray(candidate.condition)?Object.keys(candidate.condition):[];
      if(typeof candidate.condition!=='boolean'&&
         !(op.length===1&&['ref','eq','ne','gt','lt','and','or','not','matches'].includes(op[0])))
        throw new PlanError('invalid_loop_condition',path+'/condition');
      if(template.uses==='mcp.call')
        expression(withData.arguments,ctx,0,true,true,path+'/template/with/arguments');
      else check(withData.data,'/template/with/data');
      dynamicReserved+=Number(candidate.max_iterations);
      expanded.push({id:candidate.id,uses:'flow.loop',needs:deps,with:{
        mode:candidate.flow,max_iterations:candidate.max_iterations,
        condition:candidate.condition,template:compiledTemplate,
      }});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    if(candidate.flow==='foreach'){
      keys(candidate,['id','flow','needs','items','max_items','template'],path);
      if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||
         OBJECT_PROTOTYPE_KEYS.has(candidate.id))throw new PlanError('invalid_step_id',path+'/id');
      if(!Number.isSafeInteger(candidate.max_items)||Number(candidate.max_items)<1||
         Number(candidate.max_items)>PLAN_LIMITS.maxForeachItems)
        throw new PlanError('invalid_foreach_limit',path+'/max_items');
      const source=object(candidate.items,'invalid_foreach_items');
      if(Object.keys(source).length!==1||typeof source.ref!=='string')
        throw new PlanError('invalid_foreach_items',path+'/items');
      const templ={...object(candidate.template,'invalid_foreach_template')};
      keys(templ,['steps'],path+'/template');
      // Preserve existing foreach Task identity, grants and Run behavior.
      // Cloudflare actions remain rejected in every template shape.
      if(Array.isArray(templ.steps))templ.steps=templ.steps.map((entry,index)=>{
        const child=object(entry,'invalid_foreach_template');
        if(child.uses!=='action.run')return child;
        const input=object(child.with,'invalid_step_arguments');
        const target=path+'/template/steps/'+index+'/with';
        keys(input,['executor','capability','action'],target);
        if(input.executor!=='github')throw new PlanError('unsupported_foreach_executor',target+'/executor');
        return {...child,uses:'github.run',with:{capability:input.capability,action:input.action}};
      });
      if(!Array.isArray(templ.steps)||templ.steps.length<1||
         templ.steps.length>PLAN_LIMITS.maxForeachTemplateSteps)
        throw new PlanError('unsupported_foreach_template',path+'/template/steps');
      // Only one reviewed, literal-input Task among up to four ordered
      // emit/read-only MCP stages. More than one GitHub effect per item
      // remains unsupported, even if the Actions have different IDs.
      if(templ.steps.length>1){
        const taskCount=templ.steps.filter(item=>
          item&&typeof item==='object'&&!Array.isArray(item)&&
          (item as {uses?:unknown}).uses==='github.run').length;
        if(taskCount>1)
          throw new PlanError('unsupported_foreach_action',path+'/template/steps');
        const originalNeeds=candidate.needs===undefined?[]:candidate.needs;
        if(!Array.isArray(originalNeeds)||originalNeeds.some(x=>typeof x!=='string'||!SAFE_ID.test(x))||
           new Set(originalNeeds).size!==originalNeeds.length)
          throw new PlanError('invalid_dependencies',path+'/needs');
        const children=await Promise.all(templ.steps.map(async(sourceStep,index)=>{
          const childPath=path+'/template/steps/'+index;
          const child=object(sourceStep,'invalid_foreach_template');
          keys(child,['id','uses','with','if'],childPath);
          if(typeof child.id!=='string'||!SAFE_ID.test(child.id)||
             OBJECT_PROTOTYPE_KEYS.has(child.id)||child.id==='prototype'||
             originalNeeds.includes(child.id))
            throw new PlanError('invalid_step_id',childPath+'/id');
          const args=object(child.with,'invalid_step_arguments');
          if(child.uses==='result.emit'){
            keys(args,['data'],childPath+'/with');
            return child as {id:string;uses:'result.emit'|'mcp.call';with:Record<string,unknown>;if?:unknown};
          }
          if(child.uses==='github.run'){
            const target=childPath+'/with';
            checkGitHubActionWith(args,target);
            const action=args.action as Record<string,unknown>;
            if(action.type!=='task')
              throw new PlanError('unsupported_foreach_action',target+'/action/type');
            const inputs=action.inputs as Record<string,unknown>;
            if(Object.values(inputs).some(v=>
              typeof v!=='string'&&typeof v!=='boolean'&&
              (typeof v!=='number'||!Number.isFinite(v))))
              throw new PlanError('unsupported_foreach_inputs',target+'/action/inputs');
            return child as {id:string;uses:'result.emit'|'mcp.call'|'github.run';with:Record<string,unknown>;if?:unknown};
          }
          if(child.uses!=='mcp.call')
            throw new PlanError('unsupported_foreach_action',childPath+'/uses');
          const target=childPath+'/with';
          keys(args,['endpoint','tool','scope','arguments','input_schema','output_schema'],target);
          if(typeof args.endpoint!=='string')throw new PlanError('invalid_endpoint',target+'/endpoint');
          try{if(publicMcpEndpoint(args.endpoint).href!==args.endpoint)throw Error('noncanonical');}
          catch{throw new PlanError('invalid_endpoint',target+'/endpoint');}
          if(typeof args.tool!=='string'||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(args.tool))
            throw new PlanError('invalid_tool',target+'/tool');
          if(args.scope!=='read')throw new PlanError('unsupported_operation_scope',target+'/scope');
          object(args.arguments,'invalid_step_arguments');
          const schema_digest=await toolSchemaDigest(args.input_schema,args.output_schema);
          return {...child,with:{...args,schema_digest}} as unknown as
            {id:string;uses:'result.emit'|'mcp.call';with:Record<string,unknown>;if?:unknown};
        }));
        if(new Set(children.map(child=>child.id)).size!==children.length)
          throw new PlanError('invalid_step_id',path+'/template/steps');
        for(let n=0;n<Number(candidate.max_items);n++)for(const child of children){
          const generatedId=candidate.id+'_'+n+'_'+child.id;
          if(!SAFE_ID.test(generatedId)||foreachChildren.has(generatedId))
            throw new PlanError('invalid_step_id',path+'/id');
          foreachChildren.add(generatedId);
        }
        dynamicReserved+=Number(candidate.max_items)*children.length;
        expanded.push({id:candidate.id,uses:'flow.foreach',needs:originalNeeds,
          with:{items:source,max_items:candidate.max_items,templates:children}});
        if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
          throw new PlanError('invalid_step_count','/steps');
        continue;
      }
      const child=object(templ.steps[0],'invalid_foreach_template');
      keys(child,['id','uses','with','if'],path+'/template/steps/0');
      if(typeof child.id!=='string'||!SAFE_ID.test(child.id)||
         OBJECT_PROTOTYPE_KEYS.has(child.id))throw new PlanError('invalid_step_id',path+'/template/steps/0/id');
      // A single reviewed GitHub Task may run per item, but its dispatch
      // identity and input values must remain literals pinned at Publish.
      if(child.uses!=='result.emit'&&child.uses!=='mcp.call'&&child.uses!=='github.run')
        throw new PlanError('unsupported_foreach_action',path+'/template/steps/0/uses');
      const args=object(child.with,'invalid_step_arguments');
      let compiledChild=child;
      if(child.uses==='mcp.call'){
        const target=path+'/template/steps/0/with';
        keys(args,['endpoint','tool','scope','arguments','input_schema','output_schema'],target);
        if(typeof args.endpoint!=='string')throw new PlanError('invalid_endpoint',target+'/endpoint');
        try{if(publicMcpEndpoint(args.endpoint).href!==args.endpoint)throw Error('noncanonical');}
        catch{throw new PlanError('invalid_endpoint',target+'/endpoint');}
        if(typeof args.tool!=='string'||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(args.tool))
          throw new PlanError('invalid_tool',target+'/tool');
        if(args.scope!=='read')throw new PlanError('unsupported_operation_scope',target+'/scope');
        object(args.arguments,'invalid_step_arguments');
        const schema_digest=await toolSchemaDigest(args.input_schema,args.output_schema);
        compiledChild={...child,with:{...args,schema_digest}};
      }else if(child.uses==='github.run'){
        const target=path+'/template/steps/0/with';
        checkGitHubActionWith(args,target);
        const action=args.action as Record<string,unknown>;
        if(action.type!=='task')
          throw new PlanError('unsupported_foreach_action',target+'/action/type');
        const inputs=action.inputs as Record<string,unknown>;
        // Only current-item ref objects, string arrays or strict JSON primitives are
        // permitted. Publish checks provider types; Run checks all frozen
        // resolved values and pins the digest before any GitHub POST.
        for(const value of Object.values(inputs))
          if(typeof value!=='string'&&typeof value!=='boolean'&&
             (typeof value!=='number'||!Number.isFinite(value))&&
             !(Array.isArray(value)&&value.every(v=>typeof v==='string'))&&
             !isForeachTaskInputRef(value))
            throw new PlanError('unsupported_foreach_inputs',target+'/action/inputs');
      }else keys(args,['data'],path+'/template/steps/0/with');
      const originalNeeds=candidate.needs===undefined?[]:candidate.needs;
      if(!Array.isArray(originalNeeds)||originalNeeds.some(x=>typeof x!=='string'||!SAFE_ID.test(x))||
         new Set(originalNeeds).size!==originalNeeds.length)
        throw new PlanError('invalid_dependencies',path+'/needs');
      for(let n=0;n<Number(candidate.max_items);n++){
        const generatedId=candidate.id+'_'+n+'_'+child.id;
        if(!SAFE_ID.test(generatedId)||foreachChildren.has(generatedId))
          throw new PlanError('invalid_step_id',path+'/id');
        foreachChildren.add(generatedId);
      }
      dynamicReserved+=Number(candidate.max_items);
      expanded.push({id:candidate.id,uses:'flow.foreach',needs:originalNeeds,
        with:{items:source,max_items:candidate.max_items,template:compiledChild}});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
      continue;
    }
    keys(candidate,['id','flow','times','needs','template'],path);
    if(candidate.flow!=='repeat')throw new PlanError('unsupported_flow',path+'/flow');
    if(typeof candidate.id!=='string'||!SAFE_ID.test(candidate.id)||
       OBJECT_PROTOTYPE_KEYS.has(candidate.id))
      throw new PlanError('invalid_step_id',path+'/id');
    if(!Number.isSafeInteger(candidate.times)||Number(candidate.times)<1||
       Number(candidate.times)>PLAN_LIMITS.maxRepeat)
      throw new PlanError('invalid_repeat_count',path+'/times');
    const template=object(candidate.template,'invalid_repeat_template');
    keys(template,['uses','with','if'],path+'/template');
    if(!isSupportedStepUse(template.uses)||template.uses==='http.request')
      throw new PlanError('unsupported_capability',path+'/template/uses');
    if(template.uses==='action.run' &&
       (template.with as {executor?:unknown}|undefined)?.executor==='cloudflare')
      throw new PlanError('unsupported_cloudflare_composition',path+'/template/uses');
    const originalNeeds=candidate.needs===undefined?[]:candidate.needs;
    if(!Array.isArray(originalNeeds)||originalNeeds.some(x=>typeof x!=='string'||!SAFE_ID.test(x))||
       new Set(originalNeeds).size!==originalNeeds.length)
      throw new PlanError('invalid_dependencies',path+'/needs');
    for(let n=0;n<(candidate.times as number);n++){
      const generatedId=candidate.id+'_'+n;
      if(!SAFE_ID.test(generatedId)||OBJECT_PROTOTYPE_KEYS.has(generatedId))
        throw new PlanError('invalid_step_id',path+'/id');
      expanded.push({id:generatedId,uses:template.uses,with:template.with,
        ...(template.if===undefined?{}:{if:template.if}),
        needs:[...originalNeeds,...(n? [candidate.id+'_'+(n-1)]:[])]});
      if(expanded.length+dynamicReserved>PLAN_LIMITS.maxSteps)
        throw new PlanError('invalid_step_count','/steps');
    }
  }
  // Ensure no generated dynamic ID can shadow a published Step ID.
  for(const candidate of expanded){
    const id=(candidate as {id?:unknown}).id;
    if(typeof id==='string'&&foreachChildren.has(id))
      throw new PlanError('invalid_step_id','/steps');
  }
  if(expanded.filter(x=>(x as {approval?:unknown}).approval!==undefined).length>1)
    throw new PlanError('multiple_approval_gates_unsupported','/steps');
  if(expanded.filter(x=>(x as {uses?:unknown}).uses==='flow.wait_event').length>1)
    throw new PlanError('multiple_event_wait_steps_unsupported','/steps');
  if(expanded.filter(x=>(x as {uses?:unknown}).uses==='flow.child').length>1)
    throw new PlanError('multiple_child_steps_unsupported','/steps');
  const totalWaitSeconds=expanded.reduce<number>((sum,x)=>{
    const step=x as {uses?:unknown;with?:{duration_seconds?:number}};
    return sum+(step.uses==='flow.wait'?Number(step.with?.duration_seconds):0);
  },0);
  if(totalWaitSeconds>PLAN_LIMITS.maxWaitSeconds)
    throw new PlanError('wait_budget_exceeded','/steps');
  // A Plan may contain only one Cloudflare Action.
  if(expanded.filter(x=>(x as {uses?:unknown;with?:{executor?:unknown}}).uses==='action.run'&&
      (x as {with?:{executor?:unknown}}).with?.executor==='cloudflare').length>1)
    throw new PlanError('multiple_cloudflare_actions_unsupported','/steps');
  const steps:Step[]=[];
  const ids=new Set<string>();
  for(const s0 of expanded){
    const sourceStep=object(s0,'invalid_step');
    const stepPath='/steps/'+steps.length;
    // The source-level unified GitHub spelling reuses the mature dispatch,
    // OIDC, terminal-state and grant machinery. Do not touch old Plan JSON.
    // Cloudflare actions remain distinct and require audited grants and receipts;
    // never reinterpret their source as GitHub dispatch.
    const s:Record<string,unknown>=sourceStep.uses==='action.run'?(()=>{
      const withData=object(sourceStep.with,'invalid_step_arguments');
      keys(withData,withData.executor==='cloudflare'?['executor','provider','action','contract_digest','input']:['executor','capability','action'],stepPath+'/with');
      if(withData.executor==='cloudflare'){
        return sourceStep; // Never reinterpret Cloudflare as a GitHub dispatch.
      }
      if(withData.executor!=='github')
        throw new PlanError('unsupported_executor',stepPath+'/with/executor');
      return {...sourceStep,uses:'github.run',
        with:{capability:withData.capability,action:withData.action}};
    })():sourceStep;
    keys(s,['id','uses','needs','needs_policy','if','with','approval','compensate','callback_step'],stepPath);
    if(s.approval!==undefined){
      const a=object(s.approval,'invalid_runtime_approval');
      keys(a,['required'],stepPath+'/approval');
      if(a.required!==true||s.uses!=='github.run')
        throw new PlanError('approval_not_applicable',stepPath+'/approval');
    }
    if(typeof s.id!=='string'||!SAFE_ID.test(s.id)||ids.has(s.id)||OBJECT_PROTOTYPE_KEYS.has(s.id))throw new PlanError('invalid_step_id');
    ids.add(s.id);
    if(!['flow.foreach','flow.child','flow.wait','flow.wait_event','flow.loop'].includes(String(s.uses))&&!isSupportedStepUse(s.uses))throw new PlanError('unsupported_capability',stepPath+'/uses');
    const needs=s.needs===undefined?[]:s.needs;
    if(!Array.isArray(needs)||needs.some(n=>typeof n!=='string'||!SAFE_ID.test(n))||new Set(needs).size!==needs.length)throw new PlanError('invalid_dependencies');
    // Opt-in branch fan-in: completed/skipped dependencies may join, but a
    // failed/indeterminate dependency never authorizes downstream effects.
    if(s.needs_policy!==undefined&&s.needs_policy!=='all_succeeded'&&s.needs_policy!=='allow_skipped')
      throw new PlanError('invalid_needs_policy',stepPath+'/needs_policy');
    if(s.needs_policy==='allow_skipped'&&!needs.length)
      throw new PlanError('invalid_needs_policy',stepPath+'/needs_policy');
    const withData=object(s.with,'invalid_step_arguments');
    if(s.uses==='flow.loop'){
      keys(withData,['mode','condition','max_iterations','template'],stepPath+'/with');
    }else if(s.uses==='flow.foreach'){
      keys(withData,['items','max_items','template','templates'],stepPath+'/with');
    }else if(s.uses==='flow.child'){
      keys(withData,['workflow_id','version_id','inputs','mode'],stepPath+'/with');
      if(withData.mode!==undefined&&withData.mode!=='detached')
        throw new PlanError('invalid_child_mode',stepPath+'/with/mode');
    }else if(s.uses==='flow.wait'){
      keys(withData,['duration_seconds'],stepPath+'/with');
    }else if(s.uses==='flow.wait_event'){
      keys(withData,['token_sha256','timeout_seconds'],stepPath+'/with');
    }else if(s.uses==='action.run'){
      keys(withData,['executor','provider','action','contract_digest','input'],stepPath+'/with');
      if(withData.provider==='litterbox'||withData.action==='litterbox.upload_file')
        throw new PlanError('litterbox_action_retired',stepPath+'/with');
      if(isRetiredWeixinAction({uses:'action.run',with:withData}))
        throw new PlanError('weixin_action_retired',stepPath+'/with');
      const manifest=(trustedManifests[String(s.id)]??await cloudflareActionManifest(withData.action==='weixin.notify_download'?'download':withData.provider==='bark'?'bark':'unified-generic')) as Record<string,any>;
if(withData.executor!==manifest.executor||withData.provider!==manifest.provider||
         withData.action!==manifest.action||withData.contract_digest!==manifest.contract_digest)
        throw new PlanError('cloudflare_action_not_reviewed',stepPath+'/with');
      let input=object(withData.input,'invalid_cloudflare_input');
      // Ordinary public Bark input follows its discovered Provider schema.
      // Compile to the existing immutable notification envelope; signed Session
      // and Download notification envelopes retain their separate checks below.
      if(trustedManifests[String(s.id)] && manifest.provider==='bark' && !Object.hasOwn(input,'notification')){
        validateJsonActionInput(manifest.input_schema,input,stepPath+'/with/input',true,manifest.max_input_bytes);
        input={notification:input};
        withData.input=input;
      }
      if(trustedManifests[String(s.id)] && manifest.provider!=='bark'){
        validateJsonActionInput(manifest.input_schema,input,stepPath+'/with/input',true,manifest.max_input_bytes);
      }else if(manifest.provider==='bark'){
        keys(input,['notification','session_step_id','download_step_id'],stepPath+'/with/input');
        if(input.session_step_id!==undefined&&
           (typeof input.session_step_id!=='string'||!SAFE_ID.test(input.session_step_id)))
          throw new PlanError('invalid_trusted_session_reference',stepPath+'/with/input/session_step_id');
        if(input.download_step_id!==undefined&&
           (typeof input.download_step_id!=='string'||!SAFE_ID.test(input.download_step_id)||
            input.session_step_id!==undefined))
          throw new PlanError('invalid_trusted_download_reference',stepPath+'/with/input/download_step_id');
        const notification=object(input.notification,'invalid_bark_notification');
        const allowed=Object.keys(manifest.input_schema.properties);
        keys(notification,allowed,stepPath+'/with/input/notification');
        if(!Object.hasOwn(notification,'body'))throw new PlanError('missing_bark_body',stepPath+'/with/input/notification');
        if(typeof notification.body==='string'&&notification.body.length>2400)
          throw new PlanError('bark_body_too_large',stepPath+'/with/input/notification');
        if(input.download_step_id!==undefined&&
           (Object.keys(notification).length!==1||notification.body!==DOWNLOAD_COMPLETED_TEXT))
          throw new PlanError('invalid_verified_download_notification',stepPath+'/with/input/notification');
        // Signed Ready is the sole source of a transient Session URL.
        if(input.session_step_id!==undefined&&Object.hasOwn(notification,'url'))
          throw new PlanError('untrusted_session_url',stepPath+'/with/input/notification/url');
      }else if(manifest.action==='weixin.notify_download'){
        keys(input,['download_step_id'],stepPath+'/with/input');
        if(typeof input.download_step_id!=='string'||!SAFE_ID.test(input.download_step_id))
          throw new PlanError('invalid_trusted_download_reference',stepPath+'/with/input/download_step_id');
      }else{
        keys(input,['text','session_step_id'],stepPath+'/with/input');
        if(typeof input.text!=='string'||!input.text.trim()||input.text.length>2048||
           new TextEncoder().encode(input.text).byteLength>4096)
          throw new PlanError('invalid_weixin_text',stepPath+'/with/input/text');
        if(input.session_step_id!==undefined&&
          (typeof input.session_step_id!=='string'||!SAFE_ID.test(input.session_step_id)))
          throw new PlanError('invalid_trusted_session_reference',stepPath+'/with/input/session_step_id');
      }
      if(parameters!==undefined){
        const source=manifest.provider==='bark'?object(input.notification,'invalid_bark_notification'):input;
        if(manifest.action==='email.send'&&typeof source.to!=='string')
          throw new PlanError('fixed_action_recipient_required',stepPath+'/with/input/to');
        for(const [key,value] of Object.entries(source)){
          if(publicInputReference(value)&&(!trustedManifests[String(s.id)]||
             !cloudflareBusinessInput(String(manifest.action),String(manifest.side_effect),key)||
             (manifest.provider==='bark'&&(input.session_step_id!==undefined||input.download_step_id!==undefined))))
            throw new PlanError('unsupported_parameter_binding',stepPath+'/with/input/'+key);
        }
      }
    }else if(s.uses==='github.run'){
      checkGitHubActionWith(withData,stepPath+'/with',parameters);
      const action=withData.action as Record<string,unknown>;
      const actionInputs=action.inputs as Record<string,unknown>;
      if(action.type==='session'&&(parameters===undefined?isSessionDurationInputRef(actionInputs.duration_minutes):publicInputReference(actionInputs.duration_minutes)!==null)){
        // Runtime variation is limited to this one reviewed numeric field.
        // Every such Plan has the same default and an explicit expiry mode.
        if((parameters===undefined&&(o.inputs as Record<string,unknown>|undefined)?.duration_minutes!==300)||
           actionInputs.duration_mode!=='explicit')
          throw new PlanError('invalid_session_duration_binding',
            stepPath+'/with/action/inputs/duration_minutes');
      }
    }else if(s.uses==='http.request'){
      keys(withData,[...HTTP_FIELDS],stepPath+'/with');
      if(!Object.hasOwn(withData,'url'))throw new PlanError('http_invalid_url',stepPath+'/with/url');
    }else if(s.uses==='mcp.call'){
      keys(withData,['endpoint','tool','scope','arguments','input_schema','output_schema'],stepPath+'/with');
      if(typeof withData.endpoint!=='string')throw new PlanError('invalid_endpoint',stepPath+'/with/endpoint');
      try { if(publicMcpEndpoint(withData.endpoint).href!==withData.endpoint)throw Error('noncanonical'); }
      catch { throw new PlanError('invalid_endpoint',stepPath+'/with/endpoint'); }
      if(typeof withData.tool!=='string'||!/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(withData.tool))throw new PlanError('invalid_tool',stepPath+'/with/tool');
      if(withData.scope!=='read'&&withData.scope!=='write')throw new PlanError('unsupported_operation_scope',stepPath+'/with/scope');
      object(withData.arguments,'invalid_step_arguments');
      if(withData.scope==='write' && !reviewedWriteArguments(withData.arguments,withData.tool as string))
        throw new PlanError('unreviewed_write_operation',stepPath+'/with');
      // Only explicit, bounded expected schema objects may be pinned; never a
      // dynamic expression or network-fetched schema silently approved later.
      await toolSchemaDigest(withData.input_schema,withData.output_schema);
    }else keys(withData,['data','require'],stepPath+'/with');
    let compensate:Step['compensate'];
    if(s.compensate!==undefined){
      const policy=object(s.compensate,'invalid_compensation');
      keys(policy,['kind'],stepPath+'/compensate');
      const action=s.uses==='github.run'?(withData.action as Record<string,unknown>):null;
      const inputs=action?.inputs as Record<string,unknown>|undefined;
      if(!saga||policy.kind!=='github.session.cancel'||
         action?.type!=='session'||inputs?.session_mode!=='temporary'||
         !isWellFormedWorkflowGitHubRepository(action?.repository)||
         !['.github/workflows/ubuntu.yml','.github/workflows/windows.yml'].includes(String(action?.workflowPath)))
        throw new PlanError('compensation_not_supported',stepPath+'/compensate');
      compensate={kind:'github.session.cancel'};
    }
    if(saga && ((s.uses==='github.run'&&!compensate)||
       ['mcp.call','http.request','action.run','flow.foreach','flow.child','flow.loop'].includes(String(s.uses))))
      throw new PlanError('saga_uncompensated_effect',stepPath);
    if(s.callback_step!==undefined&&(typeof s.callback_step!=='string'||!SAFE_ID.test(s.callback_step)))
      throw new PlanError('invalid_dispatch_callback',stepPath+'/callback_step');
    const compiledWith=s.uses==='mcp.call'?
      {...withData,schema_digest:await toolSchemaDigest(withData.input_schema,withData.output_schema)}:withData;
    steps.push({id:s.id,uses:s.uses as Step['uses'],needs:needs as string[],
      ...(s.needs_policy==='allow_skipped'?{needs_policy:'allow_skipped' as const}:{}),
      ...(s.callback_step===undefined?{}:{callback_step:s.callback_step as string}),
      with:compiledWith,...(s.if===undefined?{}:{if:s.if}),
      ...(s.approval===undefined?{}:{approval:{required:true}}),
      ...(compensate?{compensate}:{})});
  }
  for(const s of steps){
    if(s.uses==='action.run'&&s.with.action==='weixin.notify_download'){
      const source=(s.with.input as {download_step_id:string}).download_step_id;
      const upstream=steps.find(x=>x.id===source);
      const template=upstream?.with.template as {uses?:unknown;action?:unknown;with?:{action?:unknown}}|undefined;
      const action=(template?.with?.action??template?.action) as {repository?:unknown;workflowPath?:unknown;type?:unknown}|undefined;
      if(!s.needs.includes(source)||upstream?.uses!=='flow.foreach'||
         upstream.with.max_items!==1||template?.uses!=='github.run'||
         !isWellFormedWorkflowGitHubRepository(action?.repository)||
         action?.workflowPath!=='.github/workflows/download.yml'||action?.type!=='task')
        throw new PlanError('untrusted_download_reference','/steps/'+steps.indexOf(s)+'/with/input/download_step_id');
    }
if(s.uses==='action.run'&&s.with.provider==='bark'&&
       (s.with.input as {download_step_id?:string}).download_step_id!==undefined){
      const source=(s.with.input as {download_step_id:string}).download_step_id;
      const upstream=steps.find(x=>x.id===source);
      const template=upstream?.with.template as {uses?:unknown;with?:{action?:unknown}}|undefined;
      const action=template?.with?.action as {repository?:unknown;workflowPath?:unknown;type?:unknown}|undefined;
      if(!s.needs.includes(source)||upstream?.uses!=='flow.foreach'||
         upstream.with.max_items!==1||template?.uses!=='github.run'||
         !isWellFormedWorkflowGitHubRepository(action?.repository)||
         action?.workflowPath!=='.github/workflows/download.yml'||action?.type!=='task')
        throw new PlanError('untrusted_download_reference','/steps/'+steps.indexOf(s)+'/with/input/download_step_id');
    }
    if(s.uses==='action.run'&&s.with.provider==='bark'){
      const source=(s.with.input as {session_step_id?:string}).session_step_id;
      if(source!==undefined){
        const upstream=steps.find(x=>x.id===source);
        const action=upstream?.with.action as {repository?:unknown;workflowPath?:unknown;type?:unknown}|undefined;
        if(!s.needs.includes(source)||upstream?.uses!=='github.run'||
           !isWellFormedWorkflowGitHubRepository(action?.repository)||
           (typeof action?.workflowPath!=='string'||!TRUSTED_BARK_SESSION_WORKFLOW_PATHS.has(action.workflowPath))||action?.type!=='session')
          throw new PlanError('untrusted_session_reference','/steps/'+steps.indexOf(s)+'/with/input/session_step_id');
      }
    }
    if(s.uses==='action.run'&&s.with.action==='weixin.send_text'){
      // Provider URL and recipient never come from a Draft or ordinary Step output.
      const source=(s.with.input as {session_step_id?:string}).session_step_id;
      if(source!==undefined){
        const upstream=steps.find(x=>x.id===source);
        const action=upstream?.with.action as {repository?:unknown;workflowPath?:unknown;type?:unknown}|undefined;
        if(!s.needs.includes(source)||upstream?.uses!=='github.run'||
           !isWellFormedWorkflowGitHubRepository(action?.repository)||
           (typeof action?.workflowPath!=='string'||!TRUSTED_WEIXIN_SESSION_WORKFLOW_PATHS.has(action.workflowPath))||
           action?.type!=='session')
          throw new PlanError('untrusted_session_reference','/steps/'+steps.indexOf(s)+'/with/input/session_step_id');
      }
    }
    for(const dep of s.needs)if(!ids.has(dep)||dep===s.id)throw new PlanError('invalid_dependencies');
    if(s.uses==='flow.wait'){
      if(!Number.isSafeInteger(s.with.duration_seconds)||Number(s.with.duration_seconds)<1||
         Number(s.with.duration_seconds)>PLAN_LIMITS.maxWaitSeconds)
        throw new PlanError('invalid_wait_duration','/steps/'+steps.indexOf(s)+'/duration_seconds');
    }else if(s.uses==='flow.wait_event'){
      if(typeof s.with.token_sha256!=='string'||!/^[a-f0-9]{64}$/.test(s.with.token_sha256))
        throw new PlanError('invalid_event_token_hash','/steps/'+steps.indexOf(s)+'/token_sha256');
      if(!Number.isSafeInteger(s.with.timeout_seconds)||Number(s.with.timeout_seconds)<1||
         Number(s.with.timeout_seconds)>PLAN_LIMITS.maxEventWaitSeconds)
        throw new PlanError('invalid_event_wait_timeout','/steps/'+steps.indexOf(s)+'/timeout_seconds');
    }else if(s.uses==='flow.loop'){
      // Source validation above owns item-context expressions and mode limits.
    }else if(s.uses==='flow.child'){
      try{expression(s.with.inputs,s,0,true,false,'/steps/'+steps.indexOf(s)+'/inputs');}catch(error){
        if(error instanceof PlanError)throw new PlanError(error.message,error.path==='/'?'/steps/'+steps.indexOf(s)+'/inputs':error.path);
        throw error;
      }
    }else if(s.uses==='flow.foreach'){
      const sourcePath='/steps/'+steps.indexOf(s);
      const check=(value:unknown,path:string,allowItem=false,allowTrigger=false)=>{
        try{expression(value,s,0,false,allowItem,path,allowTrigger);}
        catch(error){
          if(error instanceof PlanError)throw new PlanError(error.message,error.path==='/'?path:error.path);
          throw error;
        }
      };
      check(s.with.items,sourcePath+'/items',false,true);
      const children=(Array.isArray(s.with.templates)?s.with.templates:[s.with.template]) as
        Array<{id:string;uses:string;with:{data?:unknown;arguments?:unknown};if?:unknown}>;
      for(const [index,child] of children.entries()){
        const childPath=sourcePath+'/template/steps/'+index;
        const localStep={id:child.id,needs:[...s.needs,...children.slice(0,index).map(x=>x.id)]};
        const checkChild=(value:unknown,path:string,opaque=false)=>{
          try{expression(value,localStep,0,opaque,true,path,true);}
          catch(error){
            if(error instanceof PlanError)throw new PlanError(error.message,error.path==='/'?path:error.path);
            throw error;
          }
        };
        if(child.uses==='mcp.call')
          checkChild(child.with.arguments,childPath+'/with/arguments',true);
        // github.action identity is immutable. Only exact item ref objects in
        // the input map can vary; unsafe nested expressions are not accepted.
        else if(child.uses==='github.run'){
          const a=(child.with as {action:Record<string,unknown>}).action;
          const inputs=a.inputs as Record<string,unknown>;
          for(const [key,value] of Object.entries(inputs))
            if(isForeachTaskInputRef(value))checkChild(value,childPath+'/with/action/inputs/'+key);
        }
        else if(child.with.data!==undefined)
          checkChild(child.with.data,childPath+'/with/data');
        if(child.if!==undefined){
          checkChild(child.if,childPath+'/if');
          const op=child.if&&typeof child.if==='object'&&!Array.isArray(child.if)?Object.keys(child.if):[];
          if(typeof child.if!=='boolean'&&!(op.length===1&&['ref','eq','ne','gt','lt','and','or','not','matches'].includes(op[0])))
            throw new PlanError('invalid_condition',childPath+'/if');
        }
      }
    }else if(s.uses==='http.request'){
      httpExpression(s.with,s,'/steps/'+steps.indexOf(s)+'/with');
    }else if(s.uses==='mcp.call') expression(s.with.arguments,s,0,true,false,'/steps/'+steps.indexOf(s)+'/with/arguments',true);
    else if(s.uses==='github.run' && s.with.capability==='github.action') {
      // Action identity is an immutable literal, never a runtime expression.
      const a=s.with.action as Record<string,unknown>;
      for(const [key,value] of Object.entries(a)) {
        if(key==='inputs') expression(value,s,0,true,false,'/steps/'+steps.indexOf(s)+'/with/inputs');
        else if(typeof value==='string'&&value.includes('\${{'))throw new PlanError('dynamic_github_identity');
      }
    } else if(s.uses==='action.run'&&s.with.provider==='bark') {
      expression((s.with.input as {notification:unknown}).notification,s,0,true,false,'/steps/'+steps.indexOf(s)+'/with/input/notification');
    } else if(s.uses==='result.emit'&&s.with.require!==undefined){
      const path='/steps/'+steps.indexOf(s)+'/with';
      expression(s.with.data,s,0,false,false,path+'/data',true);
      expression(s.with.require,s,0,false,false,path+'/require',true,true);
      const op=s.with.require&&typeof s.with.require==='object'&&!Array.isArray(s.with.require)?Object.keys(s.with.require):[];
      if(typeof s.with.require!=='boolean'&&!(op.length===1&&['ref','eq','ne','gt','lt','and','or','not','matches'].includes(op[0])))
        throw new PlanError('invalid_condition',path+'/require');
    } else expression(s.with,s,0,false,false,'/steps/'+steps.indexOf(s)+'/with',true);
    if(s.if!==undefined){
      expression(s.if,s,0,false,false,'/steps/'+steps.indexOf(s)+'/if',true,true);
      const op=s.if && typeof s.if==='object' && !Array.isArray(s.if)?Object.keys(s.if):[];
      if(typeof s.if!=='boolean' && !(op.length===1 && ['ref','eq','ne','gt','lt','and','or','not','matches'].includes(op[0])))throw new PlanError('invalid_condition');
    }
  }
  if(parameters!==undefined){
    const check=(value:unknown,path:string)=>{
      if(Array.isArray(value)){value.forEach((item,i)=>check(item,path+'/'+i));return;}
      if(!value||typeof value!=='object')return;
      const obj=value as Record<string,unknown>;
      if(Object.keys(obj).length===1&&typeof obj.ref==='string'&&obj.ref.startsWith('inputs.')){
        const [,name,...tail]=obj.ref.split('.');
        if(name==='github'&&triggers?.some(trigger=>trigger.type==='github_event'))return;
        if(name==='email'&&triggers?.some(trigger=>trigger.type==='email'))return;
        if(!Object.hasOwn(parameters,name)||tail.length)
          throw new PlanError('unknown_public_parameter',path+'/ref');
      }
      for(const [key,inner] of Object.entries(obj))
        if(!(['input_schema','output_schema'].includes(key)&&/^\/steps\/\d+\/with(?:\/(?:template|templates\/\d+)\/with)?$/.test(path)))check(inner,path+'/'+key);
    };
    steps.forEach((s,i)=>check(s,'/steps/'+i));
  }
  await validateStaticOutputReferences(steps,trustedManifests);
  // Initial reviewed-write slice permits one static external write per Plan.
  // Do not turn a single owner grant into a multi-write fan-out.
  const writeSteps=steps.filter(s=>s.uses==='mcp.call'&&s.with.scope==='write');
  if(writeSteps.length>1)
    throw new PlanError('excessive_mcp_write_steps','/steps');
  const sorted:Step[]=[], pending=new Map(steps.map(s=>[s.id,s]));
  while(pending.size){
    const ready=[...pending.values()].filter(s=>s.needs.every(n=>sorted.some(t=>t.id===n))).sort((a,b)=>a.id<b.id?-1:a.id>b.id?1:0);
    if(!ready.length)throw new PlanError('cyclic_dependencies');
    if(ready.length>PLAN_LIMITS.maxParallel)throw new PlanError('excessive_parallelism');
    for(const s of ready){sorted.push(s);pending.delete(s.id);}
  }
  for(const s of sorted)if(s.callback_step!==undefined&&!reviewedDispatchCallback(s,sorted))
    throw new PlanError('invalid_dispatch_callback','/steps/'+steps.indexOf(s)+'/callback_step');
  if(saga&&!sorted.some(s=>s.compensate))
    throw new PlanError('saga_requires_compensation','/saga');
  let output:PublicWorkflowOutput|undefined;
  if(o.output===null)output=null;
  else if(o.output!==undefined){
    const declaration=object(o.output,'invalid_output_declaration');
    keys(declaration,['step','schema'],'/output');
    const source=sorted.find(s=>s.id===declaration.step);
    if(!source||!['result.emit','github.run','action.run'].includes(source.uses))
      throw new PlanError('invalid_output_source','/output/step');
    if(source.uses==='result.emit'){
      if(!Object.hasOwn(declaration,'schema'))throw new PlanError('output_schema_required','/output/schema');
      output={step:source.id,schema:normalizePublicOutputSchema(declaration.schema)};
    }else{
      if(Object.hasOwn(declaration,'schema'))throw new PlanError('output_schema_inherited','/output/schema');
      output={step:source.id};
    }
  }
  const plan:Plan={version:1,name:o.name,steps:sorted,...(output===undefined?{}:{output}),...(Object.keys(trustedManifests).length?{cloudflare_action_contracts:trustedManifests}:{}),...(saga?{saga}:{}),...(o.inputs===undefined?{}:{inputs:o.inputs as Record<string,unknown>}),...(parameters===undefined?{}:{parameters}),...(triggers?{triggers}:{})};
  const serial=JSON.stringify(canonical(plan));
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(serial));
  const digest=[...new Uint8Array(hash)].map(x=>x.toString(16).padStart(2,'0')).join('');
  return {plan,digest};
}

/** Gate public Draft syntax while preserving historical internal Plan compilation. */
export const compilePublicPlan=(source:string|unknown,manifests:Record<string,Record<string,unknown>>={})=>compilePlan(source,true,manifests);
