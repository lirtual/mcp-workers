import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {generateKeyPair,SignJWT} from 'jose';
import {runPublishedGitHubActionTask,recordSignedGitHubActionTaskResult} from '../src/github-action-task.ts';
import {registerAndDispatchGitHubAction} from '../src/github-action-orchestration.ts';
import {WorkflowService} from '../src/store.ts';
import {verifyAndClaimPinnedGitHubAction} from '../src/github-action-oidc-claim.ts';
import {publishedGitHubActionStep,type Plan} from '../src/plan.ts';
import {reviewedGitHubAction} from '../src/github-action-review.ts';
import {selectedTaskReport} from '../src/github-action-task-output.ts';
import type {Env} from '../src/store.ts';
import type {WorkflowStep} from 'cloudflare:workers';

const runId='11111111-1111-4111-8111-111111111111';
const repo='lirtual/github-actions',ref='refs/tags/task-v1',sha='a'.repeat(40);
const audience='workflow-github-action';
const action={repository:repo,repositoryId:123,workflowId:456,
 workflowPath:'.github/workflows/task.yml',commitSha:sha,type:'task' as const,
 contractDigest:'b'.repeat(64)};
const plan:Plan={version:1,name:'Approved Task',
 github_execution_approved:true,github_action_approvals:[action],
 steps:[{id:'build',uses:'github.run',needs:[],
  with:{capability:'github.action',action:{...action,ref,inputs:{target:'test'}}}}]};
const workflowRef=repo+'/'+action.workflowPath+'@'+ref;
// Model the native retry boundary, not a new Step per observation.
type TestRetry={retries?:{limit:number;delay:number|string|((ctx:{error:Error})=>number)}};
function retryStep(onDelay:(delay:number)=>void=()=>{},onStep:(name:string)=>void=()=>{}){
 return {do:async(name:string,opts:TestRetry,cb:(ctx:{attempt:number})=>Promise<unknown>)=>{
  onStep(name);
  for(let attempt=1;;attempt++){
   try{return await cb({attempt});}
   catch(e){
    if(attempt>(opts.retries?.limit??0))throw e;
    const delay=opts.retries?.delay;
    onDelay(typeof delay==='function'?delay({error:e as Error}):Number(delay));
   }
  }
 },sleep:async()=>{throw Error('unexpected Task sleep');}} as unknown as WorkflowStep;
}
function setup(){
 const db=new DatabaseSync(':memory:');
 db.exec('PRAGMA foreign_keys=ON');
 for(const migration of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql',
  '0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql','0025_trigger_context.sql'])
  db.exec(readFileSync(new URL('../migrations/'+migration,import.meta.url),'utf8'));
 db.exec(readFileSync(new URL('../migrations/0005_github_workflow_check.sql',import.meta.url),'utf8'));
 db.exec('BEGIN');
 db.exec(readFileSync(new URL('../migrations/0006_action_attempt_capabilities.sql',import.meta.url),'utf8'));
 db.exec(readFileSync(new URL('../migrations/0020_github_action_main_sha.sql',import.meta.url),'utf8'));
 db.exec('COMMIT');
 db.exec(readFileSync(new URL('../migrations/0007_session_executions.sql',import.meta.url),'utf8'));
 db.exec(`INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at)
 VALUES('wf','Task','{}',1,'active',1,1);
 INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at)
 VALUES('v','wf','digest','{}',1);
 INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,outcome,created_at,updated_at)
 VALUES('${runId}','wf','v','instance','digest','{}','running',1,1);`);
 db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),'v');
 const adapter={prepare:(sql:string)=>({bind:(...args:unknown[])=>({
  first:async()=>db.prepare(sql).get(...args as []),
  run:async()=>({meta:{changes:db.prepare(sql).run(...args as []).changes}}),
 })})} as unknown as D1Database;
 const env={DB:adapter,WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository:action.repository,repositoryId:action.repositoryId,ciWorkflowId:999}),
 WORKFLOW_GITHUB_DISPATCH_TOKEN:'test-token',
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience} as Env;
 let sleeps=0,postCount=0;
 const step=retryStep(()=>{sleeps++;});
 return {db,adapter,env,step,post:()=>postCount,recordPost:()=>{postCount++;},sleeps:()=>sleeps};
}
test('Task source-to-result: D1 reservation, dispatch ACK, signed OIDC claim and physical terminal',async()=>{
 const fixture=setup();
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 let claimed=false;
 const http=async(req:Request):Promise<Response>=>{
  const url=new URL(req.url);
  if(url.pathname.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(url.pathname.endsWith('/git/ref/tags/task-v1'))
   return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){
   fixture.recordPost();
   assert.equal(fixture.db.prepare('SELECT state FROM step_attempts').get()?.state,'created');
   const sent=await req.json() as {ref:string;inputs:Record<string,string>};
   assert.equal(sent.ref,'task-v1');
   assert.equal(sent.inputs.target,'test');
   return Response.json({workflow_run_id:42});
  }
  assert.ok(url.pathname.endsWith('/actions/runs/42'));
  const registered=fixture.db.prepare('SELECT attempt_id FROM step_attempts').get() as {attempt_id:string};
  if(!claimed){
   claimed=await verifyAndClaimPinnedGitHubAction(fixture.adapter,registered.attempt_id,
    signed,audience,publicKey);
   assert.equal(claimed,true);
   assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,
    registered.attempt_id,signed,audience,{verification:'passed',count:2},publicKey),'recorded');
   assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,
    registered.attempt_id,signed,audience,{verification:'passed',count:2},publicKey),'already_recorded');
   assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,
    registered.attempt_id,signed,audience,{verification:'forged'},publicKey),'denied');
   assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,
    registered.attempt_id,signed,audience,{oversize:'x'.repeat(5000)},publicKey),'denied');
  }
  return Response.json({id:42,workflow_id:456,run_attempt:1,
   repository:{id:123,full_name:repo},path:action.workflowPath,head_branch:'task-v1',
   head_sha:sha,event:'workflow_dispatch',status:'completed',conclusion:'success'});
 };
 try{
  const outcome=await runPublishedGitHubActionTask(fixture.env,plan,plan.steps[0],runId,fixture.step,http);
  assert.deepEqual(outcome,{status:'succeeded',output:{verification:'passed',count:2}});
  assert.equal(fixture.post(),1);
  assert.ok(fixture.sleeps()<=1,'one reconciliation delay is acceptable after a signed receipt');
  assert.equal(fixture.db.prepare('SELECT state FROM step_attempts').get()?.state,'succeeded');
  // Only the WorkflowRunner is permitted to settle the parent business Run.
  assert.equal(fixture.db.prepare('SELECT outcome FROM runs').get()?.outcome,'running');
 }finally{fixture.db.close();}
});

