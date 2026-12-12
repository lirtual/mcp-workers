import { XMLParser } from 'fast-xml-parser';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { canonicalJsonString, toolSchemaDigest, type Plan, type PollTrigger } from './plan.ts';
import { PRODUCTION_PORTAL_ENDPOINT, scopedPublicMcpFetch } from './mcp-public-fetch.ts';
import { resolveHttpFields } from './http-action.ts';
import { WorkflowService, type Env } from './store.ts';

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
async function readHttp(env:Env,t:PollTrigger,cursor:string|null):Promise<unknown>{
 const req=structuredClone((t.source as {request:Record<string,unknown>}).request);
 if(cursor&&t.pagination){const f=t.pagination.request_field;if(String(req.method??'GET').toUpperCase()==='GET'){const u=new URL(String(req.url));u.searchParams.set(f,cursor);req.url=u.href;}else req.body={...(obj(req.body)?req.body:{}),[f]:cursor};}
 const p=resolveHttpFields(req,env,()=>undefined);const c=new AbortController();const timer=setTimeout(()=>c.abort(),Number(req.timeout_ms??12000));
 try{const r=await fetch(p.url.href,{method:p.method,headers:p.headers,...(p.body===undefined?{}:{body:p.body}),redirect:'manual',signal:c.signal});try{return JSON.parse(await body(r));}catch(e){if(e instanceof SyntaxError)throw Error('poll_json_invalid');throw e;}}finally{clearTimeout(timer);}
}
async function readFeed(t:PollTrigger):Promise<unknown>{const c=new AbortController(),timer=setTimeout(()=>c.abort(),12000);try{const r=await fetch(String(t.source.url),{headers:{accept:'application/atom+xml, application/rss+xml, application/xml, text/xml'},redirect:'manual',signal:c.signal});return xmlFeed(await body(r));}catch(e){if(c.signal.aborted)throw Error('poll_source_timeout');throw e;}finally{clearTimeout(timer);}}
type McpPollTool=Awaited<ReturnType<Client['listTools']>>['tools'][number];
type McpPollSession={client:Client;transport:StreamableHTTPClientTransport;ready?:Promise<void>;tools?:McpPollTool[];close:()=>Promise<void>};
// Poll MCP is pinned to one Portal endpoint; reuse its read-only session for every source and page in this Cron tick.
function createMcpPollSession(env:Env):McpPollSession{const client=new Client({name:'workflow-mcp-source-poll',version:'0.1.0'});const endpoint=PRODUCTION_PORTAL_ENDPOINT;const transport=new StreamableHTTPClientTransport(new URL(endpoint),{fetch:scopedPublicMcpFetch(endpoint,fetch,{clientId:env.WORKFLOW_MCP_PORTAL_CLIENT_ID??'',clientSecret:env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET??''},endpoint)});return {client,transport,close:async()=>{await client.close().catch(()=>{});}};}
async function readMcp(env:Env,p:Plan,t:PollTrigger,cursor:string|null,session:McpPollSession):Promise<unknown>{
 const s=t.source;if(p.mcp_target_risks_accepted!==true||!p.mcp_approvals?.some(g=>g.endpoint===s.endpoint&&g.tool===s.tool&&g.scope==='read'&&g.schema_digest===s.schema_digest))throw Error('poll_mcp_not_approved');
 if(s.endpoint!==PRODUCTION_PORTAL_ENDPOINT||env.WORKFLOW_MCP_PORTAL_ENDPOINT!==PRODUCTION_PORTAL_ENDPOINT||!env.WORKFLOW_MCP_PORTAL_CLIENT_ID||!env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET)throw Error('poll_mcp_portal_unavailable');
 const check=async()=>env.DB.prepare("SELECT state,generation FROM portal_connection_auth WHERE id='portal'").first<{state:string;generation:number}>();
 const authorized=async()=>{const auth=await check();if(auth?.state!=='enabled'||auth.generation!==p.mcp_connection_generation)throw Error('poll_mcp_authorization_changed');};
 await authorized();
 if(!session.ready)session.ready=(async()=>{await session.client.connect(session.transport);session.tools=(await session.client.listTools()).tools;})();
 await session.ready;const matches=(session.tools??[]).filter(x=>x.name===s.tool);const tool=matches[0];
 if(matches.length!==1||!tool||tool.annotations?.readOnlyHint!==true||tool.annotations?.destructiveHint===true)throw Error('poll_mcp_tool_not_readonly');
 if(await toolSchemaDigest(tool.inputSchema,tool.outputSchema)!==s.schema_digest)throw Error('poll_mcp_schema_changed');
 await authorized();
 const args=obj(s.arguments)?s.arguments:{};const result=await session.client.callTool({name:String(s.tool),arguments:cursor&&t.pagination?{...args,[t.pagination.request_field]:cursor}:args});
 await authorized();if(result.isError)throw Error('poll_mcp_tool_failed');
 if(obj(result.structuredContent)){if(new TextEncoder().encode(JSON.stringify(result.structuredContent)).byteLength>MAX_BYTES)throw Error('poll_response_too_large');return result.structuredContent;}
 const parts=result.content.filter(x=>x.type==='text').map(x=>x.text);let size=0;for(const part of parts){size+=new TextEncoder().encode(part).byteLength;if(size>MAX_BYTES)throw Error('poll_response_too_large');}
 try{return JSON.parse(parts.join(''));}catch{throw Error('poll_mcp_result_invalid');}
}
async function pages(env:Env,p:Plan,t:PollTrigger,cursor:string|null,mcpSession:McpPollSession|undefined,pageLimit:number):Promise<{items:unknown[];cursor:string|null;deferred:boolean}>{
 const items:unknown[]=[];let nextCursor=cursor,current=cursor,deferred=false;const seen=new Set<string>(),limit=Math.min(t.pagination?.max_pages??1,pageLimit);
 for(let i=0;i<limit;i++){
  const x=t.source.type==='http'?await readHttp(env,t,current):t.source.type==='feed'?await readFeed(t):mcpSession?await readMcp(env,p,t,current,mcpSession):(()=>{throw Error('poll_mcp_session_unavailable');})();
  items.push(...getItems(x,t));if(items.length>MAX_ITEMS)throw Error('poll_page_budget_exceeded');
  if(!t.pagination){nextCursor=null;break;}
  const v=at(x,t.pagination.cursor_field);if(v===undefined||v===null||v===''){nextCursor=null;break;}
  if(typeof v!=='string'&&typeof v!=='number')throw Error('poll_cursor_invalid');const token=String(v);
  if(token===current||seen.has(token))throw Error('poll_cursor_repeated');seen.add(token);current=token;nextCursor=token;
  if(i===limit-1)deferred=true;
 }
 return {items,cursor:nextCursor,deferred};
}
type Item={identity:string;identity_hash:string;value:unknown;watch:Record<string,unknown>;previous?:Record<string,unknown>;changed_fields:string[];revision:number};
type Stored={identity_value:string;identity_hash:string;watch_json:string;revision:number};
type Entry={identity:string;identity_hash:string;watch:Record<string,unknown>;revision:number};
function sourceType(t:PollTrigger){return t.source.type==='http'?'http_poll':t.source.type==='mcp'?'mcp_poll':'feed_poll';}
function diff(a:Record<string,unknown>,b:Record<string,unknown>,fields:string[]){return fields.filter(f=>json(a[f]??null)!==json(b[f]??null));}
async function snapshot(values:unknown[],t:PollTrigger,old:Map<string,{identity:string;watch:Record<string,unknown>;revision:number}>):Promise<Item[]>{
 const result:Item[]=[];const identities=new Set<string>();
 for(const value of values){const id=at(value,t.id_field);if(typeof id!=='string'&&typeof id!=='number'||String(id).length<1||String(id).length>512)throw Error('poll_item_identity_missing');
  const identity=String(id),identity_hash=await hash(identity);if(identities.has(identity_hash))throw Error('poll_item_identity_conflict');identities.add(identity_hash);
  const watch=Object.fromEntries(t.watch_fields.map(f=>[f,at(value,f)??null]));const prior=old.get(identity_hash);const changed_fields=prior?diff(prior.watch,watch,t.watch_fields):[];
  result.push({identity,identity_hash,value,watch,...(prior?{previous:prior.watch}:{}),changed_fields,revision:(prior?.revision??0)+(!prior||changed_fields.length?1:0)});
 }return result;
}
async function queue(env:Env,w:string,v:string,t:PollTrigger,items:Item[],now:number):Promise<number>{
 const ordered=[...items].sort((a,b)=>a.identity_hash.localeCompare(b.identity_hash));const groups:Item[][]=[];for(let i=0;i<ordered.length;i+=t.batch_size)groups.push(ordered.slice(i,i+t.batch_size));const stmts=[];
 for(const group of groups){const payload=group.map(x=>({id:x.identity,identity:x.identity,value:x.value,...(x.previous?{previous:x.previous}:{}),changed_fields:x.changed_fields}));
  const entries:Entry[]=group.map(x=>({identity:x.identity,identity_hash:x.identity_hash,watch:x.watch,revision:x.revision}));
  const eventId=await hash({source:t.id,entries:entries.map(x=>[x.identity_hash,x.revision])});const event={source_id:t.id,source_type:sourceType(t),event_id:eventId,events:payload,...(t.batch_size===1?payload[0]:{})};
  const inputs=t.input?{[t.input]:t.batch_size===1?payload[0]:payload}:{},key='source-event-'+await hash({w,t:t.id,eventId});
  stmts.push(env.DB.prepare('INSERT OR IGNORE INTO source_poll_pending(workflow_id,trigger_id,version_id,event_id,identity_hash,revision,event_json,input_json,watch_json,admission_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)').bind(w,t.id,v,eventId,'batch',0,JSON.stringify({event,entries}),JSON.stringify(inputs),JSON.stringify(entries),key,now));
 }
 if(stmts.length)await env.DB.batch(stmts);return stmts.length;
}
async function admit(env:Env,w:string,v:string,t:PollTrigger){const q=await env.DB.prepare('SELECT event_id,event_json,input_json,admission_key FROM source_poll_pending WHERE workflow_id=? AND trigger_id=? ORDER BY created_at,event_id LIMIT 32').bind(w,t.id).all<{event_id:string;event_json:string;input_json:string;admission_key:string}>();let count=0;
 for(const row of q.results??[]){const frozen=JSON.parse(row.event_json) as {event:Record<string,unknown>;entries:Entry[]};const ctx={type:'other',source_id:t.id,source_type:sourceType(t),event_id:row.event_id,event:frozen.event,events:Array.isArray(frozen.event.events)?frozen.event.events:[],...(obj(frozen.event.previous)?{previous:frozen.event.previous}:{}),...(Array.isArray(frozen.event.changed_fields)?{changed_fields:frozen.event.changed_fields as string[]}: {})};
  try{const prior=await env.DB.prepare('SELECT version_id FROM runs WHERE workflow_id=? AND admission_key=?').bind(w,row.admission_key).first<{version_id:string}>();const targetVersion=prior?.version_id??v;const started=await new WorkflowService(env).start(w,JSON.parse(row.input_json) as Record<string,unknown>,row.admission_key,targetVersion,false,prior?undefined:v,ctx);
   if(started.start_state==='start_unknown'){count++;await env.DB.prepare("UPDATE source_poll_state SET last_status='startup_unknown',last_error='workflow_start_unconfirmed' WHERE workflow_id=? AND trigger_id=?").bind(w,t.id).run();return {count,blocked:true,status:'admission_unknown'};}
   const stmts=frozen.entries.map(x=>env.DB.prepare('INSERT INTO source_poll_items(workflow_id,trigger_id,identity_hash,identity_value,watch_json,revision) VALUES(?,?,?,?,?,?) ON CONFLICT(workflow_id,trigger_id,identity_hash) DO UPDATE SET identity_value=excluded.identity_value,watch_json=excluded.watch_json,revision=excluded.revision').bind(w,t.id,x.identity_hash,x.identity,JSON.stringify(x.watch),x.revision));
   stmts.push(env.DB.prepare('DELETE FROM source_poll_pending WHERE workflow_id=? AND trigger_id=? AND event_id=?').bind(w,t.id,row.event_id));await env.DB.batch(stmts);count++;if(started.start_state==='start_unknown')break;
  }catch(e){const code=e instanceof Error?e.message:'poll_admission_unknown';await env.DB.prepare("UPDATE source_poll_state SET last_status=?,last_error=? WHERE workflow_id=? AND trigger_id=?").bind(code.includes('capacity')?'capacity_limited':'admission_blocked',code.slice(0,80),w,t.id).run();return {count,blocked:true};}
 }const remaining=await env.DB.prepare('SELECT COUNT(*) AS count FROM source_poll_pending WHERE workflow_id=? AND trigger_id=?').bind(w,t.id).first<{count:number}>();if(Number(remaining?.count??0)>0){await env.DB.prepare("UPDATE source_poll_state SET last_status='admission_backlog',last_error='pending_events_remain' WHERE workflow_id=? AND trigger_id=?").bind(w,t.id).run();return {count,blocked:true,status:'admission_backlog'};}return {count,blocked:false,status:'admitted'};
}
async function poll(env:Env,w:string,v:string,p:Plan,t:PollTrigger,now:number,mcpSession:McpPollSession|undefined,pageLimit:number){
 const digest=await hash({source:t.source,items_path:t.items_path,id_field:t.id_field,initial:t.initial,watch_fields:t.watch_fields,input:t.input??null,pagination:t.pagination??null});
 await env.DB.prepare('INSERT OR IGNORE INTO source_poll_state(workflow_id,trigger_id,version_id,semantic_digest,next_check_at,lease_until) VALUES(?,?,?,?,0,0)').bind(w,t.id,v,digest).run();
 const old=await env.DB.prepare('SELECT semantic_digest FROM source_poll_state WHERE workflow_id=? AND trigger_id=?').bind(w,t.id).first<{semantic_digest:string}>();
 if(old?.semantic_digest!==digest){
  const reset=await env.DB.prepare('UPDATE source_poll_state SET version_id=?,semantic_digest=?,baseline_complete=0,next_check_at=0,cursor=NULL,last_status=?,last_error=NULL WHERE workflow_id=? AND trigger_id=? AND lease_until<?').bind(v,digest,'rebaseline',w,t.id,now).run();
  if(!reset.meta.changes)return {checked:false,count:0,status:'not_due'};
  await env.DB.batch([env.DB.prepare('DELETE FROM source_poll_pending WHERE workflow_id=? AND trigger_id=?').bind(w,t.id),env.DB.prepare('DELETE FROM source_poll_items WHERE workflow_id=? AND trigger_id=?').bind(w,t.id)]);
 }
 const lock=await env.DB.prepare('UPDATE source_poll_state SET version_id=?,lease_until=? WHERE workflow_id=? AND trigger_id=? AND lease_until<? AND next_check_at<=?').bind(v,now+30000,w,t.id,now,now).run();
 if(!lock.meta.changes)return {checked:false,count:0,status:'not_due'};
 try{
  const pending=await admit(env,w,v,t);if(pending.blocked)return {checked:false,count:pending.count,status:pending.status};
  const state=await env.DB.prepare('SELECT cursor,baseline_complete FROM source_poll_state WHERE workflow_id=? AND trigger_id=?').bind(w,t.id).first<{cursor:string|null;baseline_complete:number}>();
  const rows=await env.DB.prepare('SELECT identity_hash,identity_value,watch_json,revision FROM source_poll_items WHERE workflow_id=? AND trigger_id=?').bind(w,t.id).all<Stored>();
  const old=new Map((rows.results??[]).map(x=>[x.identity_hash,{identity:x.identity_value,watch:JSON.parse(x.watch_json) as Record<string,unknown>,revision:x.revision}]));
  const result=await pages(env,p,t,state?.cursor??null,mcpSession,pageLimit),items=await snapshot(result.items,t,old),baseline=state?.baseline_complete!==1;
  const changes=items.filter(x=>baseline?t.initial==='process'&&!old.has(x.identity_hash):!old.has(x.identity_hash)||x.changed_fields.length>0);
  if(baseline&&t.initial==='baseline'){
   const stmts=items.map(x=>env.DB.prepare('INSERT OR IGNORE INTO source_poll_items(workflow_id,trigger_id,identity_hash,identity_value,watch_json,revision) VALUES(?,?,?,?,?,0)').bind(w,t.id,x.identity_hash,x.identity,JSON.stringify(x.watch)));
   if(stmts.length)await env.DB.batch(stmts);
  }else await queue(env,w,v,t,changes,now);
  const newly=await admit(env,w,v,t),blocked=newly.blocked;
  const status=blocked?(newly.status==='admission_unknown'||newly.status==='admission_backlog'?newly.status:'capacity_limited'):result.deferred?'budget_deferred':changes.length?'events_admitted':'no_change';
  await env.DB.prepare('UPDATE source_poll_state SET version_id=?,baseline_complete=CASE WHEN ?=1 THEN 1 ELSE baseline_complete END,next_check_at=?,cursor=?,last_checked_at=?,last_status=?,last_error=NULL,lease_until=0 WHERE workflow_id=? AND trigger_id=?').bind(v,baseline&&!blocked?1:state?.baseline_complete??0,now+t.interval_minutes*60000,blocked?(state?.cursor??null):result.cursor,now,status,w,t.id).run();
  return {checked:true,count:pending.count+newly.count,status};
 }catch(e){const message=e instanceof Error?e.message:'poll_source_failed';await env.DB.prepare('UPDATE source_poll_state SET version_id=?,next_check_at=?,last_checked_at=?,last_status=?,last_error=?,lease_until=0 WHERE workflow_id=? AND trigger_id=?').bind(v,now+t.interval_minutes*60000,now,'source_failed',message.slice(0,80),w,t.id).run();return {checked:true,count:0,status:'source_failed'};}
 finally{await env.DB.prepare('UPDATE source_poll_state SET lease_until=0 WHERE workflow_id=? AND trigger_id=?').bind(w,t.id).run();}
}
export async function runScheduledSourcePolls(env:Env,time:number){const out={checked:0,admitted:0,failed:0,capacity_limited:0,deferred:0,budget_deferred:0};
 const due="FROM workflows w JOIN workflow_versions v ON v.id=w.active_version_id JOIN json_each(v.plan,'$.triggers') t LEFT JOIN source_poll_state s ON s.workflow_id=w.id AND s.trigger_id=json_extract(t.value,'$.id') WHERE w.state='active' AND w.deleted_at IS NULL AND json_extract(t.value,'$.type')='poll' AND (s.trigger_id IS NULL OR (s.next_check_at<=? AND s.lease_until<=?))";
 const total=await env.DB.prepare(`SELECT COUNT(*) AS count ${due}`).bind(time,time).first<{count:number}>();
 const rows=await env.DB.prepare(`SELECT w.id,v.id AS version_id,v.plan,json_extract(t.value,'$.id') AS trigger_id ${due} ORDER BY COALESCE(s.next_check_at,0),w.id,trigger_id LIMIT 10`).bind(time,time).all<{id:string;version_id:string;plan:string;trigger_id:string}>();
 out.deferred=Math.max(0,Number(total?.count??0)-(rows.results?.length??0));
 const candidates:(typeof rows.results[number]&{planValue:Plan;trigger:PollTrigger})[]=[];
 for(const row of rows.results??[]){let p:Plan;try{p=JSON.parse(row.plan) as Plan;}catch{continue;}const t=p.triggers?.find((x):x is PollTrigger=>x.type==='poll'&&x.id===row.trigger_id);if(t)candidates.push({...row,planValue:p,trigger:t});}
 // Allocate one page per due source first, then distribute remaining pages round-robin.
 // 32 page requests leave room under Free's 50 external-subrequest cap for the
 // shared Portal MCP handshake and other work in this existing Cron invocation.
 const maxPages=candidates.map(x=>x.trigger.pagination?.max_pages??1),pageLimits=maxPages.map(()=>1);let remaining=Math.max(0,MAX_SOURCE_PAGES_PER_TICK-pageLimits.length);
 for(;remaining>0;){let progressed=false;for(let i=0;i<pageLimits.length&&remaining>0;i++){if(pageLimits[i]!<maxPages[i]!){pageLimits[i]=pageLimits[i]!+1;remaining--;progressed=true;}}if(!progressed)break;}
 let mcpSession:McpPollSession|undefined;
 try{for(let i=0;i<candidates.length;i++){const {id,version_id,planValue,trigger}=candidates[i]!;if(trigger.source.type==='mcp'&&!mcpSession)mcpSession=createMcpPollSession(env);const r=await poll(env,id,version_id,planValue,trigger,time,mcpSession,pageLimits[i]!);if(r.checked)out.checked++;out.admitted+=r.count;if(r.status==='source_failed')out.failed++;if(r.status==='capacity_limited')out.capacity_limited++;if(r.status==='budget_deferred')out.budget_deferred++;}}
 finally{if(mcpSession)await mcpSession.close();}
 return out;
}
