import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {cronMatchesUtc,parseUtcCron,cronScheduledAt,admittedTriggerType,nextUtcCronAt} from '../src/cron.ts';
import {admitScheduledCron} from '../src/scheduled.ts';
import {WorkflowService, StateError, type Env} from '../src/store.ts';
import {compilePlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';

const emission=(name:string, schedule?:string)=>({
  version:1,name,triggers:schedule?[{type:'cron',schedule}]:[{type:'manual'}],
  steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}],
});

function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const file of readdirSync(new URL('../migrations/',import.meta.url)).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
    db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  let dispatches=0;
  const env={
    WORKFLOW_EMAIL_DOMAIN:'example.com',
    DB:{
      prepare(sql:string){
        let args:any[]=[];
        return {
          bind(...values:any[]){args=values;return this;},
          async first(){return db.prepare(sql).get(...args)??null;},
          async all(){return {results:db.prepare(sql).all(...args)};},
          async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
        };
      },
      async batch(items:{run:()=>Promise<unknown>}[]){
        return Promise.all(items.map(x=>x.run()));
      },
    },
    WORKFLOW:{
      async create(){dispatches++;},
      async get(){return {async status(){return {status:'running'};}};},
    },
  } as unknown as Env;
  return {db,env,service:new WorkflowService(env),get dispatches(){return dispatches;}};
}

test('five-field UTC Cron matches normal ranges, weekend, and Sunday 7 without timezone ambiguity',()=>{
  const sunday=Date.UTC(2026,9,25,9,0);
  assert.equal(new Date(sunday).getUTCDay(),0);
  assert.equal(cronMatchesUtc('0 9 * * 0',sunday),true);
  assert.equal(cronMatchesUtc('0 9 * * 7',sunday),true);
  assert.equal(cronMatchesUtc('0 9 * * 1-5',sunday),false);
  assert.equal(cronMatchesUtc('*/15 9 * 10 *',sunday),true);
  assert.equal(cronMatchesUtc('1-59/15 9 * * *',sunday),false);
  assert.equal(cronMatchesUtc('0 9 1 * 0',sunday),true,'restricted DOM/DOW uses OR');
  assert.equal(cronMatchesUtc('0 9 1 * 1',sunday),false);
  for(const bad of ['@hourly','* * * *','* * * * * *','*/0 * * * *',
    '70 * * * *','* * * * MON','* * * * ?','* * * * 9','0 0 * * L',
    '1-2-3 * * * *','1,,2 * * * *','* * * * * '])
    assert.throws(()=>parseUtcCron(bad),{message:'invalid_cron_schedule'});
});

test('next UTC Cron occurrence advances by calendar fields, preserves day semantics and is bounded',()=>{
  assert.equal(nextUtcCronAt('*/15 * * * *',Date.UTC(2026,9,25,12,7,30)),Date.UTC(2026,9,25,12,15));
  assert.equal(nextUtcCronAt('0 9 * * 1-5',Date.UTC(2026,9,23,9,0)),Date.UTC(2026,9,26,9,0),
    'the occurrence at the exact supplied instant is not returned');
  assert.equal(nextUtcCronAt('0 9 1 * 0',Date.UTC(2026,9,2,9,0)),Date.UTC(2026,9,4,9,0),
    'restricted day-of-month and day-of-week retain OR semantics');
  assert.equal(nextUtcCronAt('0 9 * * 7',Date.UTC(2026,9,24,9,0)),Date.UTC(2026,9,25,9,0),
    'Sunday 7 remains Sunday');
  assert.equal(nextUtcCronAt('0 0 29 2 *',Date.UTC(2025,2,1)),Date.UTC(2028,1,29),
    'leap-day schedules are found within the Gregorian cycle');
  assert.equal(nextUtcCronAt('0 0 31 2 *',Date.UTC(2026,0,1)),null,
    'an impossible calendar date does not invent a next occurrence');
  assert.throws(()=>nextUtcCronAt('* * * * *',Number.NaN),{message:'invalid_scheduled_time'});
});

