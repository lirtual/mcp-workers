import test from 'node:test';
import {registerHooks} from 'node:module';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {reservePublishedSessionSlot,releaseVerifiedSessionSlot,releaseNeverDispatchedSessionSlot,recordSignedSessionReady,runPublishedGitHubActionSession}
 from '../src/github-action-session.ts';
import {generateKeyPair,SignJWT} from 'jose';
import {handleGithubActionClaimRequest} from '../src/github-action-ingress.ts';
import {verifyAndClaimPinnedGitHubAction} from '../src/github-action-oidc-claim.ts';
import type {WorkflowStep} from 'cloudflare:workers';
import type {Plan} from '../src/plan.ts';
import {WorkflowService} from '../src/store.ts';
import {openListResourceAdmission,openListResourceBlocksRun} from '../src/github-action-openlist-resource.ts';
import {requestGitHubActionCancellation,FORCE_CANCEL_DELAY_MS} from '../src/github-action-cancel.ts';
import {watchPersistedSessions,sessionCancellationDue,SESSION_READY_GRACE_MS} from '../src/github-action-session-watch.ts';
import {reconcilePersistedGitHubActionAttempt} from '../src/github-action-attempt-reconcile.ts';
import {inspectPersistedGitHubActionAttempt} from '../src/github-action-attempt-inspection.ts';
import type {Env} from '../src/store.ts';

 const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint { constructor(ctx,env){this.env=env;} }',shortCircuit:true};
  return next(specifier,context);
 }});
 const {WorkflowOrchestrator}=await import('../src/runner.ts').finally(()=>hook.deregister());

const run=(n:number)=>'11111111-1111-4111-8111-'+n.toString(16).padStart(12,'0');
const action={repository:'lirtual/github-actions',repositoryId:123,workflowId:456,
 workflowPath:'.github/workflows/ubuntu.yml',commitSha:'a'.repeat(40),
 type:'session',contractDigest:'b'.repeat(64)};
const executorIdentity=JSON.stringify({repository:action.repository,repositoryId:action.repositoryId,ciWorkflowId:999});
const plan={github_execution_approved:true,github_action_approvals:[action],
 steps:[{id:'launch',uses:'github.run',with:{
  capability:'github.action',action:{...action,ref:'refs/tags/release-v1',inputs:{duration_minutes:5}},
 }}]};
function fixture(){
 const db=new DatabaseSync(':memory:');
 db.exec('PRAGMA foreign_keys=ON');
 for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql','0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql','0025_trigger_context.sql']){
  db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 }
 db.exec(readFileSync(new URL('../migrations/0005_github_workflow_check.sql',import.meta.url),'utf8'));
 db.exec('BEGIN');
 for(const name of ['0006_action_attempt_capabilities.sql','0007_session_executions.sql','0008_session_locator.sql','0009_fixed_sessions.sql','0011_awaited_child_capacity.sql','0019_session_rca_duration.sql','0020_github_action_main_sha.sql','0024_session_deadline.sql']){
  db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 }
 db.exec('COMMIT');
 db.exec(`INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at)
  VALUES('wf','wf','{}',1,'active',1,1);
  INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at)
  VALUES('v','wf','x','{}',1)`);
 db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),'v');
 for(let i=1;i<=6;i++)
  db.prepare(`INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,outcome,created_at,updated_at)
   VALUES(?,'wf','v',?,'x','{}','running',1,1)`).run(run(i),'instance-'+i);
 const adapter={prepare:(sql:string)=>{
  const statement=(args:unknown[])=>({
   first:async()=>db.prepare(sql).get(...args as []),
   all:async()=>({results:db.prepare(sql).all(...args as [])}),
   run:async()=>({meta:{changes:db.prepare(sql).run(...args as []).changes}}),
  });
  return {...statement([]),bind:(...args:unknown[])=>statement(args)};
 }} as any;
 const claim=(index:number,state:'confirmed'|'claimed'|'failed'|'succeeded'|'cancelled',owner:boolean)=>{
  db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,
   capability_id,dispatch_id,state,repository,repository_id,
   workflow_ref,ref,candidate_run_id,candidate_run_attempt,
   owner_run_id,owner_run_attempt,created_at,updated_at)
   VALUES(?,?,'launch','github.action',?,?,?,?,?,?,42,1,?,?,1,1)`)
  .run(run(index+10),run(index),'dispatch-'+index,state,
   action.repository,String(action.repositoryId),action.repository+'/'+action.workflowPath+'@refs/tags/release-v1',
   'refs/tags/release-v1',owner?42:null,owner?1:null);
 };
 return {db,adapter,claim};
}
function freezePlan(f:ReturnType<typeof fixture>,index:number,current:unknown){
 const version="version-"+index;
 f.db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,'wf',?,?,1)").run(version,version,JSON.stringify(current));
 f.db.prepare("UPDATE runs SET version_id=? WHERE id=?").run(version,run(index));
}
function useGenericTemporarySession(f:ReturnType<typeof fixture>){
 // Other, unlisted action types retain the old opt-in fixed/temporary behavior.
 const custom={...action,workflowPath:'.github/workflows/custom-test.yml'};
 const current={...plan,github_action_approvals:[custom],steps:[{...plan.steps[0],
  with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...custom}}}]};
 f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
}

test('five approved Session types are individually singleton under the existing D1 unique key',async()=>{
 const paths=['ubuntu','windows','chrome','code-server','openlist'];
 for(const [index,name] of paths.entries()){
  const f=fixture();
  try{
   const reviewed={...action,workflowPath:'.github/workflows/'+name+'.yml',
    workflowId:action.workflowId+index};
   // Temporary Tailnet hostnames may still be chosen; this does not bypass
   // physical Session singleton admission for the same Action type.
   const inputs={duration_minutes:5,
    ...(name==='ubuntu'||name==='windows'?{session_mode:'temporary'}:{})};
   const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
    with:{...plan.steps[0].with,action:{...reviewed,ref:'refs/tags/release-v1',inputs}}}]};
   f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
    .run(JSON.stringify(current),'v');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved',name);
   assert.equal(f.db.prepare('SELECT fixed_key FROM session_executions').get()?.fixed_key,
    '123:.github/workflows/'+name+'.yml',name);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict',name);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'existing',name);
   f.claim(1,'claimed',true);
   f.db.prepare("UPDATE session_executions SET state='ready',session_url=?")
    .run(name==='chrome'||name==='code-server'||name==='openlist'
     ?'https://'+name+'.sessions.example.invalid':null);
   const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},
    SESSION_DOMAIN:'sessions.example.invalid',
    WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
   const ready=await service.status(run(1));
   assert.equal(ready.sessions?.[0]?.session_mode,'fixed',name);
   if(name==='ubuntu'||name==='windows'){
    assert.equal(ready.sessions?.[0]?.private_hostname,'sa-42-a1',name);
   }else{
    assert.equal(ready.sessions?.[0]?.private_hostname,null,name);
    assert.equal(ready.sessions?.[0]?.session_url,
      'https://'+name+'.sessions.example.invalid',name);
   }
   for(const state of ['stopping','uncertain'] as const){
    f.db.prepare('UPDATE session_executions SET state=?').run(state);
    assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict',
     name+':'+state);
   }
   f.db.prepare("UPDATE step_attempts SET state='succeeded' WHERE run_id=?")
    .run(run(1));
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released',name);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved',name);
  }finally{f.db.close();}
 }
});

test('additional named Ubuntu Profile readers coexist with the fixed writer-free consumer, subject to four slots',async()=>{
 const f=fixture();
 try{
  const freeze=(index:number,inputs:Record<string,unknown>)=>freezePlan(f,index,{...plan,steps:[{
   ...plan.steps[0],with:{...plan.steps[0]!.with,action:{...plan.steps[0]!.with.action,inputs}},
  }]});
  freeze(1,{session_mode:'fixed',duration_minutes:5});
  freeze(2,{session_mode:'temporary',duration_minutes:5,profile_directory:'Default'});
  freeze(3,{session_mode:'temporary',duration_minutes:5,profile_directory:'Profile 1'});
  freeze(4,{session_mode:'temporary',duration_minutes:5,profile_directory:'Profile 2'});
  freeze(5,{session_mode:'temporary',duration_minutes:5,profile_directory:'Default'});
  freeze(6,{session_mode:'temporary',duration_minutes:5});
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(6),'launch'),'fixed_conflict');
  for(const index of [2,3,4])assert.equal(await reservePublishedSessionSlot(f.adapter,run(index),'launch'),'reserved');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'full');
  assert.deepEqual(f.db.prepare('SELECT fixed_key AS k FROM session_executions ORDER BY slot').all().map(x=>x.k),
   ['123:.github/workflows/ubuntu.yml',null,null,null]);
 }finally{f.db.close();}
});

test('different singleton types coexist up to the unchanged global four-slot quota',async()=>{
 const f=fixture();
 try{
  for(const [i,name] of ['ubuntu','windows','chrome','code-server','openlist'].entries()){
   const reviewed={...action,workflowPath:'.github/workflows/'+name+'.yml',
    workflowId:action.workflowId+i};
   const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
    with:{...plan.steps[0].with,action:{...reviewed,ref:'refs/tags/release-v1',
     inputs:{duration_minutes:5}}}}]};
   freezePlan(f,i+1,current);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(i+1),'launch'),
    i===4?'full':'reserved',name);
  }
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM session_executions WHERE state!='terminated'")
   .get()?.count,4);
  f.claim(1,'succeeded',true);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'reserved');
 }finally{f.db.close();}
});

test('fixed Session is unique; nonstandard temporary Sessions retain existing behavior',async()=>{
 const f=fixture();
 try{
  const fixed={...plan,steps:[{...plan.steps[0],with:{...plan.steps[0].with,
   action:{...plan.steps[0].with.action,inputs:{duration_minutes:5,session_mode:'fixed'}}}}]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(fixed),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'existing');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM session_executions').get()?.n,1);
  // Recreating the same workflow path with a new GitHub numeric ID must not
  // obtain the same fixed MagicDNS name while the prior Job is still alive.
  const recreatedAction={...action,workflowId:999};
  const recreated={...fixed,github_action_approvals:[recreatedAction],
   steps:[{...fixed.steps[0],with:{...fixed.steps[0].with,
    action:{...fixed.steps[0].with.action,workflowId:999}}}]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(recreated),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(fixed),'v');
  // SQLite's partial unique constraint, not an advisory read, protects races.
  assert.throws(()=>f.db.prepare(`INSERT INTO session_executions
   (run_id,step_id,slot,fixed_key,state,created_at,updated_at)
   VALUES(?,'launch',2,'123:.github/workflows/ubuntu.yml','ready',1,1)`).run(run(2)));
  f.db.prepare("UPDATE session_executions SET state='stopping' WHERE run_id=?").run(run(1));
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
  f.db.prepare("UPDATE session_executions SET state='uncertain' WHERE run_id=?").run(run(1));
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
  const temporarySameType={...fixed,steps:[{...fixed.steps[0],with:{...fixed.steps[0].with,
   action:{...fixed.steps[0].with.action,inputs:{duration_minutes:5,session_mode:'temporary'}}}}]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
   .run(JSON.stringify(temporarySameType),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'fixed_conflict');
  useGenericTemporarySession(f);
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'reserved');
  assert.equal(f.db.prepare('SELECT fixed_key FROM session_executions WHERE run_id=?').get(run(3))?.fixed_key,null);
  f.claim(1,'claimed',true);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  f.db.prepare("UPDATE step_attempts SET state='cancelled' WHERE run_id=?").run(run(1));
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(fixed),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
  assert.equal(f.db.prepare('SELECT fixed_key FROM session_executions WHERE run_id=?').get(run(2))?.fixed_key,'123:.github/workflows/ubuntu.yml');
 }finally{f.db.close();}
});
test('fixed Windows and Ubuntu provide stable MagicDNS locators only after Ready',async()=>{
 const f=fixture();
 try{
  for(const [platform,index] of [['windows',1],['ubuntu',2]] as const){
   const reviewed={...action,workflowPath:'.github/workflows/'+platform+'.yml',workflowId:456+index};
   const fixed={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
    with:{...plan.steps[0].with,action:{...reviewed,ref:'refs/tags/release-v1',
     inputs:{duration_minutes:5,session_mode:'fixed'}}}}]};
   f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(fixed),'v');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(index),'launch'),'reserved');
   f.claim(index,'claimed',true);
   f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(index));
   const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
   const info=await service.status(run(index));
   assert.equal(info.sessions?.[0]?.private_hostname,'session-'+platform);
   assert.equal(info.sessions?.[0]?.session_mode,'fixed');
  }
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
  const listed=await service.list();
  assert.deepEqual(listed.active_sessions.map(s=>s.session_mode),['fixed','fixed']);
 }finally{f.db.close();}
});
test('four concurrent Sessions reserve distinct slots, fifth denied until physically settled',async()=>{
 const f=fixture();
 try{
  useGenericTemporarySession(f);
  const result=await Promise.all([1,2,3,4].map(i=>reservePublishedSessionSlot(f.adapter,run(i),'launch')));
  assert.deepEqual(result,['reserved','reserved','reserved','reserved']);
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'existing');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'full');
  const slots=f.db.prepare("SELECT slot FROM session_executions WHERE state!='terminated' ORDER BY slot")
   .all().map(x=>x.slot);
  assert.deepEqual(slots,[1,2,3,4]);
  f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(1));
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'full');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  f.claim(1,'claimed',true);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  f.db.prepare("UPDATE step_attempts SET state='succeeded' WHERE run_id=?").run(run(1));
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'already_released');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'reserved');
  assert.equal(f.db.prepare('PRAGMA foreign_key_check').all().length,0);
 }finally{f.db.close();}
});
test('workflow_list reports four durable quota holders even after parent success and allows locating a stuck Run',async()=>{
 const f=fixture();
 try{
  useGenericTemporarySession(f);
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
  const empty=await service.list();
  assert.deepEqual(empty.active_sessions,[]);
  for(let i=1;i<=4;i++)
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(i),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(1));
  f.db.prepare("UPDATE session_executions SET state='uncertain' WHERE run_id=?").run(run(2));
  f.db.prepare("UPDATE session_executions SET state='stopping' WHERE run_id=?").run(run(3));
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  const listed=await service.list();
  assert.deepEqual(await service.list('missing'),{workflows:[],active_sessions:listed.active_sessions});
  const insert=f.db.prepare("INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at,deleted_at) VALUES(?,?,'{}',1,'draft',1,?,?)");
  for(let i=0;i<101;i++)insert.run(run(100+i),'bulk',i+2,null);
  insert.run(run(301),'É中文%_',0,null);
  insert.run(run(302),'é中文xx',0,null);
  insert.run(run(303),'É中文%_',0,1);
  assert.equal((await service.list()).workflows.length,100);
  assert.deepEqual((await service.list('É中文%_')).workflows.map(w=>w.workflow_id),[run(301)]);
  assert.deepEqual((await service.list('é中文')).workflows.map(w=>w.workflow_id),[run(302)]);
  assert.deepEqual((await service.list(run(301).toUpperCase())).workflows.map(w=>w.workflow_id),[run(301)]);
  await assert.rejects(service.list('bulk'),/result_too_large/);
  f.db.prepare('UPDATE workflows SET deleted_at=1 WHERE id=?').run(run(200));
  assert.deepEqual((await service.list('bulk')).workflows.map(w=>w.workflow_id),Array.from({length:100},(_,i)=>run(100+i)));
  assert.equal(listed.active_sessions.length,4);
  assert.deepEqual(listed.active_sessions.map(s=>s.slot),[1,2,3,4]);
  assert.equal(listed.active_sessions[0]?.run_id,run(1));
  assert.equal(listed.active_sessions[0]?.recorded_state,'ready');
  assert.ok(listed.active_sessions.every(s=>!Object.hasOwn(s,'physical_health')));
  assert.equal(listed.active_sessions[1]?.recorded_state,'uncertain');
  assert.equal(listed.active_sessions[2]?.recorded_state,'stopping');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'full');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE step_attempts SET state='succeeded' WHERE run_id=?").run(run(1));
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  const updated=await service.list();
  assert.equal(updated.active_sessions.length,3);
  assert.ok(updated.active_sessions.every(s=>s.run_id!==run(1)));
 }finally{f.db.close();}
});
test('uncertain and stopping Sessions keep capacity until a verified physical terminal',async()=>{
 const f=fixture();
 try{
  useGenericTemporarySession(f);
  for(let i=1;i<=4;i++)assert.equal(await reservePublishedSessionSlot(f.adapter,run(i),'launch'),'reserved');
  f.db.exec("UPDATE session_executions SET state='uncertain' WHERE slot=1");
  f.db.exec("UPDATE session_executions SET state='stopping' WHERE slot=2");
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'full');
  f.claim(2,'failed',false); // Verified failure before OIDC Claim.
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(2),'launch'),'released');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'reserved');
 }finally{f.db.close();}
});
test('publication, identity, and terminal parent are required before Session admission',async()=>{
 const f=fixture();
 try{
  const changed={...plan,github_action_approvals:[]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(changed),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'denied');
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),'v');
  f.db.prepare("UPDATE runs SET outcome='cancelled' WHERE id=?").run(run(1));
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'denied');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'other'),'denied');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM session_executions').get()?.n,0);
 }finally{f.db.close();}
});

test('existing Workflow status and result preserve Session record after parent succeeds',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(1));
  f.db.prepare("UPDATE runs SET outcome='succeeded',start_state='started' WHERE id=?").run(run(1));
  f.db.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
    VALUES(?,'launch','succeeded',1)`).run(run(1));
  const env={DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env;
  const service=new WorkflowService(env);
  const status=await service.status(run(1));
  assert.equal(status.status,'succeeded');
  assert.equal(status.steps[0]?.status,'succeeded');
  assert.equal(status.sessions?.[0]?.recorded_state,'ready');
  assert.ok(!Object.hasOwn(status.sessions![0]!, 'physical_health'));
  assert.equal(status.sessions?.[0]?.private_hostname,null);
  const result=await service.result(run(1));
  assert.equal(result.sessions?.[0]?.recorded_state,'ready');
  assert.ok(!Object.hasOwn(result.sessions![0]!, 'physical_health'));
  assert.equal(result.sessions?.[0]?.private_hostname,null);
 }finally{f.db.close();}
});

