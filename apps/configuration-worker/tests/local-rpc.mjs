import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {generateX25519Identity,identityToRecipient} from 'age-encryption';
import {createServer} from 'node:net';
const app=fileURLToPath(new URL('../',import.meta.url));
const dir=await mkdtemp(join(tmpdir(),'configuration-rpc-'));
const identity=await generateX25519Identity();
const vars={CONFIGURATION_AGE_IDENTITY:identity,CONFIGURATION_RECOVERY_RECIPIENT:await identityToRecipient(await generateX25519Identity())};
const provider=JSON.parse(await readFile(join(app,'wrangler.jsonc'),'utf8'));
delete provider.routes;delete provider.secrets;delete provider.$schema;
provider.main=join(app,'src/index.ts');provider.vars=vars;
const consumer={name:'configuration-fixture-consumer',main:join(app,'tests/fixtures/rpc-consumer.ts'),
 compatibility_date:provider.compatibility_date,vars,r2_buckets:provider.r2_buckets,
 services:[
  {binding:'CONFIGURATION',service:provider.name,entrypoint:'ConfigurationEntrypoint'},
  {binding:'CONFIGURATION_HTTP',service:provider.name},
 ]};
let child;
const server=createServer();
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const port=server.address().port;
await new Promise(resolve=>server.close(resolve));
try{
 const a=join(dir,'consumer.json'),b=join(dir,'provider.json');
 await writeFile(a,JSON.stringify(consumer),{mode:0o600});
 await writeFile(b,JSON.stringify(provider),{mode:0o600});
 child=spawn(join(app,'node_modules/.bin/wrangler'),['dev','--local','--ip','127.0.0.1','--port',String(port),'--config',a,'--config',b,'--persist-to',join(dir,'state'),'--show-interactive-dev-session=false'],{cwd:app,env:{...process.env,WRANGLER_SEND_METRICS:'false',CI:'true'},stdio:['ignore','pipe','pipe']});
 let log='';child.stdout.on('data',x=>log+=x);child.stderr.on('data',x=>log+=x);
 const url='http://127.0.0.1:'+port;
 const request={project:'fixture',environment:'local',keys:[{kind:'variable',name:'REGION'},{kind:'secret',name:'KEY'}]};
 const call=async(input,path='/read')=>{const res=await fetch(url+path,{method:'POST',body:JSON.stringify(input),signal:AbortSignal.timeout(5000)});assert.equal(res.status,200);return res.json()};
 let ready=false;
 for(let i=0;i<80&&!ready;i++){
  if(child.exitCode!==null)throw Error('Wrangler exited: '+log.replaceAll(identity,'[synthetic identity]'));
  try{await call(request);ready=true;}catch{await new Promise(r=>setTimeout(r,250));}
 }
 assert.ok(ready,'local Workers did not start: '+log.replaceAll(identity,'[synthetic identity]'));
 assert.deepEqual(await call({},'/health'),{ok:true,status:200,body:{status:'healthy'}});
 assert.deepEqual(await call(request),{ok:false,code:'configuration_missing'});
 assert.deepEqual(await call({},'/seed'),{ok:true});
 assert.deepEqual(await call(request),{ok:true,values:{REGION:'test',KEY:'synthetic'}});
 assert.deepEqual(await call({...request,keys:[{kind:'variable',name:'REGION'},{kind:'variable',name:'region'},
  {kind:'variable',name:'__proto__'},{kind:'secret',name:'apiKey'}]}),
  {ok:true,values:{REGION:'test',region:'lower',['__proto__']:'literal',apiKey:'lower-secret'}});

 assert.deepEqual(await call({...request,keys:[]}),{ok:true,values:{}});
 assert.deepEqual(await call({...request,keys:[{kind:'variable',name:'REGION'},{kind:'secret',name:'REGION'}]}),{ok:false,code:'configuration_key_missing'});
 assert.deepEqual(await call({...request,environment:'other'}),{ok:false,code:'configuration_scope_missing'});
 assert.deepEqual(await call({...request,keys:[{kind:'secret',name:'REGION'}]}),{ok:false,code:'configuration_key_missing'});
 assert.deepEqual(await call({...request,keys:[request.keys[0],request.keys[0]]}),{ok:false,code:'configuration_invalid'});
 const http={url:'https://example.invalid/',method:'POST',configuration:{project:'fixture',environment:'local'},
  headers:{authorization:{concat:['Bearer ',{secret:'KEY'}]}},body:{region:{variable:'REGION'},caller:{ref:'inputs.caller'}}};
 assert.deepEqual(await call(http,'/http'),{ok:true,header:'Bearer synthetic',body:JSON.stringify({region:'test',caller:{secret:'OTHER'}}),secrets:['synthetic']});
 assert.deepEqual(await call({...http,headers:{authorization:{secret:'NOT_PRESENT'}}},'/http'),{ok:false,code:'configuration_key_missing'});
 console.log('Local Wrangler two-Worker RPC and HTTP: selected values, errors, Owner health route and Workflow HTTP resolver passed');
}finally{
 if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
 await rm(dir,{recursive:true,force:true});
}
