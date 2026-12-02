// Opt-in real RCA/Chrome MCP experiment; no production endpoints, credentials or tools.
// Run on a disposable ordinary-user Linux Session; requires local Wrangler, Rust and Chrome.
import assert from "node:assert/strict";
import { readBuiltinResult } from "../../src/builtin-mcp.ts";
import { sessionTranscript } from "../../src/session.ts";
import { protocolLimits,mcpResultBytes } from "../../src/protocol-limits.ts";
import {generateKeyPairSync,randomBytes,randomUUID,createHash,sign} from "node:crypto";
import {existsSync,mkdtempSync,mkdirSync,writeFileSync,readFileSync,rmSync} from "node:fs";
import {spawn,execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const fixtures=dirname(fileURLToPath(import.meta.url));
const wd=resolve(fixtures,"../..");
const native=wd+"/agent/native-rust/target/debug";
const matrixOnly=process.argv.includes("--matrix-only");
const wirePressure=process.argv.includes("--wire-pressure");
const workerRoot=matrixOnly?resolve(process.env.RCA_MATRIX_WORKER_ROOT):wd;
const agentPath=matrixOnly?resolve(process.env.RCA_MATRIX_AGENT_BINARY):native+"/rca-native-nonprod";
const supervisorPath=matrixOnly?resolve(process.env.RCA_MATRIX_SUPERVISOR):wd+"/agent/.build/session-supervisor";
const expectedWire=matrixOnly?process.env.RCA_MATRIX_EXPECTED_WIRE:"bounded";
assert.ok(["legacy","bounded"].includes(expectedWire));
assert.notEqual(process.getuid(),0);
assert.equal(process.argv[2],"--isolated-local-test");
const root=mkdtempSync("/tmp/rca-rust-probe-1079-");
const token=randomBytes(32).toString("hex"), endpoint="http://127.0.0.1:8777";
const delay=ms=>new Promise(r=>setTimeout(r,ms));
const {publicKey,privateKey}=generateKeyPairSync("ed25519");
const pub=publicKey.export({format:"der",type:"spki"}).toString("base64");
writeFileSync(root+"/gate0-test-key.pem",privateKey.export({format:"pem",type:"pkcs8"}),{mode:0o600});
let agent,worker,device,server;
async function stop(child){
  if(!child||child.exitCode!==null||child.signalCode!==null)return;
  try{process.kill(-child.pid,"SIGTERM")}catch{}
  for(let i=0;i<50&&child.exitCode===null&&child.signalCode===null;i++)await delay(100);
  if(child.exitCode===null&&child.signalCode===null){
    try{process.kill(-child.pid,"SIGKILL")}catch{}
    for(let i=0;i<20&&child.exitCode===null&&child.signalCode===null;i++)await delay(100);
  }
  assert.ok(child.exitCode!==null||child.signalCode!==null,"owned test process not reaped");
}
async function request(url,body,auth=true){
  const res=await fetch(url,{method:"POST",headers:{"content-type":"application/json",...(auth?{authorization:"Bearer "+token}:{})},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)});
  return {status:res.status,body:await res.json()};
}
const rpc=(url,method,params,auth=true)=>request(url,{jsonrpc:"2.0",id:1,method,params},auth);
async function tool(name,args){
  const r=await rpc(endpoint+"/mcp","tools/call",{name,arguments:args});
  assert.equal(r.status,200);
  assert.notEqual(r.body.result?.isError,true,JSON.stringify(r.body).slice(0,250));
  return JSON.parse(r.body.result.content[0].text);
}
const textResult=(value,isError=false)=>({content:[{type:"text",text:JSON.stringify(value)}],isError});
const op=()=>randomUUID();
try{
  // Refuse an occupied port instead of accidentally using somebody else's Worker.
  const reservation=createServer();
  await new Promise((res,rej)=>{reservation.once("error",rej);reservation.listen(8777,"127.0.0.1",res);});
  await new Promise(res=>reservation.close(res));
  worker=spawn(workerRoot+"/node_modules/.bin/wrangler",["dev","--local","--ip","127.0.0.1","--port","8777","--config",workerRoot+"/tests/fixtures/chrome-mcp-probe-wrangler.json","--persist-to",root+"/sqlite","--var","MCP_ACCESS_TOKEN:"+token],{cwd:workerRoot,env:{PATH:process.env.PATH,HOME:root,WRANGLER_SEND_METRICS:"false",CI:"1"},stdio:["ignore","pipe","pipe"],detached:true});
  let workerLog="";
  for(const s of [worker.stdout,worker.stderr])s.on("data",b=>{workerLog=(workerLog+b.toString()).slice(-4000);});
  let ready=false;
  for(let i=0;i<80;i++){if(worker.exitCode!==null)break;try{if((await rpc(endpoint+"/mcp","tools/list",{})).status===200){ready=true;break;}}catch{}await delay(250);}
  if(!ready)throw Error("local Worker unavailable "+workerLog.replaceAll(token,"[test-token]"));
  assert.equal((await rpc(endpoint+"/mcp","tools/list",{},false)).status,401);
  const name="rca-1079-local",issued=Date.now(),verifier=randomBytes(32).toString("hex");
  const proof=sign(null,Buffer.from("remote-control:v2:pending:"+verifier+":"+pub+":"+name+":"+issued+":temporary:single-code-v1"),privateKey).toString("base64");
  const reg=await request(endpoint+"/agent/pair/start",{name,public_key:pub,code_verifier:verifier,proof,issued_at:issued,grant_type:"temporary",pairing_protocol:"single-code-v1"},false);
  assert.equal(reg.status,202,JSON.stringify(reg.body));
  const lookup=await request(endpoint+"/fixture/lookup",{verifier});assert.equal(lookup.status,200);
  const approved=await request(endpoint+"/fixture/approve",{pairing_id:lookup.body.pairing_id,expected_fingerprint:lookup.body.fingerprint,expected_grant_type:"temporary"});
  assert.equal(approved.status,200,JSON.stringify(approved.body));device=approved.body.device_id;
  if(wirePressure){
    // Real signed socket and SQLite DO, synthetic retained payloads only.
    // The official MCP upstream limit is lower than the retained result budget.
    const challenge=await request(endpoint+"/agent/session/challenge",{device_id:device},false);
    assert.equal(challenge.status,200);
    const nonce=challenge.body.nonce;
    const proof=sign(null,Buffer.from(sessionTranscript(device,nonce,pub)),privateKey).toString("base64url");
    const ws=new WebSocket("ws://127.0.0.1:8777/agent/connect/"+device,["rc-v2","rcv2."+nonce+"."+proof]);
    const closed=new Promise(resolve=>ws.addEventListener("close",e=>resolve(e.code),{once:true}));
    await new Promise((resolve,reject)=>{ws.addEventListener("open",resolve,{once:true});ws.addEventListener("error",reject,{once:true});});
    const ready=new Promise(resolve=>ws.addEventListener("message",e=>{if(e.data==="rc-v2:wire-ok")resolve();}));
    ws.send(JSON.stringify({kind:"device_info",hostname:"fixture",os:"linux",os_version:"test",arch:"x64",environment:"native",agent_version:"v0.1.74",capabilities:["read","shell"],builtin_mcp_protocol:"curated-managed",wire_protocol:"bounded"}));
    const bounded=(promise,label,ms=10000)=>new Promise((resolve,reject)=>{
      const timer=setTimeout(()=>reject(Error(label+" deadline")),ms);
      Promise.race([promise,closed.then(code=>{throw Error(label+" socket closed "+code);})]).then(
        value=>{clearTimeout(timer);resolve(value);},error=>{clearTimeout(timer);reject(error);});
    });
    await bounded(ready,"wire negotiation");
    const incoming=[],waiters=[];
    ws.addEventListener("message",e=>{
      if(typeof e.data!=="string"||!e.data.startsWith("{"))return;
      const msg=JSON.parse(e.data);
      if(msg.kind!=="read"||msg.tool!=="mcp_result")return;
      if(waiters.length)waiters.shift()(msg);else incoming.push(msg);
    });
    const receive=()=>bounded(incoming.length?Promise.resolve(incoming.shift()):new Promise(resolve=>waiters.push(resolve)),"actual read dispatch");
    const read=id=>rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id:id}});
    const response=(msg,n,boundary=false)=>{
      const body={kind:"read_result",request_id:msg.request_id,status:"completed",result:{operation_id:msg.arguments.operation_id,status:"available",result:{content:[{type:"text",text:""}]}}};
      const target=boundary?n:Buffer.byteLength(JSON.stringify(body))+n-Buffer.byteLength(JSON.stringify(body.result.result));
      const overhead=Buffer.byteLength(JSON.stringify(body));
      const room=target-overhead;
      body.result.result.content[0].text="中".repeat(Math.floor(room/3))+"x".repeat(room%3);
      const wire=JSON.stringify(body);assert.equal(Buffer.byteLength(wire),target);
      return {wire,expected:body.result.result};
    };
    let samples;
    try{
      const sampleWorker=()=>{
        const lines=execFileSync("ps",["-s",String(worker.pid),"-o","pid=,comm=,rss="],{encoding:"utf8"}).trim().split("\n");
        let rssKiB=0,cpuTicks=0,processes=0;
        for(const line of lines){
          const [pid,comm,rss]=line.trim().split(/\s+/);
          if(comm!=="workerd")continue;
          try{
            const fields=readFileSync("/proc/"+pid+"/stat","utf8").split(") ").at(-1).split(" ");
            rssKiB+=Number(rss);cpuTicks+=Number(fields[11])+Number(fields[12]);processes++;
          }catch{}
        }
        return {rssKiB,cpuTicks,processes};
      };
      const baseline=sampleWorker();assert.ok(baseline.processes>0);
      let peakRssKiB=baseline.rssKiB;
      samples=setInterval(()=>{const s=sampleWorker();peakRssKiB=Math.max(peakRssKiB,s.rssKiB);},25);
      const ids=Array.from({length:4},op),startedAt=Date.now();
      const requests=ids.map(read);
      const messages=await Promise.all(ids.map(receive));
      const sizes=[];
      const expected=new Map();
      for(const msg of messages){
        assert.ok(ids.includes(msg.arguments.operation_id));
        assert.equal(Object.hasOwn(msg.arguments,"offset"),false);
        const payload=response(msg,mcpResultBytes-1);
        sizes.push(Buffer.byteLength(payload.wire));
        expected.set(msg.arguments.operation_id,payload.expected);
        ws.send(payload.wire);
      }
      let actual;
      try{actual=await Promise.all(requests);}finally{clearInterval(samples);}
      const endSample=sampleWorker();
      peakRssKiB=Math.max(peakRssKiB,endSample.rssKiB);
      const tickHz=Number(execFileSync("getconf",["CLK_TCK"],{encoding:"utf8"}));
      console.log("LOCAL_WORKER_RESOURCE_SAMPLE",JSON.stringify({processes:baseline.processes,baselineRssKiB:baseline.rssKiB,peakRssKiB,deltaRssKiB:peakRssKiB-baseline.rssKiB,cpuMs:(endSample.cpuTicks-baseline.cpuTicks)*1000/tickHz,scope:"aggregate local workerd RSS, not production isolate heap"}));
      actual.forEach((r,i)=>{assert.equal(r.status,200);assert.deepEqual(r.body.result,expected.get(ids[i]));});
      console.log("REAL_RETAINED_PRESSURE_PASS",JSON.stringify({wireBytes:sizes,totalBytes:sizes.reduce((a,b)=>a+b,0),elapsedMs:Date.now()-startedAt}));
      // Exactly 5 MiB is inside transport capacity, but above the semantic
      // retained result budget; reject without delivering a truncated result.
      const exactRead=read(op()),exactRequest=await receive();
      ws.send(response(exactRequest,protocolLimits.messageBytes,true).wire);
      const exact=await exactRead;
      assert.equal(exact.body.result.isError,true);
      assert.equal(JSON.parse(exact.body.result.content[0].text).status,"result_unavailable");
      assert.equal(ws.readyState,WebSocket.OPEN);
      const aboveRead=read(op()),aboveRequest=await receive();
      ws.send(response(aboveRequest,protocolLimits.messageBytes+1,true).wire);
      assert.equal(await closed,1009);
      const above=await aboveRead;assert.equal(above.body.result.isError,true);
      console.log("REAL_WIRE_BOUNDARY_PASS",JSON.stringify({exactBytes:protocolLimits.messageBytes,aboveBytes:protocolLimits.messageBytes+1,semanticRejection:true,oversizeClose:1009}));
    }finally{clearInterval(samples);if(ws.readyState===WebSocket.OPEN)ws.close();}
  }else{
  agent=spawn(agentPath,["--local-builtin-mcp",device,root],{env:{PATH:process.env.PATH,HOME:root,RCA_NATIVE_SUPERVISOR_BIN:supervisorPath},stdio:["ignore","pipe","pipe"],detached:true});
  let agentLog="";for(const s of [agent.stdout,agent.stderr])s.on("data",b=>{agentLog=(agentLog+b.toString()).slice(-1000);});
  let online=false;
  for(let i=0;i<100;i++){const r=await tool("list_devices",{});if(r.some(x=>x.device_id===device&&x.status==="online")){online=true;break;}if(agent.exitCode!==null)break;await delay(250);}
  assert.ok(online,"signed Agent unavailable: "+agentLog);
  const mcp_id="chrome_devtools";
  async function internal(kind,tool,arguments_,operation_id){
    const body={device_id:device,tool,arguments:arguments_,...(kind==="operation"?{operation_id}:{})};
    return request(endpoint+"/fixture/"+kind,body);
  }
  async function wait(id){
    const deadline=Date.now()+180_000;
    while(Date.now()<deadline){
      const receipt=await tool("get_operation_status",{device_id:device,operation_id:id});
      if(!["running","admitted"].includes(receipt.status))return receipt;
      await delay(100);
    }
    return {operation_id:id,status:"timeout_unknown"};
  }
  let pages=0,retainedBytes=0;
  async function payload(id){
    const before=pages;
    const recovered=await readBuiltinResult(async offset=>{
      const r=await internal("read","mcp_result",{operation_id:id,offset});
      assert.equal(r.status,200);
      const page=r.body.result??JSON.parse(r.body.text);
      pages++;
      assert.equal(Object.hasOwn(page,"result"),expectedWire==="bounded","actual signed connection result transport differs");
      retainedBytes+=page.result?Buffer.byteLength(JSON.stringify(page.result)):page.next_offset-offset;
      return page;
    },id);
    assert.equal(recovered.status,"available");
    if(expectedWire==="bounded")assert.equal(pages-before,1,"negotiated retained result must be fetched exactly once");
    return recovered.result;
  }
  const startArgs={mcp_id};
  // First valid start requires no independent local authorization record.
  assert.equal(existsSync(root+"/builtin-mcp"),false);
  const started=await internal("operation","mcp_start",startArgs,op());
  assert.equal(started.status,200);
  const start=await wait(started.body.operation_id);
  assert.equal(start.status,"completed",JSON.stringify(start));
  const catalog=await payload(start.operation_id);
  assert.equal(catalog.serverInfo.name,"chrome_devtools");
  const instance_id=catalog.instance_id;
  // Exercise the actual authenticated production entrypoint, not the two
  // experiment adapters or fixture-only DO routing.
  const publicStart=op();
  const publicAdmission=await tool("builtin_mcp_discover",{device_id:device,operation_id:publicStart,mcp_id});
  assert.equal(publicAdmission.status,"running");
  assert.equal((await wait(publicStart)).status,"completed");
  const publicCatalog=await rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id:publicStart}});
  assert.equal(publicCatalog.body.result.structuredContent.instance_id,instance_id);
  assert.deepEqual(publicCatalog.body.result.structuredContent.tools,catalog.tools);
  const publicCall=op();
  assert.equal((await tool("builtin_mcp_call",{device_id:device,operation_id:publicCall,mcp_id,instance_id,name:"list_pages",arguments:{}})).status,"running");
  assert.equal((await wait(publicCall)).status,"completed");
  const publicPages=await rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id:publicCall}});
  assert.notEqual(publicPages.body.result.isError,true);
  assert.ok(publicPages.body.result.content.length>0);
  console.log("PUBLIC_RCA_PASS",JSON.stringify({tools:catalog.tools.length,discovery:true,call:true,nativeResult:true}));
  if(matrixOnly){
    const id=op(), marker="mixed-wire-"+"x".repeat(180000);
    const admitted=await tool("builtin_mcp_call",{device_id:device,operation_id:id,mcp_id,instance_id,
      name:"evaluate_script",arguments:{pageId:1,function:"() => 'mixed-wire-'+'x'.repeat(180000)"}});
    assert.equal(admitted.status,"running");
    assert.equal((await wait(id)).status,"completed");
    const before=pages, large=await payload(id), pageCount=pages-before;
    assert.ok(large.content.some(c=>c.type==="text"&&c.text.includes(marker)));
    assert.ok(pageCount>=(expectedWire==="legacy"?2:1));
    const publicResult=await rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id:id}});
    assert.equal(publicResult.status,200);
    assert.deepEqual(publicResult.body.result,large);
    console.log("REAL_MIXED_WIRE_PASS",JSON.stringify({wire:expectedWire,pages:pageCount,bytes:Buffer.byteLength(JSON.stringify(large)),catalog:catalog.tools.length,publicReadback:true}));
  }else{


  const byName=new Map(catalog.tools.map(t=>[t.name,t]));
  assert.equal(byName.size,catalog.tools.length);
  const routeProperties={device_id:{type:"string",description:"Exact isolated device ID"},operation_id:{type:"string",description:"Stable operation ID"}};
  const fixed=[
    {name:"chrome_devtools_search",description:"Find current official Chrome DevTools tool definitions for this device.",inputSchema:{type:"object",properties:{device_id:routeProperties.device_id,query:{type:"string"}},required:["device_id","query"],additionalProperties:false}},
    {name:"chrome_devtools_call",description:"Call an exact tool from the current Chrome DevTools catalog. Use its inputSchema.",inputSchema:{type:"object",properties:{...routeProperties,name:{type:"string"},arguments:{type:"object"}},required:["device_id","operation_id","name","arguments"],additionalProperties:false}}
  ];
  const nativeTools=catalog.tools.map(t=>{
    const s=t.inputSchema;
    assert.equal(s.type,"object");
    assert.ok(!Object.hasOwn(s.properties??{},"device_id")&&!Object.hasOwn(s.properties??{},"operation_id"));
    return {...t,name:"chrome_devtools_"+t.name,inputSchema:{...s,properties:{...s.properties,...routeProperties},required:[...s.required??[],"device_id","operation_id"]}};
  });
  async function invoke(target,id,name,args){
    if(target!==device||typeof id!=="string"||!id||!byName.has(name)||!args||typeof args!=="object"||Array.isArray(args))return textResult({status:"rejected",not_dispatched:true},true);
    const call=await internal("operation","mcp_call",{mcp_id,instance_id,name,arguments:args},id);
    if(call.status!==200)return textResult({status:"timeout_unknown",operation_id:id},true);
    const admission=call.body;
    if(admission.status==="conflict")return textResult({status:"conflict"},true);
    const settled=["running","admitted"].includes(admission.status)?await wait(id):admission;
    if(!["completed","failed","unknown"].includes(settled.status))return textResult(settled,true);
    try {
      const result=await payload(id);
      if(result.rpc_error)return textResult(result,true);
      return result;
    }catch{return textResult({status:"result_unavailable",operation_id:id,receipt_state:settled.status},true);}
  }
  // Two experiment surfaces, backed by one real Agent/Chrome process. Not a
  // second product Worker; a loopback-only HTTP test client adapter.
  server=createServer(async(req,res)=>{
    res.setHeader("content-type","application/json");
    if(req.method!=="POST"||req.headers.authorization!=="Bearer "+token||!["/fixed/mcp","/native/mcp"].includes(req.url)){
      res.statusCode=401;return res.end(JSON.stringify({error:"unauthorized"}));
    }
    let raw="";
    try{
      for await(const chunk of req){raw+=chunk;if(Buffer.byteLength(raw)>65536)throw Error("request too large");}
      const rpc=JSON.parse(raw),mode=req.url.startsWith("/fixed")?"fixed":"native";
      const reply=result=>res.end(JSON.stringify({jsonrpc:"2.0",id:rpc.id,result}));
      if(rpc.method==="initialize")return reply({protocolVersion:"2025-11-25",capabilities:{tools:{listChanged:false}},serverInfo:{name:"rca-chrome-local-probe",version:"0"}});
      if(rpc.method==="notifications/initialized"){res.statusCode=202;return res.end();}
      if(rpc.method==="tools/list")return reply({tools:mode==="fixed"?fixed:nativeTools});
      if(rpc.method!=="tools/call")return res.end(JSON.stringify({jsonrpc:"2.0",id:rpc.id,error:{code:-32601,message:"Method not found"}}));
      const {name,arguments:args}=rpc.params??{};
      if(!args||typeof args!=="object"||Array.isArray(args))return reply(textResult({status:"invalid_arguments"},true));
      if(mode==="fixed"&&name==="chrome_devtools_search"){
        if(args.device_id!==device||typeof args.query!=="string")return reply(textResult({status:"rejected"},true));
        const tools=catalog.tools.filter(t=>t.name.includes(args.query)||String(t.description??"").includes(args.query));
        const value={serverInfo:catalog.serverInfo,tools};
        return reply({...textResult(value),structuredContent:value});
      }
      if(mode==="fixed"&&name==="chrome_devtools_call")return reply(await invoke(args.device_id,args.operation_id,args.name,args.arguments));
      if(mode==="native"&&typeof name==="string"&&name.startsWith("chrome_devtools_")){
        const {device_id,operation_id,...params}=args;
        return reply(await invoke(device_id,operation_id,name.slice("chrome_devtools_".length),params));
      }
      return reply(textResult({status:"unknown_tool"},true));
    }catch{res.statusCode=400;res.end(JSON.stringify({error:"bad_request"}));}
  });
  await new Promise((res,rej)=>{server.once("error",rej);server.listen(0,"127.0.0.1",res);});
  const url=mode=>"http://127.0.0.1:"+server.address().port+"/"+mode+"/mcp";
  const call=async(mode,name,args)=>{
    const r=await rpc(url(mode),"tools/call",{name,arguments:args});assert.equal(r.status,200);return r.body.result;
  };
  for(const mode of ["fixed","native"]){
    assert.equal((await rpc(url(mode),"initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"fixture",version:"0"}})).body.result.capabilities.tools.listChanged,false);
  }
  const fixedListed=(await rpc(url("fixed"),"tools/list",{})).body.result.tools;
  const nativeListed=(await rpc(url("native"),"tools/list",{})).body.result.tools;
  assert.equal(fixedListed.length,2);assert.equal(nativeListed.length,catalog.tools.length);
  const search=await call("fixed","chrome_devtools_search",{device_id:device,query:"take_screenshot"});
  const schema=search.structuredContent.tools.find(t=>t.name==="take_screenshot").inputSchema;
  assert.deepEqual(schema,byName.get("take_screenshot").inputSchema);
  assert.ok(schema.required.includes("pageId"));
  const bad=await call("fixed","chrome_devtools_call",{device_id:device,operation_id:op(),name:"take_screenshot",arguments:{}});
  assert.equal(bad.isError,true);
  const list=await call("native","chrome_devtools_list_pages",{device_id:device,operation_id:op()});
  assert.notEqual(list.isError,true);assert.match(list.content[0].text,/about:blank/);
  const wrong=await call("native","chrome_devtools_list_pages",{device_id:randomUUID(),operation_id:op()});assert.equal(wrong.isError,true);
  const shotOp=op(),shotArgs={device_id:device,operation_id:shotOp,name:"take_screenshot",arguments:{pageId:1}};
  const shot=await call("fixed","chrome_devtools_call",shotArgs);
  const publicShot=await rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id:shotArgs.operation_id}});
  assert.deepEqual(publicShot.body.result,shot);

  const image=shot.content.find(c=>c.type==="image");assert.equal(image.mimeType,"image/png");assert.ok(image.data.length>65536);
  const png=Buffer.from(image.data,"base64");assert.equal(png.subarray(0,8).toString("hex"),"89504e470d0a1a0a");
  const sha=createHash("sha256").update(png).digest("hex");
  assert.deepEqual(await call("fixed","chrome_devtools_call",shotArgs),shot);
  const conflict=await call("fixed","chrome_devtools_call",{...shotArgs,arguments:{pageId:999}});assert.equal(conflict.isError,true);assert.match(conflict.content[0].text,/conflict/);
  const shot2=await call("native","chrome_devtools_take_screenshot",{device_id:device,operation_id:op(),pageId:1});
  const image2=shot2.content.find(c=>c.type==="image");assert.equal(image2.mimeType,"image/png");assert.equal(createHash("sha256").update(Buffer.from(image2.data,"base64")).digest("hex"),sha);
  // No extra response was produced by the repeated operation ID: the next
  // call's exact response ID and identical image passed the above check.
  const newPage=await call("fixed","chrome_devtools_call",{device_id:device,operation_id:op(),name:"new_page",arguments:{url:"about:blank"}});
  assert.notEqual(newPage.isError,true);
  const after=await call("native","chrome_devtools_list_pages",{device_id:device,operation_id:op()});
  assert.notEqual(after.isError,true);assert.notEqual(after.content[0].text,list.content[0].text);assert.match(after.content[0].text,/2:/);
  // Four retained large native results exercise the actual Worker/DO concurrency budget.
  const pressureIds=[];
  for(let i=0;i<4;i++){
    const id=op();
    const admitted=await tool("builtin_mcp_call",{device_id:device,operation_id:id,mcp_id,instance_id,
      name:"evaluate_script",arguments:{pageId:2,function:"() => 'pressure-"+i+"-' + 'a'.repeat(1400000)"}});
    assert.equal(admitted.status,"running");
    assert.equal((await wait(id)).status,"completed");
    pressureIds.push(id);
  }
  const pressureStarted=Date.now();
  const pressureResults=await Promise.all(pressureIds.map(operation_id=>rpc(endpoint+"/mcp","tools/call",{name:"builtin_mcp_result",arguments:{device_id:device,operation_id}})));
  const sizes=pressureResults.map((r,i)=>{
    assert.equal(r.status,200);
    assert.notEqual(r.body.result.isError,true);
    const text=r.body.result.content.find(c=>c.type==="text")?.text??"";
    assert.ok(text.includes("pressure-"+i+"-"+ "a".repeat(1400000)),"large upstream result missing");
    return Buffer.byteLength(JSON.stringify(r.body.result));
  });
  console.log("CONCURRENT_NATIVE_RESULTS_PASS",JSON.stringify({sizes,elapsedMs:Date.now()-pressureStarted}));
  // The same official tool can save large results into a completed local
  // file. No Chrome-specific file transfer: use the existing RCA read_file.
  const canvas=await call("fixed","chrome_devtools_call",{device_id:device,operation_id:op(),name:"evaluate_script",arguments:{pageId:2,function:"() => { const c=document.createElement('canvas'); c.width=1600; c.height=1200; document.body.style.margin='0'; document.body.replaceChildren(c); const ctx=c.getContext('2d'); const im=ctx.createImageData(c.width,c.height); let x=123456789; for(let i=0;i<im.data.length;i+=4){x^=x<<13;x^=x>>>17;x^=x<<5; im.data[i]=x&255;im.data[i+1]=(x>>>8)&255;im.data[i+2]=(x>>>16)&255;im.data[i+3]=255;}ctx.putImageData(im,0,0);return c.width*c.height; }"}});
  assert.notEqual(canvas.isError,true,JSON.stringify(canvas).slice(0,500));
  const largePath=root+"/large.png";
  const save=await call("fixed","chrome_devtools_call",{device_id:device,operation_id:op(),name:"take_screenshot",arguments:{pageId:2,fullPage:true,filePath:largePath}});
  assert.notEqual(save.isError,true,JSON.stringify(save).slice(0,500));
  const expectedFile=readFileSync(largePath);
  assert.ok(expectedFile.length>2*1024*1024,"representative large screenshot should exceed native upstream frame limit: "+expectedFile.length);
  let byteOffset=0,fileStamp,largePages=0;
  const chunks=[];
  while(byteOffset<expectedFile.length){
    const page=await tool("read_file",{device_id:device,path:largePath,encoding:"base64",offset:byteOffset,length:32768,...(fileStamp?{file_stamp:fileStamp}:{})});
    assert.equal(page.encoding,"base64");assert.equal(page.offset,byteOffset);
    assert.equal(page.total_bytes,expectedFile.length);
    if(fileStamp)assert.equal(page.file_stamp,fileStamp);else fileStamp=page.file_stamp;
    const bytes=Buffer.from(page.data,"base64");
    assert.equal(bytes.length,page.next_offset-byteOffset);assert.ok(bytes.length>0);
    chunks.push(bytes);byteOffset=page.next_offset;largePages++;
    assert.equal(page.eof,byteOffset===expectedFile.length);
  }
  const largeSha=createHash("sha256").update(Buffer.concat(chunks)).digest("hex");
  assert.equal(largeSha,createHash("sha256").update(expectedFile).digest("hex"));
  console.log("LARGE_FILE_PASS",JSON.stringify({bytes:byteOffset,pages:largePages,sha256:largeSha,source:"official screenshot filePath",transport:"existing read_file"}));
  const receipt=await tool("get_operation_status",{device_id:device,operation_id:shotOp});assert.equal(receipt.status,"completed");
  console.log(JSON.stringify({official:catalog.serverInfo,toolCount:catalog.tools.length,fixedToolCount:fixedListed.length,nativeToolCount:nativeListed.length,required:schema.required,pngBytes:png.length,base64Chars:image.data.length,sha256:sha,pages,retainedBytes,nativeContentTypes:shot2.content.map(c=>c.type),searchStructuredContent:true,upstreamStructuredContent:Object.hasOwn(shot2,"structuredContent"),persistentBrowser:true,wrongDeviceDenied:true,sameIdReused:true,changedIntentConflict:true,receipt:receipt.status}));
  const rows=execFileSync("ps",["-eo","pid,ppid,pgid,sid,comm,args"],{encoding:"utf8"}).split("\n").filter(l=>l.includes(root)).filter(l=>!l.includes("ps -eo")&&!l.includes("chrome-mcp-probe.mjs"));
  console.log("OWNED_PROCESS_GROUPS",rows.map(l=>l.trim().split(/\s+/).slice(0,5).join(" ")));
  const revokeStarted=Date.now();const rev=await tool("revoke_device",{device_id:device});assert.equal(rev.status,"revoked");
  console.log("REVOKE_RESULT",JSON.stringify({cleanup:rev.process_cleanup,elapsedMs:Date.now()-revokeStarted}));
  const afterRevoke=await internal("operation","mcp_call",{mcp_id,instance_id,name:"list_pages",arguments:{}},op());
  assert.equal(afterRevoke.status,503);assert.equal(afterRevoke.body.error,"offline");
  console.log("POST_REVOKE_DENIAL_PASS");
  assert.equal(rev.process_cleanup,"confirmed", "live MCP cleanup not confirmed");
  console.log("LIVE_MCP_REVOKE_AND_CLEANUP_CONFIRMED");
  device=undefined;
  }
  }
}finally{
  if(server)await new Promise(res=>server.close(res));
  if(device)try{await tool("revoke_device",{device_id:device})}catch{}
  await stop(agent);await stop(worker);rmSync(root,{recursive:true,force:true});
  console.log("LOCAL_FIXTURE_REMOVED");
}
