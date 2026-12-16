import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Encrypter,generateX25519Identity,identityToRecipient} from 'age-encryption';
import {generateKeyPair,SignJWT,type JWTVerifyGetKey} from 'jose';
import {MemoryBucket} from './configuration-fixture.ts';
import {ConfigurationStore} from '../src/configuration.ts';
import {configurationMcpFetch} from '../src/mcp.ts';
import {accessConfigured,verifyConfigurationAccess} from '../src/access.ts';
import {handleConfigurationRequest,CONFIGURATION_ORIGIN} from '../src/owner.ts';

const accessEnv={
 CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
 CONFIGURATION_ACCESS_AUD:'synthetic-configuration-app-audience',
 CONFIGURATION_GATEWAY_CLIENT_ID:'synthetic-gateway-service.access',
};
async function tokenSigner(){
 const {publicKey,privateKey}=await generateKeyPair('RS256');
 const keys:JWTVerifyGetKey=async()=>publicKey;
 const sign=({aud=accessEnv.CONFIGURATION_ACCESS_AUD,issuer=accessEnv.CONFIGURATION_ACCESS_ISSUER,
  client=accessEnv.CONFIGURATION_GATEWAY_CLIENT_ID,expire='5m'}:{aud?:string;issuer?:string;client?:string;expire?:string}={})=>
  new SignJWT({type:'app',sub:'',common_name:client}).setProtectedHeader({alg:'RS256',kid:'synthetic'})
   .setIssuer(issuer).setAudience(aud).setIssuedAt().setExpirationTime(expire).sign(privateKey);
 return {keys,sign};
}
async function fixture(){
 const runtime=await generateX25519Identity(),recovery=await generateX25519Identity();
 const bucket=new MemoryBucket();
 const env={...accessEnv,CONFIGURATION_BUCKET:bucket as unknown as R2Bucket,
  CONFIGURATION_AGE_IDENTITY:runtime,CONFIGURATION_RECOVERY_RECIPIENT:await identityToRecipient(recovery)};
 const store=new ConfigurationStore(env.CONFIGURATION_BUCKET,runtime,env.CONFIGURATION_RECOVERY_RECIPIENT);
 return {env,store,bucket,recipient:await identityToRecipient(runtime)};
}
function unwrap(value:{isError?:boolean;content?:Array<{type:string;text?:string}>}){
 const body=value.content?.find(x=>x.type==='text')?.text;
 assert.ok(body,'MCP text result must exist');
 return JSON.parse(body) as Record<string,any>;
}
async function encrypted(recipient:string,command:unknown){
 const e=new Encrypter();e.addRecipient(recipient);
 return Buffer.from(await e.encrypt(JSON.stringify(command))).toString('base64');
}
async function clientFor(env:Awaited<ReturnType<typeof fixture>>['env']){
 const {keys,sign}=await tokenSigner(),token=await sign();
 const transport=new StreamableHTTPClientTransport(new URL(CONFIGURATION_ORIGIN+'/mcp'),{
  fetch:async(input,init)=>{
   const req=input instanceof Request?new Request(input,init):new Request(input,init);
   req.headers.set('cf-access-jwt-assertion',token);
   return configurationMcpFetch(req,env,(request,settings)=>verifyConfigurationAccess(request,settings,keys));
  },
 });
 const client=new Client({name:'configuration-acceptance',version:'0.1.0'});
 await client.connect(transport);
 return client;
}
test('Cloudflare Access JWT verifies exact audience, issuer and Gateway service identity, not header spoofing',async()=>{
 const {keys,sign}=await tokenSigner();
 const request=(jwt?:string,extra:Record<string,string>={})=>new Request(CONFIGURATION_ORIGIN+'/mcp',{
  method:'POST',headers:{...(jwt?{'cf-access-jwt-assertion':jwt}:{}),...extra},
 });
 const allowed=await sign();
 assert.equal(accessConfigured(accessEnv),true);
 assert.equal(accessConfigured({...accessEnv,CONFIGURATION_GATEWAY_CLIENT_ID:undefined}),false);
 assert.equal(accessConfigured({...accessEnv,CONFIGURATION_ACCESS_ISSUER:'https://example.com'}),false);
 assert.equal(await verifyConfigurationAccess(request(allowed),accessEnv,keys),true);
 for(const token of [await sign({aud:'other-audience'}),await sign({issuer:'https://other.cloudflareaccess.com'}),
  await sign({client:'synthetic-workflow-service.access'}),await sign({expire:'-1m'}),'fake.jwt.signature']){
  assert.equal(await verifyConfigurationAccess(request(token),accessEnv,keys),false);
 }
 assert.equal(await verifyConfigurationAccess(request(undefined,{'authorization':'Bearer ordinary-workflow-mcp-token'}),accessEnv,keys),false);
 assert.equal(await verifyConfigurationAccess(request(allowed),{...accessEnv,CONFIGURATION_GATEWAY_CLIENT_ID:undefined},keys),false);
 assert.equal(await verifyConfigurationAccess(request(allowed),{...accessEnv,CONFIGURATION_ACCESS_AUD:'other'},keys),false);
 const {env}=await fixture();
 const transportRequest=request(undefined,{'authorization':'Bearer ordinary-workflow-mcp-token'});
 assert.equal((await handleConfigurationRequest(transportRequest,env)).status,403);
 assert.equal((await handleConfigurationRequest(request('fake.jwt.signature'),env)).status,403);
 assert.equal((await handleConfigurationRequest(request(),{...env,CONFIGURATION_ACCESS_AUD:undefined})).status,503);
 assert.equal((await handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN+'/mcp'),env)).status,403);
});
test('real MCP protocol: exactly three tools, masked inventory, scoped mutations, atomic encrypted import and CAS',async()=>{
 const {env,store,bucket,recipient}=await fixture();
 const client=await clientFor(env);
 const call=(name:string,args:Record<string,unknown>)=>client.callTool({name,arguments:args});
 const scope={project:'workflow-files',environment:'Production'};
 try{
  const tools=await client.listTools();
  assert.deepEqual(tools.tools.map(t=>t.name).sort(),['configuration_import','configuration_inventory','configuration_mutate']);
  assert.ok(tools.tools.find(t=>t.name==='configuration_import')?.description?.includes('age'));
  const initial=unwrap(await call('configuration_inventory',{}));
  assert.deepEqual(initial,{state:'uninitialized',etag:null,recipient,projects:[]});
  const blocked=await call('configuration_mutate',{operation:'change',etag:'not-initialized',
   change:{operation:'create_project',project:scope.project}});
  assert.equal(blocked.isError,true);
  let etag=unwrap(await call('configuration_mutate',{operation:'initialize'})).etag;
  const change=async(data:unknown)=>{
   const answer=await call('configuration_mutate',{operation:'change',etag,change:data});
   assert.equal(answer.isError,undefined,JSON.stringify(answer));etag=unwrap(answer).etag;
  };
  await change({operation:'create_project',project:scope.project});
  await change({operation:'create_environment',...scope});
  const secret='line one\n第二行 😀\nkey=value';
  const command=(mode:'create'|'replace',etagOverride=etag,entries=[
   {kind:'variable',name:'r2Endpoint',value:''},{kind:'secret',name:'r2ScopedKey',value:secret},
  ])=>({...scope,etag:etagOverride,mode,entries});
  const imported=await call('configuration_import',{...scope,ciphertext:await encrypted(recipient,command('create'))});
  assert.equal(imported.isError,undefined,JSON.stringify(imported));
  const receipt=unwrap(imported);assert.notEqual(receipt.etag,etag);
  assert.deepEqual(receipt.entries,[{kind:'variable',name:'r2Endpoint'},{kind:'secret',name:'r2ScopedKey'}]);
  etag=receipt.etag;
  const snapshot=await store.read();
  const e=snapshot.document.projects[0]!.environments[0]!;
  assert.equal(e.variables.r2Endpoint,'');assert.equal(e.secrets.r2ScopedKey,secret);
  const inventoryText=JSON.stringify(unwrap(await call('configuration_inventory',{scope})));
  assert.match(inventoryText,/r2Endpoint|r2ScopedKey/);
  assert.ok(!inventoryText.includes(secret));
  const badMutation=await call('configuration_mutate',{operation:'change',etag,
   change:{operation:'set_entry',...scope,entry:{kind:'secret',name:'r2ScopedKey',value:'plaintext'},mode:'replace'}});
  assert.equal(badMutation.isError,true);assert.ok(!JSON.stringify(badMutation).includes('plaintext'));
  const variableChange=await call('configuration_mutate',{operation:'change',etag,
   change:{operation:'set_entry',...scope,entry:{kind:'variable',name:'r2Endpoint',value:'https://r2.example.test'},mode:'replace'}});
  assert.equal(variableChange.isError,undefined);etag=unwrap(variableChange).etag;
  const saved=await store.read();assert.equal(saved.document.projects[0]!.environments[0]!.variables.r2Endpoint,'https://r2.example.test');
  const before=JSON.stringify(saved.document);
  const failed=[
   { ...scope,ciphertext:'not-base64'},
   { ...scope,ciphertext:Buffer.from('malformed age header').toString('base64')},
   { ...scope,ciphertext:'A'.repeat(500000)},
   { ...scope,ciphertext:await encrypted(await identityToRecipient(await generateX25519Identity()),command('replace'))},
   { ...scope,ciphertext:await encrypted(recipient,{...command('replace'),project:'other'})},
   { ...scope,ciphertext:await encrypted(recipient,command('create'))}, // create cannot overwrite
   { ...scope,ciphertext:await encrypted(recipient,command('replace', 'stale-etag'))},
   { ...scope,ciphertext:await encrypted(recipient,command('replace',etag,[{kind:'secret',name:'MISSING',value:'x'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('create',etag,[{kind:'variable',name:'NEW',value:'1'},{kind:'secret',name:'r2ScopedKey',value:'existing'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('replace',etag,[{kind:'variable',name:'r2Endpoint',value:'would-partially-write'},{kind:'secret',name:'MISSING',value:'x'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('replace',etag,[{kind:'secret',name:'r2Endpoint',value:'wrong kind'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('create',etag,[{kind:'variable',name:'NEW',value:'1'},{kind:'variable',name:'NEW',value:'2'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('create',etag,[{kind:'variable',name:'NEW',value:'1'},{kind:'unexpected',name:'BAD',value:'secret'}]))},
   { ...scope,ciphertext:await encrypted(recipient,command('create',etag,[{kind:'variable',name:'NEW',value:'1'},{kind:'secret',name:'BAD',value:''}]))},
  ];
  const etagBefore=etag;
  for(const input of failed){
   const rejected=await call('configuration_import',input);
   assert.equal(rejected.isError,true,JSON.stringify(rejected));
   assert.equal((await store.read()).etag,etagBefore);
   assert.equal(JSON.stringify((await store.read()).document),before);
  }
  assert.equal((await call('configuration_mutate',{operation:'change',etag,
   change:{operation:'import_entries',...scope,entries:[{kind:'secret',name:'BYPASS',value:'x'}]}})).isError,true);
  const replaced=await call('configuration_import',{...scope,ciphertext:await encrypted(recipient,command('replace',etag,[{kind:'secret',name:'r2ScopedKey',value:'new\n值'}]))});
  assert.equal(replaced.isError,undefined);
  assert.equal((await store.read()).document.projects[0]!.environments[0]!.secrets.r2ScopedKey,'new\n值');
  assert.equal((await call('configuration_import',{...scope,ciphertext:await encrypted(recipient,command('replace',etag,[{kind:'secret',name:'r2ScopedKey',value:'replay'}]))})).isError,true);
  assert.ok(bucket.objects.size>=5,'successful edits preserve existing R2 history');
 }finally{await client.close();}
});
test('large valid documents keep revision and names readable and support exact single ordinary variables',async()=>{
 const {env,store,recipient}=await fixture();
 const scope={project:'large-project',environment:'Production'};
 const initialized=await store.initialize();
 const large='v'.repeat(100*1024);
 const variables=Object.fromEntries([['LARGE',large],['EMPTY',''],
  ...Array.from({length:1000},(_,i)=>['KEY_'+i+'_'+('x'.repeat(100)),''])]);
 const saved=await store.save({schema:1,projects:[{name:scope.project,environments:[{
  name:scope.environment,variables,secrets:{SECRET:'synthetic-secret-value'},
 }]}]},initialized.etag);
 const client=await clientFor(env);
 try{
  const call=(args:Record<string,unknown>)=>client.callTool({name:'configuration_inventory',arguments:args});
  for(const args of [{},{scope}]){
   const bulk=await call(args);
   assert.equal(bulk.isError,true);
   assert.equal(unwrap(bulk).error,'result_too_large');
  }
  for(const args of [{view:'revision'},{scope,view:'revision'}]){
   const revision=await call(args);
   assert.equal(revision.isError,undefined);
   assert.deepEqual(unwrap(revision),{state:'ready',etag:saved.etag,recipient});
  }
  for(const args of [{view:'names'},{scope,view:'names'}]){
   const names=await call(args);
   assert.equal(names.isError,undefined);
   assert.deepEqual(unwrap(names).projects,[{name:scope.project,environments:[{
    name:scope.environment,variables:Object.keys(variables),secrets:['SECRET'],
   }]}]);
   assert.ok(!JSON.stringify(names).includes('synthetic-secret-value'));
  }
  for(const name of ['LARGE','EMPTY']){
   const selected=await call({scope,variable:name});
   assert.equal(selected.isError,undefined);
   assert.deepEqual(unwrap(selected),{state:'ready',etag:saved.etag,recipient,...scope,name,value:variables[name]});
  }
  for(const args of [{variable:'LARGE'},{scope,variable:'LARGE',view:'names'},
   {scope,variable:'SECRET'},{scope,variable:'MISSING'}]){
   const rejected=await call(args);
   assert.equal(rejected.isError,true);
   assert.ok(!JSON.stringify(rejected).includes('synthetic-secret-value'));
  }
  const changed=await client.callTool({name:'configuration_mutate',arguments:{
   operation:'change',etag:unwrap(await call({view:'revision'})).etag,
   change:{operation:'set_entry',...scope,entry:{kind:'variable',name:'NEXT',value:'x'},mode:'create'},
  }});
  assert.equal(changed.isError,undefined);
  assert.equal((await store.read()).document.projects[0]!.environments[0]!.variables.NEXT,'x');
 }finally{await client.close();}
});
test('storage corruption, unknown acknowledgment and Web upsert remain separate from MCP strict modes',async()=>{
 const {env,store,bucket,recipient}=await fixture();
 const {handleConfigurationAdmin}=await import('../src/configuration-admin.ts');
 let {etag}=await store.initialize();
 let answer=await handleConfigurationAdmin('/owner-api/configuration/mutate',{etag,change:{operation:'create_project',project:'p'}},env);
 etag=(await answer.json() as {etag:string}).etag;
 answer=await handleConfigurationAdmin('/owner-api/configuration/mutate',{etag,change:{operation:'create_environment',project:'p',environment:'e'}},env);
 etag=(await answer.json() as {etag:string}).etag;
 const scope={project:'p',environment:'e'};
 // The existing Web bulk import remains upsert, not silently changed to create-only.
 answer=await handleConfigurationAdmin('/owner-api/configuration/mutate',{etag,change:{operation:'import_entries',...scope,
  entries:[{kind:'secret',name:'EXISTING',value:'web-original'}]}},env);
 etag=(await answer.json() as {etag:string}).etag;
 answer=await handleConfigurationAdmin('/owner-api/configuration/mutate',{etag,change:{operation:'import_entries',...scope,
  entries:[{kind:'secret',name:'EXISTING',value:'web-replaced'}]}},env);
 etag=(await answer.json() as {etag:string}).etag;
 assert.equal((await store.read()).document.projects[0]!.environments[0]!.secrets.EXISTING,'web-replaced');
 // An uncertain response is not proof the write did not reach R2.
 bucket.loseCurrentAck=true;
 const {importEncryptedEntries}=await import('../src/import-encrypted.ts');
 await assert.rejects(importEncryptedEntries(env,{...scope,ciphertext:await encrypted(recipient,{
  ...scope,etag,mode:'create',entries:[{kind:'secret',name:'NEW',value:'committed-unknown'}],
 })}),/configuration_storage_unavailable/);
 bucket.loseCurrentAck=false;
 assert.equal((await store.read()).document.projects[0]!.environments[0]!.secrets.NEW,'committed-unknown');
 const newEtag=(await store.read()).etag;assert.notEqual(newEtag,etag);
 // Never turn a missing/corrupted current object into an empty replacement.
 bucket.objects.delete('configuration/current.age');
 await assert.rejects(importEncryptedEntries(env,{...scope,ciphertext:await encrypted(recipient,{
  ...scope,etag:newEtag,mode:'replace',entries:[{kind:'secret',name:'NEW',value:'unsafe'}],
 })}),/configuration_lost/);
});

test('standard age CLI encrypts a piped Unicode multiline command consumed by actual MCP protocol', {
 skip:!process.env.AGE_BIN,
},async()=>{
 const {spawn}=await import('node:child_process');
 const {env,store,recipient}=await fixture();
 const scope={project:'fixture-project',environment:'Production'};
 let {etag}=await store.initialize();
 const {mutateConfiguration}=await import('../src/configuration-admin.ts');
 etag=(await mutateConfiguration({etag,change:{operation:'create_project',project:scope.project}},env)).etag;
 etag=(await mutateConfiguration({etag,change:{operation:'create_environment',...scope}},env)).etag;
 const value='first line\n第二行 🌐\n[section]\nkey=value';
 const command={...scope,etag,mode:'create',entries:[
  {kind:'variable',name:'R2_ENDPOINT',value:''},
  {kind:'secret',name:'SYNTHETIC_KEY',value},
 ]};
 const child=spawn(process.env.AGE_BIN!,['-r',recipient],{stdio:['pipe','pipe','pipe']});
 const buffers:Buffer[]=[];
 child.stdout.on('data',(buf:Buffer)=>buffers.push(buf));
 const chunks:Buffer[]=[];
 child.stderr.on('data',(buf:Buffer)=>chunks.push(buf));
 child.stdin.end(JSON.stringify(command),'utf8');
 const code=await new Promise<number|null>((resolve,reject)=>{
  child.on('error',reject);child.on('exit',resolve);
 });
 assert.equal(code,0,'standard age CLI did not encrypt synthetic fixture');
 const ciphertext=Buffer.concat(buffers).toString('base64');
 assert.ok(ciphertext.length>100);
 const client=await clientFor(env);
 try{
  const result=await client.callTool({name:'configuration_import',arguments:{...scope,ciphertext}});
  assert.equal(result.isError,undefined,JSON.stringify(result));
  const read=await store.read();
  assert.equal(read.document.projects[0]!.environments[0]!.variables.R2_ENDPOINT,'');
  assert.equal(read.document.projects[0]!.environments[0]!.secrets.SYNTHETIC_KEY,value);
  assert.ok(!JSON.stringify(result).includes(value));
 }finally{await client.close();}
});
