import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {compilePlan} from '../src/plan-compiler.ts';
import {cloudflareActionManifest} from '../src/cloudflare-action-contract.ts';
import {runBarkAction} from '../src/bark-action-executor.ts';
import type {Env} from '../src/store.ts';
import type {Plan,Step} from '../src/plan.ts';

const runId='11111111-1111-4111-8111-111111111111';
const attemptId='22222222-2222-4222-8222-222222222222';
const version='33333333-3333-4333-8333-333333333333';
const rawUrl='https://chrome.sessions.example.invalid';
const url=rawUrl+'/';
const sourceAction={repository:'lirtual/github-actions',repositoryId:123,
 workflowId:456,workflowPath:'.github/workflows/chrome.yml',
 commitSha:'a'.repeat(40),type:'session',contractDigest:'b'.repeat(64),
 ref:'refs/tags/v1',inputs:{duration_minutes:{ref:'inputs.duration_minutes'},duration_mode:'explicit'}};

async function fixture(t:test.TestContext){
 const manifest=await cloudflareActionManifest('bark');
 const chrome:Step={id:'chrome_session',uses:'github.run',needs:[],
  with:{capability:'github.action',action:structuredClone(sourceAction)}};
 const bark:Step={id:'notify_bark',uses:'action.run',needs:['chrome_session'],
  with:{executor:'cloudflare',provider:'bark',action:'bark.send_notification',
   contract_digest:manifest.contract_digest,
   input:{session_step_id:'chrome_session',notification:{
    title:'Chrome Session Ready',body:'Open the temporary session',ttl:600}}}};
 const plan:Plan={version:1,name:'Chrome via Bark',inputs:{duration_minutes:300},
  steps:[chrome,bark],cloudflare_execution_approved:true,
  cloudflare_action_approvals:[{executor:'cloudflare',provider:'bark',
   action:'bark.send_notification',contract_digest:manifest.contract_digest,
   deployment_id:version}]};
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
 sql.exec("CREATE TABLE runs(id TEXT PRIMARY KEY,outcome TEXT,error_code TEXT);");
 sql.prepare('INSERT INTO runs(id,outcome) VALUES(?,?)').run(runId,'running');
 for(const n of ['0013_cloudflare_action_invocations.sql','0018_cloudflare_action_migration_fence.sql'])
  sql.exec(readFileSync(new URL('../migrations/'+n,import.meta.url),'utf8'));
 sql.exec("CREATE TABLE session_executions(run_id TEXT,step_id TEXT,state TEXT,session_url TEXT);");
 sql.exec("CREATE TABLE step_attempts(run_id TEXT,step_id TEXT,attempt_id TEXT,state TEXT,capability_id TEXT,repository TEXT,workflow_ref TEXT,owner_run_id INTEGER,candidate_run_id INTEGER,owner_run_attempt INTEGER,candidate_run_attempt INTEGER);");
 sql.exec("CREATE TABLE github_action_cancellations(attempt_id TEXT);");
 sql.prepare('INSERT INTO session_executions VALUES(?,?,?,?)').run(runId,'chrome_session','ready',rawUrl);
 sql.prepare('INSERT INTO step_attempts VALUES(?,?,?,?,?,?,?,?,?,?,?)').run(runId,'chrome_session',attemptId,'claimed','github.action','lirtual/github-actions','lirtual/github-actions/.github/workflows/chrome.yml@refs/tags/v1',42,42,1,1);
 const prepare=(query:string)=>{
  const bound=(args:unknown[])=>({
   first:async<T>()=>(sql.prepare(query).get(...(args as []))??null) as T|null,
   run:async()=>({meta:{changes:Number(sql.prepare(query).run(...(args as [])).changes)}}),
  });
  return {...bound([]),bind:(...args:unknown[])=>bound(args)};
 };
 let sends=0;
 const provider={getContract:async()=>({deployment_id:version,contract_digest:manifest.contract_digest}),
  execute:async(_action:string,input:any)=>{
   sends++;
   const sessionUrl=(sql.prepare("SELECT session_url FROM session_executions WHERE run_id=? AND step_id='chrome_session'").get(runId) as {session_url:string}).session_url;
   assert.equal(input.url,new URL(sessionUrl).href);
   assert.equal(input.body,'Open the temporary session');
   return {status:'accepted',input_digest:input.input_digest};
  }};
 const env={DB:{prepare},ACTIONS:provider,
  WORKFLOW_GITHUB_DISPATCH_TOKEN:'fixture-token',
  WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository:'lirtual/github-actions',repositoryId:123,ciWorkflowId:999}),
  SESSION_DOMAIN:'sessions.example.invalid'} as unknown as Env;
 const ctx={inputs:{duration_minutes:10},steps:{chrome_session:{status:'succeeded'}}};
 const inspect=async()=>({state:'running' as const});
 return {sql,plan,bark,manifest,env,ctx,inspect,sends:()=>sends};
}
function useReviewedChromeMain(f:Awaited<ReturnType<typeof fixture>>){
 f.env.WORKFLOW_GITHUB_ACTION_IDENTITY=JSON.stringify({repository:'lirtual/github-actions',repositoryId:1430925009,ciWorkflowId:999});
 f.plan.name='chrome';
 Object.assign(f.plan.steps[0]!.with.action as object,{
  repositoryId:1430925009,workflowId:394689653,
  commitSha:'c'.repeat(40),ref:'refs/heads/main',
 });
 const current=f.plan.steps[0]!.with.action as any;
 f.plan.github_execution_approved=true;
 f.plan.github_action_approvals=[{
  repository:current.repository,repositoryId:current.repositoryId,
  workflowId:current.workflowId,workflowPath:current.workflowPath,
  commitSha:current.commitSha,type:current.type,contractDigest:current.contractDigest
 }];
 f.sql.prepare('UPDATE step_attempts SET workflow_ref=?').run(
  'lirtual/github-actions/.github/workflows/chrome.yml@refs/heads/main');
}

