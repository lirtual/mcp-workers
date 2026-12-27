import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {exportJWK,generateKeyPair,SignJWT} from 'jose';
import {CLERK_ISSUER} from '@mcp-workers/portal-auth/clerk-public';
import {handleOwnerUi,WORKFLOW_OWNER_ORIGIN} from '../src/owner-ui.ts';
import {WorkflowService,StateError,type Env} from '../src/store.ts';

const definition=(name:string)=>JSON.stringify({version:1,triggers:[{type:'manual' as const}],name,steps:[
  {id:'emit',uses:'result.emit',with:{data:'done'}},
]});
const fails=async (fn:()=>Promise<unknown>,code:string)=>
  assert.rejects(fn,(error:unknown)=>error instanceof StateError&&error.code===code);

function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  const names=['0001_s1','0002_native_complete_seen','0003_s3_attempt_claim',
    '0004_s3_callback_receipts','0005_github_workflow_check',
    '0006_action_attempt_capabilities','0007_session_executions',
    '0008_session_locator','0009_fixed_sessions','0010_session_runtime_data',
    '0011_awaited_child_capacity','0012_event_wait_receipts',
    '0013_cloudflare_action_invocations','0014_workflow_deletion','0025_trigger_context','0029_failure_notifications'];
  for(let i=1;i<=names.length;i++)
    db.exec(readFileSync(new URL('../migrations/'+names[i-1]+'.sql',import.meta.url),'utf8'));
  const env={
    DB:{
      prepare(sql:string){let args:any[]=[];return {
        bind(...values:any[]){args=values;return this;},
        async first(){return db.prepare(sql).get(...args)??null;},
        async all(){return {results:db.prepare(sql).all(...args)};},
        async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
      };},
      async batch(statements:{run:()=>Promise<unknown>}[]){
        return Promise.all(statements.map(x=>x.run()));
      },
    },
    WORKFLOW:{
      async create(){},
      async get(){return {async status(){return {status:'complete'};}};},
    },
  } as unknown as Env;
  return {db,env,service:new WorkflowService(env)};
}

test('Draft deletion is revision-pinned, hidden, and repeat-safe',async t=>{
  const {db,service}=setup(t);
  const wf=await service.create(definition('unused draft'));
  await fails(()=>service.delete(wf.workflow_id,2),'revision_conflict');
  const result=await service.delete(wf.workflow_id,1);
  assert.deepEqual(result,{workflow_id:wf.workflow_id,state:'deleted',history_preserved:true});
  assert.equal((await service.list()).workflows.length,0);
  await fails(()=>service.get(wf.workflow_id),'workflow_not_found');
  await fails(()=>service.update(wf.workflow_id,1,definition('recreated')),'workflow_not_found');
  await fails(()=>service.start(wf.workflow_id),'workflow_not_found');
  assert.deepEqual(await service.delete(wf.workflow_id,1),
    {workflow_id:wf.workflow_id,state:'deleted',already_deleted:true,history_preserved:true});
  assert.equal(db.prepare('SELECT state FROM workflows WHERE id=?').get(wf.workflow_id)?.state,'paused');
  assert.equal(db.prepare('SELECT deleted_at IS NOT NULL AS deleted FROM workflows WHERE id=?')
    .get(wf.workflow_id)?.deleted,1);
});

test('Published Workflow must be paused and have no unsettled Runs; history is retained',async t=>{
  const {db,service}=setup(t);
  const wf=await service.create(definition('live workflow'));
  await service.publish(wf.workflow_id,1);
  await fails(()=>service.delete(wf.workflow_id,1),'workflow_not_paused');
  const run=await service.start(wf.workflow_id);
  await service.pause(wf.workflow_id);
  await fails(()=>service.delete(wf.workflow_id,1),'workflow_has_unsettled_runs');
  db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run.run_id);
  await service.delete(wf.workflow_id,1);
  assert.equal((await service.list()).workflows.length,0);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workflow_id=?')
    .get(wf.workflow_id)?.n,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?')
    .get(wf.workflow_id)?.n,1);
  const prior=await service.result(run.run_id);
  assert.equal(prior.workflow_id,wf.workflow_id);
  assert.equal(prior.status,'succeeded');
  await fails(()=>service.resume(wf.workflow_id),'not_paused');
});

