import { protocolLimits } from "./protocol-limits.ts";
import { deviceIsAuthorized, grantCurrent, listLiveGrants, type DeviceRecord, type SessionCheck } from "./session.ts";

const ACTIVE = "browser-handoff:active";
const ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
const OWNER_TAG = (id: string) => "browser-owner:" + id;
const DEVICE_TAG = (id: string) => "device:" + id;
const TTL = 10 * 60_000, TICKET_TTL = 30_000;
const FRAME_MAX = protocolLimits.browserJpegBytes, OWNER_BUFFER_MAX = 2 * FRAME_MAX, HEADER = 28;
const json = (body: object, status = 200) => Response.json(body, {
  status, headers: { "cache-control": "no-store", "pragma": "no-cache" },
});
const exact = (v: Record<string, unknown>, keys: string[]) =>
  Object.keys(v).sort().join(",") === [...keys].sort().join(",");
const object = (v: unknown): v is Record<string, unknown> =>
  Boolean(v) && typeof v === "object" && !Array.isArray(v);
const HANDOFF_FAILURE_CODES = new Set([
  "browser_unavailable","target_unavailable","control_unavailable",
  "handoff_admission_denied",
  "handoff_attach_failed",
  "handoff_cancelled",
  "handoff_cdp_connect_failed",
  "handoff_cdp_receive_failed",
  "handoff_control_failed",
  "handoff_deadline",
  "handoff_frame_ack_failed",
  "handoff_frame_ack_timeout",
  "handoff_frame_invalid",
  "handoff_input_failed",
  "handoff_input_held",
  "handoff_instance_unavailable",
  "handoff_ownership_lost",
  "handoff_profile_unavailable",
  "handoff_ready_send_failed",
  "handoff_return_failed",
  "handoff_supervisor_unavailable",
  "handoff_target_failed",
  "handoff_thread_failed",
  "handoff_viewport_failed"
]);
type State = "starting" | "active" | "returning" | "returned" | "failed" | "cancelled" | "disconnected" | "unknown";
type Handoff = {
  request_id: string; device_id: string; epoch: string; state: State;
  created_at: number; expires_at: number; ticket_hash?: string; ticket_expires_at?: number;
  owner_connected?: boolean; failure_code?:string; last_control_seq: number; last_control_ack_seq: number; last_frame_seq: number; last_frame_ack_seq: number;
};
type Attachment = { role?: unknown; request_id?: unknown; device_id?: unknown; epoch?: unknown; device_info_reported?:unknown; wire_protocol?:unknown; browser_handoff_protocol?:unknown };
type DeviceSummary = { device_id: string; name: string; run_id: number; run_attempt: number };

async function readJson(request: Request, max = 4096): Promise<unknown> {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > max) throw Error("oversize");
  const raw = await request.text();
  if (new TextEncoder().encode(raw).byteLength > max) throw Error("oversize");
  return JSON.parse(raw);
}
function ticket(): string {
  const bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
  return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
}
async function digest(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
}
function attached(socket: WebSocket): Attachment | null {
  try { return socket.deserializeAttachment() as Attachment; } catch { return null; }
}
function active(state: State): boolean { return state === "starting" || state === "active" || state === "returning"; }
function frameId(bytes: Uint8Array): string | null {
  if (bytes.length < HEADER || String.fromCharCode(...bytes.slice(0,4)) !== "RCH1") return null;
  const h = [...bytes.slice(4,20)].map(x => x.toString(16).padStart(2,"0")).join("");
  return h.slice(0,8)+"-"+h.slice(8,12)+"-"+h.slice(12,16)+"-"+h.slice(16,20)+"-"+h.slice(20);
}
function validControl(action: unknown, payload: unknown): boolean {
  if (!object(payload)) return false;
  const num = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v);
  switch (action) {
    case "pointer": return exact(payload,["phase","x","y","button","pointer_type"]) &&
      ["move","down","up"].includes(String(payload.phase)) && num(payload.x) && num(payload.y) &&
      payload.x >= 0 && payload.x <= 1 && payload.y >= 0 && payload.y <= 1 &&
      ["none","left","middle","right"].includes(String(payload.button)) &&
      ["mouse","touch"].includes(String(payload.pointer_type));
    case "scroll": return exact(payload,["x","y","delta_x","delta_y"]) && num(payload.x) && num(payload.y) &&
      payload.x >= 0 && payload.x <= 1 && payload.y >= 0 && payload.y <= 1 &&
      num(payload.delta_x) && num(payload.delta_y) && Math.abs(payload.delta_x) <= 4000 && Math.abs(payload.delta_y) <= 4000;
    case "key": return exact(payload,["phase","key","code"]) && ["down","up"].includes(String(payload.phase)) &&
      typeof payload.key === "string" && payload.key.length > 0 && payload.key.length <= 64 &&
      typeof payload.code === "string" && payload.code.length <= 64;
    case "insert_text": return exact(payload,["text"]) && typeof payload.text === "string" &&
      payload.text.length > 0 && new TextEncoder().encode(payload.text).byteLength <= 4096;
    case "select_tab": return exact(payload,["target_id"]) && typeof payload.target_id === "string" &&
      /^[a-f0-9]{16,64}$/i.test(payload.target_id);
    default: return false;
  }
}

