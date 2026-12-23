import assert from 'node:assert/strict';
import {test} from 'node:test';
const code=(expected:string)=>(error:unknown)=>error instanceof Error&&error.message===expected;

test('retired Configuration management routes are absent from Workflow',async()=>{
 const {handleOwnerUi,isOwnerUiPath}=await import('../src/owner-ui.ts');
 const env={} as import('../src/store.ts').Env;
 const origin='https://workflow.lirtual.dpdns.org';
 assert.equal(isOwnerUiPath('/configuration'),false);
 assert.equal(isOwnerUiPath('/owner-api/configuration/inventory'),false);
 assert.equal((await handleOwnerUi(new Request(origin+'/configuration'),env)).status,404);
 assert.equal((await handleOwnerUi(new Request(origin+'/owner-api/configuration',{method:'POST'}),env)).status,404);
 assert.equal((await handleOwnerUi(new Request(origin+'/owner-api/configuration/inventory',{method:'POST'}),env)).status,404);
 const html=await (await handleOwnerUi(new Request(origin+'/'),env)).text();
 assert.doesNotMatch(html,/portal-nav|href="\/configuration"/);
});

test('HTTP reads selected native business bindings without scope or legacy fallback',async()=>{
 const {resolveHttpFields}=await import('../src/http-action.ts');
 type Env=import('../src/store.ts').Env;
 let reads=0;
 const env={VAR_REGION:'prod',SECRET_WEBHOOK:'fixture',WORKFLOW_SECRET_OLD:'legacy',MCP_ACCESS_TOKEN:'internal'} as unknown as Env;
 Object.defineProperty(env,'SECRET_EXTRA',{get(){throw Error('unselected binding read');}});
 Object.defineProperty(env,'SECRET_WEBHOOK',{configurable:true,get(){reads++;return 'fixture';}});
 const source={url:'https://example.com',method:'POST',
  headers:{authorization:{concat:['Bearer ',{secret:'WEBHOOK'}]}},
  body:{region:{variable:'REGION'},again:{secret:'WEBHOOK'},caller:{ref:'inputs.caller'}}};
 const first=resolveHttpFields(source,env,()=>({secret:'EXTRA'}));
 assert.equal(first.headers.get('authorization'),'Bearer fixture');
 assert.deepEqual(JSON.parse(first.body!),{region:'prod',again:'fixture',caller:{secret:'EXTRA'}});
 assert.deepEqual(first.secrets,['fixture']);assert.equal(reads,1);
 const next={...env,SECRET_WEBHOOK:'updated',VAR_REGION:'new'} as Env;
 assert.equal(resolveHttpFields(source,next,()=>({})).headers.get('authorization'),'Bearer updated');
 for(const name of ['OLD','MCP_ACCESS_TOKEN','MISSING'])
  assert.throws(()=>resolveHttpFields({url:'https://example.com',headers:{authorization:{secret:name}}},env,()=>({})),code('configuration_key_missing'));
 assert.throws(()=>resolveHttpFields(source,{...next,VAR_WEBHOOK:'wrong'} as Env,()=>({})),code('configuration_name_conflict'));
 assert.throws(()=>resolveHttpFields({...source,configuration:{project:'old',environment:'Production'}},env,()=>({})),code('http_invalid_configuration_scope'));
 assert.throws(()=>resolveHttpFields(source,{...next,SECRET_WEBHOOK:''} as Env,()=>({})),code('configuration_key_missing'));
 assert.equal(JSON.parse(resolveHttpFields(source,{...next,VAR_REGION:''} as Env,()=>({})).body!).region,'');
 assert.throws(()=>resolveHttpFields(source,{...next,VAR_REGION:undefined} as Env,()=>({})),code('configuration_key_missing'));
 assert.equal(resolveHttpFields({url:'https://example.com'},{} as Env,()=>({})).url.href,'https://example.com/');
});

test('flat HTTP compiler rejects scopes and references inside operators but leaves binding readiness to diagnostics',async()=>{
 const {compilePlan}=await import('../src/plan-compiler.ts');
 const definition=(withData:unknown)=>({version:1,name:'Configuration HTTP',steps:[{id:'send',uses:'http.request',with:withData}]});
 const request={url:'https://example.com',method:'POST',body:{region:{variable:'REGION'},key:{secret:'WEBHOOK'}}};
 const {plan}=await compilePlan(definition(request));
 assert.deepEqual(plan.steps[0]!.with,request);
 await assert.rejects(()=>compilePlan(definition({...request,configuration:{project:'old',environment:'Production'}})));
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{variable:'REGION'},'prod']}})),/invalid_http_variable_reference/);
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{secret:'WEBHOOK'},'prod']}})),/invalid_http_secret_reference/);
 const conflict=await compilePlan(definition({...request,body:{one:{variable:'SAME'},two:{secret:'SAME'}}}));
 assert.equal(conflict.plan.steps[0]?.uses,'http.request');
 await assert.rejects(()=>compilePlan(definition({...request,body:{variable:'lowercase'}})),/invalid_http_variable_reference/);
});