test('a D1 receipt read failure after physical Task success stays indeterminate',async()=>{
 const f=setup();
 const contract={
  name:'Verified Task report',type:'task' as const,
  inputs:{target:{type:'string' as const,required:true}},
  outputKind:'structured' as const,
  outputSchema:{type:'object',additionalProperties:false,
   properties:{summary:{type:'string'}},required:['summary']},
 };
 const approved=await reviewedGitHubAction({...action,contract});
 const published:Plan={...plan,github_action_approvals:[approved],
  github_dynamic_input_contracts:{build:contract},
  steps:[{...plan.steps[0]!,with:{capability:'github.action',
   action:{...approved,ref,inputs:{target:'test'}}}}]};
 f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
  .run(JSON.stringify(published),'v');
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',
  event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 let claimed=false,receiptReads=0;
 const failingDb={prepare:(sql:string)=>{
  if(sql.includes('SELECT c.result_json FROM callback_receipts'))
   return {bind:()=>({first:async()=>{
    receiptReads++;
    throw Error('synthetic D1 receipt read failure');
   }})};
  return f.adapter.prepare(sql);
 }} as unknown as D1Database;
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  if(path.endsWith('/actions/workflows/456'))
   return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(path.endsWith('/git/ref/tags/task-v1'))
   return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){
   f.recordPost();
   return Response.json({workflow_run_id:42});
  }
  const attempt=f.db.prepare('SELECT attempt_id FROM step_attempts').get() as {attempt_id:string};
  if(!claimed){
   claimed=await verifyAndClaimPinnedGitHubAction(
    f.adapter,attempt.attempt_id,signed,audience,publicKey);
   assert.equal(claimed,true);
   assert.equal(await recordSignedGitHubActionTaskResult(
    f.adapter,attempt.attempt_id,signed,audience,
    {summary:'Verified delivery'},publicKey),'recorded');
  }
  return Response.json({id:42,workflow_id:456,run_attempt:1,
   repository:{id:123,full_name:repo},path:action.workflowPath,
   head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
   status:'completed',conclusion:'success'});
 };
 try{
  const outcome=await runPublishedGitHubActionTask({...f.env,DB:failingDb},
   published,published.steps[0]!,runId,f.step,http);
  assert.deepEqual(outcome,{status:'indeterminate',error_code:'task_output_unconfirmed'});
  assert.equal(receiptReads,1);
  assert.equal(f.post(),1,'a receipt read error never re-dispatches the Task');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'succeeded');
  assert.equal(f.db.prepare('SELECT outcome FROM runs').get()?.outcome,'running');
  assert.equal(f.db.prepare('SELECT COUNT(*) AS n FROM callback_receipts').get()?.n,1);
 }finally{f.db.close();}
});

