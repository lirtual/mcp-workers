import test from 'node:test';
import assert from 'node:assert/strict';
import { observeInstance, shouldExpireUnconfirmedOutcome, unresolvedNativeTerminalError } from '../src/instance-observation.ts';

test('unexpected terminal Workflow status retains business uncertainty without inventing failure', () => {
 assert.equal(unresolvedNativeTerminalError('errored','running'),'orchestration_errored');
 assert.equal(unresolvedNativeTerminalError('terminated','queued'),'orchestration_terminated');
 assert.equal(unresolvedNativeTerminalError('complete','queued'),null);
 assert.equal(unresolvedNativeTerminalError('running','running'),null);
 assert.equal(unresolvedNativeTerminalError('errored','succeeded'),null);
});

test('existing Workflow instance observation confirms its actual state', async () => {
 const observed=await observeInstance({get:async()=>({status:async()=>({status:'running'})})},'run-id');
 assert.deepEqual(observed,{kind:'found',status:'running'});
});
test('only explicit not-found permits same-id creation; transient errors do not', async () => {
 const unavailable=await observeInstance({get:async()=>{throw Error('Cloudflare service unavailable')}},'run-id');
 assert.deepEqual(unavailable,{kind:'unavailable'});
 const timedOut=await observeInstance({get:async()=>({status:async()=>{throw Error('network timeout')}})},'run-id');
 assert.deepEqual(timedOut,{kind:'unavailable'});
 const missing=await observeInstance({get:async()=>{throw Error('instance.not_found')}},'run-id');
 assert.deepEqual(missing,{kind:'missing'});
 const edgeMissing=await observeInstance({get:async()=>{throw Error('(instance.not_found) Instance not found')}},'run-id');
 assert.deepEqual(edgeMissing,{kind:'missing'});
 const unknown=await observeInstance({get:async()=>{throw Error('unexpected instance not found for an unrelated request')}},'run-id');
 assert.deepEqual(unknown,{kind:'unavailable'});
});
test('stalled native complete is only expired after a bounded settling window', () => {
 const now=1_000_000,window=10*60_000;
 assert.equal(shouldExpireUnconfirmedOutcome('complete','queued',now-window+100,now),false);
 assert.equal(shouldExpireUnconfirmedOutcome('complete','running',now-window-1,now),true);
 assert.equal(shouldExpireUnconfirmedOutcome('running','running',now-window-1,now),false);
 assert.equal(shouldExpireUnconfirmedOutcome('unknown','queued',now-window-1,now),false);
 assert.equal(shouldExpireUnconfirmedOutcome('complete','succeeded',now-window-1,now),false);
});

