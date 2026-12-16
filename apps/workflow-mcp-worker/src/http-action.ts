import type {Step} from './plan.ts';
import type {Env} from './store.ts';
import {ConfigurationError,configurationScopeName,configurationEntryName,type ConfigurationKey,type ConfigurationScope} from '../../configuration-worker/src/contract.ts';
import {readSelectedConfiguration} from './configuration-read.ts';

export const HTTP_FIELDS=['url','method','headers','query','body','body_format','timeout_ms','redirect','configuration'] as const;
const METHODS=new Set(['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS']);
const FORMATS=new Set(['json','text','form']);
const SECRET_NAME=/^[A-Z][A-Z0-9_]{0,79}$/;
const BUDGET=48*1024; // Existing serialized Run/Step result budget.
const bytes=(s:string)=>new TextEncoder().encode(s).byteLength;
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
export function isHttpSecretRef(value:unknown,scoped=false):value is {secret:string}{
 return record(value)&&Object.keys(value).length===1&&typeof value.secret==='string'&&(scoped?configurationEntryName.safeParse(value.secret).success:SECRET_NAME.test(value.secret));
}
export function isHttpVariableRef(value:unknown):value is {variable:string}{
 return record(value)&&Object.keys(value).length===1&&typeof value.variable==='string'&&configurationEntryName.safeParse(value.variable).success;
}
export function isHttpConfigurationScope(value:unknown):value is ConfigurationScope{
 return record(value)&&Object.keys(value).length===2&&configurationScopeName.safeParse(value.project).success&&configurationScopeName.safeParse(value.environment).success;
}
export class HttpDispatchError extends Error{
 readonly code:string; readonly uncertain:boolean;
 constructor(code:string,uncertain=false){super(code);this.code=code;this.uncertain=uncertain;}
}
const invalid=(code='http_invalid_request'):never=>{throw new HttpDispatchError(code);};
function target(raw:unknown):URL{
 if(typeof raw!=='string')return invalid('http_invalid_url');
 let url:URL;
 try{url=new URL(raw);}catch{return invalid('http_invalid_url');}
 if(!['https:','http:'].includes(url.protocol)||url.username||url.password||url.hash)return invalid('http_invalid_url');
 return url;
}
function scalar(value:unknown):string{
 if(typeof value==='string'||typeof value==='boolean'||(typeof value==='number'&&Number.isFinite(value)))return String(value);
 return invalid();
}
function form(value:unknown):URLSearchParams{
 if(!record(value))return invalid('http_invalid_body');
 const params=new URLSearchParams();
 for(const [key,val] of Object.entries(value))
  for(const item of Array.isArray(val)?val:[val])params.append(key,scalar(item));
 return params;
}
type Prepared={url:URL;method:string;headers:Headers;body?:string;timeout:number;redirect:'manual'|'follow';secrets:string[]};
export function prepareHttp(fields:Record<string,unknown>,secrets:string[]=[]):Prepared{
 const url=target(fields.url);
 const method=fields.method===undefined?'GET':typeof fields.method==='string'?fields.method.toUpperCase():'';
 if(!METHODS.has(method))return invalid('http_invalid_method');
 if(fields.query!==undefined)for(const [key,value] of form(fields.query))url.searchParams.append(key,value);
 const headers=new Headers();
 if(fields.headers!==undefined){
  if(!record(fields.headers))return invalid('http_invalid_headers');
  try{for(const [name,value] of Object.entries(fields.headers))headers.set(name,scalar(value));}
  catch{return invalid('http_invalid_headers');}
 }
 const format=fields.body_format??'json';
 if(typeof format!=='string'||!FORMATS.has(format))return invalid('http_invalid_body_format');
 let body:string|undefined;
 if(Object.hasOwn(fields,'body')){
  if(method==='GET'||method==='HEAD')return invalid('http_invalid_body');
  if(format==='json'){try{body=JSON.stringify(fields.body);}catch{return invalid('http_invalid_body');}}
  else if(format==='text'){if(typeof fields.body!=='string')return invalid('http_invalid_body');body=fields.body;}
  else body=form(fields.body).toString();
  if(body===undefined)return invalid('http_invalid_body');
  if(!headers.has('content-type'))headers.set('content-type',format==='json'?'application/json':format==='text'?'text/plain; charset=utf-8':'application/x-www-form-urlencoded');
 }
 const timeout=fields.timeout_ms??12000;
 if(typeof timeout!=='number'||!Number.isInteger(timeout)||timeout<1||timeout>25000)return invalid('http_invalid_timeout');
 const redirect=fields.redirect??'manual';
 if(redirect!=='manual'&&redirect!=='follow')return invalid('http_invalid_redirect');
 if(bytes(JSON.stringify({url:url.href,headers:[...headers],body}))>BUDGET)return invalid('http_request_too_large');
 return {url,method,headers,body,timeout,redirect,secrets};
}

/** Both selection and resolution walk precisely the same static syntax.
 * Expression results and caller data are never traversed for references. */