test('removed or inactive pinned Workflow rejects an old Plan before reserving or dispatching',async()=>{
 const f=setup();
 const requests:string[]=[];
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  requests.push(req.method+' '+path);
  if(path.endsWith('/actions/workflows/456'))
   return Response.json({message:'Not Found'},{status:404});
  throw Error('unexpected request '+req.method+' '+path);
 };
 try{
  assert.deepEqual(await runPublishedGitHubActionTask(f.env,plan,plan.steps[0],runId,f.step,http),
   {status:'failed',error_code:'github_action_source_not_available'});
  assert.deepEqual(requests,['GET /repos/lirtual/github-actions/actions/workflows/456']);
  assert.equal(f.post(),0);
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,0);
 }finally{f.db.close();}
});
test('native Task retry interruption preserves one external dispatch',async()=>{
 const f=setup();
 let checks=0,waits=0;
 const http=async(req:Request):Promise<Response>=>{
  if(new URL(req.url).pathname.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(req.url.includes('/git/ref/'))return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){f.recordPost();return Response.json({workflow_run_id:42});}
  checks++;
  return Response.json({id:42,workflow_id:456,run_attempt:1,
   repository:{id:123,full_name:repo},path:action.workflowPath,head_branch:'task-v1',
   head_sha:sha,event:'workflow_dispatch',status:'in_progress',conclusion:null});
 };
 try{
  const step=retryStep(()=>{waits++;throw Error('native retry interrupted');});
  const outcome=await runPublishedGitHubActionTask(f.env,plan,plan.steps[0],runId,step,http);
  assert.deepEqual(outcome,{status:'indeterminate',error_code:'github_action_native_check_unconfirmed'});
  assert.equal(f.post(),1);assert.equal(checks,1);assert.equal(waits,1);
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'confirmed');
 }finally{f.db.close();}
});

test('signed Task result direct CAS distinguishes insert, identical replay and conflicting replay',async()=>{
 const fixture=setup();
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const attempt='77777777-7777-4777-8777-777777777777';
 try{
  fixture.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
   dispatch_id,state,repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
   .run(attempt,runId,'88888888-8888-4888-8888-888888888888',repo,'123',workflowRef,ref);
  assert.equal(await verifyAndClaimPinnedGitHubAction(fixture.adapter,attempt,
   signed,audience,publicKey),true);
  const send=(value:Record<string,unknown>)=>recordSignedGitHubActionTaskResult(
   fixture.adapter,attempt,signed,audience,value,publicKey);
  // Assertions are deliberately outside any HTTP inspector/reconciliation seam:
  // an inspector can convert assertion failures into unknown and mask bugs.
  assert.equal(await send({verification:'passed',count:2}),'recorded');
  const original=fixture.db.prepare(`SELECT callback_id,outcome,result_json FROM
   callback_receipts WHERE attempt_id=?`).get(attempt) as {
    callback_id:string;outcome:string;result_json:string};
  assert.equal(original.outcome,'succeeded');
  assert.deepEqual(JSON.parse(original.result_json),{verification:'passed',count:2});
  assert.equal(await send({verification:'passed',count:2}),'already_recorded');
  assert.equal(await send({verification:'forged',count:2}),'denied');
  assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM callback_receipts').get()?.n,1);
  assert.deepEqual(fixture.db.prepare(`SELECT callback_id,outcome,result_json FROM
   callback_receipts WHERE attempt_id=?`).get(attempt),original);
  assert.equal(fixture.db.prepare('SELECT state FROM step_attempts WHERE attempt_id=?')
   .get(attempt)?.state,'claimed'); // A callback is not physical GitHub success.
 }finally{fixture.db.close();}
});

test('an already-claimed Task can record and expose its signed report after parent termination',async()=>{
 const f=setup();
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const contract={
  name:'Artifact Task report',type:'task' as const,
  inputs:{target:{type:'string' as const,required:true}},
  outputKind:'structured' as const,
  outputSchema:{type:'object',additionalProperties:false,
   properties:{summary:{type:'string'}},required:['summary']},
 };
 const approved=await reviewedGitHubAction({
  repository:repo,repositoryId:123,workflowId:456,
  workflowPath:action.workflowPath,commitSha:sha,contract,
 });
 const published:Plan={...plan,github_action_approvals:[approved],
  github_dynamic_input_contracts:{build:contract},
  output:{step:'build',schema:contract.outputSchema},
  steps:[{...plan.steps[0]!,with:{capability:'github.action',
   action:{...approved,ref,inputs:{target:'test'}}}}]};
 f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?')
  .run(JSON.stringify(published),'v');
 const attempt='77777777-7777-4777-8777-777777777777';
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:repo+'/'+action.workflowPath+'@'+ref,ref,sha,
  run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 try{
  f.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
   dispatch_id,state,repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
   .run(attempt,runId,'88888888-8888-4888-8888-888888888888',
    repo,'123',repo+'/'+action.workflowPath+'@'+ref,ref);
  assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,attempt,
   signed,audience,publicKey),true);
  f.db.prepare("UPDATE runs SET outcome='failed',error_code='execution_interrupted' WHERE id=?")
   .run(runId);
  // A prior cancellation does not erase a report from the exact owner.
  f.db.prepare(`INSERT INTO github_action_cancellations
   (attempt_id,run_id,step_id,cancel_requested_at) VALUES(?,?,?,?)`)
   .run(attempt,runId,'build',2);
  const report={summary:'Uploaded one verified file'};
  assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,attempt,
   signed,audience,report,publicKey),'recorded');
  assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,attempt,
   signed,audience,report,publicKey),'already_recorded');
  assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,attempt,
   signed,audience,{summary:'conflicting report'},publicKey),'denied');
  assert.equal(f.db.prepare('SELECT outcome FROM runs WHERE id=?').get(runId)?.outcome,'failed');
  assert.deepEqual(await selectedTaskReport(f.adapter,published,runId),{
   step_id:'build',physical_state:'unknown',result:report,
  });
  f.db.prepare("UPDATE step_attempts SET state='failed' WHERE attempt_id=?").run(attempt);
  assert.deepEqual(await selectedTaskReport(f.adapter,published,runId),{
   step_id:'build',physical_state:'failed',result:report,
  });
 }finally{f.db.close();}
});

