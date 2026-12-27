import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {registerHooks} from 'node:module';
import {readFileSync,readdirSync} from 'node:fs';
import {compilePublicPlan} from '../src/plan-compiler.ts';
import {WorkflowService,type Env} from '../src/store.ts';
import {cloudflareActionManifest} from '../src/cloudflare-action-contract.ts';
import {deliverPendingFailureNotifications,recordMissedCrons,recordUnconfirmedRunStart} from '../src/failure-notification.ts';
import {admitScheduledCron} from '../src/scheduled.ts';

const definition={version:1,triggers:[{type:'manual' as const}],name:'Unattended task',steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]};
const id='11111111-1111-4111-8111-111111111111';
const deployment='33333333-3333-4333-8333-333333333333';

test('failure notification is opt-in and does not change the ordinary DAG or legacy digest',async()=>{
 const old=await compilePublicPlan(definition);
 const disabled=await compilePublicPlan({...definition,failure_notification:false});
 const enabled=await compilePublicPlan({...definition,failure_notification:true});
 assert.equal(disabled.digest,old.digest);
 assert.deepEqual(disabled.plan,old.plan);
 assert.equal(enabled.plan.failure_notification,true);
 assert.deepEqual(enabled.plan.steps,old.plan.steps);
 assert.notEqual(enabled.digest,old.digest);
 for(const value of [null,1,'bark',{channel:'bark'}])
  await assert.rejects(()=>compilePublicPlan({...definition,failure_notification:value}),/invalid_failure_notification/);
});

test('only an exact explicit Bark grant can publish failure notifications; validation never sends',async t=>{
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 for(const migration of ['0001_s1.sql','0014_workflow_deletion.sql','0025_trigger_context.sql'])
  sqlite.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 const db={
  prepare(sql:string){
   let args:unknown[]=[];
   return {bind(...values:unknown[]){args=values;return this;},
    async first<T>(){return (sqlite.prepare(sql).get(...args as any[])??null) as T|null;},
    async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as any[]).changes)}};},
    async all<T>(){return {results:sqlite.prepare(sql).all(...args as any[]) as T[]};}};
  },
  async batch(stmts:Array<{run:()=>Promise<{meta:{changes:number}}>}>){
   sqlite.exec('BEGIN');try{const result=[];for(const stmt of stmts)result.push(await stmt.run());
    sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}
  }
 } as unknown as Env['DB'];
 const manifest=await cloudflareActionManifest('bark');
 let sent=0,active=deployment;
 const provider={getContract:async()=>({deployment_id:active,contract_digest:manifest.contract_digest}),
  execute:async()=>{sent++;throw Error('unexpected external send');}};
 const service=new WorkflowService({DB:db,ACTIONS:provider} as unknown as Env);
 const draft=JSON.stringify({...definition,failure_notification:true});
 sqlite.prepare("INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at) VALUES(?,?,?,1,'draft',1,1)")
  .run(id,definition.name,draft);
 const validation=await service.validateDefinition(draft);
 const grant={executor:'cloudflare' as const,provider:'bark',action_id:manifest.action,contract_digest:manifest.contract_digest,deployment_id:deployment};
 assert.equal(validation.valid,true);
 assert.ok("required_action_approvals" in validation);
 assert.ok("failure_notification" in validation);
 assert.deepEqual(validation.required_action_approvals,[grant]);
 assert.deepEqual(validation.failure_notification,{provider:'bark',effect:'send_to_configured_owner_only'});
 await assert.rejects(()=>service.publishReviewed(id,1),/cloudflare_action_explicit_authorization_required/);
 active='44444444-4444-4444-8444-444444444444';
 await assert.rejects(()=>service.publishReviewed(id,1,{approved_actions:[grant]}),/cloudflare_action_explicit_authorization_required/);
 const approved={...grant,deployment_id:active};
 const published=await service.publishReviewed(id,1,{approved_actions:[approved]});
 const row=sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id) as {plan:string};
 const plan=JSON.parse(row.plan);
 assert.equal(plan.failure_notification,true);
 assert.equal(plan.cloudflare_execution_approved,true);
 assert.equal(plan.cloudflare_action_approvals[0].deployment_id,active);
 assert.deepEqual(plan.steps,(await compilePublicPlan(definition)).plan.steps);
 assert.equal(sent,0);
});

