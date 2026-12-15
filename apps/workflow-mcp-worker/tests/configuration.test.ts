import assert from 'node:assert/strict';
import {test} from 'node:test';
import {generateX25519Identity,identityToRecipient,Decrypter} from 'age-encryption';
import {ConfigurationStore,configurationInventory,selectConfiguration, type ConfigurationDocument} from '../src/configuration.ts';

const initial:ConfigurationDocument={schema:1,projects:[{name:'personal',environments:[
 {name:'Development',variables:{REGION:'dev'},secrets:{WEBHOOK:'dev-hook',RCLONE:'[remote]\ntype = webdav\n中文'}},
 {name:'Production',variables:{REGION:'prod'},secrets:{WEBHOOK:'prod-hook'}},
]}]};
class MemoryBucket {
 objects=new Map<string,{etag:string;bytes:Uint8Array}>();
 sequence=0; failRead=false; failBackup=false; failCurrent=false; failMarker=false; loseCurrentAck=false;
 async head(key:string){if(this.failRead)throw Error('private storage exception');return this.objects.get(key)??null;}
 async list(options:{prefix:string;limit:number}){if(this.failRead)throw Error('private storage exception');return {objects:[...this.objects.keys()].filter(k=>k.startsWith(options.prefix)).slice(0,options.limit)};}
 async get(key:string){
  if(this.failRead)throw Error('private storage exception');
  const item=this.objects.get(key);
  return item?{etag:item.etag,size:item.bytes.length,arrayBuffer:async()=>item.bytes.slice().buffer}:null;
 }
 async put(key:string,bytes:Uint8Array,options?:{onlyIf?:{etagMatches?:string;etagDoesNotMatch?:string}}){
  if(this.failMarker&&key.endsWith('/initialized'))throw Error('marker unavailable');
  if(this.failBackup&&key.includes('/previous/'))throw Error('private backup exception');
  if(this.failCurrent&&key.endsWith('/current.age'))throw Error('private current exception');
  const current=this.objects.get(key), condition=options?.onlyIf;
  if(condition?.etagMatches!==undefined&&current?.etag!==condition.etagMatches)return null;
  if(condition?.etagDoesNotMatch==='*'&&current)return null;
  const etag=(++this.sequence).toString(16).padStart(32,'0');
  this.objects.set(key,{etag,bytes:bytes.slice()});
  if(this.loseCurrentAck&&key.endsWith('/current.age'))throw Error('write acknowledgement lost');
  return {etag};
 }
}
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
const code=(expected:string)=>(error:unknown)=>error instanceof Error&&error.message===expected;
test('encrypted data round trips with independent recovery identity; inventory hides secrets',async()=>{
 const {store,bucket,recovery}=await setup();
 const first=await seed(store);
 const current=await store.read();assert.equal(current.etag,first.etag);assert.deepEqual(current.document,initial);
 const encrypted=bucket.objects.get("configuration/current.age")!.bytes;
 assert.match(new TextDecoder().decode(encrypted.subarray(0,21)),/^age-encryption.org\/v1/);
 assert.ok(!new TextDecoder().decode(encrypted).includes('dev-hook'));
 const d=new Decrypter();d.addIdentity(recovery);
 assert.deepEqual(JSON.parse(await d.decrypt(encrypted,'text')),initial);
 const inventory=JSON.stringify(configurationInventory(current.document));
 assert.ok(!inventory.includes('dev-hook'));assert.ok(inventory.includes('WEBHOOK'));assert.ok(inventory.includes('dev'));
});
test('environment and kind explicit, only selected values; missing does not fall back',()=>{
 assert.deepEqual(selectConfiguration(initial,{project:'personal',environment:'Production'},[{kind:'secret',name:'WEBHOOK'}]),{WEBHOOK:'prod-hook'});
 assert.throws(()=>selectConfiguration(initial,{project:'personal',environment:'Production'},[{kind:'secret',name:'RCLONE'}]),code('configuration_key_missing'));
 assert.throws(()=>selectConfiguration(initial,{project:'personal',environment:'Staging'},[]),code('configuration_scope_missing'));
 assert.throws(()=>selectConfiguration(initial,{project:'personal',environment:'Development'},[{kind:'variable',name:'WEBHOOK'}]),code('configuration_key_missing'));
});
test('conditional writes preserve previous exact ciphertext and reject stale writers',async()=>{
 const {store,bucket}=await setup();const first=await seed(store);
 const original=bucket.objects.get("configuration/current.age")!.bytes.slice();
 const update=structuredClone(initial);update.projects[0]!.environments[0]!.variables.REGION='new';
 const second=await store.save(update,first.etag);assert.notEqual(second.etag,first.etag);
 assert.deepEqual((await store.read()).document,update);
 assert.deepEqual(bucket.objects.get('configuration/previous/'+first.etag+'.age')?.bytes,original);
 await assert.rejects(store.save(initial,first.etag),code('configuration_conflict'));
 await assert.rejects(store.initialize(),code('configuration_conflict'));
});
test('storage, missing, wrong identity, corrupt ciphertext and invalid document fail separately',async()=>{
 const {store,bucket,recipient}=await setup();
 await assert.rejects(store.read(),code('configuration_missing'));
 bucket.failRead=true;await assert.rejects(store.read(),code('configuration_storage_unavailable'));bucket.failRead=false;
 const empty=await store.initialize();
 await assert.rejects(store.save({...initial,projects:[...initial.projects,...initial.projects]},empty.etag),code('configuration_invalid'));
 const {etag}=await store.save(initial,empty.etag);
 bucket.failBackup=true;await assert.rejects(store.save(initial,etag),code('configuration_backup_failed'));bucket.failBackup=false;
 assert.equal((await store.read()).etag,etag);
 const wrong=new ConfigurationStore(bucket as unknown as R2Bucket,await generateX25519Identity(),recipient);
 await assert.rejects(wrong.read(),code('configuration_decrypt_failed'));
 const current=bucket.objects.get("configuration/current.age")!;current.bytes[current.bytes.length-1]!^=1;
 await assert.rejects(store.read(),code('configuration_decrypt_failed'));
});
test('invalid duplicate names across variables and secrets cannot be written',async()=>{
 const {store}=await setup();const duplicate=structuredClone(initial);duplicate.projects[0]!.environments[0]!.variables.WEBHOOK='not secret';
 const {etag}=await store.initialize();
 await assert.rejects(store.save(duplicate,etag),code('configuration_invalid'));
});
test('concurrent initialization and updates have only one winner',async()=>{
 const {store,bucket}=await setup();
 const initialized=await Promise.allSettled([store.initialize(),store.initialize()]);
 const empty=await store.read();
 assert.ok(initialized.some(r=>r.status==='fulfilled'));
 for(const result of initialized){
  if(result.status==='fulfilled')assert.equal(result.value.etag,empty.etag);
  else assert.ok(code('configuration_conflict')(result.reason));
 }
 const first=await store.save(initial,empty.etag);
 const a=structuredClone(initial),b=structuredClone(initial);
 a.projects[0]!.environments[0]!.variables.REGION='a';
 b.projects[0]!.environments[0]!.variables.REGION='b';
 const updated=await Promise.allSettled([store.save(a,first.etag),store.save(b,first.etag)]);
 assert.equal(updated.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(updated.filter(r=>r.status==='rejected'&&code('configuration_conflict')(r.reason)).length,1);
 const current=await store.read();assert.ok(['a','b'].includes(current.document.projects[0]!.environments[0]!.variables.REGION!));
 assert.equal([...bucket.objects.keys()].filter(k=>k.includes('/previous/')).length,2);
});
test('failed current write keeps prior encrypted document; export is exact ciphertext',async()=>{
 const {store,bucket}=await setup();const first=await seed(store);
 const encrypted=await store.exportEncrypted();
 bucket.failCurrent=true;await assert.rejects(store.save(initial,first.etag),code('configuration_storage_unavailable'));bucket.failCurrent=false;
 assert.deepEqual(await store.exportEncrypted(),encrypted);assert.equal((await store.read()).etag,first.etag);
});
test('same recovery and runtime recipient cannot be used to claim independent recovery',async()=>{
 const {bucket,runtime}=await setup();
 const store=new ConfigurationStore(bucket as unknown as R2Bucket,runtime,await identityToRecipient(runtime));
 await assert.rejects(store.initialize(),code('configuration_identity_invalid'));
 assert.equal(bucket.objects.size,0);
});

test('Owner management API: explicit mutations, scoped import, masked inventory and ciphertext export',async()=>{
 const {handleConfigurationAdmin}=await import('../src/configuration-admin.ts');
 const {store,bucket,runtime,recipient,recovery}=await setup();
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/store.ts').Env;
 const api=(action:string,body:unknown={})=>handleConfigurationAdmin('/owner-api/configuration/'+action,body,env);
 const initialInventory=await api('inventory');
 assert.deepEqual(await initialInventory.json(),{state:'uninitialized',etag:null,projects:[]});
 const blocked=await api('mutate',{etag:null,change:{operation:'create_project',project:'personal'}});assert.equal(blocked.status,409);
 const initialized=await api('initialize');assert.equal(initialized.status,200);
 let etag:string|null=(await initialized.json() as {etag:string}).etag;
 async function mutate(change:unknown){
  const response=await api('mutate',{etag,change});
  assert.equal(response.status,200);etag=(await response.json() as {etag:string}).etag;
 }
 await mutate({operation:'create_project',project:'personal'});
 await mutate({operation:'create_environment',project:'personal',environment:'Development'});
 await mutate({operation:'create_environment',project:'personal',environment:'Production'});
 const scope={project:'personal',environment:'Production'};
 await mutate({operation:'import_entries',...scope,entries:[{kind:'variable',name:'REGION',value:'prod'},{kind:'secret',name:'KEY',value:'synthetic\nsecret'}]});
 const stale=await api('mutate',{etag:null,change:{operation:'create_project',project:'other'}});
 assert.equal(stale.status,409);
 const collision=await api('mutate',{etag,change:{operation:'set_entry',...scope,mode:'create',entry:{kind:'secret',name:'KEY',value:'unexpected'}}});
 assert.equal(collision.status,409);
 await mutate({operation:'set_entry',...scope,mode:'replace',entry:{kind:'secret',name:'KEY',value:'new\nvalue'}});
 const inventory=await api('inventory');assert.equal(inventory.headers.get('cache-control'),'no-store');
 const inventoryText=await inventory.text();assert.ok(inventoryText.includes('REGION'));assert.ok(inventoryText.includes('KEY'));assert.ok(!inventoryText.includes('new\\nvalue'));
 const encrypted=await api('export');assert.equal(encrypted.status,200);
 const decoder=new Decrypter();decoder.addIdentity(recovery);
 const recovered=JSON.parse(await decoder.decrypt(new Uint8Array(await encrypted.arrayBuffer()),'text'));
 assert.deepEqual(selectConfiguration(recovered,scope,[{kind:'secret',name:'KEY'}]),{KEY:'new\nvalue'});
 await mutate({operation:'remove_entry',...scope,kind:'secret',name:'KEY'});
 await mutate({operation:'rename_environment',...scope,name:'Live'});
 await mutate({operation:'rename_project',project:'personal',name:'home'});
 await mutate({operation:'remove_environment',project:'home',environment:'Live'});
 await mutate({operation:'remove_project',project:'home'});
 assert.deepEqual((await store.read()).document.projects,[]);
});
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

test('loss after initialization is never a fresh empty configuration, even with no historical objects',async()=>{
 const {store,bucket}=await setup();
 await store.initialize();
 bucket.objects.delete('configuration/current.age');
 assert.equal(bucket.objects.size,1);
 await assert.rejects(store.read(),code('configuration_lost'));
 await assert.rejects(store.initialize(),code('configuration_lost'));
 await assert.rejects(store.save(initial,null),code('configuration_lost'));
});
test('historical backup detects missing current even without marker; empty configuration is ready',async()=>{
 const {store,bucket}=await setup();
 const created=await store.initialize();
 assert.deepEqual((await store.read()).document.projects,[]);
 await store.save(initial,created.etag);
 bucket.objects.delete('configuration/current.age');bucket.objects.delete('configuration/initialized');
 await assert.rejects(store.initialize(),code('configuration_lost'));
});
test('failed first current write leaves no false initialization evidence and can retry',async()=>{
 const {store,bucket}=await setup();bucket.failCurrent=true;
 await assert.rejects(store.initialize(),code('configuration_storage_unavailable'));
 assert.equal(bucket.objects.size,0);
 await assert.rejects(store.read(),code('configuration_missing'));
 bucket.failCurrent=false;
 const created=await store.initialize();
 assert.deepEqual((await store.read()).document.projects,[]);
 assert.equal((await store.initialize()).etag,created.etag);
 assert.equal(bucket.objects.size,2);
});
test('lost initial acknowledgement and marker failure can recover without rewriting ciphertext',async()=>{
 const {store,bucket}=await setup();bucket.loseCurrentAck=true;
 await assert.rejects(store.initialize(),code('configuration_storage_unavailable'));
 const original=await store.exportEncrypted(),etag=(await store.read()).etag;
 assert.equal(bucket.objects.has('configuration/initialized'),false);
 bucket.loseCurrentAck=false;bucket.failMarker=true;
 await assert.rejects(store.initialize(),code('configuration_storage_unavailable'));
 await assert.rejects(store.save(initial,etag),code('configuration_storage_unavailable'));
 assert.deepEqual(await store.exportEncrypted(),original);
 bucket.failMarker=false;
 assert.equal((await store.initialize()).etag,etag);
 assert.deepEqual(await store.exportEncrypted(),original);
 await store.save(initial,etag);
 bucket.objects.delete('configuration/current.age');
 await assert.rejects(store.initialize(),code('configuration_lost'));
});
test('first edit repairs interrupted initialization marker before admitting business data',async()=>{
 const {store,bucket}=await setup();bucket.failMarker=true;
 await assert.rejects(store.initialize(),code('configuration_storage_unavailable'));
 const {etag}=await store.read();
 assert.equal(bucket.objects.has('configuration/initialized'),false);
 bucket.failMarker=false;
 await store.save(initial,etag);
 assert.equal(bucket.objects.has('configuration/initialized'),true);
 await assert.rejects(store.initialize(),code('configuration_conflict'));
 bucket.objects.delete('configuration/current.age');
 await assert.rejects(store.initialize(),code('configuration_lost'));
});
test('Owner API rejects empty secret replacement and import atomically, but accepts empty variables',async()=>{
 const {handleConfigurationAdmin}=await import('../src/configuration-admin.ts');
 const {store,bucket,runtime,recipient}=await setup();const {etag}=await seed(store);
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/store.ts').Env;
 const mutate=(change:unknown)=>handleConfigurationAdmin('/owner-api/configuration/mutate',{etag,change},env);
 const scope={project:'personal',environment:'Production'};
 const entry={kind:'secret',name:'WEBHOOK',value:''};
 assert.equal((await mutate({operation:'set_entry',...scope,mode:'replace',entry})).status,400);
 assert.equal((await mutate({operation:'import_entries',...scope,entries:[{kind:'variable',name:'REGION',value:''},entry]})).status,400);
 assert.deepEqual((await store.read()).document,initial);
 assert.equal((await mutate({operation:'set_entry',...scope,mode:'replace',entry:{kind:'variable',name:'REGION',value:''}})).status,200);
 assert.equal((await store.read()).document.projects[0]!.environments[1]!.variables.REGION,'');
 bucket.objects.delete('configuration/current.age');
 const lost=await handleConfigurationAdmin('/owner-api/configuration/inventory',{},env);
 assert.equal(lost.status,409);assert.deepEqual(await lost.json(),{error:'configuration_lost'});
});

test('scoped HTTP resolves a single current configuration snapshot without legacy fallback',async()=>{
 const {resolveRuntimeHttpFields}=await import('../src/http-action.ts');
 const {store,bucket,runtime,recipient}=await setup();
 const {etag}=await seed(store);
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient,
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
 const env={DB:db,CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient,
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:audience,WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository,repositoryId,ciWorkflowId:77}),WORKFLOW_GITHUB_DISPATCH_TOKEN:'synthetic'} as unknown as import('../src/store.ts').Env;
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const claims={repository,repository_id:String(repositoryId),workflow_ref:workflowRef,ref,sha:commitSha,event_name:'workflow_dispatch',run_id:'42',run_attempt:'1'};
 const sign=(changed:Record<string,unknown>={})=>new SignJWT({...claims,...changed}).setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com').setAudience(audience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const jwt=await sign();
 const call=async(token=jwt,body:unknown={attemptId},inspect:typeof import('../src/github-action-attempt-inspection.ts').inspectPersistedGitHubActionAttempt=async()=>({state:'running'}))=>
  handleGithubActionClaimRequest(new Request('https://workflow.example.org/github/action/configuration',{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(body)}),env,publicKey,inspect);
 const good=await call();assert.equal(good.status,200);assert.equal(good.headers.get('cache-control'),'no-store');
 assert.deepEqual(await good.json(),{result:'configuration',values:{REGION:'prod',RCLONE:'[remote]\ntype=webdav\n中文'}});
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
 const duringRead=await call(jwt,{attemptId},async()=>{sqlite.prepare('INSERT INTO github_action_cancellations VALUES (?)').run(attemptId);return {state:'running'};});
 assert.equal(duringRead.status,403);assert.deepEqual(await duringRead.json(),{result:'configuration_access_denied'});
 assert.equal((await call()).status,403);
});