test('a terminal parent cannot grant a new Task Claim or accept an unclaimed report',async()=>{
 const f=setup();
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const attempt='99999999-9999-4999-8999-999999999999';
 try{
  f.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
   dispatch_id,state,repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
   .run(attempt,runId,'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    repo,'123',workflowRef,ref);
  f.db.prepare("UPDATE runs SET outcome='cancelled' WHERE id=?").run(runId);
  assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,attempt,
   signed,audience,publicKey),false);
  assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,attempt,
   signed,audience,{summary:'must not be accepted'},publicKey),'denied');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM callback_receipts').get()?.n,0);
 }finally{f.db.close();}
});

test('an active Run cancellation still fences a non-OpenList Task report',async()=>{
 const f=setup();
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const attempt='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 try{
  f.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
   dispatch_id,state,repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
   .run(attempt,runId,'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    repo,'123',workflowRef,ref);
  assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,attempt,
   signed,audience,publicKey),true);
  f.db.prepare(`INSERT INTO github_action_cancellations
   (attempt_id,run_id,step_id,cancel_requested_at) VALUES(?,?,?,?)`)
   .run(attempt,runId,'build',2);
  assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,attempt,
   signed,audience,{summary:'cancelled before report'},publicKey),'denied');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM callback_receipts').get()?.n,0);
 }finally{f.db.close();}
});

test('unsigned or misidentified Task results cannot be stored as terminal success',async()=>{
 const fixture=setup();
 const {publicKey,privateKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const attempt='55555555-5555-4555-8555-555555555555';
 try{
  fixture.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
   dispatch_id,state,repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
    .run(attempt,runId,'66666666-6666-4666-8666-666666666666',repo,'123',workflowRef,ref);
  assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,attempt,signed,
    audience,{verification:'passed'},publicKey),'denied');
  assert.equal(await verifyAndClaimPinnedGitHubAction(fixture.adapter,attempt,signed,
    audience,publicKey),true);
  assert.equal(await recordSignedGitHubActionTaskResult(fixture.adapter,attempt,signed,
    'workflow-github-wrong:production',{verification:'passed'},publicKey),'denied');
  assert.equal(fixture.db.prepare('SELECT count(*) AS n FROM callback_receipts').get()?.n,0);
 }finally{fixture.db.close();}
});
test('Session is not accidentally accepted through the Task executor',async()=>{
 const fixture=setup();
 try{
  const session={...plan,steps:[{...plan.steps[0],
   with:{capability:'github.action',action:{...action,type:'session',ref,inputs:{}}}}]} as Plan;
  assert.deepEqual(await runPublishedGitHubActionTask(fixture.env,session,
   session.steps[0],runId,fixture.step),
   {status:'failed',error_code:'github_action_task_required'});
  assert.equal(fixture.db.prepare('SELECT COUNT(*) AS n FROM step_attempts').get()?.n,0);
 }finally{fixture.db.close();}
});