test('Bark delivers the signed Chrome main Session URL only once under the existing D1 fence',async t=>{
 const f=await fixture(t);
 useReviewedChromeMain(f);
 assert.deepEqual(await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect),
  {status:'succeeded',output:{status:'accepted'}});
 assert.equal(f.sends(),1);
 const row=f.sql.prepare('SELECT * FROM cloudflare_action_invocations').get() as any;
 assert.equal(row.source_attempt_id,attemptId);
 assert(!JSON.stringify(row).includes(rawUrl));
 assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'indeterminate');
 assert.equal(f.sends(),1,'no duplicate Bark notification');
});

test('Bark never trusts unrelated branches, SHA, repo/workflow IDs or plan names as Chrome main',async t=>{
 for(const [name,change] of [
  ['different branch',(f:any)=>(f.plan.steps[0].with.action.ref='refs/heads/feature')],
  ['wrong repository ID',(f:any)=>(f.plan.steps[0].with.action.repositoryId=123)],
  ['wrong workflow ID',(f:any)=>(f.plan.steps[0].with.action.workflowId=394689654)],
  ['wrong plan name',(f:any)=>(f.plan.name='other')],
  ['invalid reviewed SHA',(f:any)=>(f.plan.steps[0].with.action.commitSha='not-a-sha')],
  ['openlist dynamic main',(f:any)=>(f.plan.steps[0].with.action.workflowPath='.github/workflows/openlist.yml')],
  ['code-server dynamic main',(f:any)=>(f.plan.steps[0].with.action.workflowPath='.github/workflows/code-server.yml')],
 ] as const){
  const f=await fixture(t);useReviewedChromeMain(f);change(f);
  const result=await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect);
  assert.deepEqual(result,{status:'failed',error_code:name==='wrong repository ID'?'github_action_executor_changed':'untrusted_session_reference'},name);
  assert.equal(f.sends(),0,name);
  assert.equal((f.sql.prepare('SELECT COUNT(*) AS c FROM cloudflare_action_invocations').get() as any).c,0,name);
 }
});

test('Bark blocks Chrome main without exact claimed ref or confirmed live physical Run',async t=>{
 const f=await fixture(t);useReviewedChromeMain(f);
 f.sql.exec("UPDATE step_attempts SET workflow_ref='lirtual/github-actions/.github/workflows/chrome.yml@refs/tags/v1'");
 assert.deepEqual(await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect),
  {status:'failed',error_code:'session_ready_not_trusted'});
 assert.equal(f.sends(),0);
 const other=await fixture(t);useReviewedChromeMain(other);
 assert.deepEqual(await runBarkAction(other.env,other.plan,other.bark,runId,other.ctx,
   async()=>({state:'unknown' as const})),
  {status:'failed',error_code:'session_physical_unconfirmed'});
 assert.equal(other.sends(),0);
});