test('status provides stable private Tailnet name only for signed Ready, never as online proof',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE session_executions SET state='ready'").run();
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
  const status=await service.status(run(1));
  assert.equal(status.sessions?.[0]?.private_hostname,'sa-42-a1');
  // A fixed Web Session origin is not a Tailnet host.
  const webPlan={...plan,steps:[{...plan.steps[0],with:{...plan.steps[0].with,
    action:{...plan.steps[0].with.action,workflowPath:'.github/workflows/chrome.yml'}}}]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
    .run(JSON.stringify(webPlan),'v');
  const webStatus=await service.status(run(1));
  assert.equal(webStatus.sessions?.[0]?.private_hostname,null);
  f.db.prepare("UPDATE session_executions SET state='stopping'").run();
  const stopping=await service.status(run(1));
  assert.equal(stopping.sessions?.[0]?.private_hostname,null);
 }finally{f.db.close();}
});
test('verified physical GitHub completion after parent Ready still settles and frees Session slot',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(1));
  f.db.prepare("UPDATE runs SET outcome='succeeded',start_state='started' WHERE id=?").run(run(1));
  f.claim(1,'claimed',true);
  let physicalReads=0;
  const settled=await reconcilePersistedGitHubActionAttempt(f.adapter,run(11),'token',
    (database,id,credential)=>inspectPersistedGitHubActionAttempt(database,id,credential,
      async(identity,physicalRunId,physicalAttempt,bearer,ref)=>{
        physicalReads++;
        assert.equal(identity.repository,action.repository);
        assert.equal(physicalRunId,42);
        assert.equal(physicalAttempt,1);
        assert.equal(bearer,'token');
        assert.equal(ref,'refs/tags/release-v1');
        return {state:'completed',conclusion:'success'};
      }));
  assert.equal(settled,'updated');
  assert.equal(physicalReads,1);
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'succeeded');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'succeeded');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
 }finally{f.db.close();}
});

