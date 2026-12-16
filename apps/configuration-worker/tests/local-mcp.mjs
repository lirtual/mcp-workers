import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
import {mkdtemp,readFile,writeFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createServer} from 'node:net';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {Encrypter,generateX25519Identity,identityToRecipient} from 'age-encryption';
import {configurationPortalTarget} from '../../../scripts/register-configuration-portal.mjs';

const app=fileURLToPath(new URL('../',import.meta.url));
const dir=await mkdtemp(join(tmpdir(),'configuration-mcp-runtime-'));
const identity=await generateX25519Identity();
const recipient=await identityToRecipient(identity);
const vars={CONFIGURATION_AGE_IDENTITY:identity,CONFIGURATION_RECOVERY_RECIPIENT:await identityToRecipient(await generateX25519Identity())};
const base=JSON.parse(await readFile(join(app,'wrangler.jsonc'),'utf8'));
const conf={
 name:'configuration-mcp-runtime-fixture',main:join(app,'tests/fixtures/mcp-runtime.ts'),
 compatibility_date:base.compatibility_date,
 r2_buckets:[{binding:'CONFIGURATION_BUCKET',bucket_name:'synthetic-mcp-r2'}],
 vars,
};
const server=createServer();
await new Promise((resolve,reject)=>server.once('error',reject).listen(0,'127.0.0.1',resolve));
const port=server.address().port;
await new Promise(resolve=>server.close(resolve));
let child;
let log='';
try{
 const file=join(dir,'wrangler.json');
 await writeFile(file,JSON.stringify(conf),{mode:0o600});
 child=spawn(join(app,'node_modules/.bin/wrangler'),[
  'dev','--local','--ip','127.0.0.1','--port',String(port),'--config',file,
  '--persist-to',join(dir,'state'),'--show-interactive-dev-session=false',
 ],{cwd:app,env:{...process.env,CI:'true',WRANGLER_SEND_METRICS:'false'},stdio:['ignore','pipe','pipe']});
 child.stdout.on('data',x=>log+=x);
 child.stderr.on('data',x=>log+=x);
 const origin='http://127.0.0.1:'+port;
 let ready=false;
 for(let i=0;i<90&&!ready;i++){
  if(child.exitCode!==null)throw Error('Workerd failed to start: '+log.replaceAll(identity,'[fixture identity]'));
  try{const r=await fetch(origin+'/probe',{signal:AbortSignal.timeout(3000)});if(r.status===404)ready=true;}
  catch{}
  if(!ready)await new Promise(resolve=>setTimeout(resolve,200));
 }
 assert.ok(ready,'Workerd MCP fixture failed to start: '+log.replaceAll(identity,'[fixture identity]'));
 const unauthorized=await fetch(origin+'/mcp-unauthorized',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
 assert.equal(unauthorized.status,403,'real Workerd must reject unsigned direct MCP management');
 const client=new Client({name:'workerd-acceptance',version:'0.1.0'});
 const transport=new StreamableHTTPClientTransport(new URL(origin+'/mcp'));
 await client.connect(transport);
 try{
  const tools=await client.listTools();
  configurationPortalTarget.verifyTools(tools.tools);
  assert.deepEqual(tools.tools.map(t=>t.name).sort(),
   ['configuration_import','configuration_inventory','configuration_mutate']);
  const call=async(name,args)=>{
   const result=await client.callTool({name,arguments:args});
   assert.equal(result.isError,undefined,'MCP tool did not succeed: '+JSON.stringify(result));
   return JSON.parse(result.content.find(x=>x.type==='text').text);
  };
  let etag=(await call('configuration_mutate',{operation:'initialize'})).etag;
  const scope={project:'workflow-files',environment:'Production'};
  etag=(await call('configuration_mutate',{operation:'change',etag,
   change:{operation:'create_project',project:scope.project}})).etag;
  etag=(await call('configuration_mutate',{operation:'change',etag,
   change:{operation:'create_environment',...scope}})).etag;
  const value='multiline\n第二行 🌐\nkey=value';
  const command={...scope,etag,mode:'create',entries:[
   {kind:'variable',name:'R2_ENDPOINT',value:''},{kind:'secret',name:'SYNTHETIC_KEY',value},
  ]};
  let ciphertext;
  if(process.env.AGE_BIN){
   // Actual standard age CLI: command only on stdin, never argv/stdout/logs.
   const age=spawn(process.env.AGE_BIN,['-r',recipient],{stdio:['pipe','pipe','pipe']});
   const chunks=[];
   age.stdout.on('data',part=>chunks.push(part));
   let errorText='';
   age.stderr.on('data',part=>errorText+=part);
   age.stdin.end(JSON.stringify(command),'utf8');
   const code=await new Promise((resolve,reject)=>{age.on('error',reject);age.on('close',resolve);});
   assert.equal(code,0,'standard age binary encryption failed: '+errorText);
   ciphertext=Buffer.concat(chunks).toString('base64');
  }else{
   const encrypt=new Encrypter();encrypt.addRecipient(recipient);
   ciphertext=Buffer.from(await encrypt.encrypt(JSON.stringify(command))).toString('base64');
  }
  const result=await call('configuration_import',{...scope,ciphertext});
  assert.notEqual(result.etag,etag);
  assert.equal(JSON.stringify(result).includes(value),false);
  const inventory=await call('configuration_inventory',{scope});
  assert.ok(!JSON.stringify(inventory).includes(value));
  const probe=await (await fetch(origin+'/probe')).json();
  assert.equal(probe.etag,result.etag);
  assert.equal(probe.variable,'');
  assert.equal(probe.secretDigest,createHash('sha256').update(value).digest('hex'));
  assert.ok(!JSON.stringify(probe).includes(value));
  const replay=await client.callTool({name:'configuration_import',arguments:{...scope,ciphertext}});
  assert.equal(replay.isError,true);
  console.log('Local real Workerd R2 + MCP /mcp: 3 tools, age ciphertext import, exact read, Secret masking, stale CAS rejection passed');
 }finally{await client.close();}
}finally{
 if(child&&child.exitCode===null){child.kill('SIGTERM');await new Promise(resolve=>child.once('exit',resolve));}
 await rm(dir,{recursive:true,force:true});
}
