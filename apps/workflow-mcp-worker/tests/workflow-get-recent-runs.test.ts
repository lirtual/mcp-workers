import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {WorkflowService,StateError,type Env} from '../src/store.ts';

const definition=(name:string)=>JSON.stringify({version:1,name,triggers:[{type:'manual'}],steps:[
  {id:'emit',uses:'result.emit',with:{data:'done'}},
]});
const fails=async (fn:()=>Promise<unknown>,code:string)=>
  assert.rejects(fn,(error:unknown)=>error instanceof StateError&&error.code===code);

function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const migrations=['0001_s1','0002_native_complete_seen','0003_s3_attempt_claim',
    '0004_s3_callback_receipts','0005_github_workflow_check',
    '0006_action_attempt_capabilities','0007_session_executions',
    '0008_session_locator','0009_fixed_sessions','0010_session_runtime_data',
    '0011_awaited_child_capacity','0012_event_wait_receipts',
    '0013_cloudflare_action_invocations','0014_workflow_deletion','0024_session_deadline','0025_trigger_context','0029_failure_notifications'];
  for(const name of migrations)
    db.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
  const reads:{sql:string;args:unknown[]}[]=[],writes:string[]=[];
  const env={
    DB:{
      prepare(sql:string){let args:any[]=[];return {
        bind(...values:any[]){args=values;return this;},
        async first(){reads.push({sql,args:[...args]});return db.prepare(sql).get(...args)??null;},
        async all(){reads.push({sql,args:[...args]});return {results:db.prepare(sql).all(...args)};},
        async run(){writes.push(sql);return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
      };},
      async batch(statements:{run:()=>Promise<unknown>}[]){
        return Promise.all(statements.map(statement=>statement.run()));
      },
    },
    WORKFLOW:{async create(){},async get(){return {async status(){return {status:'complete'};}};}},
  } as unknown as Env;
  return {db,reads,writes,service:new WorkflowService(env)};
}

async function createPublished(service:WorkflowService,name:string){
  const workflow=await service.create(definition(name));
  await service.publish(workflow.workflow_id,1);
  return workflow.workflow_id;
}

function addRun(db:DatabaseSync,workflow_id:string,version_id:string,id:string,created_at:number,error_code:string|null=null){
  db.prepare(`INSERT INTO runs
    (id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,
      error_code,created_at,updated_at)
    VALUES (?,?,?,?,?,'{"sensitive":"must not be returned"}','started','succeeded',
      ?,?,?)`)
    .run(id,workflow_id,version_id,'instance-'+id,'digest-'+id,error_code,created_at,created_at+1);
}

test('workflow_get without recent_runs_limit preserves the old shape and skips Run history',async t=>{
  const {db,reads,writes,service}=setup(t);
  const workflow_id=await createPublished(service,'no history read');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  addRun(db,workflow_id,version_id,'00000000-0000-4000-8000-000000000001',1);
  reads.length=0;writes.length=0;

  const response=await service.get(workflow_id);

  assert.equal(Object.hasOwn(response,'recent_runs'),false);
  assert.equal(reads.filter(query=>/FROM runs/i.test(query.sql)).length,0);
  assert.equal(writes.length,0);
});

