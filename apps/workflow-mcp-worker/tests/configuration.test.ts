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
 sequence=0; failRead=false; failBackup=false; failCurrent=false;
 async get(key:string){
  if(this.failRead)throw Error('private storage exception');
  const item=this.objects.get(key);
  return item?{etag:item.etag,size:item.bytes.length,arrayBuffer:async()=>item.bytes.slice().buffer}:null;
 }
 async put(key:string,bytes:Uint8Array,options?:{onlyIf?:{etagMatches?:string;etagDoesNotMatch?:string}}){
  if(this.failBackup&&key.includes('/previous/'))throw Error('private backup exception');
  if(this.failCurrent&&key.endsWith('/current.age'))throw Error('private current exception');
  const current=this.objects.get(key), condition=options?.onlyIf;
  if(condition?.etagMatches!==undefined&&current?.etag!==condition.etagMatches)return null;
  if(condition?.etagDoesNotMatch==='*'&&current)return null;
  const etag=(++this.sequence).toString(16).padStart(32,'0');
  this.objects.set(key,{etag,bytes:bytes.slice()});return {etag};
 }
}
async function setup(){
 const runtime=await generateX25519Identity(), recovery=await generateX25519Identity();
 const recipient=await identityToRecipient(recovery),bucket=new MemoryBucket();
 const store=new ConfigurationStore(bucket as unknown as R2Bucket,runtime,recipient);
 return {store,bucket,runtime,recovery,recipient};
}
const code=(expected:string)=>(error:unknown)=>error instanceof Error&&error.message===expected;
test('encrypted data round trips with independent recovery identity; inventory hides secrets',async()=>{
 const {store,bucket,recovery}=await setup();
 const first=await store.save(initial,null);
 const current=await store.read();assert.equal(current.etag,first.etag);assert.deepEqual(current.document,initial);
 const encrypted=[...bucket.objects.values()][0]!.bytes;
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
 const {store,bucket}=await setup();const first=await store.save(initial,null);
 const original=[...bucket.objects.values()][0]!.bytes.slice();
 const update=structuredClone(initial);update.projects[0]!.environments[0]!.variables.REGION='new';
 const second=await store.save(update,first.etag);assert.notEqual(second.etag,first.etag);
 assert.deepEqual((await store.read()).document,update);
 assert.deepEqual([...bucket.objects.entries()].find(([key])=>key.includes('/previous/'))?.[1].bytes,original);
 await assert.rejects(store.save(initial,first.etag),code('configuration_conflict'));
 await assert.rejects(store.save(initial,null),code('configuration_conflict'));
});
test('storage, missing, wrong identity, corrupt ciphertext and invalid document fail separately',async()=>{
 const {store,bucket,recipient}=await setup();
 await assert.rejects(store.read(),code('configuration_missing'));
 bucket.failRead=true;await assert.rejects(store.read(),code('configuration_storage_unavailable'));bucket.failRead=false;
 await assert.rejects(store.save({...initial,projects:[...initial.projects,...initial.projects]},null),code('configuration_invalid'));
 const {etag}=await store.save(initial,null);
 bucket.failBackup=true;await assert.rejects(store.save(initial,etag),code('configuration_backup_failed'));bucket.failBackup=false;
 assert.equal((await store.read()).etag,etag);
 const wrong=new ConfigurationStore(bucket as unknown as R2Bucket,await generateX25519Identity(),recipient);
 await assert.rejects(wrong.read(),code('configuration_decrypt_failed'));
 const current=[...bucket.objects.values()][0]!;current.bytes[current.bytes.length-1]!^=1;
 await assert.rejects(store.read(),code('configuration_decrypt_failed'));
});
test('invalid duplicate names across variables and secrets cannot be written',async()=>{
 const {store}=await setup();const duplicate=structuredClone(initial);duplicate.projects[0]!.environments[0]!.variables.WEBHOOK='not secret';
 await assert.rejects(store.save(duplicate,null),code('configuration_invalid'));
});
test('concurrent initialization and updates have only one winner',async()=>{
 const {store,bucket}=await setup();
 const initialized=await Promise.allSettled([store.save(initial,null),store.save(initial,null)]);
 assert.equal(initialized.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(initialized.filter(r=>r.status==='rejected'&&code('configuration_conflict')(r.reason)).length,1);
 const first=await store.read();
 const a=structuredClone(initial),b=structuredClone(initial);
 a.projects[0]!.environments[0]!.variables.REGION='a';
 b.projects[0]!.environments[0]!.variables.REGION='b';
 const updated=await Promise.allSettled([store.save(a,first.etag),store.save(b,first.etag)]);
 assert.equal(updated.filter(r=>r.status==='fulfilled').length,1);
 assert.equal(updated.filter(r=>r.status==='rejected'&&code('configuration_conflict')(r.reason)).length,1);
 const current=await store.read();assert.ok(['a','b'].includes(current.document.projects[0]!.environments[0]!.variables.REGION!));
 assert.equal([...bucket.objects.keys()].filter(k=>k.includes('/previous/')).length,1);
});
test('failed current write keeps prior encrypted document; export is exact ciphertext',async()=>{
 const {store,bucket}=await setup();const first=await store.save(initial,null);
 const encrypted=await store.exportEncrypted();
 bucket.failCurrent=true;await assert.rejects(store.save(initial,first.etag),code('configuration_storage_unavailable'));bucket.failCurrent=false;
 assert.deepEqual(await store.exportEncrypted(),encrypted);assert.equal((await store.read()).etag,first.etag);
});
test('same recovery and runtime recipient cannot be used to claim independent recovery',async()=>{
 const {bucket,runtime}=await setup();
 const store=new ConfigurationStore(bucket as unknown as R2Bucket,runtime,await identityToRecipient(runtime));
 await assert.rejects(store.save(initial,null),code('configuration_identity_invalid'));
 assert.equal(bucket.objects.size,0);
});

test('Owner management API: explicit mutations, scoped import, masked inventory and ciphertext export',async()=>{
 const {handleConfigurationAdmin}=await import('../src/configuration-admin.ts');
 const {store,bucket,runtime,recipient,recovery}=await setup();
 const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:recipient} as unknown as import('../src/store.ts').Env;
 const api=(action:string,body:unknown={})=>handleConfigurationAdmin('/owner-api/configuration/'+action,body,env);
 const initialInventory=await api('inventory');
 assert.deepEqual(await initialInventory.json(),{etag:null,projects:[]});
 let etag:string|null=null;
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