async function runtime(t:test.TestContext){
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
  sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
 const db={
  prepare(sql:string){let args:any[]=[];return {
   bind(...values:any[]){args=values;return this;},
   async first(){return sqlite.prepare(sql).get(...args)??null;},
   async all(){return {results:sqlite.prepare(sql).all(...args)};},
   async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};}};},
  async batch(stmts:Array<{run:()=>Promise<unknown>}>){return Promise.all(stmts.map(s=>s.run()));}
 } as unknown as Env['DB'];
 const manifest=await cloudflareActionManifest('bark');
 const messages:any[]=[];
 let mode='accepted';
 const provider={getContract:async()=>({deployment_id:deployment,contract_digest:manifest.contract_digest}),
  execute:async(_action:string,input:any)=>{messages.push(input);
   if(mode==='throw')throw Error('lost acknowledgement');
   return {status:mode,input_digest:input.input_digest};}};
 const env={DB:db,ACTIONS:provider,WORKFLOW:{async create(){},async get(){return {async status(){return {status:'running'};}};}}} as unknown as Env;
 const service=new WorkflowService(env);
 const wf=await service.create(JSON.stringify({...definition,failure_notification:true,triggers:[{type:'cron',schedule:'* * * * *'},{type:'manual'}]}));
 const grant={executor:'cloudflare' as const,provider:'bark',action_id:manifest.action,contract_digest:manifest.contract_digest,deployment_id:deployment};
 const published=await service.publishReviewed(wf.workflow_id,1,{approved_actions:[grant]});
 const run=(key:string|null=null)=>{
  const rid=crypto.randomUUID();
  sqlite.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at,admission_key) VALUES(?,?,?,?,?,'{}','started','running',?,?,?)").run(rid,wf.workflow_id,published.published_version_id,rid,rid,Date.now(),Date.now(),key);
  return rid;
 };
 const finish=(rid:string,outcome:string)=>sqlite.prepare("UPDATE runs SET outcome=?,updated_at=? WHERE id=?").run(outcome,Date.now(),rid);
 const notices=()=>sqlite.prepare('SELECT * FROM workflow_failure_notifications ORDER BY occurred_at,id').all();
 return {sqlite,db,env,service,wf,published,messages,run,finish,notices,mode:(value:string)=>{mode=value;}};
}
test('terminal facts enqueue once; success and cancellation do not notify; ACK loss is never replayed',async t=>{
 const s=await runtime(t);
 const failed=s.run(),unknown=s.run(),success=s.run(),cancel=s.run();
 s.finish(failed,'failed');s.finish(failed,'failed');s.finish(success,'succeeded');s.finish(cancel,'cancelled');
 assert.equal(s.notices().length,1);
 await Promise.all([deliverPendingFailureNotifications(s.env,1),deliverPendingFailureNotifications(s.env,1)]);
 assert.equal(s.messages.length,1);
 assert.equal(s.notices()[0].status,'accepted');
 assert.match(s.messages[0].notification.title,/Unattended task.*Run failed/);
 s.mode('throw');s.finish(unknown,'indeterminate');
 await deliverPendingFailureNotifications(s.env,2);
 await deliverPendingFailureNotifications(s.env,2);
 assert.equal(s.messages.length,2);
 assert.equal(s.notices().find(n=>n.run_id===unknown)?.status,'unknown');
 assert.equal(s.sqlite.prepare('SELECT outcome FROM runs WHERE id=?').get(unknown)?.outcome,'indeterminate');
});
test('missed Cron receipt deduplicates and excludes paused, replaced or admitted schedules',async t=>{
 const s=await runtime(t);
 const event={workflow_id:s.wf.workflow_id,version_id:s.published.published_version_id,admission_key:'cron-test',outcome:'not_started' as const,error_code:'run_capacity_exceeded',occurred_at:Date.now()};
 await recordMissedCrons(s.db,[event,event]);
 await recordMissedCrons(s.db,[{...event,version_id:'different',admission_key:'cron-replaced'}]);
 s.run('cron-admitted');
 await recordMissedCrons(s.db,[{...event,admission_key:'cron-admitted'}]);
 s.sqlite.prepare("UPDATE workflows SET state='paused' WHERE id=?").run(s.wf.workflow_id);
 await recordMissedCrons(s.db,[{...event,admission_key:'cron-paused'}]);
 assert.equal(s.notices().length,1);
 assert.equal(s.notices()[0].run_id,null);
 s.mode('rejected');await deliverPendingFailureNotifications(s.env,2);
 assert.equal(s.notices()[0].status,'rejected');
 assert.equal(s.messages.length,1);
});
test('unconfirmed Cron start preserves queued business state and shares terminal identity',async t=>{
 const s=await runtime(t);
 const rid=s.run('cron-stale');
 s.sqlite.prepare("UPDATE runs SET outcome='queued',start_state='start_unknown',created_at=1 WHERE id=?").run(rid);
 await recordUnconfirmedRunStart(s.db,rid,2,3);
 assert.equal(s.notices()[0].outcome,'indeterminate');
 assert.equal(s.sqlite.prepare('SELECT outcome FROM runs WHERE id=?').get(rid)?.outcome,'queued');
 s.finish(rid,'failed');
 assert.equal(s.notices().length,1);
});
test('actual Cron admission at capacity records a notification without a synthetic Run',async t=>{
 const s=await runtime(t);
 for(let i=0;i<8;i++)s.run();
 const minute=Math.floor(Date.now()/60000)*60000;
 const first=await admitScheduledCron(s.env,minute);
 assert.equal(first.capacity_skipped,1);
 await admitScheduledCron(s.env,minute);
 assert.equal(s.notices().length,1);
 assert.equal(s.notices()[0].run_id,null);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM runs').get()?.n,8);
 await deliverPendingFailureNotifications(s.env,2);
 assert.equal(s.notices()[0].status,'accepted');
 assert.match(s.messages[0].notification.body,/No free Workflow run slot/);
 assert.equal((await s.service.get(s.wf.workflow_id,5)).recent_failure_notifications?.length,1);
});

