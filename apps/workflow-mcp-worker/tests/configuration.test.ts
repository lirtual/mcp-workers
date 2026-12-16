import {MemoryBucket} from './configuration-fixture.ts';
import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateX25519Identity,identityToRecipient,Decrypter} from 'age-encryption';
import {ConfigurationStore,configurationInventory,selectConfiguration, type ConfigurationDocument} from '../src/configuration.ts';

const initial:ConfigurationDocument={schema:1,projects:[{name:'personal',environments:[
 {name:'Development',variables:{REGION:'dev'},secrets:{WEBHOOK:'dev-hook',RCLONE:'[remote]\ntype = webdav\n中文'}},
 {name:'Production',variables:{REGION:'prod'},secrets:{WEBHOOK:'prod-hook'}},
]}]};
async function setup(){
 const runtime=await generateX25519Identity(), recovery=await generateX25519Identity();
 const recipient=await identityToRecipient(recovery),bucket=new MemoryBucket();
 const store=new ConfigurationStore(bucket as unknown as R2Bucket,runtime,recipient);
 return {store,bucket,runtime,recovery,recipient};
}
async function seed(store:ConfigurationStore,document:ConfigurationDocument=initial){
 const {etag}=await store.initialize();
 return store.save(document,etag);
}
import {readConfiguration,type ConfigurationReadRequest} from '../../configuration-worker/src/read.ts';
const code=(expected:string)=>(error:unknown)=>error instanceof Error&&error.message===expected;
test('existing Owner route rejects unauthorized configuration requests before R2 access',async()=>{
 const {handleOwnerUi}=await import('../src/owner-ui.ts');
 const {bucket,runtime,recipient}=await setup();bucket.failRead=true;
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/store.ts').Env;
 const origin='https://workflow.lirtual.dpdns.org';
 const call=(requestOrigin:string)=>handleOwnerUi(new Request(origin+'/owner-api/configuration/inventory',{method:'POST',headers:{origin:requestOrigin,'content-type':'application/json'},body:'{}'}),env);
 assert.equal((await call('https://example.com')).status,403);
 assert.equal((await call(origin)).status,401);
});

test('Configuration page shares Owner Portal authentication and does not embed configuration values',async()=>{
 const {handleOwnerUi,isOwnerUiPath}=await import('../src/owner-ui.ts');
 const {Script}=await import('node:vm');
 const origin='https://workflow.lirtual.dpdns.org';
 const response=await handleOwnerUi(new Request(origin+'/configuration'),{} as import('../src/store.ts').Env);
 assert.equal(response.status,200);assert.equal(isOwnerUiPath('/configuration'),true);
 assert.equal(response.headers.get('cache-control'),'no-store');
 assert.match(response.headers.get('content-security-policy')||'',/frame-ancestors 'none'/);
 const html=await response.text();
 assert.match(html,/Configuration/);assert.match(html,/id="project"/);assert.match(html,/id="environment"/);
 assert.match(html,/Export encrypted file/);assert.match(html,/Sign in with Clerk/);
 const script=html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1];
 assert.ok(script);assert.doesNotThrow(()=>new Script(script));
 assert.equal((await handleOwnerUi(new Request('https://example.com/configuration'),{} as import('../src/store.ts').Env)).status,404);
});