test('compiler accepts reviewed Chrome Ready to Bark and rejects unreviewed sources and URL injection',async t=>{
 const f=await fixture(t);
 const reviewed=structuredClone(f.plan);
 delete reviewed.cloudflare_execution_approved;
 delete reviewed.cloudflare_action_approvals;
 assert.equal((await compilePlan(reviewed)).plan.steps[1]?.uses,'action.run');
 for(const change of [
  (p:Plan)=>{p.steps[1]!.needs=[];},
  (p:Plan)=>{(p.steps[0]!.with.action as any).workflowPath='.github/workflows/download.yml';},
  (p:Plan)=>{(p.steps[0]!.with.action as any).repository='untrusted/repo/extra';},
  (p:Plan)=>{(p.steps[1]!.with.input as any).session_step_id='another';},
  (p:Plan)=>{(p.steps[1]!.with.input as any).notification.url='https://evil.example';},
 ]){
  const plan=structuredClone(reviewed);change(plan);
  await assert.rejects(compilePlan(plan));
 }
});
test('Bark sends signed live Chrome URL once; D1 receipt keeps only source ID and digest',async t=>{
 const f=await fixture(t);
 const first=await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect);
 assert.equal(first.status,'succeeded');
 assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'indeterminate');
 assert.equal(f.sends(),1);
 const row=f.sql.prepare('SELECT * FROM cloudflare_action_invocations').get() as any;
 assert.equal(row.source_attempt_id,attemptId);
 assert.equal(row.binding_generation,0);
 assert(!JSON.stringify(row).includes(rawUrl));
});
test('Bark blocks mismatched tag, unready session, cancelled attempt, or ended physical Run',async t=>{
 for(const broken of ['tag','url','cancelled','physical'] as const){
  const f=await fixture(t);
  if(broken==='tag')f.sql.exec("UPDATE step_attempts SET workflow_ref='lirtual/github-actions/.github/workflows/chrome.yml@refs/tags/other'");
  if(broken==='url')f.sql.exec("UPDATE session_executions SET session_url='https://evil.example'");
  if(broken==='cancelled')f.sql.prepare('INSERT INTO github_action_cancellations VALUES(?)').run(attemptId);
  const inspect=async()=>({state:broken==='physical'?'unknown' as const:'running' as const});
  const result=await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,inspect);
  assert.equal(result.status,'failed',broken);
  assert.equal(f.sends(),0);
  assert.equal((f.sql.prepare('SELECT COUNT(*) AS c FROM cloudflare_action_invocations').get() as any).c,0);
 }
});
test('concurrent Ready or attempt revocation during live inspection blocks Bark D1 reservation',async t=>{
 for(const state of ['session_revoked','attempt_revoked'] as const){
  const f=await fixture(t);
  const inspect=async()=>{
   if(state==='session_revoked')
    f.sql.exec("UPDATE session_executions SET state='terminated' WHERE step_id='chrome_session'");
   else f.sql.exec("UPDATE step_attempts SET state='cancelled' WHERE step_id='chrome_session'");
   return {state:'running' as const};
  };
  const result=await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,inspect);
  assert.equal(result.status,'failed',state);
  assert.equal(f.sends(),0);
  assert.equal((f.sql.prepare('SELECT COUNT(*) AS n FROM cloudflare_action_invocations').get() as any).n,0);
 }
});

test('OpenList signed live Session uses the same Bark admission as Chrome',async t=>{
 const f=await fixture(t);
 (f.plan.steps[0]!.with.action as {workflowPath:string}).workflowPath='.github/workflows/openlist.yml';
 f.sql.exec("UPDATE step_attempts SET workflow_ref='lirtual/github-actions/.github/workflows/openlist.yml@refs/tags/v1'");
 f.sql.prepare('UPDATE session_executions SET session_url=?').run('https://openlist.sessions.example.invalid');
 const draft=structuredClone(f.plan);
 delete draft.cloudflare_execution_approved;
 delete draft.cloudflare_action_approvals;
 assert.equal((await compilePlan(draft)).plan.steps[1]!.uses,'action.run');
 assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'succeeded');
 assert.equal(f.sends(),1);
});


test('retired executor cannot create a new Bark side effect from an old signed Session, while independent Cloudflare grants remain separate',async t=>{
 const f=await fixture(t);
 f.env.WORKFLOW_GITHUB_ACTION_IDENTITY=JSON.stringify({repository:'other-org/current',repositoryId:999,ciWorkflowId:321});
 assert.deepEqual(await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect),
  {status:'failed',error_code:'github_action_executor_changed'});
 assert.equal(f.sends(),0);
});

