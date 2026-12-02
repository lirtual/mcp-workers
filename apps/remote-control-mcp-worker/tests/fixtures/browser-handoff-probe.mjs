// Real signed RCA + local SQLite DO + two isolated Chrome processes.
// Only Clerk and Workflow authority are synthetic. No production endpoint.
import assert from "node:assert/strict";
import {generateKeyPairSync,randomBytes,randomUUID,sign} from "node:crypto";
import {mkdtempSync,writeFileSync,rmSync} from "node:fs";
import {spawn} from "node:child_process";
import {createServer} from "node:http";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
assert.equal(process.argv[2],"--isolated-local-test");
assert.notEqual(process.getuid(),0);
const pressure=process.argv.includes("--pressure");
const dir=dirname(fileURLToPath(import.meta.url)),wd=resolve(dir,"../..");
const root=mkdtempSync("/tmp/rca-rust-probe-handoff-"),endpoint="http://127.0.0.1:8777";
const token=randomBytes(32).toString("hex"),attempt="11111111-1111-4111-8111-111111111111";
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
 const worker=launch("worker",wd+"/node_modules/.bin/wrangler",["dev","--local","--ip","127.0.0.1","--port","8777","--config",dir+"/browser-handoff-probe-wrangler.json","--persist-to",root+"/sqlite","--var","MCP_ACCESS_TOKEN:"+token,"--var","FIXTURE_EXPIRES:"+String(Date.now()+600000)],{PATH:process.env.PATH,HOME:root,WRANGLER_SEND_METRICS:"false",CI:"1"});
 await eventually(async()=>{if(worker.exitCode!==null)throw Error("Worker exited");return (await fetch(endpoint+"/browser-handoff")).ok;},"local Worker");
 const {publicKey,privateKey}=generateKeyPairSync("ed25519");
 const pub=publicKey.export({format:"der",type:"spki"}).toString("base64"),nonce=randomBytes(18).toString("base64url");
 writeFileSync(root+"/gate0-test-key.pem",privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
 const proof=sign(null,Buffer.from("remote-control:github-session-enrollment:v1:"+[attempt,123,1,"ubuntu",pub,nonce].join(":")),privateKey).toString("base64");
 const registration=await post(endpoint+"/agent/pair/start",{kind:"github_session",attempt_id:attempt,oidc_jwt:"synthetic-local-enrollment-token-only",public_key:pub,nonce,proof},false);
 device=registration.device_id;assert.ok(device);
 launch("agent",wd+"/agent/native-rust/target/debug/rca-native-nonprod",["--local-session-browser",device,root],{PATH:process.env.PATH,HOME:root,RCA_NATIVE_SUPERVISOR_BIN:wd+"/agent/.build/session-supervisor"});
 await eventually(async()=>{const d=await post(endpoint+"/browser-handoff/devices",{});return d.devices.some(x=>x.device_id===device);},"signed Session capability");
 const catalog=parsed(await builtin("builtin_mcp_discover",{}));assert.ok(catalog.instance_id);
 const instance_id=catalog.instance_id;
 const call=(name,arguments_)=>builtin("builtin_mcp_call",{instance_id,name,arguments:arguments_});
 const pageUrl=endpoint+"/fixture/site";
 const result=await call("new_page",{url:pageUrl});
 const rows=result.content?.flatMap(item=>(item.text??"").split("\n"))??[];
 const line=rows.find(line=>line.includes(pageUrl)&&/^\d+: /.test(line));
 const pageId=result.structuredContent?.pages?.find(p=>p.url===pageUrl)?.id??(line?Number(line.split(": ")[0]):null);
 assert.ok(Number.isSafeInteger(pageId),JSON.stringify(result));
 const readback=fn=>call("evaluate_script",{pageId,function:fn});
 await readback("() => { document.querySelector('#target').focus(); return document.title }");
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
 await execute("const t=document.querySelector('#tabs');const o=[...t.options].find(o=>o.textContent.includes('Owner fixture'));if(o&&t.value!==o.value){t.value=o.value;t.dispatchEvent(new Event('change'));}return true;");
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
 await execute("document.querySelector('#text').value='合成接管';document.querySelector('#type').click()");
 await eventually(()=>execute("return pendingSeq===0 && queue.length===0"),"input acknowledgement");
 const point=async(x,y)=>execute("const r=document.querySelector('#screen').getBoundingClientRect();return {x:Math.round(r.left+r.width*arguments[0]),y:Math.round(r.top+r.height*arguments[1])}",[x,y]);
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
} catch(e) {
 console.error("PROBE_FAIL",e.message);
 for(const [k,v] of logs)console.error(k,v.replaceAll(token,"[fixture-token]"));
 process.exitCode=1;
} finally {
 if(ownerSession)try{await fetch(driverUrl+"/session/"+ownerSession,{method:"DELETE",signal:AbortSignal.timeout(5000)});}catch{}
 for(const child of children.reverse())await stop(child);
 rmSync(root,{recursive:true,force:true});
}