test('persisted native terminal evidence automatically settles unknown outcomes; complete waits for its existing confirmation window',async t=>{
 const s=await runtime(t);
 const errored=s.run(),complete=s.run(),terminated=s.run(),active=s.run();
 const save=s.sqlite.prepare('UPDATE runs SET execution_terminal_proof=? WHERE id=?');
 for(const [id,status] of [[errored,'errored'],[complete,'complete'],[terminated,'terminated']])
  save.run(JSON.stringify({instance_id:id,status,observed_at:Date.now()}),id);
 await s.service.reconcileFailureNotificationRuns(8);
 const row=(id:string)=>s.sqlite.prepare('SELECT outcome,error_code,native_complete_seen_at FROM runs WHERE id=?').get(id)!;
 assert.equal(row(errored).error_code,'orchestration_errored');
 assert.equal(row(terminated).error_code,'orchestration_terminated');
 assert.equal(row(complete).outcome,'running');
 assert.ok(row(complete).native_complete_seen_at);
 assert.equal(row(active).outcome,'running');
 s.sqlite.prepare('UPDATE runs SET native_complete_seen_at=? WHERE id=?').run(Date.now()-11*60_000,complete);
 await s.service.reconcileFailureNotificationRuns(8);
 assert.equal(row(complete).error_code,'outcome_unconfirmed');
 assert.equal(s.notices().length,3);
 await s.service.reconcileFailureNotificationRuns(8);
 await deliverPendingFailureNotifications(s.env,3);
 assert.equal(s.messages.length,3);
 assert.ok(s.messages.every(m=>m.notification.title.includes('Outcome unknown')));
});

test('stale Cron start recovery records unknown without redispatch; positive absence settles the original Run',async t=>{
 const s=await runtime(t);
 const unknown=s.run('cron-unknown'),missing=s.run('cron-missing'),found=s.run('cron-found');
 s.sqlite.prepare("UPDATE runs SET outcome='queued',start_state='start_unknown',created_at=?").run(Date.now()-11*60_000);
 let creates=0;
 s.env.WORKFLOW.create=async()=>{creates++;};
 s.env.WORKFLOW.get=async(id)=>{
  if(id===unknown)throw Error('temporary network error');
  if(id===missing)throw Error('instance.not_found');
  return {status:async()=>({status:'running'})};
 };
 await s.service.reconcileFailureNotificationRuns(8);
 assert.equal(creates,0);
 const row=(id:string)=>s.sqlite.prepare('SELECT outcome,start_state,error_code FROM runs WHERE id=?').get(id)!;
 assert.equal(row(unknown).outcome,'queued');
 assert.equal(row(missing).outcome,'indeterminate');
 assert.equal(row(missing).error_code,'start_unconfirmed');
 assert.equal(row(found).start_state,'started');
 assert.equal(s.notices().length,2);
 await s.service.reconcileFailureNotificationRuns(8);
 assert.equal(s.notices().length,2);
});