test('workflow_get returns only the bounded, deterministic, safe D1 Run snapshots',async t=>{
  const {db,reads,writes,service}=setup(t);
  const workflow_id=await createPublished(service,'history target');
  const other_id=await createPublished(service,'other workflow');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  const other_version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(other_id)?.active_version_id as string;
  const older='00000000-0000-4000-8000-000000000001';
  const newerTieA='00000000-0000-4000-8000-000000000002';
  const newerTieB='00000000-0000-4000-8000-000000000003';
  addRun(db,workflow_id,version_id,older,10);
  addRun(db,workflow_id,version_id,newerTieA,20,'timeout');
  addRun(db,workflow_id,version_id,newerTieB,20);
  addRun(db,other_id,other_version_id,'ffffffff-ffff-4fff-8fff-ffffffffffff',30);
  reads.length=0;writes.length=0;

  const response=await service.get(workflow_id,2);
  const historyReads=reads.filter(query=>/FROM runs/i.test(query.sql));
  assert.equal(historyReads.length,1);
  assert.match(historyReads[0].sql,/WHERE r\.workflow_id=\? ORDER BY r\.created_at DESC,r\.id DESC LIMIT \?/);
  assert.deepEqual(historyReads[0].args,[workflow_id,2]);
  assert.deepEqual(response.recent_runs,[
    {run_id:newerTieB,published_version_id:version_id,created_at:20,updated_at:21,
      start_state:'started',recorded_outcome:'succeeded',error_code:null,cron_scheduled_at:null},
    {run_id:newerTieA,published_version_id:version_id,created_at:20,updated_at:21,
      start_state:'started',recorded_outcome:'succeeded',error_code:'timeout',cron_scheduled_at:null},
  ]);
  assert.equal(JSON.stringify(response).includes('sensitive'),false);
  assert.equal((await service.get(workflow_id,1)).recent_runs!.length,1);
  assert.equal((await service.get(workflow_id,20)).recent_runs!.length,3);
  assert.equal(writes.length,0);
});

test('Owner UI exposes unsettled Runs separately from bounded recent history',async t=>{
  const {db,service}=setup(t);
  const workflow_id=await createPublished(service,'owner generic workflow');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  for(let index=1;index<=6;index++)
    addRun(db,workflow_id,version_id,`00000000-0000-4000-8000-00000000010${index}`,100+index);
  const oldActive='00000000-0000-4000-8000-000000000099';
  db.prepare(`INSERT INTO runs
    (id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at)
    VALUES (?,?,?,?,?,'{"private_input":"do-not-return"}','started','running',1,2)`)
    .run(oldActive,workflow_id,version_id,'instance-'+oldActive,'digest-active');

  const inventory=await service.ownerUiInventory();
  assert.ok(inventory.workflows.some((item:any)=>item.workflow_id===workflow_id));
  assert.ok(inventory.active_runs.some((run:any)=>run.run_id===oldActive));
  assert.equal(JSON.stringify(inventory).includes('private_input'),false);

  const detail=await service.ownerUiWorkflow(workflow_id);
  assert.equal(detail.recent_runs?.length,5);
  assert.equal(detail.recent_runs?.some((run:any)=>run.run_id===oldActive),false);
  assert.ok(detail.active_runs.some((run:any)=>run.run_id===oldActive));
  assert.equal(JSON.stringify(detail).includes('private_input'),false);
  assert.equal(detail.is_fixed_ubuntu,false);
  assert.equal(detail.is_singleton_session,false);
});

test('Owner UI preserves an existing fixed Ubuntu Session instead of admitting another Run',async t=>{
  const {db,service}=setup(t);
  const workflow_id=await createPublished(service,'fixed Ubuntu reuse');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  const plan={version:1,triggers:[{type:'manual'}],inputs:{duration_minutes:300},steps:[{id:'ubuntu',uses:'github.run',with:{
    capability:'github.action',action:{type:'session',workflowPath:'.github/workflows/ubuntu.yml',inputs:{session_mode:'fixed'}},
  }}]};
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),version_id);
  const run_id='00000000-0000-4000-8000-000000000099';
  addRun(db,workflow_id,version_id,run_id,1);
  db.prepare(`INSERT INTO session_executions
    (run_id,step_id,slot,state,created_at,updated_at,fixed_key)
    VALUES (?,?,1,'ready',1,2,'fixed-ubuntu')`).run(run_id,'ubuntu');

  assert.equal(await service.ownerExistingFixedUbuntuSessionRun(workflow_id,version_id),run_id);
  await fails(()=>service.ownerExistingFixedUbuntuSessionRun(workflow_id,'wrong-version'),'published_version_changed');
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify({...plan,triggers:[{type:'cron',schedule:'* * * * *'}]}),version_id);
  assert.equal(await service.ownerExistingFixedUbuntuSessionRun(workflow_id,version_id),null);
  const {triggers:_manual,...oldPlan}=plan;
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(oldPlan),version_id);
  assert.equal(await service.ownerExistingFixedUbuntuSessionRun(workflow_id,version_id),null);
  assert.equal((await service.ownerUiWorkflow(workflow_id)).manual_admission_allowed,false);
  assert.equal(await service.ownerIsActiveFixedUbuntuSessionStep(run_id,'ubuntu'),true);
  assert.equal(await service.ownerIsActiveFixedUbuntuSessionStep(run_id,'other-step'),false);
  db.prepare("UPDATE session_executions SET state='terminated' WHERE run_id=? AND step_id='ubuntu'")
    .run(run_id);
  assert.equal(await service.ownerExistingFixedUbuntuSessionRun(workflow_id),null);
  assert.equal(await service.ownerIsActiveFixedUbuntuSessionStep(run_id,'ubuntu'),false);
});

