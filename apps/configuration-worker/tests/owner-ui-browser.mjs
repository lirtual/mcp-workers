// Local Chromium mobile smoke: real Configuration UI + in-memory encrypted R2, never production.
import assert from 'node:assert/strict';
import {spawn,execFileSync} from 'node:child_process';
import {createServer} from 'node:http';
import {mkdtemp,readdir,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {generateX25519Identity,identityToRecipient,Decrypter} from 'age-encryption';
import {configurationPage} from '../src/configuration-page.ts';
import {handleConfigurationAdmin} from '../src/configuration-admin.ts';
import {MemoryBucket} from './configuration-fixture.ts';

const identity=await generateX25519Identity(),recovery=await generateX25519Identity();
const recipient=await identityToRecipient(recovery),bucket=new MemoryBucket();
const env={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:identity,CONFIGURATION_RECOVERY_RECIPIENT:recipient};
let requests=0,unexpected=[];
const html=configurationPage('syntheticnonce','/local-sign-in').replace(/"sdk":"[^"]+"/,'"sdk":"/mock-clerk.js"');
assert.ok(html.includes('"sdk":"/mock-clerk.js"'));
const server=createServer(async(req,res)=>{
 try{
  if(req.method==='GET'&&req.url==='/'){
   res.writeHead(200,{'content-type':'text/html;charset=utf-8'});return res.end(html);
  }
  if(req.method==='GET'&&req.url==='/mock-clerk.js'){
   res.writeHead(200,{'content-type':'application/javascript'});
   return res.end("globalThis.Clerk={session:{getToken:async()=> 'synthetic'},load:async()=>{},isSignedIn:true};");
  }
  if(req.url==='/favicon.ico'){res.writeHead(204);return res.end();}
  if(req.method==='POST'&&req.url?.startsWith('/owner-api/configuration/')&&req.headers.authorization==='Bearer synthetic'){
   let raw='';for await(const chunk of req)raw+=chunk;
   requests++;
   const response=await handleConfigurationAdmin(req.url,JSON.parse(raw||'{}'),env);
   res.writeHead(response.status,Object.fromEntries(response.headers));
   return res.end(Buffer.from(await response.arrayBuffer()));
  }
  unexpected.push(req.method+' '+req.url);res.writeHead(404);res.end();
 }catch(e){unexpected.push(String(e?.message||e));res.writeHead(500);res.end('Synthetic error');}
});
const pause=ms=>new Promise(r=>setTimeout(r,ms));
async function eventually(test,why){
 for(let n=0;n<100;n++){if(await test())return;await pause(100);}
 throw Error('Timeout: '+why);
}
let driver,port,sid;
async function wd(path,method='GET',body){
 const r=await fetch('http://127.0.0.1:'+port+path,{method,headers:{'content-type':'application/json'},body:body===undefined?undefined:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
 const data=await r.json();
 if(!r.ok||data.value?.error)throw Error(path+': '+JSON.stringify(data.value));
 return data.value;
}
const output=await mkdtemp(join(tmpdir(),'configuration-ui-mobile-'));
try{
 await new Promise((resolve,reject)=>{server.once('error',reject);server.listen(0,'127.0.0.1',resolve);});
 driver=spawn('chromedriver',['--port=0','--allowed-ips=127.0.0.1'],{stdio:['ignore','pipe','ignore']});
 port=await new Promise((resolve,reject)=>{
  let log='';const timer=setTimeout(()=>reject(Error('chromedriver startup timeout')),5000);
  driver.once('error',e=>{clearTimeout(timer);reject(e);});
  driver.once('exit',code=>{clearTimeout(timer);reject(Error('chromedriver exit '+code));});
  driver.stdout.on('data',data=>{log+=data.toString();const match=log.match(/started successfully on port (\d+)/i);if(match){clearTimeout(timer);resolve(Number(match[1]));}});
 });
 sid=(await wd('/session','POST',{capabilities:{alwaysMatch:{browserName:'chrome',unhandledPromptBehavior:'accept','goog:chromeOptions':{
  prefs:{'download.default_directory':output,'download.prompt_for_download':false},
  binary:execFileSync('which',['chromium'],{encoding:'utf8'}).trim(),
  args:['--headless=new','--disable-dev-shm-usage','--no-first-run','--disable-background-networking',
   '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1','--no-sandbox']
 }}}})).sessionId;
 const call=(p,m,b)=>wd('/session/'+sid+p,m,b);
 const cdp=(cmd,params)=>call('/goog/cdp/execute','POST',{cmd,params});
 const js=script=>call('/execute/sync','POST',{script,args:[]});
 const el=async selector=>Object.values(await call('/element','POST',{using:'css selector',value:selector}))[0];
 const click=async selector=>call('/element/'+await el(selector)+'/click','POST',{});
 const set=async(selector,value)=>js('const e=document.querySelector('+JSON.stringify(selector)+');e.value='+JSON.stringify(value)+';e.dispatchEvent(new Event("input",{bubbles:true}));e.dispatchEvent(new Event("change",{bubbles:true}));return true;');
 const visible=selector=>js('const e=document.querySelector('+JSON.stringify(selector)+');return !!e&&!e.hidden&&e.getClientRects().length>0;');
 const txt=selector=>js('return document.querySelector('+JSON.stringify(selector)+')?.textContent||""');
 const viewport=async(width,theme)=>{
  await cdp('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width<768});
  await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
  await pause(100);
  const data=await js(`const box=x=>{const r=x.getBoundingClientRect();return {left:r.left,right:r.right,top:r.top,bottom:r.bottom,width:r.width,height:r.height}};
   const rows=[...document.querySelectorAll('.entry-row')].map(box);
   const fields=[...document.querySelectorAll('#manager .field')].filter(e=>e.getClientRects().length&&!e.closest('[hidden]')).map(box);
   const dialog=document.querySelector('dialog[open]');
   return {width:innerWidth,scroll:document.documentElement.scrollWidth,rows,fields,dialog:dialog?box(dialog):null,nav:!!document.querySelector('.portal-nav')};`);
  assert.equal(data.width,width,'viewport width');
  assert.ok(data.scroll<=width,'unexpected horizontal overflow at '+width+': '+JSON.stringify(data));
  assert.ok(!data.nav,'Configuration must not render Workflow navigation');
  for(const box of [...data.rows,...data.fields,...(data.dialog?[data.dialog]:[])])
   assert.ok(box.left>=-1&&box.right<=width+1,'control outside viewport '+width+': '+JSON.stringify(box));
  return data;
 };
 await cdp('Emulation.setTimezoneOverride',{timezoneId:'Asia/Shanghai'});
 await cdp('Emulation.setDeviceMetricsOverride',{width:390,height:844,deviceScaleFactor:1,mobile:true});
 await call('/url','POST',{url:'http://127.0.0.1:'+server.address().port});
 await viewport(390,'light');
 await eventually(()=>visible('#initialize'),'initialization');
 assert.ok((await txt('#status')).includes('No configuration'));
 await click('#initialize');
 await eventually(()=>visible('#first-project'),'empty project state');
 await click('#first-project');
 assert.equal(await js('return document.querySelector("#scope-dialog").open'),true);
 await viewport(320,'dark');
 await set('#scope-name','demo');
 await click('#scope-submit');
 await eventually(()=>visible('#first-environment'),'project created');
 await click('#first-environment');
 await set('#scope-name','Development');
 await click('#scope-submit');
 await eventually(()=>visible('#first-entry'),'environment created');
 await click('#first-entry');
 assert.equal(await js('return document.querySelector("#editor").open'),true);
 await viewport(320,'dark');
 await set('#kind','variable');await set('#name','regionName');await set('#value','north\n中文');
 await click('#entry-form button[type=submit]');
 await eventually(()=>visible('#entry-list'),'variable saved');
 assert.ok((await txt('#entries')).includes('north\n中文'));
 await click('#add');
 await set('#kind','secret');await set('#name','TOKEN');await set('#value','synthetic\nsecret');
 await click('#entry-form button[type=submit]');
 await eventually(()=>txt('#entries').then(t=>t.includes('TOKEN')),'secret saved');
 assert.ok(!(await txt('#entries')).includes('synthetic'),'secret value must remain hidden');
 await set('#search','TOKEN');
 assert.equal(await js('return document.querySelectorAll("#entries .entry-row").length'),1);
 await click('#entries .entry-row .entry-actions button');
 assert.equal(await js('return document.querySelector("#value").value'),'','Secret editor must not reveal current value');
 assert.equal(await visible('#secret-hint'),true);
 await click('#cancel');
 await set('#search','');
 await viewport(320,'light');
 await viewport(390,'dark');
 await viewport(768,'light');
 await viewport(1200,'dark');
 await viewport(390,'dark');
 await click('#entry-manager details summary');
 await set('#import-value',JSON.stringify([{kind:'variable',name:'featureFlag',value:'on'},{kind:'secret',name:'MULTILINE',value:'a\nb'}]));
 await click('#import');
 await eventually(()=>txt('#entries').then(t=>t.includes('featureFlag')&&t.includes('MULTILINE')),'import');
 assert.ok(!(await txt('#entries')).includes('a\nb'),'imported secret must remain hidden');
 await click('#export');
 await eventually(async()=>{const names=await readdir(output);return names.includes('configuration.age');},'encrypted export downloaded');
 const bytes=await readFile(join(output,'configuration.age'));
 const decoder=new Decrypter();decoder.addIdentity(recovery);
 const restored=JSON.parse(await decoder.decrypt(bytes,'text'));
 const e=restored.projects.find(p=>p.name==='demo').environments.find(e=>e.name==='Development');
 assert.equal(e.variables.regionName,'north\n中文');
 assert.equal(e.secrets.TOKEN,'synthetic\nsecret');
 assert.equal(e.variables.featureFlag,'on');
 assert.equal(e.secrets.MULTILINE,'a\nb');
 assert.equal(unexpected.length,0,JSON.stringify(unexpected));
 console.log(JSON.stringify({result:'PASS',origin:'synthetic loopback only',screens:[320,390,768,1200],themes:['light','dark'],actions:['initialize','project','environment','variable','secret','search','secret masked','edit secret masked','import','encrypted export','offline age recovery'],httpRequests:requests,bytes:bytes.length}));
}finally{
 if(sid&&port)await fetch('http://127.0.0.1:'+port+'/session/'+sid,{method:'DELETE'}).catch(()=>{});
 driver?.kill();
 await new Promise(r=>server.close(r));
 await rm(output,{recursive:true,force:true});
}