test('#1046 stores only an exact terminal observation; never changes business result or overwrites conflicting evidence',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readFileSync}=await import('node:fs');
 const {recordNativeTerminalObservation}=await import('../src/instance-observation.ts');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const name of ['0001_s1.sql','0002_native_complete_seen.sql','0023_execution_terminal_proof.sql'])
  db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 db.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)").run();
 db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d','{}',1)").run();
 db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,native_complete_seen_at) VALUES('r','wf','v','i','d','{}','started','indeterminate','outcome_unconfirmed',1,2,3)").run();
 const d1={prepare(sql:string){
  let args:any[]=[];
  return {bind(...v:any[]){args=v;return this;},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
   async first(){return db.prepare(sql).get(...args)??null;}};
 }} as unknown as D1Database;
 const row=()=>db.prepare("SELECT outcome,error_code,updated_at,native_complete_seen_at,execution_terminal_proof FROM runs WHERE id='r'").get()!;
 const unchanged={outcome:'indeterminate',error_code:'outcome_unconfirmed',updated_at:2,native_complete_seen_at:3,execution_terminal_proof:null};
 assert.deepEqual({...row()},unchanged);
 const id={id:'r',instance_id:'i',version_id:'v'};
 for(const observation of [{kind:'missing'},{kind:'unavailable'},{kind:'found',status:'running'}] as const)
  assert.equal(await recordNativeTerminalObservation(d1,id,observation,100),'not_terminal');
 assert.equal(await recordNativeTerminalObservation(d1,{...id,instance_id:'wrong'},{kind:'found',status:'complete'},100),'conflict');
 assert.equal(await recordNativeTerminalObservation(d1,{...id,version_id:'wrong'},{kind:'found',status:'complete'},100),'conflict');
 assert.deepEqual({...row()},unchanged);
 assert.equal(await recordNativeTerminalObservation(d1,id,{kind:'found',status:'complete'},100),'recorded');
 const proof=JSON.stringify({instance_id:'i',status:'complete',observed_at:100});
 assert.deepEqual({...row()},{...unchanged,execution_terminal_proof:proof});
 assert.equal(await recordNativeTerminalObservation(d1,id,{kind:'found',status:'complete'},200),'already_recorded');
 assert.equal(await recordNativeTerminalObservation(d1,id,{kind:'found',status:'errored'},300),'conflict');
 assert.deepEqual({...row()},{...unchanged,execution_terminal_proof:proof});
 db.prepare("UPDATE runs SET execution_terminal_proof=NULL,start_state='reserved' WHERE id='r'").run();
 assert.equal(await recordNativeTerminalObservation(d1,id,{kind:'found',status:'complete'},400),'conflict');
 assert.equal(row().execution_terminal_proof,null);
 db.prepare("UPDATE runs SET start_state='started' WHERE id='r'").run();
 const raced=await Promise.all([
  recordNativeTerminalObservation(d1,id,{kind:'found',status:'complete'},401),
  recordNativeTerminalObservation(d1,id,{kind:'found',status:'errored'},402),
 ]);
 assert.deepEqual(raced.sort(),['conflict','recorded']);
 const saved=JSON.parse(String(row().execution_terminal_proof));
 assert.equal(saved.instance_id,'i');
 assert.ok(['complete','errored'].includes(saved.status));
 assert.throws(()=>db.prepare("UPDATE runs SET execution_terminal_proof=? WHERE id='r'").run('not-json'),/CHECK constraint/);
 assert.throws(()=>db.prepare("UPDATE runs SET execution_terminal_proof=? WHERE id='r'").run(JSON.stringify({data:'x'.repeat(4096)})),/CHECK constraint/);
});

test('#1046 hourly fallback is bounded, prioritizes recent candidates, and does not change business states',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readFileSync}=await import('node:fs');
 const {collectNativeTerminalProofs,NATIVE_PROOF_HOURLY_LIMIT}=await import('../src/instance-observation.ts');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const name of ['0001_s1.sql','0023_execution_terminal_proof.sql'])
  db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 db.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)").run();
 db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d','{}',1)").run();
 const now=Date.UTC(2026,10,26,0);
 const insert=db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at) VALUES(?,'wf','v',?,'d','{}',?,'indeterminate',?,?)");
 for(let i=0;i<400;i++)insert.run('old-'+i,'old-'+i,'started',now-10*86400000,now-10*86400000);
 for(let i=0;i<NATIVE_PROOF_HOURLY_LIMIT+3;i++)insert.run('recent-'+i,'recent-'+i,'started',now-10000+i,now-10000+i);
 insert.run('reserved','reserved','reserved',now,now);
 insert.run('fresh','fresh','started',now,now);
 insert.run('fresh-failure','fresh-failure','started',now-1,now-1);
 const seen:string[]=[];
 let queries=0;
 const env={DB:{prepare(sql:string){
  queries++;let args:any[]=[];
  return {bind(...v:any[]){args=v;return this;},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
   async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};}};
 }},WORKFLOW:{async get(id:string){seen.push(id);if(id==='fresh-failure')throw Error('timeout');
   return {async status(){return {status:id==='fresh'?'complete':'running'};}};}}} as unknown as {DB:D1Database;WORKFLOW:Workflow};
 await collectNativeTerminalProofs(env,now+60000,now+60000);
 assert.equal(queries,0);assert.equal(seen.length,0);
 const result=await collectNativeTerminalProofs(env,now,now+500);
 assert.equal(seen.length,NATIVE_PROOF_HOURLY_LIMIT);
 assert.equal(seen[0],'fresh');assert.equal(seen[1],'fresh-failure');
 assert.equal(seen.some(id=>id.startsWith('old-')||id==='reserved'),false);
 assert.equal(result.recorded,1);
 assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE outcome<>'indeterminate'").get()?.n,0);
 assert.equal(db.prepare("SELECT count(*) AS n FROM runs WHERE execution_terminal_proof IS NOT NULL").get()?.n,1);
 seen.length=0;
 db.prepare("UPDATE runs SET updated_at=? WHERE execution_terminal_proof IS NULL").run(now-10*86400000);
 await collectNativeTerminalProofs(env,now+3600000,now+3600000);
 assert.equal(seen.length,0,'no eligible candidate means no native lookup');
});

