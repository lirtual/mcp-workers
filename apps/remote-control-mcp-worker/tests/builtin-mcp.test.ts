import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { callBuiltinTool, BUILTIN_TOOLS, parseBuiltinStart, parseBuiltinCall, parseBuiltinResult, readBuiltinResult } from "../src/builtin-mcp.ts";
import { OwnerCoordinator } from "../src/pairing.ts";

test("curated MCP wire requests cannot specify software or launch commands", () => {
  const instance = randomUUID();
  assert.ok(parseBuiltinStart({ mcp_id: "chrome_devtools" }));
  assert.ok(parseBuiltinStart({ mcp_id: "other_curated" }));
  assert.equal(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "isolated" }), false);
  assert.equal(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "existing" }), false);
  assert.equal(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "default" }), false);
  const discover=BUILTIN_TOOLS.find(tool=>tool.name==="builtin_mcp_discover");
  assert.ok(discover);
  assert.equal(Object.hasOwn(discover.inputSchema.properties, "mode"), false);
  assert.equal(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "--arbitrary command" }), false);
  for (const args of [{mcp_id:".."},{mcp_id:"chrome_devtools",command:"x"},{mcp_id:"chrome_devtools",package:"x"}]) {
    assert.equal(parseBuiltinStart(args), false);
  }
  const call={mcp_id:"chrome_devtools",instance_id:instance,name:"take_screenshot",arguments:{pageId:1}};
  assert.ok(parseBuiltinCall(call));
  for (const name of ["a".repeat(256), "中".repeat(85)+"a"]) {
    assert.ok(parseBuiltinCall({...call,name}));
  }
  for (const name of ["", "a".repeat(257), "中".repeat(86)]) {
    assert.equal(parseBuiltinCall({...call,name}), false);
  }
  for (const args of [{...call,instance_id:"bad"},{...call,arguments:[]},{...call,name:"中".repeat(86)},{...call,command:"x"}]) {
    assert.equal(parseBuiltinCall(args),false);
  }
  assert.ok(parseBuiltinResult({operation_id:"example",offset:0}));
  assert.equal(parseBuiltinResult({operation_id:"example",offset:4*1024*1024+4097}),false);
});

test("native result reassembly validates identity, offsets, bounds, UTF-8 and complete pages", async () => {
  const id="fixture";
  const result={content:[{type:"text",text:"中😀".repeat(22_000)},{type:"image",mimeType:"image/png",data:"iVBORw0KGgo="}],structuredContent:{fixture:true}};
  const bytes=Buffer.from(JSON.stringify(result));
  function page(offset:number) {
    const end=Math.min(offset+32768,bytes.length);
    return {status:"available",operation_id:id,offset,next_offset:end,total_bytes:bytes.length,encoding:"base64",data:bytes.subarray(offset,end).toString("base64"),eof:end===bytes.length};
  }
  assert.deepEqual(await readBuiltinResult(async offset=>page(offset),id),{status:"available",result});
  const absent={status:"result_unavailable"};
  for (const corrupt of [
    (p:ReturnType<typeof page>)=>({...p,operation_id:"other"}),
    (p:ReturnType<typeof page>)=>({...p,next_offset:p.offset}),
    (p:ReturnType<typeof page>)=>({...p,total_bytes:2**30}),
    (p:ReturnType<typeof page>)=>({...p,eof:true}),
    (p:ReturnType<typeof page>)=>({...p,data:"!"}),
  ]) {
    assert.deepEqual(await readBuiltinResult(async offset=>corrupt(page(offset)),id),absent);
  }
  assert.deepEqual(await readBuiltinResult(async offset=>offset===0?page(0):{status:"result_unavailable"},id),absent);
  assert.deepEqual(await readBuiltinResult(async offset=>offset===0?page(0):{...page(offset),total_bytes:bytes.length+1},id),absent);
});

