import assert from 'node:assert/strict';
import {test} from 'node:test';
import {type ConfigurationReadRequest} from '../../configuration-worker/src/contract.ts';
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

test('scoped HTTP resolves one RPC snapshot and never falls back to Workflow secrets',async()=>{
 const {resolveRuntimeHttpFields}=await import('../src/http-action.ts');
 const calls:ConfigurationReadRequest[]=[];
 let values:Record<string,string>={regionName:'prod',webhookKey:'prod-hook'},unavailable=false;
 const read=async(input:ConfigurationReadRequest)=>{
  calls.push(input);
  if(unavailable)return {ok:false as const,code:'configuration_storage_unavailable' as const};
  if(input.project!=='personal'||input.environment!=='Production')
   return {ok:false as const,code:'configuration_scope_missing' as const};
  const selected=Object.fromEntries(input.keys.filter(key=>Object.hasOwn(values,key.name)).map(key=>[key.name,values[key.name]!]));
  if(Object.keys(selected).length!==input.keys.length)
   return {ok:false as const,code:'configuration_key_missing' as const};
  return {ok:true as const,values:selected};
 };
 const env={CONFIGURATION:{read},WORKFLOW_SECRET_WEBHOOK:'legacy-value',MCP_ACCESS_TOKEN:'platform-value'} as unknown as import('../src/store.ts').Env;
 const scope={project:'personal',environment:'Production'};
 const source={url:'https://example.com',method:'POST',configuration:scope,
  headers:{authorization:{concat:['Bearer ',{secret:'webhookKey'}]}},
  body:{region:{variable:'regionName'},caller:{ref:'inputs.caller'}}};
 const first=await resolveRuntimeHttpFields(source,env,()=>({caller:'fixture'}));
 assert.equal(first.headers.get('authorization'),'Bearer prod-hook');
 assert.deepEqual(JSON.parse(first.body!),{region:'prod',caller:{caller:'fixture'}});
 assert.deepEqual(first.secrets,['prod-hook']);
 assert.deepEqual(calls,[{...scope,keys:[{kind:'secret',name:'webhookKey'},{kind:'variable',name:'regionName'}]}]);
 const repeated={...source,body:{region:{variable:'regionName'},again:{secret:'webhookKey'},caller:{ref:'inputs.caller'}}};
 let evaluations=0;
 await resolveRuntimeHttpFields(repeated,env,()=>{evaluations++;return {caller:'fixture'};});
 assert.equal(evaluations,1);assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:undefined},()=>({})),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>{throw Error('synthetic transport error');}}},()=>({})),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>({ok:true,values:{regionName:'prod',webhookKey:'hook',UNSELECTED:'unexpected'}})}},()=>({})),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>null}} as unknown as typeof env,()=>({})),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields({...source,body:{variable:'webhookKey'}},env,()=>({})),code('configuration_key_missing'));
 const empty=await resolveRuntimeHttpFields({url:'https://example.com',configuration:scope},env,()=>({}));
 assert.equal(empty.url.href,'https://example.com/');
 assert.deepEqual(calls.at(-1),{...scope,keys:[]});
 values={...values,webhookKey:'new-hook'};
 assert.equal((await resolveRuntimeHttpFields(source,env,()=>({}))).headers.get('authorization'),'Bearer new-hook');
 await assert.rejects(resolveRuntimeHttpFields({...source,configuration:{...scope,environment:'Staging'}},env,()=>({})),code('configuration_scope_missing'));
 await assert.rejects(resolveRuntimeHttpFields({...source,headers:{authorization:{secret:'MCP_ACCESS_TOKEN'}}},env,()=>({})),code('configuration_key_missing'));
 unavailable=true;
 await assert.rejects(resolveRuntimeHttpFields(source,env,()=>({})),code('configuration_storage_unavailable'));
 const legacy=await resolveRuntimeHttpFields({url:'https://example.com',headers:{authorization:{secret:'WEBHOOK'}}},env,()=>({}));
 assert.equal(legacy.headers.get('authorization'),'legacy-value');
});

