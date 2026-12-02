import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import worker, { DeviceCoordinator } from "../src/worker.ts";

const origin="https://rca.lirtual.dpdns.org";
const ownerEnv={
  MCP_ACCESS_TOKEN:"synthetic-owner",
  CLERK_PUBLISHABLE_KEY:"pk_live_"+Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
  CLERK_OWNER_USER_ID:"user_fixture",
  DEVICE_COORDINATOR:{idFromName:()=>"owner",get:()=>({})},
} as never;

function socket(attached:object){
  return {
    readyState:WebSocket.OPEN as number,bufferedAmount:0,sent:[] as (string|ArrayBuffer)[],
    closed:undefined as {code:number;reason:string}|undefined,
    deserializeAttachment:()=>attached,serializeAttachment:(_v:unknown)=>{},
    send(value:string|ArrayBuffer){this.sent.push(value);},
    close(code=1000,reason=""){this.closed={code,reason};this.readyState=WebSocket.CLOSED;},
  };
}
function fixture(allowed=true, capable=true){
  const id=randomUUID(),attempt=randomUUID(),epoch="session-epoch-1",expires=Date.now()+120_000;
  const device={
    device_id:id,name:"session-ubuntu",revoked:false,grant_type:"session",approved_at:Date.now(),
    public_key:"key",fingerprint:"a".repeat(24),session_attempt_id:attempt,
    session_run_id:12345,session_run_attempt:2,session_workflow_name:"ubuntu",expires_at:expires,
  };
  const rows=new Map<string,unknown>([["device:"+id,device],["session:epoch:"+id,epoch]]);
  const base={
    get:async<T>(key:string)=>rows.get(key) as T|undefined,
    put:async(key:string,value:unknown)=>{rows.set(key,value);},
    delete:async(key:string)=>rows.delete(key),
    list:async<T>({prefix,limit}:{prefix:string;limit:number})=>
      new Map([...rows].filter(([key])=>key.startsWith(prefix)).slice(0,limit)) as Map<string,T>,
  };
  const storage={...base,transaction:async<T>(fn:(tx:typeof base)=>Promise<T>)=>fn(base)};
  const agent=socket({device_id:id,epoch,device_info_reported:true,wire_protocol:"bounded",browser_handoff_protocol:capable?"v1":undefined}),owners=new Map<string,WebSocket[]>();
  const state = {storage,getWebSockets:(tag:string)=>tag==="device:"+id?[agent as unknown as WebSocket]:owners.get(tag)??[]} as unknown as DurableObjectState;
  const decision={allowed,attempt_id:attempt,github_run_id:12345,github_run_attempt:2,
    workflow_name:"ubuntu",expires_at:expires};
  const coordinator=new DeviceCoordinator(state,{WORKFLOW_SESSION_AUTHORIZATION:{
    async authorizeSessionAttempt(input){assert.deepEqual(input,{attempt_id:attempt});return decision;},
  }});
  return {id,epoch,rows,agent,owners,coordinator};
}
function post(owner:DeviceCoordinator,path:string,body:object){
  return owner.fetch(new Request("https://device.internal"+path,{
    method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(body),
  }));
}
function uuidBytes(id:string){return Uint8Array.from(id.replaceAll("-","").match(/../g)!,x=>parseInt(x,16));}

test("Owner page is no-store, Clerk-authenticated and exposes a binary browser handoff surface",async()=>{
  const response=await worker.fetch(new Request(origin+"/browser-handoff"),ownerEnv);
  assert.equal(response.status,200);
  const html=await response.text();
  assert.match(html,/Available Ubuntu Sessions/);
  assert.match(html,/new WebSocket/);
  assert.match(html,/createImageBitmap/);
  assert.match(html,/frame_ack/);
  assert.match(html,/Return control to Agent/);
  assert.match(response.headers.get("cache-control")??"",/no-store/);
  assert.match(response.headers.get("content-security-policy")??"",/default-src 'none'/);
  assert.match(response.headers.get("content-security-policy")??"",/frame-ancestors 'none'/);
});

test("Owner APIs reject cross-origin and unauthenticated requests before DO access",async()=>{
  const bad=await worker.fetch(new Request(origin+"/browser-handoff/devices",{
    method:"POST",headers:{"content-type":"application/json",origin:"https://evil.example"},body:"{}"}),ownerEnv);
  assert.equal(bad.status,403);
  const unsigned=await worker.fetch(new Request(origin+"/browser-handoff/start",{
    method:"POST",headers:{"content-type":"application/json",origin},body:JSON.stringify({device_id:randomUUID()})}),ownerEnv);
  assert.equal(unsigned.status,401);
  const badWs=await worker.fetch(new Request(origin+"/browser-handoff/ws/"+randomUUID(),{
    headers:{upgrade:"websocket",origin:"https://evil.example",
      "sec-websocket-protocol":"rca-handoff.v1, rca-handoff."+"a".repeat(43)}}),ownerEnv);
  assert.equal(badWs.status,400);
});