test('compiler pins only one supported UTC Cron, rejects unapproved syntax with a safe field path',async()=>{
  const {plan,digest}=await compilePlan(emission('Timed','0 9 * * 1-5'));
  assert.deepEqual(plan.triggers?.[0],{type:'cron',schedule:'0 9 * * 1-5'});
  assert.equal((await compilePlan(emission('Timed','0 9 * * 1-5'))).digest,digest);
  const manual=await compilePlan(emission('Timed'));
  assert.deepEqual(manual.plan.triggers,[{type:'manual'}]);
  assert.notEqual(manual.digest,digest);
  for(const bad of [
    {...emission('No'),triggers:[]},
    {...emission('No'),triggers:[{type:'cron',schedule:'@daily'}]},
    {...emission('No'),triggers:[{type:'cron',schedule:'* * * * *',timezone:'Asia/Shanghai'}]},
    {...emission('No'),triggers:[{type:'cron',schedule:'* * * * *'},{type:'cron',schedule:'0 * * * *'}]},
  ]) await assert.rejects(()=>compilePlan(bad),PlanError);
  await assert.rejects(()=>compilePlan(emission('Invalid','@daily')),
    (e:unknown)=>e instanceof PlanError && e.path==='/triggers/0/schedule');
});

test('multiple same-type automatic sources require stable IDs and preserve legacy single-source digest',async()=>{
  const legacy=await compilePlan(emission('Legacy','0 9 * * *'));
  const sameLegacy=await compilePlan(emission('Legacy','0 9 * * *'));
  assert.deepEqual(legacy.plan.triggers,sameLegacy.plan.triggers);
  assert.equal(legacy.digest,sameLegacy.digest,'legacy single-source identity remains unchanged');
  const mixed=await compilePlan({...emission('Multiple'),triggers:[
    {type:'cron',schedule:'0 9 * * *',id:'morning'},
    {type:'cron',schedule:'30 9 * * *',id:'late'},
  ]});
  assert.deepEqual(mixed.plan.triggers?.map(trigger=>(trigger as {id?:string}).id),['morning','late']);
  await assert.rejects(()=>compilePlan({...emission('Ambiguous'),triggers:[
    {type:'cron',schedule:'0 9 * * *'},
    {type:'cron',schedule:'30 9 * * *'},
  ]}),/trigger_id_required/);
  await assert.rejects(()=>compilePlan({...emission('Duplicate'),triggers:[
    {type:'cron',schedule:'0 9 * * *',id:'same'},
    {type:'cron',schedule:'30 9 * * *',id:'same'},
  ]}),/duplicate_trigger_id/);
});

test('scheduled admission is version-pinned, minute-idempotent, and uses the existing Run quota',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(emission('Timed','* * * * *')));
  const pub=await s.service.publish(wf.workflow_id,1);
  const minute=Date.UTC(2026,9,25,12,30);
  await assert.rejects(()=>s.service.start(wf.workflow_id,{},'cron-manual'),
    (error:unknown)=>error instanceof StateError&&error.code==='reserved_idempotency_key');
  const first=await admitScheduledCron(s.env,minute);
  assert.deepEqual({due:first.due,started:first.started,replayed:first.replayed},{due:1,started:1,replayed:0});
  assert.equal(s.dispatches,1);
  const prior=await admitScheduledCron(s.env,minute);
  assert.equal(prior.replayed,1);
  assert.equal(s.dispatches,1,'duplicate controller delivery must not redispatch');
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
  const key=s.db.prepare('SELECT admission_key AS k, version_id AS v FROM runs LIMIT 1').get() as {k:string;v:string};
  assert.match(key.k,/^cron-[a-z0-9]+$/);
  assert.equal(key.v,pub.published_version_id);

  await s.service.pause(wf.workflow_id);
  const paused=await admitScheduledCron(s.env,minute+60000);
  assert.equal(paused.due,0);
  await s.service.resume(wf.workflow_id);
  const resumed=await admitScheduledCron(s.env,minute+60000);
  assert.equal(resumed.started,1);
  assert.equal(s.dispatches,2);

  await s.service.update(wf.workflow_id,1,JSON.stringify(emission('New UTC timer','0 9 * * *')));
  const publishedNew=await s.service.publish(wf.workflow_id,2);
  assert.notEqual(publishedNew.published_version_id,pub.published_version_id);
  await assert.rejects(
    ()=>s.service.start(wf.workflow_id,{},'cron-stale-version',pub.published_version_id),
    (error:unknown)=>error instanceof StateError&&error.code==='published_version_changed');
  assert.equal((await admitScheduledCron(s.env,minute+120000)).due,0);
  assert.equal(s.dispatches,2);

  // Existing manual admission consumes the same eight slots; no hidden queue.
  const manual=await s.service.create(JSON.stringify(emission('Manual')));
  await s.service.publish(manual.workflow_id,1);
  for(let i=0;i<6;i++)await s.service.start(manual.workflow_id,{},'fill-'+i);
  assert.equal(s.db.prepare("SELECT count(*) AS n FROM runs WHERE outcome IN ('queued','running')").get()?.n,8);
  const full=await admitScheduledCron(s.env,Date.UTC(2026,9,26,9,0));
  assert.equal(full.capacity_skipped,1);
  assert.equal(s.dispatches,8);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,8);
});

