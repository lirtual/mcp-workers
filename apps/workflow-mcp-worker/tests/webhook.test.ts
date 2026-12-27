import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {handleWorkflowWebhook} from '../src/webhook.ts';
import {WorkflowService,StateError,type Env} from '../src/store.ts';
import {compilePlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {admitScheduledCron} from '../src/scheduled.ts';

const TOKEN=Buffer.alloc(32,0x42).toString('base64url');
const ROTATED=Buffer.alloc(32,0x43).toString('base64url');
const digest=(token:string)=>createHash('sha256').update(token).digest('hex');
const host='https://workflow.example.org';
const definition=(token=TOKEN)=>({
  version:1,name:'Webhook fixture',inputs:{payload:null},
  triggers:[{type:'webhook',token_sha256:digest(token)}],
  steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.payload'}}}],
});
function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql','0011_awaited_child_capacity.sql','0025_trigger_context.sql'])
    db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  let dispatches=0;
  const env={DB:{
    prepare(sql:string){
      let args:any[]=[];
      return {
        bind(...values:any[]){args=values;return this;},
        async first(){return db.prepare(sql).get(...args)??null;},
        async all(){return {results:db.prepare(sql).all(...args)};},
        async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
      };
    },
    async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(x=>x.run()));},
  },WORKFLOW:{
    async create(){dispatches++;},
    async get(){return {async status(){return {status:'running'};}};},
  }} as unknown as Env;
  return {env,db,service:new WorkflowService(env),get dispatches(){return dispatches;}};
}
function request(id:string,token:string,inputs:unknown={payload:'ok'},eventId?:string,headers:Record<string,string>={}){
  return new Request(host+'/triggers/webhook/'+id,{
    method:'POST',
    headers:{authorization:'Bearer '+token,'content-type':'application/json',
      ...(eventId?{'X-Workflow-Event-Id':eventId}:{}),...headers},
    body:JSON.stringify(inputs),
  });
}

test('compiler accepts one digest-only Webhook and rejects secret/schedule leaks and invalid schemas',async()=>{
  const compiled=await compilePlan(definition());
  assert.deepEqual(compiled.plan.triggers,[{type:'webhook',token_sha256:digest(TOKEN)}]);
  for(const bad of [
    {...definition(),triggers:[{type:'webhook',token_sha256:TOKEN}]},
    {...definition(),triggers:[{type:'webhook',token_sha256:digest(TOKEN),secret:TOKEN}]},
    {...definition(),triggers:[{type:'webhook',schedule:'* * * * *'}]},
    {...definition(),triggers:[{type:'webhook',token_sha256:digest(TOKEN)},{type:'webhook',token_sha256:digest(ROTATED)}]},
  ])await assert.rejects(()=>compilePlan(bad),PlanError);
  await assert.rejects(
    ()=>compilePlan({...definition(),triggers:[{type:'webhook',token_sha256:'incorrect'}]}),
    (error:unknown)=>error instanceof PlanError&&error.path==='/triggers/0/token_sha256');
});

test('Webhook authenticates independently and rejects invalid payloads before admission',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify({...definition(),triggers:[{type:'manual'},...definition().triggers]}));
  await s.service.publish(wf.workflow_id,1);
  const id=wf.workflow_id;
  const invoke=(token:string,input:unknown={payload:'ok'},eventId?:string,h:Record<string,string>={})=>
    handleWorkflowWebhook(request(id,token,input,eventId,h),s.env);
  assert.equal((await invoke(ROTATED)).status,401);
  assert.equal((await handleWorkflowWebhook(new Request(host+'/triggers/webhook/'+id,{method:'GET'}),s.env)).status,405);
  assert.equal((await handleWorkflowWebhook(new Request(host+'/triggers/webhook/invalid',{method:'POST'}),s.env)).status,404);
  assert.equal((await invoke(TOKEN,{unknown:'ok'})).status,422);
  assert.equal((await invoke(TOKEN,{payload:'ok'},'spaces not allowed')).status,400);
  assert.equal((await invoke(TOKEN,{payload:'ok'},'event-a',{'content-type':'text/plain'})).status,415);
  assert.equal((await invoke(TOKEN,{payload:'x'.repeat(9000)})).status,413);
  assert.equal((await invoke(TOKEN,['array'])).status,400);
  const poisoned=new Request(host+'/triggers/webhook/'+id,{
    method:'POST',headers:{authorization:'Bearer '+TOKEN,'content-type':'application/json'},
    body:'{"__proto__":"bad","payload":"ok"}',
  });
  assert.equal((await handleWorkflowWebhook(poisoned,s.env)).status,400);
  assert.equal(s.dispatches,0,'invalid credentials and payloads never create Runs');
  assert.equal((await invoke(TOKEN,{payload:'ok'})).status,202);
  assert.equal(s.dispatches,1);
});

