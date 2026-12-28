import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {registerHooks} from 'node:module';
import type {WorkflowEvent,WorkflowStep} from 'cloudflare:workers';
import {handleWorkflowEmail,normalizeEmail} from '../src/email.ts';
import {handleWorkflowWebhook} from '../src/webhook.ts';
import {createHash} from 'node:crypto';
import {compilePlan,compilePublicPlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {WorkflowService,type Env} from '../src/store.ts';
import {admittedTriggerType} from '../src/cron.ts';

const hook=registerHooks({resolve(specifier,context,next){
 if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint { constructor(ctx,env){this.env=env;} }',shortCircuit:true};
 return next(specifier,context);
}});
const {WorkflowOrchestrator}=await import('../src/runner.ts');
hook.deregister();

const domain='example.com',address='workflow+alerts@example.com';
const definition={version:1,name:'Email fixture',triggers:[{type:'email',alias:'alerts'}],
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
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
   db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 let dispatches=0,failAdmission=false,failCreate=false,loseAck=false,failLookup=false;
 let beforeAdmission:(()=>Promise<void>)|undefined;
 const attempts:string[]=[],instances=new Set<string>();
 const env={WORKFLOW_EMAIL_DOMAIN:domain,DB:{prepare(sql:string){let args:any[]=[];return {
   bind(...v:any[]){args=v;return this;},
   async first(){return db.prepare(sql).get(...args)??null;},
   async all(){return {results:db.prepare(sql).all(...args)};},
   async run(){if(sql.startsWith('INSERT OR IGNORE INTO runs')){
       if(failAdmission)throw Error('temporary');
       if(beforeAdmission){const callback=beforeAdmission;beforeAdmission=undefined;await callback();}
     }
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
 const service=new WorkflowService(env);
 async function publish(id:string,revision:number){
   const checked=await service.validate(id,revision);
   assert.equal(checked.valid,true,JSON.stringify(checked));
   if(!('digest' in checked)||typeof checked.digest!=='string')throw Error('missing validated digest');
   return service.publishReviewed(id,revision,{expected_digest:checked.digest});
 }
 async function seedHistorical(source:unknown){
   const {plan,digest}=await compilePlan(source);
   const workflow_id=crypto.randomUUID(),version=crypto.randomUUID(),t=Date.now();
   db.prepare("INSERT INTO workflows(id,name,draft,draft_revision,active_version_id,state,created_at,updated_at) VALUES(?,?,?,1,?,'active',?,?)").run(workflow_id,plan.name,JSON.stringify(source),version,t,t);
   db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,?)').run(version,workflow_id,digest,JSON.stringify(plan),t);
   return {workflow_id,published_version_id:version};
 }
 async function run(run_id:string){
   await new WorkflowOrchestrator({} as ExecutionContext,env).run({payload:{run_id}} as WorkflowEvent<{run_id:string}>,
    {do:async(_name:string,_options:unknown,callback:()=>Promise<unknown>)=>callback()} as unknown as WorkflowStep);
 }
 return {db,env,service,publish,seedHistorical,run,get dispatches(){return dispatches;},
   set beforeAdmission(callback:(()=>Promise<void>)|undefined){beforeAdmission=callback;},
   set failAdmission(v:boolean){failAdmission=v;},
   set failCreate(v:boolean){failCreate=v;},set loseAck(v:boolean){loseAck=v;},
   set failLookup(v:boolean){failLookup=v;},attempts,instances};
}
test('compiler declares exact normalized recipient and reserves email input',async()=>{
 const compile=(input:unknown)=>compilePublicPlan(input,{},{receivingDomain:domain});
 const {plan}=await compile(definition);
 assert.deepEqual(plan.triggers,[{type:'email',alias:'alerts',address}]);
 for(const invalid of ['*','Alerts','a@example.com,other@example.com','a@b']) {
   await assert.rejects(()=>compile({...definition,triggers:[{type:'email',alias:invalid}]}),PlanError);
 }
 await assert.rejects(()=>compile({...definition,parameters:{count:{type:'integer',required:true}}}),/email_required_parameters/);
 await assert.rejects(()=>compile({...definition,parameters:{email:{type:'string'}}}),/invalid_parameter_name/);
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
 await s.publish(created.workflow_id,1);
 await handleWorkflowEmail(message(),s.env);
 await handleWorkflowEmail(message({received:'retry'}),s.env);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT * FROM runs').get() as {inputs:string;admission_key:string;created_at:number};
 assert.equal(JSON.parse(row.inputs).email.subject,'测试');
 assert.equal(JSON.parse(row.inputs).email.received_at,undefined);
 assert.equal(admittedTriggerType([{type:'email'}],row.admission_key,row.created_at,null),'email');
 await assert.rejects(()=>s.service.start(created.workflow_id,{},row.admission_key),/reserved_idempotency_key/);
 await assert.rejects(()=>s.service.start(created.workflow_id,{email:{text:'fake'}}),/reserved_email_input/);
 const wrong=message({to:'other@example.com'});await handleWorkflowEmail(wrong,s.env);assert.equal(wrong.rejected.length,1);
 const conflict=message({body:'eA=='});await handleWorkflowEmail(conflict,s.env);assert.match(conflict.rejected[0]!,/Conflicting/);
 await s.service.update(created.workflow_id,1,JSON.stringify({...definition,name:'Republished'}));
 await s.publish(created.workflow_id,2);
 await handleWorkflowEmail(message({received:'after publish'}),s.env);
 assert.equal(s.dispatches,1);
 // Seed the pre-upgrade ambiguous immutable Plan; new Publish cannot create it.
 const second=await s.seedHistorical({...definition,name:'Duplicate route',triggers:[{type:'email',address}]});
 const ambiguous=message({id:'<new@example.com>'});await handleWorkflowEmail(ambiguous,s.env);
 assert.match(ambiguous.rejected[0]!,/Ambiguous/);assert.equal(s.dispatches,1);
 await s.service.pause(second.workflow_id);
 await s.service.pause(created.workflow_id);
 const paused=message();await handleWorkflowEmail(paused,s.env);assert.equal(paused.rejected.length,1);
});
test('email final admission guard validates the actual trigger and SMTP recipient',async t=>{
 const s=fixture(t),second='workflow+reports@example.com';
 const created=await s.service.create(JSON.stringify({...definition,triggers:[
  {type:'email',id:'alerts',alias:'alerts'},{type:'email',id:'reports',alias:'reports'},
 ]}));await s.publish(created.workflow_id,1);
 await handleWorkflowEmail(message({to:second}),s.env);
 assert.equal(s.dispatches,1);
 const row=s.db.prepare('SELECT trigger_context,inputs FROM runs').get() as {trigger_context:string;inputs:string};
 assert.equal(JSON.parse(row.trigger_context).source_id,'reports');
 assert.equal(JSON.parse(row.inputs).email.to,second);
});
test('temporary database failure is not acknowledged or permanently rejected; retry admits once',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));await s.publish(created.workflow_id,1);
 s.failAdmission=true;const first=message();await assert.rejects(()=>handleWorkflowEmail(first,s.env),/temporary/);
 assert.equal(first.rejected.length,0);assert.equal(s.dispatches,0);
 s.failAdmission=false;await handleWorkflowEmail(message(),s.env);assert.equal(s.dispatches,1);
});

test('native start failure after durable admission requests redelivery and recovers the original Run',async t=>{
 const s=fixture(t);const created=await s.service.create(JSON.stringify(definition));
 await s.publish(created.workflow_id,1);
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
 await s.publish(created.workflow_id,1);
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
 await s.publish(created.workflow_id,1);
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
   await s.publish(created.workflow_id,1);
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

test('historical dual-format Plan preserves delivery identity until alias-only publication',async t=>{
 const s=fixture(t),oldAddress='old-alerts@example.com';
 const legacy={...definition,triggers:[{type:'email',id:'old',address:oldAddress}]};
 const previous=await s.seedHistorical(legacy);
 const oldEnvelope={to:oldAddress,id:'<legacy@example.net>'};
 await handleWorkflowEmail(message(oldEnvelope),s.env);
 const original=s.db.prepare('SELECT id,version_id FROM runs').get() as {id:string;version_id:string};
 assert.equal(original.version_id,previous.published_version_id);
 await s.run(original.id);
 assert.equal(s.db.prepare('SELECT outcome FROM runs WHERE id=?').get(original.id)?.outcome,'succeeded');
 const transition={...legacy,triggers:[...legacy.triggers,{type:'email',id:'new',alias:'alerts'}],
  steps:[{id:'emit',uses:'result.emit',if:{eq:[{ref:'trigger.type'},'email']},
    with:{data:{source:{ref:'trigger.source_id'},recipient:{ref:'inputs.email.to'},subject:{ref:'inputs.email.subject'}}}}]};
 // Model the already-published dual-format Version, not a public authoring grant.
 const {plan,digest}=await compilePlan(transition,false,{},{receivingDomain:domain});
 const published={published_version_id:crypto.randomUUID()};
 s.db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,?)')
   .run(published.published_version_id,previous.workflow_id,digest,JSON.stringify(plan),Date.now());
 s.db.prepare('UPDATE workflows SET draft=?,draft_revision=2,active_version_id=? WHERE id=?')
   .run(JSON.stringify(transition),published.published_version_id,previous.workflow_id);
 await handleWorkflowEmail(message({...oldEnvelope,received:'retry'}),s.env);
 assert.equal(s.dispatches,1,'legacy re-delivery retains original Run across republish');
 for(const [to,source] of [[oldAddress,'old'],[address.toUpperCase(),'new']] as const){
  const mail={to,id:'<distinct-'+source+'@example.net>'};
  await handleWorkflowEmail(message(mail),s.env);
  await handleWorkflowEmail(message({...mail,received:'retry'}),s.env);
  const row=s.db.prepare("SELECT id,version_id,trigger_context,inputs FROM runs WHERE json_extract(trigger_context,'$.source_id')=? AND version_id=?").get(source,published.published_version_id) as {id:string;version_id:string;trigger_context:string;inputs:string};
  assert.equal(row.version_id,published.published_version_id);
  assert.equal(JSON.parse(row.trigger_context).source_id,source);
  assert.equal(JSON.parse(row.inputs).email.to,to.toLowerCase());
  assert.equal(JSON.parse(row.inputs).email.subject,'测试');
  await s.run(row.id);
  assert.equal(s.db.prepare('SELECT outcome FROM runs WHERE id=?').get(row.id)?.outcome,'succeeded');
  const emitted=s.db.prepare("SELECT output FROM run_steps WHERE run_id=? AND step_id='emit'").get(row.id);
  assert.deepEqual(JSON.parse(String(emitted?.output)),{source,recipient:to.toLowerCase(),subject:'测试'});
 }
 assert.equal(s.dispatches,3);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,3);

 const current={...transition,triggers:[transition.triggers[1]]};
 await s.service.update(previous.workflow_id,2,JSON.stringify(current));
 const final=await s.publish(previous.workflow_id,3);
 const retired=message({to:oldAddress,id:'<after-retire@example.net>'});
 await handleWorkflowEmail(retired,s.env);
 assert.equal(retired.rejected.length,1);
 await handleWorkflowEmail(message({id:'<after-retire-new@example.net>'}),s.env);
 assert.equal(s.dispatches,4);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs WHERE version_id=?').get(final.published_version_id)?.n,1);

 // Previously admitted Runs remain readable through the public history and result paths.
 const history=await s.service.get(previous.workflow_id,10);
 assert.ok(history.recent_runs?.some(r=>r.run_id===original.id&&r.published_version_id===previous.published_version_id&&'trigger_type' in r&&r.trigger_type==='email'));
 const historicalResult=await s.service.result(original.id);
 assert.equal(historicalResult.published_version_id,previous.published_version_id);
 assert.equal(historicalResult.status,'succeeded');

 // Domain configuration does not rewrite the immutable published address.
 s.env.WORKFLOW_EMAIL_DOMAIN='replacement.example.com';
 await handleWorkflowEmail(message({id:'<still-old-domain@example.net>'}),s.env);
 assert.equal(s.dispatches,5);
 const notPublished=message({to:'workflow+alerts@replacement.example.com',id:'<not-published@example.net>'});
 await handleWorkflowEmail(notPublished,s.env);
 assert.equal(notPublished.rejected.length,1);
 s.env.WORKFLOW_EMAIL_DOMAIN=undefined;
 await handleWorkflowEmail(message({id:'<no-domain@example.net>'}),s.env);
 assert.equal(s.dispatches,6);
});

test('mail selected before republish cannot reserve a Run for the replaced version',async t=>{
 const s=fixture(t);
 const created=await s.service.create(JSON.stringify(definition));
 const before=await s.publish(created.workflow_id,1);
 await s.service.update(created.workflow_id,1,JSON.stringify({...definition,name:'Replacement'}));
 let after:string|undefined;
 // Interrupt after route selection/version preflight, just before admission.
 s.beforeAdmission=async()=>{after=(await s.publish(created.workflow_id,2)).published_version_id;};
 const first=message();
 await assert.rejects(()=>handleWorkflowEmail(first,s.env),/published_version_changed/);
 assert.deepEqual(first.rejected,[],'SMTP may retry a transient race');
 assert.equal(s.dispatches,0);
 assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,0);
 assert.notEqual(after,before.published_version_id);
 await handleWorkflowEmail(message({received:'retry'}),s.env);
 assert.equal(s.dispatches,1);
 assert.equal(s.db.prepare('SELECT version_id FROM runs').get()?.version_id,after);
});

test('mixed email and Webhook sources preserve manual qualification, runtime filtering and receipt history',async t=>{
 const s=fixture(t),token='test-token'.padEnd(43,'0');
 const auto=[{type:'email',id:'mail',alias:'alerts'},
  {type:'webhook',id:'hook',token_sha256:createHash('sha256').update(token).digest('hex')}];
 const source={...definition,triggers:auto,steps:[{id:'emit',uses:'result.emit',
  if:{eq:[{ref:'trigger.type'},'email']},with:{data:'only-mail'}}]};
 const created=await s.service.create(JSON.stringify(source));
 const published=await s.publish(created.workflow_id,1);
 await assert.rejects(()=>s.service.start(created.workflow_id,{}),/manual/);
 const request=()=>new Request('https://fixture.example.invalid/triggers/webhook/'+created.workflow_id+'/hook',{
   method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-workflow-event-id':'synthetic-event'},
   body:'{}'});
 const first=await handleWorkflowWebhook(request(),s.env);
 assert.equal(first.status,202);
 const receipt=await first.json() as {run_id:string;published_version_id:string};
 assert.equal(receipt.published_version_id,published.published_version_id);
 assert.equal((await handleWorkflowWebhook(request(),s.env)).status,200);
 await s.run(receipt.run_id);
 assert.equal(s.db.prepare('SELECT status FROM run_steps WHERE run_id=?').get(receipt.run_id)?.status,'skipped');

 await handleWorkflowEmail(message(),s.env);
 const mail=s.db.prepare("SELECT id FROM runs WHERE json_extract(trigger_context,'$.source_id')='mail'").get() as {id:string};
 await s.run(mail.id);
 assert.equal(s.db.prepare('SELECT status FROM run_steps WHERE run_id=?').get(mail.id)?.status,'succeeded');

 await s.service.update(created.workflow_id,1,JSON.stringify({...source,triggers:[{type:'manual'},...auto]}));
 const manualVersion=await s.publish(created.workflow_id,2);
 const manual=await s.service.start(created.workflow_id,{});
 await s.run(manual.run_id);
 assert.equal(manual.published_version_id,manualVersion.published_version_id);
 assert.equal(s.db.prepare('SELECT status FROM run_steps WHERE run_id=?').get(manual.run_id)?.status,'skipped');
 assert.equal(s.dispatches,3);
 const history=await s.service.get(created.workflow_id,5);
 assert.deepEqual(new Set(history.recent_runs?.map(run=>run.run_id)),new Set([receipt.run_id,mail.id,manual.run_id]));
 assert.equal(history.recent_runs?.find(run=>run.run_id===mail.id)?.published_version_id,published.published_version_id);
 assert.ok(history.recent_runs?.every(run=>run.recorded_outcome==='succeeded'));
});