test('v28 upgrade preserves historical Runs and does not enqueue old failures',async t=>{
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 const dir=new URL('../migrations/',import.meta.url);
 for(const file of readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)&&!f.startsWith('0029')).sort())
  sqlite.exec(readFileSync(new URL(file,dir),'utf8'));
 sqlite.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','old','{}',1,1); INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','digest','{}',1); INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at) VALUES('old','wf','v','old','digest','{}','started','failed',1,2),('current','wf','v','current','digest','{}','started','running',1,2)");
 const old=sqlite.prepare('SELECT * FROM runs ORDER BY id').all();
 sqlite.exec(readFileSync(new URL('0029_failure_notifications.sql',dir),'utf8'));
 assert.deepEqual(sqlite.prepare('SELECT * FROM runs ORDER BY id').all(),old);
 sqlite.exec("UPDATE runs SET outcome='failed' WHERE id='current'");
 assert.equal(sqlite.prepare('SELECT count(*) AS n FROM workflow_failure_notifications').get()?.n,0);
});

test('observed Cron admission failures retain a receipt batch at the Free D1 query ceiling',async t=>{
 const s=await runtime(t);
 const {ScheduledD1QueryBudget}=await import('../src/scheduled-d1-budget.ts');
 const plan=JSON.parse(String(s.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(s.published.published_version_id)?.plan));
 // Multiple due sources share a bounded admission budget. They have no
 // available Run capacity, and must not lose the later observed failures.
 plan.triggers=Array.from({length:5},(_,i)=>({type:'cron',id:'source'+i,schedule:'* * * * *'}));
 s.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),s.published.published_version_id);
 for(let i=0;i<8;i++)s.run();
 const budget=new ScheduledD1QueryBudget();
 const env={...s.env,DB:budget.wrap(s.db)};
 const minute=Math.floor(Date.now()/60_000)*60_000;
 const result=await admitScheduledCron(env,minute,budget);
 assert.equal(result.due,5);
 assert.equal(result.capacity_skipped+result.failed,5);
 assert.equal(s.notices().length,5);
 assert.equal(budget.used,50);
 assert.equal(budget.remaining,0);
 assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM runs').get()?.n,8);
});

async function scheduledWorker(){
 const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint {} export class WorkerEntrypoint {}',shortCircuit:true};
  return next(specifier,context);
 }});
 try{return (await import('../src/index.ts')).default;}finally{hook.deregister();}
}