test('fixed Ubuntu resource lookup remains available while its Workflow is paused',async t=>{
  const {db,service}=setup(t);
  const workflow_id=await createPublished(service,'fixed Ubuntu');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  const plan={version:1,inputs:{duration_minutes:300},steps:[{id:'ubuntu',uses:'github.run',with:{
    capability:'github.action',action:{type:'session',workflowPath:'.github/workflows/ubuntu.yml',inputs:{session_mode:'fixed'}},
  }}]};
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),version_id);
  await service.pause(workflow_id);

  const snapshot=await service.ownerUbuntuSnapshot();
  assert.equal(snapshot.workflow.workflow_id,workflow_id);
  assert.equal(snapshot.workflow.state,'paused');
  assert.equal(Object.hasOwn(snapshot,'duration'),false);
  const generic=await service.ownerUiWorkflow(workflow_id);
  assert.equal(generic.is_fixed_ubuntu,true);
  assert.equal(generic.is_singleton_session,true);
});

test('Owner inventory reports the default limit and rejects oversized searches without truncating',async t=>{
  const {db,service}=setup(t);
  for(let index=0;index<101;index++)
    db.prepare("INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at) VALUES(?,?,'{}',1,'draft',?,?)")
      .run('inventory-'+String(index).padStart(3,'0'),'Workflow '+index,index,index);
  const inventory=await service.ownerUiInventory();
  assert.equal(inventory.workflows.length,100);
  assert.equal(inventory.truncated,true);
  const exact=await service.ownerUiInventory('inventory-100');
  assert.deepEqual(exact.workflows.map((workflow:any)=>workflow.workflow_id),['inventory-100']);
  assert.equal(exact.truncated,false);
  await fails(()=>service.ownerUiInventory('workflow'),'result_too_large');
});

test('Owner admission lookup recovers only the pinned Run receipt without exposing its key or inputs',async t=>{
  const {db,reads,writes,service}=setup(t);
  const workflow_id=await createPublished(service,'owner admission lookup');
  const version_id=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(workflow_id)?.active_version_id as string;
  const run_id='00000000-0000-4000-8000-000000000007',key='owner-start-intent-123';
  db.prepare(`INSERT INTO runs
    (id,workflow_id,version_id,instance_id,admission_key,request_digest,inputs,start_state,outcome,
      result,error_code,created_at,updated_at)
    VALUES (?,?,?,?,?,?,'{"private_input":"must not be returned"}','start_unknown','queued',?,?,1,2)`)
    .run(run_id,workflow_id,version_id,'instance-'+run_id,key,'digest',JSON.stringify({status:'accepted',output:'ready'}),null);
  reads.length=0;writes.length=0;

  const response=await service.ownerRunByAdmissionKey(workflow_id,key);

  assert.deepEqual(response,{run_id,published_version_id:version_id,start_state:'start_unknown',
    recorded_outcome:'queued',error_code:null,result:{status:'accepted',output:'ready'}});
  assert.equal(JSON.stringify(response).includes(key),false);
  assert.equal(JSON.stringify(response).includes('private_input'),false);
  assert.equal(reads.length,1);assert.match(reads[0]!.sql,/WHERE workflow_id=\? AND parent_run_id IS NULL AND admission_key=\?/);
  assert.deepEqual(reads[0]!.args,[workflow_id,key]);assert.equal(writes.length,0);
  reads.length=0;
  const startLookup=await service.ownerRunStartByAdmissionKey(workflow_id,key);
  assert.deepEqual(startLookup,{
    run_id,published_version_id:version_id,start_state:'start_unknown',recorded_outcome:'queued',error_code:null});
  assert.equal(JSON.stringify(startLookup).includes('ready'),false);
  assert.equal(reads.length,1);assert.equal(writes.length,0);
  assert.equal(await service.ownerRunStartByAdmissionKey(workflow_id,'unmatched-key'),null);
  await fails(()=>service.ownerRunStartByAdmissionKey(workflow_id,'bad key!'),'invalid_idempotency_key');
  assert.equal(await service.ownerRunByAdmissionKey(workflow_id,'unmatched-key'),null);
  await fails(()=>service.ownerRunByAdmissionKey(workflow_id,'bad key!'),'invalid_idempotency_key');
});