function walkHttpFields(source:Record<string,unknown>,staticBody:boolean,extended:boolean,visit:{
 variable:(name:string)=>unknown;secret:(name:string)=>unknown;
 expression:(v:unknown)=>unknown;concat:(items:unknown[])=>unknown;
}){
 const scope=source.configuration;
 function walk(v:unknown,literal=false,root=false):unknown{
  if(scope!==undefined&&isHttpVariableRef(v))return visit.variable(v.variable);
  if(isHttpSecretRef(v,scope!==undefined))return visit.secret(v.secret);
  if(Array.isArray(v))return v.map(x=>walk(x,literal));
  if(record(v)){
   if(Object.keys(v).length===1&&Array.isArray(v.concat))return visit.concat(v.concat.map(x=>walk(x,literal)));
   if(!literal&&Object.keys(v).length===1&&(['ref','eq','ne','gt','lt','and','or','not','matches','extract'].includes(Object.keys(v)[0]!)||extended&&Object.hasOwn(v,'calc')))return visit.expression(v);
   return Object.fromEntries(Object.entries(v).map(([k,x])=>[k,walk(x,literal||(root&&staticBody&&k==='body'))]));
  }
  return v;
 }
 const {configuration:_,...requestFields}=source;
 return walk(requestFields,false,true) as Record<string,unknown>;
}
export function resolveHttpFields(source:Record<string,unknown>,env:Env,evaluate:(v:unknown)=>unknown,staticBody=false,extended=false,values?:Record<string,string>){
 const secrets:string[]=[];
 const scope=source.configuration;
 if(scope!==undefined&&!isHttpConfigurationScope(scope))return invalid('http_invalid_configuration_scope');
 if(scope!==undefined&&!values)return invalid('http_configuration_unavailable');
 const configured=(name:string):string=>{
  if(!values||!Object.hasOwn(values,name))return invalid('configuration_key_missing');
  return values[name]!;
 };
 const fields=walkHttpFields(source,staticBody,extended,{
  variable:configured,
  secret(name){
   if(scope!==undefined){const value=configured(name);secrets.push(value);return value;}
   const binding='WORKFLOW_SECRET_'+name;
   const value=(env as unknown as Record<string,unknown>)[binding];
   if(!Object.hasOwn(env,binding)||typeof value!=='string'||!value)return invalid('http_secret_unavailable');
   secrets.push(value);return value;
  },
  expression(v){const result=evaluate(v);if(result===undefined)return invalid('http_unresolved_reference');return result;},
  concat(items){return items.map(scalar).join('');},
 });
 return prepareHttp(fields,secrets);
}

/** Resolve one scoped snapshot per executing HTTP step. No scoped fallback. */
export async function resolveRuntimeHttpFields(source:Record<string,unknown>,env:Env,evaluate:(v:unknown)=>unknown,staticBody=false,extended=false){
 if(source.configuration===undefined)return resolveHttpFields(source,env,evaluate,staticBody,extended);
 if(!isHttpConfigurationScope(source.configuration))return invalid('http_invalid_configuration_scope');
 const keys=new Map<string,ConfigurationKey>();
 const collect=(kind:ConfigurationKey['kind'],name:string)=>{keys.set(kind+':'+name,{kind,name});};
 walkHttpFields(source,staticBody,extended,{
  variable:name=>collect('variable',name),secret:name=>collect('secret',name),
  expression:()=>undefined,concat:()=>undefined,
 });
 try{
  const values=await readSelectedConfiguration(env,source.configuration,[...keys.values()]);
  return resolveHttpFields(source,env,evaluate,staticBody,extended,values);
 }catch(error){if(error instanceof ConfigurationError)return invalid(error.code);throw error;}
}

export type HttpResult={status:number;ok:boolean;headers:Record<string,string>;body:string;json?:unknown;
 headers_state:'complete'|'truncated';body_state:'complete'|'truncated'|'read_failed'|'redacted';json_state:'parsed'|'invalid'|'not_json'|'unavailable'};
type HttpOutcome={status:'succeeded'|'failed'|'indeterminate'|'skipped';output?:HttpResult;error_code?:string};
function redact(value:string,secrets:string[]):string{
 for(const secret of secrets){
  for(const variant of new Set([secret,encodeURIComponent(new TextDecoder().decode(new TextEncoder().encode(secret))),new URLSearchParams({v:secret}).toString().slice(2),JSON.stringify(secret).slice(1,-1)]))
   if(variant)value=value.split(variant).join('[redacted]');
 }
 return value;
}
function scrubHttpJson(value:unknown,secrets:string[]):unknown{
 return typeof value==='string'?redact(value,secrets):
  Array.isArray(value)?value.map(x=>scrubHttpJson(x,secrets)):
  record(value)?Object.fromEntries(Object.entries(value).map(([k,v])=>[redact(k,secrets),scrubHttpJson(v,secrets)])):value;
}
/** Parse an HTTP JSON body only after decoding escapes, then redact resolved
 * request Secrets from every key and string value before callers persist it. */