test('scoped HTTP compiler pins literal scope and rejects configuration references in operators',async()=>{
 const {compilePlan}=await import('../src/plan-compiler.ts');
 const {resolveHttpFields}=await import('../src/http-action.ts');
 const scope={project:'personal',environment:'Production'};
 const definition=(withData:unknown)=>({version:1,name:'Configuration HTTP',steps:[{id:'send',uses:'http.request',with:withData}]});
 const request={url:'https://example.com',method:'POST',configuration:scope,body:{region:{variable:'regionName'},key:{secret:'webhookKey'}}};
 const {plan}=await compilePlan(definition(request));
 assert.deepEqual(plan.steps[0]!.with.configuration,scope);
 await assert.rejects(()=>compilePlan(definition({...request,configuration:{project:{ref:'inputs.project'},environment:'Production'}})),/http_invalid_configuration_scope/);
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{variable:'regionName'},'prod']}})),/invalid_http_variable_reference/);
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{secret:'webhookKey'},'prod']}})),/invalid_http_secret_reference/);
 assert.throws(()=>resolveHttpFields(request,{} as import('../src/store.ts').Env,v=>v),code('http_configuration_unavailable'));
 const legacy={url:'https://example.com',method:'POST',body:{variable:'regionName'}};
 await compilePlan(definition(legacy));
 assert.deepEqual(JSON.parse(resolveHttpFields(legacy,{} as import('../src/store.ts').Env,v=>v).body!),{variable:'regionName'});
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
  project:'personal',environment:'Production',keys:[{kind:'variable' as const,name:'regionName'},{kind:'secret' as const,name:'rcloneConfig'}]}};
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
 const calls:ConfigurationReadRequest[]=[];
 let currentValues:Record<string,string>={regionName:'prod',rcloneConfig:'[remote]\ntype=webdav\n中文'};
 let unavailable=false,cancelDuringRead=false;
 const env={DB:db,CONFIGURATION:{async read(input:ConfigurationReadRequest){
  calls.push(input);
  if(unavailable)return {ok:false as const,code:'configuration_storage_unavailable' as const};
  const selected=Object.fromEntries(input.keys.filter(key=>Object.hasOwn(currentValues,key.name)).map(key=>[key.name,currentValues[key.name]!]));
  if(Object.keys(selected).length!==input.keys.length)return {ok:false as const,code:'configuration_key_missing' as const};
  const result={ok:true as const,values:selected};
  if(cancelDuringRead)sqlite.prepare('INSERT INTO github_action_cancellations VALUES (?)').run(attemptId);
  return result;
 }},
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository,repositoryId,ciWorkflowId:77}),WORKFLOW_GITHUB_DISPATCH_TOKEN:'synthetic'} as unknown as import('../src/store.ts').Env;
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const claims={repository,repository_id:String(repositoryId),workflow_ref:workflowRef,ref,sha:commitSha,event_name:'workflow_dispatch',run_id:'42',run_attempt:'1'};
 const sign=(changed:Record<string,unknown>={})=>new SignJWT({...claims,...changed}).setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const jwt=await sign();
 const call=async(token=jwt,body:unknown={attemptId},inspect:typeof import('../src/github-action-attempt-inspection.ts').inspectPersistedGitHubActionAttempt=async()=>({state:'running'}))=>
  handleGithubActionClaimRequest(new Request('https://workflow.example.org/github/action/configuration',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)}),env,publicKey,inspect);
 const good=await call();assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');
 assert.deepEqual(await good.json(),{result:'configuration',values:{regionName:'prod',rcloneConfig:'[remote]\ntype=webdav\n中文'}});
 assert.deepEqual(calls,[contract.configuration]);
 currentValues.regionName='new';
 assert.deepEqual((await (await call()).json() as any).values.regionName,'new');
 assert.equal((await call(jwt,{attemptId,keys:['WEBHOOK']})).status,400);
 assert.equal((await call(jwt,{attemptId:'22222222-2222-4222-8222-222222222222'})).status,403);
 assert.equal((await call(await sign({run_attempt:'2'}))).status,403);
 assert.equal((await call(await sign({run_id:'43'}))).status,403);
 assert.equal((await call(await sign({repository_id:'999'}))).status,403);
 assert.equal((await call(jwt,{attemptId},async()=>({state:'completed',conclusion:'cancelled'}))).status,403);
 sqlite.exec("UPDATE step_attempts SET state='confirmed'");assert.equal((await call()).status,403);sqlite.exec("UPDATE step_attempts SET state='claimed'");
 sqlite.exec("UPDATE runs SET outcome='cancelled'");assert.equal((await call()).status,403);sqlite.exec("UPDATE runs SET outcome='running'");
 const changed=structuredClone(plan);changed.github_dynamic_input_contracts.backup.configuration.environment='Development';
 sqlite.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(changed));assert.equal((await call()).status,403);
 sqlite.prepare('UPDATE workflow_versions SET plan=?').run(JSON.stringify(plan));
 assert.equal(calls.length,2,'unauthorized requests must not call Configuration');
 unavailable=true;assert.equal((await call()).status,503);unavailable=false;
 cancelDuringRead=true;
 const duringRead=await call();
 assert.equal(duringRead.status,403);assert.deepEqual(await duringRead.json(),{result:'configuration_access_denied'});
 assert.equal((await call()).status,403);
});