test('workflow_get validates limits and supports Draft, Paused, and deleted workflows',async t=>{
  const {db,service}=setup(t);
  const emptyDraft=await service.create(definition('empty draft'));
  assert.deepEqual((await service.get(emptyDraft.workflow_id,5)).recent_runs,[]);

  const draft=await service.create(definition('draft'));
  const historicalVersion=crypto.randomUUID();
  db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES (?,?,?,?,0)')
    .run(historicalVersion,draft.workflow_id,'draft-history',JSON.stringify({version:1,steps:[]}));
  const draftRun='00000000-0000-4000-8000-000000000004';
  addRun(db,draft.workflow_id,historicalVersion,draftRun,4);
  assert.equal((await service.get(draft.workflow_id,5)).recent_runs?.[0].run_id,draftRun);

  const paused=await createPublished(service,'paused');
  const pausedVersion=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(paused)?.active_version_id as string;
  const pausedRun='00000000-0000-4000-8000-000000000005';
  addRun(db,paused,pausedVersion,pausedRun,5);
  await service.pause(paused);
  const pausedResponse=await service.get(paused,5);
  assert.equal(pausedResponse.state,'paused');
  assert.equal(pausedResponse.recent_runs?.[0].run_id,pausedRun);

  const active=await createPublished(service,'active');
  const activeVersion=db.prepare('SELECT active_version_id FROM workflows WHERE id=?')
    .get(active)?.active_version_id as string;
  const activeRun='00000000-0000-4000-8000-000000000006';
  addRun(db,active,activeVersion,activeRun,6);
  const activeResponse=await service.get(active,5);
  assert.equal(activeResponse.state,'active');
  assert.equal(activeResponse.recent_runs?.[0].run_id,activeRun);

  for(const invalid of [0,21,1.5,'5',null]){
    await fails(()=>service.get(draft.workflow_id,invalid as number),'invalid_recent_runs_limit');
  }

  await service.delete(draft.workflow_id,1);
  await fails(()=>service.get(draft.workflow_id,5),'workflow_not_found');
});

test('Owner UI derives singleton control from the Published Session plan, not the Workflow name',async t=>{
 const {db,service}=setup(t);
 const id=await createPublished(service,'unrelated display name');
 const version=db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(id)?.active_version_id as string;
 const step=(path:string,mode?:string)=>({id:'session',uses:'github.run',with:{capability:'github.action',action:{type:'session',workflowPath:path,inputs:mode?{session_mode:mode}:{}}}});
 for(const [steps,expected] of [
  [[step('.github/workflows/chrome.yml')],true],
  [[step('.github/workflows/openlist.yml')],true],
  [[step('.github/workflows/other.yml','fixed')],true],
  [[step('.github/workflows/other.yml','temporary')],false],
  [[step('.github/workflows/chrome.yml'),{...step('.github/workflows/windows.yml'),id:'second'}],false],
 ] as const){
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify({version:1,steps}),version);
  assert.equal((await service.ownerUiWorkflow(id)).is_singleton_session,expected);
 }
});