test('stable event ID deduplicates, changed input conflicts, and absent ID is best effort',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(definition()));
  const pub=await s.service.publish(wf.workflow_id,1);
  const id=wf.workflow_id;
  await assert.rejects(()=>s.service.start(id,{payload:'ok'},'webhook-forged'),
    (e:unknown)=>e instanceof StateError&&e.code==='reserved_idempotency_key');
  const a=await handleWorkflowWebhook(request(id,TOKEN,{payload:'one'},'delivery-123'),s.env);
  assert.equal(a.status,202);
  const ar=await a.json() as {published_version_id:string;deduplication:string;run_id:string};
  assert.equal(ar.published_version_id,pub.published_version_id);
  assert.equal(ar.deduplication,'stable_event_id');
  const b=await handleWorkflowWebhook(request(id,TOKEN,{payload:'one'},'delivery-123'),s.env);
  assert.equal(b.status,200);
  assert.equal((await b.json() as {run_id:string}).run_id,ar.run_id);
  assert.equal(s.dispatches,1);
  assert.equal((await handleWorkflowWebhook(request(id,TOKEN,{payload:'different'},'delivery-123'),s.env)).status,409);
  const c=await handleWorkflowWebhook(request(id,TOKEN,{payload:'two'}),s.env);
  assert.equal(c.status,202);
  assert.equal((await c.json() as {deduplication:string}).deduplication,'none');
  assert.equal((await handleWorkflowWebhook(request(id,TOKEN,{payload:'two'}),s.env)).status,202);
  assert.equal(s.dispatches,3);
  const keys=s.db.prepare('SELECT admission_key FROM runs').all() as {admission_key:string}[];
  assert.equal(new Set(keys.map(x=>x.admission_key)).size,3);
  assert.ok(keys.every(x=>x.admission_key.startsWith('webhook-')));
});

test('pause and republish revoke old Webhook credentials and preserve version-bound admission',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(definition()));
  const first=await s.service.publish(wf.workflow_id,1);
  const id=wf.workflow_id;
  assert.equal((await handleWorkflowWebhook(request(id,TOKEN,{},'prior'),s.env)).status,202);
  await s.service.pause(id);
  assert.equal((await handleWorkflowWebhook(request(id,TOKEN,{},'while-paused'),s.env)).status,409);
  await s.service.update(id,1,JSON.stringify(definition(ROTATED)));
  const newer=await s.service.publish(id,2);
  assert.notEqual(newer.published_version_id,first.published_version_id);
  await s.service.resume(id);
  assert.equal((await handleWorkflowWebhook(request(id,TOKEN,{},'old'),s.env)).status,401);
  assert.equal((await handleWorkflowWebhook(request(id,ROTATED,{},'new'),s.env)).status,202);
  assert.equal((await handleWorkflowWebhook(request(id,ROTATED,{},'prior'),s.env)).status,409,
    'old event identity cannot be silently replayed under a newer version');
  assert.equal(s.dispatches,2);
});

test('Cloudflare Cron ingress silently skips valid Webhook-only plans',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(definition()));
  await s.service.publish(wf.workflow_id,1);
  const tick=await admitScheduledCron(s.env,Date.UTC(2026,9,25,12,30));
  assert.equal(tick.checked,1);
  assert.deepEqual({due:tick.due,started:tick.started,failed:tick.failed},{due:0,started:0,failed:0});
  assert.equal(s.dispatches,0);
});

test('declared webhook parameters reject invalid values and persist defaults',async t=>{
 const s=setup(t);
 const typed={...definition(),inputs:undefined,parameters:{
  payload:{type:'string',required:true,minLength:1},
  count:{type:'integer',default:0,minimum:0,maximum:3},
 }};
 const wf=await s.service.create(JSON.stringify(typed));
 await s.service.publish(wf.workflow_id,1);
 const bad=await handleWorkflowWebhook(request(wf.workflow_id,TOKEN,{payload:'ok',count:4},'bad'),s.env);
 assert.equal(bad.status,422);
 assert.deepEqual(await bad.json(),{error:'invalid_input_constraint',field:'count'});
 assert.equal(s.dispatches,0);
 const good=await handleWorkflowWebhook(request(wf.workflow_id,TOKEN,{payload:'ok'},'good'),s.env);
 assert.equal(good.status,202);
 const admitted=await good.json() as {run_id:string};
 assert.deepEqual(JSON.parse(s.db.prepare('SELECT inputs FROM runs WHERE id=?').get(admitted.run_id)!.inputs as string),{payload:'ok',count:0});
 assert.equal(s.dispatches,1);
});