test('actual minute ticks send pending failures despite continuously saturated admissions and respect the query ceiling',async t=>{
 const s=await runtime(t);
 const worker=await scheduledWorker();
 const plan=JSON.parse(String(s.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(s.published.published_version_id)?.plan));
 plan.triggers=Array.from({length:5},(_,i)=>({type:'cron',id:'source'+i,schedule:'* * * * *'}));
 s.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),s.published.published_version_id);
 const running=Array.from({length:8},()=>s.run());
 const native=s.env.DB;
 let queries=0,inBatch=false,creates=0,admissionReads=0;
 s.env.WORKFLOW.create=async()=>{creates++;};
 s.env.DB={
  prepare(sql:string){
   if(sql.includes("w.state='active' AND w.deleted_at IS NULL AND w.id>?"))admissionReads++;
   let stmt=native.prepare(sql);
   return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},
    async first<T>(){queries++;return stmt.first<T>();},async all<T>(){queries++;return stmt.all<T>();},
    async run(){if(!inBatch)queries++;return stmt.run();}};
  },
  async batch(items:any[]){queries++;inBatch=true;try{return await native.batch(items);}finally{inBatch=false;}}
 } as unknown as Env['DB'];
 const minute=Math.floor(Date.now()/3600000)*3600000+60000;
 const oldest={workflow_id:s.wf.workflow_id,version_id:s.published.published_version_id,admission_key:'cron-oldest',outcome:'not_started' as const,error_code:'run_capacity_exceeded',occurred_at:minute-60000};
 await recordMissedCrons(s.db,[oldest]);
 for(let i=0;i<3;i++){
  queries=0;const before=s.messages.length;
  await worker.scheduled({scheduledTime:minute+i*60000} as ScheduledController,s.env);
  assert.ok(s.messages.length>before,'pending notices must make progress during each saturated tick');
  assert.ok(queries<=50,'Free D1 ceiling: '+queries);
  assert.equal(s.notices().length,1+5*(i+1),'each observed due trigger retains a receipt');
  assert.equal(s.sqlite.prepare('SELECT count(*) AS n FROM runs').get()?.n,8);
  assert.equal(admissionReads,i+1,'ordinary Cron admission still runs');
 }
 assert.equal(s.notices()[0].status,'accepted','oldest pending failure reaches the provider first');
 assert.equal(creates,0);
 assert.equal(new Set(s.messages.map(m=>m.invocation_id)).size,s.messages.length);
 // Restore capacity and switch to one due source. Ordinary admission is still
 // usable while a notification backlog exists.
 s.finish(running[0],'succeeded');
 plan.triggers=[{type:'cron',schedule:'* * * * *'}];
 s.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),s.published.published_version_id);
 queries=0;await worker.scheduled({scheduledTime:minute+3*60000} as ScheduledController,s.env);
 assert.equal(creates,1);assert.ok(queries<=50);
});

test('actual scheduled recovery covers non-Cron start uncertainty without creating or replaying business work',async t=>{
 const s=await runtime(t);
 const worker=await scheduledWorker();
 const manual=s.run(),email=s.run('email-test'),webhook=s.run('webhook-test'),github=s.run('github-event-test'),fresh=s.run('manual-fresh');
 const disabled=await s.service.create(JSON.stringify(definition));
 const pub=await s.service.publish(disabled.workflow_id,1);
 const off=s.run('disabled');
 s.sqlite.prepare('UPDATE runs SET workflow_id=?,version_id=? WHERE id=?').run(disabled.workflow_id,pub.published_version_id,off);
 const old=Date.now()-11*60_000;
 s.sqlite.prepare("UPDATE runs SET outcome='queued',start_state='start_unknown',created_at=?,updated_at=? WHERE id!=?").run(old,old,fresh);
 s.sqlite.prepare("UPDATE runs SET outcome='queued',start_state='reserved' WHERE id=?").run(fresh);
 await s.service.pause(s.wf.workflow_id); // Existing admissions remain valid.
 let creates=0;const observed:string[]=[];
 s.env.WORKFLOW.create=async()=>{creates++;};
 s.env.WORKFLOW.get=async(id)=>{
  observed.push(id);
  if(id===manual||id===github)throw Error('instance.not_found');
  if(id===email)throw Error('temporarily unavailable');
  return {status:async()=>({status:'running'})};
 };
 const minute=Math.floor(Date.now()/3600000)*3600000+60000;
 for(let i=0;i<6;i++)await worker.scheduled({scheduledTime:minute+i*60000} as ScheduledController,s.env);
 const row=(id:string)=>s.sqlite.prepare('SELECT outcome,start_state,error_code FROM runs WHERE id=?').get(id)!;
 assert.equal(row(manual).outcome,'indeterminate');
 assert.equal(row(github).error_code,'start_unconfirmed');
 assert.equal(row(webhook).start_state,'started');
 assert.equal(row(email).outcome,'queued','unavailable lookup is not proof of failed business');
 assert.equal(row(off).start_state,'start_unknown','opt-out does not add background recovery');
 assert.equal(row(fresh).start_state,'reserved','confirmation window still applies');
 assert.deepEqual(new Set(observed),new Set([manual,email,webhook,github]));
 assert.equal(creates,0);
 assert.equal(s.notices().length,3);
 assert.ok(s.notices().every(n=>n.status==='accepted'&&n.id==='run:'+n.run_id));
 assert.equal(s.messages.length,3);
 s.finish(email,'failed');
 await worker.scheduled({scheduledTime:minute+6*60000} as ScheduledController,s.env);
 assert.equal(s.notices().length,3,'late terminal outcome shares the existing start-unknown notification identity');
 assert.equal(s.messages.length,3);
});