test('cancelled parent stops a dispatched Task without polling GitHub or rewriting history',async()=>{
 const f=setup();
 let inspections=0;
 const step={do:async(name:string,_opts:unknown,callback:()=>Promise<unknown>)=>{
  if(name==='github-action-observe-build-normal'){
   f.db.prepare("UPDATE runs SET outcome='cancelled',error_code='approval_cancel_requested' WHERE id=?").run(runId);
   f.db.prepare("UPDATE step_attempts SET state='failed' WHERE run_id=?").run(runId);
  }
  return callback();
 },sleep:async()=>{throw Error('unexpected extra poll sleep');}} as unknown as WorkflowStep;
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  if(path.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(path.endsWith('/git/ref/tags/task-v1'))
   return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){f.recordPost();return Response.json({workflow_run_id:42});}
  inspections++;
  return Response.json({status:'completed',conclusion:'failure'});
 };
 try{
  const result=await runPublishedGitHubActionTask(f.env,plan,plan.steps[0],runId,step,http);
  assert.deepEqual(result,{status:'indeterminate',error_code:'github_action_parent_not_active'});
  assert.equal(f.post(),1);
  assert.equal(inspections,0,'no GitHub inspection after parent cancellation');
  assert.equal(f.db.prepare('SELECT outcome FROM runs').get()?.outcome,'cancelled');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'failed');
 }finally{f.db.close();}
});
test('cancelled parent without physical proof remains unknown after an interrupted native sleep',async()=>{
 const f=setup();
 let reads=0,sleeps=0;
 const stop=new Error('continue_bounded_poll');
 const step=retryStep(()=>{sleeps++;throw stop;},name=>{
  if(name==='github-action-observe-build-normal')
   f.db.prepare("UPDATE runs SET outcome='cancelled',error_code='approval_cancel_requested' WHERE id=?").run(runId);
 });
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  if(path.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(path.endsWith('/git/ref/tags/task-v1'))
   return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){f.recordPost();return Response.json({workflow_run_id:42});}
  reads++;
  return Response.json({status:'completed',conclusion:'failure'});
 };
 try{
  const result=await runPublishedGitHubActionTask(f.env,plan,plan.steps[0],runId,step,http);
  assert.deepEqual(result,{status:'indeterminate',error_code:'github_action_native_check_unconfirmed'});
  assert.equal(f.post(),1);
  assert.equal(sleeps,1,'bounded wait continues while physical Attempt lacks a terminal receipt');
  assert.equal(reads,0,'no untrusted GitHub terminal inference from a cancelled parent');
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'confirmed');
 }finally{f.db.close();}
});
test('GitHub job failing before OIDC claim reports failed without a false success',async()=>{
 const fixture=setup();
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  if(path.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(path.endsWith('/git/ref/tags/task-v1'))
   return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){fixture.recordPost();return Response.json({workflow_run_id:42});}
  assert.ok(path.endsWith('/actions/runs/42'));
  return Response.json({id:42,workflow_id:action.workflowId,run_attempt:1,
   repository:{id:123,full_name:repo},path:action.workflowPath,head_branch:'task-v1',
   head_sha:sha,event:'workflow_dispatch',status:'completed',conclusion:'failure'});
 };
 try{
  const outcome=await runPublishedGitHubActionTask(fixture.env,plan,plan.steps[0],runId,fixture.step,http);
  assert.deepEqual(outcome,{status:'failed',error_code:'github_action_failed'});
  assert.equal(fixture.post(),1);
  assert.equal(fixture.sleeps(),0);
  const settled=fixture.db.prepare('SELECT state,owner_run_id FROM step_attempts').get();
  assert.equal(settled?.state,'failed');
  assert.equal(settled?.owner_run_id,null);
 }finally{fixture.db.close();}
});

test('workflow_cancel requests a Task cancellation exactly once and preserves parent until physical termination',async()=>{
 const f=setup(),originalFetch=globalThis.fetch;
 const attempt='33333333-3333-4333-8333-333333333333';
 try{
  f.db.prepare(`INSERT INTO step_attempts(
   attempt_id,run_id,step_id,capability_id,dispatch_id,state,
   repository,repository_id,workflow_ref,ref,
   candidate_run_id,candidate_run_attempt,created_at,updated_at)
   VALUES(?,?,?,'github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
   .run(attempt,runId,'build','44444444-4444-4444-8444-444444444444',
    repo,String(action.repositoryId),workflowRef,ref);
  let cancels=0,physicalEnded=false;
  globalThis.fetch=async(input:RequestInfo|URL)=>{
   const request=input instanceof Request?input:new Request(input);
   const pathname=new URL(request.url).pathname;
   if(request.method==='POST'){
    assert.ok(pathname.endsWith('/actions/runs/42/cancel'));
    cancels++;
    return new Response(null,{status:202});
   }
   assert.ok(pathname.endsWith('/actions/runs/42'));
   return Response.json({id:42,workflow_id:action.workflowId,run_attempt:1,
    repository:{id:action.repositoryId,full_name:repo},
    path:action.workflowPath,head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
    status:physicalEnded?'completed':'in_progress',
    conclusion:physicalEnded?'cancelled':null});
  };
  const service=new WorkflowService(f.env);
  assert.equal((await service.cancel(runId,'build')).cancellation,'cancel_requested');
  assert.equal((await service.cancel(runId,'build')).cancellation,'already_requested');
  assert.equal(cancels,1);
  assert.equal(f.db.prepare('SELECT outcome FROM runs').get()?.outcome,'running');
  physicalEnded=true;
  const settled=await service.cancel(runId,'build');
  assert.equal(settled.cancellation,'terminal_confirmed');
  assert.equal(settled.physical_terminated,true);
  assert.equal((await service.cancel(runId,'build')).cancellation,'terminal_confirmed');
  assert.equal(cancels,1);
  assert.equal(f.db.prepare('SELECT state FROM step_attempts').get()?.state,'cancelled');
  assert.equal(f.db.prepare('SELECT outcome FROM runs').get()?.outcome,'running');
 }finally{globalThis.fetch=originalFetch;f.db.close();}
});

test('dynamic Task OIDC Claim and signed result bind to exact bounded child ID',async()=>{
 const f=setup();
 const dynamic:Plan={...plan,steps:[{id:'each',uses:'flow.foreach',needs:[],
  with:{items:{ref:'inputs.items'},max_items:2,
   template:{id:'verify',uses:'github.run',with:plan.steps[0].with}}}]};
 const child=publishedGitHubActionStep(dynamic,'each_0_verify');
 assert.ok(child);
 f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(dynamic),'v');
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const signed=await new SignJWT({repository:repo,repository_id:'123',
   workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 let claimed=false;
 const http=async(req:Request):Promise<Response>=>{
  const path=new URL(req.url).pathname;
  if(path.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
  if(path.endsWith('/git/ref/tags/task-v1'))return Response.json({ref,object:{type:'commit',sha}});
  if(req.method==='POST'){f.recordPost();return Response.json({workflow_run_id:42});}
  const stored=f.db.prepare('SELECT attempt_id,step_id FROM step_attempts').get() as {
    attempt_id:string;step_id:string};
  assert.equal(stored.step_id,'each_0_verify');
  if(!claimed){
   claimed=await verifyAndClaimPinnedGitHubAction(f.adapter,stored.attempt_id,
     signed,audience,publicKey);
   assert.equal(claimed,true);
   assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,stored.attempt_id,
    signed,audience,{checked:'dynamic'},publicKey),'recorded');
  }
  return Response.json({id:42,workflow_id:action.workflowId,run_attempt:1,
   repository:{id:123,full_name:repo},path:action.workflowPath,
   head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
   status:'completed',conclusion:'success'});
 };
 try{
  const first=await runPublishedGitHubActionTask(f.env,dynamic,child,runId,f.step,http);
  assert.deepEqual(first,{status:'succeeded',output:{checked:'dynamic'}});
  assert.equal(f.post(),1);
  await assert.rejects(()=>runPublishedGitHubActionTask(f.env,dynamic,child,runId,f.step,http),
    /github_action_attempt_not_registered/);
  assert.equal(f.post(),1,'reentry after missing native checkpoint does not re-dispatch');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,1);
 }finally{f.db.close();}
});

test('retired GitHub Drop claim callbacks are rejected; ordinary signed task results still work',async()=>{
 const f=setup();
 const attempt='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const jwt=await new SignJWT({repository:repo,repository_id:'123',
  workflow_ref:workflowRef,ref,sha,run_id:'42',run_attempt:'1',
  event_name:'workflow_dispatch'})
  .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
  .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 f.db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,
  dispatch_id,state,repository,repository_id,workflow_ref,ref,
  candidate_run_id,candidate_run_attempt,created_at,updated_at)
  VALUES(?,?,'build','github.action',?,'confirmed',?,?,?,?,42,1,1,1)`)
 .run(attempt,runId,'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  repo,'123',workflowRef,ref);
 try{
  assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,attempt,jwt,audience,publicKey),true);
  const send=(v:Record<string,unknown>)=>recordSignedGitHubActionTaskResult(
   f.adapter,attempt,jwt,audience,v,publicKey);
  assert.equal(await send({drop_claim_v:1,sealed_claim:'retired'}),'denied');
  assert.equal(await send({claim_receipt_ref:attempt}),'denied');
  assert.equal(await send({status:'ok'}),'recorded');
  assert.equal(await send({status:'ok'}),'already_recorded');
 }finally{f.db.close();}
});