const audience='workflow-github-action';
async function signedReady(claims:Record<string,unknown>={}){
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const jwt=await new SignJWT({
  repository:action.repository,repository_id:'123',
  workflow_ref:action.repository+'/'+action.workflowPath+'@refs/tags/release-v1',
  ref:'refs/tags/release-v1',sha:action.commitSha,
  run_id:'42',run_attempt:'1',event_name:'workflow_dispatch',...claims,
 }).setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 return {jwt,publicKey};
}
test('lost first OIDC Claim 200 is recoverable only by the same signed physical owner',async()=>{
 const f=fixture();
 try{
  f.claim(1,'confirmed',false);
  const {jwt,publicKey}=await signedReady();
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const request=(token:string)=>new Request('https://worker.example/github/action/claim',{
   method:'POST',headers:{authorization:'Bearer '+token},
   body:JSON.stringify({attemptId:run(11)}),
  });
  const first=await handleGithubActionClaimRequest(request(jwt),env,publicKey);
  assert.equal(first.status,200);
  assert.deepEqual(await first.json(),{result:'claimed'});
  // Simulate the first successful HTTP response being lost.
  const duplicate=await handleGithubActionClaimRequest(request(jwt),env,publicKey);
  assert.equal(duplicate.status,200);
  assert.deepEqual(await duplicate.json(),{result:'already_claimed'});
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
  assert.equal(f.db.prepare('SELECT owner_run_id FROM step_attempts').get()?.owner_run_id,42);
  const wrong=await signedReady({run_id:'43'});
  assert.equal((await handleGithubActionClaimRequest(request(wrong.jwt),env,
   wrong.publicKey)).status,403);
  f.db.prepare(`INSERT INTO github_action_cancellations
   (attempt_id,run_id,step_id,cancel_requested_at,cancel_ack)
   VALUES(?,?,?,?,'unknown')`).run(run(11),run(1),'launch',Date.now());
  assert.equal((await handleGithubActionClaimRequest(request(jwt),env,publicKey)).status,403);
  f.db.prepare('DELETE FROM github_action_cancellations').run();
  f.db.prepare("UPDATE runs SET outcome='cancelled' WHERE id=?").run(run(1));
  assert.equal((await handleGithubActionClaimRequest(request(jwt),env,publicKey)).status,403);
 }finally{f.db.close();}
});
test('real signed GitHub Claim is retryable only until persisted dispatch candidate arrives',async()=>{
 const f=fixture();
 try{
  f.claim(1,'confirmed',false);
  f.db.prepare(`UPDATE step_attempts SET state='created',
    candidate_run_id=NULL,candidate_run_attempt=NULL WHERE run_id=?`).run(run(1));
  const signed=await signedReady();
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const req=(jwt:string)=>new Request('https://worker.example/github/action/claim',{
   method:'POST',headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11)}),
  });
  const pending=await handleGithubActionClaimRequest(req(signed.jwt),env,signed.publicKey);
  assert.equal(pending.status,503);
  assert.deepEqual(await pending.json(),{result:'claim_pending'});
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'created');
  assert.equal(f.db.prepare('SELECT owner_run_id FROM step_attempts').get()?.owner_run_id,null);
  const changed=await signedReady({sha:'c'.repeat(40)});
  assert.equal((await handleGithubActionClaimRequest(req(changed.jwt),env,
   changed.publicKey)).status,403);
  f.db.prepare(`UPDATE step_attempts SET state='confirmed',
    candidate_run_id=42,candidate_run_attempt=1 WHERE run_id=?`).run(run(1));
  const accepted=await handleGithubActionClaimRequest(req(signed.jwt),env,signed.publicKey);
  assert.equal(accepted.status,200);
  assert.deepEqual(await accepted.json(),{result:'claimed'});
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
 }finally{f.db.close();}
});
test('pending signed Claim is permanently denied on cancel, wrong publication or ended parent',async()=>{
 const f=fixture();
 try{
  f.claim(1,'confirmed',false);
  f.db.prepare(`UPDATE step_attempts SET state='created',
    candidate_run_id=NULL,candidate_run_attempt=NULL WHERE run_id=?`).run(run(1));
  const signed=await signedReady();
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const req=()=>new Request('https://worker.example/github/action/claim',{
   method:'POST',headers:{authorization:'Bearer '+signed.jwt},
   body:JSON.stringify({attemptId:run(11)}),
  });
  f.db.prepare(`INSERT INTO github_action_cancellations
   (attempt_id,run_id,step_id,cancel_requested_at,cancel_ack)
   VALUES(?,?,?,?,'unknown')`).run(run(11),run(1),'launch',Date.now());
  assert.equal((await handleGithubActionClaimRequest(req(),env,signed.publicKey)).status,403);
  f.db.prepare('DELETE FROM github_action_cancellations').run();
  f.db.prepare("UPDATE runs SET outcome='failed' WHERE id=?").run(run(1));
  assert.equal((await handleGithubActionClaimRequest(req(),env,signed.publicKey)).status,403);
  f.db.prepare("UPDATE runs SET outcome='running' WHERE id=?").run(run(1));
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
   .run(JSON.stringify({...plan,github_action_approvals:[]}), 'v');
  assert.equal((await handleGithubActionClaimRequest(req(),env,signed.publicKey)).status,403);
 }finally{f.db.close();}
});
test('signed Ready must own the exact claimed physical running GitHub Session; duplicate is idempotent',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  let checked=0;
  const inspect=async()=>{
   checked++;return {state:'running' as const};
  };
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',publicKey,inspect),'ready');
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',publicKey,inspect),'already_ready');
  assert.equal(checked,2);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});
test('signed Ready freezes the display deadline and never changes it on replay',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,
   GITHUB_DISPATCH_TOKEN:'token'} as Env;
  const inspect=async()=>({state:'running' as const});
  const request=(deadlineAt?:number)=>new Request('https://worker.example/github/action/ready',{
   method:'POST',headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11),deadlineAt}),
  });
  const deadline=Date.now()+9*60_000;
  assert.deepEqual(await (await handleGithubActionClaimRequest(request(deadline),env,publicKey,inspect)).json(),{result:'ready'});
  assert.equal(f.db.prepare('SELECT deadline_at FROM session_executions').get()?.deadline_at,deadline);
  for(const replay of [deadline+60000,undefined]){
   assert.deepEqual(await (await handleGithubActionClaimRequest(request(replay),env,publicKey,inspect)).json(),{result:'already_ready'});
   assert.equal(f.db.prepare('SELECT deadline_at FROM session_executions').get()?.deadline_at,deadline);
  }
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});
test('first signed physical Ready freezes Session RCA duration; duplicate cannot extend it',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  const inspect=async()=>({state:'running' as const});
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect,undefined,9),'ready');
  assert.equal(f.db.prepare('SELECT rca_duration_minutes FROM session_executions').get()?.rca_duration_minutes,9);
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect,undefined,9),'already_ready');
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect,undefined,10),'denied');
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect,undefined),'denied');
  assert.equal(f.db.prepare('SELECT rca_duration_minutes FROM session_executions').get()?.rca_duration_minutes,9);
 }finally{f.db.close();}
});
test('signed Ready HTTP freezes bounded duration and denies a changed replay',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,
   GITHUB_DISPATCH_TOKEN:'token'} as Env;
  const inspect=async()=>({state:'running' as const});
  const request=(minutes:unknown)=>new Request('https://worker.example/github/action/ready',{
    method:'POST',headers:{authorization:'Bearer '+jwt},
    body:JSON.stringify({attemptId:run(11),durationMinutes:minutes}),
  });
  assert.equal((await handleGithubActionClaimRequest(request(0),env,publicKey,inspect)).status,400);
  assert.equal((await handleGithubActionClaimRequest(request(301),env,publicKey,inspect)).status,400);
  const first=await handleGithubActionClaimRequest(request(9),env,publicKey,inspect);
  assert.equal(first.status,200);
  assert.deepEqual(await first.json(),{result:'ready'});
  const repeat=await handleGithubActionClaimRequest(request(9),env,publicKey,inspect);
  assert.deepEqual(await repeat.json(),{result:'already_ready'});
  assert.equal((await handleGithubActionClaimRequest(request(10),env,publicKey,inspect)).status,403);
  assert.equal(f.db.prepare('SELECT rca_duration_minutes FROM session_executions').get()?.rca_duration_minutes,9);
 }finally{f.db.close();}
});
test('lost Ready HTTP receipt is idempotent even after parent Workflow succeeded',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  const inspect=async()=>({state:'running' as const});
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect),'ready');
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  // The first response can be lost after a durable D1 Ready and parent
  // completion. A signed duplicate must not be treated as a new late Ready.
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,
   GITHUB_DISPATCH_TOKEN:'token'} as Env;
  const request=()=>new Request('https://worker.example/github/action/ready',{
   method:'POST',headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11)}),
  });
  const retry=await handleGithubActionClaimRequest(request(),env,publicKey,inspect);
  assert.equal(retry.status,200);
  assert.deepEqual(await retry.json(),{result:'already_ready'});
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
  // Replay exception must never reopen a first Claim for the finished Run.
  assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,run(11),jwt,
   audience,publicKey),false);
  // A cancelled or stopping session cannot recover Ready via replay.
  f.db.prepare("UPDATE session_executions SET state='stopping'").run();
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,
   'token',publicKey,inspect),'denied');
 }finally{f.db.close();}
});
test('terminal parent never authorizes a first late signed Ready',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  const {jwt,publicKey}=await signedReady();
  let fetched=0;
  const outcome=await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,async()=>{fetched++;return {state:'running'};});
  assert.equal(outcome,'denied');
  assert.equal(fetched,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
 }finally{f.db.close();}
});
test('queued GitHub job cannot acquire first OIDC Claim after a durable cancellation intent',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'confirmed',false);
  const {jwt,publicKey}=await signedReady();
  let raced=0;
  // Insert cancellation between JWT + immutable Plan verification and the
  // Claim UPDATE to prove the single SQL CAS (not merely an earlier SELECT)
  // fences privilege after cancellation has been durably committed.
  const db={prepare:(sql:string)=>{
   const prepared=f.adapter.prepare(sql);
   if(sql.includes("UPDATE step_attempts")&&sql.includes("SET state='claimed'"))
    return {bind:(...args:unknown[])=>{
     const bound=prepared.bind(...args);
     return {run:async()=>{
      raced++;
      f.db.prepare(`INSERT INTO github_action_cancellations
       (attempt_id,run_id,step_id,cancel_requested_at,cancel_ack)
       VALUES(?,?,?,?,'unknown')`).run(run(11),run(1),'launch',Date.now());
      return bound.run();
     }};
    }};
   return prepared;
  }} as unknown as D1Database;
  const claimed=await verifyAndClaimPinnedGitHubAction(db,run(11),jwt,
   audience,publicKey);
  assert.equal(claimed,false);
  assert.equal(raced,1);
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'confirmed');
  assert.equal(f.db.prepare('SELECT owner_run_id FROM step_attempts').get()?.owner_run_id,null);
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,
   'token',publicKey,async()=>({state:'running'})),'denied');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});
test('cancel intent committed during physical readback prevents a late signed Ready CAS',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  let inspections=0;
  const status=await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,async()=>{
    inspections++;
    // The cancel POST has not yet been sent, and Session state is still
    // 'queued': the intent itself MUST fence a concurrent signed Ready.
    f.db.prepare(`INSERT INTO github_action_cancellations
      (attempt_id,run_id,step_id,cancel_requested_at,cancel_ack)
      VALUES(?,?,?,?,'unknown')`).run(run(11),run(1),'launch',Date.now());
    return {state:'running'};
   });
  assert.equal(inspections,1);
  assert.equal(status,'denied');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  // Cancellation intent also disallows idempotent Ready response in the
  // interval before the Session row is updated to 'stopping'.
  f.db.prepare("UPDATE session_executions SET state='ready'").run();
  const replay=await recordSignedSessionReady(f.adapter,run(11),jwt,audience,
   'token',publicKey,async()=>({state:'running'}));
  assert.equal(replay,'denied');
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  const terminalParentReplay=await recordSignedSessionReady(f.adapter,run(11),jwt,
   audience,'token',publicKey,async()=>({state:'running'}));
  assert.equal(terminalParentReplay,'denied');
 }finally{f.db.close();}
});
test('bad signed identity, unclaimed owner, unknown or ended physical Job cannot set Ready',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  const good=await signedReady();
  let polls=0;
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),good.jwt,audience,'token',
    good.publicKey,async()=>{polls++;return {state:'running'};}),'denied');
  f.claim(1,'claimed',true);
  const wrong=await signedReady({sha:'c'.repeat(40)});
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),wrong.jwt,audience,'token',
    wrong.publicKey,async()=>{polls++;return {state:'running'};}),'denied');
  assert.equal(polls,0);
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),good.jwt,audience,'token',
    good.publicKey,async()=>({state:'unknown'})),'physical_unconfirmed');
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),good.jwt,audience,'token',
    good.publicKey,async()=>({state:'queued'})),'physical_unconfirmed');
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),good.jwt,audience,'token',
    good.publicKey,async()=>({state:'completed',conclusion:'failure'})),'denied');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  f.db.prepare("UPDATE session_executions SET state='stopping'").run();
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),good.jwt,audience,'token',
    good.publicKey,async()=>({state:'running'})),'denied');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
 }finally{f.db.close();}
});
test('HTTP Ready is OIDC-only and returns no private credentials; wake is advisory',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  let notifications=0;
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,
   GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW:{get:async()=>({sendEvent:async()=>{notifications++;}})}} as unknown as Env;
  const url='https://worker.example/github/action/ready';
  const request=()=>new Request(url,{method:'POST',headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11)})});
  const inspect=async()=>({state:'running' as const});
  const response=await handleGithubActionClaimRequest(request(),env,publicKey,inspect);
  assert.equal(response.status,200);
  assert.deepEqual(await response.json(),{result:'ready'});
  assert.equal(notifications,1);
  const repeat=await handleGithubActionClaimRequest(request(),env,publicKey,inspect);
  assert.equal(repeat.status,200);
  assert.deepEqual(await repeat.json(),{result:'already_ready'});
  assert.equal(notifications,1);
  const bad=await handleGithubActionClaimRequest(new Request(url,{method:'POST',
   headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11),access_token:'forged'})}),env,publicKey,inspect);
  assert.equal(bad.status,400);
 }finally{f.db.close();}
});