test('Nonterminated physical Session prevents deletion even after parent Run succeeds',async t=>{
  const {db,service}=setup(t);
  const wf=await service.create(definition('session owner'));
  await service.publish(wf.workflow_id,1);
  const run=await service.start(wf.workflow_id);
  await service.pause(wf.workflow_id);
  db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run.run_id);
  db.prepare(`INSERT INTO session_executions
    (run_id,step_id,slot,state,created_at,updated_at) VALUES (?,'emit',1,'ready',0,0)`)
    .run(run.run_id);
  await fails(()=>service.delete(wf.workflow_id,1),'workflow_has_active_sessions');
  db.prepare("UPDATE session_executions SET state='terminated' WHERE run_id=?").run(run.run_id);
  await service.delete(wf.workflow_id,1);
});

test('Published active or paused parent references prevent child deletion',async t=>{
  const {db,service}=setup(t);
  const child=await service.create(definition('child'));
  const parent=await service.create(definition('parent'));
  const version=crypto.randomUUID();
  db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES (?,?,?,?,0)')
    .run(version,parent.workflow_id,'test-digest',JSON.stringify({version:1,steps:[],
      child_approvals:[{workflow_id:child.workflow_id,version_id:crypto.randomUUID(),digest:'test'}]}));
  db.prepare("UPDATE workflows SET state='active',active_version_id=? WHERE id=?")
    .run(version,parent.workflow_id);
  await fails(()=>service.delete(child.workflow_id,1),'workflow_referenced_by_parent');
  db.prepare("UPDATE workflows SET state='paused' WHERE id=?").run(parent.workflow_id);
  await fails(()=>service.delete(child.workflow_id,1),'workflow_referenced_by_parent');
  db.prepare("UPDATE workflows SET active_version_id=NULL,state='draft' WHERE id=?")
    .run(parent.workflow_id);
  await service.delete(child.workflow_id,1);
});