test("only a live authorized Ubuntu Session is listed and receives one-use Owner tickets",async()=>{
  const f=fixture();
  const listed=await post(f.coordinator,"/browser-handoff/devices",{});
  assert.equal(listed.status,200);
  assert.deepEqual((await listed.json() as {devices:unknown[]}).devices,[{
    device_id:f.id,name:"session-ubuntu",run_id:12345,run_attempt:2,
  }]);
  const response=await post(f.coordinator,"/browser-handoff/start",{device_id:f.id});
  assert.equal(response.status,200);
  const data=await response.json() as {request_id:string;ticket:string;expires_at:number};
  assert.match(data.request_id,/^[a-f0-9-]{36}$/);
  assert.match(data.ticket,/^[A-Za-z0-9_-]{43}$/);
  assert.ok(data.expires_at>Date.now());
  assert.equal(f.agent.sent.length,0,"Agent waits until Owner WebSocket is accepted");
  const record=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  assert.equal(JSON.stringify(record).includes(data.ticket),false);
  assert.equal((await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).status,409);
  assert.equal((await post(f.coordinator,"/browser-handoff/start",{device_id:randomUUID()})).status,409);
});

test("Workflow authorization failure prevents Session discovery and takeover",async()=>{
  const f=fixture(false);
  const listed=await post(f.coordinator,"/browser-handoff/devices",{});
  assert.deepEqual((await listed.json() as {devices:unknown[]}).devices,[]);
  assert.equal((await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).status,409);
  assert.equal(f.agent.sent.length,0);
});

test("binary frames and Owner controls are bound to handoff and typed text is not persisted",async()=>{
  const f=fixture();
  const started=await (await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).json() as {request_id:string};
  const id=started.request_id,tag="browser-owner:"+id;
  const record=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  f.rows.set("browser-handoff:active",{...record,state:"active",owner_connected:true});
  const owner=socket({role:"browser_owner",request_id:id,device_id:f.id,epoch:f.epoch});
  f.owners.set(tag,[owner as unknown as WebSocket]);

  const frame=new Uint8Array(32);frame.set([0x52,0x43,0x48,0x31],0);frame.set(uuidBytes(id),4);
  const view=new DataView(frame.buffer);view.setUint32(20,1,false);view.setUint16(24,800,false);view.setUint16(26,600,false);
  frame.set([0xff,0xd8,0xff,0xd9],28);
  await f.coordinator.webSocketMessage(f.agent as unknown as WebSocket,frame.buffer);
  assert.equal(owner.sent.length,1);assert.equal(owner.sent[0],frame.buffer);
  await f.coordinator.webSocketMessage(owner as unknown as WebSocket,
    JSON.stringify({kind:"frame_ack",request_id:id,seq:1}));
  assert.equal(JSON.parse(f.agent.sent.at(-1) as string).action,"frame_ack");

  await f.coordinator.webSocketMessage(owner as unknown as WebSocket,
    JSON.stringify({kind:"control",request_id:id,seq:1,action:"insert_text",payload:{text:"synthetic-marker"}}));
  const dispatched=JSON.parse(f.agent.sent.at(-1) as string);
  assert.equal(dispatched.action,"insert_text");
  assert.deepEqual(dispatched.payload,{text:"synthetic-marker"});
  assert.equal(JSON.stringify([...f.rows.values()]).includes("synthetic-marker"),false);

  await f.coordinator.webSocketMessage(f.agent as unknown as WebSocket,
    JSON.stringify({kind:"browser_handoff_control_result",request_id:id,seq:1,status:"accepted"}));
  await f.coordinator.webSocketMessage(owner as unknown as WebSocket,
    JSON.stringify({kind:"control",request_id:id,seq:2,action:"return",payload:{}}));
  assert.equal((f.rows.get("browser-handoff:active") as Record<string,unknown>).state,"returning");
  assert.equal(JSON.parse(f.agent.sent.at(-1) as string).action,"return");
});

test("old and temporary Agents without the negotiated fixed Session capability never get a handoff",async()=>{
  const f=fixture(true,false);
  assert.deepEqual((await (await post(f.coordinator,"/browser-handoff/devices",{})).json() as {devices:unknown[]}).devices,[]);
  assert.equal((await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).status,409);
  assert.equal(f.agent.sent.length,0);
});