test('recent Run receipts distinguish actual Cron admission from manual and historical keys',async t=>{
  const s=setup(t);
  const scheduledAt=Math.floor(Date.now()/60000)*60000;
  const wf=await s.service.create(JSON.stringify({...emission('Daily','* * * * *'),triggers:[{type:'manual'},{type:'cron',schedule:'* * * * *'}]}));
  await s.service.publish(wf.workflow_id,1);
  await admitScheduledCron(s.env,scheduledAt);
  const manual=await s.service.start(wf.workflow_id,{},'user-supplied-key');
  const runs=(await s.service.get(wf.workflow_id,5)).recent_runs!;
  assert.equal(runs.length,2);
  assert.equal(runs.find(r=>r.run_id===manual.run_id)?.cron_scheduled_at,null);
  assert.equal(runs.find(r=>r.run_id!==manual.run_id)?.cron_scheduled_at,scheduledAt);
  assert.equal(JSON.stringify(runs).includes('user-supplied-key'),false);
  assert.equal(JSON.stringify(runs).includes('admission_key'),false);
  const plain=await s.service.create(JSON.stringify(emission('Legacy')));
  await s.service.publish(plain.workflow_id,1);
  const old=await s.service.start(plain.workflow_id,{},'legacy-key');
  s.db.prepare('UPDATE runs SET admission_key=? WHERE id=?').run('cron-'+(scheduledAt/60000).toString(36),old.run_id);
  assert.equal((await s.service.get(plain.workflow_id,5)).recent_runs?.[0].cron_scheduled_at,null);
  for(const key of [null,'manual','cron-','cron-01','cron-A','cron-zzzzzzzzzzzzzzzzzzz','cron-'+((scheduledAt/60000)+1).toString(36)])
    assert.equal(cronScheduledAt(key,scheduledAt),null);
});

test('mixed-source history identifies the actual scheduled Cron and rejects a mismatched source',async t=>{
  const s=setup(t), minute=Math.floor(Date.now()/60000)*60000;
  const date=new Date(minute), matching=`${date.getUTCMinutes()} * * * *`, different=`${(date.getUTCMinutes()+1)%60} * * * *`;
  const triggers=[{type:'webhook',id:'hook',token_sha256:'a'.repeat(64)},{type:'cron',id:'early',schedule:different},{type:'cron',id:'clock-two',schedule:matching}];
  const wf=await s.service.create(JSON.stringify({...emission('Mixed'),triggers}));
  await s.service.publish(wf.workflow_id,1);
  assert.equal((await admitScheduledCron(s.env,minute)).started,1);
  const actual=(await s.service.get(wf.workflow_id,5)).recent_runs![0];
  assert.equal(actual.cron_scheduled_at,minute);
  const encoded=(minute/60000).toString(36), key='cron-clock-two-'+encoded;
  assert.equal(admittedTriggerType(triggers,key,minute,null),'cron');
  for(const bad of ['cron-early-'+encoded,'cron-missing-'+encoded,'cron-'+encoded]){
    assert.equal(admittedTriggerType(triggers,bad,minute,null),'other');
  }
  assert.equal(admittedTriggerType(triggers,key,minute,'parent'),'other');
  // A changed published Plan does not rewrite the prior Run's provenance.
  await s.service.update(wf.workflow_id,1,JSON.stringify(emission('Changed',different)));
  await s.service.publish(wf.workflow_id,2);
  assert.equal((await s.service.get(wf.workflow_id,5)).recent_runs![0].cron_scheduled_at,minute);
});