test('signed claimed Task gets only reviewed configuration; cancellation and changed grants denied',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {generateKeyPair,SignJWT}=await import('jose');
 const {reviewedGitHubAction}=await import('../src/github-action-review.ts');
 const {handleGithubActionClaimRequest}=await import('../src/github-action-ingress.ts');
 const repository='lirtual/actions',repositoryId=123,workflowId=45,commitSha='a'.repeat(40),
  workflowPath='.github/workflows/notion-backup.yml',ref='refs/heads/main',workflowRef=repository+'/'+workflowPath+'@'+ref,
  attemptId='11111111-1111-4111-8111-111111111111',audience='workflow-github-action-claim';
 const contract={name:'notion-backup',type:'task' as const,inputs:{},configuration:{
  variables:['REGION'],secrets:['BACKUP_CONFIG']}};
 const action=await reviewedGitHubAction({repository,repositoryId,workflowId,commitSha,workflowPath,contract});
 const plan={version:1,name:'notion-backup',github_execution_approved:true,github_action_approvals:[action],
  github_dynamic_input_contracts:{backup:contract},steps:[{id:'backup',uses:'github.run',with:{capability:'github.action',action:{...action,ref,inputs:{}}}}]};
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 sqlite.exec(`
 CREATE TABLE runs(id TEXT PRIMARY KEY,version_id TEXT,outcome TEXT);
 CREATE TABLE workflow_versions(id TEXT PRIMARY KEY,plan TEXT);
 CREATE TABLE step_attempts(attempt_id TEXT,run_id TEXT,step_id TEXT,state TEXT,capability_id TEXT,repository TEXT,repository_id TEXT,workflow_ref TEXT,ref TEXT,resolved_sha TEXT,candidate_run_id INTEGER,candidate_run_attempt INTEGER,owner_run_id INTEGER,owner_run_attempt INTEGER);
 CREATE TABLE github_action_cancellations(attempt_id TEXT);
 INSERT INTO runs VALUES('run','version','running');`);
 sqlite.prepare('INSERT INTO workflow_versions VALUES (?,?)').run('version',JSON.stringify(plan));
 sqlite.prepare('INSERT INTO step_attempts VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)').run(attemptId,'run','backup','claimed','github.action',repository,String(repositoryId),workflowRef,ref,commitSha,42,1,42,1);
 const db={prepare(sql:string){return {bind(...values:any[]){return {first:async()=>sqlite.prepare(sql).get(...values)??null};}};}} as unknown as D1Database;
 let reads=0,region='prod',unavailable=false,cancelDuringRead=false;
 const env={DB:db,
  get VAR_REGION(){reads++;return region;},
  get SECRET_BACKUP_CONFIG(){reads++;if(cancelDuringRead)sqlite.prepare('INSERT INTO github_action_cancellations VALUES (?)').run(attemptId);return unavailable?undefined:'[remote]\ntype=webdav\n中文';},
  SECRET_UNSELECTED:'unselected',
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository,repositoryId,ciWorkflowId:77}),GITHUB_DISPATCH_TOKEN:'synthetic'} as unknown as import('../src/store.ts').Env;
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const claims={repository,repository_id:String(repositoryId),workflow_ref:workflowRef,ref,sha:commitSha,event_name:'workflow_dispatch',run_id:'42',run_attempt:'1'};
 const sign=(changed:Record<string,unknown>={})=>new SignJWT({...claims,...changed}).setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const jwt=await sign();
 const call=async(token=jwt,body:unknown={attemptId},inspect:typeof import('../src/github-action-attempt-inspection.ts').inspectPersistedGitHubActionAttempt=async()=>({state:'running'}))=>
  handleGithubActionClaimRequest(new Request('https://workflow.example.org/github/action/configuration',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)}),env,publicKey,inspect);
 const good=await call();assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');
 assert.deepEqual(await good.json(),{result:'configuration',values:{REGION:'prod',BACKUP_CONFIG:'[remote]\ntype=webdav\n中文'}});
 assert.equal(reads,2);
 region='new';
 assert.deepEqual((await (await call()).json() as any).values.REGION,'new');
 assert.equal((await call(jwt,{attemptId,keys:['WEBHOOK']})).status,400);
 assert.equal((await call(jwt,{attemptId:'22222222-2222-4222-8222-222222222222'})).status,403);
 assert.equal((await call(await sign({run_attempt:'2'}))).status,403);
 assert.equal((await call(await sign({run_id:'43'}))).status,403);
 assert.equal((await call(await sign({repository_id:'999'}))).status,403);
 assert.equal((await call(jwt,{attemptId},async()=>({state:'completed',conclusion:'cancelled'}))).status,403);
 sqlite.exec("UPDATE step_attempts SET state='confirmed'");assert.equal((await call()).status,403);sqlite.exec("UPDATE step_attempts SET state='claimed'");
 sqlite.exec("UPDATE runs SET outcome='cancelled'");assert.equal((await call()).status,403);sqlite.exec("UPDATE runs SET outcome='running'");
 const changed=structuredClone(plan);changed.github_dynamic_input_contracts.backup.configuration.variables=['UNSELECTED'];
 sqlite.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(changed));assert.equal((await call()).status,403);
 sqlite.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(plan));
 assert.equal(reads,4,'unauthorized requests must not read bindings');
 region='';const empty=await call();assert.equal(empty.status,200);assert.equal((await empty.json() as any).values.REGION,'');
 unavailable=true;assert.equal((await call()).status,503);unavailable=false;
 cancelDuringRead=true;
 const duringRead=await call();
 assert.equal(duringRead.status,403);assert.deepEqual(await duringRead.json(),{result:'configuration_access_denied'});
 assert.equal((await call()).status,403);
});
