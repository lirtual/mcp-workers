import { renderPage } from "@mcp-workers/ui";
import { clerkOwnerConfigured,clerkOwnerOrigin,clerkIssuer,clerkOwnerSignInUrl,clerkBrowserSdk,clerkScriptSources,clerkConnectSources,clerkFrameSources,clerkWorkerSources,verifyClerkOwner,type ClerkOwnerConfig } from "./clerk-owner-session.ts";
import { parseWebSessionStart,parseWebSessionRedeem,browserSessionOrigins } from "./web-session-code.ts";

const base="/web-session",issue=base+"/issue",redeem=base+"/redeem";
const headers={"cache-control":"no-store","referrer-policy":"no-referrer","x-content-type-options":"nosniff","x-frame-options":"DENY"};
const json=(status:number,error:string)=>Response.json({error},{status,headers});
export function isWebSessionPath(path:string){return path===base||path===issue||path===redeem;}

function page(key:string,domain?:string):Response{
 const nonce=crypto.randomUUID().replaceAll("-","");
 const config=JSON.stringify({sdk:clerkBrowserSdk,key,issue,origins:browserSessionOrigins(domain),login:clerkOwnerSignInUrl(base)});
 const html=renderPage({title:"Authorize web session",label:"Remote Control Agent",heading:"Authorize web session",nonce,
 content:'<p id="status" class="status" role="status" aria-live="polite">Preparing authorization…</p>',
 script:`
const config=${config},status=document.getElementById("status");
const key="rca-web-session",pattern=/^[A-Za-z0-9_-]{43}$/;
let pending,stopped=false,timer;
function finish(message){stopped=true;clearTimeout(timer);status.textContent=message;try{sessionStorage.removeItem(key)}catch{}}
function valid(p){return p&&/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(p.attempt_id)&& (config.origins.includes(p.session_url)||/^https:\\\/\\\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\\.trycloudflare\\.com$/.test(p.session_url))&&pattern.test(p.state)&&pattern.test(p.challenge)&&Number.isSafeInteger(p.expires)&&p.expires>Date.now();}
try{
 const fragment=location.hash.slice(1);
 history.replaceState(null,"",location.pathname);
 if(fragment){
   sessionStorage.removeItem(key);
   const q=new URLSearchParams(fragment);
   pending={attempt_id:q.get("attempt_id"),session_url:q.get("session_url"),state:q.get("state"),challenge:q.get("challenge"),expires:Date.now()+300000,signInAttempted:false};
   if(valid(pending))sessionStorage.setItem(key,JSON.stringify(pending));
 }else pending=JSON.parse(sessionStorage.getItem(key)||"null");
 if(!valid(pending))finish("Open the original session link again.");
}catch{finish("Unable to prepare authorization.");}
if(!stopped){
 const script=document.createElement("script");script.src=config.sdk;script.crossOrigin="anonymous";script.setAttribute("data-clerk-publishable-key",config.key);
 timer=setTimeout(()=>finish("Authorization timed out. Open the session link again."),25000);
 script.onerror=()=>finish("Clerk unavailable. Open the session link again.");
 script.onload=async()=>{
  if(stopped)return;
  try{
   await Clerk.load();if(stopped||!valid(pending))return finish("Authorization expired.");
   if(Clerk.isSignedIn===false&&!Clerk.session){
    if(pending.signInAttempted)return finish("Owner sign-in was not confirmed. Open the session link again.");
    pending.signInAttempted=true;sessionStorage.setItem(key,JSON.stringify(pending));clearTimeout(timer);
    return location.assign(config.login);
   }
   if(Clerk.isSignedIn!==true||!Clerk.session)return finish("Owner identity unavailable.");
   const token=await Clerk.session.getToken();
   if(stopped||!valid(pending)||!token)return finish("Owner authorization unavailable.");
   const {attempt_id,session_url,state,challenge}=pending;
   sessionStorage.removeItem(key);
   const r=await fetch(config.issue,{method:"POST",redirect:"manual",credentials:"omit",signal:AbortSignal.timeout(15000),headers:{Authorization:"Bearer "+token,"Content-Type":"application/json"},body:JSON.stringify({attempt_id,session_url,state,challenge})});
   if(stopped||!r.ok)return finish("Session authorization denied or unavailable. Open the original link again.");
   const a=await r.json();
   if(stopped||!valid(pending)||a.session_url!==session_url||a.state!==state||!pattern.test(a.code))return finish("Session authorization unavailable.");
   clearTimeout(timer);stopped=true;
   location.replace(session_url+"/_session/callback#"+new URLSearchParams({code:a.code,state}).toString());
  }catch{finish("Authorization could not be confirmed. Open the original link again.");}
 };
 document.head.appendChild(script);
}
`});
 return new Response(html,{headers:{...headers,"content-type":"text/html; charset=utf-8",
 "content-security-policy":"default-src 'none'; script-src 'nonce-"+nonce+"' "+clerkScriptSources+
 "; connect-src 'self' "+clerkConnectSources+"; worker-src "+clerkWorkerSources+"; frame-src "+clerkFrameSources+
 "; style-src 'self' 'unsafe-inline'; img-src 'self' data: "+clerkIssuer+"; frame-ancestors 'none'; base-uri 'none'; form-action 'none'"}});
}

export async function handleWebSessionBrowser(request:Request,config:ClerkOwnerConfig & {SESSION_DOMAIN?:string},
 getOwner:()=>DurableObjectStub|null,readBounded:(request:Request,maxBytes:number)=>Promise<string|null>):Promise<Response>{
 const url=new URL(request.url);
 if(url.origin!==clerkOwnerOrigin||url.search||!clerkOwnerConfigured(config))return json(404,"not_found");
 if(url.pathname===base)return request.method==="GET"?page(config.CLERK_PUBLISHABLE_KEY!,config.SESSION_DOMAIN):json(405,"method_not_allowed");
 if(url.pathname!==issue&&url.pathname!==redeem)return json(404,"not_found");
 if(request.method!=="POST")return json(405,"method_not_allowed");
 if(url.pathname===issue){
  if(request.headers.get("origin")!==clerkOwnerOrigin)return json(403,"forbidden");
  if(!await verifyClerkOwner(request,config))return json(401,"unauthorized");
 }else if(request.headers.has("origin")||request.headers.has("authorization")||request.headers.has("cookie"))return json(403,"forbidden");
 if(request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase()!=="application/json")return json(415,"invalid_request");
 let parsed;
 try{
  const raw=await readBounded(request,4096);if(raw===null)return json(400,"invalid_request");
  parsed=(url.pathname===issue?parseWebSessionStart:parseWebSessionRedeem)(JSON.parse(raw),config.SESSION_DOMAIN);
 }catch{return json(400,"invalid_request");}
 if(!parsed)return json(400,"invalid_request");
 const owner=getOwner();if(!owner)return json(503,"authorization_unavailable");
 try{
  const response=await owner.fetch("https://device.internal"+url.pathname,{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(parsed)});
  return new Response(response.body,{status:response.status,headers:{...headers,"content-type":"application/json"}});
 }catch{return json(503,"authorization_unavailable");}
}
