// Real signed RCA + local SQLite DO + two isolated Chrome processes.
// Only Clerk and Workflow authority are synthetic. No production endpoint.
import assert from "node:assert/strict";
import {generateKeyPairSync,randomBytes,randomUUID,sign} from "node:crypto";
import {mkdtempSync,writeFileSync,rmSync,existsSync,copyFileSync,statSync,readFileSync} from "node:fs";
import {spawn,execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
assert.equal(process.argv[2],"--isolated-local-test");
assert.notEqual(process.getuid(),0);
const pressure=process.argv.includes("--pressure");
const cacheMode=process.argv.includes("--cache-write")?"write":process.argv.includes("--cache-restore")?"restore":null;
if(cacheMode){
 assert.equal(process.env.GITHUB_ACTIONS,"true");
 assert.equal(process.env.RUNNER_ENVIRONMENT,"github-hosted");
 assert.equal(process.env.GITHUB_REPOSITORY,"lirtual/github-actions");
 assert.equal(process.env.GITHUB_WORKFLOW,"RCA Cache synthetic probe");
 assert.match(process.env.GITHUB_REF??"",/^refs\/heads\/experiment\/1119-real-rca-cache$/);
}

const dir=dirname(fileURLToPath(import.meta.url)),wd=resolve(dir,"../..");
const tempRoot=mkdtempSync("/tmp/rca-rust-probe-handoff-");
const root=cacheMode?tempRoot+"/session-rca":tempRoot,endpoint="http://127.0.0.1:8777";
const token=randomBytes(32).toString("hex"),attempt="11111111-1111-4111-8111-111111111111";
const runId=cacheMode?Number(process.env.GITHUB_RUN_ID):123;
const runAttempt=cacheMode?Number(process.env.GITHUB_RUN_ATTEMPT):1;
assert.ok(Number.isSafeInteger(runId)&&runId>0&&Number.isSafeInteger(runAttempt)&&runAttempt>0);
const cacheOutput=tempRoot+"/outputs";
function cacheCommand(mode){
 // These reviewed-runner values are synthetic local inputs, never GitHub OIDC
 // or external authorization. Only the archive subprocess receives the test key.
 const scripts=resolve(process.env.RCA_TEST_CACHE_SCRIPTS);
 const env={PATH:process.env.PATH,HOME:process.env.HOME,GITHUB_ACTIONS:"true",RUNNER_ENVIRONMENT:"github-hosted",
   GITHUB_WORKFLOW:"ubuntu",GITHUB_REPOSITORY:"autoactions/github-actions",ATTEMPT_ID:attempt,
   GITHUB_RUN_ID:String(runId),GITHUB_RUN_ATTEMPT:String(runAttempt),RUNNER_TEMP:tempRoot,
   SESSION_TAILSCALE_HOSTNAME:"session-ubuntu",CACHE_RESTORE_OUTCOME:"success",GITHUB_OUTPUT:cacheOutput,
   SESSION_BROWSER_CACHE_READY:"1",SESSION_IDLE_MINUTES:"30",PYTHONPATH:scripts};
 if(mode==="freeze"){
   const code="import time,session_idle as s; now=int(time.time()*1000); assert s.prepare_idle_stop(now,now,False,snapshot=True), 'stop fence failed'; assert s.read_agent()['state']=='idle'; assert s.exchange('verify-frozen')=='ready'; assert s.ssh_state(final=True)=='clear'; print('REAL_SNAPSHOT_FREEZE_PASS')";
   execFileSync("python3",["-c",code],{env,stdio:"inherit",timeout:35000});return;
 }
 execFileSync("python3",[scripts+"/session_browser_cache.py",mode],{
   env:{...env,SESSION_BROWSER_CACHE_KEY:"42".repeat(32)},stdio:"inherit",timeout:60000});
}

const children=[],delay=ms=>new Promise(r=>setTimeout(r,ms)),logs=new Map();
function launch(name,bin,args,env){
 const child=spawn(bin,args,{cwd:wd,env,detached:true,stdio:["ignore","pipe","pipe"]});
 children.push(child);logs.set(name,"");
 for(const s of [child.stdout,child.stderr])s.on("data",b=>logs.set(name,(logs.get(name)+b.toString()).slice(-2500)));
 return child;
}
async function stop(child){
 if(child.exitCode!==null||child.signalCode!==null)return;
 try{process.kill(-child.pid,"SIGTERM");}catch{}
 for(let i=0;i<60&&child.exitCode===null&&child.signalCode===null;i++)await delay(100);
 if(child.exitCode===null&&child.signalCode===null){try{process.kill(-child.pid,"SIGKILL");}catch{}}
 for(let i=0;i<20&&child.exitCode===null&&child.signalCode===null;i++)await delay(100);
 assert.ok(child.exitCode!==null||child.signalCode!==null,"owned process not reaped");
}
async function eventually(fn,label,ms=30000){
 const end=Date.now()+ms;let last;
 while(Date.now()<end){try{const v=await fn();if(v)return v;}catch(e){last=e;}await delay(100);}
 throw Error(label+" unavailable: "+(last?.message??"deadline"));
}
async function post(url,body,auth=true){
 const r=await fetch(url,{method:"POST",headers:{"content-type":"application/json",...(auth?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(10000)});
 const data=await r.json();assert.ok(r.ok,JSON.stringify(data));return data;
}
async function tool(name,args){
 const r=await post(endpoint+"/mcp",{jsonrpc:"2.0",id:1,method:"tools/call",params:{name,arguments:args}});
 assert.ok(r.result,JSON.stringify(r));return r.result;
}
const parsed=r=>r.structuredContent??JSON.parse(r.content[0].text);
let device,driverUrl,ownerSession;
async function driver(path,body){
 const r=await fetch(driverUrl+path,{method:body===undefined?"GET":"POST",headers:{"content-type":"application/json"},...(body===undefined?{}:{body:JSON.stringify(body)}),signal:AbortSignal.timeout(15000)});
 const d=await r.json();assert.ok(r.ok,d.value?.message??"webdriver failure");return d.value;
}
const execute=(script,args=[])=>driver("/session/"+ownerSession+"/execute/sync",{script,args});
async function receipt(operation_id){
 return eventually(async()=>{const v=parsed(await tool("get_operation_status",{device_id:device,operation_id}));return ["running","admitted"].includes(v.status)?null:v;},"operation receipt",60000);
}
async function builtin(name,args){
 const operation_id=randomUUID(),r=await tool(name,{device_id:device,operation_id,mcp_id:"chrome_devtools",...args});
 assert.notEqual(r.isError,true,JSON.stringify(r));const status=await receipt(operation_id);
 const payload=await tool("builtin_mcp_result",{device_id:device,operation_id});
 assert.equal(status.status,"completed",JSON.stringify({tool:args.name,status,payload}));return payload;
}
const reserve=port=>new Promise((res,rej)=>{const s=createServer();s.once("error",rej);s.listen(port,"127.0.0.1",()=>{const p=s.address().port;s.close(()=>res(p));});});
try{
 await reserve(8777);
 if(cacheMode){
   cacheCommand("prepare");
   const encrypted=tempRoot+"/session-browser-cache/profile.enc",external=resolve(process.env.RCA_TEST_CACHE_FILE);
   if(cacheMode==="restore"){assert.ok(existsSync(external));copyFileSync(external,encrypted);}
   else assert.ok(!existsSync(external),"refuse overwriting existing fixture Cache");
   cacheCommand("restore");
   assert.match(readFileSync(cacheOutput,"utf8"),/can_save=1/);
   assert.equal(existsSync(encrypted),false);
 }
 const worker=launch("worker",wd+"/node_modules/.bin/wrangler",["dev","--local","--ip","127.0.0.1","--port","8777","--config",dir+"/browser-handoff-probe-wrangler.json","--persist-to",root+"/sqlite","--var","MCP_ACCESS_TOKEN:"+token,"--var","FIXTURE_EXPIRES:"+String(Date.now()+600000),"--var","FIXTURE_RUN_ID:"+runId,"--var","FIXTURE_RUN_ATTEMPT:"+runAttempt],{PATH:process.env.PATH,HOME:root,WRANGLER_SEND_METRICS:"false",CI:"1"});
 await eventually(async()=>{if(worker.exitCode!==null)throw Error("Worker exited");return (await fetch(endpoint+"/browser-handoff")).ok;},"local Worker");
 const {publicKey,privateKey}=generateKeyPairSync("ed25519");
 const pub=publicKey.export({format:"der",type:"spki"}).toString("base64"),nonce=randomBytes(18).toString("base64url");
 writeFileSync(root+"/gate0-test-key.pem",privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
 const proof=sign(null,Buffer.from("remote-control:github-session-enrollment:v1:"+[attempt,runId,runAttempt,"ubuntu",pub,nonce].join(":")),privateKey).toString("base64");
 const registration=await post(endpoint+"/agent/pair/start",{kind:"github_session",attempt_id:attempt,oidc_jwt:"synthetic-local-enrollment-token-only",public_key:pub,nonce,proof},false);
 device=registration.device_id;assert.ok(device);
 launch("agent",wd+"/agent/native-rust/target/debug/rca-native-nonprod",["--local-session-browser",device,root],{PATH:process.env.PATH,HOME:root,RCA_NATIVE_SUPERVISOR_BIN:wd+"/agent/.build/session-supervisor",RCA_FIXTURE_RUN_ID:String(runId),RCA_FIXTURE_RUN_ATTEMPT:String(runAttempt)});
 await eventually(async()=>{const d=await post(endpoint+"/browser-handoff/devices",{});return d.devices.some(x=>x.device_id===device);},"signed Session capability");
 const catalog=parsed(await builtin("builtin_mcp_discover",{}));assert.ok(catalog.instance_id);
 const instance_id=catalog.instance_id;
 const call=(name,arguments_)=>builtin("builtin_mcp_call",{instance_id,name,arguments:arguments_});
 const pageUrl=endpoint+"/fixture/site";
 if(!pressure&&!cacheMode)await call("new_page",{url:"data:text/html,<title>Other fixture</title><p>Other tab</p>"});
 const result=await call("new_page",{url:pageUrl});
 const rows=result.content?.flatMap(item=>(item.text??"").split("\n"))??[];
 const line=rows.find(line=>line.includes(pageUrl)&&/^\d+: /.test(line));
 const pageId=result.structuredContent?.pages?.find(p=>p.url===pageUrl)?.id??(line?Number(line.split(": ")[0]):null);
 assert.ok(Number.isSafeInteger(pageId),JSON.stringify(result));
 const readback=fn=>call("evaluate_script",{pageId,function:fn});
 await readback("() => { document.querySelector('#target').focus(); return document.title }");
 if(cacheMode){
   const write=cacheMode==="write";
   if(write){
     await readback("async () => { document.cookie='rca_probe=fixture-cookie;max-age=86400;path=/';localStorage.setItem('rca_probe','fixture-local');const db=await new Promise((r,j)=>{const q=indexedDB.open('rca-probe',1);q.onupgradeneeded=()=>q.result.createObjectStore('entries');q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error)});await new Promise((r,j)=>{const t=db.transaction('entries','readwrite');t.objectStore('entries').put('fixture-idb','marker');t.oncomplete=r;t.onerror=()=>j(t.error)});db.close();return true; }");
   }
   const result=await readback("async () => { const db=await new Promise((r,j)=>{const q=indexedDB.open('rca-probe',1);q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error)});const idb=await new Promise((r,j)=>{const q=db.transaction('entries').objectStore('entries').get('marker');q.onsuccess=()=>r(q.result);q.onerror=()=>j(q.error)});db.close();return {cookie:document.cookie.includes('rca_probe=fixture-cookie'),local:localStorage.getItem('rca_probe')==='fixture-local',idb:idb==='fixture-idb'}; }");
   const value=JSON.parse(result.content[0].text.split("\n").find(line=>line.startsWith("{")));
   assert.deepEqual(value,{cookie:true,local:true,idb:true});
   cacheCommand("freeze");
   const profile=root+"/browser-data/browser-profile";
   assert.equal(existsSync(profile+"/SingletonLock"),false);
   assert.equal(readFileSync(profile+".clean-close","utf8"),"closed\n");
   cacheCommand("save");
   assert.match(readFileSync(cacheOutput,"utf8"),/saved=1/);
   const encrypted=tempRoot+"/session-browser-cache/profile.enc";
   const bytes=statSync(encrypted).size;
   assert.ok(bytes>32);
   assert.equal(readFileSync(encrypted).includes(Buffer.from("fixture-cookie")),false);
   if(write)copyFileSync(encrypted,resolve(process.env.RCA_TEST_CACHE_FILE));
   console.log("RCA_SESSION_CACHE_PASS",JSON.stringify({mode:cacheMode,runId,runAttempt,bytes,cookie:true,localStorage:true,indexedDB:true,verifiedFreeze:true,normalClose:true}));
 }else{

 if(pressure){
   const resize=catalog.tools.find(t=>t.name==="resize_page");
   assert.ok(resize,"official resize_page required");
   await call("resize_page",{pageId,width:800,height:600});
   await readback("() => { const c=document.createElement('canvas');c.width=800;c.height=600;c.style='position:fixed;inset:0;width:100vw;height:100vh;z-index:99';document.body.append(c);let z=123456789;const ctx=c.getContext('2d'),im=ctx.createImageData(800,600);for(let i=0;i<im.data.length;i+=4){z^=z<<13;z^=z>>>17;z^=z<<5;im.data[i]=z&255;im.data[i+1]=(z>>>8)&255;im.data[i+2]=(z>>>16)&255;im.data[i+3]=255;}ctx.putImageData(im,0,0);window.fixtureTimer=setInterval(()=>{ctx.fillStyle='rgb('+(z++&255)+',128,0)';ctx.fillRect(4,4,20,20)},100);return true; }");
 }

 const driverPort=await reserve(0);driverUrl="http://127.0.0.1:"+driverPort;
 launch("driver","chromedriver",["--port="+driverPort,"--allowed-ips=127.0.0.1"],{PATH:process.env.PATH,HOME:root});
 await eventually(async()=>(await fetch(driverUrl+"/status")).ok,"ChromeDriver");
 const owner=await driver("/session",{capabilities:{alwaysMatch:{browserName:"chrome","goog:chromeOptions":{binary:"/usr/bin/google-chrome",args:["--headless=new","--no-first-run","--window-size=1100,900","--user-data-dir="+root+"/owner-profile"]}}}});
 ownerSession=owner.sessionId;
 if(pressure){
   // Observe actual inbound binary bytes and delay only the frame ACK at
   // the Owner socket, without mocking the Worker, Agent or Chrome codec.
   await driver("/session/"+ownerSession+"/goog/cdp/execute",{cmd:"Page.addScriptToEvaluateOnNewDocument",params:{source:`
window.fixtureFrames=[];window.fixtureAckDelay=650;window.fixtureHeldAck=null;
const RealSocket=window.WebSocket;
window.WebSocket=class extends RealSocket{
 constructor(...args){super(...args);this.addEventListener("message",event=>{
  if(event.data instanceof ArrayBuffer){const v=new DataView(event.data);window.fixtureFrames.push({bytes:event.data.byteLength,seq:v.getUint32(20,false),at:performance.now()});}
 });}
 send(value){if(typeof value==="string"&&value.includes('"kind":"frame_ack"')){
  if(window.fixtureAckDelay===null){window.fixtureHeldAck={socket:this,value};return;}
  setTimeout(()=>{if(this.readyState===RealSocket.OPEN)super.send(value)},window.fixtureAckDelay);return;
 }super.send(value);}
 releaseFixtureAck(){const held=window.fixtureHeldAck;if(held?.socket===this){window.fixtureHeldAck=null;super.send(held.value);}}
};
`}});
 }
 await driver("/session/"+ownerSession+"/url",{url:endpoint+"/browser-handoff#device="+device});
 await eventually(()=>execute("return !document.querySelector('#devices').hidden && document.querySelector('#device-list button')!==null"),"Owner page discovery");
 await execute("document.querySelector('#device-list button').click()");
 await eventually(()=>execute("return !document.querySelector('#control').hidden && document.querySelector('#screen').width>300 && frameReady"),"rendered JPEG");
 assert.match(await execute("return document.querySelector('#tabs').selectedOptions[0].textContent"),/Owner fixture/,"handoff should initially show the working page, not about:blank");
 await eventually(()=>execute("return frameReady && pendingSeq===0"),"selected target frame");
 if(pressure){
   const frames=await eventually(async()=>{
     const frames=await execute("return window.fixtureFrames");
     return frames.filter(f=>f.bytes>70000).length>=4?frames:null;
   },"large JPEG and slow ACK",25000);
   const big=frames.filter(f=>f.bytes>70000);
   assert.ok(big.every(f=>f.bytes<=262144+28));
   assert.ok(big.slice(1).every((f,i)=>f.at-big[i].at>=550),"more than one frame in flight under slow Owner ACK");
   await execute("window.fixtureAckDelay=null");
   await eventually(()=>execute("return window.fixtureHeldAck!==null"),"withheld frame acknowledgement");
   const stalled=await execute("return window.fixtureFrames.length");
   await delay(1800);
   assert.equal(await execute("return window.fixtureFrames.length"),stalled,"stalled receiver accumulated frames");
   await execute("window.fixtureAckDelay=650;ws.releaseFixtureAck()");
   await eventually(()=>execute("return window.fixtureFrames.length>arguments[0]",[stalled]),"stream resumes after ACK");
   await execute("window.fixtureAckDelay=null");
   await eventually(()=>execute("return window.fixtureHeldAck!==null"),"second withheld ACK");
   await eventually(()=>execute("return document.querySelector('#control').hidden && ws.readyState===WebSocket.CLOSED"),"ACK timeout closes handoff",15000);
   assert.match(await execute("return document.querySelector('#status').textContent"),/handoff_frame_ack_timeout/);
   const denied=parsed(await tool("builtin_mcp_call",{device_id:device,operation_id:randomUUID(),mcp_id:"chrome_devtools",instance_id,name:"list_pages",arguments:{}}));
   assert.equal(denied.status,"unavailable");
   console.log("PORTAL_PRESSURE_PASS",JSON.stringify({largeFrames:big.length,largestBytes:Math.max(...big.map(f=>f.bytes)),slowAckMs:650,withheldMs:1800,extraFrames:0,resumed:true,ackTimeoutFencedOldInstance:true}));
   const newCatalog=await eventually(async()=>{
     const operation_id=randomUUID(),start=parsed(await tool("builtin_mcp_discover",{device_id:device,operation_id,mcp_id:"chrome_devtools"}));
     if(start.status==="unavailable")return null;
     assert.equal((await receipt(operation_id)).status,"completed");
     return parsed(await tool("builtin_mcp_result",{device_id:device,operation_id}));
   },"explicit rediscovery",20000);
   assert.notEqual(newCatalog.instance_id,instance_id);
   await builtin("builtin_mcp_call",{instance_id:newCatalog.instance_id,name:"new_page",arguments:{url:pageUrl}});
   await driver("/session/"+ownerSession+"/url",{url:"about:blank"});
   await driver("/session/"+ownerSession+"/url",{url:endpoint+"/browser-handoff#device="+device});
   await eventually(()=>execute("return !document.querySelector('#devices').hidden && document.querySelector('#device-list button')!==null"),"revoke fixture discovery");
   await execute("document.querySelector('#device-list button').click()");
   await eventually(()=>execute("return frameReady && !document.querySelector('#control').hidden"),"active revoke fixture");
   const revoked=parsed(await tool("revoke_device",{device_id:device}));
   assert.equal(revoked.status,"revoked");
   await eventually(()=>execute("return document.querySelector('#control').hidden && ws.readyState===WebSocket.CLOSED"),"revocation closes Owner",15000);
   const count=await execute("return window.fixtureFrames.length");
   await delay(1200);
   assert.equal(await execute("return window.fixtureFrames.length"),count);
   await eventually(async()=>!(await post(endpoint+"/browser-handoff/devices",{})).devices.some(x=>x.device_id===device),"revoked Session not discoverable");
   console.log("PORTAL_REVOKE_PASS",JSON.stringify({ownerClosed:true,framesStopped:true,notDiscoverable:true}));
 }else{
 const denied=parsed(await tool("builtin_mcp_call",{device_id:device,operation_id:randomUUID(),mcp_id:"chrome_devtools",instance_id,name:"list_pages",arguments:{}}));
 assert.equal(denied.status,"unavailable");
 // Actual Portal event handlers, with the OS shortcut's missing down/up
 // and focus transitions simulated deterministically.
 assert.equal(await execute("return document.activeElement===document.querySelector('#screen')"),false,"no automatic keyboard capture");
 await execute("const c=document.querySelector('#screen');c.focus();window.beforeShortcut=seq;c.dispatchEvent(new KeyboardEvent('keyup',{key:'PrintScreen',code:'PrintScreen'}));c.dispatchEvent(new KeyboardEvent('keydown',{key:'Meta',code:'MetaLeft',metaKey:true}));c.dispatchEvent(new KeyboardEvent('keydown',{key:'s',code:'KeyS',metaKey:true}));c.dispatchEvent(new KeyboardEvent('keyup',{key:'s',code:'KeyS',metaKey:true}));c.dispatchEvent(new KeyboardEvent('keyup',{key:'Meta',code:'MetaLeft'}));");
 assert.equal(await execute("return seq===window.beforeShortcut && queue.length===0 && !document.querySelector('#control').hidden"),true,"local screenshot shortcut stays local");
 // Old clients can send a release without a down; verify the actual signed
 // RCA consumes it as a no-op instead of terminating the handoff.
 await execute("send('key',{phase:'up',key:'PrintScreen',code:'PrintScreen'})");
 await eventually(()=>execute("return pendingSeq===0 && queue.length===0 && !document.querySelector('#control').hidden"),"unmatched release is acknowledged");
 await execute("const c=document.querySelector('#screen');c.focus({preventScroll:true});c.dispatchEvent(new KeyboardEvent('keydown',{key:'Shift',code:'ShiftLeft'}));");
 await eventually(()=>execute("return heldKeys.size===1 && pendingSeq===0 && queue.length===0"),"shift down acknowledged");
 // Headless Chrome has no foreground window in this fixture; explicitly
 // deliver the window blur that an OS shortcut generates.
 await execute("window.dispatchEvent(new FocusEvent('blur'))");
 await eventually(()=>execute("return heldKeys.size===0 && pendingSeq===0 && queue.length===0 && !document.querySelector('#control').hidden"),"focus loss releases forwarded key");
 assert.equal(await execute("return document.querySelector('#text').type"),"text");
 await execute("document.querySelector('#hide-text').click()");
 assert.equal(await execute("return document.querySelector('#text').type"),"password");
 await execute("document.querySelector('#hide-text').click();document.querySelector('#text').focus()");
 assert.equal(await execute("return document.querySelector('#text').type"),"text");
 const ime=(text,selectionStart,selectionEnd)=>driver("/session/"+ownerSession+"/goog/cdp/execute",{cmd:"Input.imeSetComposition",params:{text,selectionStart,selectionEnd}});
 await ime("he",2,2);
 assert.equal(await execute("return document.querySelector('#type').disabled"),true,"composition must not be sent");
 const beforeSeq=await execute("return seq");
 await execute("document.querySelector('#type').click()");
 assert.equal(await execute("return seq"),beforeSeq);
 await driver("/session/"+ownerSession+"/goog/cdp/execute",{cmd:"Input.insertText",params:{text:"合成接管"}});
 await eventually(()=>execute("return !document.querySelector('#type').disabled && document.querySelector('#text').value==='合成接管'"),"committed IME text");
 await execute("document.querySelector('#type').click()");
 await eventually(()=>execute("return pendingSeq===0 && queue.length===0"),"input acknowledgement");
 assert.equal(await execute("return seq"),beforeSeq+1,"one committed text send");
 assert.equal(await execute("return document.querySelector('#text').value"),"");
 console.log("PORTAL_IME_PASS",JSON.stringify({composition:true,oneSend:true,cleared:true,optionalMask:true}));
 const point=async(x,y)=>execute("const c=document.querySelector('#screen'),r=c.getBoundingClientRect();const y=r.top+r.height*arguments[1];if(y<0||y>=innerHeight)window.scrollBy(0,y-innerHeight/2);const p=c.getBoundingClientRect();return {x:Math.round(p.left+p.width*arguments[0]),y:Math.round(p.top+p.height*arguments[1])}",[x,y]);
 const waitInput=()=>eventually(()=>execute("return frameReady && pendingSeq===0 && queue.length===0"),"input drained");
 const pointer=async(type,x,y,endX=x,endY=y)=>{
   const start=await point(x,y),end=await point(endX,endY);
   const actions=[{type:"pointerMove",duration:0,origin:"viewport",...start},{type:"pointerDown",button:0},
      {type:"pointerMove",duration:320,origin:"viewport",...end},{type:"pointerUp",button:0}];
   await driver("/session/"+ownerSession+"/actions",{actions:[{type:"pointer",id:type,parameters:{pointerType:type},actions}]});
   await waitInput();
 };
 await pointer("mouse",0.25,0.25);
 await pointer("touch",0.75,0.25);
 await pointer("mouse",0.5,0.5,0.65,0.5);
 const wheel=await point(0.35,0.6);
 await driver("/session/"+ownerSession+"/actions",{actions:[{type:"wheel",id:"wheel",actions:[{type:"scroll",duration:100,origin:"viewport",...wheel,deltaX:0,deltaY:350}]}]});
 await waitInput();
 await execute("document.querySelector('#return').click()");
 await eventually(()=>execute("return document.querySelector('#status').textContent.includes('Control returned')"),"explicit handback");
 const checked=await readback("() => ({text:document.querySelector('#target').value,mouse:document.querySelector('#button').dataset.clicked==='1',touch:document.querySelector('#touch').dataset.clicked==='1',drag:Number(document.querySelector('#drag').dataset.distance)>50,capturedDrag:Number(document.querySelector('#drag').dataset.capturedDistance)>50,scroll:scrollY>0})");
 const value=JSON.parse(checked.content[0].text.split("\n").find(line=>line.startsWith("{")));
 assert.deepEqual(value,{text:"合成接管",mouse:true,touch:true,drag:true,capturedDrag:true,scroll:true});
 console.log("PORTAL_INTERACTIONS_PASS",JSON.stringify(value));
 // Disconnect the Owner without explicit handback: the old MCP instance must
 // become unavailable, not replay input or silently continue on uncertainty.
 await driver("/session/"+ownerSession+"/url",{url:"about:blank"});
 await driver("/session/"+ownerSession+"/url",{url:endpoint+"/browser-handoff#device="+device});
 await eventually(()=>execute("return !document.querySelector('#devices').hidden && document.querySelector('#device-list button')!==null"),"second Owner discovery");
 await execute("document.querySelector('#device-list button').click()");
 await eventually(()=>execute("return frameReady && !document.querySelector('#control').hidden"),"second handoff");
 await execute("ws.close(1000,'fixture disconnect')");
 await eventually(()=>execute("return document.querySelector('#control').hidden"),"disconnected Owner");
 const deniedOld=parsed(await tool("builtin_mcp_call",{device_id:device,operation_id:randomUUID(),mcp_id:"chrome_devtools",instance_id,name:"list_pages",arguments:{}}));
 assert.equal(deniedOld.status,"unavailable");
 const rediscovered=await eventually(async()=>{
   const operation_id=randomUUID(),start=parsed(await tool("builtin_mcp_discover",{device_id:device,operation_id,mcp_id:"chrome_devtools"}));
   if(start.status==="unavailable")return null;
   assert.equal((await receipt(operation_id)).status,"completed");
   return parsed(await tool("builtin_mcp_result",{device_id:device,operation_id}));
 },"explicit rediscovery",20000);
 assert.notEqual(rediscovered.instance_id,instance_id);


 console.log("PORTAL_E2E_PASS",JSON.stringify({realWorker:true,signedSession:true,realOwnerChrome:true,jpegRendered:true,mcpFence:true,unicodeReadback:true,mouse:true,touch:true,drag:true,capturedDrag:true,scroll:true,disconnectFence:true,rediscovery:true,handback:true,syntheticIdentity:true}));
 }
 }
} catch(e) {
 console.error("PROBE_FAIL",e.message);
 for(const [k,v] of logs)console.error(k,v.replaceAll(token,"[fixture-token]"));
 process.exitCode=1;
} finally {
 if(ownerSession)try{await fetch(driverUrl+"/session/"+ownerSession,{method:"DELETE",signal:AbortSignal.timeout(5000)});}catch{}
 for(const child of children.reverse())await stop(child);
 rmSync(tempRoot,{recursive:true,force:true});
}