test('scoped HTTP resolves a single current configuration snapshot without legacy fallback',async()=>{
 const {resolveRuntimeHttpFields}=await import('../src/http-action.ts');
 const {store,bucket,runtime,recipient}=await setup();
 const {etag}=await seed(store);
 const calls:ConfigurationReadRequest[]=[];
 const provider={CONFIGURATION_BUCKET:bucket as unknown as R2Bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient};
 const env={CONFIGURATION:{read(input:ConfigurationReadRequest){calls.push(input);return readConfiguration(provider,input);}},
  WORKFLOW_SECRET_WEBHOOK:'legacy-value',MCP_ACCESS_TOKEN:'platform-value'} as unknown as import('../src/store.ts').Env;
 const scope={project:'personal',environment:'Production'};
 const source={url:'https://example.com',method:'POST',configuration:scope,
  headers:{authorization:{concat:['Bearer ',{secret:'WEBHOOK'}]}},
  body:{region:{variable:'REGION'},caller:{ref:'inputs.caller'}}};
 const evalValue=()=>({secret:'WEBHOOK'});
 const first=await resolveRuntimeHttpFields(source,env,evalValue);
 assert.equal(first.headers.get('authorization'),'Bearer prod-hook');
 assert.deepEqual(JSON.parse(first.body!),{region:'prod',caller:{secret:'WEBHOOK'}});
 assert.deepEqual(first.secrets,['prod-hook']);
 assert.deepEqual(calls,[{...scope,keys:[{kind:'secret',name:'WEBHOOK'},{kind:'variable',name:'REGION'}]}]);
 const repeated={...source,body:{region:{variable:'REGION'},again:{secret:'WEBHOOK'},caller:{ref:'inputs.caller'}}};
 let evaluations=0;
 await resolveRuntimeHttpFields(repeated,env,()=>{evaluations++;return {secret:'UNSELECTED'};});
 assert.equal(evaluations,1);assert.equal(calls.length,2);assert.deepEqual(calls[1],calls[0]);
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:undefined},evalValue),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>{throw Error('synthetic transport error');}}},evalValue),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>({ok:true,values:{REGION:'prod',WEBHOOK:'hook',UNSELECTED:'unexpected'}})}},evalValue),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields(source,{...env,CONFIGURATION:{read:async()=>null}} as unknown as typeof env,evalValue),code('configuration_storage_unavailable'));
 await assert.rejects(resolveRuntimeHttpFields({...source,body:{variable:'WEBHOOK'}},env,evalValue),code('configuration_key_missing'));
 const empty=await resolveRuntimeHttpFields({url:'https://example.com',configuration:scope},env,evalValue);
 assert.equal(empty.url.href,'https://example.com/');
 assert.deepEqual(calls.at(-1),{...scope,keys:[]});
 const updated=structuredClone(initial);updated.projects[0]!.environments[1]!.secrets.WEBHOOK='new-hook';
 await store.save(updated,etag);
 assert.equal((await resolveRuntimeHttpFields(source,env,evalValue)).headers.get('authorization'),'Bearer new-hook');
 await assert.rejects(resolveRuntimeHttpFields({...source,configuration:{...scope,environment:'Staging'}},env,evalValue),code('configuration_scope_missing'));
 await assert.rejects(resolveRuntimeHttpFields({...source,headers:{authorization:{secret:'MCP_ACCESS_TOKEN'}}},env,evalValue),code('configuration_key_missing'));
 bucket.failRead=true;
 await assert.rejects(resolveRuntimeHttpFields(source,env,evalValue),code('configuration_storage_unavailable'));
 bucket.failRead=false;bucket.objects.delete('configuration/current.age');
 await assert.rejects(resolveRuntimeHttpFields(source,env,evalValue),code('configuration_lost'));
 const legacy=await resolveRuntimeHttpFields({url:'https://example.com',headers:{authorization:{secret:'WEBHOOK'}}},env,evalValue);
 assert.equal(legacy.headers.get('authorization'),'legacy-value');
});
test('scoped HTTP compiler pins literal scope and rejects configuration references in operators',async()=>{
 const {compilePlan}=await import('../src/plan-compiler.ts');
 const {resolveHttpFields}=await import('../src/http-action.ts');
 const scope={project:'personal',environment:'Production'};
 const definition=(withData:unknown)=>({version:1,name:'Configuration HTTP',steps:[{id:'send',uses:'http.request',with:withData}]});
 const request={url:'https://example.com',method:'POST',configuration:scope,body:{region:{variable:'REGION'},key:{secret:'WEBHOOK'}}};
 const {plan}=await compilePlan(definition(request));
 assert.deepEqual(plan.steps[0]!.with.configuration,scope);
 await assert.rejects(()=>compilePlan(definition({...request,configuration:{project:{ref:'inputs.project'},environment:'Production'}})),/http_invalid_configuration_scope/);
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{variable:'REGION'},'prod']}})),/invalid_http_variable_reference/);
 await assert.rejects(()=>compilePlan(definition({...request,body:{eq:[{secret:'WEBHOOK'},'prod']}})),/invalid_http_secret_reference/);
 assert.throws(()=>resolveHttpFields(request,{} as import('../src/store.ts').Env,v=>v),code('http_configuration_unavailable'));
 const legacy={url:'https://example.com',method:'POST',body:{variable:'REGION'}};
 await compilePlan(definition(legacy));
 assert.deepEqual(JSON.parse(resolveHttpFields(legacy,{} as import('../src/store.ts').Env,v=>v).body!),{variable:'REGION'});
});

test('signed claimed Task gets only reviewed configuration; cancellation and changed grants denied',async t=>{
 const {DatabaseSync}=await import('node:sqlite');
 const {generateKeyPair,SignJWT}=await import('jose');
 const {reviewedGitHubAction}=await import('../src/github-action-review.ts');
 const {handleGithubActionClaimRequest}=await import('../src/github-action-ingress.ts');
 const {store,bucket,runtime,recipient}=await setup();
 const doc=structuredClone(initial);doc.projects[0]!.environments[1]!.secrets.RCLONE='[remote]\ntype=webdav\n中文';
 const {etag}=await seed(store,doc);
 const repository='lirtual/actions',repositoryId=123,workflowId=45,commitSha='a'.repeat(40),
  workflowPath='.github/workflows/notion-backup.yml',ref='refs/heads/main',workflowRef=repository+'/'+workflowPath+'@'+ref,
  attemptId='11111111-1111-4111-8111-111111111111',audience='workflow-github-action-claim';
 const contract={name:'notion-backup',type:'task' as const,inputs:{},configuration:{
  project:'personal',environment:'Production',keys:[{kind:'variable' as const,name:'REGION'},{kind:'secret' as const,name:'RCLONE'}]}};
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
 const provider={CONFIGURATION_BUCKET:bucket as unknown as R2Bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient};
 const calls:ConfigurationReadRequest[]=[];
 let cancelDuringRead=false;
 const env={DB:db,CONFIGURATION:{async read(input:ConfigurationReadRequest){
  calls.push(input);const result=await readConfiguration(provider,input);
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
 assert.deepEqual(await good.json(),{result:'configuration',values:{REGION:'prod',RCLONE:'[remote]\ntype=webdav\n中文'}});
 assert.deepEqual(calls,[contract.configuration]);
 const updated=structuredClone(doc);updated.projects[0]!.environments[1]!.variables.REGION='new';await store.save(updated,etag);
 assert.deepEqual((await (await call()).json() as any).values.REGION,'new');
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
 bucket.failRead=true;assert.equal((await call()).status,503);bucket.failRead=false;
 cancelDuringRead=true;
 const duringRead=await call();
 assert.equal(duringRead.status,403);assert.deepEqual(await duringRead.json(),{result:'configuration_access_denied'});
 assert.equal((await call()).status,403);
});