test('Session dispatches once, signed GitHub Claim and Ready complete startup but keep slot',async()=>{
 const f=fixture();
 try{
  const {jwt,publicKey}=await signedReady();
  let attemptId='',posts=0,waits=0;
  const http=async(request:Request):Promise<Response>=>{
   const path=new URL(request.url).pathname;
   if(path.endsWith('/git/ref/tags/release-v1'))
    return Response.json({ref:'refs/tags/release-v1',object:{type:'commit',sha:action.commitSha}});
   if(request.method==='POST'){
    posts++;
    const payload=await request.json() as {ref:string;inputs:{attempt_id:string;capability_id:string}};
    attemptId=payload.inputs.attempt_id;
    assert.equal(payload.inputs.capability_id,'github.action');
    assert.equal(payload.ref,'release-v1');
    return Response.json({workflow_run_id:42});
   }
   assert.ok(path.endsWith('/actions/runs/42'));
   return Response.json({
    id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:action.repository},
    path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
    event:'workflow_dispatch',status:'in_progress',conclusion:null,
   });
  };
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
   waitForEvent:async()=>{
    waits++;
    assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,attemptId,
      jwt,audience,publicKey),true);
    assert.equal(await recordSignedSessionReady(f.adapter,attemptId,jwt,audience,
      'token',publicKey,async()=>({state:'running'})),'ready');
    return {attemptId};
   },
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const outcome=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0],run(1),workflow,http);
  assert.deepEqual(outcome,{status:'succeeded',output:{session:{recorded_state:'ready'}}});
  assert.equal(posts,1);
  assert.equal(waits,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'running');
 }finally{f.db.close();}
});
test('pre-Ready physical terminal is a verified failure, not an indeterminate terminated Session',async()=>{
 for(const [attemptState,sessionState,physicalCancels,expected] of [
  ['failed','terminated',false,'github_session_ended_before_ready'],
  ['claimed','stopping',true,'github_session_ended_before_ready'],
  ['claimed','stopping',false,'github_session_ready_unconfirmed'],
 ] as const){
  const f=fixture();
  try{
   const {jwt,publicKey}=await signedReady();
   let attemptId='',waits=0,posts=0;
   const http=async(request:Request):Promise<Response>=>{
    const path=new URL(request.url).pathname;
    if(path.endsWith('/git/ref/tags/release-v1'))
     return Response.json({ref:'refs/tags/release-v1',
      object:{type:'commit',sha:action.commitSha}});
    if(request.method==='POST'){
     posts++;
     const payload=await request.json() as {inputs:{attempt_id:string}};
     attemptId=payload.inputs.attempt_id;
     return Response.json({workflow_run_id:42});
    }
    return Response.json({
     id:42,workflow_id:456,run_attempt:1,
     repository:{id:123,full_name:action.repository},
     path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
     event:'workflow_dispatch',status:physicalCancels&&waits>=2?'completed':'in_progress',
     conclusion:physicalCancels&&waits>=2?'cancelled':null,
    });
   };
   const workflow={
    do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
    waitForEvent:async()=>{
     if(++waits>1)return {attemptId};
     assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,
      attemptId,jwt,audience,publicKey),true);
     // Simulates an independently verified physical terminal racing the
     // next native Ready poll, or an unverified cancellation respectively.
     f.db.prepare('UPDATE step_attempts SET state=? WHERE attempt_id=?')
      .run(attemptState,attemptId);
     f.db.prepare('UPDATE session_executions SET state=? WHERE run_id=?')
      .run(sessionState,run(1));
     return {attemptId};
    },
   } as unknown as WorkflowStep;
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
    WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
   const outcome=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
    (plan as unknown as Plan).steps[0],run(1),workflow,http);
   assert.deepEqual(outcome,{status:expected==='github_session_ended_before_ready'?'failed':'indeterminate',
    error_code:expected});
   assert.equal(posts,1);
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,
    expected==='github_session_ended_before_ready'?'terminated':'stopping');
   if(physicalCancels)assert.equal(waits,2);
   if(expected==='github_session_ready_unconfirmed')assert.equal(waits,30);
  }finally{f.db.close();}
 }
});
test('fifth Session is rejected before any GitHub outbound request',async()=>{
 const f=fixture();
 try{
  useGenericTemporarySession(f);
  for(let i=1;i<=4;i++)
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(i),'launch'),'reserved');
  let requests=0;
  const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const outcome=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0],run(5),workflow,async()=>{
     requests++;return new Response(null,{status:500});
   });
  assert.equal(outcome.status,'failed');
  assert.equal(outcome.error_code,'github_session_capacity_exceeded');
  assert.equal(requests,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM session_executions').get()?.n,4);
 }finally{f.db.close();}
});

test('workflow_status reconciles a Ready Session after parent success and releases slot only on physical terminal',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready'").run();
  f.db.prepare("UPDATE runs SET outcome='succeeded',start_state='started' WHERE id=?").run(run(1));
  f.claim(1,'claimed',true);
  let inspected=0;
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   inspected++;
   const req=input instanceof Request?input:new Request(input);
   assert.ok(new URL(req.url).pathname.endsWith('/actions/runs/42'));
   return Response.json({
    id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:action.repository},
    path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
    event:'workflow_dispatch',status:'completed',conclusion:'failure',
   });
  };
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   GITHUB_DISPATCH_TOKEN:'token'} as unknown as Env);
  const result=await service.status(run(1));
  assert.equal(inspected,1);
  assert.equal(result.status,'succeeded');
  assert.equal(result.sessions?.[0]?.recorded_state,'terminated');
  assert.equal(result.sessions?.[0]?.attempt_state,'failed');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('renamed executor reconciles the historical Ready holder by ID without rewriting its approval',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready'").run();
  f.db.prepare("UPDATE runs SET outcome='succeeded',start_state='started' WHERE id=?").run(run(1));
  f.claim(1,'claimed',true);
  const current={...action,repository:'another-owner/renamed-actions'};
  const nextPlan={...plan,github_action_approvals:[current],steps:[{...plan.steps[0],
   with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...current}}}]};
  freezePlan(f,2,nextPlan);
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
  const historical=f.db.prepare("SELECT plan FROM workflow_versions WHERE id='v'").get()?.plan;
  let inspected=0;
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   inspected++;
   const req=input instanceof Request?input:new Request(input);
   assert.equal(req.url,'https://api.github.com/repositories/123/actions/runs/42');
   assert.equal(req.method,'GET');assert.equal(req.redirect,'manual');
   return Response.json({id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:current.repository},path:action.workflowPath,
    head_branch:'release-v1',head_sha:action.commitSha,event:'workflow_dispatch',
    status:'completed',conclusion:'success'});
  };
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},
   WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository:current.repository,repositoryId:123,ciWorkflowId:999}),
   GITHUB_DISPATCH_TOKEN:'token'} as unknown as Env);
  const result=await service.status(run(1));
  assert.equal(inspected,1);
  assert.equal(result.status,'succeeded');
  assert.equal(result.sessions?.[0]?.recorded_state,'terminated');
  assert.equal(result.sessions?.[0]?.attempt_state,'succeeded');
  assert.equal(f.db.prepare("SELECT plan FROM workflow_versions WHERE id='v'").get()?.plan,historical);
  assert.equal(f.db.prepare('SELECT repository FROM step_attempts WHERE run_id=?').get(run(1))?.repository,action.repository);
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('GitHub status outage cannot release Session quota even if parent succeeded',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready'").run();
  f.db.prepare("UPDATE runs SET outcome='succeeded',start_state='started' WHERE id=?").run(run(1));
  f.claim(1,'claimed',true);
  globalThis.fetch=async()=>new Response(null,{status:503});
  const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   GITHUB_DISPATCH_TOKEN:'token'} as unknown as Env);
  const result=await service.status(run(1));
  assert.equal(result.sessions?.[0]?.recorded_state,'ready');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});

test('normal cancel is one-shot and 202 never releases Session capacity; force is separately timed',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  let clock=500_000;
  const observed=async()=>({state:'running' as const});
  const requests:string[]=[];
  const http=async(req:Request)=>{
   assert.equal(req.method,'POST');
   assert.equal(req.redirect,'manual');
   assert.equal(req.headers.get('authorization'),'Bearer token');
   requests.push(new URL(req.url).pathname);
   return new Response(null,{status:202});
  };
  const invoke=(force=false)=>requestGitHubActionCancellation(f.adapter,run(1),'launch',
   'token',force,http,observed,()=>clock);
  assert.equal(await invoke(true),'normal_required');
  assert.equal(await invoke(),'cancel_requested');
  assert.equal(await invoke(),'already_requested');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  clock+=FORCE_CANCEL_DELAY_MS-1;
  assert.equal(await invoke(true),'too_early');
  clock++;
  assert.equal(await invoke(true),'force_requested');
  assert.equal(await invoke(true),'already_force_requested');
  assert.deepEqual(requests,[
   '/repositories/123/actions/runs/42/cancel',
   '/repositories/123/actions/runs/42/force-cancel',
  ]);
  const record=f.db.prepare('SELECT cancel_ack,force_ack FROM github_action_cancellations').get();
  assert.equal(record?.cancel_ack,'accepted');
  assert.equal(record?.force_ack,'accepted');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
 }finally{f.db.close();}
});
test('durable cancel intent still sends exactly one POST if advisory stopping write fails',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  let writes=0,posts=0;
  const db={prepare:(sql:string)=>{
   if(sql.includes("UPDATE session_executions SET state='stopping'")){
    writes++;
    throw Error('D1 temporary state-update failure');
   }
   return f.adapter.prepare(sql);
  }} as unknown as D1Database;
  const result=await requestGitHubActionCancellation(db,run(1),'launch','token',false,
   async(request)=>{
    posts++;
    assert.ok(new URL(request.url).pathname.endsWith('/actions/runs/42/cancel'));
    return new Response(null,{status:202});
   },async()=>({state:'running'}));
  assert.equal(result,'cancel_requested');
  assert.equal(writes,1);
  assert.equal(posts,1);
  assert.equal(f.db.prepare('SELECT cancel_ack FROM github_action_cancellations').get()?.cancel_ack,'accepted');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  const {jwt,publicKey}=await signedReady();
  // Cancellation intent is sufficient to fence new Ready, independently
  // of the secondary Session state write that failed.
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,
   'token',publicKey,async()=>({state:'running'})),'denied');
  assert.equal(await requestGitHubActionCancellation(f.adapter,run(1),'launch',
   'token',false,async()=>{posts++;throw Error('duplicate POST');},
   async()=>({state:'running'})),'already_requested');
  assert.equal(posts,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});