test('stable trigger IDs route same-type Webhooks independently and namespace equal event IDs',async t=>{
 const s=setup(t),first=Buffer.alloc(32,0x51).toString('base64url'),second=Buffer.alloc(32,0x52).toString('base64url');
 const make=(reverse=false)=>({version:1,name:'multi-webhook',inputs:{payload:null},triggers:(reverse?[
  {type:'webhook',id:'second',token_sha256:digest(second)},{type:'webhook',id:'first',token_sha256:digest(first)}]:
  [{type:'webhook',id:'first',token_sha256:digest(first)},{type:'webhook',id:'second',token_sha256:digest(second)}]),
  steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.payload'}}}]});
 const created=await s.service.create(JSON.stringify(make()));await s.service.publish(created.workflow_id,1);
 const invoke=(source:string,token:string,eventId:string)=>handleWorkflowWebhook(new Request(host+'/triggers/webhook/'+created.workflow_id+'/'+source,{method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','X-Workflow-Event-Id':eventId},body:JSON.stringify({payload:'same'})}),s.env);
 assert.equal((await invoke('first',first,'identical')).status,202);
 assert.equal((await invoke('first',first,'identical')).status,200);
 assert.equal((await invoke('second',second,'identical')).status,202);
 assert.equal(s.dispatches,2);
 const contexts=s.db.prepare('SELECT trigger_context FROM runs ORDER BY created_at').all() as Array<{trigger_context:string}>;
 assert.deepEqual(contexts.map(x=>JSON.parse(x.trigger_context).source_id),['first','second']);
 await s.service.update(created.workflow_id,1,JSON.stringify(make(true)));await s.service.publish(created.workflow_id,2);
 assert.equal((await invoke('second',second,'after-reorder')).status,202);
 assert.equal((await invoke('first',first,'after-reorder')).status,202);
 assert.equal(s.dispatches,4,'route identity follows stable IDs rather than trigger array order');
});

test('opt-in request event preserves body, repeated fields, selected headers and source identity',async t=>{
 const s=setup(t);
 const make={...definition(),triggers:[{type:'webhook',id:'source',token_sha256:digest(TOKEN),request:{headers:['x-business-id']}}],
  steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'trigger.event'}}}]};
 const wf=await s.service.create(JSON.stringify(make));await s.service.publish(wf.workflow_id,1);
 const url=host+'/triggers/webhook/'+wf.workflow_id+'/source';
 const invoke=(type:string,body:string,id:string,query='?tag=a&tag=b&empty=')=>handleWorkflowWebhook(new Request(url+query,{method:'POST',headers:{
  authorization:'Bearer '+TOKEN,'content-type':type,'x-workflow-event-id':id,'x-business-id':'123','cookie':'private','cf-access-jwt-assertion':'fixture-jwt','cf-access-client-id':'fixture-id','x-unselected':'private'},body}),s.env);
 const fixtures=[
  ['application/json','{"hello":"world"}',{hello:'world'}],
  ['application/json','[1,false,null]',[1,false,null]],
  ['application/x-www-form-urlencoded','tag=one&tag=two&x=a+b',{tag:['one','two'],x:'a b'}],
  ['application/x-www-form-urlencoded','?key=a',{'?key':'a'}],
  ['text/plain','hello','hello'],['application/xml','<hello/>','<hello/>'],
 ] as const;
 for(const [index,[type,body,expected]] of fixtures.entries()){
  const id='delivery-'+index;
  const admitted=await invoke(type,body,id);assert.equal(admitted.status,202);
  const {run_id}=await admitted.json() as {run_id:string};
  const row=s.db.prepare('SELECT inputs,trigger_context FROM runs WHERE id=?').get(run_id)!;
  assert.deepEqual(JSON.parse(row.inputs as string),{});
  assert.deepEqual(JSON.parse(row.trigger_context as string),{type:'other',source_id:'source',source_type:'webhook',event_id:id,
   event:{body:expected,query:{tag:['a','b'],empty:''},headers:{'x-business-id':'123'}}});
  assert.equal((await invoke(type,body,id)).status,200);
  assert.equal((await invoke(type,body,id,'?tag=changed')).status,409);
 }
 for(const [type,body,status] of [
  ['application/json','null',400],['application/json','{',400],['application/json','true',400],['application/json','{"n":1e999}',400],
  ['application/x-www-form-urlencoded','a=%GG',400],['application/x-www-form-urlencoded','a=%FF',400],
  ['application/octet-stream','bytes',415],['text/plain','x'.repeat(8193),413],
 ] as const)assert.equal((await invoke(type,body,'invalid')).status,status);
 assert.equal((await invoke('text/plain','hello','invalid','?a=%FF')).status,400);
 assert.equal((await invoke('text/plain','hello','invalid','?a='+'x'.repeat(8193))).status,413);
 assert.equal(s.dispatches,fixtures.length);
});

test('new webhook request contract is explicit and cannot select credential headers',async()=>{
 const base={type:'webhook',id:'source',token_sha256:digest(TOKEN)};
 for(const headers of [['authorization'],['cookie'],['cf-access-jwt-assertion'],['cf-access-client-id'],['cf-access-client-secret'],['x-api-key'],['x-token'],['X-Business'],['x-id','x-id']]){
  await assert.rejects(()=>compilePlan({...definition(),triggers:[{...base,request:{headers}}]}),PlanError);
 }
 await assert.rejects(()=>compilePlan({...definition(),triggers:[{...base,id:undefined,request:{}}]}),PlanError);
 const plan=await compilePlan({...definition(),triggers:[{...base,request:{}}],steps:[
  {id:'call',uses:'http.request',with:{url:'https://example.org/',method:'POST',body_format:'json',body:{ref:'trigger.event.body'}}}
 ]});
 assert.deepEqual(plan.plan.triggers,[{...base,request:{}}]);
});