test("existing DO routes MCP operations and result reads only to current authorized socket", async () => {
  const device=randomUUID(), other=randomUUID(), epoch=randomUUID(), id=randomUUID();
  const connected_at=Date.now();
  const rows=new Map<string,unknown>([
    ["device:"+device,{device_id:device,revoked:false,last_verified_online_at:Date.now(),idle_window_ms:14*86_400_000,last_connected_at:connected_at,device_info:{builtin_mcp_protocol:"curated-managed"}}],
    ["session:epoch:"+device,epoch],
  ]);
  const frames:Record<string,unknown>[]=[];
  let owner!:OwnerCoordinator;
  let shared_browser_mcp=false;
  const socket={
    readyState:WebSocket.OPEN, deserializeAttachment:()=>({device_id:device,epoch,connected_at,device_info_reported:true,shared_browser_mcp}),
    send(text:string) {
      const frame=JSON.parse(text);frames.push(frame);
      const unavailable = frame.tool==="mcp_start" && frame.arguments.mcp_id==="chrome_devtools_shared_edge";
      const reply=frame.kind==="operation"
        ? {kind:"operation_result",result:{operation_id:frame.operation_id,...(unavailable
            ? {status:"unavailable",receipt:null,session_id:null} : {status:"running"})}}
        : {kind:"read_result",status:"completed",text:JSON.stringify({operation_id:id,status:"result_unavailable"})};
      queueMicrotask(()=>{void owner.webSocketMessage(socket,JSON.stringify({request_id:frame.request_id,...reply}));});
    },
  } as unknown as WebSocket;
  owner=new OwnerCoordinator({
    storage:{get:async<T>(key:string)=>rows.get(key) as T|undefined},
    getWebSockets:(tag:string)=>tag==="device:"+device?[socket]:[],
  } as unknown as DurableObjectState);
  const invoke=(kind:string,tool:string,args:unknown,target=device)=>owner.fetch(new Request("https://device.internal/"+kind,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify({device_id:target,tool,arguments:args,...(kind==="operation"?{operation_id:id}:{})})
  }));
  assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools",command:"x"})).status,400);
  assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"},other)).status,503);
  for (const mode of ["default", "existing", "isolated", "existing-system-default"]) {
    assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools",mode})).status,400);
  }
  assert.equal(frames.length,0);
  const supported=rows.get("device:"+device);
  rows.set("device:"+device,{device_id:device,revoked:false,last_verified_online_at:Date.now(),idle_window_ms:14*86_400_000});
  const old=await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"});
  assert.equal(old.status,503);assert.deepEqual(await old.json(),{error:"unsupported_agent"});
  assert.equal(frames.length,0);
  // Neither legacy protocol can start or call an old daily browser,
  // but their original results remain readable.
  const args={mcp_id:"chrome_devtools",instance_id:randomUUID(),name:"list_pages",arguments:{}};
  for (const protocol of ["curated","curated-unattended"]) {
    rows.set("device:"+device,{...(supported as object),device_info:{builtin_mcp_protocol:protocol}});
    for (const [tool, input] of [["mcp_start",{mcp_id:"chrome_devtools"}],["mcp_call",args]] as const) {
      const legacy=await invoke("operation",tool,input);
      assert.equal(legacy.status,503);
      assert.deepEqual(await legacy.json(),{error:"unsupported_agent"});
    }
    assert.equal((await invoke("read","mcp_result",{operation_id:id,offset:0})).status,200);
  }
  assert.equal(frames.length,2);
  assert.ok(frames.every(frame=>frame.tool==="mcp_result"));
  rows.set("device:"+device,supported);
  assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"})).status,200);
  assert.equal((await invoke("operation","mcp_call",args)).status,200);
  assert.deepEqual(frames[3]?.arguments,args);
  // Actual pre-#1492 Agent negotiates curated-managed and registers only chrome_devtools.
  // Shared calls must be rejected before that Agent can return ambiguous unavailable.
  for (const mcp_id of ["chrome_devtools_shared_chrome","chrome_devtools_shared_edge"]) {
    for (const [tool, input] of [["mcp_start",{mcp_id}],["mcp_call",{...args,mcp_id}]] as const) {
      const rejected = await invoke("operation",tool,input);
      assert.equal(rejected.status,503);
      assert.deepEqual(await rejected.json(),{error:"unsupported_agent"});
    }
  }
  assert.equal(frames.length,4);
  shared_browser_mcp=true;
  assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"})).status,200);
  assert.equal((await invoke("operation","mcp_call",args)).status,200);
  for (const mcp_id of ["chrome_devtools_shared_chrome","chrome_devtools_shared_edge"]) {
    const call = {...args,mcp_id,instance_id:randomUUID()};
    const before: number = frames.length;
    const start = await invoke("operation","mcp_start",{mcp_id});
    assert.equal(start.status,200);
    if (mcp_id==="chrome_devtools_shared_edge") {
      assert.deepEqual(await start.json(),{operation_id:id,status:"unavailable"});
    }
    assert.equal((await invoke("operation","mcp_call",call)).status,200);
    assert.deepEqual(frames.slice(before).map(frame=>({tool:frame.tool,arguments:frame.arguments})),[
      {tool:"mcp_start",arguments:{mcp_id}},
      {tool:"mcp_call",arguments:call},
    ]);
  }
  assert.equal((await invoke("read","mcp_result",{operation_id:id,offset:0})).status,200);
  rows.set("device:"+device,{device_id:device,revoked:true});
  assert.equal((await invoke("read","mcp_result",{operation_id:id,offset:0})).status,503);
  assert.equal(frames.length,11);
});

