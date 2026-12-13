import { XMLParser } from 'fast-xml-parser';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { canonicalJsonString, toolSchemaDigest, type Plan, type PollTrigger } from './plan.ts';
import { PRODUCTION_PORTAL_ENDPOINT, POLL_PORTAL_ENDPOINT, scopedPublicMcpFetch } from './mcp-public-fetch.ts';
import { parseRedactedHttpJson, resolveHttpFields } from './http-action.ts';
import { WorkflowService, serializeRunPayload, StateError, type Env, type TriggerContext } from './store.ts';
import { resolveWorkflowParameters, WorkflowInputError } from './workflow-parameters.ts';
import { ScheduledD1BudgetExceeded } from './scheduled-d1-budget.ts';

const MAX_BYTES=1024*1024, MAX_ITEMS=400, MAX_SOURCE_PAGES_PER_TICK=32, parser=new XMLParser({ignoreAttributes:false,processEntities:false});
const obj=(x:unknown):x is Record<string,unknown>=>x!==null&&typeof x==='object'&&!Array.isArray(x);
const json=(x:unknown)=>canonicalJsonString(x);
const hash=async(x:unknown)=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(json(x))))).map(n=>n.toString(16).padStart(2,'0')).join('');
function at(v:unknown,path:string):unknown{let x=v;for(const k of path?path.split('.'):[]){if(!obj(x)||!Object.hasOwn(x,k))return undefined;x=x[k];}return x;}
function getItems(payload:unknown,t:PollTrigger):unknown[]{const x=at(payload,t.items_path);if(!Array.isArray(x)||x.length>MAX_ITEMS)throw Error('poll_items_invalid');return x;}
export function parsePollFeed(xml:string,itemsPath='items',idField='id'):unknown[]{const p=xmlFeed(xml);const items=at(p,itemsPath);if(!Array.isArray(items)||items.length>MAX_ITEMS)throw Error('poll_items_invalid');return items.map(x=>obj(x)&&at(x,idField)===undefined?{...x,id:at(x,'guid')??at(x,'link')??at(x,'@_href')}:x);}
function xmlFeed(xml:string):unknown{
 if(new TextEncoder().encode(xml).byteLength>MAX_BYTES)throw Error('poll_response_too_large');
 const x=parser.parse(xml);
 if(obj(x.rss)&&obj(x.rss.channel)){
  const a=x.rss.channel.item;const list=a===undefined?[]:Array.isArray(a)?a:[a];
  return {items:list.map((i:unknown)=>{if(!obj(i))return i;const guid=obj(i.guid)?i.guid['#text']:i.guid;return {...i,id:guid??i.id??i.link};})};
 }
 if(obj(x.feed)){
  const a=x.feed.entry;const list=a===undefined?[]:Array.isArray(a)?a:[a];
  return {items:list.map((i:unknown)=>{if(!obj(i))return i;const link=Array.isArray(i.link)?i.link[0]:i.link;const href=obj(link)?link['@_href']:link;return {...i,id:i.id??href};})};
 }
 throw Error('poll_feed_invalid');
}
async function body(r:Response):Promise<string>{
 if(r.status>=300&&r.status<400)throw Error('poll_redirect_denied');if(!r.ok)throw Error('poll_source_http_error');
 if(Number(r.headers.get('content-length')??0)>MAX_BYTES)throw Error('poll_response_too_large');
 const reader=r.body?.getReader();if(!reader)return '';const decoder=new TextDecoder();let size=0,text='';
 try{for(;;){const part=await reader.read();if(part.done)break;size+=part.value.byteLength;if(size>MAX_BYTES){await reader.cancel().catch(()=>{});throw Error('poll_response_too_large');}text+=decoder.decode(part.value,{stream:true});}return text+decoder.decode();}
 finally{reader.releaseLock();}
}
// Validators belong only to a fully committed, non-paginated representation.
type PollValidator={previous:string|null;next:string|null};
const NOT_MODIFIED=Symbol('poll_not_modified');
function etag(value:string|null):string|null{
 return value&&value.length<=512&&/^(?:W\/)?"[\x21\x23-\x7e]*"$/.test(value)?value:null;
}
function conditionalHeaders(headers:Headers,validator:PollValidator|undefined){
 if(validator?.previous)headers.set('if-none-match',validator.previous);
 return headers;
}
function conditionalResponse(r:Response,validator:PollValidator|undefined){
 const reusable=!/\bno-store\b/i.test(r.headers.get('cache-control')??'')&&r.headers.get('vary')?.trim()!=='*';
 if(r.status===304){
  if(!validator?.previous)throw Error('poll_unexpected_not_modified');
  validator.next=reusable?validator.previous:null;
  return true;
 }
 if(validator&&r.status===200&&reusable)validator.next=etag(r.headers.get('etag'));
 return false;
}
async function readHttp(env:Env,t:PollTrigger,cursor:string|null,progressCursor:string|null,validator:PollValidator|undefined):Promise<unknown>{
 const req={...(t.source as {request:Record<string,unknown>}).request};
 if(t.pagination&&(cursor||progressCursor)){if(String(req.method??'GET').toUpperCase()==='GET'){const u=new URL(String(req.url));if(cursor)u.searchParams.set(t.pagination.request_field,cursor);if(progressCursor&&t.pagination.progress_request_field)u.searchParams.set(t.pagination.progress_request_field,progressCursor);req.url=u.href;}else{req.body={...(obj(req.body)?req.body:{}),...(cursor?{[t.pagination.request_field]:cursor}:{}),...(progressCursor&&t.pagination.progress_request_field?{[t.pagination.progress_request_field]:progressCursor}:{})};}}
 const p=resolveHttpFields(req,env,()=>undefined,true);
 // Do not persist validators for authenticated/custom header requests or
 // redirected representations; credentials and page cursors can change.
 const eligible=p.method==='GET'&&!p.secrets.length&&p.redirect==='manual'&&[...p.headers.keys()].every(key=>key==='accept')?validator:undefined;
 conditionalHeaders(p.headers,eligible);
 const c=new AbortController();const timer=setTimeout(()=>c.abort(),Number(req.timeout_ms??12000));
 try{const r=await fetch(p.url.href,{method:p.method,headers:p.headers,...(p.body===undefined?{}:{body:p.body}),redirect:p.redirect,signal:c.signal});if(conditionalResponse(r,eligible))return NOT_MODIFIED;try{const result=parseRedactedHttpJson(await body(r),p.secrets);
  if(p.method==='POST'&&obj(req.body)&&typeof req.body.query==='string'&&obj(result)&&Object.hasOwn(result,'errors')&&
    (!Array.isArray(result.errors)||result.errors.length>0))throw Error('poll_graphql_errors');
  return result;}catch(e){if(e instanceof SyntaxError)throw Error('poll_json_invalid');throw e;}}finally{clearTimeout(timer);}
}
async function readFeed(t:PollTrigger,validator:PollValidator|undefined):Promise<unknown>{const c=new AbortController(),timer=setTimeout(()=>c.abort(),12000);try{const headers=conditionalHeaders(new Headers({accept:'application/atom+xml, application/rss+xml, application/xml, text/xml'}),validator);const r=await fetch(String(t.source.url),{headers,redirect:'manual',signal:c.signal});if(conditionalResponse(r,validator))return NOT_MODIFIED;return xmlFeed(await body(r));}catch(e){if(c.signal.aborted)throw Error('poll_source_timeout');throw e;}finally{clearTimeout(timer);}}
type McpPollTool=Awaited<ReturnType<Client['listTools']>>['tools'][number];
type McpPollSession={client:Client;transport:StreamableHTTPClientTransport;ready?:Promise<void>;tools:Map<string,McpPollTool>;close:()=>Promise<void>};
// Poll MCP is pinned to one Portal endpoint; reuse its read-only session for every source and page in this Cron tick.
function createMcpPollSession(env:Env):McpPollSession{const client=new Client({name:'workflow-mcp-source-poll',version:'0.1.0'});const endpoint=POLL_PORTAL_ENDPOINT;const transport=new StreamableHTTPClientTransport(new URL(endpoint),{fetch:scopedPublicMcpFetch(endpoint,fetch,{clientId:env.WORKFLOW_MCP_PORTAL_CLIENT_ID??'',clientSecret:env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET??''},endpoint)});return {client,transport,tools:new Map(),close:async()=>{await client.close().catch(()=>{});}};}
async function readMcp(env:Env,p:Plan,t:PollTrigger,cursor:string|null,progressCursor:string|null,session:McpPollSession):Promise<unknown>{
 const s=t.source;if(p.mcp_target_risks_accepted!==true||!p.mcp_approvals?.some(g=>g.endpoint===s.endpoint&&g.tool===s.tool&&g.scope==='read'&&g.schema_digest===s.schema_digest))throw Error('poll_mcp_not_approved');
 if(s.endpoint!==PRODUCTION_PORTAL_ENDPOINT||env.WORKFLOW_MCP_PORTAL_ENDPOINT!==PRODUCTION_PORTAL_ENDPOINT||!env.WORKFLOW_MCP_PORTAL_CLIENT_ID||!env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET)throw Error('poll_mcp_portal_unavailable');
 const check=async()=>env.DB.prepare("SELECT state,generation FROM portal_connection_auth WHERE id='portal'").first<{state:string;generation:number}>();
 const authorized=async()=>{const auth=await check();if(auth?.state!=='enabled'||auth.generation!==p.mcp_connection_generation)throw Error('poll_mcp_authorization_changed');};
 const name=String(s.tool);let tool=session.tools.get(name);
 if(!tool){
  await authorized();
  if(!session.ready)session.ready=session.client.connect(session.transport);
  await session.ready;
  // This is the Portal's native metadata operation, not an additional business
  // grant. Query the exact approved name rather than listing every tool.
  const queryDefinition:McpPollTool={name:'portal_query_tools',inputSchema:{type:'object',properties:{pattern:{type:'string'}},required:['pattern']}};
  const pattern='^'+name.replace(/[.*+?^${}()|[\]\\]/g,'\\$&')+'$';
  const discovery=await session.client.callTool({name:queryDefinition.name,arguments:{pattern}},{toolDefinition:queryDefinition});
  if(discovery.isError)throw Error('poll_mcp_discovery_failed');
  const payload=mcpResultJson(discovery,'poll_mcp_discovery_failed');
  const matches:Record<string,unknown>[]=[];
  function visit(value:unknown,depth=0){
   if(depth>5||(!obj(value)&&!Array.isArray(value)))return;
   if(obj(value)&&value.name===name){matches.push(value);return;}
   for(const child of Object.values(value))visit(child,depth+1);
  }
  visit(payload);
  const candidate=matches[0];
  if(matches.length!==1||!candidate||!obj(candidate.inputSchema)||candidate.inputSchema.type!=='object'||(candidate.outputSchema!==undefined&&(!obj(candidate.outputSchema)||candidate.outputSchema.type!=='object'))||!obj(candidate.annotations)||candidate.annotations.readOnlyHint!==true||candidate.annotations.destructiveHint===true)throw Error('poll_mcp_tool_not_readonly');
  tool=candidate as McpPollTool;
  if(await toolSchemaDigest(tool.inputSchema,tool.outputSchema)!==s.schema_digest)throw Error('poll_mcp_schema_changed');
  session.tools.set(name,tool);
 }else if(await toolSchemaDigest(tool.inputSchema,tool.outputSchema)!==s.schema_digest)throw Error('poll_mcp_schema_changed');
 await authorized();
 // Reuse the exact live Tool we just verified, not the SDK's whole-catalog cache lookup.
 const args=obj(s.arguments)?s.arguments:{};const result=await session.client.callTool({name:String(s.tool),arguments:t.pagination?{...args,...(cursor?{[t.pagination.request_field]:cursor}:{}),...(progressCursor&&t.pagination.progress_request_field?{[t.pagination.progress_request_field]:progressCursor}:{})}:args},{toolDefinition:tool});
 await authorized();if(result.isError)throw Error('poll_mcp_tool_failed');
 return mcpResultJson(result,'poll_mcp_result_invalid');
}
function mcpResultJson(result:Awaited<ReturnType<Client['callTool']>>,errorCode:string):unknown{
 if(obj(result.structuredContent)){if(new TextEncoder().encode(JSON.stringify(result.structuredContent)).byteLength>MAX_BYTES)throw Error('poll_response_too_large');return result.structuredContent;}
 const parts=result.content.filter(x=>x.type==='text').map(x=>x.text);let size=0;for(const part of parts){size+=new TextEncoder().encode(part).byteLength;if(size>MAX_BYTES)throw Error('poll_response_too_large');}
 try{return JSON.parse(parts.join(''));}catch{throw Error(errorCode);}
}

