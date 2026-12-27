import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {handleWorkflowEmail,normalizeEmail} from '../src/email.ts';
import {compilePlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {WorkflowService,type Env} from '../src/store.ts';
import {admittedTriggerType} from '../src/cron.ts';

const address='alerts@example.com';
const definition={version:1,name:'Email fixture',triggers:[{type:'email',address}],
  parameters:{enabled:{type:'boolean',default:true}},
  steps:[{id:'emit',uses:'result.emit',if:{eq:[{ref:'trigger.type'},'email']},
    with:{data:{ref:'inputs.email.text'}}}]};
function message({to=address,id='<unique@example.com>',body='5L2g5aW9',received='first',html=false}={}){
  const rejected:string[]=[];
  const source=['From: Sender <header@example.net>','To: wrong@example.net',
    'Subject: =?UTF-8?B?5rWL6K+V?=',...(id?['Message-ID: '+id]:[]),
    'Received: '+received,'MIME-Version: 1.0',
    'Content-Type: text/'+(html?'html':'plain')+'; charset=UTF-8',
    ...(html?[]:['Content-Transfer-Encoding: base64']),'',body].join('\r\n');
  return {from:'smtp@example.net',to,raw:new Response(source).body!,setReject:(reason:string)=>{rejected.push(reason);},rejected};
}
function fixture(t:test.TestContext){
 const db=new DatabaseSync(':memory:');
 t.after(()=>db.close());
 for(const file of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql','0011_awaited_child_capacity.sql','0025_trigger_context.sql'])
   db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let dispatches=0,failAdmission=false,failCreate=false,loseAck=false,failLookup=false;
 const attempts:string[]=[],instances=new Set<string>();
 const env={DB:{prepare(sql:string){let args:any[]=[];return {
   bind(...v:any[]){args=v;return this;},
   async first(){return db.prepare(sql).get(...args)??null;},
   async all(){return {results:db.prepare(sql).all(...args)};},
   async run(){if(failAdmission&&sql.startsWith('INSERT OR IGNORE INTO runs'))throw Error('temporary');
     return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}
 };},async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(x=>x.run()));}},
 WORKFLOW:{async create({id}:{id:string}){
   attempts.push(id);
   if(failCreate)throw Error('temporary create failure');
   if(instances.has(id))throw Error('duplicate instance');
   instances.add(id);dispatches++;
   if(loseAck)throw Error('lost create ACK');
 },async get(id:string){
   if(failLookup)throw Error('temporary lookup failure');
   if(!instances.has(id))throw Error('instance.not_found');
   return {async status(){return {status:'running'};}};
 }}
 } as unknown as Env;
 return {db,env,service:new WorkflowService(env),get dispatches(){return dispatches;},
   set failAdmission(v:boolean){failAdmission=v;},
   set failCreate(v:boolean){failCreate=v;},set loseAck(v:boolean){loseAck=v;},
   set failLookup(v:boolean){failLookup=v;},attempts,instances};
}
test('compiler declares exact normalized recipient and reserves email input',async()=>{
 const {plan}=await compilePlan(definition);
 assert.deepEqual(plan.triggers,[{type:'email',address}]);
 for(const invalid of ['*','alerts','a@example.com,other@example.com','a@b']) {
   await assert.rejects(()=>compilePlan({...definition,triggers:[{type:'email',address:invalid}]}),PlanError);
 }
 await assert.rejects(()=>compilePlan({...definition,parameters:{count:{type:'integer',required:true}}}),/email_required_parameters/);
 await assert.rejects(()=>compilePlan({...definition,parameters:{email:{type:'string'}}}),/invalid_parameter_name/);
});
test('MIME decodes Chinese and distinguishes SMTP from header; volatile transport headers do not change identity',async()=>{
 const first=await normalizeEmail(message());
 const retry=await normalizeEmail(message({received:'retry'}));
 assert.deepEqual(first,retry);
 assert.equal(first.from,'smtp@example.net');
 assert.equal(first.header_from,'header@example.net');
 assert.equal(first.to,address);
 assert.equal(first.subject,'测试');
 assert.equal(first.text.trim(),'你好');
 const noId=await normalizeEmail(message({id:''}));
 assert.equal(noId.message_id,null);
 assert.deepEqual(noId,await normalizeEmail(message({id:'',received:'retry'})));
 const different=await normalizeEmail(message({id:'<different@example.com>'}));
 assert.notEqual(first.delivery_id,different.delivery_id);
 const html=await normalizeEmail(message({html:true,body:'<p>你好 <a href="https://example.com/x">链接</a></p>'}));
 assert.match(html.text,/你好/);
 assert.match(html.text,/https:\/\/example.com\/x/);
});
test('email admission routes only one active published Plan, deduplicates and rejects spoofed manual keys',async t=>{
 const s=fixture(t);
 const created=await s.service.create(JSON.stringify({...definition,triggers:[{type:'manual'},...definition.triggers]}));
 await s.service.publish(created.workflow_id,1);
 await handleWorkflowEmail(message(),s.env);
 await handleWorkflowEmail(message({received:'retry'}),s.env);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT * FROM runs').get() as {inputs:string;admission_key:string;created_at:number};
 assert.equal(JSON.parse(row.inputs).email.subject,'测试');
 assert.equal(JSON.parse(row.inputs).email.received_at,undefined);
 assert.equal(admittedTriggerType(definition.triggers,row.admission_key,row.created_at,null),'email');
 await assert.rejects(()=>s.service.start(created.workflow_id,{},row.admission_key),/reserved_idempotency_key/);
 await assert.rejects(()=>s.service.start(created.workflow_id,{email:{text:'fake'}}),/reserved_email_input/);
 const wrong=message({to:'other@example.com'});await handleWorkflowEmail(wrong,s.env);assert.equal(wrong.rejected.length,1);
 const conflict=message({body:'eA=='});await handleWorkflowEmail(conflict,s.env);assert.match(conflict.rejected[0]!,/Conflicting/);
 await s.service.update(created.workflow_id,1,JSON.stringify({...definition,name:'Republished'}));
 await s.service.publish(created.workflow_id,2);
 await handleWorkflowEmail(message({received:'after publish'}),s.env);
 assert.equal(s.dispatches,1);
 const second=await s.service.create(JSON.stringify({...definition,name:'Duplicate route'}));
 await s.service.publish(second.workflow_id,1);
 const ambiguous=message({id:'<new@example.com>'});await handleWorkflowEmail(ambiguous,s.env);
 assert.match(ambiguous.rejected[0]!,/Ambiguous/);assert.equal(s.dispatches,1);
 await s.service.pause(second.workflow_id);
 await s.service.pause(created.workflow_id);
 const paused=message();await handleWorkflowEmail(paused,s.env);assert.equal(paused.rejected.length,1);
});
test('email final admission guard validates the actual trigger and SMTP recipient',async t=>{
 const s=fixture(t),second='reports@example.com';
 const created=await s.service.create(JSON.stringify({...definition,triggers:[
  {type:'email',id:'alerts',address},{type:'email',id:'reports',address:second},
 ]}));await s.service.publish(created.workflow_id,1);
 await handleWorkflowEmail(message({to:second}),s.env);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT trigger_context,inputs FROM runs').get() as {trigger_context:string;inputs:string};
 assert.equal(JSON.parse(row.trigger_context).source_id,'reports');
 assert.equal(JSON.parse(row.inputs).email.to,second);
});
test('temporary database failure is not acknowledged or permanently rejected; retry admits once',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));await s.service.publish(created.workflow_id,1);
 s.failAdmission=true;const first=message();await assert.rejects(()=>handleWorkflowEmail(first,s.env),/temporary/);
 assert.equal(first.rejected.length,0);assert.equal(s.dispatches,0);
 s.failAdmission=false;await handleWorkflowEmail(message(),s.env);assert.equal(s.dispatches,1);
});

