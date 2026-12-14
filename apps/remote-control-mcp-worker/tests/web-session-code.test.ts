import assert from "node:assert/strict";
import test from "node:test";
import { issueWebSessionCode,redeemWebSessionCode } from "../src/web-session-code.ts";
import { createHash } from "node:crypto";

const domain="sessions.example.invalid";
const target={attempt_id:"123e4567-e89b-42d3-a456-426614174000",session_url:"https://code-server."+domain};
const verifier=Buffer.alloc(32,1).toString("base64url");
const start={...target,state:Buffer.alloc(32,2).toString("base64url"),challenge:createHash("sha256").update(verifier).digest("base64url")};
function fixture(){
 const map=new Map<string,unknown>();let tail=Promise.resolve();
 const io={get:async(k:string)=>structuredClone(map.get(k)),put:async(k:string,v:unknown)=>{map.set(k,structuredClone(v));},delete:async(k:string)=>map.delete(k)};
 const store={...io,transaction<T>(fn:(tx:typeof io)=>Promise<T>):Promise<T>{
  const next=tail.then(()=>fn(io));tail=next.then(()=>{},()=>{});return next;
 }} as unknown as Parameters<typeof issueWebSessionCode>[0];
 let calls=0;
 const current={...target,allowed:true,workflow_name:"code-server",github_run_id:123,github_run_attempt:1,expires_at:Date.now()+300_000};
 const authorize=async()=>{calls++;return current;};
 const issue=(p:unknown=start)=>issueWebSessionCode(store,authorize,p,domain);
 const redeem=(p:unknown)=>redeemWebSessionCode(store,authorize,p,domain);
 return {map,store,current,authorize,issue,redeem,calls:()=>calls};
}
test("opaque code is hashed at rest and concurrent redemption succeeds at most once",async()=>{
 const f=fixture(),result=await f.issue();assert.equal(result.status,200);
 const code=(result.body as {code:string}).code;
 assert.match(code,/^[A-Za-z0-9_-]{43}$/);
 assert.ok(!JSON.stringify([...f.map]).includes(code));
 const request={...target,state:start.state,code,verifier};
 const results=await Promise.all([f.redeem(request),f.redeem(request)]);
 assert.deepEqual(results.map(r=>r.status).sort(),[200,403]);
 assert.equal(f.map.size,0);
 const before=f.calls();assert.equal((await f.redeem(request)).status,403);assert.equal(f.calls(),before);
});
test("wrong verifier, state, locator, Attempt or unknown code does not call physical authority",async()=>{
 const f=fixture(),r=await f.issue(),code=(r.body as {code:string}).code;
 const request={...target,state:start.state,code,verifier};
 const before=f.calls();
 for(const change of [{verifier:start.state},{state:verifier},{code:verifier},{session_url:"https://other.trycloudflare.com"},{attempt_id:"223e4567-e89b-42d3-a456-426614174000"}]){
  assert.equal((await f.redeem({...request,...change})).status,403);
 }
 assert.equal(f.calls(),before);
 assert.equal((await f.redeem(request)).status,200);
});
test("expired code, changed physical identity/deadline and cancellation deny",async t=>{
 let now=Date.now();t.mock.method(Date,"now",()=>now);
 for(const change of [{allowed:false},{github_run_attempt:2},{expires_at:now+100_000}]){
  const f=fixture(),r=await f.issue();
  Object.assign(f.current,change);
  assert.equal((await f.redeem({...target,state:start.state,code:(r.body as {code:string}).code,verifier})).status,403);
 }
 const f=fixture(),r=await f.issue();
 now+=60_001;
 assert.equal((await f.redeem({...target,state:start.state,code:(r.body as {code:string}).code,verifier})).status,403);
 assert.equal((await f.issue()).status,200);
 assert.equal(Object.keys([...f.map.values()][0] as object).length,1,"expired records pruned on issue");
});
test("code issue is bounded and invalid input/authority fail closed",async()=>{
 const f=fixture();
 for(const invalid of [
  {...start,session_url:target.session_url+"/"},
  {...start,session_url:"https://legacy.trycloudflare.com"},
  {...start,extra:true},
  {...start,challenge:"short"},
 ])assert.equal((await f.issue(invalid)).status,403);
 for(let i=0;i<16;i++)assert.equal((await f.issue()).status,200);
 assert.equal((await f.issue()).status,429);
 const g=fixture();g.current.allowed=false;assert.equal((await g.issue()).status,403);
 assert.equal((await issueWebSessionCode(g.store,async()=>{throw Error("unavailable")},start,domain)).status,503);
});