test('Owner Workflow controls require owner origin and exact revisions and expose confirmed tombstones',async t=>{
  const {db,env,service}=setup(t);
  const {publicKey,privateKey}=await generateKeyPair('RS256',{extractable:true});
  const jwk=await exportJWK(publicKey);
  const kid='owner-workflow-control-test';
  const owner='user_fixture';
  const now=Math.floor(Date.now()/1000);
  t.mock.method(globalThis,'fetch',async (input:RequestInfo|URL)=>{
    assert.equal(String(input),CLERK_ISSUER+'/.well-known/jwks.json');
    return Response.json({keys:[{...jwk,kid,alg:'RS256',use:'sig'}]});
  });
  const sign=(subject:string)=>new SignJWT({azp:WORKFLOW_OWNER_ORIGIN,v:2,sid:'sess_fixture'})
    .setProtectedHeader({alg:'RS256',typ:'JWT',kid}).setIssuer(CLERK_ISSUER).setSubject(subject)
    .setIssuedAt(now).setNotBefore(now).setExpirationTime(now+30).sign(privateKey);
  const token=await sign(owner);
  const secondOwnerToken=await sign('user_second');
  const nonPersonToken=await sign('org_notperson');
  const call=(route:string,body:object,options:{auth?:boolean;origin?:string;token?:string}={})=>
    handleOwnerUi(new Request(WORKFLOW_OWNER_ORIGIN+'/owner-api/'+route,{
      method:'POST',headers:{origin:options.origin??WORKFLOW_OWNER_ORIGIN,'content-type':'application/json',
        ...(options.auth===false?{}:{authorization:'Bearer '+(options.token??token)})},body:JSON.stringify(body),
    }),env);
  // The actual same-origin authenticated endpoint must refuse a direct manual
  // request for an auto-only Published Plan, regardless of a new Draft.
  const autoDefinition=JSON.stringify({...JSON.parse(definition('Automatic')),triggers:[{type:'cron',schedule:'0 9 * * *'}]});
  const automatic=await service.create(autoDefinition);
  await service.publish(automatic.workflow_id,1);
  const publishedAuto=await service.get(automatic.workflow_id);
  const historicPlan=JSON.parse(String(db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(publishedAuto.published_version_id)?.plan));
  delete historicPlan.manual_admission;
  db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(historicPlan),publishedAuto.published_version_id);
  const autoRequest={workflow_id:automatic.workflow_id,idempotency_key:crypto.randomUUID(),
    expected_published_version_id:publishedAuto.published_version_id,inputs:{}};
  const automaticDetail=await (await call('workflow',{workflow_id:automatic.workflow_id})).json() as {manual_admission_allowed:boolean};
  assert.equal(automaticDetail.manual_admission_allowed,false);
  const denied=await call('run',autoRequest);
  assert.equal(denied.status,409);
  assert.deepEqual(await denied.json(),{error:'manual_trigger_required'});
  await service.update(automatic.workflow_id,1,definition('Automatic'));
  const draftOnly=await (await call('workflow',{workflow_id:automatic.workflow_id})).json() as {manual_admission_allowed:boolean};
  assert.equal(draftOnly.manual_admission_allowed,false,'editing Draft does not alter published eligibility');
  assert.equal((await call('run',autoRequest)).status,409);
  assert.equal((await call('run',{...autoRequest,trigger_type:'manual'})).status,400,'caller cannot forge trusted source');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workflow_id=?').get(automatic.workflow_id)?.n,0);
  await service.publish(automatic.workflow_id,2);
  const publishedManual=await (await call('workflow',{workflow_id:automatic.workflow_id})).json() as {manual_admission_allowed:boolean;published_version_id:string};
  assert.equal(publishedManual.manual_admission_allowed,true);
  const admittedAfterPublication=await call('run',{...autoRequest,expected_published_version_id:publishedManual.published_version_id});
  assert.equal(admittedAfterPublication.status,200);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workflow_id=?').get(automatic.workflow_id)?.n,1);

  const {workflow_id}=await service.create(definition('Owner control draft'));
  const valid={workflow_id,action:'delete',expected_revision:1};
  // The isolated Clerk signer represents the dedicated instance's formally
  // admitted personnel; synthetic non-person credentials must still fail.
  assert.equal((await call('workflow',{workflow_id},{token:secondOwnerToken})).status,200);
  assert.equal((await call('workflow',{workflow_id},{token:nonPersonToken})).status,401);
  assert.equal((await call('workflow-control',valid,{auth:false})).status,401);
  assert.equal((await call('workflow-control',valid,{origin:'https://other.example'})).status,403);
  for(const body of [{workflow_id,action:'delete'},{...valid,expected_revision:'1'},
    {...valid,expected_revision:0},{...valid,expected_revision:1.5},{...valid,action:'pause'}])
    assert.equal((await call('workflow-control',body)).status,400);
  const stale=await call('workflow-control',{...valid,expected_revision:2});
  assert.equal(stale.status,409);
  assert.deepEqual(await stale.json(),{error:'revision_conflict'});
  assert.equal((await call('workflow',{workflow_id})).status,200);

  await service.publish(workflow_id,1);
  const active=await call('workflow-control',valid);
  assert.equal(active.status,409);
  assert.deepEqual(await active.json(),{error:'workflow_not_paused'});
  const run=await service.start(workflow_id);
  const paused=await call('workflow-control',{workflow_id,action:'pause'});
  assert.equal(paused.status,200);
  assert.deepEqual(await paused.json(),{workflow_id,state:'paused'});
  const published=await service.get(workflow_id);
  const runInput={workflow_id,idempotency_key:crypto.randomUUID(),
    expected_published_version_id:published.published_version_id,inputs:{}};
  const blocked=await call('run',runInput);
  assert.equal(blocked.status,409);
  assert.deepEqual(await blocked.json(),{error:'workflow_not_active'});
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM runs WHERE workflow_id=?').get(workflow_id)?.n,1);
  assert.equal(db.prepare('SELECT outcome FROM runs WHERE id=?').get(run.run_id)?.outcome,'queued');
  const malformed=await call('workflow-control',{workflow_id,action:['resume']});
  assert.equal(malformed.status,400);
  const stillPaused=await (await call('workflow',{workflow_id})).json() as {state:string};
  assert.equal(stillPaused.state,'paused');
  const unsettled=await call('workflow-control',valid);
  assert.equal(unsettled.status,409);
  assert.deepEqual(await unsettled.json(),{error:'workflow_has_unsettled_runs'});
  const resumed=await call('workflow-control',{workflow_id,action:'resume'});
  assert.equal(resumed.status,200);
  assert.deepEqual(await resumed.json(),{workflow_id,state:'active'});
  const admitted=await call('run',runInput);
  assert.equal(admitted.status,200);
  const admittedRun=await admitted.json() as {run_id:string};
  assert.notEqual(admittedRun.run_id,run.run_id);
  await service.pause(workflow_id);
  db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run.run_id);
  db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(admittedRun.run_id);
  const deleted=await call('workflow-control',valid);
  assert.equal(deleted.status,200);
  assert.deepEqual(await deleted.json(),{workflow_id,state:'deleted',history_preserved:true});
  const missing=await call('workflow',{workflow_id});
  assert.equal(missing.status,409);
  assert.deepEqual(await missing.json(),{error:'workflow_not_found'});
  const replay=await call('workflow-control',valid);
  assert.deepEqual(await replay.json(),{workflow_id,state:'deleted',already_deleted:true,history_preserved:true});
  assert.equal((await service.result(run.run_id)).status,'succeeded');
});