test('lost GitHub cancellation ACK is not retried; no unverified force or quota release',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  let calls=0,clock=500_000;
  const http=async()=>{calls++;throw Error('transport failed after POST');};
  const inspect=async()=>({state:'running' as const});
  const invoke=(force=false)=>requestGitHubActionCancellation(f.adapter,run(1),'launch',
   'token',force,http,inspect,()=>clock);
  assert.equal(await invoke(),'cancel_unknown');
  assert.equal(await invoke(),'already_requested');
  assert.equal(calls,1);
  clock+=FORCE_CANCEL_DELAY_MS;
  assert.equal(await invoke(true),'force_unknown');
  assert.equal(await invoke(true),'already_force_requested');
  assert.equal(calls,2);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
 }finally{f.db.close();}
});
test('a confirmed GitHub terminal cancels without POST, releases quota, and never corrupts parent',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  let calls=0;
  const result=await requestGitHubActionCancellation(f.adapter,run(1),'launch',
   'token',false,async()=>{calls++;throw Error('must not POST');},
   async()=>({state:'completed' as const,conclusion:'cancelled' as const}));
  assert.equal(result,'terminal_confirmed');
  assert.equal(calls,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'cancelled');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'succeeded');
 }finally{f.db.close();}
});
test('ambiguous physical identity denies GitHub POST and keeps Session Ready',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.exec("UPDATE session_executions SET state='ready'");
  f.claim(1,'claimed',true);
  let calls=0;
  const state=await requestGitHubActionCancellation(f.adapter,run(1),'launch',
   'token',false,async()=>{calls++;throw Error('should not send');},
   async()=>({state:'identity_mismatch' as const}));
  assert.equal(state,'physical_unconfirmed');
  assert.equal(calls,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM github_action_cancellations').get()?.n,0);
 }finally{f.db.close();}
});

test('native Workflow keeps monitoring physical Session after parent Ready without a user status query',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready',updated_at=?").run(Date.now());
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  f.claim(1,'claimed',true);
  let observations=0,sleeps=0;
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   const request=input instanceof Request?input:new Request(input);
   assert.equal(request.method,'GET');
   observations++;
   return Response.json({
    id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:action.repository},
    path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
    event:'workflow_dispatch',status:observations===1?'in_progress':'completed',
    conclusion:observations===1?null:'success',
   });
  };
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
   sleep:async()=>{sleeps++;},
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),workflow,3),'terminated');
  assert.equal(observations,2);
  assert.equal(sleeps,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'succeeded');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('native entry resumes the cached Session watcher after business terminal state without replaying effects',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET state='ready',updated_at=?").run(Date.now());
  f.db.prepare("UPDATE runs SET outcome='succeeded',result=? WHERE id=?").run(JSON.stringify({ready:true}),run(1));
  f.claim(1,'claimed',true);
  let observations=0,sleeps=0;
  const cache=new Map<string,unknown>();
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   const request=input instanceof Request?input:new Request(input);
   assert.equal(request.method,'GET');
   assert.ok(request.url.endsWith('/actions/runs/42'));
   observations++;
   return Response.json({id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:action.repository},path:action.workflowPath,
    head_branch:'release-v1',head_sha:action.commitSha,event:'workflow_dispatch',
    status:observations===1?'in_progress':'completed',conclusion:observations===1?null:'success'});
  };
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  const native={
   do:async(name:string,_opts:unknown,cb:()=>Promise<unknown>)=>{
    assert.match(name,/^session-watch-check-/,'no business step may replay');
    if(!cache.has(name))cache.set(name,await cb());
    return cache.get(name);
   },
   sleep:async(name:string)=>{
    assert.equal(name,'session-watch-sleep-0');
    if(!cache.has(name)){cache.set(name,null);sleeps++;throw Error('simulated native suspension');}
   },
  } as unknown as WorkflowStep;
  // The previous invocation already committed its business result and first
  // watcher checkpoint. On wake the platform starts run() again, not this loop.
  await assert.rejects(watchPersistedSessions(env,run(1),native,3),/simulated native suspension/);
  assert.equal(observations,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
  await new WorkflowOrchestrator({} as ExecutionContext,env).run({payload:{run_id:run(1)}} as Parameters<InstanceType<typeof WorkflowOrchestrator>['run']>[0],native);
  assert.equal(observations,2,'resumed entry must reconcile the physical terminal');
  assert.equal(sleeps,1,'the existing durable sleep must not restart');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'succeeded');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'succeeded');
  assert.equal(f.db.prepare('SELECT result FROM runs WHERE id=?').get(run(1))?.result,JSON.stringify({ready:true}));
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,1);
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('native Session lifecycle distinguishes business compensation from monitoring failure',async t=>{
 for(const example of [
  {name:'successful Saga monitor fault',policy:['failure','cancel'],businessFailure:false,watchFault:true,watch:true,rollback:false},
  {name:'cancel-only Saga business failure',policy:['cancel'],businessFailure:true,watchFault:false,watch:true,rollback:false},
  {name:'cancel-only Saga failed business and monitor',policy:['cancel'],businessFailure:true,watchFault:true,watch:true,rollback:false},
  {name:'failure Saga business failure',policy:['failure'],businessFailure:true,watchFault:false,watch:false,rollback:true},
  {name:'non-Saga monitor fault',policy:[],businessFailure:false,watchFault:true,watch:true,rollback:false},
  {name:'declared cancellation permits rollback',policy:['cancel'],businessFailure:false,cancelled:true,watchFault:true,watch:true,rollback:true},
  {name:'undeclared cancellation does not permit rollback',policy:['failure'],businessFailure:false,cancelled:true,watchFault:true,watch:true,rollback:false},
 ])await t.test(example.name,async()=>{
  const f=fixture(),originalFetch=globalThis.fetch;
  const cancelled='cancelled' in example&&example.cancelled;
  try{
   const current={...plan,name:'Lifecycle regression',steps:[{...plan.steps[0],needs:[],with:{...plan.steps[0].with,
    action:{...plan.steps[0].with.action,inputs:{duration_minutes:5,session_mode:'temporary'}}},
    ...(example.policy.length?{compensate:{kind:'github.session.cancel'}}:{})},
    {id:'finish',uses:'result.emit',needs:['launch'],with:{data:'business result'}}],
    ...(example.policy.length?{saga:{on:example.policy},saga_compensation_approved:true}:{})};
   f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   f.db.prepare("UPDATE session_executions SET state='ready',updated_at=?").run(Date.now());
   f.claim(1,'claimed',true);
   let observations=0,posts=0,watches=0,businessSteps=0;
   const rollbacks:Array<()=>Promise<void>>=[];
   globalThis.fetch=async(input:RequestInfo|URL)=>{
    const request=input instanceof Request?input:new Request(input);
    if(request.method==='POST'){posts++;return new Response(null,{status:202});}
    assert.ok(request.url.endsWith('/actions/runs/42'));
    observations++;
    return Response.json({id:42,workflow_id:456,run_attempt:1,
     repository:{id:123,full_name:action.repository},path:action.workflowPath,
     head_branch:'release-v1',head_sha:action.commitSha,event:'workflow_dispatch',
     status:example.rollback?'in_progress':'completed',conclusion:example.rollback?null:'success'});
   };
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
    WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'test'} as Env;
   const native={do:async(name:string,_opts:unknown,cb:()=>Promise<unknown>,options?:{rollback:()=>Promise<void>})=>{
    if(name.startsWith('session-watch-check-')){watches++;if(example.watchFault)throw Error('native monitor failed');return cb();}
    businessSteps++;
    if(name==='github-session-dispatch-launch')return {status:'confirmed',attemptId:run(11)};
    if(options?.rollback)rollbacks.push(options.rollback);
    if(name==='workflow-finish'){
     if(cancelled)f.db.prepare("UPDATE runs SET outcome='cancelled' WHERE id=?").run(run(1));
     if(example.businessFailure)return {status:'failed',error_code:'test_business_failure'};
    }
    return cb();
   },sleep:async()=>{throw Error('unexpected sleep');}} as unknown as WorkflowStep;
   const execute=()=>new WorkflowOrchestrator({} as ExecutionContext,env).run({payload:{run_id:run(1)}} as Parameters<InstanceType<typeof WorkflowOrchestrator>['run']>[0],native);
   const expectedError=example.watchFault?/native monitor failed/:example.rollback?/saga_compensation_trigger/:null;
   if(expectedError)await assert.rejects(execute(),expectedError);else await execute();
   assert.equal(watches,example.watch?1:0);
   assert.equal(rollbacks.length,example.policy.length?1:0,'native compensation registration is exercised');
   const saved=f.db.prepare('SELECT outcome,result FROM runs WHERE id=?').get(run(1));
   assert.equal(saved?.outcome,cancelled?'cancelled':example.businessFailure?'failed':'succeeded');
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,example.watch&&!example.watchFault?'terminated':'ready');
   const before=businessSteps;
   if(expectedError)await assert.rejects(execute(),expectedError);else await execute();
   assert.equal(watches,example.watch?2:0);
   assert.equal(businessSteps,before,'terminal reentry never runs a business step');
   assert.deepEqual(f.db.prepare('SELECT outcome,result FROM runs WHERE id=?').get(run(1)),saved);
   if(example.watchFault||example.rollback)for(const rollback of rollbacks)await rollback();
   assert.equal(posts,example.rollback?1:0,'only declared business failure or cancellation authorizes rollback');
   assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,1);
   assert.equal(observations>0,example.rollback||!example.watchFault);
  }finally{globalThis.fetch=originalFetch;f.db.close();}
 });
});
test('native monitor never reports success on an unverified active Session',async t=>{
 for(const fault of ['sleep','exhausted','missing token'] as const)await t.test(fault,async()=>{
  const f=fixture();
  try{
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   f.db.prepare("UPDATE session_executions SET state='ready' WHERE run_id=?").run(run(1));
   f.db.prepare("UPDATE runs SET outcome='succeeded',result='true' WHERE id=?").run(run(1));
   f.claim(1,'claimed',true);
   let checks=0,sleeps=0;
   const native={do:async(name:string)=>{assert.match(name,/^session-watch-check-/);checks++;return 1;},
    sleep:async()=>{sleeps++;if(fault==='sleep')throw Error('native sleep failure');}} as unknown as WorkflowStep;
   const env={DB:f.adapter,...(fault==='missing token'?{}:{GITHUB_DISPATCH_TOKEN:'token'})} as Env;
   const execute=()=>new WorkflowOrchestrator({} as ExecutionContext,env).run({payload:{run_id:run(1)}} as Parameters<InstanceType<typeof WorkflowOrchestrator>['run']>[0],native);
   await assert.rejects(execute(),fault==='sleep'?/native sleep failure/:/session_watch_unconfirmed/);
   assert.equal(checks,fault==='sleep'?1:fault==='exhausted'?144:0);
   assert.equal(sleeps,fault==='sleep'?1:fault==='exhausted'?143:0);
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'ready');
   assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
   assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(run(1))?.outcome,'succeeded');
   assert.equal(f.db.prepare('SELECT result FROM runs WHERE id=?').get(run(1))?.result,'true');
   if(fault==='missing token'){
    f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(2));
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({payload:{run_id:run(2)}} as Parameters<InstanceType<typeof WorkflowOrchestrator>['run']>[0],native);
    assert.equal(checks,0,'a skipped Session with no reservation needs no monitor token');
   }
  }finally{f.db.close();}
 });
});
test('watcher requests normal expiry cancellation once but never force or release on active job',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE session_executions SET state='ready',updated_at=1000").run();
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  const time=1000+5*60_000+SESSION_READY_GRACE_MS;
  let posts=0,reads=0;
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   const req=input instanceof Request?input:new Request(input);
   if(req.method==='POST'){
    assert.ok(new URL(req.url).pathname.endsWith('/actions/runs/42/cancel'));
    posts++;return new Response(null,{status:202});
   }
   reads++;
   return Response.json({id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:action.repository},
    path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
    event:'workflow_dispatch',status:'in_progress',conclusion:null});
  };
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>time),'unverified');
  assert.equal(posts,1);
  assert.ok(reads>=2);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
  assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>time+1),'unverified');
  assert.equal(posts,1);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('unconfirmed dispatch or GitHub outage retains four-slot reservation without false expiry',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  let sleeps=0;
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
   sleep:async()=>{sleeps++;},
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),workflow,2),'unverified');
  assert.equal(sleeps,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('fallback elapsed-time rule cannot shorten true job duration and rejects invalid limits',()=>{
 assert.equal(sessionCancellationDue({state:'ready',created_at:100,updated_at:1000,duration_minutes:300},
  1000+300*60_000+SESSION_READY_GRACE_MS-1),false);
 assert.equal(sessionCancellationDue({state:'ready',created_at:100,updated_at:1000,duration_minutes:300},
  1000+300*60_000+SESSION_READY_GRACE_MS),true);
 assert.equal(sessionCancellationDue({state:'ready',created_at:100,updated_at:1000,duration_minutes:301},1e12),false);
 assert.equal(sessionCancellationDue({state:'stopping',created_at:100,updated_at:1000,duration_minutes:5},1e12),false);
});

test('abandoned pre-Attempt reservation is released only after terminal parent and 30-minute grace',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET created_at=1000 WHERE run_id=?").run(run(1));
  const expiredAt=1000+30*60_000;
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(1),'launch',expiredAt),false);
  f.db.prepare("UPDATE runs SET outcome='indeterminate' WHERE id=?").run(run(1));
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(1),'launch',999),false);
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(1),'launch',expiredAt),true);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
 }finally{f.db.close();}
});
test('a registered unknown-dispatch Attempt keeps Session quota after parent failure',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE step_attempts SET state='dispatch_unknown',owner_run_id=NULL,owner_run_attempt=NULL,candidate_run_id=NULL,candidate_run_attempt=NULL WHERE run_id=?").run(run(1));
  f.db.prepare("UPDATE session_executions SET created_at=1000").run();
  f.db.prepare("UPDATE runs SET outcome='indeterminate' WHERE id=?").run(run(1));
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(1),'launch',50000000),false);
  const step={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),step,1,()=>50000000),'unverified');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});
