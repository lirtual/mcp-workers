import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {expandPollTriggerContext,WorkflowService,type Env} from '../src/store.ts';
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
 const env={DB:{prepare(sql:string){let args:any[]=[];return {sql,bind(...v:any[]){args=v;return this;},async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};},async batch(items:{run:()=>Promise<unknown>}[]){db.exec('BEGIN');try{const result=[];for(const item of items)result.push(await item.run());db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}},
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
test('complete scheduled handler keeps a mixed ten-source baseline under 50 D1 queries',async t=>{
 const s=setup(t),original=globalThis.fetch;
 s.env.WORKFLOW_MCP_PORTAL_ENDPOINT=PRODUCTION_PORTAL_ENDPOINT;s.env.WORKFLOW_MCP_PORTAL_CLIENT_ID='test-client';s.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET='test-secret';
 const peer=new Client({name:'mixed-budget-discovery',version:'0.1.0'}),transport=new StreamableHTTPClientTransport(new URL('https://workflow-fixture.invalid/mcp'),{fetch:(input,init)=>readonlyWorker.fetch(new Request(input,init))});
 await peer.connect(transport);const tool=(await peer.listTools()).tools.find(x=>x.name==='echo')!;await peer.close();const schema_digest=await toolSchemaDigest(tool.inputSchema,tool.outputSchema);
 globalThis.fetch=async(input,init)=>{const request=new Request(input,init);if(request.url!==PRODUCTION_PORTAL_ENDPOINT+'?optimize_context=minimize_tools')return respond([{id:'http-item',status:'current'}]);let body:BodyInit|null=null;if(request.method!=='GET'&&request.method!=='HEAD'){const message=await request.clone().json() as Record<string,unknown>;if(message.method==='tools/list')throw Error('unexpected full directory');
 if(message.method==='tools/call'&&(message.params as {name:string})?.name==='portal_query_tools')return new Response(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:JSON.stringify({tools:[tool]})}]}}),{headers:{'content-type':'application/json'}});
 if(message.method==='tools/call')message.params={...(message.params as Record<string,unknown>),arguments:{value:JSON.stringify({items:[{id:'mcp-item',status:'current'}]})}};body=JSON.stringify(message);}return readonlyWorker.fetch(new Request('https://workflow-fixture.invalid/mcp',{method:request.method,headers:request.headers,body}));};
 t.after(()=>{globalThis.fetch=original;});
 for(let i=0;i<10;i++){const trigger=i<6?{...base.triggers[0],id:`http_${i}`,source:{type:'http',request:{url:`https://poll.example/${i}`,method:'GET'}}}:{...base.triggers[0],id:`mcp_${i}`,source:{type:'mcp',endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'echo',arguments:{value:'ignored'},input_schema:tool.inputSchema,output_schema:tool.outputSchema}};const wf=await s.service.create(JSON.stringify({...base,name:`mixed budget ${i}`,triggers:[trigger]}));await s.service.publish(wf.workflow_id,1,i<6?[]:[{endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'echo',scope:'read',schema_digest}],i>=6);}
 const hook=registerHooks({resolve(specifier,context,next){if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint {} export class WorkerEntrypoint {}',shortCircuit:true};return next(specifier,context);}});
 let worker:typeof import('../src/index.ts').default;try{worker=(await import('../src/index.ts')).default;}finally{hook.deregister();}
 let queries=0,inBatch=false;const native=s.env.DB;s.env.DB={prepare(sql:string){let statement=native.prepare(sql);return {bind(...args:any[]){statement=statement.bind(...args);return this;},async first<T>(){queries++;return statement.first<T>();},async all<T>(){queries++;return statement.all<T>();},async run(){if(!inBatch)queries++;return statement.run();}};},async batch(statements:any[]){queries++;inBatch=true;try{return await native.batch(statements);}finally{inBatch=false;}}} as unknown as typeof s.env.DB;
 await worker.scheduled({scheduledTime:Date.UTC(2026,11,13,10,0)} as ScheduledController,s.env);
 assert.ok(queries<=50,`Cron + Poll + terminal-proof handler used ${queries} D1 queries`);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_state WHERE baseline_complete=1').get()!.n,10);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs').get()!.n,0,'a baseline creates no business Run');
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
 assert.deepEqual(expandPollTriggerContext(JSON.parse(contexts[1]!.trigger_context)).changed_fields,['status']);
 assert.deepEqual(expandPollTriggerContext(JSON.parse(contexts[2]!.trigger_context)).previous,{status:'B'});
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
 await s.service.update(wf.workflow_id,2,JSON.stringify(originalPlan));await s.service.publish(wf.workflow_id,3);
 mode='a-empty';await runScheduledSourcePolls(s.env,1500000);assert.equal(s.dispatches,2);
 mode='a-event';await runScheduledSourcePolls(s.env,1800000);
 assert.equal(s.dispatches,3,'returning to a former source establishes a fresh admission namespace');
 assert.equal(s.db.prepare('SELECT COUNT(DISTINCT admission_key) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,3);
});
test('semantic reset rolls back digest, identities and pending cleanup as one D1 batch',async t=>{
 const s=setup(t),original=globalThis.fetch;globalThis.fetch=async()=>respond([{id:'same',status:'known'}]);t.after(()=>{globalThis.fetch=original;});
 const plan={...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/old',method:'GET'}}}]};
 const wf=await s.service.create(JSON.stringify(plan));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const before=s.db.prepare('SELECT semantic_digest FROM source_poll_state WHERE workflow_id=?').get(wf.workflow_id) as {semantic_digest:string};
 s.db.prepare("INSERT INTO source_poll_pending(workflow_id,trigger_id,version_id,event_id,identity_hash,revision,event_json,input_json,watch_json,admission_key,created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)").run(wf.workflow_id,'catalog',s.db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(wf.workflow_id)!.active_version_id,'legacy-pending','legacy',0,'{}','{}','[]','legacy-key',300000);
 const revised={...plan,name:'new source',triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/new',method:'GET'}}}]};
 await s.service.update(wf.workflow_id,1,JSON.stringify(revised));await s.service.publish(wf.workflow_id,2);
 const batch=s.env.DB.batch.bind(s.env.DB);let fail=true;s.env.DB.batch=(async statements=>{if(fail&&statements.length===4){fail=false;s.db.exec('BEGIN');try{await statements[0]!.run();await statements[1]!.run();throw Error('injected_after_reset_update');}catch(error){s.db.exec('ROLLBACK');throw error;}}return batch(statements);}) as typeof s.env.DB.batch;
 await assert.rejects(()=>runScheduledSourcePolls(s.env,600000),/injected_after_reset_update/);
 assert.equal(s.db.prepare('SELECT semantic_digest FROM source_poll_state WHERE workflow_id=?').get(wf.workflow_id)!.semantic_digest,before.semantic_digest);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
 await runScheduledSourcePolls(s.env,600000);
 assert.notEqual(s.db.prepare('SELECT semantic_digest FROM source_poll_state WHERE workflow_id=?').get(wf.workflow_id)!.semantic_digest,before.semantic_digest);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending WHERE workflow_id=?').get(wf.workflow_id)!.n,0);
});
test('post-admission pause keeps pending work when the fenced identity commit is skipped',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A'}];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const nativeCreate=s.env.WORKFLOW.create.bind(s.env.WORKFLOW);let pauseAfterStart=true;s.env.WORKFLOW.create=async input=>{await nativeCreate(input);if(pauseAfterStart){pauseAfterStart=false;s.db.prepare("UPDATE workflows SET state='paused' WHERE id=?").run(wf.workflow_id);}};
 items=[{id:'a',status:'B'}];await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=? AND revision=1').get(wf.workflow_id)!.n,0);
 s.db.prepare("UPDATE workflows SET state='active' WHERE id=?").run(wf.workflow_id);
 await runScheduledSourcePolls(s.env,751000);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,1,'recovery reuses the original admitted Run');
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending WHERE workflow_id=?').get(wf.workflow_id)!.n,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=? AND revision=1').get(wf.workflow_id)!.n,1);
});
test('lease predicates use actual commit time when a check crosses its expiry',async t=>{
 const s=setup(t),original=globalThis.fetch;let now=1000,hold=false,started!:()=>void,release!:()=>void;
 const began=new Promise<void>(resolve=>{started=resolve;}),held=new Promise<void>(resolve=>{release=resolve;});
 globalThis.fetch=async()=>{if(hold){hold=false;started();await held;}return respond([{id:'late',status:'current'}]);};t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 hold=true;const old=runScheduledSourcePolls(s.env,300000,()=>now);await began;now=151001;release();await old;
 assert.equal(s.db.prepare('SELECT baseline_complete FROM source_poll_state WHERE workflow_id=?').get(wf.workflow_id)!.baseline_complete,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=?').get(wf.workflow_id)!.n,0,'an expired, unclaimed lease cannot commit a late page');
 now=151002;await runScheduledSourcePolls(s.env,600000,()=>now);
 assert.equal(s.db.prepare('SELECT baseline_complete FROM source_poll_state WHERE workflow_id=?').get(wf.workflow_id)!.baseline_complete,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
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
 const ctx=expandPollTriggerContext(JSON.parse(row.trigger_context)) as {events:Record<string,unknown>[]};assert.equal(ctx.events.length,2);assert.deepEqual(ctx.events.map((x:Record<string,unknown>)=>x.id),['a','b']);
});
test('capacity rejection keeps pending events and source identity recoverable',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A'}];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);await runScheduledSourcePolls(s.env,300000);
 const blocker=await s.service.create(JSON.stringify({version:1,name:'blocker',steps:[{id:'emit',uses:'result.emit',with:{data:'x'}}]}));await s.service.publish(blocker.workflow_id,1);
 for(let i=0;i<8;i++)await s.service.start(blocker.workflow_id,{},'capacity-block-'+i);
 items=[{id:'a',status:'A'},{id:'b',status:'new'}];const limited=await runScheduledSourcePolls(s.env,600000);
 assert.equal(limited.capacity_limited,1,JSON.stringify({limited,state:s.db.prepare('SELECT * FROM source_poll_state').all()}));assert.equal(s.db.prepare('SELECT last_error FROM source_poll_state').get()!.last_error,'run_capacity_exceeded');assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,1);
 s.db.prepare("UPDATE runs SET outcome='succeeded' WHERE workflow_id=?").run(blocker.workflow_id);
 await runScheduledSourcePolls(s.env,900000);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,2);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)!.n,1);
});


