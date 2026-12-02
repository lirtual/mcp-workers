import { renderPage } from "@mcp-workers/ui";
import { clerkScriptSources, clerkConnectSources, clerkFrameSources, clerkWorkerSources, clerkBrowserSdk, clerkOwnerSignInUrl, clerkOwnerOrigin,
  clerkOwnerConfigured, verifyClerkOwner, type ClerkOwnerConfig } from "./clerk-owner-session.ts";

const ROOT="/browser-handoff";
const headers={"cache-control":"no-store, max-age=0","pragma":"no-cache","referrer-policy":"no-referrer",
  "x-content-type-options":"nosniff","x-frame-options":"DENY","cross-origin-resource-policy":"same-origin",
  "permissions-policy":"camera=(), microphone=(), geolocation=()"};
const json=(body:object,status=200)=>Response.json(body,{status,headers});
const exact=(v:Record<string,unknown>,keys:string[])=>Object.keys(v).sort().join(",")===[...keys].sort().join(",");
const object=(v:unknown):v is Record<string,unknown>=>Boolean(v)&&typeof v==="object"&&!Array.isArray(v);
export function isBrowserHandoffPath(path:string):boolean{
  return path===ROOT||path===ROOT+"/devices"||path===ROOT+"/start"||/^\/browser-handoff\/ws\/[a-f0-9-]{36}$/.test(path);
}
function page(config:ClerkOwnerConfig):Response{
  const nonce=crypto.randomUUID().replaceAll("-","");
  const cfg=JSON.stringify({sdk:clerkBrowserSdk,key:config.CLERK_PUBLISHABLE_KEY,
    login:clerkOwnerSignInUrl(ROOT),devices:ROOT+"/devices",start:ROOT+"/start"}).replace(/</g,"\\u003c");
  const script=`
const cfg=${cfg},el=id=>document.getElementById(id),status=el("status");
let ws=null,rid=null,seq=0,stopped=false,lastMove=0,frameReady=false,pendingSeq=0,returning=false;
const queue=[],heldKeys=new Map();
let composing=false;
function clearText(){el("text").value="";composing=false;el("type").disabled=false;}

const targetMatch=/^#device=([a-f0-9-]{36})$/.exec(location.hash);
const requestedDevice=targetMatch?.[1]||null;
function say(s){status.textContent=s;}
async function token(){if(!Clerk.session)throw Error("Owner session unavailable");const t=await Clerk.session.getToken();if(!t)throw Error("Owner session unavailable");return t;}
async function post(path,body){const t=await token();const r=await fetch(path,{method:"POST",credentials:"omit",redirect:"manual",
 headers:{Authorization:"Bearer "+t,"Content-Type":"application/json"},body:JSON.stringify(body)});
 let d={};try{d=await r.json()}catch{}if(!r.ok)throw Error(d.error||"Request unavailable");return d;}
function pumpInput(){
 if(!ws||ws.readyState!==WebSocket.OPEN||pendingSeq||!queue.length)return;
 const item=queue.shift();pendingSeq=++seq;
 ws.send(JSON.stringify({kind:"control",request_id:rid,seq:pendingSeq,action:item.action,payload:item.payload}));
}
function cancel(reason){
 queue.length=0;heldKeys.clear();clearText();returning=true;frameReady=false;el("control").hidden=true;
 if(ws&&ws.readyState===WebSocket.OPEN)ws.close(1000,"Owner cancelled");
 stopped=true;say(reason||"Cancellation requested. Agent must rediscover the browser before further automation.");
}
function send(action,payload={}){
 if(!ws||ws.readyState!==WebSocket.OPEN||returning)return false;
 if(action!=="return"&&action!=="select_tab"&&!frameReady)return false;
 const last=queue.at(-1);
 if(action==="pointer"&&payload.phase==="move"&&last?.action==="pointer"&&last.payload.phase==="move"){
   last.payload=payload;return true;
 }
 if(queue.length>=8){cancel("Input could not keep up. Handoff cancelled; Agent must rediscover.");return false;}
 if(action==="return")returning=true;
 if(action==="select_tab")frameReady=false;
 queue.push({action,payload});pumpInput();return true;
}
async function draw(buffer){
 const b=new Uint8Array(buffer),v=new DataView(buffer);
 if(b.length<32||String.fromCharCode(...b.slice(0,4))!=="RCH1")return;
 const hex=rid.replaceAll("-","");if([...hex.match(/../g)].some((x,i)=>parseInt(x,16)!==b[i+4]))return;
 const n=v.getUint32(20,false),w=v.getUint16(24,false),h=v.getUint16(26,false);
 if(!n||!w||!h||b[28]!==255||b[29]!==216)return;
 try{const bmp=await createImageBitmap(new Blob([b.slice(28)],{type:"image/jpeg"}));
  const c=el("screen");if(bmp.width!==w||bmp.height!==h){bmp.close();throw Error("Frame dimensions changed");}
  c.width=bmp.width;c.height=bmp.height;c.getContext("2d").drawImage(bmp,0,0);bmp.close();
  if(ws&&ws.readyState===WebSocket.OPEN&&!returning){
    ws.send(JSON.stringify({kind:"frame_ack",request_id:rid,seq:n}));frameReady=true;
  }
 }catch{cancel("Unable to display browser frame. Handoff cancelled.");}
}
async function start(device,button){
 button.disabled=true;say("Starting managed browser…");
 try{const r=await post(cfg.start,{device_id:device});rid=r.request_id;seq=0;pendingSeq=0;returning=false;stopped=false;frameReady=false;queue.length=0;heldKeys.clear();
 el("devices").hidden=true;
 const scheme=location.protocol==="https:"?"wss:":"ws:";
 ws=new WebSocket(scheme+"//"+location.host+"/browser-handoff/ws/"+rid,["rca-handoff.v1","rca-handoff."+r.ticket]);ws.binaryType="arraybuffer";
 ws.onopen=()=>say("Connected. Waiting for the managed browser…");
 ws.onerror=()=>say("Browser connection failed.");
 ws.onclose=()=>{queue.length=0;heldKeys.clear();clearText();frameReady=false;returning=true;if(!stopped){el("control").hidden=true;say("Browser connection closed. Agent must rediscover before further automation.");}};
 ws.onmessage=e=>{if(e.data instanceof ArrayBuffer){void draw(e.data);return;}let m;try{m=JSON.parse(e.data)}catch{return;}
  if(m.kind==="ready"){frameReady=false;const select=el("tabs");select.replaceChildren();for(const t of m.tabs||[]){
   const o=document.createElement("option");o.value=t.target_id;o.textContent=(t.title||"Untitled")+" · "+(t.url||"");select.append(o);}
   el("control").hidden=false;say("You control the managed browser. Return control when finished.");}
  if(m.kind==="failed"){stopped=true;frameReady=false;queue.length=0;el("control").hidden=true;say("Managed browser unavailable ("+(/^[a-z_]{1,64}$/.test(m.code??"")?m.code:"unknown")+"). Agent must rediscover before further automation.");}
  if(m.kind==="cancelled"){stopped=true;el("control").hidden=true;say("Handoff cancelled.");}
  if(m.kind==="returned"){stopped=true;el("control").hidden=true;say("Control returned to Agent.");}
  if(m.kind==="disconnected"){stopped=true;el("control").hidden=true;say("Agent disconnected.");}
  if(m.kind==="control_result"){
    if(m.seq!==pendingSeq||m.status!=="accepted"){cancel("Browser input unconfirmed; no retry.");return;}
    pendingSeq=0;pumpInput();
  }
 };
 }catch(e){button.disabled=false;say(e.message||"Unable to start handoff.");}
}
`;
  const scriptRest=`
async function refresh(){say("Checking active Ubuntu Sessions…");const list=el("device-list");list.replaceChildren();
 const data=await post(cfg.devices,{});const eligible=(data.devices||[]).filter(v=>!requestedDevice||v.device_id===requestedDevice);for(const v of eligible){
  const row=document.createElement("p"),b=document.createElement("button");row.textContent=v.name+" · Run "+v.run_id+" · Attempt "+v.run_attempt+" ";
  b.className="button primary";b.textContent="Take over";b.onclick=()=>void start(v.device_id,b);row.append(b);list.append(row);}
 el("devices").hidden=false;say(eligible.length?"Choose the active Session.":"The requested capable Ubuntu Session is unavailable.");}
function point(e){const r=el("screen").getBoundingClientRect();return{x:Math.max(0,Math.min(1,(e.clientX-r.left)/r.width)),y:Math.max(0,Math.min(1,(e.clientY-r.top)/r.height))};}
function pointerButton(e){if(e.type==="pointermove"){if(e.buttons&1)return "left";if(e.buttons&2)return "right";if(e.buttons&4)return "middle";return "none";}
 return e.button===1?"middle":e.button===2?"right":e.button===0?"left":"none";}
const c=el("screen");
c.addEventListener("pointerdown",e=>{c.setPointerCapture(e.pointerId);c.focus({preventScroll:true});send("pointer",{...point(e),phase:"down",button:pointerButton(e),pointer_type:e.pointerType==="touch"?"touch":"mouse"});});
c.addEventListener("pointermove",e=>{if(!e.buttons)return;const now=performance.now();if(now-lastMove<40)return;lastMove=now;
 send("pointer",{...point(e),phase:"move",button:pointerButton(e),pointer_type:e.pointerType==="touch"?"touch":"mouse"});});
c.addEventListener("pointercancel",()=>cancel("Pointer interaction interrupted. Handoff cancelled."));
c.addEventListener("pointerup",e=>send("pointer",{...point(e),phase:"up",button:pointerButton(e),pointer_type:e.pointerType==="touch"?"touch":"mouse"}));
c.addEventListener("wheel",e=>{e.preventDefault();send("scroll",{...point(e),delta_x:e.deltaX,delta_y:e.deltaY});},{passive:false});
// The canvas is focused only by deliberate interaction. Local OS shortcuts
// (including screenshot keys) are not remote webpage input. A blur may
// swallow keyup; release only keys actually forwarded to this handoff.
function releaseKeys(){
 for(const [id,k] of heldKeys){heldKeys.delete(id);send("key",{phase:"up",...k});}
}
function localKey(e){return e.metaKey||e.key==="Meta"||e.code.startsWith("Meta")||e.key==="PrintScreen"||e.code==="PrintScreen";}
c.addEventListener("keydown",e=>{
 if(localKey(e)||e.isComposing||!frameReady||returning||!ws||ws.readyState!==WebSocket.OPEN)return;
 e.preventDefault();const k={key:e.key,code:e.code},id=e.code||e.key;
 heldKeys.set(id,k);send("key",{phase:"down",...k});
});
c.addEventListener("keyup",e=>{
 const id=e.code||e.key,k=heldKeys.get(id);if(!k)return;
 heldKeys.delete(id);e.preventDefault();send("key",{phase:"up",...k});
});
c.addEventListener("blur",releaseKeys);
window.addEventListener("blur",releaseKeys);
const textInput=el("text"),typeButton=el("type");
textInput.addEventListener("compositionstart",()=>{composing=true;typeButton.disabled=true;});
textInput.addEventListener("compositionend",()=>{composing=false;typeButton.disabled=false;});
el("hide-text").onchange=()=>{if(composing){el("hide-text").checked=textInput.type==="password";return;}textInput.type=el("hide-text").checked?"password":"text";textInput.focus();};
function submitText(){if(!composing&&textInput.value&&send("insert_text",{text:textInput.value}))clearText();}
el("tabs").onchange=()=>{releaseKeys();clearText();send("select_tab",{target_id:el("tabs").value});};
typeButton.onclick=submitText;
textInput.addEventListener("keydown",e=>{if(e.key==="Enter"&&!e.isComposing&&!composing&&e.keyCode!==229){e.preventDefault();submitText();}});
el("return").onclick=()=>{releaseKeys();clearText();if(send("return"))say("Returning control to Agent…");};
el("cancel").onclick=()=>cancel();
el("refresh").onclick=()=>void refresh().catch(e=>say(e.message));
el("login").onclick=()=>location.assign(cfg.login+(requestedDevice?encodeURIComponent("#device="+requestedDevice):""));
const sdk=document.createElement("script");sdk.src=cfg.sdk;sdk.crossOrigin="anonymous";sdk.setAttribute("data-clerk-publishable-key",cfg.key);
sdk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn===false&&!Clerk.session){el("login").hidden=false;say("Sign in as the configured Owner.");return;}
 if(Clerk.isSignedIn!==true||!Clerk.session)throw Error();await refresh();}catch{say("Owner authentication unavailable. Sign in with the configured Clerk account.");}};
sdk.onerror=()=>say("Clerk could not be loaded.");document.head.appendChild(sdk);
`;
  const html=renderPage({title:"RCA Browser Handoff",label:"Remote Control Agent",heading:"Browser handoff",
    width:"wide",nonce,noReferrer:true,content:`
<p id="status" class="status" role="status" aria-live="polite">Preparing Owner session…</p>
<button class="button primary" id="login" hidden>Sign in with Clerk</button>
<section class="panel" id="devices" hidden><h2>Available Ubuntu Sessions</h2><div id="device-list"></div><button class="button" id="refresh">Refresh</button></section>
<section class="panel" id="control" hidden><label for="tabs">Browser tab</label><select id="tabs"></select>
<div class="browser-frame"><canvas id="screen" tabindex="0" aria-label="Remote browser"
 style="display:block;max-width:100%;height:auto;touch-action:none"></canvas></div>
<div class="row"><input id="text" type="text" autocomplete="off" autocapitalize="none" spellcheck="false" aria-label="Text to type into the browser" placeholder="Text to type into the browser"><button class="button" id="type">Type</button></div>
<label><input id="hide-text" type="checkbox" autocomplete="off"> Hide text (passwords)</label>
<p class="muted">Typed text is sent directly to the browser and is not saved here.</p>
<div class="row"><button class="button primary" id="return">Return control to Agent</button><button class="button" id="cancel">Cancel handoff</button></div></section>`,script:script+scriptRest});
  return new Response(html,{headers:{...headers,"content-type":"text/html; charset=utf-8",
    "content-security-policy":"default-src 'none'; script-src 'nonce-"+nonce+"' "+clerkScriptSources+
      "; connect-src 'self' wss://"+new URL(clerkOwnerOrigin).host+" "+clerkConnectSources+
      "; worker-src "+clerkWorkerSources+"; frame-src "+clerkFrameSources+"; style-src 'self' 'unsafe-inline'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
}

export async function handleBrowserHandoff(
  request:Request,config:ClerkOwnerConfig,getOwner:()=>DurableObjectStub|null,
  readBounded:(request:Request,maxBytes:number)=>Promise<string|null>,
):Promise<Response>{
  const url=new URL(request.url),path=url.pathname;
  if(url.origin!==clerkOwnerOrigin||!clerkOwnerConfigured(config))return json({error:"not_found"},404);
  if(path===ROOT){if(request.method!=="GET"||url.search)return json({error:"method_not_allowed"},405);return page(config);}
  const ws=/^\/browser-handoff\/ws\/([a-f0-9-]{36})$/.exec(path);
  if(ws){
    const protocols=request.headers.get("sec-websocket-protocol")??"";
    if(request.method!=="GET"||url.search||request.headers.get("origin")!==clerkOwnerOrigin||
      request.headers.get("upgrade")?.toLowerCase()!=="websocket"||protocols.length>256||
      protocols.split(",").map(x=>x.trim()).length!==2)return json({error:"bad_request"},400);
    const owner=getOwner();if(!owner)return json({error:"unavailable"},503);
    try{return await owner.fetch("https://device.internal/browser-handoff/ws/"+ws[1],{
      headers:{upgrade:"websocket",origin:clerkOwnerOrigin,"sec-websocket-protocol":protocols}});}
    catch{return json({error:"unavailable"},503);}
  }
  if((path!==ROOT+"/devices"&&path!==ROOT+"/start")||url.search)return json({error:"not_found"},404);
  if(request.method!=="POST")return json({error:"method_not_allowed"},405);
  if(request.headers.get("origin")!==clerkOwnerOrigin)return json({error:"invalid_origin"},403);
  if(!await verifyClerkOwner(request,config))return json({error:"unauthorized"},401);
  if(request.headers.get("content-type")?.split(";",1)[0]?.trim().toLowerCase()!=="application/json")
    return json({error:"unsupported_media_type"},415);
  const raw=await readBounded(request,4096);if(raw===null)return json({error:"bad_request"},400);
  let input:unknown;try{input=JSON.parse(raw);}catch{return json({error:"bad_request"},400);}
  if(!object(input))return json({error:"bad_request"},400);
  const body=input as Record<string,unknown>;
  if(path.endsWith("/devices")?!exact(body,[]):!exact(body,["device_id"])||
    (path.endsWith("/start")&&(typeof body.device_id!=="string"||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(body.device_id))))
    return json({error:"bad_request"},400);
  const owner=getOwner();if(!owner)return json({error:"unavailable"},503);
  try{const response=await owner.fetch("https://device.internal"+path,{
    method:"POST",headers:{"content-type":"application/json"},body:raw});
    return json(await response.json() as object,response.status);}
  catch{return json({error:"unavailable"},503);}
}