test('#1046 current Task physical observations reuse the same bounded proof without changing durable execution',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readFileSync,readdirSync}=await import('node:fs');
 const {collectNativeTerminalProofs}=await import('../src/instance-observation.ts');
 const {observeGitHubTaskTerminalFact}=await import('../src/github-action-attempt-inspection.ts');
 const {inspectGitHubActionRun}=await import('../src/github-action-run-inspection.ts');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const dir=new URL('../migrations/',import.meta.url);
 for(const name of readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
  db.exec(readFileSync(new URL(name,dir),'utf8'));
 const now=Date.UTC(2026,10,26,0);
 const action={repository:'autoactions/github-actions',repositoryId:1452488311,workflowId:413147310,
  workflowPath:'.github/workflows/download.yml',commitSha:'a'.repeat(40),type:'task' as const,contractDigest:'b'.repeat(64)};
 const resolved='c'.repeat(40),ref='refs/heads/main';
 const plan={version:1,name:'Current task',github_execution_approved:true,github_action_approvals:[action],
  steps:['one','two','three'].map(id=>({id,uses:'github.run',needs:[],with:{capability:'github.action',action:{...action,ref,inputs:{}}}}))};
 db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)");
 db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d',?,1)").run(JSON.stringify(plan));
 const native={instance_id:'r',status:'complete',observed_at:now-100};
 db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,execution_terminal_proof) VALUES('r','wf','v','r','d','{}','started','indeterminate','github_action_native_check_unconfirmed',?,?,?)")
  .run(now-1000,now-500,JSON.stringify(native));
 const ids=['11111111-1111-4111-8111-111111111111','22222222-2222-4222-8222-222222222222','33333333-3333-4333-8333-333333333333'];
 for(const [i,step] of ['one','two','three'].entries()){
  db.prepare("INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at) VALUES('r',?,'indeterminate','github_action_native_check_unconfirmed',?)").run(step,now-500);
  db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,resolved_sha,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES(?,'r',?,'github.action',?,'claimed',?,?,?,?,?, ?,1,?,1,?,?)")
   .run(ids[i],step,'dispatch-'+i,action.repository,String(action.repositoryId),action.repository+'/'+action.workflowPath+'@'+ref,ref,resolved,42+i,42+i,now-1000,now-500);
 }
 const before=db.prepare("SELECT id,outcome,error_code,updated_at FROM runs").all();
 const stepsBefore=db.prepare("SELECT * FROM run_steps ORDER BY step_id").all();
 const attemptsBefore=db.prepare("SELECT * FROM step_attempts ORDER BY attempt_id").all();
 const seen:number[]=[];
 const d1={prepare(sql:string){let args:any[]=[];return {bind(...v:any[]){args=v;return this;},
  async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
  async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};}}}};
 const env={DB:d1,GITHUB_DISPATCH_TOKEN:'test-only',WORKFLOW:{async get(){throw Error('native evidence is already persisted');}}} as unknown as Parameters<typeof collectNativeTerminalProofs>[0];
 const inspect:typeof observeGitHubTaskTerminalFact=(p,a,tok)=>observeGitHubTaskTerminalFact(p,a,tok,
  (reviewed,run,attempt,token,expectedRef)=>inspectGitHubActionRun(reviewed,run,attempt,token,expectedRef,async request=>{
   seen.push(run);
   assert.equal(new URL(request.url).pathname,'/repositories/'+action.repositoryId+'/actions/runs/'+run);
   return Response.json({id:run,workflow_id:action.workflowId,run_attempt:attempt,
    repository:{id:action.repositoryId,full_name:'autoactions/actions'},path:action.workflowPath,
    head_branch:'main',head_sha:run===44?'d'.repeat(40):resolved,event:'workflow_dispatch',
    status:'completed',conclusion:run===43?'failure':'success'});
  }),now);
 const first=await collectNativeTerminalProofs(env,now,now,inspect);
 assert.equal(first.checked,3);assert.equal(first.recorded,2);assert.equal(first.unavailable,1);
 assert.deepEqual(seen,[42,43,44]);
 const saved=JSON.parse(String(db.prepare("SELECT execution_terminal_proof FROM runs WHERE id='r'").get()?.execution_terminal_proof));
 assert.deepEqual({...saved,github_attempts:undefined},{...native,github_attempts:undefined});
 assert.deepEqual(saved.github_attempts.map((f:any)=>[f.attempt_id,f.run_id,f.conclusion]),[[ids[0],42,'success'],[ids[1],43,'failure']]);
 assert.deepEqual(db.prepare("SELECT id,outcome,error_code,updated_at FROM runs").all(),before);
 assert.deepEqual(db.prepare("SELECT * FROM run_steps ORDER BY step_id").all(),stepsBefore);
 assert.deepEqual(db.prepare("SELECT * FROM step_attempts ORDER BY attempt_id").all(),attemptsBefore);
 seen.length=0;
 // A backlog of fresh unavailable native observations cannot consume
 // the whole shared budget before the unresolved Task is reached.
 for(let i=0;i<12;i++)
  db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at) VALUES(?,'wf','v',?,'d','{}','started','indeterminate',?,?)")
   .run('pending-'+i,'pending-'+i,now,now);
 const second=await collectNativeTerminalProofs(env,now+3600000,now+3600000,inspect);
 assert.equal(second.checked,12);
 assert.deepEqual(seen,[44],'verified facts are not reread; unresolved Task is not starved');
});