export class BrowserHandoffCoordinator {
  private readonly state: DurableObjectState;
  private readonly sessionCheck: SessionCheck;
  constructor(state: DurableObjectState, sessionCheck: SessionCheck) {
    this.state = state; this.sessionCheck = sessionCheck;
  }

  private async currentDevice(deviceId: string, epochExpected?: string, checkWorkflow = true): Promise<{
    device: DeviceRecord; epoch: string; socket: WebSocket;
  } | null> {
    const [device, epoch] = await Promise.all([
      this.state.storage.get<DeviceRecord>("device:" + deviceId),
      this.state.storage.get<string>("session:epoch:" + deviceId),
    ]);
    if (!device || !ID.test(deviceId) || typeof epoch !== "string" ||
        (epochExpected !== undefined && epoch !== epochExpected) ||
        device.grant_type !== "session" || device.session_workflow_name !== "ubuntu" ||
        !deviceIsAuthorized(device) || (checkWorkflow && !await grantCurrent(device, this.sessionCheck))) return null;
    const sockets = this.state.getWebSockets(DEVICE_TAG(deviceId)).filter(s => s.readyState === WebSocket.OPEN)
      .filter(s => { const a = attached(s); return a?.device_id === deviceId && a.epoch === epoch && a.device_info_reported === true && a.wire_protocol === "bounded" && a.browser_handoff_protocol === "v1"; });
    return sockets.length === 1 ? { device, epoch, socket: sockets[0]! } : null;
  }
  private ownerSocket(id: string): WebSocket | null {
    const sockets = this.state.getWebSockets(OWNER_TAG(id)).filter(s => s.readyState === WebSocket.OPEN);
    return sockets.length === 1 ? sockets[0]! : null;
  }

