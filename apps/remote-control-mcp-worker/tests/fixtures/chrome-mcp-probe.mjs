// Opt-in real RCA/Chrome MCP experiment; no production endpoints, credentials or tools.
// Run on a disposable ordinary-user Linux Session; requires local Wrangler, Rust and Chrome.
import assert from "node:assert/strict";
import {generateKeyPairSync,randomBytes,randomUUID,createHash,sign} from "node:crypto";
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from "node:fs";
import {spawn,execFileSync} from "node:child_process";
import {createServer} from "node:http";
import {dirname,resolve} from "node:path";
import {fileURLToPath} from "node:url";
const fixtures=dirname(fileURLToPath(import.meta.url));
const wd=resolve(fixtures,"../..");
const native=wd+"/agent/native-rust/target/debug";
assert.notEqual(process.getuid(),0);
assert.equal(process.argv[2],"--isolated-local-test");
const root=mkdtempSync("/tmp/rca-rust-probe-1079-"), home=root+"/browser";
mkdirSync(home,{mode:0o700});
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
  worker=spawn(wd+"/node_modules/.bin/wrangler",["dev","--local","--ip","127.0.0.1","--port","8777","--config",fixtures+"/chrome-mcp-probe-wrangler.json","--persist-to",root+"/sqlite","--var","MCP_ACCESS_TOKEN:"+token],{cwd:wd,env:{PATH:process.env.PATH,HOME:root,WRANGLER_SEND_METRICS:"false",CI:"1"},stdio:["ignore","pipe","pipe"],detached:true});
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
  agent=spawn(native+"/rca-native-nonprod",["--local-managed",device,root],{env:{PATH:process.env.PATH,HOME:root,RCA_NATIVE_SUPERVISOR_BIN:wd+"/agent/.build/session-supervisor"},stdio:["ignore","pipe","pipe"],detached:true});
  let agentLog="";for(const s of [agent.stdout,agent.stderr])s.on("data",b=>{agentLog=(agentLog+b.toString()).slice(-1000);});
  let online=false;
  for(let i=0;i<100;i++){const r=await tool("list_devices",{});if(r.some(x=>x.device_id===device&&x.status==="online")){online=true;break;}if(agent.exitCode!==null)break;await delay(250);}
  assert.ok(online,"signed Agent unavailable: "+agentLog);
  // The fixed command is test setup, never derived from a public MCP request.
  const quote=s=>"'"+s.replaceAll("'","'\\''")+"'";
  const command="RCA_PROBE_HOME="+quote(home)+" timeout --foreground --signal=TERM --kill-after=5s 180s "+quote(native+"/examples/chrome_devtools_mcp_bridge");
  const start=await tool("run_command",{device_id:device,operation_id:op(),command,timeout_ms:0});
  assert.equal(start.status,"running");
  const session=start.session_id;
  let offset=0,buffer="",pages=0;
  async function nextFrame(){
    const deadline=Date.now()+60_000;
    while(Date.now()<deadline){
      const nl=buffer.indexOf("\n");
      if(nl>=0){const line=buffer.slice(0,nl);buffer=buffer.slice(nl+1);return JSON.parse(line);}
      const page=await tool("read_session_output",{device_id:device,session_id:session,offset,length:24000});
      assert.equal(page.truncated,false,"managed cumulative result budget exhausted");
      assert.equal(page.offset,offset);
      if(page.output){buffer+=page.output;offset=page.next_offset;pages++;continue;}
      assert.equal(page.eof,false,"MCP fixture ended before complete result");
      await delay(150);
    }
    throw Error("bounded MCP result wait expired; outcome unknown");
  }
  const catalog=await nextFrame();assert.equal(catalog.ready,true);
  assert.equal(catalog.serverInfo.name,"chrome_devtools");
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
  let busy=false,uncertain=false;
  const completed=new Map();
  async function invoke(target,id,name,args){
    if(target!==device||typeof id!=="string"||!id||!byName.has(name)||!args||typeof args!=="object"||Array.isArray(args))return textResult({status:"rejected",not_dispatched:true},true);
    if(busy||uncertain)return textResult({status:uncertain?"unknown":"busy",not_dispatched:true},true);
    const input=JSON.stringify({id,name,arguments:args})+"\n";
    if(Buffer.byteLength(input)>8192)return textResult({status:"argument_too_large",not_dispatched:true},true);
    busy=true;
    try{
      // Same ID is still submitted to the existing durable admission gate;
      // it will return its existing receipt instead of writing stdin twice.
      const admission=await tool("send_input",{device_id:device,operation_id:id,session_id:session,input});
      if(admission.status==="conflict")return textResult({status:"conflict"},true);
      if(admission.status!=="completed"){
        uncertain=true;return textResult({status:"unknown",operation_id:id},true);
      }
      if(completed.has(id))return completed.get(id);
      const frame=await nextFrame();
      assert.equal(frame.id,id,"unexpected tool result identity");
      const result=frame.result??textResult(frame,true);
      if(frame.outcome==="unknown")uncertain=true;
      completed.set(id,result);
      return result;
    }catch{
      uncertain=true;return textResult({status:"unknown",operation_id:id},true);
    }finally{busy=false;}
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
  const receipt=await tool("get_operation_status",{device_id:device,operation_id:shotOp});assert.equal(receipt.status,"completed");
  console.log(JSON.stringify({official:catalog.serverInfo,toolCount:catalog.tools.length,fixedToolCount:fixedListed.length,nativeToolCount:nativeListed.length,required:schema.required,pngBytes:png.length,base64Chars:image.data.length,sha256:sha,pages,retainedBytes:offset,nativeContentTypes:shot2.content.map(c=>c.type),searchStructuredContent:true,upstreamStructuredContent:Object.hasOwn(shot2,"structuredContent"),persistentBrowser:true,wrongDeviceDenied:true,sameIdReused:true,changedIntentConflict:true,receipt:receipt.status}));
  const rows=execFileSync("ps",["-eo","pid,ppid,pgid,sid,comm,args"],{encoding:"utf8"}).split("\n").filter(l=>l.includes(root)||l.includes(native+"/examples/chrome_devtools_mcp_bridge")).filter(l=>!l.includes("ps -eo")&&!l.includes("chrome-mcp-probe.mjs"));
  console.log("OWNED_PROCESS_GROUPS",rows.map(l=>l.trim().split(/\s+/).slice(0,5).join(" ")));
  const revokeStarted=Date.now();const rev=await tool("revoke_device",{device_id:device});assert.equal(rev.status,"revoked");
  console.log("REVOKE_RESULT",JSON.stringify({cleanup:rev.process_cleanup,elapsedMs:Date.now()-revokeStarted}));
  const rejected=await tool("send_input",{device_id:device,operation_id:op(),session_id:session,input:"not-dispatched\n"});
  assert.equal(rejected.status,"offline");assert.equal(rejected.not_dispatched,true);
  console.log("POST_REVOKE_DENIAL_PASS");
  assert.equal(rev.process_cleanup,"confirmed", "live MCP cleanup not confirmed");
  console.log("LIVE_MCP_REVOKE_AND_CLEANUP_CONFIRMED");
  device=undefined;
}finally{
  if(server)await new Promise(res=>server.close(res));
  if(device)try{await tool("revoke_device",{device_id:device})}catch{}
  await stop(agent);await stop(worker);rmSync(root,{recursive:true,force:true});
  console.log("LOCAL_FIXTURE_REMOVED");
}