test('Bark rename does not replay an old notification with an unknown outcome',async t=>{
 const s=await runtime(t);
 const rid=s.run();
 s.mode('throw');s.finish(rid,'indeterminate');
 await deliverPendingFailureNotifications(s.env,1);
 const before=s.notices();
 assert.equal(before[0].status,'unknown');
 assert.equal(s.messages.length,1);
 const {plan}=s.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(s.published.published_version_id) as {plan:string};
 // Seed the exact old identity without rewriting historical receipt evidence.
 const old=JSON.parse(plan);
 old.cloudflare_action_approvals[0].action='bark.send_notification';
 s.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(old),s.published.published_version_id);
 await deliverPendingFailureNotifications(s.env,1);
 await s.service.reconcileFailureNotificationRuns(1);
 assert.equal(s.messages.length,1);
 assert.deepEqual(s.notices(),before);
 await assert.rejects(s.service.start(s.wf.workflow_id,{}),/bark_action_retired/);
});

test('a frozen Action gate preserves unsent failure notifications without Provider calls',async t=>{
 const s=await runtime(t);
 const rid=s.run();s.finish(rid,'failed');
 const before=s.notices(),get=s.env.ACTIONS!.getContract;
 let lookups=0;
 s.env.ACTIONS!.getContract=async(...args)=>{lookups++;return get(...args);};
 s.sqlite.exec("UPDATE cloudflare_action_gate SET state='frozen' WHERE id=1");
 await deliverPendingFailureNotifications(s.env,1);
 assert.deepEqual(s.notices(),before);
 assert.equal(lookups,0);assert.equal(s.messages.length,0);
 s.sqlite.exec("UPDATE cloudflare_action_gate SET state='open' WHERE id=1");
 await deliverPendingFailureNotifications(s.env,1);
 assert.equal(s.notices()[0].status,'accepted');
 assert.equal(s.messages.length,1);
});

test('freeze during Provider preflight cannot reserve or settle a pending failure notification',async t=>{
 for(const mode of ['matches','mismatch','throws']){
  await t.test(mode,async t=>{
   const s=await runtime(t);
   const rid=s.run();s.finish(rid,'failed');
   const before=s.notices(),get=s.env.ACTIONS!.getContract;
   s.env.ACTIONS!.getContract=async(...args)=>{
    s.sqlite.exec("UPDATE cloudflare_action_gate SET state='frozen' WHERE id=1");
    if(mode==='throws')throw Error('unexpected Provider identity');
    const current=await get(...args);
    return mode==='matches'?current:{...current,contract_digest:'0'.repeat(64)};
   };
   await deliverPendingFailureNotifications(s.env,1);
   assert.deepEqual(s.notices(),before);
   assert.equal(s.messages.length,0);
  });
 }
});

test('a reopened gate cannot use preflight from before the cutover or adopt another Bark identity',async t=>{
 const s=await runtime(t);
 const rid=s.run();s.finish(rid,'failed');
 const before=s.notices(),get=s.env.ACTIONS!.getContract;
 s.env.ACTIONS!.getContract=async(...args)=>{
  // Simulate freeze and a full re-open while the former Provider read was pending.
  s.sqlite.exec("UPDATE cloudflare_action_gate SET state='open',changed_at=2 WHERE id=1");
  return {...await get(...args),contract_digest:'0'.repeat(64)};
 };
 await deliverPendingFailureNotifications(s.env,1);
 assert.deepEqual(s.notices(),before);
 assert.equal(s.messages.length,0);
 s.env.ACTIONS!.getContract=get;
 const {plan}=s.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
  .get(s.published.published_version_id) as {plan:string};
 const other=JSON.parse(plan);
 const grant=other.cloudflare_action_approvals[0];
 grant.action=grant.action==='bark.send'?'bark.send_notification':'bark.send';
 s.sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(other),s.published.published_version_id);
 await deliverPendingFailureNotifications(s.env,1);
 assert.equal(s.notices()[0].status,'not_sent');
 assert.equal(s.notices()[0].receipt_code,'failure_notification_approval_required');
 assert.equal(s.messages.length,0);
});