test('Owner result affordance is derived from each pinned Run, independently of singleton and current publication',async t=>{
 const {db,service}=setup(t);
 const id=await createPublished(service,'result semantics');
 const version=db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(id)?.active_version_id as string;
 const session={id:'web',uses:'github.run',needs:[],with:{capability:'github.action',action:{type:'session',workflowPath:'.github/workflows/chrome.yml',inputs:{}}}};
 const bark={id:'notify',uses:'action.run',needs:['web'],with:{executor:'cloudflare',provider:'bark',action:'bark.send',input:{session_step_id:'web',notification:{body:'Completed'}}}};
 const report={id:'report',uses:'result.emit',needs:['web'],with:{data:'business result'}};
 const run='00000000-0000-4000-8000-000000000199';
 addRun(db,id,version,run,1);
 for(const [steps,expected] of [[[session],false],[[session,bark],false],[[session,report],true],[[report],true]] as const){
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify({version:1,steps}),version);
  assert.equal((await service.status(run,true)).has_business_result,expected);
  assert.equal(Object.hasOwn(await service.status(run),'has_business_result'),false);
 }
});

test('Owner inventory projects active workflows outside a search with their exact Published type in one bounded read',async t=>{
 const {db,reads,writes,service}=setup(t);
 const target=await createPublished(service,'hidden Chrome');
 const match=await createPublished(service,'search match');
 const version=db.prepare('SELECT active_version_id FROM workflows WHERE id=?').get(target)?.active_version_id as string;
 const plan={version:1,steps:[{id:'chrome',uses:'github.run',with:{
  capability:'github.action',action:{type:'session',workflowPath:'.github/workflows/chrome.yml',inputs:{}},
 }}]};
 db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),version);
 const run='00000000-0000-4000-8000-000000000081';
 addRun(db,target,version,run,1);
 db.prepare("INSERT INTO session_executions(run_id,step_id,slot,state,created_at,updated_at,fixed_key,deadline_at) VALUES(?,'chrome',1,'ready',1,2,'chrome-key',60000)").run(run);
 await service.pause(target);
 reads.length=0;writes.length=0;
 const inventory=await service.ownerUiInventory('search match');
 const hidden=inventory.workflows.find(w=>w.workflow_id===target);
 assert.ok(inventory.workflows.some(w=>w.workflow_id===match));
 assert.equal(hidden?.is_singleton_session,true);
 assert.equal(hidden?.state,'paused');
 assert.equal(hidden?.published_version_id,version);
 assert.equal(inventory.active_sessions[0]?.deadline_at,60000);
 assert.equal(reads.length,4);
 assert.equal(writes.length,0);
 assert.equal(inventory.truncated,false);
 assert.equal(JSON.stringify(inventory).includes('"plan"'),false);
});

test('#1498 incomplete Drafts save, but validation and publish preserve the previous active version',async t=>{
  const {db,service}=setup(t);
  const incomplete={version:1,name:'incomplete',steps:[{id:'emit',uses:'result.emit',with:{data:'done'}}]};
  const created=await service.create(JSON.stringify(incomplete));
  const invalid=await service.validate(created.workflow_id,1);
  assert.equal(invalid.valid,false);
  assert.equal(invalid.issues[0].path,'/triggers');
  assert.match(invalid.issues[0].suggestion??'',/Declare at least one/);
  await assert.rejects(()=>service.publish(created.workflow_id,1),/invalid_triggers/);
  assert.equal((await service.get(created.workflow_id)).published_version_id,null);
  const workflow_id=await createPublished(service,'existing valid Plan');
  const before=(await service.get(workflow_id)).published_version_id;
  let revision=1;
  for(const draft of [incomplete,{...incomplete,triggers:[]}]){
    const updated=await service.update(workflow_id,revision,JSON.stringify(draft));
    revision++;
    assert.equal(updated.draft_revision,revision);
    const saved=await service.get(workflow_id);
    assert.deepEqual(JSON.parse(saved.definition),draft);
    assert.equal(saved.published_version_id,before);
    const validation=await service.validate(workflow_id,revision);
    assert.equal(validation.valid,false);
    assert.equal(validation.issues[0].code,'invalid_triggers');
    assert.equal(validation.issues[0].path,'/triggers');
    assert.match(validation.issues[0].suggestion??'',/Declare at least one/);
    await assert.rejects(()=>service.publish(workflow_id,revision),/invalid_triggers/);
    assert.equal((await service.get(workflow_id)).published_version_id,before);
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?').get(workflow_id)?.n,1);
});