test("redeem failures have bounded internal reason without secrets or changed public response",async t=>{
 const logs:unknown[][]=[];
 t.mock.method(console,"info",(...args:unknown[])=>{logs.push(args);});
 const f=fixture();
 const r=await f.issue(),code=(r.body as {code:string}).code;
 const request={...target,state:start.state,code,verifier};
 assert.equal((await f.redeem({...request,verifier:start.state})).status,403);
 assert.equal((await f.redeem({...request,state:verifier})).status,403);
 assert.equal((await f.redeem({...request,code:verifier})).status,403);
 f.current.allowed=false;
 assert.equal((await f.redeem(request)).status,403);
 f.current.allowed=true;
 f.current.github_run_attempt=2;
 assert.equal((await f.redeem(request)).status,403);
 f.current.github_run_attempt=1;
 assert.equal((await f.redeem(request)).status,200);
 assert.deepEqual(logs.map(l=>(l[1] as {reason:string}).reason),[
  "pkce_mismatch","context_mismatch","unknown_code",
  "current_authority_denied","authority_changed"]);
 assert.ok(logs.every(l=>l[0]==="web_session.redeem_denied"));
 for(const value of [code,verifier,start.state,start.challenge,target.attempt_id,target.session_url])
  assert.ok(!JSON.stringify(logs).includes(value),"diagnostics must not contain request or identity values");
});


test("redeem records dependency failure separately without disclosing request values",async t=>{
 const logs:unknown[][]=[];
 t.mock.method(console,"info",(...args:unknown[])=>{logs.push(args);});
 const f=fixture(),issued=await f.issue();
 const code=(issued.body as {code:string}).code;
 const failure=await redeemWebSessionCode(f.store,async()=>{throw Error("untrusted sensitive details");},
  {...target,state:start.state,code,verifier},domain);
 assert.deepEqual(failure,{status:503,body:{error:"authorization_unavailable"}});
 assert.deepEqual(logs,[["web_session.redeem_denied",{reason:"dependency_unavailable"}]]);
 assert.ok(!JSON.stringify(logs).includes("untrusted sensitive details"));
 assert.ok(!JSON.stringify(logs).includes(code));
});

test("Chrome uses the existing one-time PKCE exchange without admitting other workflow names",async()=>{
 const chromeUrl="https://chrome."+domain,chromeStart={...start,session_url:chromeUrl};
 const chrome=fixture();
 Object.assign(chrome.current,{workflow_name:"chrome",session_url:chromeUrl});
 const issued=await chrome.issue(chromeStart);
 assert.equal(issued.status,200);
 const code=(issued.body as {code:string}).code;
 const request={...target,session_url:chromeUrl,state:start.state,code,verifier};
 assert.equal((await chrome.redeem(request)).status,200);
 const other=fixture();
 other.current.workflow_name="ubuntu";
 assert.equal((await other.issue()).status,403);
 Object.assign(other.current,{workflow_name:"chrome",session_url:chromeUrl});
 const pending=await other.issue(chromeStart);
 assert.equal(pending.status,200);
 other.current.workflow_name="openlist";
 assert.equal((await other.redeem({...request,code:(pending.body as {code:string}).code})).status,403);
});


test("Ubuntu code is bound to the RCA-authorized GUI generation even when the URL is reused",async()=>{
 const url="https://ubuntu."+domain,input={...start,session_url:url};
 const f=fixture();
 const generation="3".repeat(32);
 Object.assign(f.current,{workflow_name:"ubuntu",session_url:url,gui_generation:generation});
 const issued=await f.issue(input);
 assert.equal(issued.status,200);
 const request={...target,session_url:url,state:start.state,code:(issued.body as {code:string}).code,verifier};
 Object.assign(f.current,{gui_generation:"4".repeat(32)});
 assert.equal((await f.redeem(request)).status,403);
 Object.assign(f.current,{gui_generation:generation,allowed:false});
 assert.equal((await f.redeem(request)).status,403);
 Object.assign(f.current,{allowed:true});
 assert.equal((await f.redeem(request)).status,200);
 const g=fixture(),chromeUrl="https://chrome."+domain;
 Object.assign(g.current,{workflow_name:"ubuntu",session_url:url,gui_generation:"invalid"});
 assert.equal((await g.issue(input)).status,403);
 Object.assign(g.current,{workflow_name:"chrome",session_url:chromeUrl,gui_generation:generation});
 assert.equal((await g.issue({...start,session_url:chromeUrl})).status,403);
});

test('fixed URL is not authority: exact service, Attempt, Run and GUI generation remain bound',async()=>{
 const domain='sessions.example.invalid',url='https://ubuntu.'+domain;
 const f=fixture(),input={...start,session_url:url};
 Object.assign(f.current,{session_url:url,workflow_name:'ubuntu',gui_generation:'3'.repeat(32)});
 const issue=(p:unknown=input)=>issueWebSessionCode(f.store,f.authorize,p,domain);
 const r=await issue();assert.equal(r.status,200);
 const req={...target,session_url:url,state:start.state,code:(r.body as {code:string}).code,verifier};
 for(const invalid of [url+'/','https://ubuntu.'+domain+'.evil.test','https://openlist.'+domain])
  assert.equal((await issue({...input,session_url:invalid})).status,403);
 Object.assign(f.current,{gui_generation:'4'.repeat(32)});
 assert.equal((await redeemWebSessionCode(f.store,f.authorize,req,domain)).status,403);
 Object.assign(f.current,{gui_generation:'3'.repeat(32),github_run_id:124});
 assert.equal((await redeemWebSessionCode(f.store,f.authorize,req,domain)).status,403);
 Object.assign(f.current,{github_run_id:123});
 assert.equal((await redeemWebSessionCode(f.store,f.authorize,req,domain)).status,200);
 Object.assign(f.current,{workflow_name:'chrome',gui_generation:undefined});
 assert.equal((await issue()).status,403);
});