test('native start failure after durable admission requests redelivery and recovers the original Run',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));
 await s.service.publish(created.workflow_id,1);
 s.failCreate=true;
 const first=message();
 await assert.rejects(()=>handleWorkflowEmail(first,s.env),/workflow_email_start_unconfirmed/);
 assert.equal(first.rejected.length,0);assert.equal(s.dispatches,0);
 const row=s.db.prepare('SELECT id,start_state FROM runs').get() as {id:string;start_state:string};
 assert.equal(row.start_state,'start_unknown');
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
 s.failCreate=false;
 await handleWorkflowEmail(message({received:'retry'}),s.env);
 await handleWorkflowEmail(message({received:'second retry'}),s.env);
 assert.equal(s.dispatches,1);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
 assert.equal(s.db.prepare('SELECT start_state FROM runs WHERE id=?').get(row.id)?.start_state,'started');
 assert.ok(s.attempts.every(id=>id===row.id));
});
test('delayed redelivery beyond start recovery window cannot acknowledge a never-started Run',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));
 await s.service.publish(created.workflow_id,1);
 s.failCreate=true;
 await assert.rejects(()=>handleWorkflowEmail(message(),s.env),/workflow_email_start_unconfirmed/);
 s.db.prepare('UPDATE runs SET created_at=?').run(Date.now()-11*60_000);
 const attempts=s.attempts.length;
 s.failCreate=false;
 const retry=message({received:'late retry'});
 await assert.rejects(()=>handleWorkflowEmail(retry,s.env),/workflow_email_start_unconfirmed/);
 assert.equal(retry.rejected.length,0);
 assert.equal(s.attempts.length,attempts);assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT outcome FROM runs').get()?.outcome,'indeterminate');
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
});
test('lost native start ACK is reconciled without creating a second physical instance',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));
 await s.service.publish(created.workflow_id,1);
 s.loseAck=true;s.failLookup=true;
 await assert.rejects(()=>handleWorkflowEmail(message(),s.env),/workflow_email_start_unconfirmed/);
 assert.equal(s.dispatches,1);assert.equal(s.attempts.length,1);
 s.failLookup=false;
 await handleWorkflowEmail(message({received:'retry'}),s.env);
 await handleWorkflowEmail(message({received:'second retry'}),s.env);
 assert.equal(s.dispatches,1);assert.equal(s.attempts.length,1);
 assert.equal(s.db.prepare('SELECT start_state FROM runs').get()?.start_state,'started');
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
});

test('durable terminal outcome confirms delivery even when native start ACK is unavailable',async t=>{
 for(const outcome of ['succeeded','failed','cancelled']){
   const s=fixture(t);const created=await s.service.create(JSON.stringify({...definition,name:'Terminal '+outcome}));
   await s.service.publish(created.workflow_id,1);
   s.loseAck=true;s.failLookup=true;
   await assert.rejects(()=>handleWorkflowEmail(message(),s.env),/workflow_email_start_unconfirmed/);
   s.db.prepare('UPDATE runs SET outcome=?').run(outcome);
   const retry=message({received:'terminal retry'});
   await handleWorkflowEmail(retry,s.env);
   assert.equal(retry.rejected.length,0);
   assert.equal(s.dispatches,1);assert.equal(s.attempts.length,1);
   assert.equal(s.db.prepare('SELECT outcome FROM runs').get()?.outcome,outcome);
 }
});