test('cancellation before GitHub Task Attempt is skipped without dispatch',async()=>{
 const f=setup();let posts=0;
 try{
  f.db.prepare("UPDATE runs SET error_code='cloudflare_action_cancel_requested' WHERE id=?").run(runId);
  const http=async(req:Request):Promise<Response>=>{
   if(req.method==='POST'){posts++;throw Error('unexpected physical Task');}
   return Response.json({id:456,path:action.workflowPath,state:'active'});
  };
  const result=await runPublishedGitHubActionTask(f.env,plan,plan.steps[0]!,runId,f.step,http);
  assert.deepEqual(result,{status:'skipped',error_code:'run_cancelled'});
  assert.equal(posts,0);
  assert.equal(f.db.prepare('SELECT COUNT(*) n FROM step_attempts').get()?.n,0);
 }finally{f.db.close();}
});

import {OPENLIST_TASK_QUEUE_MS,OPENLIST_TASK_QUEUE_POLL_MS,OPENLIST_TASK_EXECUTION_POLL_MS,
 openListTaskExecutionBudget} from '../src/github-action-openlist-resource.ts';

test('OpenList task uses independent queue and Claim deadlines; expired unclaimed work cannot start',async()=>{
 for(const scenario of ['long_queue','queue_expiry','queue_unknown','execution_expiry'] as const){
  const f=setup();
  try{
   const reviewed={...action,workflowPath:'.github/workflows/cloud-transfer.yml'};
   const current={...plan,github_action_approvals:[reviewed],steps:[{...plan.steps[0]!,
    with:{...plan.steps[0]!.with,action:{...reviewed,ref,inputs:{target:'test'}}}}]};
   f.db.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(current));
   const {privateKey,publicKey}=await generateKeyPair('RS256');
   const signed=await new SignJWT({repository:repo,repository_id:'123',
    workflow_ref:repo+'/'+reviewed.workflowPath+'@'+ref,ref,sha,run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
    .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
    .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
   const budget=openListTaskExecutionBudget(reviewed)!;
   let clock=Date.now(),start=clock,checks=0,cancels=0,claimed=false,sleeps:number[]=[];
   const workflow=retryStep(delay=>{sleeps.push(delay);clock+=delay;});
   const http=async(req:Request)=>{
    const path=new URL(req.url).pathname;
    if(path.endsWith('/actions/workflows/456'))
     return Response.json({id:456,path:reviewed.workflowPath,state:'active'});
    if(path.endsWith('/git/ref/tags/task-v1'))return Response.json({ref,object:{type:'commit',sha}});
    if(req.method==='POST'){
     if(path.endsWith('/cancel')){
      assert.ok(path.endsWith('/runs/42/cancel'));cancels++;
      throw Error('lost ACK');
     }
     f.recordPost();
     f.db.prepare('UPDATE step_attempts SET created_at=?').run(start);
     return Response.json({workflow_run_id:42});
    }
    checks++;
    const registered=f.db.prepare('SELECT attempt_id FROM step_attempts').get() as {attempt_id:string};
    if((scenario==='long_queue'||scenario==='execution_expiry')&&!claimed&&checks===2){
     clock=start+OPENLIST_TASK_QUEUE_MS-OPENLIST_TASK_QUEUE_POLL_MS;
     assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,registered.attempt_id,signed,audience,publicKey),true);
     f.db.prepare('UPDATE step_attempts SET updated_at=?').run(clock);
     claimed=true;
    }
    if(scenario==='queue_expiry'||scenario==='queue_unknown'){
     if(checks===1){
      const created=Date.now()-OPENLIST_TASK_QUEUE_MS-1;
      clock=created+OPENLIST_TASK_QUEUE_MS;
      f.db.prepare('UPDATE step_attempts SET created_at=?').run(created);
      assert.equal(await verifyAndClaimPinnedGitHubAction(f.adapter,registered.attempt_id,signed,audience,publicKey),false);
     }
     if(scenario==='queue_unknown')return new Response(null,{status:503});
    }
    if(scenario==='execution_expiry'&&checks===3)
     clock=start+OPENLIST_TASK_QUEUE_MS-OPENLIST_TASK_QUEUE_POLL_MS+budget;
    if(scenario==='execution_expiry'&&cancels===1)
     assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,registered.attempt_id,signed,audience,
      {partial:true},publicKey),'recorded');
    const terminal=scenario==='long_queue'?checks>=3:
     scenario==='queue_expiry'||scenario==='execution_expiry'?cancels>0:false;
    if(terminal&&scenario==='long_queue')
     assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,registered.attempt_id,signed,audience,
      {completed:true},publicKey),'recorded');
    return Response.json({id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:repo},
     path:reviewed.workflowPath,head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
     status:terminal?'completed':claimed?'in_progress':'queued',
     conclusion:terminal?(scenario==='long_queue'?'success':'cancelled'):null});
   };
   const result=await runPublishedGitHubActionTask(f.env,current, current.steps[0]!,runId,workflow,http,()=>clock);
   assert.equal(f.post(),1);
   if(scenario==='long_queue'){
    assert.deepEqual(result,{status:'succeeded',output:{completed:true}});
    assert.equal(cancels,0);assert.deepEqual(sleeps,[OPENLIST_TASK_QUEUE_POLL_MS,OPENLIST_TASK_EXECUTION_POLL_MS]);
   }else if(scenario==='queue_expiry'){
    assert.deepEqual(result,{status:'failed',error_code:'github_action_queue_expired'});assert.equal(cancels,1);
   }else if(scenario==='queue_unknown'){
    assert.deepEqual(result,{status:'indeterminate',error_code:'github_action_queue_expiry_unconfirmed'});
    assert.equal(cancels,0);
   }else{
    assert.equal(result.status,'failed');assert.equal(cancels,1);
    assert.equal(f.db.prepare('SELECT result_json FROM callback_receipts').get()?.result_json,JSON.stringify({partial:true}));
   }
  }finally{f.db.close();}
 }
});

