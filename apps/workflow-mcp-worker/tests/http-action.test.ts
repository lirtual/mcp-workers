import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {compilePlan} from '../src/plan-compiler.ts';
import {evaluateArguments} from '../src/basic-expressions.ts';
import {prepareHttp,resolveHttpFields,executeHttp} from '../src/http-action.ts';
import {WorkflowService,type Env} from '../src/store.ts';

const url='https://example.com/api?original=1';
const definition=(withData:Record<string,unknown>)=>({
 version:1,triggers:[{type:'manual' as const}],name:'HTTP fixture',inputs:{url,method:'PATCH',message:'你好',query:{q:['a','b']}},
 steps:[{id:'send',uses:'http.request',with:withData}],
});
const step=(await compilePlan(definition({url}))).plan.steps[0]!;
function fixture(t:test.TestContext){
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0016_portal_connection_revocation.sql','0002_native_complete_seen.sql','0011_awaited_child_capacity.sql','0025_trigger_context.sql'])
  sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const db={prepare(sql:string){let args:any[]=[];return {bind(...v:any[]){args=v;return this;},
   async first(){return sqlite.prepare(sql).get(...args)??null;},
   async all(){return {results:sqlite.prepare(sql).all(...args)};},
   async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};}};},
   async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(x=>x.run()));}};
 const env={DB:db,WORKFLOW:{async create(){},async get(){return {async status(){return {status:'running'};}};}}} as unknown as Env;
 return {sqlite,env,service:new WorkflowService(env)};
}
async function running(t:test.TestContext){
 const f=fixture(t),draft=await f.service.create(JSON.stringify(definition({url})));
 await f.service.publish(draft.workflow_id,1);
 const run=await f.service.start(draft.workflow_id);
 f.sqlite.prepare("UPDATE runs SET outcome='running' WHERE id=?").run(run.run_id);
 return {...f,runId:run.run_id};
}
test('dynamic request uses existing refs, native query, headers and body; Owner Publish alone suffices',async t=>{
 const f=fixture(t);
 const source=definition({url:{ref:'inputs.url'},method:{ref:'inputs.method'},query:{ref:'inputs.query'},
  headers:{'x-message':{ref:'inputs.method'}},body:{text:{ref:'inputs.message'}}});
 const valid=await f.service.validateDefinition(JSON.stringify(source));assert.equal(valid.valid,true);
 assert.equal('required_http_operations' in valid,false);
 const draft=await f.service.create(JSON.stringify(source));
 const published=await f.service.publishReviewed(draft.workflow_id,1);
 const row=f.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id) as {plan:string};
 const plan=JSON.parse(row.plan);assert.equal('http_approvals' in plan,false);
 const req=resolveHttpFields(plan.steps[0].with,f.env,v=>evaluateArguments(v,{inputs:source.inputs,steps:{}},true));
 assert.equal(req.method,'PATCH');assert.equal(req.url.href,url+'&q=a&q=b');
 assert.equal(req.headers.get('x-message'),'PATCH');assert.equal(req.body,JSON.stringify({text:'你好'}));
});
test('standard methods, text/form/JSON and invalid requests',async()=>{
 for(const method of ['GET','HEAD','POST','PUT','PATCH','DELETE','OPTIONS'])assert.equal(prepareHttp({url,method}).method,method);
 assert.equal(prepareHttp({url,method:'POST',body_format:'form',body:{a:['x','中']}}).body,'a=x&a=%E4%B8%AD');
 assert.equal(prepareHttp({url,method:'PUT',body_format:'text',body:'hello'}).body,'hello');
 for(const withData of [{url:'file:///etc/passwd'},{url,method:'CONNECT'},{url,method:'GET',body:'x'},
  {url,method:'POST',body_format:'text',body:1},{url,timeout_ms:30000},{url,redirect:'invalid'},
  {url,headers:{a:'bad\nvalue'}},{url,method:'POST',body:'x'.repeat(50000)}]){
  assert.throws(()=>prepareHttp(withData));await assert.rejects(()=>compilePlan(definition(withData)));
 }
 await assert.rejects(()=>compilePlan(definition({url:{secret:'bad name'}})),/invalid_http_secret_reference/);
});
test('complete HTTP 503 and business JSON rejection are communication results, independent from other targets',async t=>{
 const f=await running(t);let calls=0;
 const outbound=(async()=>{calls++;return Response.json({code:42},{status:503,headers:{'x-trace':'abc'}});}) as typeof fetch;
 const first=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url,method:'POST',body:{a:1}}),outbound);
 assert.equal(first.status,'succeeded');assert.equal(first.output?.status,503);
 assert.equal(first.output?.ok,false);assert.deepEqual(first.output?.json,{code:42});assert.equal(first.output?.headers['x-trace'],'abc');
 const other=await executeHttp(f.env.DB,{...step,id:'other'},f.runId,prepareHttp({url}),async()=>new Response('ok'));
 assert.equal(other.status,'succeeded');assert.equal(other.output?.body,'ok');
 const retry=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url}),outbound);
 assert.equal(retry.status,'indeterminate');assert.equal(calls,1);
});
test('transport loss and timeout stay unknown, body failure retains status, invalid JSON and truncation are visible',async t=>{
 const f=await running(t);
 const call=(id:string,send:typeof fetch,fields:Record<string,unknown>={url})=>executeHttp(f.env.DB,{...step,id},f.runId,prepareHttp(fields),send);
 assert.equal((await call('lost',async()=>{throw Error('lost');})).error_code,'http_outcome_unknown');
 assert.equal((await call('timeout',async(_u,init)=>new Promise((_r,reject)=>init?.signal?.addEventListener('abort',()=>reject(Error('timeout')))),{url,timeout_ms:2})).error_code,'http_timeout_unknown');
 const invalid=await call('json',async()=>new Response('broken',{status:400,headers:{'content-type':'application/json'}}));
 assert.equal(invalid.output?.json_state,'invalid');assert.equal(invalid.output?.status,400);
 const partial=await call('partial',async()=>new Response(new ReadableStream({start(c){c.error(Error('read failed'));}}),{status:502}));
 assert.equal(partial.output?.status,502);assert.equal(partial.output?.body_state,'read_failed');
 assert.equal(partial.output?.json_state,'unavailable');
 const big=await call('big',async()=>new Response('x'.repeat(60000)));
 assert.equal(big.output?.body_state,'truncated');assert.ok(Buffer.byteLength(JSON.stringify(big.output))<=48*1024);
});
test('business secret comes only from immutable syntax; default redirect manual, known echoes scrubbed',async t=>{
 const f=await running(t);
 const secret='token/example+secret';
 Object.assign(f.env,{SECRET_TEST:secret,MCP_ACCESS_TOKEN:'internal-only'});
 const source={url:{concat:['https://example.com/',{secret:'TEST'}]},method:'POST',
  headers:{authorization:{concat:['Bearer ',{secret:'TEST'}]}},body:{ref:'inputs.payload'}};
 await compilePlan(definition(source));
 const req=resolveHttpFields(source,f.env,v=>evaluateArguments(v,{inputs:{payload:{secret:'TEST'}},steps:{}},true));
 assert.equal(req.headers.get('authorization'),'Bearer '+secret);assert.equal(req.body,'{"secret":"TEST"}');
 assert.equal(req.redirect,'manual');
 const actual=await executeHttp(f.env.DB,step,f.runId,req,async(_u,init)=>{
  assert.equal(init?.redirect,'manual');
  return Response.json({value:secret,url:encodeURIComponent(secret)},{headers:{'x-echo':secret}});
 });
 assert.equal(actual.output?.body_state,'redacted');assert.equal(actual.output?.json_state,'parsed');
 assert.ok(!JSON.stringify(actual).includes(secret));assert.ok(!JSON.stringify(actual).includes(encodeURIComponent(secret)));
 assert.throws(()=>resolveHttpFields({url:{secret:'MCP_ACCESS_TOKEN'}},f.env,v=>v),/configuration_key_missing/);
 assert.throws(()=>resolveHttpFields({url:{ref:'inputs.url'}},f.env,()=>({secret:'TEST'})),/http_invalid_url/);
 assert.equal(prepareHttp({url,redirect:'follow'}).redirect,'follow');
});
test('old HTTP Plan requires republish without mutating history or reusing an old grant',async t=>{
 const f=fixture(t);
 const draft=await f.service.create(JSON.stringify(definition({url})));
 const first=await f.service.publishReviewed(draft.workflow_id,1);
 const original=f.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(first.published_version_id) as {plan:string};
 const old=JSON.stringify({...JSON.parse(original.plan),http_approvals:[{url,method:'GET'}],http_execution_approved:true,http_connection_generation:0});
 f.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(old,first.published_version_id);
 await assert.rejects(()=>f.service.start(draft.workflow_id),/http_plan_requires_republish/);
 await f.service.pause(draft.workflow_id);
 await assert.rejects(()=>f.service.resume(draft.workflow_id),/http_plan_requires_republish/);
 const next=await f.service.publishReviewed(draft.workflow_id,1);
 assert.notEqual(next.published_version_id,first.published_version_id);
 assert.equal((f.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(first.published_version_id) as {plan:string}).plan,old);
 await f.service.resume(draft.workflow_id);
 assert.ok((await f.service.start(draft.workflow_id)).run_id);
});
test('large complete JSON can retain raw body even when duplicate parsed output exceeds result budget',async t=>{
 const f=await running(t);
 const raw=JSON.stringify({message:'x'.repeat(30000)});
 const result=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url}),async()=>new Response(raw,{headers:{'content-type':'application/json'}}));
 assert.equal(result.output?.body,raw);
 assert.equal(result.output?.body_state,'complete');
 assert.equal(result.output?.json_state,'unavailable');
 assert.equal(result.output?.json,undefined);
});