  async fetch(request: Request): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (request.method === "POST" && path === "/browser-handoff/devices") {
      let body: unknown; try { body = await readJson(request); } catch { return json({error:"bad_request"},400); }
      if (!object(body) || !exact(body,[])) return json({error:"bad_request"},400);
      return json({devices:await this.devices()});
    }
    if (request.method === "POST" && path === "/browser-handoff/start") {
      let body: unknown; try { body = await readJson(request); } catch { return json({error:"bad_request"},400); }
      if (!object(body) || !exact(body,["device_id"]) ||
          typeof body.device_id !== "string" || !ID.test(body.device_id)) return json({error:"bad_request"},400);
      return this.start(body.device_id);
    }
    const ws = /^\/browser-handoff\/ws\/([a-f0-9-]{36})$/.exec(path);
    if (request.method === "GET" && ws) return this.acceptOwnerSocket(request,ws[1]!);
    return new Response(null,{status:404,headers:{"cache-control":"no-store"}});
  }

  private async devices(): Promise<DeviceSummary[]> {
    const grants = await listLiveGrants(this.state.storage);
    if (!grants.complete) return [];
    const result: DeviceSummary[] = [];
    for (const device of grants.active.values()) {
      if (device.grant_type !== "session" || device.session_workflow_name !== "ubuntu" ||
          !Number.isSafeInteger(device.session_run_id) || !Number.isSafeInteger(device.session_run_attempt)) continue;
      if (!await this.currentDevice(device.device_id)) continue;
      result.push({device_id:device.device_id,name:device.name.slice(0,80),
        run_id:device.session_run_id!,run_attempt:device.session_run_attempt!});
    }
    return result;
  }

  private async start(deviceId: string): Promise<Response> {
    const current = await this.currentDevice(deviceId);
    if (!current) return json({error:"session_unavailable"},409);
    const now=Date.now(), requestId=crypto.randomUUID(), secret=ticket();
    const record:Handoff={request_id:requestId,device_id:deviceId,epoch:current.epoch,state:"starting",
      created_at:now,expires_at:Math.min(now+TTL,current.device.expires_at??now),ticket_hash:await digest(secret),ticket_expires_at:now+TICKET_TTL,
      owner_connected:false,last_control_seq:0,last_control_ack_seq:0,last_frame_seq:0,last_frame_ack_seq:0};
    const created=await this.state.storage.transaction(async tx=>{
      const old=await tx.get<Handoff>(ACTIVE);
      const stale=old?.state==="starting"&&!old.owner_connected&&(old.ticket_expires_at??0)<=now;
      if(old&&active(old.state)&&old.expires_at>now&&!stale)return false;
      await tx.put(ACTIVE,record);return true;
    });
    if(!created)return json({error:"busy"},409);
    if(!await this.currentDevice(deviceId,current.epoch)){
      await this.finish(requestId,"failed");return json({error:"session_changed"},409);
    }
    return json({request_id:requestId,ticket:secret,expires_at:record.expires_at});
  }

  private async acceptOwnerSocket(request:Request,id:string):Promise<Response>{
    const protocols=(request.headers.get("sec-websocket-protocol")??"").split(",").map(x=>x.trim());
    if(!ID.test(id)||request.headers.get("upgrade")?.toLowerCase()!=="websocket"||
       request.headers.get("origin")!=="https://rca.lirtual.dpdns.org"||new URL(request.url).search||
       protocols.length!==2||protocols[0]!=="rca-handoff.v1"||
       !protocols[1]?.startsWith("rca-handoff.")||!/^[A-Za-z0-9_-]{43}$/.test(protocols[1].slice(12)))
      return new Response("Rejected.",{status:400});
    const supplied=await digest(protocols[1].slice(12)),now=Date.now();
    const accepted=await this.state.storage.transaction(async tx=>{
      const record=await tx.get<Handoff>(ACTIVE);
      if(!record||record.request_id!==id||record.state!=="starting"||record.owner_connected||
         record.expires_at<=now||(record.ticket_expires_at??0)<=now||record.ticket_hash!==supplied)return null;
      const [device,epoch]=await Promise.all([
        tx.get<DeviceRecord>("device:"+record.device_id),tx.get<string>("session:epoch:"+record.device_id)]);
      if(epoch!==record.epoch||!device||device.grant_type!=="session"||
         device.session_workflow_name!=="ubuntu"||!await grantCurrent(device,this.sessionCheck))return null;
      const next={...record,owner_connected:true,ticket_hash:undefined,ticket_expires_at:undefined};
      await tx.put(ACTIVE,next);return next;
    });
    if(!accepted||this.state.getWebSockets(OWNER_TAG(id)).some(s=>s.readyState===WebSocket.OPEN))
      return new Response("Unavailable.",{status:409});
    const current=await this.currentDevice(accepted.device_id,accepted.epoch);
    if(!current){await this.finish(id,"failed");return new Response("Session changed.",{status:409});}
    const pair=new WebSocketPair(),client=pair[0],server=pair[1];
    try{
      this.state.acceptWebSocket(server,[OWNER_TAG(id)]);
      server.serializeAttachment({role:"browser_owner",request_id:id,device_id:accepted.device_id,epoch:accepted.epoch});
      server.send(JSON.stringify({kind:"connected",request_id:id,expires_at:accepted.expires_at}));
      current.socket.send(JSON.stringify({kind:"browser_handoff_control",request_id:id,action:"start",seq:0,payload:{}}));
    }catch{
      try{server.close(1011,"handoff unavailable");}catch{/* not accepted */}
      await this.finish(id,"failed");return new Response("Unavailable.",{status:503});
    }
    return new Response(null,{status:101,webSocket:client,headers:{"sec-websocket-protocol":"rca-handoff.v1"}});
  }

  async handleSocketMessage(socket:WebSocket,message:string|ArrayBuffer):Promise<boolean>{
    const a=attached(socket);
    if(a?.role==="browser_owner"&&typeof a.request_id==="string"){
      await this.handleOwnerMessage(socket,a.request_id,message);return true;
    }
    if(typeof a?.device_id==="string"&&typeof a.epoch==="string"){
      if(typeof message==="string"){
        if(!message.includes('"kind":"browser_handoff_')||message.length>protocolLimits.messageBytes)return false;
        let value:unknown;try{value=JSON.parse(message);}catch{return false;}
        // A nested upstream result can contain the same string. Only the
        // top-level handoff envelope is subject to the smaller control budget.
        if(!object(value)||typeof value.kind!=="string"||!value.kind.startsWith("browser_handoff_"))return false;
        if(new TextEncoder().encode(message).byteLength>65_536){socket.close(1008,"invalid handoff");return true;}
        await this.handleAgentMessage(socket,a.device_id,a.epoch,value);return true;
      }
      if(a.browser_handoff_protocol!=="v1")return false;
      await this.handleFrame(socket,a.device_id,a.epoch,message);return true;
    }
    return false;
  }

  private async handleAgentMessage(socket:WebSocket,deviceId:string,epoch:string,value:Record<string,unknown>):Promise<void>{
    const id=value.request_id;
    if(typeof id!=="string"||!ID.test(id)){socket.close(1008,"invalid handoff");return;}
    const record=await this.state.storage.get<Handoff>(ACTIVE);
    if(!record||record.request_id!==id||record.device_id!==deviceId||record.epoch!==epoch||!active(record.state))return;
    const live=await this.currentDevice(deviceId,epoch,false);
    if(record.expires_at<=Date.now()||!live||live.socket!==socket){await this.finish(id,"disconnected");return;}
    if(value.kind==="browser_handoff_ready"){
      if(record.state==="returning")return;
      if(!exact(value,["kind","request_id","tabs"])||!Array.isArray(value.tabs)||value.tabs.length>32||
        !value.tabs.every(t=>object(t)&&exact(t,["target_id","title","url"])&&
          typeof t.target_id==="string"&&/^[a-f0-9]{16,64}$/i.test(t.target_id)&&
          typeof t.title==="string"&&t.title.length<=256&&typeof t.url==="string"&&t.url.length<=2048))return;
      const updated=await this.update(id,deviceId,epoch,r=>r.state==="returning"?r:({...r,state:"active"}));
      if(updated?.state!=="active")return;
      this.ownerSocket(id)?.send(JSON.stringify({kind:"ready",request_id:id,tabs:value.tabs}));return;
    }
    if(value.kind==="browser_handoff_failed"){
      if(!exact(value,["kind","request_id","code"])||
        !HANDOFF_FAILURE_CODES.has(String(value.code)))return;
      await this.finish(id,"failed",String(value.code));
      const owner=this.ownerSocket(id);
      owner?.send(JSON.stringify({kind:"failed",request_id:id,code:value.code}));
      owner?.close(1011,"handoff failed");return;
    }
    if(value.kind==="browser_handoff_returned"){
      if(!exact(value,["kind","request_id"])||record.state!=="returning")return;
      await this.finish(id,"returned");
      this.ownerSocket(id)?.send(JSON.stringify({kind:"returned",request_id:id}));
      this.ownerSocket(id)?.close(1000,"returned");return;
    }
    if(value.kind==="browser_handoff_control_result"){
      if(!exact(value,["kind","request_id","seq","status"])||!Number.isSafeInteger(value.seq)||
        !["accepted","failed"].includes(String(value.status)))return;
      const acknowledged=await this.state.storage.transaction(async tx=>{
        const current=await tx.get<Handoff>(ACTIVE);
        if(!current||current.request_id!==id||current.device_id!==deviceId||current.epoch!==epoch||
          current.state!=="active"||value.seq!==current.last_control_seq||
          Number(value.seq)!==current.last_control_ack_seq+1)return false;
        await tx.put(ACTIVE,{...current,last_control_ack_seq:value.seq as number});return true;
      });
      if(acknowledged)this.ownerSocket(id)?.send(JSON.stringify({kind:"control_result",request_id:id,seq:value.seq,status:value.status}));
    }
  }

  private async handleOwnerMessage(socket:WebSocket,id:string,message:string|ArrayBuffer):Promise<void>{
    if(typeof message!=="string"||message.length>8192){socket.close(1008,"invalid control");return;}
    let value:unknown;try{value=JSON.parse(message);}catch{socket.close(1008,"invalid control");return;}
    if(!object(value)||value.request_id!==id||typeof value.kind!=="string"){socket.close(1008,"invalid control");return;}
    const record=await this.state.storage.get<Handoff>(ACTIVE),a=attached(socket);
    if(!record||record.request_id!==id||!active(record.state)||record.expires_at<=Date.now()||
      record.device_id!==a?.device_id||record.epoch!==a?.epoch||this.ownerSocket(id)!==socket){socket.close(1008,"handoff expired");return;}
    if(record.state==="returning"&&value.kind==="frame_ack")return;
    if(record.state!=="active"){socket.close(1008,"handoff unavailable");return;}
    if(value.kind==="frame_ack"){
      if(!exact(value,["kind","request_id","seq"])||!Number.isSafeInteger(value.seq)||
        value.seq!==record.last_frame_seq||value.seq<=record.last_frame_ack_seq){
        socket.close(1008,"invalid frame acknowledgement");return;
      }
      const acked=await this.state.storage.transaction(async tx=>{
        const current=await tx.get<Handoff>(ACTIVE);
        if(!current||current.request_id!==id||current.epoch!==record.epoch||current.state!=="active"||
          current.last_frame_seq!==value.seq||current.last_frame_ack_seq>=Number(value.seq))return false;
        await tx.put(ACTIVE,{...current,last_frame_ack_seq:value.seq as number});return true;
      });
      if(!acked){socket.close(1008,"frame superseded");return;}
      if(!await this.sendAgent(record,{action:"frame_ack",seq:value.seq})){
        await this.finish(id,"unknown");
      }
      return;
    }
    if(value.kind==="control"&&(value.action==="return"||value.action==="cancel")&&
      exact(value,["kind","request_id","seq","action","payload"])&&object(value.payload)&&exact(value.payload,[])&&
      Number.isSafeInteger(value.seq)&&value.seq===record.last_control_seq+1){
      const state:State=value.action==="return"?"returning":"cancelled";
      const updated=await this.state.storage.transaction(async tx=>{
        const current=await tx.get<Handoff>(ACTIVE);
        if(!current||current.request_id!==id||current.state!=="active"||current.last_control_seq+1!==value.seq||
          current.last_control_ack_seq!==current.last_control_seq)return false;
        await tx.put(ACTIVE,{...current,state,last_control_seq:value.seq as number});return true;
      });
      if(!updated){socket.close(1008,"control superseded");return;}
      if(!await this.sendAgent(record,{action:value.action,seq:value.seq})){
        await this.finish(id,"unknown");
      }
      if(value.action==="cancel"){
        socket.send(JSON.stringify({kind:"cancelled",request_id:id}));
        socket.close(1000,"cancelled");
      }
      return;
    }
    if(value.kind!=="control"||!exact(value,["kind","request_id","seq","action","payload"])||
      !Number.isSafeInteger(value.seq)||value.seq!==record.last_control_seq+1||!validControl(value.action,value.payload)){
      socket.close(1008,"invalid control");return;
    }
    const updated=await this.state.storage.transaction(async tx=>{
      const current=await tx.get<Handoff>(ACTIVE);
      if(!current||current.request_id!==id||current.state!=="active"||
        current.last_control_seq+1!==value.seq||current.last_control_ack_seq!==current.last_control_seq||
        current.expires_at<=Date.now())return false;
      await tx.put(ACTIVE,{...current,last_control_seq:value.seq as number});return true;
    });
    if(!updated){socket.close(1008,"control superseded");return;}
    if(!await this.sendAgent(record,{action:value.action,seq:value.seq,payload:value.payload})){
      await this.finish(id,"unknown");
    }
  }

  private async handleFrame(_socket:WebSocket,deviceId:string,epoch:string,frame:ArrayBuffer):Promise<void>{
    const bytes=new Uint8Array(frame),id=frameId(bytes);
    if(!id||bytes.byteLength<=HEADER||bytes.byteLength>HEADER+FRAME_MAX||
      bytes[HEADER]!==0xff||bytes[HEADER+1]!==0xd8||bytes.at(-2)!==0xff||bytes.at(-1)!==0xd9){
      _socket.close(1008,"invalid browser frame");return;
    }
    const view=new DataView(frame),seq=view.getUint32(20,false),width=view.getUint16(24,false),height=view.getUint16(26,false);
    if(!seq||width<1||width>1600||height<1||height>1200){_socket.close(1008,"invalid browser frame");return;}
    const binding=await this.state.storage.get<Handoff>(ACTIVE);
    if(!binding||binding.request_id!==id||binding.device_id!==deviceId||binding.epoch!==epoch||binding.state!=="active")return;
    const live=await this.currentDevice(deviceId,epoch,false);
    if(!live||live.socket!==_socket||binding.expires_at<=Date.now()){await this.finish(id,"disconnected");return;}
    const record=await this.state.storage.transaction(async tx=>{
      const current=await tx.get<Handoff>(ACTIVE);
      if(!current||current.request_id!==id||current.device_id!==deviceId||current.epoch!==epoch||
        current.state!=="active"||seq<=current.last_frame_seq||
        current.last_frame_seq!==current.last_frame_ack_seq||current.expires_at<=Date.now())return null;
      await tx.put(ACTIVE,{...current,last_frame_seq:seq});return current;
    });
    if(!record)return;
    const owner=this.ownerSocket(id);
    if(!owner){await this.finish(id,"disconnected");return;}
    if(owner.bufferedAmount>OWNER_BUFFER_MAX){
      await this.finish(id,"disconnected");return;
    }
    try{owner.send(frame);}catch{await this.finish(id,"disconnected");}
  }

  private async sendAgent(record:Handoff,message:Record<string,unknown>):Promise<boolean>{
    // Frame acknowledgement is transport flow control, not a new browser
    // operation. All actual input and explicit return recheck Workflow authority.
    const current=await this.currentDevice(record.device_id,record.epoch,message.action!=="frame_ack");
    if(!current)return false;
    try{current.socket.send(JSON.stringify({kind:"browser_handoff_control",request_id:record.request_id,
      action:message.action,seq:message.seq??0,payload:message.payload??{}}));return true;}
    catch{return false;}
  }

  private async update(id:string,deviceId:string,epoch:string,change:(r:Handoff)=>Handoff):Promise<Handoff|null>{
    return this.state.storage.transaction(async tx=>{
      const current=await tx.get<Handoff>(ACTIVE);
      if(!current||current.request_id!==id||current.device_id!==deviceId||current.epoch!==epoch||!active(current.state))return null;
      const next=change(current);await tx.put(ACTIVE,next);return next;
    });
  }

  private async finish(id:string,state:State,failureCode?:string):Promise<void>{
    const record=await this.state.storage.transaction(async tx=>{
      const current=await tx.get<Handoff>(ACTIVE);
      if(!current||current.request_id!==id||!active(current.state))return null;
      const next={...current,state,ticket_hash:undefined,ticket_expires_at:undefined,...(failureCode?{failure_code:failureCode}:{})};
      await tx.put(ACTIVE,next);return next;
    });
    if(record&&(state==="cancelled"||state==="disconnected"||state==="unknown")){
      // Stop only the exact previously authenticated socket, including after
      // grant expiry. A cleanup frame cannot grant a new browser effect.
      const sockets=this.state.getWebSockets(DEVICE_TAG(record.device_id));
      const bound=sockets.find(s=>s.readyState===WebSocket.OPEN&&attached(s)?.epoch===record.epoch);
      try{bound?.send(JSON.stringify({kind:"browser_handoff_control",request_id:id,
        action:"cancel",seq:record.last_control_seq+1,payload:{}}));}catch{/* Agent deadline also bounds cleanup */}
      if(state!=="cancelled"){
        // A terminal disconnect must not leave a stale interactive Owner page.
        try{this.ownerSocket(id)?.close(1011,state==="unknown"?"handoff unconfirmed":"handoff disconnected");}catch{/* already closed */}
      }
    }
  }

  async socketClosed(socket:WebSocket):Promise<void>{
    const a=attached(socket);
    if(a?.role==="browser_owner"&&typeof a.request_id==="string"){
      await this.finish(a.request_id,"cancelled");return;
    }
    if(typeof a?.device_id!=="string"||typeof a.epoch!=="string")return;
    const record=await this.state.storage.get<Handoff>(ACTIVE);
    if(!record||record.device_id!==a.device_id||record.epoch!==a.epoch||!active(record.state))return;
    await this.finish(record.request_id,"disconnected");
  }
}