test('32 Task instances share one Run without consuming a Step per poll',async()=>{
 const f=setup();
 try{
  const reviewed={...action,workflowPath:'.github/workflows/cloud-transfer.yml'};
  const steps=Array.from({length:32},(_,i)=>({...plan.steps[0]!,id:'task'+i,
   with:{capability:'github.action',action:{...reviewed,ref,inputs:{target:'test'}}}}));
  const current={...plan,github_action_approvals:[reviewed],steps};
  f.db.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(current));
  const checks=new Map<number,number>();
  const durableNames=new Set<string>();
  const step=retryStep(()=>{},name=>{
   assert.ok(!durableNames.has(name),'duplicate durable Step name');
   durableNames.add(name);
   assert.ok(durableNames.size<=1024,'entire Instance budget');
  });
  const now=Date.now();
  const http=async(req:Request)=>{
   const path=new URL(req.url).pathname;
   if(path.endsWith('/actions/workflows/456'))
    return Response.json({id:456,path:reviewed.workflowPath,state:'active'});
   if(path.endsWith('/git/ref/tags/task-v1'))return Response.json({ref,object:{type:'commit',sha}});
   if(req.method==='POST'){
    f.recordPost();
    return Response.json({workflow_run_id:1000+f.post()});
   }
   const id=Number(path.split('/').at(-1));
   const count=(checks.get(id)??0)+1;checks.set(id,count);
   return Response.json({id,workflow_id:456,run_attempt:1,repository:{id:123,full_name:repo},
    path:reviewed.workflowPath,head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
    status:count>=288?'completed':'queued',conclusion:count>=288?'cancelled':null});
  };
  // Same parent and native Step namespace, maximum compiled Task count.
  // Parallel waves mirror the runner's maximum concurrent DAG width.
  for(let i=0;i<steps.length;i+=8){
   const outcomes=await Promise.all(steps.slice(i,i+8).map(s=>
    runPublishedGitHubActionTask(f.env,current,s,runId,step,http,()=>now)));
   assert.deepEqual(outcomes,Array(8).fill({status:'failed',error_code:'github_action_cancelled_reason_unknown'}));
  }
  assert.equal(f.post(),32);
  assert.equal(checks.size,32);
  assert.equal([...checks.values()].reduce((a,b)=>a+b,0),32*288);
  assert.equal(durableNames.size,64);
  assert.equal(f.db.prepare("SELECT count(*) AS n FROM step_attempts WHERE state='cancelled'").get()?.n,32);
 }finally{f.db.close();}
});