test('unattended watcher reclaims confirmed never-dispatched reservation without a GitHub request',async()=>{
 const f=fixture(),oldFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.db.prepare("UPDATE session_executions SET created_at=1000").run();
  f.db.prepare("UPDATE runs SET outcome='indeterminate' WHERE id=?").run(run(1));
  globalThis.fetch=async()=>{throw Error('must not contact GitHub without an Attempt');};
  const step={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),step,1,()=>3000000),'terminated');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
 }finally{globalThis.fetch=oldFetch;f.db.close();}
});
test('transient D1 outage does not permanently stop unattended Session reconciliation',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare("UPDATE session_executions SET state='ready',updated_at=?").run(Date.now());
  f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
  let failures=0,sleeps=0,reads=0;
  const db={prepare:(sql:string)=>{
   if(sql.includes("a.attempt_id,v.plan,r.inputs AS run_inputs")&&failures++===0)
    throw Error('transient D1 outage');
   return f.adapter.prepare(sql);
  }} as unknown as D1Database;
  globalThis.fetch=async()=>{
   reads++;
   return Response.json({
    id:42,workflow_id:456,run_attempt:1,
    repository:{id:123,full_name:action.repository},
    path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
    event:'workflow_dispatch',status:'completed',conclusion:'success',
   });
  };
  const step={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
   sleep:async()=>{sleeps++;},
  } as unknown as WorkflowStep;
  const env={DB:db,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),step,3),'terminated');
  assert.equal(sleeps,1);
  assert.equal(reads,1);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});

test('historical tagged Session Plan cannot accept a new Run',async()=>{
 const f=fixture();
 try{
  f.db.prepare("UPDATE workflows SET active_version_id='v' WHERE id='wf'").run();
  let created=0;
  const env={DB:f.adapter,
   GITHUB_DISPATCH_TOKEN:'private-test-token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-action',
   WORKFLOW:{create:async()=>{created++;}}
  } as unknown as Env;
  const service=new WorkflowService(env);
  const before=f.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n;
  const beforePlan=f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get('v')?.plan;
  await assert.rejects(service.start('wf',{},'reviewed-session-admission'),
    /tagged_plan_admission_retired/);
  assert.equal(created,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n,before);
  assert.equal(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get('v')?.plan,beforePlan);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM session_executions').get()?.n,0);
 }finally{f.db.close();}
});
test('Session admission fails before Run reservation if the Action executor is not configured',async()=>{
 const f=fixture();
 try{
  f.db.prepare("UPDATE workflows SET active_version_id='v' WHERE id='wf'").run();
  const current=JSON.parse(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get('v')?.plan as string);
  current.steps[0].with.action.ref='refs/heads/main';
  current.triggers=[{type:'manual'}];
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
  let created=0;
  const env={DB:f.adapter,WORKFLOW:{create:async()=>{created++;}}} as unknown as Env;
  const service=new WorkflowService(env);
  const before=f.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n;
  await assert.rejects(service.start('wf',{}),/github_action_executor_not_configured/);
  assert.equal(created,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM runs').get()?.n,before);
 }finally{f.db.close();}
});

test('definitively rejected GitHub dispatch releases a Session slot with no physical Run',async t=>{
 const warning=t.mock.method(console,'warn',()=>{});
 const f=fixture();
 try{
  const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  let posts=0;
  const response=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0],run(1),workflow,async req=>{
    if(req.method==='GET')return Response.json({ref:'refs/tags/release-v1',
      object:{type:'commit',sha:action.commitSha}});
    posts++;return Response.json({message:'Actions has been disabled for this repository',errors:['private-token']},
     {status:422,headers:{'x-github-request-id':'AB12:CD34:EF56:1234'}});
   });
  assert.deepEqual(response,{status:'failed',error_code:'github_session_dispatch_rejected'});
  assert.equal(posts,1);
  const events=warning.mock.calls.filter(call=>call.arguments[0]==='workflow_github_dispatch_rejected');
  assert.equal(events.length,1);
  const evidence=JSON.parse(events[0].arguments[1] as string);
  assert.deepEqual(evidence,{run_id:run(1),step_id:'launch',
   attempt_id:f.db.prepare('SELECT attempt_id FROM step_attempts').get()?.attempt_id,
   http_status:422,reason:'actions_disabled_repository',request_id:'AB12:CD34:EF56:1234'});
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'rejected');
  assert.equal(f.db.prepare('SELECT candidate_run_id FROM step_attempts').get()?.candidate_run_id,null);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
 }finally{f.db.close();}
});
test('unattended watcher frees definitely rejected dispatch if native Workflow died before release',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'confirmed',false);
  f.db.prepare(`UPDATE step_attempts SET state='rejected',
    candidate_run_id=NULL,candidate_run_attempt=NULL WHERE run_id=?`).run(run(1));
  f.db.prepare("UPDATE runs SET outcome='failed' WHERE id=?").run(run(1));
  let outbound=0;
  globalThis.fetch=async()=>{outbound++;throw Error('No GitHub physical Run exists');};
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),workflow,1),'terminated');
  assert.equal(outbound,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'rejected');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('unattended watcher never frees an ambiguous POST merely because no physical candidate is saved',async()=>{
 const f=fixture(),originalFetch=globalThis.fetch;
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'confirmed',false);
  f.db.prepare(`UPDATE step_attempts SET state='dispatch_unknown',
    candidate_run_id=NULL,candidate_run_attempt=NULL WHERE run_id=?`).run(run(1));
  f.db.prepare("UPDATE runs SET outcome='indeterminate' WHERE id=?").run(run(1));
  let outbound=0;
  globalThis.fetch=async()=>{outbound++;throw Error('GitHub state unconfirmed');};
  const workflow={
   do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
  } as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
  assert.equal(await watchPersistedSessions(env,run(1),workflow,1),'unverified');
  assert.equal(outbound,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});
test('unknown outbound dispatch ACK never releases a Session slot or posts twice',async()=>{
 const f=fixture();
 try{
  const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  let posts=0;
  const response=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0],run(1),workflow,async req=>{
    if(req.method==='GET')return Response.json({ref:'refs/tags/release-v1',
      object:{type:'commit',sha:action.commitSha}});
    posts++;throw Error('GitHub may have accepted before ACK was lost');
   });
  assert.deepEqual(response,{status:'indeterminate',error_code:'github_session_dispatch_unknown'});
  assert.equal(posts,1);
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'dispatch_unknown');
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
 }finally{f.db.close();}
});


for(const web of ['chrome','code-server'])test('signed '+web+' Ready persists exact locator and applicable duration',async()=>{
 const f=fixture();
 try{
  const webAction={...action,workflowPath:'.github/workflows/'+web+'.yml'};
  const webPlan={...plan,github_action_approvals:[webAction],steps:[{...plan.steps[0],
   with:{...plan.steps[0].with,action:{...webAction,ref:'refs/tags/release-v1',inputs:{duration_minutes:5}}}}]};
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
   .run(JSON.stringify(webPlan),'v');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  f.db.prepare('UPDATE step_attempts SET workflow_ref=? WHERE run_id=?')
   .run(webAction.repository+'/'+webAction.workflowPath+'@refs/tags/release-v1',run(1));
  const {jwt,publicKey}=await signedReady({workflow_ref:webAction.repository+'/'+webAction.workflowPath+'@refs/tags/release-v1'});
  const inspect=async()=>({state:'running' as const});
  const url='https://'+web+'.sessions.example.invalid';
  const env={DB:f.adapter,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,
   GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   SESSION_DOMAIN:'sessions.example.invalid',WORKFLOW:{}} as Env;
  const request=(sessionUrl:string)=>new Request('https://worker.example/github/action/ready',{
   method:'POST',headers:{authorization:'Bearer '+jwt},
   body:JSON.stringify({attemptId:run(11),sessionUrl,durationMinutes:5}),
  });
  const first=await handleGithubActionClaimRequest(request(url),env,publicKey,inspect);
  assert.equal(first.status,200);
  assert.deepEqual(await first.json(),{result:'ready'});
  assert.equal(f.db.prepare('SELECT session_url FROM session_executions').get()?.session_url,url);
  assert.equal(f.db.prepare('SELECT rca_duration_minutes FROM session_executions').get()?.rca_duration_minutes,5);
  {
   const changed=new Request('https://worker.example/github/action/ready',{method:'POST',headers:{authorization:'Bearer '+jwt},body:JSON.stringify({attemptId:run(11),sessionUrl:url,durationMinutes:6})});
   assert.deepEqual(await (await handleGithubActionClaimRequest(changed,env,publicKey,inspect)).json(),{result:'ready_denied'});
  }
  const status=await new WorkflowService(env).status(run(1));
  assert.equal(status.sessions?.[0]?.session_url,url);
  assert.equal(status.sessions?.[0]?.private_hostname,null);
  assert.equal((await handleGithubActionClaimRequest(request(url),env,publicKey,inspect)).status,200);
  assert.deepEqual(await (await handleGithubActionClaimRequest(request('https://'+(web==='chrome'?'code-server':'chrome')+'.sessions.example.invalid'),env,publicKey,inspect)).json(),{result:'ready_denied'});
  assert.equal(f.db.prepare('SELECT session_url FROM session_executions').get()?.session_url,url);
  for(const invalid of ['https://localhost/','http://example-test-session.trycloudflare.com',
   'https://example-test-session.trycloudflare.com.evil.org/',
   'https://example-test-session.trycloudflare.com/?token=secret']){
   assert.equal((await handleGithubActionClaimRequest(request(invalid),env,publicKey,inspect)).status,400);
  }
  f.db.prepare("UPDATE session_executions SET state='stopping'").run();
  const stopping=await new WorkflowService(env).status(run(1));
  assert.equal(stopping.sessions?.[0]?.session_url,null);
  f.db.prepare("UPDATE step_attempts SET state='failed'").run();
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  assert.equal(f.db.prepare('SELECT session_url FROM session_executions').get()?.session_url,null);
 }finally{f.db.close();}
});
test('native Tailnet Sessions reject a Quick Tunnel URL even from their signed owner',async()=>{
 const f=fixture();
 try{
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  f.claim(1,'claimed',true);
  const {jwt,publicKey}=await signedReady();
  const inspect=async()=>({state:'running' as const});
  assert.equal(await recordSignedSessionReady(f.adapter,run(11),jwt,audience,'token',
   publicKey,inspect,'https://example-test-session.trycloudflare.com'),'denied');
  assert.equal(f.db.prepare('SELECT session_url FROM session_executions').get()?.session_url,null);
 }finally{f.db.close();}
});