test('MCP Poll calls only the exact approved read-only Portal tool and honors revocation generation',async t=>{
 const s=setup(t),original=globalThis.fetch;let page2=JSON.stringify({items:[{id:'two'}]}),toolLists=0,toolQueries=0,toolCalls=0,discovery:'ok'|'duplicate'|'changed'|'write'='ok';
 s.env.WORKFLOW_MCP_PORTAL_ENDPOINT=PRODUCTION_PORTAL_ENDPOINT;s.env.WORKFLOW_MCP_PORTAL_CLIENT_ID='test-client';s.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET='test-secret';
 const peer=new Client({name:'schema-discovery',version:'0.1.0'});const transport=new StreamableHTTPClientTransport(new URL('https://workflow-fixture.invalid/mcp'),{fetch:(input,init)=>readonlyWorker.fetch(new Request(input,init))});
 await peer.connect(transport);const tool=(await peer.listTools()).tools.find(x=>x.name==='echo')!;await peer.close();
 const schema_digest=await toolSchemaDigest(tool.inputSchema,tool.outputSchema);
 // The SDK can use the exact live Tool directly. It must not repeatedly
 // deserialize/scan the complete Portal directory for this one approved call.
 const originalCall=Client.prototype.callTool;
 let pinnedCalls=0;
 t.mock.method(Client.prototype,'callTool',function(this:Client,...args:Parameters<Client['callTool']>){
  const [params,options]=args;
  if(params.name==='echo'){
   assert.equal(options?.toolDefinition?.name,'echo');
   assert.deepEqual(options?.toolDefinition?.inputSchema,tool.inputSchema);
   assert.equal(options?.toolDefinition?.annotations?.readOnlyHint,true);
   pinnedCalls++;
  }
  return originalCall.apply(this,args);
 });
 globalThis.fetch=async(input,init)=>{
  const request=new Request(input,init),url=new URL(request.url);
  if(url.origin+url.pathname!==PRODUCTION_PORTAL_ENDPOINT)return original(input,init);
  const headers=new Headers(request.headers);let body:BodyInit|null=null;
  if(request.method!=='GET'&&request.method!=='HEAD'){
   let message=await request.clone().json() as Record<string,any>;
   if(message.method==='tools/list')toolLists++;
   if(message.method==='tools/call'&&message.params?.name==='portal_query_tools'){
    assert.equal(url.href,PRODUCTION_PORTAL_ENDPOINT+'?optimize_context=minimize_tools');
    assert.equal(message.params.arguments.pattern,'^echo$');
    assert.equal(headers.get('cf-access-client-id'),'test-client');
    assert.equal(headers.get('cf-access-client-secret'),'test-secret');
    toolQueries++;
    const definition=discovery==='changed'?{...tool,inputSchema:{type:'object',properties:{}}}:discovery==='write'?{...tool,annotations:{readOnlyHint:false}}:tool;
    return new Response(JSON.stringify({jsonrpc:'2.0',id:message.id,result:{content:[{type:'text',text:JSON.stringify({tools:discovery==='duplicate'?[tool,tool]:[definition]})}]}}),{headers:{'content-type':'application/json'}});
   }
   if(message.method==='tools/call'&&message.params?.name==='echo'){toolCalls++;message.params.arguments.value=message.params.arguments.value==='page-2'?page2:toolCalls===3?JSON.stringify({items:[{id:'four'}],next_cursor:'page-2'}):JSON.stringify({items:[{id:'one'}],next_cursor:'page-2'});}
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
 await runScheduledSourcePolls(s.env,300000);assert.equal(s.dispatches,0);assert.equal(toolLists,0);assert.equal(toolQueries,1);assert.equal(toolCalls,2,'max_pages=2 reads both MCP pages in the same scheduled check');assert.equal(pinnedCalls,2);
 page2=JSON.stringify({items:[{id:'three'}]});
 await runScheduledSourcePolls(s.env,600000);assert.equal(s.dispatches,1);assert.equal(toolLists,0);assert.equal(toolQueries,2);assert.equal(toolCalls,4);
 await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,2);assert.equal(toolLists,0);assert.equal(toolQueries,2);assert.equal(toolCalls,4,'a pending event is admitted before another page check');
 for(const [mode,time,error] of [['duplicate',1200000,'poll_mcp_tool_not_readonly'],['changed',1500000,'poll_mcp_schema_changed'],['write',1800000,'poll_mcp_tool_not_readonly']] as const){
  discovery=mode;await runScheduledSourcePolls(s.env,time);
  assert.equal(toolCalls,4);
  assert.equal(s.db.prepare('SELECT last_error FROM source_poll_state').get()!.last_error,error);
 }
 discovery='ok';
 s.db.prepare("UPDATE portal_connection_auth SET state='revoked',generation=generation+1 WHERE id='portal'").run();
 await runScheduledSourcePolls(s.env,2100000);assert.equal(s.dispatches,2);assert.equal(toolCalls,4);
 const check=await s.service.get(wf.workflow_id) as {source_checks?:Array<{status:string;error_code:string|null}>};
 assert.equal(check.source_checks?.[0]?.status,'source_failed');
 assert.equal(check.source_checks?.[0]?.error_code,'poll_mcp_authorization_changed');
});

test('a 20 KiB event fits admission and preserves its complete body',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 const body='a'.repeat(20*1024);items=[{id:'article',status:'new',body}];
 await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT trigger_context FROM runs').get() as {trigger_context:string};
 assert.equal(JSON.parse(row.trigger_context).event.value.body,body);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
});
test('oversized event is diagnosed without poisoning pending or marking it seen; smaller events still run',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 items=[{id:'large',body:'x'.repeat(60*1024)},{id:'small',body:'ok'}];
 const limited=await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.dispatches,1);
 assert.equal(limited.capacity_limited,1);
 assert.equal(s.db.prepare('SELECT last_error FROM source_poll_state').get()!.last_error,'poll_event_too_large');
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
 assert.deepEqual(s.db.prepare('SELECT identity_value FROM source_poll_items').all().map(x=>x.identity_value),['small']);
 items.push({id:'later',body:'ok'});await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,2);
 items=[{id:'large',body:'now small'},...items.slice(1)];await runScheduledSourcePolls(s.env,1200000);assert.equal(s.dispatches,3);
});
test('GraphQL partial errors neither establish a baseline nor commit an incremental watermark',async t=>{
 const s=setup(t),original=globalThis.fetch;let payload:unknown={data:{items:[{id:'bad'}],watermark:'invalid'},errors:[{message:'partial failure'}]};
 globalThis.fetch=async()=>new Response(JSON.stringify(payload));t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],items_path:'data.items',source:{type:'http',request:{url:'https://poll.example/graphql',method:'POST',body:{query:'query Items { items { id } watermark }'}}},pagination:{cursor_field:'data.next',request_field:'cursor',max_pages:2,progress_field:'data.watermark',progress_request_field:'since'}}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 const result=await runScheduledSourcePolls(s.env,300000);assert.equal(result.failed,1);
 assert.equal(s.db.prepare('SELECT baseline_complete FROM source_poll_state').get()!.baseline_complete,0);
 assert.equal(s.db.prepare('SELECT progress_cursor FROM source_poll_state').get()!.progress_cursor,null);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,0);
 payload={data:{items:[{id:'good'}],watermark:'valid'}};await runScheduledSourcePolls(s.env,600000);
 assert.equal(s.db.prepare('SELECT progress_cursor FROM source_poll_state').get()!.progress_cursor,'valid');
 payload={data:{items:[{id:'new'}],watermark:'invalid'},errors:[{message:'partial again'}]};await runScheduledSourcePolls(s.env,900000);
 assert.equal(s.dispatches,0);assert.equal(s.db.prepare('SELECT progress_cursor FROM source_poll_state').get()!.progress_cursor,'valid');
});

