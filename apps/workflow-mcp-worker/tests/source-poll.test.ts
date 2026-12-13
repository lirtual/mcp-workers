import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {WorkflowService,type Env} from '../src/store.ts';
import {compilePlan,PlanError} from '../src/plan.ts';
import {runScheduledSourcePolls} from '../src/source-poll.ts';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import readonlyWorker from './fixtures/readonly-worker.ts';
import {toolSchemaDigest} from '../src/plan.ts';
import {PRODUCTION_PORTAL_ENDPOINT} from '../src/mcp-public-fetch.ts';

const base={version:1,name:'poll fixture',triggers:[{type:'poll',id:'catalog',interval_minutes:5,
 source:{type:'http',request:{url:'https://poll.example/items',method:'GET'}},
 items_path:'items',id_field:'id',initial:'baseline',watch_fields:['status'],batch_size:1}],
 steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'trigger.event'}}}]};
function setup(t:test.TestContext){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const f of readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>/^\d{4}_.+\.sql$/.test(x)).sort())db.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
 let dispatches=0;
 const env={DB:{prepare(sql:string){let args:any[]=[];return {bind(...v:any[]){args=v;return this;},async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};},async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(x=>x.run()));}},
 WORKFLOW:{async create(){dispatches++;},async get(){return {async status(){return {status:'running'};}};}}} as unknown as Env;
 return {db,env,service:new WorkflowService(env),get dispatches(){return dispatches;}};
}
function respond(items:unknown[],cursor?:string){return new Response(JSON.stringify({items,...(cursor?{next_cursor:cursor}:{})}),{headers:{'content-type':'application/json'}});}
test('poll trigger compiler accepts owner-defined HTTP GET and query POST contracts',async()=>{
 const a=await compilePlan(base);
 assert.equal(a.plan.triggers?.[0]?.type,'poll');
 const p=a.plan.triggers?.[0];assert.equal(p?.type==='poll'?p.interval_minutes:0,5);
 await assert.rejects(()=>compilePlan({...base,triggers:[base.triggers[0],{...base.triggers[0],id:'catalog'}]}),/duplicate_trigger_id/);
 await assert.rejects(()=>compilePlan({...base,triggers:[{...base.triggers[0],interval_minutes:1}]}),PlanError);
 const graphql={...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/graphql',method:'POST',body:{query:'query Items { items { id } }'}}}}]};
 await compilePlan(graphql);
 await compilePlan({...base,triggers:[{...graphql.triggers[0],source:{type:'http',request:{url:'https://poll.example/graphql',method:'POST',body:{query:'mutation { deleteItem(id:"1") }'}}}}]});
 await compilePlan({...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/api',method:'POST',body:{filters:{status:'open'},page:1}}}}]});
 await assert.rejects(()=>compilePlan({...base,triggers:[{...base.triggers[0],source:{type:'mcp',endpoint:'https://other.example/mcp',tool:'read',arguments:{},input_schema:{type:'object'}}}]}),/poll_mcp_portal_only/);
 const two=await compilePlan({...base,triggers:[base.triggers[0],{...base.triggers[0],id:'catalog_b',source:{type:'feed',url:'https://feed.example/rss'}}]});
 assert.deepEqual(two.plan.triggers?.map(x=>'id' in x?x.id:undefined),['catalog','catalog_b']);
});
test('tick checks at most ten due sources and reports the remaining source budget',async t=>{
 const s=setup(t),original=globalThis.fetch;let calls=0;globalThis.fetch=async()=>{calls++;return respond([]);};t.after(()=>{globalThis.fetch=original;});
 for(let i=0;i<11;i++){const wf=await s.service.create(JSON.stringify({...base,name:'source '+i}));await s.service.publish(wf.workflow_id,1);}
 const result=await runScheduledSourcePolls(s.env,300000);
 assert.equal(result.checked,10);assert.equal(result.deferred,1);assert.equal(calls,10);
});
test('ten due sources with no changes stay below the Free D1 per-invocation query cap',async t=>{
 const s=setup(t),original=globalThis.fetch;globalThis.fetch=async()=>respond([]);t.after(()=>{globalThis.fetch=original;});
 for(let i=0;i<10;i++){const wf=await s.service.create(JSON.stringify({...base,name:'quiet source '+i}));await s.service.publish(wf.workflow_id,1);}
 await runScheduledSourcePolls(s.env,300000);
 let queries=0;const db=s.env.DB;
 s.env.DB={
  prepare(sql:string){let stmt=db.prepare(sql);return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},
   async first<T>(){queries++;return stmt.first<T>();},async all<T>(){queries++;return stmt.all<T>();},async run(){queries++;return stmt.run();}};},
  async batch(items:any[]){queries++;return db.batch(items);},
 } as unknown as typeof s.env.DB;
 await runScheduledSourcePolls(s.env,600000);
 assert.ok(queries<=50,`normal no-change Cron path issued ${queries} D1 queries`);
});
test('one new Poll event remains within the Free D1 per-invocation query cap',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'old',status:'same'}];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);items=[...items,{id:'new',status:'new'}];
 let queries=0;const db=s.env.DB;s.env.DB={prepare(sql:string){let stmt=db.prepare(sql);return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},async first<T>(){queries++;return stmt.first<T>();},async all<T>(){queries++;return stmt.all<T>();},async run(){queries++;return stmt.run();}};},async batch(items:any[]){queries++;return db.batch(items);}} as unknown as typeof s.env.DB;
 await runScheduledSourcePolls(s.env,600000);assert.ok(queries<=50,`one event Poll path issued ${queries} D1 queries`);
});
test('ten-source Poll tick reserves D1 capacity for one admitted event',async t=>{
 const s=setup(t),original=globalThis.fetch,ids:Array<{id:string;index:number}>=[];let target='';globalThis.fetch=async input=>respond(target&&String(input).endsWith(target)?[{id:'new',status:'new'}]:[]);t.after(()=>{globalThis.fetch=original;});
 for(let i=0;i<10;i++){const definition={...base,name:`budget source ${i}`,triggers:[{...base.triggers[0],source:{type:'http',request:{url:`https://poll.example/${i}`,method:'GET'}}}]};const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);ids.push({id:wf.workflow_id,index:i});}
 await runScheduledSourcePolls(s.env,300000);target='/'+ids.sort((a,b)=>a.id.localeCompare(b.id)).at(-1)!.index;
 let queries=0;const db=s.env.DB;s.env.DB={prepare(sql:string){let stmt=db.prepare(sql);return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},async first<T>(){queries++;return stmt.first<T>();},async all<T>(){queries++;return stmt.all<T>();},async run(){queries++;return stmt.run();}};},async batch(items:any[]){queries++;return db.batch(items);}} as unknown as typeof s.env.DB;
 await runScheduledSourcePolls(s.env,600000);assert.ok(queries<=50,`one event among ten due sources issued ${queries} D1 queries`);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs').get()!.n,0);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,1);
 await runScheduledSourcePolls(s.env,900000);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs').get()!.n,1);
});
test('ten paginated sources share a round-robin 32-page Cron budget and preserve every cursor',async t=>{
 const s=setup(t),original=globalThis.fetch,calls=new Map<string,number>();
 globalThis.fetch=async input=>{const key=new URL(String(input)).pathname,n=(calls.get(key)??0)+1;calls.set(key,n);return respond([],`cursor-${n}`);};t.after(()=>{globalThis.fetch=original;});
 for(let i=0;i<10;i++){const definition={...base,name:'paged '+i,triggers:[{...base.triggers[0],source:{type:'http',request:{url:`https://poll.example/${i}`,method:'GET'}},pagination:{cursor_field:'next_cursor',request_field:'cursor',max_pages:4}}]};const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);}
 const result=await runScheduledSourcePolls(s.env,300000);const counts=[...calls.values()].sort((a,b)=>a-b);
 assert.equal(result.checked,10);assert.equal([...calls.values()].reduce((a,b)=>a+b,0),32);assert.deepEqual(counts,[3,3,3,3,3,3,3,3,4,4]);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_state WHERE cursor IS NOT NULL').get()!.n,10);
});
test('page token and committed progress watermark advance independently',async t=>{
 const s=setup(t),original=globalThis.fetch,requests:string[]=[];let page=0;
 const definition={...base,triggers:[{...base.triggers[0],pagination:{cursor_field:'next_cursor',request_field:'cursor',max_pages:4,progress_field:'watermark',progress_request_field:'since'}}]};
 globalThis.fetch=async input=>{const url=new URL(String(input));requests.push(url.search);page++;return new Response(JSON.stringify({items:[],watermark:`wm${page}`,...(page<=4?{next_cursor:`p${page}`}:{})}));};t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 let state=s.db.prepare('SELECT cursor,progress_cursor,pending_progress_cursor FROM source_poll_state').get() as {cursor:string;progress_cursor:string|null;pending_progress_cursor:string};
 assert.equal(state.cursor,'p4');assert.equal(state.progress_cursor,null);assert.equal(state.pending_progress_cursor,'wm4');
 assert.match(requests[0]!,/^$/);assert.ok(requests.slice(0,5).every(x=>!x.includes('since=')));
 await runScheduledSourcePolls(s.env,600000);
 state=s.db.prepare('SELECT cursor,progress_cursor,pending_progress_cursor FROM source_poll_state').get() as typeof state;
 assert.equal(state.cursor,null);assert.equal(state.progress_cursor,'wm5');assert.equal(state.pending_progress_cursor,null);
 assert.ok(requests[4]!.includes('cursor=p4'));assert.ok(!requests[4]!.includes('since='));
 await runScheduledSourcePolls(s.env,900000);assert.ok(requests[5]!.includes('since=wm5'));assert.ok(!requests[5]!.includes('cursor='));
});
test('baseline, no-op, new identity and A-to-B-to-A changes create only event Runs',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A',title:'first'}];
 globalThis.fetch=async()=>respond(items);
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 assert.deepEqual(await runScheduledSourcePolls(s.env,300000),{checked:1,admitted:0,failed:0,capacity_limited:0,deferred:0,budget_deferred:0});
 assert.equal(s.dispatches,0);
 s.db.exec('CREATE TABLE item_updates(n INTEGER); CREATE TRIGGER count_item_updates AFTER UPDATE ON source_poll_items BEGIN INSERT INTO item_updates VALUES(1); END');
 items=[{id:'a',status:'A',title:'changed silently'}];
 await runScheduledSourcePolls(s.env,600000);assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM item_updates').get()!.n,0,'no-change checks do not rewrite every item snapshot');
 items=[{id:'a',status:'A',title:'changed silently'},{id:'b',status:'new'}];
 await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,1);
 items=[{id:'a',status:'B',title:'changed'},{id:'b',status:'new'}];
 await runScheduledSourcePolls(s.env,1200000);assert.equal(s.dispatches,2);
 items=[{id:'a',status:'A',title:'back'},{id:'b',status:'new'}];
 await runScheduledSourcePolls(s.env,1500000);assert.equal(s.dispatches,3);
 const contexts=s.db.prepare('SELECT trigger_context FROM runs ORDER BY created_at').all() as Array<{trigger_context:string}>;
 assert.equal(contexts.length,3);
 assert.deepEqual(JSON.parse(contexts[1]!.trigger_context).changed_fields,['status']);
 assert.deepEqual(JSON.parse(contexts[2]!.trigger_context).previous,{status:'B'});
 assert.equal(s.db.prepare('SELECT last_status FROM source_poll_state').get()!.last_status,'events_admitted');
});
test('source baseline and seen identities survive Step and schedule publication changes',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A'}];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const changed={...base,name:'poll fixture revised',triggers:[{...base.triggers[0],interval_minutes:10}],steps:[{id:'emit',uses:'result.emit',with:{data:'new version'}}]};
 await s.service.update(wf.workflow_id,1,JSON.stringify(changed));await s.service.publish(wf.workflow_id,2);
 items=[{id:'a',status:'A',title:'same source identity'}];await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.dispatches,0,'republication does not replay the existing baseline');
 items=[{id:'a',status:'A'},{id:'b',status:'new'}];await runScheduledSourcePolls(s.env,1200000);
 assert.equal(s.dispatches,1);
 const run=s.db.prepare('SELECT version_id FROM runs LIMIT 1').get() as {version_id:string};
 assert.equal(run.version_id,s.db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(wf.workflow_id)!.active_version_id);
});
test('source semantic changes create a new event admission namespace',async t=>{
 const s=setup(t),original=globalThis.fetch;let mode='a-empty';
 globalThis.fetch=async input=>{
  const path=new URL(String(input)).pathname;
  const items=path==='/a'?(mode==='a-event'?[{id:'123',status:'new'}]:[]):
   (mode==='b-event'?[{id:'123',status:'new'}]:[]);
  return respond(items);
 };
 t.after(()=>{globalThis.fetch=original;});
 const originalPlan={...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/a',method:'GET'}}}]};
 const wf=await s.service.create(JSON.stringify(originalPlan));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);mode='a-event';await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.dispatches,1);
 const revised={...originalPlan,name:'poll source B',triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/b',method:'GET'}}}]};
 await s.service.update(wf.workflow_id,1,JSON.stringify(revised));await s.service.publish(wf.workflow_id,2);
 mode='b-empty';await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,1);
 mode='b-event';await runScheduledSourcePolls(s.env,1200000);
 assert.equal(s.dispatches,2,'the same upstream item ID under a changed source starts a distinct Run');
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,2);
});
test('expired poll ownership and publication changes prevent stale state writes',async t=>{
 const s=setup(t),original=globalThis.fetch;let hold=false,started!:()=>void,release!:()=>void;
 const began=new Promise<void>(resolve=>{started=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 globalThis.fetch=async input=>{if(hold&&String(input).includes('/items')){hold=false;started();await held;return respond([{id:'stale',status:'old'}]);}return respond([{id:'current',status:'new'}]);};t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const older=(async()=>{hold=true;return runScheduledSourcePolls(s.env,600000);})();await began;
 const changed={...base,name:'published while polling',triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/items-v2',method:'GET'}}}]};
 await s.service.update(wf.workflow_id,1,JSON.stringify(changed));await s.service.publish(wf.workflow_id,2);
 await runScheduledSourcePolls(s.env,751000);release();await older;
 const state=s.db.prepare('SELECT version_id,baseline_complete,last_checked_at,last_status,lease_until FROM source_poll_state').get() as {version_id:string;baseline_complete:number;last_checked_at:number;last_status:string;lease_until:number};
 assert.equal(state.version_id,s.db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(wf.workflow_id)!.active_version_id);
 assert.equal(state.baseline_complete,1);assert.equal(state.last_checked_at,751000);assert.equal(state.last_status,'no_change');assert.equal(state.lease_until,0);
 assert.deepEqual((s.db.prepare('SELECT identity_value FROM source_poll_items ORDER BY identity_value').all() as Array<{identity_value:string}>).map(x=>x.identity_value),['current']);
 assert.equal(s.dispatches,0);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
});
test('duplicate identities and incomplete page sequences do not mutate source snapshots or cursor',async t=>{
 const s=setup(t),original=globalThis.fetch;let duplicate=true;let calls:string[]=[];
 globalThis.fetch=async(input)=>{const url=new URL(String(input));calls.push(url.searchParams.get('cursor')??'');if(duplicate)return respond([{id:'x'},{id:'x'}]);return url.searchParams.get('cursor')==='next'?respond([{id:'y'}]):respond([{id:'x'}],'next');};
 t.after(()=>{globalThis.fetch=original;});
 const paged={...base,triggers:[{...base.triggers[0],pagination:{cursor_field:'next_cursor',request_field:'cursor',max_pages:2}}]};
 const wf=await s.service.create(JSON.stringify(paged));await s.service.publish(wf.workflow_id,1);
 const first=await runScheduledSourcePolls(s.env,300000);assert.equal(first.failed,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,0);
 duplicate=false;await runScheduledSourcePolls(s.env,600000);
 assert.deepEqual(calls.slice(-2),['','next']);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,2);
 assert.equal(s.db.prepare('SELECT cursor FROM source_poll_state').get()!.cursor,null);
});
test('partial first baseline continues across pages without admitting historical items',async t=>{
 const s=setup(t),original=globalThis.fetch;const seen:string[]=[];let latestPageOne:unknown[]=[{id:'a',status:'old'}];
 globalThis.fetch=async input=>{const url=new URL(String(input)),cursor=url.searchParams.get('cursor')??'';seen.push(cursor);return cursor?respond([{id:'b',status:'old'}]):respond(latestPageOne,'next');};
 t.after(()=>{globalThis.fetch=original;});
 const paged={...base,triggers:[{...base.triggers[0],pagination:{cursor_field:'next_cursor',request_field:'cursor',max_pages:1}}]};
 const wf=await s.service.create(JSON.stringify(paged));await s.service.publish(wf.workflow_id,1);
 const first=await runScheduledSourcePolls(s.env,300000);assert.equal(first.budget_deferred,1);
 assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT cursor FROM source_poll_state').get()!.cursor,'next');
 assert.equal(s.db.prepare('SELECT baseline_complete FROM source_poll_state').get()!.baseline_complete,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,1);
 await runScheduledSourcePolls(s.env,600000);
 assert.deepEqual(seen,['','next']);assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT cursor FROM source_poll_state').get()!.cursor,null);
 assert.equal(s.db.prepare('SELECT baseline_complete FROM source_poll_state').get()!.baseline_complete,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,2);
 latestPageOne=[{id:'a',status:'old'},{id:'c',status:'new'}];
 await runScheduledSourcePolls(s.env,900000);
 assert.equal(s.dispatches,1,'only a post-baseline item is admitted');
});
test('oversized chunked source response is stopped before parsing or writing item state',async t=>{
 const s=setup(t),original=globalThis.fetch;let cancelled=false;
 globalThis.fetch=async()=>new Response(new ReadableStream({start(controller){controller.enqueue(new Uint8Array(1024*1024));controller.enqueue(new Uint8Array(1));},cancel(){cancelled=true;}}));
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 const result=await runScheduledSourcePolls(s.env,300000);assert.equal(result.failed,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,0);assert.equal(cancelled,true);
});
test('HTTP poll responses redact resolved Secret values before durable admission',async t=>{
 const s=setup(t),original=globalThis.fetch,secret='poll-secret-value';
 (s.env as Env&{WORKFLOW_SECRET_POLL_TOKEN:string}).WORKFLOW_SECRET_POLL_TOKEN=secret;
 globalThis.fetch=async()=>respond([{id:'secret-echo',token:secret}]);t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],initial:'process',watch_fields:['token'],source:{type:'http',request:{url:'https://poll.example/items',method:'GET',headers:{authorization:{secret:'POLL_TOKEN'}}}}}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 const rows=s.db.prepare('SELECT event_json,input_json,watch_json FROM source_poll_pending').all() as Array<{event_json:string;input_json:string;watch_json:string}>;
 const run=s.db.prepare('SELECT trigger_context,inputs FROM runs WHERE workflow_id=?').get(wf.workflow_id) as {trigger_context:string;inputs:string};
 for(const value of [JSON.stringify(rows),run.trigger_context,run.inputs])assert.equal(value.includes(secret),false);
 assert.equal(s.dispatches,1);
});
test('HTTP Poll honors the compiled redirect policy',async t=>{
 const s=setup(t),original=globalThis.fetch;let redirect:RequestRedirect|undefined;
 globalThis.fetch=async(_input,init)=>{redirect=init?.redirect;return respond([]);};t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/items',method:'GET',redirect:'follow'}}}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 assert.equal(redirect,'follow');
});
test('feed parser accepts RSS and Atom stable IDs and rejects invalid feed content',async()=>{
 const rss='<rss version="2.0"><channel><item><guid>entry-1</guid><title>one</title></item></channel></rss>';
 const atom='<feed xmlns="http://www.w3.org/2005/Atom"><entry><id>tag:example,1</id><title>one</title></entry></feed>';
 const {parsePollFeed}=await import('../src/source-poll.ts');
 assert.equal((parsePollFeed(rss) as Array<Record<string,unknown>>)[0]?.id,'entry-1');
 assert.equal((parsePollFeed(atom) as Array<Record<string,unknown>>)[0]?.id,'tag:example,1');
 assert.throws(()=>parsePollFeed('<html/>'),/poll_feed_invalid/);
});
test('bounded batch snapshots expose an event array through trigger.events for flow.foreach',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],batch_size:2}],steps:[{id:'each',flow:'foreach',items:{ref:'trigger.events'},max_items:2,template:{steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'item.value'}}}]}}]};
 const compiled=await compilePlan(definition);assert.ok(compiled.plan.triggers?.some(x=>x.type==='poll'&&x.batch_size===2));
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 items=[{id:'b',status:'new'},{id:'a',status:'new'}];await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT trigger_context FROM runs WHERE workflow_id=?').get(wf.workflow_id) as {trigger_context:string};
 const ctx=JSON.parse(row.trigger_context);assert.equal(ctx.events.length,2);assert.deepEqual(ctx.events.map((x:Record<string,unknown>)=>x.id),['a','b']);
});
test('capacity rejection keeps pending events and source identity recoverable',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A'}];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const blocker=await s.service.create(JSON.stringify({version:1,name:'blocker',steps:[{id:'emit',uses:'result.emit',with:{data:'x'}}]}));await s.service.publish(blocker.workflow_id,1);
 for(let i=0;i<8;i++)await s.service.start(blocker.workflow_id,{},'capacity-block-'+i);
 items=[{id:'a',status:'A'},{id:'b',status:'new'}];const limited=await runScheduledSourcePolls(s.env,600000);
 assert.equal(limited.capacity_limited,1,JSON.stringify({limited,state:s.db.prepare('SELECT * FROM source_poll_state').all()}));assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,1);
 s.db.prepare("UPDATE runs SET outcome='succeeded' WHERE workflow_id=?").run(blocker.workflow_id);
 await runScheduledSourcePolls(s.env,900000);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,2);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
});