test('Owner inventory exposes safe automatic trigger summaries from the Published Plan only',async t=>{
  const s=setup(t);
  const definition={version:1,name:'Mixed triggers',inputs:{github:null},triggers:[
    {type:'cron',id:'morning',schedule:'0 9 * * *'},
    {type:'cron',id:'evening',schedule:'0 18 * * *'},
    {type:'webhook',id:'hook',token_sha256:'a'.repeat(64)},
    {type:'github_event',id:'push',repository:'lirtual/mcp-workers',repository_id:123,event:'push',
      ref:'refs/heads/main',workflow_ref:'refs/heads/main',workflow_path:'.github/workflows/review.yml'},
    {type:'email',id:'mail',alias:'inventory'},
  ],steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]};
  const mixed=await s.service.create(JSON.stringify(definition));
  const checked=await s.service.validate(mixed.workflow_id,1);
  assert.equal(checked.valid,true,JSON.stringify(checked));
  if(!('digest' in checked)||typeof checked.digest!=='string')throw Error('missing validated digest');
  const published=await s.service.publishReviewed(mixed.workflow_id,1,{expected_digest:checked.digest});
  await s.service.update(mixed.workflow_id,1,JSON.stringify(emission('Manual draft')));
  const manual=await s.service.create(JSON.stringify(emission('Manual')));
  await s.service.publish(manual.workflow_id,1);
  const impossible=await s.service.create(JSON.stringify({version:1,name:'Impossible calendar',
    triggers:[{type:'cron',id:'impossible',schedule:'0 0 31 2 *'}],steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]}));
  await s.service.publish(impossible.workflow_id,1);
  const unpublished=await s.service.create(JSON.stringify({...definition,name:'Unpublished triggers'}));
  const inventory=await s.service.ownerUiInventory();
  const entry=inventory.workflows.find(row=>row.workflow_id===mixed.workflow_id)!;
  assert.equal(entry.published_version_id,published.published_version_id);
  assert.deepEqual(entry.trigger_types,['cron','webhook','github_event','email']);
  assert.equal(typeof entry.next_cron_at,'number');
  const nextCronAt=entry.next_cron_at!;
  const expected=Math.min(nextUtcCronAt('0 9 * * *',nextCronAt-1)!,
    nextUtcCronAt('0 18 * * *',nextCronAt-1)!);
  assert.equal(nextCronAt,expected,'the earliest of all published Cron sources is projected');
  assert.doesNotMatch(JSON.stringify(entry),/a{64}|workflow[+]inventory@example[.]com|lirtual[/]mcp-workers/,
    'trigger credentials and routing details never enter the Owner inventory');
  await s.service.pause(mixed.workflow_id);
  const pausedEntry=(await s.service.ownerUiInventory()).workflows.find(row=>row.workflow_id===mixed.workflow_id)!;
  assert.equal(pausedEntry.state,'paused');
  assert.deepEqual(pausedEntry.trigger_types,entry.trigger_types,'the current Published trigger types remain visible while paused');
  assert.equal(pausedEntry.next_cron_at,null,'a paused Workflow must not claim an upcoming Cron execution');
  await s.service.resume(mixed.workflow_id);
  const resumedEntry=(await s.service.ownerUiInventory()).workflows.find(row=>row.workflow_id===mixed.workflow_id)!;
  assert.equal(resumedEntry.state,'active');
  assert.equal(typeof resumedEntry.next_cron_at,'number','resuming restores the next scheduled Cron time');
  const manualEntry=inventory.workflows.find(row=>row.workflow_id===manual.workflow_id)!;
  assert.deepEqual(manualEntry.trigger_types,['manual']);
  assert.equal(manualEntry.manual_admission_allowed,true);
  assert.equal(entry.manual_admission_allowed,false);
  assert.equal(manualEntry.next_cron_at,null);
  const impossibleEntry=inventory.workflows.find(row=>row.workflow_id===impossible.workflow_id)!;
  assert.deepEqual(impossibleEntry.trigger_types,['cron']);
  assert.equal(impossibleEntry.next_cron_at,null,'an impossible calendar expression keeps its trigger type without inventing a time');
  const unpublishedEntry=inventory.workflows.find(row=>row.workflow_id===unpublished.workflow_id)!;
  assert.equal(unpublishedEntry.published_version_id,null);
  assert.equal(unpublishedEntry.manual_admission_allowed,false);
  assert.deepEqual(unpublishedEntry.trigger_types,[],'a Draft without a Published Plan never exposes automatic trigger markers');
  assert.equal(unpublishedEntry.next_cron_at,null,'a Draft without a Published Plan has no projected next Cron time');
});