test('reviewed Ubuntu/Windows physical Ready carries only proven private hostname and GitHub Run ID',async t=>{
 for(const platform of ['ubuntu','windows'] as const){
  await t.test(platform,async sub=>{
   const f=await fixture(sub);useReviewedChromeMain(f);
   f.plan.name=platform;
   const action=f.plan.steps[0]!.with.action as any;
   action.workflowPath='.github/workflows/'+platform+'.yml';
   action.inputs={session_mode:'fixed',duration_minutes:300};
   f.plan.github_action_approvals![0]!.workflowPath=action.workflowPath;
   f.plan.github_dynamic_input_contracts={chrome_session:{name:platform,type:'session',inputs:{},outputKind:'tailnet'}};
   (f.bark.with.input as any).notification={body:'Completed'};
   f.sql.prepare('UPDATE session_executions SET session_url=NULL').run();
   f.sql.prepare('UPDATE step_attempts SET workflow_ref=?').run(
     action.repository+'/'+action.workflowPath+'@refs/heads/main');
   let notification:any;
   (f.env.ACTIONS as any).execute=async (_:string,input:any)=>{
    notification=input;
    return {status:'accepted',input_digest:input.input_digest};
   };
   assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'succeeded');
   assert.equal(notification.title,platform==='ubuntu'?'Ubuntu Session ready':'Windows Session ready');
   assert.match(notification.body,new RegExp('Private hostname: session-'+platform));
   assert.match(notification.body,/GitHub Run ID: 42/);
   assert.equal(notification.url,undefined);
   assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'indeterminate');
  });
 }
});
test('reviewed code-server Ready only uses signed HTTPS locator',async t=>{
 const f=await fixture(t);useReviewedChromeMain(f);
 f.plan.name='code-server';
 const action=f.plan.steps[0]!.with.action as any;
 action.workflowPath='.github/workflows/code-server.yml';
 f.plan.github_action_approvals![0]!.workflowPath=action.workflowPath;
 f.plan.github_dynamic_input_contracts={chrome_session:{name:'code-server',type:'session',inputs:{},outputKind:'web'}};
 (f.bark.with.input as any).notification={body:'Completed'};
 f.sql.prepare('UPDATE step_attempts SET workflow_ref=?').run(
   action.repository+'/'+action.workflowPath+'@refs/heads/main');
 const codeServerUrl='https://code-server.sessions.example.invalid';
 f.sql.prepare('UPDATE session_executions SET session_url=?').run(codeServerUrl);
 let notification:any;
 (f.env.ACTIONS as any).execute=async (_:string,input:any)=>{
  notification=input;return {status:'accepted',input_digest:input.input_digest};
 };
 assert.equal((await runBarkAction(f.env,f.plan,f.bark,runId,f.ctx,f.inspect)).status,'succeeded');
 assert.equal(notification.url,new URL(codeServerUrl).href);
 assert.equal(notification.title,'Code-server ready');
});

test('auxiliary Session recovery cannot overwrite a pending Run cancellation',async t=>{
 const f=await fixture(t);useReviewedChromeMain(f);
 f.plan.name='ubuntu';
 (f.plan.steps[0]!.with.action as any).workflowPath='.github/workflows/ubuntu.yml';
 f.plan.github_action_approvals![0]!.workflowPath='.github/workflows/ubuntu.yml';
 (f.bark.with.input as any).notification={body:'Completed'};
 f.sql.exec('ALTER TABLE runs ADD COLUMN result TEXT; ALTER TABLE runs ADD COLUMN updated_at INTEGER');
 f.sql.exec('CREATE TABLE run_steps(run_id TEXT,step_id TEXT,status TEXT,output TEXT,error_code TEXT,updated_at INTEGER,PRIMARY KEY(run_id,step_id))');
 f.sql.prepare("INSERT INTO run_steps VALUES(?,?,'succeeded',?,NULL,1)").run(runId,'chrome_session',JSON.stringify({session:{recorded_state:'ready'}}));
 const {settleVerifiedAuxiliaryBusiness,verifiedAuxiliaryBusinessOutput}=await import('../src/auxiliary-bark-recovery.ts');
 assert.deepEqual(await verifiedAuxiliaryBusinessOutput(f.env.DB,f.plan,runId),{session:{recorded_state:'ready'}});
 f.sql.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested'").run();
 assert.equal(await settleVerifiedAuxiliaryBusiness(f.env.DB,f.plan,runId),false);
 assert.deepEqual({...f.sql.prepare('SELECT outcome,error_code FROM runs WHERE id=?').get(runId)},{outcome:'running',error_code:'cloudflare_action_cancel_requested'});
 assert.equal(f.sends(),0);
 f.sql.prepare('UPDATE runs SET error_code=NULL').run();
 assert.equal(await settleVerifiedAuxiliaryBusiness(f.env.DB,f.plan,runId),true);
 assert.equal(f.sql.prepare('SELECT outcome FROM runs WHERE id=?').get(runId)?.outcome,'succeeded');
});