test("an outstanding input cannot be replayed or overtaken, and Owner close cancels exact handoff",async()=>{
  const f=fixture();
  const result=await (await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).json() as {request_id:string};
  const id=result.request_id;
  const record=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  f.rows.set("browser-handoff:active",{...record,state:"active",owner_connected:true});
  const owner=socket({role:"browser_owner",request_id:id,device_id:f.id,epoch:f.epoch});
  f.owners.set("browser-owner:"+id,[owner as unknown as WebSocket]);
  const message=(seq:number)=>JSON.stringify({kind:"control",request_id:id,seq,action:"insert_text",payload:{text:"one-effect"}});
  await f.coordinator.webSocketMessage(owner as unknown as WebSocket,message(1));
  assert.equal(f.agent.sent.length,1);
  await f.coordinator.webSocketMessage(owner as unknown as WebSocket,message(2));
  assert.equal(owner.closed?.code,1008);
  assert.equal(f.agent.sent.length,1);
  await f.coordinator.webSocketClose(owner as unknown as WebSocket,1008,"control superseded",true);
  assert.equal(JSON.parse(f.agent.sent.at(-1) as string).action,"cancel");
  assert.equal((f.rows.get("browser-handoff:active") as Record<string,unknown>).state,"cancelled");
});

test("stale epoch cannot receive a new input or expose a frame",async()=>{
  const f=fixture();
  const result=await (await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).json() as {request_id:string};
  const id=result.request_id;
  const record=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  f.rows.set("browser-handoff:active",{...record,state:"active",owner_connected:true});
  const owner=socket({role:"browser_owner",request_id:id,device_id:f.id,epoch:f.epoch});
  f.owners.set("browser-owner:"+id,[owner as unknown as WebSocket]);
  f.rows.set("session:epoch:"+f.id,"replacement");
  const frame=new Uint8Array(32);frame.set([0x52,0x43,0x48,0x31]);frame.set(uuidBytes(id),4);
  const view=new DataView(frame.buffer);view.setUint32(20,1,false);view.setUint16(24,800,false);view.setUint16(26,600,false);
  frame.set([255,216,255,217],28);
  await f.coordinator.webSocketMessage(f.agent as unknown as WebSocket,frame.buffer);
  assert.equal(owner.sent.length,0);
  assert.equal((f.rows.get("browser-handoff:active") as Record<string,unknown>).state,"disconnected");
  assert.equal(owner.closed?.code,1011,"a stale grant must also close the Owner page");
});

test("an ordinary large MCP result containing a nested handoff kind remains ordinary wire data",async()=>{
  const f=fixture();
  const ordinary=JSON.stringify({kind:"read_result",request_id:randomUUID(),status:"completed",
    result:{kind:"browser_handoff_fixture",text:"x".repeat(70000)}});
  await f.coordinator.webSocketMessage(f.agent as unknown as WebSocket,ordinary);
  assert.equal(f.agent.closed,undefined);
});

test("handoff failure preserves only its fixed stage classification and closes the Owner",async()=>{
  const f=fixture();
  const {request_id:id}=await (await post(f.coordinator,"/browser-handoff/start",{device_id:f.id})).json() as {request_id:string};
  const record=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  f.rows.set("browser-handoff:active",{...record,owner_connected:true});
  const owner=socket({role:"browser_owner",request_id:id,device_id:f.id,epoch:f.epoch});
  f.owners.set("browser-owner:"+id,[owner as unknown as WebSocket]);
  const send=(code:string)=>f.coordinator.webSocketMessage(f.agent as unknown as WebSocket,
    JSON.stringify({kind:"browser_handoff_failed",request_id:id,code}));
  await send("https://private.invalid/path?secret=fixture");
  assert.equal((f.rows.get("browser-handoff:active") as Record<string,unknown>).state,"starting");
  assert.equal(owner.sent.length,0);
  await send("handoff_cdp_connect_failed");
  const terminal=f.rows.get("browser-handoff:active") as Record<string,unknown>;
  assert.equal(terminal.state,"failed");
  assert.equal(terminal.failure_code,"handoff_cdp_connect_failed");
  assert.deepEqual(JSON.parse(owner.sent.at(-1) as string),{kind:"failed",request_id:id,code:"handoff_cdp_connect_failed"});
  assert.equal(owner.closed?.code,1011);
  assert.equal(JSON.stringify([...f.rows.values()]).includes("secret=fixture"),false);
});