test('Workflow admission only permits opted-in Session duration override within 1–300',async()=>{
 const f=fixture();
 try{
  const currentAction={...plan.steps[0].with.action,ref:'refs/heads/main'};
  const current={...plan,triggers:[{type:'manual' as const}],steps:[{...plan.steps[0],with:{...plan.steps[0].with,action:currentAction}}]};
  const bound={...current,inputs:{duration_minutes:300},steps:[{
   ...current.steps[0],with:{...current.steps[0].with,action:{
    ...currentAction,inputs:{
     duration_minutes:{ref:'inputs.duration_minutes'},duration_mode:'explicit'},
   }},
  }]};
  f.db.prepare('UPDATE workflows SET active_version_id=? WHERE id=?').run('v','wf');
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(bound),'v');
  const service=new WorkflowService({
   DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-test',
   WORKFLOW:{create:async()=>({})},
  } as unknown as Env);
  for(const invalid of [0,301,-1,'10',10.25]){
   await assert.rejects(()=>service.start('wf',{duration_minutes:invalid}),
    /github_action_invalid_duration/);
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,6);
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
  await assert.rejects(()=>service.start('wf',{duration_minutes:10}),
   /session_duration_override_not_enabled/);
 }finally{f.db.close();}
});

function selectSession(f:ReturnType<typeof fixture>,index:number,path:string,inputs:Record<string,unknown>={}){
 const reviewed={...action,workflowPath:'.github/workflows/'+path+'.yml'};
 const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
  with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...reviewed,inputs}}}]};
 freezePlan(f,index,current);
}
test('fixed Ubuntu and disposable Chrome coexist; each ordinary type is singleton',async()=>{
 for(const first of ['ubuntu','chrome']){
  const f=fixture();
  try{
   const second=first==='ubuntu'?'chrome':'ubuntu';
   selectSession(f,1,first);
   selectSession(f,2,second);
   selectSession(f,3,first);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'fixed_conflict');
   f.claim(1,'claimed',true);
   for(const state of ['ready','stopping','uncertain']){
    f.db.prepare('UPDATE session_executions SET state=? WHERE run_id=?').run(state,run(1));
    assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'fixed_conflict');
   }
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
   f.db.prepare("UPDATE step_attempts SET state='succeeded' WHERE run_id=?").run(run(1));
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'reserved');
  }finally{f.db.close();}
 }
});
test('four physical slots remain a single pool',async()=>{
 const f=fixture();
 try{
  for(const [i,path] of ['ubuntu','chrome','windows','code-server','openlist'].entries()){
   selectSession(f,i+1,path);
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(i+1),'launch'),i===4?'full':'reserved');
  }
  f.claim(1,'succeeded',true);
  assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(5),'launch'),'reserved');
 }finally{f.db.close();}
});
test('old shared holders still fence Ubuntu until physical termination; history remains readable',async()=>{
 for(const key of ['session:shared','123:.github/workflows/chrome.yml:shared','123:.github/workflows/ubuntu.yml']){
  const f=fixture();
  try{
   selectSession(f,1,'chrome',{profile_mode:'shared'});
   f.db.prepare("INSERT INTO session_executions(run_id,step_id,slot,fixed_key,state,created_at,updated_at) VALUES(?,'launch',1,?,'uncertain',1,1)").run(run(1),key);
   selectSession(f,2,'ubuntu');
   selectSession(f,3,'chrome');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'fixed_conflict');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),key.endsWith('ubuntu.yml')?'fixed_conflict':'reserved');
   const service=new WorkflowService({DB:f.adapter,WORKFLOW:{},WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity} as Env);
   f.claim(1,'claimed',true);
   const status=await service.status(run(1));
   assert.ok(status.sessions?.length);
   assert.ok(!Object.hasOwn(status.sessions![0],'slot_type'));
   assert.ok((await service.list()).active_sessions.some(s=>s.run_id===run(1)));
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
   f.db.prepare("UPDATE step_attempts SET state='succeeded' WHERE run_id=?").run(run(1));
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'released');
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
   assert.equal((await service.status(run(1))).sessions?.[0]?.recorded_state,'terminated');
   assert.ok((await service.list()).active_sessions.every(s=>s.run_id!==run(1)));
  }finally{f.db.close();}
 }
});
test('retired profile override and old Plan reject new admission before dispatch',async()=>{
 const f=fixture();
 try{
  selectSession(f,1,'chrome',{profile_mode:'shared'});
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'denied');
  const chrome={...action,workflowPath:'.github/workflows/chrome.yml'};
  const current={...plan,triggers:[{type:'manual' as const}],github_action_approvals:[chrome],steps:[{...plan.steps[0],
   with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...chrome,ref:'refs/heads/main',inputs:{}}}}]};
  f.db.prepare('UPDATE workflows SET active_version_id=? WHERE id=?').run('v','wf');
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
  const service=new WorkflowService({DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-test',WORKFLOW:{create:async()=>({})}} as unknown as Env);
  for(const mode of ['shared','independent',null])
   await assert.rejects(()=>service.start('wf',{profile_mode:mode}),/session_profile_mode_retired/);
  current.steps[0].with.action.inputs={profile_mode:'independent'} as any;
  f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
  await assert.rejects(()=>service.start('wf',{}),/session_profile_mode_retired/);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,6);
 }finally{f.db.close();}
});

import {reviewedGitHubAction} from '../src/github-action-review.ts';
import type {DiscoveredAction} from '../src/github-action-contract.ts';


test('typed Session expiry watcher uses the same frozen duration, including aliases',async()=>{
 const contract:DiscoveredAction={name:'Session fixture',type:'session',inputs:{
  duration_mode:{type:'choice',required:false,options:['explicit','repository'],default:'explicit'},
  duration_minutes:{type:'number',required:false,default:300},
 }};
 const approved=await reviewedGitHubAction({...action,contract});
 const originalFetch=globalThis.fetch;
 for(const [key,minutes] of [['duration_minutes',1],['minutes',300]] as const){
  const f=fixture();
  try{
   const current={...plan,parameters:{[key]:{type:'integer',minimum:1,maximum:300,required:false,default:300}},
    github_action_approvals:[approved],github_dynamic_input_contracts:{launch:contract},
    steps:[{id:'launch',uses:'github.run',needs:[],with:{capability:'github.action',
     action:{...approved,ref:'refs/tags/release-v1',inputs:{duration_mode:'explicit',duration_minutes:{ref:'inputs.'+key}}}}}]};
   f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(current));
   f.db.prepare('UPDATE runs SET inputs=? WHERE id=?').run(JSON.stringify({[key]:minutes}),run(1));
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   f.claim(1,'claimed',true);
   f.db.prepare("UPDATE session_executions SET state='ready',updated_at=1000,rca_duration_minutes=?").run(minutes);
   f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
   let posts=0;
   globalThis.fetch=async(input:RequestInfo|URL)=>{
    const req=input instanceof Request?input:new Request(input);
    if(req.method==='POST'){
     assert.ok(new URL(req.url).pathname.endsWith('/actions/runs/42/cancel'));
     posts++;return new Response(null,{status:202});
    }
    return Response.json({id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:action.repository},
     path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
     event:'workflow_dispatch',status:'in_progress',conclusion:null});
   };
   const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
   const time=1000+minutes*60_000+SESSION_READY_GRACE_MS;
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>time-1),'unverified');
   assert.equal(posts,0,'never cancel before requested expiry');
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>time),'unverified');
   assert.equal(posts,1,'one normal expiry cancellation at the boundary');
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'stopping');
   assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>time+1),'unverified');
   assert.equal(posts,1,'no repeated cancel request or false release');
  }finally{globalThis.fetch=originalFetch;f.db.close();}
 }
});

test('repository watcher uses signed Ready duration, never the ignored placeholder',async()=>{
 const contract:DiscoveredAction={name:'Session fixture',type:'session',inputs:{
  duration_mode:{type:'choice',required:false,options:['explicit','repository'],default:'explicit'},
  duration_minutes:{type:'number',required:false,default:300},
 }};
 const approved=await reviewedGitHubAction({...action,contract});
 const originalFetch=globalThis.fetch;
 for(const typed of [false,true])for(const frozen of [60,null,0,301]){
  const key='minutes',minutes=1;
  const f=fixture();
  try{
   const current={...plan,parameters:{[key]:{type:'integer',minimum:1,maximum:300,required:false,default:300}},
    github_action_approvals:[approved],github_dynamic_input_contracts:{launch:contract},
    steps:[{id:'launch',uses:'github.run',needs:[],with:{capability:'github.action',
     action:{...approved,ref:'refs/tags/release-v1',inputs:{duration_mode:'repository',duration_minutes:minutes}}}}]};
   if(!typed)delete (current as Partial<typeof current>).parameters;
   f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(current));
   f.db.prepare('UPDATE runs SET inputs=? WHERE id=?').run(JSON.stringify({[key]:minutes}),run(1));
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   f.claim(1,'claimed',true);
   const ready=f.db.prepare("UPDATE session_executions SET state='ready',updated_at=1000,rca_duration_minutes=?");
   if(frozen===0||frozen===301){
    assert.throws(()=>ready.run(frozen),/CHECK constraint failed/);
    continue;
   }
   ready.run(frozen);
   f.db.prepare("UPDATE runs SET outcome='succeeded' WHERE id=?").run(run(1));
   let posts=0;
   globalThis.fetch=async(input:RequestInfo|URL)=>{
    const req=input instanceof Request?input:new Request(input);
    if(req.method==='POST'){
     assert.ok(new URL(req.url).pathname.endsWith('/actions/runs/42/cancel'));
     posts++;return new Response(null,{status:202});
    }
    return Response.json({id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:action.repository},
     path:action.workflowPath,head_branch:'release-v1',head_sha:action.commitSha,
     event:'workflow_dispatch',status:'in_progress',conclusion:null});
   };
   const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token'} as Env;
   const premature=1000+minutes*60_000+SESSION_READY_GRACE_MS;
   const expiry=1000+60*60_000+SESSION_READY_GRACE_MS;
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>premature),'unverified');
   assert.equal(posts,0,'ignored repository input must never authorize early cancellation');
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>expiry-1),'unverified');
   assert.equal(posts,0);
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>expiry),'unverified');
   assert.equal(posts,frozen===60?1:0,'only valid signed duration authorizes expiry cancellation');
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,frozen===60?'stopping':'ready');
   assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'claimed');
   assert.equal(await watchPersistedSessions(env,run(1),workflow,1,()=>expiry+1),'unverified');
   assert.equal(posts,frozen===60?1:0,'no repeated cancellation or false release');
  }finally{globalThis.fetch=originalFetch;f.db.close();}
 }
});