test('bounded batches split to the Run payload budget without losing events',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[];globalThis.fetch=async()=>respond(items);t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],batch_size:2}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 items=[{id:'a',body:'a'.repeat(30*1024)},{id:'b',body:'b'.repeat(30*1024)}];
 await runScheduledSourcePolls(s.env,600000);assert.equal(s.dispatches,1);
 await runScheduledSourcePolls(s.env,900000);assert.equal(s.dispatches,2);
 const rows=s.db.prepare('SELECT trigger_context FROM runs').all() as {trigger_context:string}[];
 const ids=rows.flatMap(row=>(expandPollTriggerContext(JSON.parse(row.trigger_context)).events as {id:string}[]).map(x=>x.id)).sort();
 assert.deepEqual(ids,['a','b']);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
});
test('an oversized event does not commit a new page token or progress watermark',async t=>{
 const s=setup(t),original=globalThis.fetch;let payload:unknown={items:[],watermark:'before'};
 globalThis.fetch=async()=>new Response(JSON.stringify(payload));t.after(()=>{globalThis.fetch=original;});
 const definition={...base,triggers:[{...base.triggers[0],pagination:{cursor_field:'next',request_field:'cursor',max_pages:1,progress_field:'watermark',progress_request_field:'since'}}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 payload={items:[{id:'oversize',body:'x'.repeat(60*1024)},{id:'valid'}],next:'next-page',watermark:'after'};
 const result=await runScheduledSourcePolls(s.env,600000);
 assert.equal(result.capacity_limited,1);assert.equal(s.dispatches,1);
 const state=s.db.prepare('SELECT cursor,progress_cursor,pending_progress_cursor,last_error FROM source_poll_state').get()!;
 assert.deepEqual({...state},{cursor:null,progress_cursor:'before',pending_progress_cursor:null,last_error:'poll_event_too_large'});
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_pending').get()!.n,0);
});

test('Poll HTTP sends static GraphQL variables and JSON keys without evaluating expressions',async t=>{
 const s=setup(t),original=globalThis.fetch;
 const body={query:'query ($filter: CountryFilterInput) { countries(filter: $filter) { code } }',
  variables:{filter:{code:{eq:'US'}},literal:{ref:'inputs.not_a_reference'},concat:['a','b']}};
 const definition={...base,triggers:[{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/graphql',method:'POST',body}},items_path:'data.countries',id_field:'code'}]};
 await assert.rejects(()=>compilePlan({...definition,triggers:[{...definition.triggers[0],source:{type:'http',request:{url:'https://poll.example/graphql',method:'POST',headers:{authorization:{ref:'inputs.token'}},body}}}]}),/poll_request_requires_static_fields/);
 let sent:unknown;
 globalThis.fetch=async(_input,init)=>{sent=JSON.parse(String(init?.body));return new Response(JSON.stringify({data:{countries:[{code:'US'}]}}));};
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 const result=await runScheduledSourcePolls(s.env,300000);
 assert.equal(result.failed,0);assert.deepEqual(sent,body);
 assert.equal(s.db.prepare('SELECT COUNT(*) AS n FROM source_poll_items').get()!.n,1);
});

test('stable Poll computes each item identity only once per check',async t=>{
 const s=setup(t),original=globalThis.fetch;
 const values=Array.from({length:28},(_,i)=>({id:'stable-'+i,status:'unchanged'}));
 globalThis.fetch=async()=>respond(values);t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 const seen:string[]=[];const digest=crypto.subtle.digest.bind(crypto.subtle);
 Object.defineProperty(crypto.subtle,'digest',{configurable:true,value:async(...args:Parameters<SubtleCrypto['digest']>)=>{
  const value=args[1];if(ArrayBuffer.isView(value))seen.push(new TextDecoder().decode(value));
  return digest(...args);
 }});
 t.after(()=>{delete (crypto.subtle as any).digest;});
 const result=await runScheduledSourcePolls(s.env,600000);
 assert.equal(result.checked,1);assert.equal(result.admitted,0);
 for(const value of values)assert.equal(seen.filter(x=>x===JSON.stringify(value.id)).length,1,value.id);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,28);
});

test('conditional GET uses only a completely committed representation and never hides a pending or rejected event',async t=>{
 const s=setup(t),original=globalThis.fetch;let items:unknown[]=[{id:'a',status:'A'}],etag='"a"';const sent:(string|null)[]=[];
 globalThis.fetch=async(input,init)=>{const tag=new Headers(init?.headers).get('if-none-match');sent.push(tag);return tag===etag?new Response(null,{status:304,headers:{etag}}):new Response(JSON.stringify({items}),{headers:{etag}});};
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);await runScheduledSourcePolls(s.env,600000);
 assert.deepEqual(sent,[null,'"a"']);assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT last_status FROM source_poll_state').get()!.last_status,'no_change');
 etag='"b"';items=[{id:'a',status:'B'},{id:'big',body:'x'.repeat(60*1024)}];
 await runScheduledSourcePolls(s.env,900000);
 assert.equal(s.dispatches,1);assert.equal(s.db.prepare('SELECT last_error FROM source_poll_state').get()!.last_error,'poll_event_too_large');
 etag='"a"';items=[{id:'a',status:'A'}];await runScheduledSourcePolls(s.env,1200000);
 assert.equal(sent.at(-1),null,'a rejected observation invalidates any old validator');
 assert.equal(s.dispatches,2,'A-to-B-to-A is preserved even after partial admission');
 await runScheduledSourcePolls(s.env,1500000);assert.equal(sent.at(-1),'"a"');
});
test('conditional feed accepts 304 only after a valid committed baseline and ignores untrusted unsolicited 304',async t=>{
 const s=setup(t),original=globalThis.fetch;const sent:(string|null)[]=[];let reply='unsolicited';
 globalThis.fetch=async(input,init)=>{sent.push(new Headers(init?.headers).get('if-none-match'));if(reply==='unsolicited'||reply==='same')return new Response(null,{status:304,headers:{etag:'W/"a"'}});return new Response('<rss><channel><item><guid>a</guid></item></channel></rss>',{headers:{etag:'W/"a"'}});};
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify({...base,triggers:[{...base.triggers[0],source:{type:'feed',url:'https://feed.example/rss'}}]}));await s.service.publish(wf.workflow_id,1);
 assert.equal((await runScheduledSourcePolls(s.env,300000)).failed,1);
 reply='new';await runScheduledSourcePolls(s.env,600000);reply='same';assert.equal((await runScheduledSourcePolls(s.env,900000)).failed,0);
 assert.deepEqual(sent,[null,null,'W/"a"']);assert.equal(s.db.prepare('SELECT COUNT(*) n FROM source_poll_items').get()!.n,1);assert.equal(s.dispatches,0);
});
test('no conditional validator for secret or paginated HTTP requests',async t=>{
 const s=setup(t),original=globalThis.fetch;let calls=0;
 Object.assign(s.env,{WORKFLOW_SECRET_POLL_TEST:'test-secret'});
 globalThis.fetch=async(input,init)=>{calls++;assert.equal(new Headers(init?.headers).get('if-none-match'),null);return new Response(JSON.stringify({items:[{id:'a'}]}),{headers:{etag:'"same"'}});};
 t.after(()=>{globalThis.fetch=original;});
 for(const trigger of [{...base.triggers[0],source:{type:'http',request:{url:'https://poll.example/items',headers:{authorization:{secret:'POLL_TEST'}}}}},{...base.triggers[0],id:'paged',pagination:{cursor_field:'next_cursor',request_field:'page',max_pages:2}}]){
  const wf=await s.service.create(JSON.stringify({...base,triggers:[trigger]}));await s.service.publish(wf.workflow_id,1);
 }
 await runScheduledSourcePolls(s.env,300000);await runScheduledSourcePolls(s.env,600000);assert.equal(calls,4);
});

test('v28 validator migration retains a populated v27 poll state',t=>{
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const files=readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>/^\d{4}_.+\.sql$/.test(x)).sort();
 for(const f of files.slice(0,-1))db.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
 db.exec("INSERT INTO source_poll_state(workflow_id,trigger_id,version_id,semantic_digest,next_check_at,baseline_complete,last_status) VALUES('w','t','v','d',42,1,'no_change'); INSERT INTO source_poll_items(workflow_id,trigger_id,identity_hash,identity_value,watch_json,revision) VALUES('w','t','h','id','{}',3)");
 const before=db.prepare('SELECT * FROM source_poll_state').get(),items=db.prepare('SELECT * FROM source_poll_items').all();
 db.exec(readFileSync(new URL('../migrations/'+files.at(-1),import.meta.url),'utf8'));
 assert.deepEqual({...db.prepare('SELECT * FROM source_poll_state').get()},{...before,response_etag:null});
 assert.deepEqual(db.prepare('SELECT * FROM source_poll_items').all(),items);
});
test('stale candidate cannot reuse an ETag consumed by another lease',async t=>{
 const s=setup(t),original=globalThis.fetch;let calls=0;
 globalThis.fetch=async(input,init)=>{calls++;assert.equal(new Headers(init?.headers).get('if-none-match'),null);return new Response(JSON.stringify({items:[{id:'a',status:'A'}]}),{headers:{etag:'"a"'}});};
 t.after(()=>{globalThis.fetch=original;});
 const wf=await s.service.create(JSON.stringify(base));await s.service.publish(wf.workflow_id,1);
 await runScheduledSourcePolls(s.env,300000);
 const native=s.env.DB;let invalidated=false;
 s.env.DB={...native,prepare(sql:string){let stmt=native.prepare(sql);return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},async all<T>(){const result=await stmt.all<T>();if(!invalidated&&sql.includes('AS total_count')){invalidated=true;s.db.exec('UPDATE source_poll_state SET response_etag=NULL');}return result;},async first<T>(){return stmt.first<T>();},async run(){return stmt.run();}} as unknown as D1PreparedStatement;}} as Env['DB'];
 await runScheduledSourcePolls(s.env,600000);
 assert.equal(calls,1,'stale candidate cannot acquire with a consumed validator');
 await runScheduledSourcePolls(s.env,660000);
 assert.equal(calls,2,'next tick reads full body');
});