test('published-only scanning visits beyond the first 100 workflow IDs',async t=>{
  const s=setup(t);
  const time=Date.UTC(2026,9,25,10,0);
  for(let i=0;i<102;i++){
    const id='wf-'+String(i).padStart(4,'0');
    const version='version-'+String(i).padStart(4,'0');
    const plan=JSON.stringify({version:1,name:'Untimed',steps:[]});
    s.db.prepare("INSERT INTO workflows(id,name,draft,draft_revision,active_version_id,state,created_at,updated_at) VALUES(?,?,?,1,?,'active',0,0)")
      .run(id,'Untimed','{}',version);
    s.db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,0)')
      .run(version,id,'test',plan);
  }
  const due=await s.service.create(JSON.stringify(emission('Due','* * * * *')));
  await s.service.publish(due.workflow_id,1);
  const run=await admitScheduledCron(s.env,time);
  assert.equal(run.checked,103);
  assert.equal(run.due,1);
  assert.equal(run.started,1);
});

test('Spec775 pause blocks fresh service admission but Resume can reopen it (known fence gap)',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(emission('Restore pause')));
  await s.service.publish(wf.workflow_id,1);
  await s.service.pause(wf.workflow_id);
  await assert.rejects(()=>s.service.start(wf.workflow_id,{},'paused-new'),
    (e:unknown)=>e instanceof StateError&&e.code==='workflow_not_active');
  assert.equal(s.dispatches,0);
  await s.service.resume(wf.workflow_id);
  await s.service.start(wf.workflow_id,{},'resumed-new');
  assert.equal(s.dispatches,1,'Resume is not sealed by a release-window fence');
});

test('Spec775 pausing the initial Active set does not seal creation/publication of another Workflow',async t=>{
  const s=setup(t);
  const initial=await s.service.create(JSON.stringify(emission('Initial')));
  await s.service.publish(initial.workflow_id,1);
  await s.service.pause(initial.workflow_id);
  const newcomer=await s.service.create(JSON.stringify(emission('Created during restore')));
  await s.service.publish(newcomer.workflow_id,1);
  await s.service.start(newcomer.workflow_id,{},'new-workflow-run');
  assert.equal(s.dispatches,1,'an initial pause snapshot is not a global admission fence');
});

test('Spec775 accepted top-level reservation can create native execution after pause',async t=>{
  const s=setup(t);
  const wf=await s.service.create(JSON.stringify(emission('Reserved before pause')));
  const published=await s.service.publish(wf.workflow_id,1);
  const id=crypto.randomUUID();
  const digest=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode('{}'))).toString('hex');
  // Simulate a committed admission whose native create has not happened yet.
  s.db.prepare('INSERT INTO runs(id,workflow_id,version_id,instance_id,admission_key,request_digest,inputs,start_state,outcome,created_at,updated_at) VALUES(?,?,?,?,?,?,?, ?,?,?,?)')
    .run(id,wf.workflow_id,published.published_version_id,id,'accepted-before-pause',
      digest,'{}','reserved','queued',Date.now(),Date.now());
  await s.service.pause(wf.workflow_id);
  let exists=false;
  const create=s.env.WORKFLOW.create;
  s.env.WORKFLOW.create=async options=>{await create(options);exists=true;};
  s.env.WORKFLOW.get=async()=>{
    if(!exists)throw Error('instance.not_found');
    return {async status(){return {status:'running'};}};
  };
  const result=await s.service.start(wf.workflow_id,{},'accepted-before-pause');
  assert.equal(result.run_id,id);
  assert.equal(s.dispatches,1,'pause does not revoke an accepted reservation');
  assert.equal(s.db.prepare('SELECT state FROM workflows WHERE id=?').get(wf.workflow_id)?.state,'paused');
});