export function parseRedactedHttpJson(text:string,secrets:string[]):unknown{
 const parsed=JSON.parse(text);
 return secrets.length?scrubHttpJson(parsed,secrets):parsed;
}
export async function executeHttp(db:Env['DB'],step:Step,runId:string,request:Prepared,outbound:typeof fetch=fetch):Promise<HttpOutcome>{
 const fence=await db.prepare(
  "INSERT INTO mcp_dispatch_fences(run_id,step_id,generation,created_at) SELECT ?,?,0,? WHERE EXISTS (SELECT 1 FROM runs WHERE id=? AND outcome='running' AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested') ON CONFLICT(run_id,step_id) DO NOTHING"
 ).bind(runId,step.id,Date.now(),runId).run();
 if(fence.meta.changes!==1){
  const state=await db.prepare(`SELECT
    EXISTS(SELECT 1 FROM mcp_dispatch_fences WHERE run_id=? AND step_id=?) AS reserved,
    EXISTS(SELECT 1 FROM runs WHERE id=? AND error_code='cloudflare_action_cancel_requested') AS cancelled`)
    .bind(runId,step.id,runId).first<{reserved:number;cancelled:number}>();
  if(state?.reserved)return {status:'indeterminate',error_code:'http_dispatch_unconfirmed'};
  if(state?.cancelled)return {status:'skipped',error_code:'run_cancelled'};
  return {status:'failed',error_code:'http_dispatch_not_authorized'};
 }
 const controller=new AbortController();
 const timer=setTimeout(()=>controller.abort(),request.timeout);
 let response:Response;
 try{
  response=await outbound(request.url.href,{method:request.method,headers:request.headers,body:request.body,
   redirect:request.redirect,signal:controller.signal});
 }catch{
  clearTimeout(timer);
  return {status:'indeterminate',error_code:controller.signal.aborted?'http_timeout_unknown':'http_outcome_unknown'};
 }
 const result:HttpResult={status:response.status,ok:response.ok,headers:{},headers_state:'complete',body:'',body_state:'complete',json_state:'not_json'};
 try{
  for(const [name,value] of response.headers){
   const safeName=redact(name,request.secrets),safeValue=redact(value,request.secrets);
   const candidate={...result.headers,[safeName]:safeValue};
   if(bytes(JSON.stringify({...result,headers:candidate}))>BUDGET-256){result.headers_state='truncated';break;}
   result.headers=candidate;
  }
  if(response.body&&result.body_state==='complete'){
   const reader=response.body.getReader(),decoder=new TextDecoder();
   let raw='',read=0;
   try{
    for(;;){
     if(controller.signal.aborted)throw Error('aborted');
     const next=await new Promise<ReadableStreamReadResult<Uint8Array>>((resolve,reject)=>{
      const abort=()=>reject(Error('aborted'));
      controller.signal.addEventListener('abort',abort,{once:true});
      reader.read().then(resolve,reject).finally(()=>controller.signal.removeEventListener('abort',abort));
     });
     if(next.done){raw+=decoder.decode();break;}
     const remaining=BUDGET-read;
     raw+=decoder.decode(next.value.subarray(0,remaining),{stream:true});
     read+=next.value.byteLength;
     if(read>BUDGET){result.body_state='truncated';break;}
    }
   }catch{result.body_state='read_failed';}
   finally{
    if(result.body_state!=='complete')void reader.cancel().catch(()=>{});
    else reader.releaseLock();
   }
   const safe=redact(raw,request.secrets);
   result.body=result.body_state!=='complete'&&request.secrets.length?'':safe;
   if(result.body_state==='complete'&&safe!==raw)result.body_state='redacted';
  }else if(response.body)void response.body.cancel().catch(()=>{});
  if(result.body_state==='complete'||result.body_state==='redacted'){
   const jsonType=/[+/]json(?:\s*;|\s*$)/i.test(response.headers.get('content-type')??'');
   if(jsonType||/^\s*[\[{]/.test(result.body)){
    try{
     const parsed=JSON.parse(result.body);
     // Decode JSON escapes before inspecting individual strings and keys.
     result.json=scrubHttpJson(parsed,request.secrets);result.json_state='parsed';
     if(JSON.stringify(parsed)!==JSON.stringify(result.json)){
      result.body=JSON.stringify(result.json);result.body_state='redacted';
     }
    }catch{result.json_state='invalid';}
   }
  }else result.json_state='unavailable';
  if(bytes(JSON.stringify(result))>BUDGET){
   delete result.json;
   if(result.json_state==='parsed')result.json_state='unavailable';
   if(bytes(JSON.stringify(result))>BUDGET){
    result.body_state='truncated';
    result.body=request.secrets.length?'':result.body;
    while(bytes(JSON.stringify(result))>BUDGET&&result.body.length)result.body=result.body.slice(0,Math.floor(result.body.length/2));
   }
  }
  return {status:'succeeded',output:result};
 }finally{clearTimeout(timer);}
}
