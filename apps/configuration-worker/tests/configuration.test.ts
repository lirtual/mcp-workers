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
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/configuration.ts').ConfigurationEnv;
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
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/configuration.ts').ConfigurationEnv;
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

test('entry names are exact case-sensitive keys including ordinary JavaScript property names',async()=>{
 const {handleConfigurationAdmin}=await import('../src/configuration-admin.ts');
 const {readConfiguration}=await import('../src/read.ts');
 const {store,bucket,runtime,recipient,recovery}=await setup();
 let {etag}=await seed(store);
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/configuration.ts').ConfigurationEnv;
 const scope={project:'personal',environment:'Production'};
 const api=(action:string,body:unknown={})=>handleConfigurationAdmin('/owner-api/configuration/'+action,body,env);
 async function mutate(change:unknown){
  const response=await api('mutate',{etag,change});assert.equal(response.status,200);
  etag=(await response.json() as {etag:string}).etag;
 }
 const entries=[{kind:'variable',name:'user',value:'lower'},{kind:'variable',name:'USER',value:'upper'},
  {kind:'secret',name:'apiKey',value:'synthetic'}, {kind:'variable',name:'__proto__',value:'literal'},
  {kind:'variable',name:'constructor',value:'ctor'},{kind:'variable',name:'toString',value:'string'}] as const;
 await mutate({operation:'import_entries',...scope,entries});
 const keys=entries.map(({kind,name})=>({kind,name}));
 const expected=Object.fromEntries(entries.map(({name,value})=>[name,value]));
 assert.deepEqual(await readConfiguration(env,{...scope,keys}),{ok:true,values:expected});
 const inventory=await (await api('inventory')).json() as any;
 const e=inventory.projects[0].environments[1];
 assert.equal(e.variables.__proto__,'literal');assert.ok(Object.hasOwn(e.variables,'__proto__'));
 assert.deepEqual(e.secrets,['WEBHOOK','apiKey']);assert.ok(!JSON.stringify(inventory).includes('synthetic'));
 await mutate({operation:'set_entry',...scope,mode:'replace',entry:{kind:'variable',name:'user',value:'updated'}});
 const d=new Decrypter();d.addIdentity(recovery);
 const exported=JSON.parse(await d.decrypt(new Uint8Array(await (await api('export')).arrayBuffer()),'text'));
 assert.deepEqual(selectConfiguration(exported,scope,keys),{...expected,user:'updated'});
 for(const name of ['1user','user-name','a b','a'.repeat(129)]){
  const invalid=await api('mutate',{etag,change:{operation:'set_entry',...scope,mode:'create',entry:{kind:'variable',name,value:'x'}}});
  assert.equal(invalid.status,400);
 }
 assert.equal((await store.read()).etag,etag);
 await mutate({operation:'remove_entry',...scope,kind:'variable',name:'__proto__'});
 assert.deepEqual(await readConfiguration(env,{...scope,keys:[{kind:'variable',name:'__proto__'}]}),{ok:false,code:'configuration_key_missing'});
});