async function pages(env:Env,p:Plan,t:PollTrigger,cursor:string|null,progressCursor:string|null,pendingProgressCursor:string|null,mcpSession:McpPollSession|undefined,pageLimit:number,validator:PollValidator|undefined):Promise<{items:unknown[];cursor:string|null;progressCursor:string|null;deferred:boolean}>{
 const items:unknown[]=[];let nextCursor=cursor,current=cursor,nextProgress=pendingProgressCursor??progressCursor,deferred=false,pagesRead=0;const seen=new Set<string>(),limit=Math.min(t.pagination?.max_pages??1,pageLimit);
 for(let i=0;i<limit;i++){
  let x:unknown;
  try{x=t.source.type==='http'?await readHttp(env,t,current,progressCursor,validator):t.source.type==='feed'?await readFeed(t,validator):mcpSession?await readMcp(env,p,t,current,progressCursor,mcpSession):(()=>{throw Error('poll_mcp_session_unavailable');})();}
  catch(error){if(error instanceof ScheduledD1BudgetExceeded&&pagesRead){deferred=true;break;}throw error;}
  pagesRead++;
  if(x===NOT_MODIFIED){nextCursor=null;break;}
  items.push(...getItems(x,t));if(items.length>MAX_ITEMS)throw Error('poll_page_budget_exceeded');
  if(!t.pagination){nextCursor=null;break;}
  if(t.pagination.progress_field){const p=at(x,t.pagination.progress_field);if(p!==undefined&&p!==null&&p!==''){if(typeof p!=='string'&&typeof p!=='number')throw Error('poll_progress_cursor_invalid');nextProgress=String(p);}}
  const v=at(x,t.pagination.cursor_field);if(v===undefined||v===null||v===''){nextCursor=null;break;}
  if(typeof v!=='string'&&typeof v!=='number')throw Error('poll_cursor_invalid');const token=String(v);
  if(token===current||seen.has(token))throw Error('poll_cursor_repeated');seen.add(token);current=token;nextCursor=token;
  if(i===limit-1)deferred=true;
 }
 return {items,cursor:nextCursor,progressCursor:nextProgress,deferred};
}
type Item={identity:string;identity_hash:string;value:unknown;watch:Record<string,unknown>;previous?:Record<string,unknown>;changed_fields:string[];revision:number};
type Stored={identity_value:string;identity_hash:string;watch_json:string;revision:number};
type Entry={identity:string;identity_hash:string;watch:Record<string,unknown>;revision:number};
function sourceType(t:PollTrigger){return t.source.type==='http'?'http_poll':t.source.type==='mcp'?'mcp_poll':'feed_poll';}
function diff(a:Record<string,unknown>,b:Record<string,unknown>,fields:string[]){return fields.filter(f=>json(a[f]??null)!==json(b[f]??null));}
async function identify(values:unknown[],t:PollTrigger){
 const identities=new Set<string>();
 return Promise.all(values.map(async value=>{
  const id=at(value,t.id_field);
  if(typeof id!=='string'&&typeof id!=='number'||String(id).length<1||String(id).length>512)throw Error('poll_item_identity_missing');
  const identity=String(id);if(identities.has(identity))throw Error('poll_item_identity_conflict');identities.add(identity);
  return {identity,identity_hash:await hash(identity),value};
 }));
}
function snapshot(values:Awaited<ReturnType<typeof identify>>,t:PollTrigger,old:Map<string,{identity:string;watch:Record<string,unknown>;revision:number}>):Item[]{
 const result:Item[]=[];const identities=new Set<string>();
 for(const {identity,identity_hash,value} of values){
  if(identities.has(identity_hash))throw Error('poll_item_identity_conflict');identities.add(identity_hash);
  const watch=Object.fromEntries(t.watch_fields.map(f=>[f,at(value,f)??null]));const prior=old.get(identity_hash);const changed_fields=prior?diff(prior.watch,watch,t.watch_fields):[];
  result.push({identity,identity_hash,value,watch,...(prior?{previous:prior.watch}:{}),changed_fields,revision:(prior?.revision??0)+(!prior||changed_fields.length?1:0)});
 }return result;
}
const leaseOwner=`EXISTS(SELECT 1 FROM source_poll_state s JOIN workflows w ON w.id=s.workflow_id WHERE s.workflow_id=? AND s.trigger_id=? AND s.lease_token=? AND s.semantic_digest=? AND s.version_id=? AND s.lease_until>? AND w.state='active' AND w.deleted_at IS NULL AND w.active_version_id=?)`;
function eventContext(t:PollTrigger,eventId:string,event:Record<string,unknown>):TriggerContext{
 return {type:'other',source_id:t.id,source_type:sourceType(t),event_id:eventId,event};
}
async function queue(env:Env,w:string,v:string,p:Plan,t:PollTrigger,semanticDigest:string,leaseToken:string,items:Item[],now:number,clock:()=>number){
 const ordered=[...items].sort((a,b)=>a.identity_hash.localeCompare(b.identity_hash));const stmts:D1PreparedStatement[]=[];
 let rejected:string|null=null;
 async function add(group:Item[]):Promise<void>{
  const payload=group.map(x=>({id:x.identity,identity:x.identity,value:x.value,...(x.previous?{previous:x.previous}:{}),changed_fields:x.changed_fields}));
  const entries:Entry[]=group.map(x=>({identity:x.identity,identity_hash:x.identity_hash,watch:x.watch,revision:x.revision}));
  const eventId=await hash({source:t.id,semantic_digest:semanticDigest,entries:entries.map(x=>[x.identity_hash,x.revision])});
  const event={source_id:t.id,source_type:sourceType(t),event_id:eventId,...(t.batch_size===1?payload[0]:{events:payload})};
  const inputs=t.input?{[t.input]:t.batch_size===1?payload[0]:payload}:{},key='source-event-'+await hash({w,t:t.id,semantic_digest:semanticDigest,eventId});
  try{
   serializeRunPayload(inputs,eventContext(t,eventId,event));
   serializeRunPayload(resolveWorkflowParameters(p,inputs));
  }catch(e){
   if(e instanceof StateError&&['payload_too_large','result_too_large'].includes(e.code)){
    if(group.length>1){const mid=Math.ceil(group.length/2);await add(group.slice(0,mid));await add(group.slice(mid));}
    else rejected='poll_event_too_large';
    return;
   }
   if(e instanceof WorkflowInputError){rejected=e.code;return;}
   throw e;
  }
  stmts.push(env.DB.prepare(`INSERT OR IGNORE INTO source_poll_pending(workflow_id,trigger_id,version_id,event_id,identity_hash,revision,event_json,input_json,watch_json,admission_key,created_at) SELECT ?,?,?,?,?,?,?,?,?,?,? WHERE ${leaseOwner}`).bind(w,t.id,v,eventId,'batch',0,JSON.stringify({event,entries}),JSON.stringify(inputs),JSON.stringify(entries),key,now,w,t.id,leaseToken,semanticDigest,v,clock(),v));
 }
 for(let i=0;i<ordered.length;i+=t.batch_size)await add(ordered.slice(i,i+t.batch_size));
 if(stmts.length)await env.DB.batch(stmts);
 return {queued:stmts.length,rejected};
}
type AdmissionBudget={remaining:number;attempted:boolean};
async function admit(env:Env,w:string,v:string,t:PollTrigger,semanticDigest:string,leaseToken:string,budget:AdmissionBudget,clock:()=>number){const q=await env.DB.prepare("SELECT p.event_id,p.event_json,p.input_json,p.admission_key FROM source_poll_pending p JOIN source_poll_state s ON s.workflow_id=p.workflow_id AND s.trigger_id=p.trigger_id JOIN workflows w ON w.id=s.workflow_id WHERE p.workflow_id=? AND p.trigger_id=? AND s.lease_token=? AND s.lease_until>? AND s.semantic_digest=? AND s.version_id=? AND w.state='active' AND w.deleted_at IS NULL AND w.active_version_id=? ORDER BY p.created_at,p.event_id LIMIT 33").bind(w,t.id,leaseToken,clock(),semanticDigest,v,v).all<{event_id:string;event_json:string;input_json:string;admission_key:string}>();const pending=q.results??[];let count=0;
 if(!pending.length)return {count:0,blocked:false,status:'admitted'};
 const processLimit=Math.min(32,budget.remaining);if(!processLimit)return {count:0,blocked:true,status:'admission_backlog'};
 for(const row of pending.slice(0,processLimit)){const frozen=JSON.parse(row.event_json) as {event:Record<string,unknown>;entries:Entry[]};const ctx=eventContext(t,row.event_id,frozen.event);
  try{const prior=await env.DB.prepare('SELECT version_id FROM runs WHERE workflow_id=? AND admission_key=?').bind(w,row.admission_key).first<{version_id:string}>();const targetVersion=prior?.version_id??v;budget.remaining--;budget.attempted=true;const started=await new WorkflowService(env).start(w,JSON.parse(row.input_json) as Record<string,unknown>,row.admission_key,targetVersion,false,prior?undefined:v,ctx);
   if(started.start_state==='start_unknown'){count++;await env.DB.prepare("UPDATE source_poll_state SET last_status='startup_unknown',last_error='workflow_start_unconfirmed' WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND lease_until>?").bind(w,t.id,leaseToken,semanticDigest,clock()).run();return {count,blocked:true,status:'admission_unknown'};}
   const guard=`EXISTS(SELECT 1 FROM source_poll_state s JOIN workflows w ON w.id=s.workflow_id WHERE s.workflow_id=? AND s.trigger_id=? AND s.lease_token=? AND s.lease_until>? AND s.semantic_digest=? AND s.version_id=? AND w.state='active' AND w.deleted_at IS NULL AND w.active_version_id=?)`;
   const stmts=frozen.entries.map(x=>env.DB.prepare(`INSERT INTO source_poll_items(workflow_id,trigger_id,identity_hash,identity_value,watch_json,revision) SELECT ?,?,?,?,?,? WHERE ${guard} ON CONFLICT(workflow_id,trigger_id,identity_hash) DO UPDATE SET identity_value=excluded.identity_value,watch_json=excluded.watch_json,revision=excluded.revision`).bind(w,t.id,x.identity_hash,x.identity,JSON.stringify(x.watch),x.revision,w,t.id,leaseToken,clock(),semanticDigest,v,v));
   stmts.push(env.DB.prepare(`DELETE FROM source_poll_pending WHERE workflow_id=? AND trigger_id=? AND event_id=? AND ${guard}`).bind(w,t.id,row.event_id,w,t.id,leaseToken,clock(),semanticDigest,v,v));await env.DB.batch(stmts);count++;
  }catch(e){if(e instanceof ScheduledD1BudgetExceeded)throw e;const code=e instanceof Error?e.message:'poll_admission_unknown';const status=code.includes('capacity')?'capacity_limited':code==='published_version_changed'||code==='published_version_missing'?'version_changed':code==='idempotency_conflict'?'idempotency_conflict':['invalid_inputs','unknown_input','required_input'].includes(code)||code.startsWith('invalid_input_')?'input_invalid':'admission_failed';await env.DB.prepare('UPDATE source_poll_state SET last_status=?,last_error=? WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND lease_until>?').bind(status,code.slice(0,80),w,t.id,leaseToken,semanticDigest,clock()).run();return {count,blocked:true,status};}
 }
 if(pending.length>processLimit){await env.DB.prepare("UPDATE source_poll_state SET last_status='admission_backlog',last_error='pending_events_remain' WHERE workflow_id=? AND trigger_id=? AND lease_token=?").bind(w,t.id,leaseToken).run();return {count,blocked:true,status:'admission_backlog'};}
 return {count,blocked:false,status:'admitted'};
}
type PollState={response_etag:string|null;semantic_digest:string|null;cursor:string|null;progress_cursor:string|null;pending_progress_cursor:string|null;baseline_complete:number|null};
async function releaseBlocked(env:Env,w:string,v:string,t:PollTrigger,leaseToken:string,semanticDigest:string,scheduledTime:number,status:string,clock:()=>number){return env.DB.prepare('UPDATE source_poll_state SET next_check_at=?,last_checked_at=?,last_status=?,lease_token=NULL,lease_until=0 WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND lease_until>? AND EXISTS(SELECT 1 FROM workflows WHERE id=? AND state=\'active\' AND deleted_at IS NULL AND active_version_id=?)').bind(scheduledTime+t.interval_minutes*60000,scheduledTime,status,w,t.id,leaseToken,semanticDigest,clock(),w,v).run();}
async function poll(env:Env,w:string,v:string,p:Plan,t:PollTrigger,scheduledTime:number,clock:()=>number,mcpSession:McpPollSession|undefined,pageLimit:number,current:PollState,hasPending:boolean,budget:AdmissionBudget){
 const semantics=await hash({source:t.source,items_path:t.items_path,id_field:t.id_field,initial:t.initial,watch_fields:t.watch_fields,input:t.input??null,pagination:t.pagination??null});
 const reset=current.semantic_digest!==null&&current.semantic_digest.split(':')[0]!==semantics,leaseToken=crypto.randomUUID();
 // A source returning to former semantics must not reuse historical Run keys.
 const digest=reset||current.semantic_digest===null?semantics+':'+leaseToken:current.semantic_digest;
 const acquisitionTime=clock();
 // Consume the old validator in the lease acquisition itself: a crash or
 // partial admission must force a full read, not a stale 304 shortcut.
 const lock=await env.DB.batch([
  env.DB.prepare('INSERT OR IGNORE INTO source_poll_state(workflow_id,trigger_id,version_id,semantic_digest,next_check_at,lease_until) VALUES(?,?,?,?,0,0)').bind(w,t.id,v,digest),
  env.DB.prepare("UPDATE source_poll_state SET response_etag=NULL,version_id=?,semantic_digest=?,baseline_complete=CASE WHEN semantic_digest IS ? THEN baseline_complete ELSE 0 END,next_check_at=CASE WHEN semantic_digest IS ? THEN next_check_at ELSE 0 END,cursor=CASE WHEN semantic_digest IS ? THEN cursor ELSE NULL END,progress_cursor=CASE WHEN semantic_digest IS ? THEN progress_cursor ELSE NULL END,pending_progress_cursor=CASE WHEN semantic_digest IS ? THEN pending_progress_cursor ELSE NULL END,last_status=CASE WHEN semantic_digest IS ? THEN last_status ELSE 'rebaseline' END,last_error=CASE WHEN semantic_digest IS ? THEN last_error ELSE NULL END,lease_token=?,lease_until=? WHERE workflow_id=? AND trigger_id=? AND (semantic_digest IS ? OR (? IS NULL AND semantic_digest=?)) AND response_etag IS ? AND lease_until<=? AND (semantic_digest IS NOT ? OR next_check_at<=?) AND EXISTS(SELECT 1 FROM workflows WHERE id=? AND state='active' AND deleted_at IS NULL AND active_version_id=?)").bind(v,digest,current.semantic_digest,current.semantic_digest,current.semantic_digest,current.semantic_digest,current.semantic_digest,current.semantic_digest,current.semantic_digest,leaseToken,acquisitionTime+150000,w,t.id,current.semantic_digest,current.semantic_digest,digest,current.response_etag,acquisitionTime,current.semantic_digest,scheduledTime,w,v),
  ...(reset?[
   env.DB.prepare('DELETE FROM source_poll_pending WHERE workflow_id=? AND trigger_id=? AND EXISTS(SELECT 1 FROM source_poll_state WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND version_id=?)').bind(w,t.id,w,t.id,leaseToken,digest,v),
   env.DB.prepare('DELETE FROM source_poll_items WHERE workflow_id=? AND trigger_id=? AND EXISTS(SELECT 1 FROM source_poll_state WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND version_id=?)').bind(w,t.id,w,t.id,leaseToken,digest,v),
  ]:[]),
 ]);
 if(!lock[1]?.meta.changes)return {checked:false,count:0,status:'not_due'};
 try{
  const pending=hasPending?await admit(env,w,v,t,digest,leaseToken,budget,clock):{count:0,blocked:false,status:'admitted'};if(pending.blocked){const released=await releaseBlocked(env,w,v,t,leaseToken,digest,scheduledTime,pending.status,clock);return {checked:Boolean(released.meta.changes),count:pending.count,status:pending.status};}
  if(pending.count>0&&budget.remaining===0){const released=await releaseBlocked(env,w,v,t,leaseToken,digest,scheduledTime,'events_admitted',clock);return {checked:Boolean(released.meta.changes),count:pending.count,status:'events_admitted'};}
  const effectiveCursor=reset?null:current.cursor,effectiveProgress=reset?null:current.progress_cursor,effectivePendingProgress=reset?null:current.pending_progress_cursor;
  const validator:PollValidator|undefined=t.pagination||t.source.type==='mcp'?undefined:{previous:!reset&&!hasPending&&current.baseline_complete===1?etag(current.response_etag):null,next:null};
  const result=await pages(env,p,t,effectiveCursor,effectiveProgress,effectivePendingProgress,mcpSession,pageLimit,validator),old=new Map<string,{identity:string;watch:Record<string,unknown>;revision:number}>();
  const baseline=reset||current.baseline_complete!==1,identified=await identify(result.items,t);
  if(identified.length&&!(baseline&&t.initial==='baseline')){
   const ids=identified.map(value=>value.identity_hash);
   const rows=await env.DB.prepare('SELECT identity_hash,identity_value,watch_json,revision FROM source_poll_items WHERE workflow_id=? AND trigger_id=? AND identity_hash IN (SELECT value FROM json_each(?))').bind(w,t.id,JSON.stringify(ids)).all<Stored>();
   for(const row of rows.results??[])old.set(row.identity_hash,{identity:row.identity_value,watch:JSON.parse(row.watch_json) as Record<string,unknown>,revision:row.revision});
  }
  const items=snapshot(identified,t,old);
  const changes=items.filter(x=>baseline?t.initial==='process'&&!old.has(x.identity_hash):!old.has(x.identity_hash)||x.changed_fields.length>0);
  let baselineWrites:D1PreparedStatement[]|null=null,queued=0,rejected:string|null=null;
  if(baseline&&t.initial==='baseline'){
   baselineWrites=items.map(x=>env.DB.prepare(`INSERT OR IGNORE INTO source_poll_items(workflow_id,trigger_id,identity_hash,identity_value,watch_json,revision) SELECT ?,?,?,?,?,0 WHERE ${leaseOwner}`).bind(w,t.id,x.identity_hash,x.identity,JSON.stringify(x.watch),w,t.id,leaseToken,digest,v,clock(),v));
  }else ({queued,rejected}=await queue(env,w,v,p,t,digest,leaseToken,changes,scheduledTime,clock));
  const newly=queued?await admit(env,w,v,t,digest,leaseToken,budget,clock):{count:0,blocked:false,status:'admitted'},blocked=newly.blocked||rejected!==null;
  const rejectionStatus=rejected==='poll_event_too_large'?'capacity_limited':'input_invalid';
  const status=newly.blocked?newly.status:rejected?rejectionStatus:result.deferred?'budget_deferred':changes.length?'events_admitted':'no_change';
  const nextProgress=result.deferred?(reset?null:current.progress_cursor):result.progressCursor;
  const pendingProgress=result.deferred?result.progressCursor:null;
  const saveStatement=env.DB.prepare('UPDATE source_poll_state SET response_etag=?,version_id=?,baseline_complete=CASE WHEN ?=1 THEN 1 ELSE baseline_complete END,next_check_at=?,cursor=?,progress_cursor=?,pending_progress_cursor=?,last_checked_at=?,last_status=?,last_error=CASE WHEN ? IS NOT NULL THEN ? WHEN ?=1 THEN NULL ELSE last_error END,lease_token=NULL,lease_until=0 WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND lease_until>? AND EXISTS(SELECT 1 FROM workflows WHERE id=? AND state=\'active\' AND deleted_at IS NULL AND active_version_id=?)').bind(blocked||result.deferred?null:validator?.next??null,v,baseline&&!blocked&&!result.deferred?1:reset?0:current.baseline_complete??0,scheduledTime+t.interval_minutes*60000,blocked?effectiveCursor:result.cursor,blocked?(reset?null:current.progress_cursor??null):nextProgress,blocked?(reset?null:current.pending_progress_cursor??null):pendingProgress,scheduledTime,status,newly.blocked?null:rejected,newly.blocked?null:rejected,blocked?0:1,w,t.id,leaseToken,digest,clock(),w,v);
  const saved=baselineWrites?((await env.DB.batch([...baselineWrites,saveStatement])).at(-1)! as D1Result):await saveStatement.run();
  if(!saved.meta.changes)return {checked:false,count:0,status:'stale_lease'};
  return {checked:true,count:pending.count+newly.count,status};
 }catch(e){const budgetExceeded=e instanceof ScheduledD1BudgetExceeded,message=e instanceof Error?e.message:'poll_source_failed',status=budgetExceeded?'budget_deferred':'source_failed';await env.DB.prepare('UPDATE source_poll_state SET version_id=?,next_check_at=?,last_checked_at=?,last_status=?,last_error=CASE WHEN ?=1 THEN last_error ELSE ? END,lease_token=NULL,lease_until=0 WHERE workflow_id=? AND trigger_id=? AND lease_token=? AND semantic_digest=? AND lease_until>? AND EXISTS(SELECT 1 FROM workflows WHERE id=? AND state=\'active\' AND deleted_at IS NULL AND active_version_id=?)').bind(v,scheduledTime+t.interval_minutes*60000,scheduledTime,status,budgetExceeded?1:0,message.slice(0,80),w,t.id,leaseToken,digest,clock(),w,v).run();return {checked:true,count:0,status};}
}
export async function runScheduledSourcePolls(env:Env,time:number,clock:()=>number=()=>time){const out={checked:0,admitted:0,failed:0,capacity_limited:0,deferred:0,budget_deferred:0};
 const due="FROM workflows w JOIN workflow_versions v ON v.id=w.active_version_id JOIN json_each(v.plan,'$.triggers') t LEFT JOIN source_poll_state s ON s.workflow_id=w.id AND s.trigger_id=json_extract(t.value,'$.id') WHERE w.state='active' AND w.deleted_at IS NULL AND json_extract(t.value,'$.type')='poll' AND (s.trigger_id IS NULL OR (s.next_check_at<=? AND s.lease_until<=?))";
 type DueRow={id:string;version_id:string;plan:string;trigger_id:string;response_etag:string|null;semantic_digest:string|null;cursor:string|null;progress_cursor:string|null;pending_progress_cursor:string|null;baseline_complete:number|null;has_pending:number;total_count:number};
 let rows:{results?:DueRow[]};
 try{rows=await env.DB.prepare(`SELECT w.id,v.id AS version_id,v.plan,json_extract(t.value,'$.id') AS trigger_id,s.response_etag,s.semantic_digest,s.cursor,s.progress_cursor,s.pending_progress_cursor,s.baseline_complete,EXISTS(SELECT 1 FROM source_poll_pending pp WHERE pp.workflow_id=w.id AND pp.trigger_id=json_extract(t.value,'$.id')) AS has_pending,COUNT(*) OVER() AS total_count ${due} ORDER BY CASE WHEN EXISTS(SELECT 1 FROM source_poll_pending pp WHERE pp.workflow_id=w.id AND pp.trigger_id=json_extract(t.value,'$.id')) THEN 0 ELSE 1 END,COALESCE(s.next_check_at,0),w.id,trigger_id LIMIT 10`).bind(time,clock()).all<DueRow>();}
 catch(error){if(error instanceof ScheduledD1BudgetExceeded){out.deferred++;out.budget_deferred++;return out;}throw error;}
 out.deferred=Math.max(0,Number(rows.results?.[0]?.total_count??0)-(rows.results?.length??0));
 const candidates:(NonNullable<typeof rows.results>[number]&{planValue:Plan;trigger:PollTrigger})[]=[];
 const plans=new Map<string,Plan>();
 for(const row of rows.results??[]){let p=plans.get(row.version_id);if(!p){try{p=JSON.parse(row.plan) as Plan;plans.set(row.version_id,p);}catch{continue;}}const t=p.triggers?.find((x):x is PollTrigger=>x.type==='poll'&&x.id===row.trigger_id);if(t)candidates.push({...row,planValue:p,trigger:t});}
 // Allocate one page per due source first, then distribute remaining pages round-robin.
 // 32 page requests leave room under Free's 50 external-subrequest cap for the
 // shared Portal MCP handshake, up to four precise metadata queries and other work in this existing Cron invocation.
 const maxPages=candidates.map(x=>x.trigger.pagination?.max_pages??1),pageLimits=maxPages.map(()=>1);let remaining=Math.max(0,MAX_SOURCE_PAGES_PER_TICK-pageLimits.length);
 for(;remaining>0;){let progressed=false;for(let i=0;i<pageLimits.length&&remaining>0;i++){if(pageLimits[i]!<maxPages[i]!){pageLimits[i]=pageLimits[i]!+1;remaining--;progressed=true;}}if(!progressed)break;}
 let mcpSession:McpPollSession|undefined;const admissionBudget:AdmissionBudget={remaining:1,attempted:false};let mcpChecks=0;
 try{for(let i=0;i<candidates.length;i++){const {id,version_id,planValue,trigger,response_etag,semantic_digest,cursor,progress_cursor,pending_progress_cursor,baseline_complete,has_pending}=candidates[i]!;if(trigger.source.type==='mcp'&&mcpChecks>=4){out.deferred++;continue;}if(trigger.source.type==='mcp'){mcpChecks++;if(!mcpSession)mcpSession=createMcpPollSession(env);}if(i>=6)admissionBudget.remaining=0;let r:Awaited<ReturnType<typeof poll>>;try{r=await poll(env,id,version_id,planValue,trigger,time,clock,mcpSession,pageLimits[i]!,{response_etag,semantic_digest,cursor,progress_cursor,pending_progress_cursor,baseline_complete},Boolean(has_pending),admissionBudget);}catch(error){if(error instanceof ScheduledD1BudgetExceeded){out.deferred+=candidates.length-i;out.budget_deferred+=candidates.length-i;break;}throw error;}if(r.checked)out.checked++;out.admitted+=r.count;if(r.status==='source_failed')out.failed++;if(r.status==='capacity_limited')out.capacity_limited++;if(r.status==='budget_deferred'){out.budget_deferred++;out.deferred++;}if(r.status==='admission_backlog')out.deferred++;}}
 finally{if(mcpSession)await mcpSession.close();}
 return out;
}