test("all retired explicit modes are rejected before dispatch", async () => {
  const device_id=randomUUID(), operation_id=randomUUID();
  const calls: Record<string,unknown>[]=[];
  const owner = {fetch: async (_url:string, init:RequestInit) => {
    const body=JSON.parse(String(init.body));
    calls.push(body);
    return Response.json({operation_id:body.operation_id,status:"running"});
  }} as unknown as DurableObjectStub;
  const input={device_id,operation_id,mcp_id:"chrome_devtools"};
  for(const mode of ["default","existing","isolated","existing-system-default","unknown"]){
    const rejected=await callBuiltinTool(owner,"builtin_mcp_discover",{...input,mode});
    assert.equal(rejected.isError,true);
    assert.deepEqual(JSON.parse((rejected.content as {text:string}[])[0]!.text),{
      operation_id,status:"unsupported_mode",not_dispatched:true});
  }
  assert.equal(calls.length,0);
  assert.equal((await callBuiltinTool(owner,"builtin_mcp_discover",input)).isError,false);
  assert.deepEqual(calls.map(call=>call.arguments),[{mcp_id:"chrome_devtools"}]);
});

test("retained discovery receipts and native upstream results remain unchanged", async () => {
  const device_id=randomUUID(), operation_id=randomUUID();
  const base={mcp_id:"chrome_devtools",mode:"default",instance_id:randomUUID(),
    supported_modes:["default","isolated","existing"],serverInfo:{name:"chrome-devtools-mcp"},tools:[]};
  let payload:Record<string,unknown>=base;
  const owner={fetch:async (_url:string,init:RequestInit)=>{
    const request=JSON.parse(String(init.body));
    assert.equal(request.tool,"mcp_result");
    const bytes=Buffer.from(JSON.stringify(payload));
    return Response.json({status:"completed",text:JSON.stringify({
      status:"available",operation_id,offset:0,next_offset:bytes.length,
      total_bytes:bytes.length,encoding:"base64",data:bytes.toString("base64"),eof:true
    })});
  }} as unknown as DurableObjectStub;
  const read=()=>callBuiltinTool(owner,"builtin_mcp_result",{device_id,operation_id});
  for(const receipt of [base,{...base,mode:"existing"},{...base,existing_contract:"system-default"}]){
    payload=receipt;
    assert.deepEqual((await read()).structuredContent,payload);
  }
  payload={content:[{type:"text",text:"native"}],structuredContent:{supported_modes:["existing"]}};
  assert.deepEqual(await read(),payload,"native upstream tool results are not rewritten");
});