test('native completion retains an exact internal RPC fact without changing an unknown result',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readFileSync,readdirSync}=await import('node:fs');
 const {recordNativeTerminalObservation}=await import('../src/instance-observation.ts');
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 const dir=new URL('../migrations/',import.meta.url);
 for(const name of readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
  db.exec(readFileSync(new URL(name,dir),'utf8'));
 const id='11111111-1111-4111-8111-111111111111',version='22222222-2222-4222-8222-222222222222';
 const run={id,instance_id:id,version_id:version};
 db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','fixture','{}',1,1)");
 db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,'wf','d','{}',1)").run(version);
 db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at) VALUES(?,'wf',?,?,'d','{}','started','indeterminate','cloudflare_outcome_unknown',1,2)").run(id,version,id);
 const closure={kind:'synchronous-v1',run_id:id,step_id:'notify',invocation_id:'33333333-3333-4333-8333-333333333333',deployment_id:'44444444-4444-4444-8444-444444444444',input_digest:'a'.repeat(64),contract_digest:'b'.repeat(64)};
 const output={kind:'cloudflare-execution-closures-v1',run_id:id,version_id:version,closures:[closure]};
 const d1={prepare(sql:string){
  let args:string[]=[];
  return {bind(...v:string[]){args=v;return this;},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
   async first(){return db.prepare(sql).get(...args)??null;}};
 }} as unknown as D1Database;
 const get=async(status:string,value:unknown)=>observeInstance({get:async()=>({status:async()=>({status,output:value})})},id);
 const stored=()=>db.prepare('SELECT outcome,error_code,updated_at,execution_terminal_proof FROM runs WHERE id=?').get(id)!;
 const observation=await get('complete',output);
 assert.equal(await recordNativeTerminalObservation(d1,run,observation,20),'recorded');
 assert.equal(stored().outcome,'indeterminate');assert.equal(stored().error_code,'cloudflare_outcome_unknown');assert.equal(stored().updated_at,2);
 assert.deepEqual(JSON.parse(String(stored().execution_terminal_proof)),{instance_id:id,status:'complete',observed_at:20,cloudflare_executions:output});
 const prior=stored().execution_terminal_proof;
 assert.equal(await recordNativeTerminalObservation(d1,run,await get('complete',{...output,version_id:id}),21),'conflict');
 assert.equal(stored().execution_terminal_proof,prior);
 // A competing physical Task retains the entire existing shared proof budget.
 db.prepare('UPDATE runs SET execution_terminal_proof=NULL WHERE id=?').run(id);
 db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,created_at,updated_at) VALUES('attempt',?,'task','github.action','dispatch','claimed','fixture/repo','1','fixture/repo/.github/workflows/test.yml@refs/heads/main','refs/heads/main',1,1,1,2)").run(id);
 assert.equal(await recordNativeTerminalObservation(d1,run,observation,22),'recorded');
 assert.deepEqual(JSON.parse(String(stored().execution_terminal_proof)),{instance_id:id,status:'complete',observed_at:22});
 assert.equal(stored().outcome,'indeterminate');
 assert.equal(db.prepare("SELECT state FROM step_attempts WHERE attempt_id='attempt'").get()?.state,'claimed');
 for(const [status,value] of [
  ['running',output],['errored',output],['complete',{...output,extra:'untrusted'}],
  ['complete',{...output,closures:[closure,closure]}],['complete',{...output,closures:[{...closure,run_id:version}]}],
  ['complete',{...output,closures:Array.from({length:100},(_,i)=>({...closure,step_id:'notify-'+i}))}],
 ] as const){
  assert.deepEqual(await get(status,value),{kind:'found',status});
 }
});