test('MCP Poll calls only the exact approved read-only Portal tool and honors revocation generation',async t=>{
 const s=setup(t),original=globalThis.fetch;let page2=JSON.stringify({items:[{id:'two'}]}),toolLists=0,toolCalls=0;
 s.env.WORKFLOW_MCP_PORTAL_ENDPOINT=PRODUCTION_PORTAL_ENDPOINT;s.env.WORKFLOW_MCP_PORTAL_CLIENT_ID='test-client';s.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET='test-secret';
 const peer=new Client({name:'schema-discovery',version:'0.1.0'});const transport=new StreamableHTTPClientTransport(new URL('https://workflow-fixture.invalid/mcp'),{fetch:(input,init)=>readonlyWorker.fetch(new Request(input,init))});
 await peer.connect(transport);const tool=(await peer.listTools()).tools.find(x=>x.name==='echo')!;await peer.close();
 const schema_digest=await toolSchemaDigest(tool.inputSchema,tool.outputSchema);
 globalThis.fetch=async(input,init)=>{
  const request=new Request(input,init),url=new URL(request.url);
  if(url.href!==PRODUCTION_PORTAL_ENDPOINT)return original(input,init);
  const headers=new Headers(request.headers);let body:BodyInit|null=null;
  if(request.method!=='GET'&&request.method!=='HEAD'){
   let message=await request.clone().json() as Record<string,any>;
   if(message.method==='tools/list')toolLists++;if(message.method==='tools/call'&&message.params?.name==='echo'){toolCalls++;message.params.arguments.value=message.params.arguments.value==='page-2'?page2:toolCalls===3?JSON.stringify({items:[{id:'four'}],next_cursor:'page-2'}):JSON.stringify({items:[{id:'one'}],next_cursor:'page-2'});}
   body=JSON.stringify(message);
  }
  const peerRequest=new Request('https://workflow-fixture.invalid/mcp',{method:request.method,headers,body});
  return readonlyWorker.fetch(peerRequest);
 };
 t.after(()=>{globalThis.fetch=original;});
 const definition={version:1,name:'portal poll',triggers:[{type:'poll',id:'portal_read',interval_minutes:5,source:{type:'mcp',endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'echo',arguments:{value:'ignored'},input_schema:tool.inputSchema,output_schema:tool.outputSchema},items_path:'items',id_field:'id',pagination:{cursor_field:'next_cursor',request_field:'value',max_pages:2}}],steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'trigger.event'}}}]};
 await assert.rejects(()=>compilePlan({...definition,triggers:[{...definition.triggers[0],pagination:{cursor_field:'next_cursor',request_field:'cursor',max_pages:2}}]}),/poll_mcp_cursor_field_unavailable/);
 const wf=await s.service.create(JSON.stringify(definition));
 await s.service.publish(wf.workflow_id,1,[{endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'echo',scope:'read',schema_digest}],true);
 await runScheduledSourcePolls(s.env,300000);assert.equal(s.dispatches,0);assert.equal(toolLists,1);assert.equal(toolCalls,1);
 page2=JSON.stringify({items:[{id:'three'}]});
 await runScheduledSourcePolls(s.env,600000);assert.equal(s.dispatches,0);assert.equal(toolLists,2);assert.equal(toolCalls,2);
 await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,1,JSON.stringify({state:s.db.prepare('SELECT * FROM source_poll_state').all(),toolCalls,toolLists}));assert.equal(toolLists,3);assert.equal(toolCalls,3);
 s.db.prepare("UPDATE portal_connection_auth SET state='revoked',generation=generation+1 WHERE id='portal'").run();
 await runScheduledSourcePolls(s.env,1200000);assert.equal(s.dispatches,1);
 const check=await s.service.get(wf.workflow_id) as {source_checks?:Array<{status:string;error_code:string|null}>};
 assert.equal(check.source_checks?.[0]?.status,'source_failed');
 assert.equal(check.source_checks?.[0]?.error_code,'poll_mcp_authorization_changed');
});
