import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { OwnerCoordinator } from "../src/pairing.ts";
import { callBuiltinTool, readBuiltinResult } from "../src/builtin-mcp.ts";
import { protocolLimits, mcpResultBytes } from "../src/protocol-limits.ts";
import { parseDeviceInfo } from "../src/device-info.ts";

test("capacity is bytes of one encoded message and native results fit without wrapping", async () => {
  const id="fixture";
  const input="中😀\\\u0001".repeat(180000);
  const result={content:[{type:"text",text:input}],structuredContent:{ok:true}};
  assert.ok(Buffer.byteLength(JSON.stringify(result))>protocolLimits.legacyWireBytes);
  assert.ok(Buffer.byteLength(JSON.stringify(result))<mcpResultBytes);
  let reads=0;
  assert.deepEqual(await readBuiltinResult(async offset=>{
    reads++; assert.equal(offset,0);
    return {operation_id:id,status:"available",result};
  },id),{status:"available",result});
  assert.equal(reads,1);
  assert.deepEqual(await readBuiltinResult(async()=>({operation_id:"other",status:"available",result}),id),{status:"result_unavailable"});
  const oversized={content:[{type:"text",text:"x".repeat(mcpResultBytes)}]};
  assert.deepEqual(await readBuiltinResult(async()=>({operation_id:id,status:"available",result:oversized}),id),{status:"result_unavailable"});
});

test("new signed socket reads retained objects once; old socket retains original paging",async()=>{
  const device=randomUUID(),epoch=randomUUID(),id=randomUUID(),connected_at=Date.now();
  const result={content:[{type:"text",text:"x".repeat(mcpResultBytes-1024)}]};
  const rows=new Map<string,unknown>([
    ["device:"+device,{device_id:device,revoked:false,last_verified_online_at:connected_at,idle_window_ms:14*86_400_000,last_connected_at:connected_at,device_info:{builtin_mcp_protocol:"curated-managed"}}],
    ["session:epoch:"+device,epoch],
  ]);
  const frames:Record<string,unknown>[]=[];
  let extended=true;
  let wrongId=false;
  let owner!:OwnerCoordinator;
  const socket={
    readyState:WebSocket.OPEN,
    deserializeAttachment:()=>({device_id:device,epoch,connected_at,device_info_reported:true,...(extended?{wire_protocol:"bounded"}:{})}),
    send(text:string){
      const frame=JSON.parse(text);frames.push(frame);
      const operation_id=wrongId?"other":id;
      const direct=!Object.hasOwn(frame.arguments,"offset");
      const reply=direct?{result:{operation_id,status:"available",result}}:{
        text:JSON.stringify({operation_id,status:"available",offset:0,next_offset:2,total_bytes:2,eof:true,encoding:"base64",data:"e30="})
      };
      queueMicrotask(()=>{void owner.webSocketMessage(socket,JSON.stringify({kind:"read_result",request_id:frame.request_id,status:"completed",...reply}));});
    },
    close(){},
  } as unknown as WebSocket;
  owner=new OwnerCoordinator({storage:{get:async<T>(key:string)=>rows.get(key) as T|undefined},getWebSockets:(tag:string)=>tag==="device:"+device?[socket]:[]} as unknown as DurableObjectState);
  const stub={fetch:(url:string,init:RequestInit)=>owner.fetch(new Request(url,init))} as unknown as DurableObjectStub;
  const read=()=>callBuiltinTool(stub,"builtin_mcp_result",{device_id:device,operation_id:id});
  assert.deepEqual(await read(),result);
  assert.equal(frames.length,1);
  assert.deepEqual(frames[0]?.arguments,{operation_id:id});
  wrongId=true;
  const rejected=await read();
  assert.equal(rejected.isError,true);
  wrongId=false;extended=false;
  const old=await read();
  assert.equal(old.isError,false);
  assert.deepEqual(frames.at(-1)?.arguments,{operation_id:id,offset:0});
  rows.set("session:epoch:"+device,randomUUID());
  assert.equal((await read()).isError,true);
});

test("wire capability is a fixed opt-in and malformed values are rejected",()=>{
  const info={kind:"device_info",hostname:"fixture",os:"linux",os_version:"test",arch:"x64",environment:"native"};
  assert.equal(parseDeviceInfo(JSON.stringify(info))?.wire_protocol,undefined);
  assert.equal(parseDeviceInfo(JSON.stringify({...info,wire_protocol:"bounded"}))?.wire_protocol,"bounded");
  assert.equal(parseDeviceInfo(JSON.stringify({...info,wire_protocol:5*1024*1024})),null);
});

test("legacy browser handoff metadata remains readable without advertising the retired capability", () => {
  const info = {kind:"device_info", hostname:"fixture", os:"linux", os_version:"test", arch:"x64", environment:"native",
    agent_version:"v0.1.81", capabilities:["read","shell"], wire_protocol:"bounded", builtin_mcp_protocol:"curated-managed"};
  const legacy = parseDeviceInfo(JSON.stringify({...info, browser_handoff_protocol:"v1"}));
  assert.ok(legacy);
  assert.deepEqual(legacy, parseDeviceInfo(JSON.stringify(info)));
  assert.equal(Object.hasOwn(legacy, "browser_handoff_protocol"), false);
});

test("hibernated retired Owner socket cannot enter Agent dispatch", async () => {
  let closed: number | undefined;
  const socket = {
    deserializeAttachment: () => ({role:"browser_owner"}),
    close: (code: number) => { closed = code; },
  } as unknown as WebSocket;
  // No other handlers may be reached by a retired Owner message.
  const owner = new OwnerCoordinator({} as DurableObjectState);
  await owner.webSocketMessage(socket, JSON.stringify({kind:"device_info"}));
  assert.equal(closed, 1008);
});

test("shared browser protocol is a healthy Windows native runtime capability", () => {
  const info = {kind:"device_info",hostname:"fixture",os:"windows",os_version:"fixture",arch:"x64",
    environment:"native",agent_version:"v0.1.99",capabilities:["read","shell"],wire_protocol:"bounded",
    builtin_mcp_protocol:"curated-shared"};
  assert.equal(parseDeviceInfo(JSON.stringify(info))?.builtin_mcp_protocol,"curated-managed");
  assert.equal(parseDeviceInfo(JSON.stringify(info))?.shared_browser_mcp,true);
  assert.equal(parseDeviceInfo(JSON.stringify({...info,os:"linux"})),null);
  assert.equal(parseDeviceInfo(JSON.stringify({...info,builtin_mcp_protocol:"curated-managed",shared_browser_mcp:true})),null);
  assert.equal(parseDeviceInfo(JSON.stringify({...info,capabilities:["read"]})),null);
  assert.equal(parseDeviceInfo(JSON.stringify({...info,builtin_mcp_protocol:"curated-managed"}))?.builtin_mcp_protocol,"curated-managed");
});
