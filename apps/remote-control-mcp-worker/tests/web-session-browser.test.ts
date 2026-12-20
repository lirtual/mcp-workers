import assert from "node:assert/strict";
import test from "node:test";
import vm from "node:vm";
import {handleWebSessionBrowser} from "../src/web-session-browser.ts";
const origin="https://rca.lirtual.dpdns.org";
const config={CLERK_PUBLISHABLE_KEY:"pk_live_"+Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),CLERK_OWNER_USER_ID:"user_fixture",SESSION_DOMAIN:"sessions.example.invalid"};
const target="https://chrome.sessions.example.invalid";
const state="s".repeat(43),challenge="c".repeat(43),code="a".repeat(43);
const start={attempt_id:"123e4567-e89b-42d3-a456-426614174000",session_url:target,state,challenge};
const read=async(r:Request,limit:number)=>{const s=await r.text();return s.length<=limit?s:null;};
test("browser route is fixed origin, no query, no-store and rejects unauthenticated issuance",async()=>{
 let calls=0;const owner=()=>({fetch:async()=>{calls++;return new Response("{}");}}) as unknown as DurableObjectStub;
 const h=(r:Request)=>handleWebSessionBrowser(r,config,owner,read);
 assert.equal((await h(new Request(origin+"/web-session?target=x"))).status,404);
 assert.equal((await h(new Request("https://evil.test/web-session"))).status,404);
 const r=await h(new Request(origin+"/web-session"));assert.equal(r.status,200);assert.equal(r.headers.get("cache-control"),"no-store");
 const script=/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(await r.text())?.[1];assert.ok(script);assert.doesNotThrow(()=>new vm.Script(script));
 for(const request of [
  new Request(origin+"/web-session/issue",{method:"POST",headers:{origin,"content-type":"application/json"},body:JSON.stringify(start)}),
  new Request(origin+"/web-session/issue",{method:"POST",headers:{origin:target,"content-type":"application/json"},body:JSON.stringify(start)}),
  new Request(origin+"/web-session/redeem",{method:"POST",headers:{origin:target,"content-type":"application/json"},body:"{}"}),
 ])assert.ok([401,403].includes((await h(request)).status));
 assert.equal(calls,0);
});
test("only narrow server-side redemption is sent to the existing DO",async()=>{
 const {challenge:_,...rest}=start;let calls=0;
 const payload={...rest,code,verifier:"v".repeat(43)};
 const owner=()=>({fetch:async(url:string,init:RequestInit)=>{calls++;assert.equal(url,"https://device.internal/web-session/redeem");assert.deepEqual(JSON.parse(String(init.body)),payload);return Response.json({allowed:true});}}) as unknown as DurableObjectStub;
 const h=(r:Request)=>handleWebSessionBrowser(r,config,owner,read);
 const req=(p:unknown)=>new Request(origin+"/web-session/redeem",{method:"POST",headers:{"content-type":"application/json"},body:JSON.stringify(p)});
 assert.equal((await h(req({...payload,extra:true}))).status,400);
 assert.equal((await h(req({...payload,session_url:"https://fixture.trycloudflare.com"}))).status,400);
 assert.equal((await h(req(payload))).status,200);
 assert.equal(calls,1);
});
test("existing signed-in Owner browser exchanges exactly once, returns to exact target fragment",async()=>{
 const r=await handleWebSessionBrowser(new Request(origin+"/web-session"),config,()=>null,read);
 const script=/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(await r.text())?.[1];assert.ok(script);
 const map=new Map<string,string>();let sdk:{onload?:()=>Promise<void>}|undefined,returned="",requests=0;
 const status={textContent:""};
 const location={hash:"#"+new URLSearchParams(start).toString(),pathname:"/web-session",assign:()=>assert.fail("valid login must not redirect"),replace:(s:string)=>{returned=s;}};
 vm.runInNewContext(script,{
  document:{getElementById:()=>status,createElement:()=>({setAttribute(){}}),head:{appendChild:(s:typeof sdk)=>{sdk=s;}}},
  location,history:{replaceState(){location.hash="";}},sessionStorage:{getItem:(k:string)=>map.get(k)??null,setItem:(k:string,v:string)=>map.set(k,v),removeItem:(k:string)=>map.delete(k)},
  Clerk:{isSignedIn:true,session:{getToken:async()=>"synthetic-token"},load:async()=>{}},URLSearchParams,AbortSignal,
  setTimeout:()=>1,clearTimeout:()=>{},Date,
  fetch:async(path:string,init:RequestInit)=>{requests++;assert.equal(path,"/web-session/issue");assert.deepEqual(JSON.parse(String(init.body)),start);return Response.json({session_url:target,state,code});}
 });
 assert.ok(sdk?.onload);await sdk.onload();
 assert.equal(requests,1);assert.equal(map.size,0);assert.equal(returned,target+"/_session/callback#"+new URLSearchParams({code,state}).toString());
});

test('configured fixed browser origin is emitted and accepted; foreign domain is rejected before DO',async()=>{
 const domain='sessions.example.invalid';
 const cfg={...config,SESSION_DOMAIN:domain};
 let calls=0;
 const owner=()=>({fetch:async()=>{calls++;return Response.json({allowed:true});}}) as unknown as DurableObjectStub;
 const h=(r:Request)=>handleWebSessionBrowser(r,cfg,owner,read);
 const page=await h(new Request(origin+'/web-session'));
 const script=/<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(await page.text())?.[1];
 assert.ok(script);assert.doesNotThrow(()=>new vm.Script(script));
 assert.ok(script.includes('https://chrome.'+domain));
 assert.ok(!script.includes('https://ubuntu.'+domain));
 const payload={attempt_id:start.attempt_id,state,code,verifier:'v'.repeat(43)};
 const req=(session_url:string)=>new Request(origin+'/web-session/redeem',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify({...payload,session_url})});
 assert.equal((await h(req('https://chrome.'+domain))).status,200);
 assert.equal((await h(req('https://chrome.'+domain+'.evil.test'))).status,400);
 assert.equal(calls,1);
});