test('#1046 scheduled entrypoint admits normal Cron work before best-effort proof collection',async t=>{
  const s=setup(t);
  const hook=registerHooks({resolve(specifier,context,next){
    if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint {} export class WorkerEntrypoint {}',shortCircuit:true};
    return next(specifier,context);
  }});
  let worker:typeof import('../src/index.ts').default;
  try{worker=(await import('../src/index.ts')).default;}finally{hook.deregister();}
  const health=await worker.fetch(new Request('https://workflow.example/health'),s.env);
  assert.equal(health.status,200);
  assert.deepEqual(await health.json(),{ok:true,service:'workflow-mcp-worker',scope:'workflow',execution_terminal_proof_schema:23});
  assert.equal(health.headers.get('cache-control'),'no-store');

  const wf=await s.service.create(JSON.stringify(emission('Timed','* * * * *')));
  await s.service.publish(wf.workflow_id,1);
  const prepare=s.env.DB.prepare.bind(s.env.DB);
  let proofReads=0,admittedBeforeProof=false;
  s.env.DB.prepare=(sql:string)=>{
    if(sql.includes('execution_terminal_proof IS NULL AND updated_at>=')){
      proofReads++;admittedBeforeProof=s.dispatches===1;
      throw Error('D1 read unavailable during proof collection');
    }
    return prepare(sql);
  };
  const at=Math.floor(Date.now()/3600000)*3600000;
  await worker.scheduled({scheduledTime:at} as ScheduledController,s.env);
  assert.equal(s.dispatches,1);
  assert.equal(proofReads,1);
  assert.equal(admittedBeforeProof,true);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,1);
  await worker.scheduled({scheduledTime:at+60000} as ScheduledController,s.env);
  assert.equal(s.dispatches,2);
  assert.equal(proofReads,1,'the existing minute tick does not query proof candidates every minute');
});

test('typed Cron admits defaults once per minute and never reinterprets earlier Run inputs',async t=>{
 const s=setup(t),at=Date.UTC(2026,9,25,12,30);
 const definition={...emission('Typed timer','* * * * *'),parameters:{
  count:{type:'integer',minimum:0,maximum:3,default:0},
  enabled:{type:'boolean',default:false},
  note:{type:'string',default:''},
 }};
 await assert.rejects(()=>compilePlan({...definition,parameters:{value:{type:'string',required:true}}}),/cron_required_parameters/);
 const wf=await s.service.create(JSON.stringify(definition));
 const firstVersion=await s.service.publish(wf.workflow_id,1);
 assert.equal((await admitScheduledCron(s.env,at)).started,1);
 assert.equal((await admitScheduledCron(s.env,at)).replayed,1);
 const old=s.db.prepare('SELECT id,inputs,version_id FROM runs').get()!;
 assert.deepEqual(JSON.parse(String(old.inputs)),{count:0,enabled:false,note:''});
 assert.equal(old.version_id,firstVersion.published_version_id);
 const next={...definition,parameters:{...definition.parameters,count:{...definition.parameters.count,default:3}}};
 await s.service.update(wf.workflow_id,1,JSON.stringify(next));
 const secondVersion=await s.service.publish(wf.workflow_id,2);
 assert.equal((await admitScheduledCron(s.env,at+60000)).started,1);
 assert.equal(s.dispatches,2);
 assert.deepEqual(s.db.prepare('SELECT inputs,version_id FROM runs WHERE id=?').get(old.id),{__proto__:null,inputs:old.inputs,version_id:old.version_id});
 const fresh=s.db.prepare('SELECT inputs FROM runs WHERE version_id=?').get(secondVersion.published_version_id)!;
 assert.deepEqual(JSON.parse(String(fresh.inputs)),{count:3,enabled:false,note:''});
});

test('two same-type Cron sources admit independently under stable trigger IDs',async t=>{
 const s=setup(t);const definition={version:1,name:'two clocks',triggers:[
  {type:'cron',id:'half_hour',schedule:'30 * * * *'},
  {type:'cron',id:'every_half_hour',schedule:'*/30 * * * *'},
 ],steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]};
 const wf=await s.service.create(JSON.stringify(definition));await s.service.publish(wf.workflow_id,1);
 const tick=Date.UTC(2026,9,25,12,30);const result=await admitScheduledCron(s.env,tick);
 assert.equal(result.started,2);assert.equal(s.dispatches,2);
 const keys=s.db.prepare('SELECT admission_key FROM runs ORDER BY admission_key').all() as Array<{admission_key:string}>;
 assert.deepEqual(keys.map(x=>x.admission_key),['cron-every_half_hour-'+Math.floor(tick/60000).toString(36),'cron-half_hour-'+Math.floor(tick/60000).toString(36)].sort());
});