test("shared capability is scoped to current signed socket while durable protocol remains rollback-compatible", async () => {
  const device=randomUUID(), id=randomUUID(), connected_at=Date.now();
  let epoch=randomUUID();
  const rows=new Map<string,unknown>([
    ["device:"+device,{device_id:device,revoked:false,last_verified_online_at:connected_at,idle_window_ms:14*86_400_000,last_connected_at:connected_at}],
    ["session:epoch:"+device,epoch],
  ]);
  let attachment: Record<string,unknown> = {device_id:device,epoch,connected_at};
  let closed=false;
  const frames: Record<string,unknown>[]=[];
  interface Store {
    get<T>(key:string):Promise<T|undefined>;
    put(key:string,value:unknown):Promise<void>;
    transaction<T>(fn:(tx:Store)=>Promise<T>):Promise<T>;
  }
  const store: Store = {
    get:async<T>(key:string)=>rows.get(key) as T|undefined,
    put:async(key:string,value:unknown)=>{rows.set(key,value);},
    transaction:async<T>(fn:(tx:Store)=>Promise<T>):Promise<T>=>fn(store),
  };
  let owner!:OwnerCoordinator;
  const socket={
    get readyState(){return closed?WebSocket.CLOSED:WebSocket.OPEN;},
    deserializeAttachment:()=>attachment,
    serializeAttachment(value:Record<string,unknown>){attachment=value;},
    close(){closed=true;},
    send(text:string) {
      if(text==="rc-v2:wire-ok")return;
      const frame=JSON.parse(text);frames.push(frame);
      const reply=frame.kind==="operation"
        ? {kind:"operation_result",result:{operation_id:frame.operation_id,status:"running"}}
        : {kind:"read_result",status:"completed",result:{operation_id:id,status:"available",result:{content:[{type:"text",text:"history"}]}}};
      queueMicrotask(()=>{void owner.webSocketMessage(socket,JSON.stringify({request_id:frame.request_id,...reply}));});
    },
  } as unknown as WebSocket;
  const state={storage:store,getWebSockets:(tag:string)=>tag==="device:"+device?[socket]:[]} as unknown as DurableObjectState;
  owner=new OwnerCoordinator(state);
  const report=(builtin_mcp_protocol:string)=>owner.webSocketMessage(socket,JSON.stringify({
    kind:"device_info",hostname:"fixture",os:"windows",os_version:"fixture",arch:"x64",environment:"native",
    agent_version:"v0.1.99",capabilities:["read","shell"],wire_protocol:"bounded",builtin_mcp_protocol,
  }));
  const invoke=(kind:string,tool:string,args:unknown)=>owner.fetch(new Request("https://device.internal/"+kind,{
    method:"POST",headers:{"content-type":"application/json"},
    body:JSON.stringify({device_id:device,tool,arguments:args,...(kind==="operation"?{operation_id:id}:{})}),
  }));
  const shared={mcp_id:"chrome_devtools_shared_chrome"};
  const managed={mcp_id:"chrome_devtools"};
  const assertSharedRejected=async()=>{
    const before=frames.length;
    assert.equal((await invoke("operation","mcp_start",shared)).status,503);
    assert.equal(frames.length,before);
  };
  await report("curated-shared");
  assert.equal(closed,false);
  const recorded=rows.get("device:"+device) as {device_info:{builtin_mcp_protocol:string},last_connected_at:number};
  // 510eff90's route recognizes only this persisted base for starts/calls.
  assert.equal(recorded.device_info.builtin_mcp_protocol,"curated-managed");
  assert.equal(Object.hasOwn(recorded.device_info,"shared_browser_mcp"),false);
  assert.equal(recorded.last_connected_at,connected_at);
  assert.equal(attachment.device_info_reported,true);
  assert.equal(attachment.shared_browser_mcp,true);
  assert.equal((await invoke("operation","mcp_start",managed)).status,200);
  assert.equal((await invoke("operation","mcp_call",{...managed,instance_id:randomUUID(),name:"list_pages",arguments:{}})).status,200);
  const history=await invoke("read","mcp_result",{operation_id:id,offset:0});
  assert.equal(history.status,200);
  assert.deepEqual(await history.json(),{status:"completed",result:{operation_id:id,status:"available",result:{content:[{type:"text",text:"history"}]}}});
  assert.equal((await invoke("operation","mcp_start",shared)).status,200);
  // A different Worker instance reads the same preserved attachment and durable row.
  owner=new OwnerCoordinator(state);
  assert.equal((await invoke("operation","mcp_start",shared)).status,200);
  // Missing capability or a pre-report replacement must not borrow prior state.
  const prior=attachment;
  attachment={...prior,connected_at:connected_at-1};
  await assertSharedRejected();
  attachment={...prior,shared_browser_mcp:undefined};
  await assertSharedRejected();
  epoch=randomUUID(); rows.set("session:epoch:"+device,epoch);
  attachment={...prior}; // stale epoch, including old shared flag
  await assertSharedRejected();
  attachment={device_id:device,epoch,connected_at:Date.now()};
  await assertSharedRejected();
  await report("curated-managed");
  assert.equal(closed,false);
  assert.notEqual(attachment.shared_browser_mcp,true);
  await assertSharedRejected();
  // An already-reported old Agent cannot upgrade its permission with a second report.
  await report("curated-shared");
  assert.equal(closed,true);
  assert.notEqual(attachment.shared_browser_mcp,true);
  await assertSharedRejected();
});