test('HTTP text expressions share matching, extraction and concatenation semantics',async()=>{
 const source=definition({url,method:'POST',body:{
  id:{extract:[{concat:['id=',{ref:'inputs.message'}]},'^id=(.+)$']},
  accepted:{matches:[{ref:'inputs.message'},'^你']},
  title:{concat:['告警：',{extract:[{ref:'inputs.message'},'^(.+)$']}]},
 }});
 const plan=(await compilePlan(source)).plan;
 const req=resolveHttpFields(plan.steps[0].with,{} as Env,v=>evaluateArguments(v,{inputs:source.inputs,steps:{}},true));
 assert.deepEqual(JSON.parse(req.body!),{id:'你好',accepted:true,title:'告警：你好'});
 await assert.rejects(()=>compilePlan(definition({url,method:'POST',body:{extract:[{concat:['id=',{secret:'TEST'}]},'^id=(.+)$']}})));
});

test('cancellation before HTTP fence records skipped, not a false dispatch failure',async t=>{
 const f=await running(t);let posts=0;
 f.sqlite.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested' WHERE id=?").run(f.runId);
 const blocked=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url}),async()=>{posts++;throw Error('unexpected HTTP request');});
 assert.deepEqual(blocked,{status:'skipped',error_code:'run_cancelled'});
 assert.equal(posts,0);
 assert.equal(f.sqlite.prepare('SELECT COUNT(*) n FROM mcp_dispatch_fences').get()?.n,0);
 f.sqlite.prepare('UPDATE runs SET error_code=NULL WHERE id=?').run(f.runId);
 const admitted=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url}),async()=>{posts++;return new Response('ok');});
 assert.equal(admitted.status,'succeeded');assert.equal(posts,1);
 f.sqlite.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested' WHERE id=?").run(f.runId);
 const replay=await executeHttp(f.env.DB,step,f.runId,prepareHttp({url}),async()=>{posts++;throw Error('unexpected HTTP replay');});
 assert.deepEqual(replay,{status:'indeterminate',error_code:'http_dispatch_unconfirmed'});
 assert.equal(posts,1);
});
