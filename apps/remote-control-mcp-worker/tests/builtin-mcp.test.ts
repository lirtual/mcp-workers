import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { BUILTIN_TOOLS, parseBuiltinStart, parseBuiltinCall, parseBuiltinResult, readBuiltinResult } from "../src/builtin-mcp.ts";
import { OwnerCoordinator } from "../src/pairing.ts";

test("curated MCP wire requests cannot specify software or launch commands", () => {
  const instance = randomUUID();
  assert.ok(parseBuiltinStart({ mcp_id: "chrome_devtools" }));
  assert.ok(parseBuiltinStart({ mcp_id: "other_curated" }));
  assert.ok(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "isolated" }));
  assert.ok(parseBuiltinStart({ mcp_id: "chrome_devtools", mode: "existing" }));
  const discover=BUILTIN_TOOLS.find(tool=>tool.name==="builtin_mcp_discover");
  assert.match(String(discover?.inputSchema.properties.mode.description), /default supported browser/);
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
    ["device:"+device,{device_id:device,revoked:false,last_verified_online_at:Date.now(),idle_window_ms:14*86_400_000,last_connected_at:connected_at,device_info:{builtin_mcp_protocol:"curated-unattended"}}],
    ["session:epoch:"+device,epoch],
  ]);
  const frames:Record<string,unknown>[]=[];
  let owner!:OwnerCoordinator;
  const socket={
    readyState:WebSocket.OPEN, deserializeAttachment:()=>({device_id:device,epoch,connected_at,device_info_reported:true}),
    send(text:string) {
      const frame=JSON.parse(text);frames.push(frame);
      const reply=frame.kind==="operation"
        ? {kind:"operation_result",result:{operation_id:frame.operation_id,status:"running"}}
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
  assert.equal(frames.length,0);
  const supported=rows.get("device:"+device);
  rows.set("device:"+device,{device_id:device,revoked:false,last_verified_online_at:Date.now(),idle_window_ms:14*86_400_000});
  const old=await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"});
  assert.equal(old.status,503);assert.deepEqual(await old.json(),{error:"unsupported_agent"});
  assert.equal(frames.length,0);
  // A pre-unattended connection may still be live; never reinterpret its default.
  rows.set("device:"+device,{...(supported as object),device_info:{builtin_mcp_protocol:"curated"}});
  const legacy=await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"});
  assert.equal(legacy.status,503);
  assert.deepEqual(await legacy.json(),{error:"unsupported_agent"});
  assert.equal(frames.length,0);
  rows.set("device:"+device,supported);
  assert.equal((await invoke("operation","mcp_start",{mcp_id:"chrome_devtools"})).status,200);
  const args={mcp_id:"chrome_devtools",instance_id:randomUUID(),name:"list_pages",arguments:{}};
  assert.equal((await invoke("operation","mcp_call",args)).status,200);
  assert.deepEqual(frames[1]?.arguments,args);
  assert.equal((await invoke("read","mcp_result",{operation_id:id,offset:0})).status,200);
  rows.set("device:"+device,{device_id:device,revoked:true});
  assert.equal((await invoke("read","mcp_result",{operation_id:id,offset:0})).status,503);
  assert.equal(frames.length,3);
});