test('late native closure appends only to the exact settled Run and existing proof',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {readFileSync,readdirSync}=await import('node:fs');
 const {BARK_CLOUDFLARE_ACTION}=await import('../src/cloudflare-action-contract.ts');
 const {recordNativeTerminalObservation,collectNativeTerminalProofs}=await import('../src/instance-observation.ts');
 const sql=new DatabaseSync(':memory:');t.after(()=>sql.close());
 const dir=new URL('../migrations/',import.meta.url);
 for(const name of readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort())
  sql.exec(readFileSync(new URL(name,dir),'utf8'));
 const db={prepare(statement:string){
  let args:any[]=[];
  return {bind(...values:any[]){args=values;return this;},
   async run(){return {meta:{changes:Number(sql.prepare(statement).run(...args).changes)}};},
   async all(){return {results:sql.prepare(statement).all(...args)};},
   async first(){return sql.prepare(statement).get(...args)??null;}};
 }} as unknown as D1Database;
 const now=3600000;
 for(const mode of ['direct','automatic','conflicting-invocation','not-settled','unresolved-task','task-proof','task-proof-mismatch','tag-task-proof','tag-task-wrong-sha','unowned-task-success','future-invocation','cancelled-invocation','historical-proof'])await t.test(mode,async()=>{
  const id=crypto.randomUUID(),version=crypto.randomUUID(),inv=crypto.randomUUID(),dep=crypto.randomUUID();
  const digest='b'.repeat(64),input='a'.repeat(64);
  sql.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES(?,?,'{}',1,1)").run(id,mode);
  const grant={executor:'cloudflare',provider:'bark',action:BARK_CLOUDFLARE_ACTION.action,contract_digest:digest,deployment_id:dep};
  const tagged=['tag-task-proof','tag-task-wrong-sha'].includes(mode);
  const sha='d'.repeat(40);
  const ref=tagged?'refs/tags/test':'refs/heads/main';
  const pinned={repository:'fixture/repo',repositoryId:1,workflowId:2,workflowPath:'.github/workflows/test.yml',commitSha:sha,type:'task',contractDigest:digest};
  const plan={name:'fixture',cloudflare_execution_approved:true,cloudflare_action_approvals:[grant],
   github_execution_approved:true,github_action_approvals:[pinned],
   steps:[{id:'notify',uses:'action.run',with:grant},{id:'task',uses:'github.run',with:{capability:'github.action',action:{...pinned,ref}}}]};
  sql.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,'d',?,1)").run(version,id,JSON.stringify(plan));
  const task=crypto.randomUUID();
  const taskRef='fixture/repo/.github/workflows/test.yml@'+ref;
  const proof={instance_id:id,status:'complete',observed_at:99,
   ...(mode==='historical-proof'?{historical_source:{release_run_id:1}}:{}),
   github_attempts:['task-proof','task-proof-mismatch','tag-task-proof','tag-task-wrong-sha','unowned-task-success'].includes(mode)?[
    {attempt_id:task,repository_id:'1',run_id:1,run_attempt:1,workflow_ref:taskRef,head_sha:['task-proof-mismatch','tag-task-wrong-sha'].includes(mode)?'e'.repeat(40):sha,conclusion:'success',observed_at:103},
   ]:[]};
  sql.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,execution_terminal_proof) VALUES(?,?,?,?,'d','{}','started',?,'cloudflare_outcome_unknown',1,?,?)").run(id,id,version,id,mode==='not-settled'?'running':'indeterminate',now,JSON.stringify(proof));
  sql.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,'notify','indeterminate',?)").run(id,now);
  sql.prepare("INSERT INTO cloudflare_action_invocations(run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,contract_digest,deployment_id,created_at) VALUES(?,'notify',?,?,?,0,?,?,?)").run(id,inv,inv,input,digest,dep,mode==='future-invocation'?100:80);
  if(mode==='cancelled-invocation')
   sql.prepare("INSERT INTO cloudflare_action_cancellations(run_id,step_id,created_at) VALUES(?,'notify',85)").run(id);
  if(mode==='unresolved-task'||proof.github_attempts.length){
   const unowned=mode==='unowned-task-success';
   sql.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at,resolved_sha) VALUES(?,?,'task','github.action',?,?,'fixture/repo','1',?,?,1,1,?,?,1,2,?)").run(task,id,task,unowned?'confirmed':'claimed',taskRef,ref,unowned?null:1,unowned?null:1,tagged?null:sha);
  }
  const versioned={kind:'cloudflare-execution-closures-v1' as const,run_id:id,version_id:version,closures:[{
   kind:'synchronous-v1' as const,run_id:id,step_id:'notify',invocation_id:mode==='conflicting-invocation'?crypto.randomUUID():inv,deployment_id:dep,input_digest:input,contract_digest:digest}]};
  let calls=0;
  const binding={get:async(asked:string)=>({status:async()=>{
   calls++;return asked===id?{status:'complete',output:versioned}:{status:'complete'};}})};
  const obs=await observeInstance(binding,id);
  const outcome=()=>sql.prepare('SELECT outcome,error_code,updated_at,execution_terminal_proof FROM runs WHERE id=?').get(id)!;
  const initial=outcome();
  if(mode==='direct'){
   const race=await Promise.all([120,121].map(time=>recordNativeTerminalObservation(db,{id,instance_id:id,version_id:version},obs,time)));
   assert.deepEqual(race.sort(),['already_recorded','recorded']);
   assert.equal(await recordNativeTerminalObservation(db,{id,instance_id:id,version_id:version},obs,130),'already_recorded');
  }else if(mode==='automatic'||mode==='task-proof'||mode==='tag-task-proof'){
   const before=calls;
   const stats=await collectNativeTerminalProofs({DB:db,WORKFLOW:binding},now,now);
   assert.ok(calls>before);assert.equal(stats.recorded,1);
  }else{
   await recordNativeTerminalObservation(db,{id,instance_id:id,version_id:version},obs,120);
   assert.deepEqual(outcome(),initial);return;
  }
  assert.deepEqual({...outcome()},{...initial,execution_terminal_proof:JSON.stringify({...proof,cloudflare_executions:versioned})});
 });
});