test('manual OpenList administrator recovery is not a public Task timing consumer',()=>{
 assert.equal(openListTaskExecutionBudget({...action,workflowPath:'.github/workflows/openlist-admin-reset.yml'}),null);
});

test('Task output mapping resolves persisted dependencies in the actual Task execution path',async()=>{
 const f=setup();
 const contract={name:'Mapped Task',type:'task' as const,
  inputs:{target:{type:'string' as const,required:true}},
  outputKind:'structured' as const,outputSchema:{type:'object',additionalProperties:false,
   properties:{summary:{type:'string'}},required:['summary']}};
 const reviewed=await reviewedGitHubAction({...action,contract});
 const current:Plan={...plan,github_action_approvals:[reviewed],
  github_dynamic_input_contracts:{build:contract},
  steps:[{id:'source',uses:'result.emit',needs:[],with:{data:{target:'actual'}}},
   {...plan.steps[0]!,needs:['source'],with:{capability:'github.action',
    action:{...reviewed,ref,inputs:{target:{ref:'steps.source.output.target'}}}}}]};
 f.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(current),'v');
 const task=current.steps[1]!;
 const unexpected=async()=>{throw Error('must not contact GitHub');};
 try{
  assert.deepEqual(await runPublishedGitHubActionTask(f.env,current,task,runId,f.step,unexpected),
   {status:'failed',error_code:'github_action_input_source_unavailable'});
  f.db.prepare('INSERT INTO run_steps(run_id,step_id,status,output,updated_at) VALUES(?,?,?,?,?)')
   .run(runId,'source','succeeded',JSON.stringify({target:123}),Date.now());
  assert.deepEqual(await runPublishedGitHubActionTask(f.env,current,task,runId,f.step,unexpected),
   {status:'failed',error_code:'github_action_wrong_type'});
  f.db.prepare('UPDATE run_steps SET output=? WHERE run_id=? AND step_id=?')
   .run(JSON.stringify({target:'actual'}),runId,'source');
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,0);
  const {privateKey,publicKey}=await generateKeyPair('RS256');
  const signed=await new SignJWT({repository:repo,repository_id:'123',workflow_ref:workflowRef,ref,sha,
    run_id:'42',run_attempt:'1',event_name:'workflow_dispatch'})
   .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
   .setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
  let claimed=false;
  const http=async(req:Request):Promise<Response>=>{
   const path=new URL(req.url).pathname;
   if(path.endsWith('/actions/workflows/456'))return Response.json({id:456,path:action.workflowPath,state:'active'});
   if(path.endsWith('/git/ref/tags/task-v1'))return Response.json({ref,object:{type:'commit',sha}});
   if(req.method==='POST'){
    f.recordPost();
    assert.equal((await req.json() as any).inputs.target,'actual');
    return Response.json({workflow_run_id:42});
   }
   assert.ok(path.endsWith('/actions/runs/42'));
   if(!claimed){
    const row=f.db.prepare('SELECT attempt_id FROM step_attempts').get() as {attempt_id:string};
    claimed=await verifyAndClaimPinnedGitHubAction(f.adapter,row.attempt_id,signed,audience,publicKey);
    assert.equal(claimed,true);
    assert.equal(await recordSignedGitHubActionTaskResult(f.adapter,row.attempt_id,signed,audience,
     {summary:'consumed'},publicKey),'recorded');
   }
   return Response.json({id:42,workflow_id:456,run_attempt:1,repository:{id:123,full_name:repo},
    path:action.workflowPath,head_branch:'task-v1',head_sha:sha,event:'workflow_dispatch',
    status:'completed',conclusion:'success'});
  };
  assert.deepEqual(await runPublishedGitHubActionTask(f.env,current,task,runId,f.step,http),
   {status:'succeeded',output:{summary:'consumed'}});
  assert.equal(f.post(),1);
 }finally{f.db.close();}
});
