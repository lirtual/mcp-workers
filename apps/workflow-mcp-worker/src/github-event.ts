import {WorkflowInputError} from './workflow-parameters.ts';
import {createRemoteJWKSet,jwtVerify,type JWTPayload} from 'jose';
import {WorkflowService,StateError,type Env} from './store.ts';
import type {GithubEventName,GithubEventTrigger,Plan} from './plan.ts';

type KeyResolver=Parameters<typeof jwtVerify>[1];
const githubKeys=createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const SHA=/^[a-f0-9]{40}$/i, NUMBER=/^[1-9][0-9]{0,15}$/;
const MAX_EVENT_BYTES=48*1024;
const response=(status:number,error:string)=>Response.json({error},{status,headers:{'cache-control':'no-store'}});
type Claims=JWTPayload&{repository?:unknown;repository_id?:unknown;event_name?:unknown;workflow_ref?:unknown;job_workflow_ref?:unknown;ref?:unknown;sha?:unknown;run_id?:unknown;run_attempt?:unknown};
type SignedPush={repository:string;repository_id:number;event:'push';ref:string;sha:string;run_id:string};
type SignedEvent=SignedPush&{event_id:string;payload?:Record<string,unknown>};
function refMatches(pattern:string,actual:string):boolean{
 if(pattern==='refs/tags/*')return /^refs\/tags\/(?!\.)(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}$/.test(actual);
 if(pattern==='refs/heads/*')return /^refs\/heads\/(?!\.)(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}$/.test(actual);
 if(pattern==='refs/pull/*/merge')return /^refs\/pull\/[1-9][0-9]{0,8}\/merge$/.test(actual);
 return pattern===actual;
}
async function claimsFor(jwt:string,audience:string,trigger:GithubEventTrigger,keys:KeyResolver):Promise<Claims|null>{
 if(!jwt||jwt.length>8192||!/^workflow-github-[a-z0-9:-]{4,120}$/.test(audience))return null;
 let c:Claims;try{c=(await jwtVerify(jwt,keys,{issuer:'https://token.actions.githubusercontent.com',audience,algorithms:['RS256'],clockTolerance:'5s',maxTokenAge:'5m'})).payload as Claims;}catch{return null;}
 // A reusable Job has its own signed code identity, distinct from the event caller.
 // Only fall back for a direct/legacy token with no Job identity claim.
 const relayRef=trigger.workflow_ref??trigger.ref;
 const relayIdentity=Object.hasOwn(c,'job_workflow_ref')?c.job_workflow_ref:c.workflow_ref;
 if(typeof c.iat!=='number'||typeof c.exp!=='number'||c.exp-c.iat>600||
   c.repository!==trigger.repository||c.repository_id!==String(trigger.repository_id)||
   c.event_name!==trigger.event||typeof c.ref!=='string'||!refMatches(trigger.ref,c.ref)||
   relayRef.includes('*')||relayIdentity!==trigger.repository+'/'+trigger.workflow_path+'@'+relayRef||
   typeof c.sha!=='string'||!SHA.test(c.sha)||typeof c.run_id!=='string'||!NUMBER.test(c.run_id)||
   !Number.isSafeInteger(Number(c.run_id))||typeof c.run_attempt!=='string'||!NUMBER.test(c.run_attempt)||
   !Number.isSafeInteger(Number(c.run_attempt)))return null;
 return c;
}
export async function verifyGithubPushEvent(jwt:string,audience:string,trigger:GithubEventTrigger,keys:KeyResolver=githubKeys):Promise<SignedPush|null>{
 if(trigger.event!=='push')return null;const c=await claimsFor(jwt,audience,trigger,keys);if(!c)return null;
 return {repository:trigger.repository,repository_id:trigger.repository_id,event:'push',ref:c.ref as string,sha:c.sha as string,run_id:c.run_id as string};
}
function entityPayload(event:GithubEventName,raw:unknown,repository:string,repositoryId:number,runId:string):{payload:Record<string,unknown>;identity:string}|null{
 if(!raw||typeof raw!=='object'||Array.isArray(raw))return null;const root=raw as Record<string,unknown>;
 const repo=root.repository;if(!repo||typeof repo!=='object'||Array.isArray(repo))return null;const r=repo as Record<string,unknown>;
 if(r.full_name!==repository||String(r.id)!==String(repositoryId))return null;
 const action=typeof root.action==='string'&&root.action.length<=80?root.action:'';
 if(event==='release'){
  const e=root.release as Record<string,unknown>|undefined;if(!e||typeof e.id!=='number'||typeof e.tag_name!=='string')return null;
  const payload={action,release:{id:e.id,tag_name:e.tag_name,name:e.name??null,draft:e.draft===true,prerelease:e.prerelease===true,html_url:e.html_url??null,published_at:e.published_at??null,body:typeof e.body==='string'?e.body.slice(0,8192):''}};
  return {payload,identity:'release:'+e.id+':'+action+':'+String(e.published_at??e.updated_at??'')};
 }
 if(event==='issues'||event==='pull_request'){
  const e=(event==='issues'?root.issue:root.pull_request) as Record<string,unknown>|undefined;
  if(!e||typeof e.id!=='number'||!Number.isSafeInteger(e.number)||typeof e.title!=='string'||!action)return null;
  const labels=Array.isArray(e.labels)?e.labels.slice(0,50).map((x:unknown)=>typeof x==='object'&&x!==null&&typeof (x as {name?:unknown}).name==='string'?(x as {name:string}).name:'').filter(Boolean):[];
  const user=e.user&&typeof e.user==='object'?(e.user as Record<string,unknown>):{};
  const selected:Record<string,unknown>={id:e.id,number:e.number,title:e.title,state:e.state??null,html_url:e.html_url??null,updated_at:e.updated_at??e.created_at??null,user:{login:user.login??null},labels};
  if(event==='pull_request'){const base=e.base as Record<string,unknown>|undefined,head=e.head as Record<string,unknown>|undefined;selected.merged=e.merged??false;selected.base={ref:base?.ref??null};selected.head={ref:head?.ref??null,sha:head?.sha??null};}
  return {payload:{action,[event==='issues'?'issue':'pull_request']:selected},identity:event+':'+e.id+':'+action+':'+String(e.updated_at??e.created_at??runId)};
 }
 if(event==='workflow_run'){
  const e=root.workflow_run as Record<string,unknown>|undefined;if(!e||!Number.isSafeInteger(e.id)||!Number.isSafeInteger(e.run_attempt)||Number(e.run_attempt)<1||!action)return null;
  const payload={action,workflow_run:{id:e.id,name:e.name??null,event:e.event??null,status:e.status??null,conclusion:e.conclusion??null,html_url:e.html_url??null,head_branch:e.head_branch??null,head_sha:e.head_sha??null,run_number:e.run_number??null,run_attempt:e.run_attempt??null}};
  return {payload,identity:'workflow_run:'+e.id+':'+action+':attempt:'+e.run_attempt};
 }
 if(event==='repository_dispatch'){
  if(typeof root.action!=='string'||root.action.length>100)return null;
  const cp=root.client_payload??{};if(JSON.stringify(cp).length>16*1024)return null;
  return {payload:{event_type:root.action,client_payload:cp},identity:'repository_dispatch:'+runId};
 }
 return null;
}
export async function verifyGithubEventPayload(jwt:string,audience:string,trigger:GithubEventTrigger,raw:unknown,keys:KeyResolver=githubKeys):Promise<SignedEvent|null>{
 if(trigger.event==='push')return null;const c=await claimsFor(jwt,audience,trigger,keys);if(!c)return null;
 const entity=entityPayload(trigger.event,raw,trigger.repository,trigger.repository_id,c.run_id as string);if(!entity)return null;
 const eventId=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(entity.identity)))).map(x=>x.toString(16).padStart(2,'0')).join('');
 return {repository:trigger.repository,repository_id:trigger.repository_id,event:'push',ref:c.ref as string,sha:c.sha as string,run_id:c.run_id as string,event_id:eventId,payload:entity.payload};
}
async function requestBody(request:Request):Promise<{empty:boolean;value?:unknown}|null>{
 if(request.body===null)return {empty:true};const reader=request.body.getReader();const chunks:Uint8Array[]=[];let size=0;
 try{for(let i=0;i<32;i++){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_EVENT_BYTES)return null;chunks.push(part.value);}}
 finally{await reader.cancel().catch(()=>{});reader.releaseLock();}
 if(!size)return {empty:true};const text=new TextDecoder().decode(BufferLike.concat(chunks));try{return {empty:false,value:JSON.parse(text)};}catch{return null;}
}
const BufferLike={concat(parts:Uint8Array[]){const size=parts.reduce((n,x)=>n+x.length,0);const out=new Uint8Array(size);let at=0;for(const x of parts){out.set(x,at);at+=x.length;}return out;}};
export async function handleGithubEvent(request:Request,env:Env,keys:KeyResolver=githubKeys):Promise<Response>{
 const match=/^\/triggers\/github\/([^/]+)(?:\/([^/]+))?$/.exec(new URL(request.url).pathname);
 if(!match||!UUID.test(match[1]))return response(404,'not_found');if(request.method!=='POST')return response(405,'method_not_allowed');
 if(!env.DB||!env.WORKFLOW||!env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE)return response(503,'github_event_unavailable');
 const auth=request.headers.get('authorization');if(!auth?.startsWith('Bearer ')||auth.length>8300||!auth.slice(7)||auth.slice(7).includes(' '))return response(401,'unauthorized');
 try{
  const row=await env.DB.prepare('SELECT w.state,w.active_version_id,v.plan FROM workflows w JOIN workflow_versions v ON v.id=w.active_version_id WHERE w.id=? AND w.deleted_at IS NULL').bind(match[1]).first<{state:string;active_version_id:string;plan:string}>();
  if(!row)return response(404,'not_found');let plan:Plan;try{plan=JSON.parse(row.plan) as Plan;}catch{return response(503,'published_plan_invalid');}
  const sources=plan.triggers?.filter((x):x is GithubEventTrigger=>x.type==='github_event')??[];
  const trigger=match[2]?sources.find(x=>x.id===match[2]):sources.length===1?sources[0]:null;if(!trigger)return response(404,'not_found');
  const body=await requestBody(request);if(!body)return response(400,'invalid_event_body');
  let signed:SignedEvent;
  if(trigger.event==='push'){
   if(!body.empty)return response(400,'unexpected_body');const push=await verifyGithubPushEvent(auth.slice(7),env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE,trigger,keys);if(!push)return response(401,'unauthorized');signed={...push,event_id:push.run_id};
  }else{
   if(body.empty)return response(400,'event_body_required');const bytes=new TextEncoder().encode(JSON.stringify(body.value)).byteLength;if(bytes>MAX_EVENT_BYTES)return response(413,'event_body_too_large');
   const event=await verifyGithubEventPayload(auth.slice(7),env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE,trigger,body.value,keys);if(!event)return response(401,'unauthorized');signed=event;
  }
  if(row.state!=='active')return response(409,'workflow_not_active');
  const github=trigger.event==='push'?{repository:signed.repository,repository_id:signed.repository_id,event:'push',ref:signed.ref,sha:signed.sha,run_id:signed.run_id}:{repository:signed.repository,repository_id:signed.repository_id,event:trigger.event,ref:signed.ref,sha:signed.sha,run_id:signed.run_id,event_id:signed.event_id,payload:signed.payload};
  const inputs={github};
  const eventIdentity=trigger.id?trigger.id+':'+signed.event_id:signed.event_id;
  const keyHash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(eventIdentity)))).map(x=>x.toString(16).padStart(2,'0')).join('');
  const admissionKey='github-event-'+(trigger.id?keyHash:trigger.event==='push'?signed.run_id:keyHash);
  try{
   const started=await new WorkflowService(env).start(match[1],inputs,admissionKey,row.active_version_id,false,undefined,
    trigger.id===undefined?undefined:{type:'other',source_id:trigger.id,source_type:'github_event',event_id:signed.event_id,event:github});
   return Response.json({...started,deduplication:'github_event_identity'},{status:'idempotent_replay' in started&&started.idempotent_replay?200:202,headers:{'cache-control':'no-store'}});
  }catch(error){
   if(error instanceof WorkflowInputError)return Response.json({error:error.code,...(error.field?{field:error.field}:{})},{status:422,headers:{'cache-control':'no-store'}});
   if(error instanceof StateError){if(['workflow_not_active','published_version_changed','idempotency_conflict'].includes(error.code))return response(409,error.code);if(error.code==='run_capacity_exceeded')return response(429,error.code);}
   return response(503,'admission_unavailable');
  }
 }catch{return response(503,'github_event_unavailable');}
}
