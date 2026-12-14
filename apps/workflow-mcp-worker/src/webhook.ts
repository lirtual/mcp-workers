import {WorkflowInputError} from './workflow-parameters.ts';
import {WorkflowService, StateError, type Env} from './store.ts';
import type {Plan} from './plan.ts';

const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const TOKEN=/^[A-Za-z0-9_-]{43}$/;
const EVENT_ID=/^[A-Za-z0-9_.:-]{1,96}$/;
const MAX_BYTES=8192;
const response=(status:number,error:string)=>Response.json({error},{status,headers:{'cache-control':'no-store'}});

async function sha256(value:string):Promise<string>{
  const result=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return [...new Uint8Array(result)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
function constantTimeDigestEqual(left:string,right:string):boolean{
  if(!/^[a-f0-9]{64}$/.test(left)||!/^[a-f0-9]{64}$/.test(right))return false;
  let difference=0;
  for(let i=0;i<64;i++)difference|=left.charCodeAt(i)^right.charCodeAt(i);
  return difference===0;
}
async function boundedBody(request:Request):Promise<string>{
  const declared=Number(request.headers.get('content-length'));
  if(Number.isFinite(declared)&&declared>MAX_BYTES)throw new StateError('payload_too_large');
  const reader=request.body?.getReader();
  if(!reader)return "";
  let length=0;
  const chunks:Uint8Array[]=[];
  try{
    for(;;){
      const next=await reader.read();
      if(next.done)break;
      length+=next.value.byteLength;
      if(length>MAX_BYTES)throw new StateError('payload_too_large');
      chunks.push(next.value);
    }
  }finally{reader.releaseLock();}
  const bytes=new Uint8Array(length);
  let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return new TextDecoder('utf-8',{fatal:true}).decode(bytes);
}
function legacyInputs(body:string):Record<string,unknown>|null{
  const raw:unknown=JSON.parse(body);
  if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;
  const values=raw as Record<string,unknown>;
  if(Object.keys(values).length>32||
     Object.keys(values).some(k=>!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(k)||
       ['constructor','prototype','__proto__'].includes(k)))return null;
  return values;
}

function formFields(raw:string):Record<string,string|string[]>{
  // URLSearchParams normally replaces invalid UTF-8/percent escapes; reject
  // malformed encodings rather than admitting a different business event.
  decodeURIComponent(raw.replace(/\+/g,' '));
  const values=new Map<string,string|string[]>();
  for(const [key,value] of new URLSearchParams("?"+raw)){
    const previous=values.get(key);
    if(previous===undefined)values.set(key,value);
    else if(Array.isArray(previous))previous.push(value);
    else values.set(key,[previous,value]);
  }
  return Object.fromEntries(values);
}
function extendedType(type:string|undefined):boolean{
  return type==='application/json'||type==='application/x-www-form-urlencoded'||
    type==='application/xml'||!!type?.startsWith('text/')||!!(type?.startsWith('application/')&&type.endsWith('+xml'));
}
function requestEvent(request:Request,type:string,raw:string,selected:string[]){
  const queryRaw=new URL(request.url).search.slice(1);
  const headers=Object.fromEntries(selected.flatMap(name=>{
    const value=request.headers.get(name);
    return value===null?[]:[[name,value]];
  }));
  if(new TextEncoder().encode(raw+queryRaw+JSON.stringify(headers)).byteLength>MAX_BYTES)
    throw new StateError('payload_too_large');
  let body:unknown=raw;
  if(type==='application/json'){
    body=JSON.parse(raw,(_key,value)=>{
      if(typeof value==='number'&&!Number.isFinite(value))throw new StateError('invalid_payload');
      return value;
    });
    if(!body||typeof body!=='object')throw new StateError('invalid_payload');
  }else if(type==='application/x-www-form-urlencoded')body=formFields(raw);
  return {body,query:formFields(queryRaw),headers};
}

/** One narrowly scoped bearer credential per published Webhook plan.
 * The Draft/Plan holds only its SHA-256 digest, not the secret. External
 * callers cannot use the owner MCP bearer and cannot forge Cron admission.
 */
export async function handleWorkflowWebhook(request:Request,env:Env):Promise<Response>{
  const path=new URL(request.url).pathname;
  const match=/^\/triggers\/webhook\/([^/]+)(?:\/([^/]+))?$/.exec(path);
  if(!match||!UUID.test(match[1]))return response(404,'not_found');
  if(request.method!=='POST')return response(405,'method_not_allowed');
  if(!env.DB||!env.WORKFLOW)return response(503,'workflow_bindings_missing');
  try{
    const row=await env.DB.prepare(
      'SELECT w.state,w.active_version_id,v.plan FROM workflows w '+
      'JOIN workflow_versions v ON v.id=w.active_version_id WHERE w.id=? AND w.deleted_at IS NULL'
    ).bind(match[1]).first<{state:string;active_version_id:string;plan:string}>();
    if(!row)return response(404,'not_found');
    let plan:Plan;
    try{plan=JSON.parse(row.plan) as Plan;}catch{return response(503,'published_plan_invalid');}
    const sources=plan.triggers?.filter((item):item is Extract<NonNullable<Plan['triggers']>[number],{type:'webhook'}>=>item.type==='webhook')??[];
    const auth=request.headers.get('authorization');
    if(!auth?.startsWith('Bearer ')||!TOKEN.test(auth.slice(7)))
      return response(401,'unauthorized');
    const actual=await sha256(auth.slice(7));
    const trigger=match[2]?sources.find(item=>item.id===match[2]):
      sources.find(item=>constantTimeDigestEqual(actual,item.token_sha256));
    if(!trigger)return response(match[2]?404:401,match[2]?'not_found':'unauthorized');
    if(!constantTimeDigestEqual(actual,trigger.token_sha256))return response(401,'unauthorized');
    if(row.state!=='active')return response(409,'workflow_not_active');
    const eventId=request.headers.get('x-workflow-event-id');
    if(eventId!==null&&!EVENT_ID.test(eventId))return response(400,'invalid_event_id');
    const type=request.headers.get('content-type')?.split(';',1)[0].trim().toLowerCase();
    const extended=trigger.request!==undefined;
    if(extended?!extendedType(type):type!=='application/json')return response(415,'invalid_content_type');
    let inputs:Record<string,unknown>|null;
    let event:unknown;
    try{
      const raw=await boundedBody(request);
      if(extended){
        event=requestEvent(request,type!,raw,trigger.request!.headers??[]);
        inputs={};
      }else{
        inputs=legacyInputs(raw);
        event=inputs;
      }
    }catch(error){return response(error instanceof StateError&&error.code==='payload_too_large'?413:400,'invalid_payload');}
    if(!inputs)return response(400,'invalid_payload');
    const defined=plan.inputs??{};
    if(plan.parameters===undefined&&Object.keys(inputs).some(key=>!Object.hasOwn(defined,key)))
      return response(422,'unknown_input');
    const key=eventId===null?'webhook-'+crypto.randomUUID():
      'webhook-'+await sha256(trigger.id===undefined?eventId:trigger.id+':'+eventId);
    try{
      const started=await new WorkflowService(env).start(match[1],inputs,key,row.active_version_id,false,undefined,
        trigger.id===undefined?undefined:{type:'other',source_id:trigger.id,source_type:'webhook',event_id:eventId??key,event});
      return Response.json({...started,deduplication:eventId===null?'none':'stable_event_id'},{
        status:'idempotent_replay' in started&&started.idempotent_replay?200:202,
        headers:{'cache-control':'no-store'},
      });
    }catch(error){
      if(error instanceof WorkflowInputError)return Response.json({error:error.code,...(error.field?{field:error.field}:{})},{status:422,headers:{'cache-control':'no-store'}});
      if(error instanceof StateError){
        if(['workflow_not_active','published_version_changed','idempotency_conflict'].includes(error.code))
          return response(409,error.code);
        if(error.code==='run_capacity_exceeded')return response(429,error.code);
        if(extended&&['payload_too_large','result_too_large'].includes(error.code))return response(413,'invalid_payload');
      }
      return response(503,'admission_unavailable');
    }
  }catch{return response(503,'webhook_unavailable');}
}