test('pending Run cancellation denies new Session quota and releases only a never-dispatched reservation',async()=>{
 const f=fixture();try{
  useGenericTemporarySession(f);
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(2),'launch'),'reserved');
  f.claim(2,'claimed',true);
  f.db.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested'").run();
  assert.equal(await reservePublishedSessionSlot(f.adapter,run(3),'launch'),'denied');
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(1),'launch',Date.now()),true);
  assert.equal(await releaseNeverDispatchedSessionSlot(f.adapter,run(2),'launch',Date.now()),false);
  assert.equal(f.db.prepare('SELECT state FROM session_executions WHERE run_id=?').get(run(1))?.state,'terminated');
  assert.notEqual(f.db.prepare('SELECT state FROM session_executions WHERE run_id=?').get(run(2))?.state,'terminated');
 }finally{f.db.close();}
});

test('cancellation before Session slot and Attempt admission is skipped',async()=>{
 const f=fixture();let posts=0;
 try{
  f.db.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested' WHERE id=?").run(run(1));
  const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const step={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const result=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0]!,run(1),step,async()=>{posts++;throw Error('unexpected Session dispatch');});
  assert.deepEqual(result,{status:'skipped',error_code:'run_cancelled'});
  assert.equal(posts,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM session_executions').get()?.n,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM step_attempts').get()?.n,0);
 }finally{f.db.close();}
});

test('cancellation after Session slot but before Attempt releases only an unspent slot',async()=>{
 const f=fixture();let posts=0;
 try{
  const base=f.adapter,prepare=base.prepare.bind(base);
  const db={prepare(sql:string){const statement=prepare(sql);
   if(!sql.includes('INSERT OR IGNORE INTO step_attempts'))return statement;
   return {bind(...args:unknown[]){const bound=statement.bind(...args);
    return {run:async()=>{
     assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'queued');
     f.db.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested' WHERE id=?").run(run(1));
     return bound.run();
    }};
   }};
  }} as unknown as Env['DB'];
  const env={DB:db,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
  const step={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
  const result=await runPublishedGitHubActionSession(env,plan as unknown as Plan,
   (plan as unknown as Plan).steps[0]!,run(1),step,async()=>{posts++;throw Error('unexpected GitHub POST');});
  assert.deepEqual(result,{status:'skipped',error_code:'run_cancelled'});
  assert.equal(posts,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM step_attempts').get()?.n,0);
  assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,'terminated');
 }finally{f.db.close();}
});

test('OpenList resource admission rejects existing running and waiting jobs before slot or dispatch',async()=>{
 for(const status of ['pending','in_progress','unknown'] as const){
  const f=fixture();
  try{
   const reviewed={...action,workflowPath:'.github/workflows/openlist.yml'};
   const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
    with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...reviewed}}}]};
   freezePlan(f,1,current);
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
    WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
   const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb()} as unknown as WorkflowStep;
   let calls=0;
   const result=await runPublishedGitHubActionSession(env,current as unknown as Plan,
    (current as unknown as Plan).steps[0],run(1),workflow,async(req)=>{
     calls++;
     assert.equal(req.method,'GET');
     assert.ok(req.url.endsWith('/actions/concurrency_groups/openlist-persistent-database'));
     if(status==='unknown')return new Response(null,{status:403});
     return Response.json({group_name:'openlist-persistent-database',total_count:1,
      group_members:[{run_id:999,job_id:1000,status}]});
    });
   assert.deepEqual(result,status==='unknown'?
    {status:'indeterminate',error_code:'github_session_resource_unconfirmed'}:
    {status:'failed',error_code:'github_session_resource_busy'});
   assert.equal(calls,1);
   assert.equal(f.db.prepare('SELECT count(*) AS n FROM session_executions').get()?.n,0);
   assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,0);
  }finally{f.db.close();}
 }
});

test('resource rejection cancellation is atomic against signed Claim and never replays an uncertain POST',async()=>{
 for(const claimWins of [true,false]){
  const f=fixture();
  try{
   const {jwt,publicKey}=await signedReady();
   assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   f.claim(1,'confirmed',false);
   let posts=0;
   const exact={attemptId:run(11),runId:42,runAttempt:1};
   const invoke=()=>requestGitHubActionCancellation(f.adapter,run(1),'launch','token',false,
    async(req)=>{
     posts++;
     assert.ok(req.url.endsWith('/repositories/123/actions/runs/42/cancel'));
     assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,run(11),jwt,audience,publicKey),false);
     throw Error('lost ACK');
    },async()=>{
     if(claimWins&&posts===0&&f.db.prepare('SELECT state FROM step_attempts').get()?.state==='confirmed')
      assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,run(11),jwt,audience,publicKey),true);
     return {state:'queued'};
    },Date.now,exact);
   assert.equal(await invoke(),claimWins?'physical_unconfirmed':'cancel_unknown');
   assert.equal(posts,claimWins?0:1);
   assert.equal(f.db.prepare('SELECT count(*) AS n FROM github_action_cancellations').get()?.n,claimWins?0:1);
   if(!claimWins)assert.equal(await invoke(),'already_requested');
   assert.equal(posts,claimWins?0:1);
   assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');
  }finally{f.db.close();}
 }
});

test('OpenList post-dispatch resource competition cancels only this attempt and waits for physical terminal',async()=>{
 for(const blocked of [true,false]){
  const f=fixture();
  try{
   const reviewed={...action,workflowPath:'.github/workflows/openlist.yml'};
   const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0],
    with:{...plan.steps[0].with,action:{...plan.steps[0].with.action,...reviewed}}}]};
   freezePlan(f,1,current);
   const env={DB:f.adapter,GITHUB_DISPATCH_TOKEN:'token',WORKFLOW_GITHUB_ACTION_IDENTITY:executorIdentity,
    WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
   if(!blocked)assert.equal(await reservePublishedSessionSlot(f.adapter,run(1),'launch'),'reserved');
   let dispatched=false,cancels=0,waits=0;
   const workflow={do:async(_name:string,_opts:unknown,cb:()=>Promise<unknown>)=>cb(),
    waitForEvent:async()=>{waits++;assert.equal(await releaseVerifiedSessionSlot(f.adapter,run(1),'launch'),'held');}
   } as unknown as WorkflowStep;
   const http=async(req:Request)=>{
    const url=new URL(req.url);
    if(url.pathname.endsWith('/concurrency_groups/openlist-persistent-database')){
     const members=dispatched&&blocked?[{run_id:99,job_id:100,status:'in_progress'},
      {run_id:42,job_id:101,status:'pending'}]:[];
     return Response.json({group_name:'openlist-persistent-database',total_count:members.length,group_members:members});
    }
    if(url.pathname.endsWith('/git/ref/tags/release-v1'))
     return Response.json({ref:'refs/tags/release-v1',object:{type:'commit',sha:reviewed.commitSha}});
    if(req.method==='POST'){
     if(url.pathname.endsWith('/cancel')){
      assert.ok(url.pathname.endsWith('/runs/42/cancel')); cancels++;
      throw Error('lost cancellation ACK');
     }
     assert.equal(dispatched,false);dispatched=true;
     return Response.json({workflow_run_id:42});
    }
    assert.ok(url.pathname.endsWith('/runs/42'));
    return Response.json({id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:action.repository},
     path:reviewed.workflowPath,head_branch:'release-v1',head_sha:reviewed.commitSha,
     event:'workflow_dispatch',status:blocked&&waits>0?'completed':'queued',
     conclusion:blocked&&waits>0?'cancelled':null});
   };
   const result=await runPublishedGitHubActionSession(env,current as unknown as Plan,
    (current as unknown as Plan).steps[0],run(1),workflow,http);
   assert.deepEqual(result,blocked?{status:'failed',error_code:'github_session_resource_busy'}:
    {status:'indeterminate',error_code:'github_session_ready_unconfirmed'});
   assert.equal(cancels,blocked?1:0);
   assert.equal(f.db.prepare('SELECT state FROM session_executions').get()?.state,blocked?'terminated':'uncertain');
  }finally{f.db.close();}
 }
});


test('native group absence requires a complete readable list; active or incomplete lists never admit',async()=>{
 const reviewed={...action,workflowPath:'.github/workflows/openlist.yml'} as unknown as Parameters<typeof openListResourceAdmission>[0];
 const groupUrl='/actions/concurrency_groups/openlist-persistent-database';
 const query=async(body:unknown,status=200)=>openListResourceAdmission(reviewed,'token',async req=>{
  if(req.url.includes(groupUrl))return new Response(null,{status:404});
  assert.ok(req.url.endsWith('/actions/concurrency_groups?per_page=100'));
  return status===200?Response.json(body):new Response(null,{status});
 });
 assert.equal(await query({total_count:0,concurrency_groups:[]}), 'free');
 assert.equal(await query({total_count:1,concurrency_groups:[{group_name:'openlist-persistent-database'}]}), 'busy');
 assert.equal(await query({total_count:101,concurrency_groups:[{group_name:'openlist-persistent-database'}]}), 'busy');
 assert.equal(await query({total_count:2,concurrency_groups:[{group_name:'other'}]}), 'unknown');
 assert.equal(await query({total_count:0,concurrency_groups:[{group_name:'other'}]}), 'unknown');
 assert.equal(await query({concurrency_groups:[]}), 'unknown');
 assert.equal(await query({total_count:0,concurrency_groups:[]},403), 'unknown');
 assert.equal(await query({total_count:0,concurrency_groups:[]},404), 'unknown');
 assert.equal(await openListResourceBlocksRun(reviewed,42,'token',async req=>
  req.url.includes(groupUrl)?new Response(null,{status:404}):
   Response.json({total_count:1,concurrency_groups:[{group_name:'openlist-persistent-database'}]})),false);
 const own={run_id:42,job_id:101,status:'pending'};
 const predecessor={run_id:99,job_id:100,status:'pending'};
 const response=(members:unknown[])=>Response.json({group_name:'openlist-persistent-database',
  total_count:members.length,group_members:members});
 for(const ahead of [[predecessor,own],[own],[own,predecessor]]){
  const blocked=await openListResourceBlocksRun(reviewed,42,'token',async req=>
   req.url.includes('?ahead_of_job=101')?response(ahead):response([predecessor,own]));
  assert.equal(blocked,ahead.length===2&&ahead[1]===own);
 }
});