test('#1498 manual admission follows only the immutable active Plan; old reservations and automatic events survive',async t=>{
  const s=setup(t);
  const minute=Math.floor(Date.now()/60000)*60000;
  const auto=emission('Automatic only','* * * * *');
  const wf=await s.service.create(JSON.stringify(auto));
  const id=wf.workflow_id;
  const pub=await s.service.publish(id,1);
  // New automatic-only versions deny manual attempts, even with asserted version
  // or supplied trigger provenance; no Run or native instance is created.
  await assert.rejects(()=>s.service.start(id,{},'manual',undefined,false,pub.published_version_id),{message:'manual_trigger_required'});
  await assert.rejects(()=>s.service.start(id,{trigger:{type:'cron'}},'forged'),{message:'manual_trigger_required'});
  await assert.rejects(()=>s.service.start(id,{},'cron-'+(minute/60000).toString(36)),{message:'reserved_idempotency_key'});
  assert.equal(s.dispatches,0);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,0);
  const detail=await s.service.ownerUiWorkflow(id);
  assert.equal(detail.manual_admission_allowed,false);
  assert.equal(detail.published_run_interface?.manual_admission_allowed,false);
  const mixed={...auto,triggers:[{type:'manual'},...auto.triggers]};
  await s.service.update(id,1,JSON.stringify(mixed));
  assert.equal((await s.service.ownerUiWorkflow(id)).manual_admission_allowed,false,'Draft is not admission authority');
  const autoResult=await admitScheduledCron(s.env,minute);
  assert.equal(autoResult.started,1);
  const mixedPub=await s.service.publish(id,2);
  assert.equal((await s.service.ownerUiWorkflow(id)).manual_admission_allowed,true);
  await assert.rejects(()=>s.service.start(id,{},'stale',undefined,false,pub.published_version_id),{message:'published_version_changed'});
  const manual=await s.service.start(id,{},'accepted',undefined,false,mixedPub.published_version_id);
  assert.equal(s.dispatches,2);
  await s.service.update(id,2,JSON.stringify(auto));
  await s.service.publish(id,3);
  // Removal affects new starts, not previously admitted pinned Runs.
  await assert.rejects(()=>s.service.start(id,{},'new-manual'),{message:'manual_trigger_required'});
  assert.equal((await s.service.start(id,{},'accepted')).run_id,manual.run_id);
  assert.equal(s.dispatches,2);
  await admitScheduledCron(s.env,minute); // prior minute cannot create a second Run after republish
  assert.equal(s.dispatches,2);
  await s.service.pause(id);
  await assert.rejects(()=>s.service.start(id,{},'paused-manual'),{message:'workflow_not_active'});
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,2);
});

test('#1498 pre-migration Plans cannot start manually after compatibility retirement; accepted Runs and Cron survive',async t=>{
  const s=setup(t);
  const old=emission('Old Plan','* * * * *');
  const wf=await s.service.create(JSON.stringify({...old,triggers:[{type:'manual'},...old.triggers]}));
  const pub=await s.service.publish(wf.workflow_id,1);
  const admitted=await s.service.start(wf.workflow_id,{},'old-admission');
  const historic=s.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(pub.published_version_id)!;
  const plan=JSON.parse(String(historic.plan));
  delete plan.manual_admission;
  // Fixture models an immutable pre-migration Plan and its accepted Run.
  delete plan.triggers;
  s.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),pub.published_version_id);
  assert.equal((await s.service.ownerUiWorkflow(wf.workflow_id)).manual_admission_allowed,false);
  await assert.rejects(()=>s.service.start(wf.workflow_id,{},'new-manual-no-triggers'),{message:'manual_trigger_required'});
  assert.equal((await s.service.start(wf.workflow_id,{},'old-admission')).run_id,admitted.run_id);
  assert.equal(s.dispatches,1);
  plan.triggers=old.triggers;
  s.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),pub.published_version_id);
  assert.equal((await s.service.ownerUiWorkflow(wf.workflow_id)).manual_admission_allowed,false);
  await assert.rejects(()=>s.service.start(wf.workflow_id,{},'new-manual-auto-only'),{message:'manual_trigger_required'});
  const minute=Math.floor(Date.now()/60000)*60000;
  assert.equal((await admitScheduledCron(s.env,minute)).started,1);
  assert.equal((await admitScheduledCron(s.env,minute)).replayed,1);
  assert.equal(s.dispatches,2);
  assert.equal(s.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,2);
});
