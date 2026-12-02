// Loopback-only synthetic authority adapter. No production credentials or
// bindings. Everything below the two identity boundaries is the real Worker.
import worker, {DeviceCoordinator as RealCoordinator} from "../../src/worker.ts";
import {clerkOwnerOrigin,clerkBrowserSdk} from "../../src/clerk-owner-session.ts";
const attempt="11111111-1111-4111-8111-111111111111";
type LocalEnv=Env & {DEVICE_COORDINATOR: DurableObjectNamespace; FIXTURE_EXPIRES: string};
export class DeviceCoordinator extends RealCoordinator {
  constructor(state:DurableObjectState,env:LocalEnv) {
    super(state,{WORKFLOW_SESSION_AUTHORIZATION:{
      async authorizeSessionAttempt(input){
        if(input.attempt_id!==attempt ||
          (input.oidc_jwt!==undefined && input.oidc_jwt!=="synthetic-local-enrollment-token-only"))return {allowed:false};
        return {allowed:true,attempt_id:attempt,github_run_id:123,github_run_attempt:1,
          workflow_name:"ubuntu",expires_at:Number(env.FIXTURE_EXPIRES)};
      }
    }});
  }
}
export default {async fetch(request:Request,env:LocalEnv){
  const url=new URL(request.url),path=url.pathname;
  if(url.hostname!=="127.0.0.1")return new Response(null,{status:403});
  const owner=env.DEVICE_COORDINATOR.get(env.DEVICE_COORDINATOR.idFromName("single-owner-v2"));
  const config={...env,CLERK_OWNER_USER_ID:"user_fixture",
    CLERK_PUBLISHABLE_KEY:"pk_live_"+btoa("clerk.lirtual.dpdns.org$")};
  if(path==="/fixture/site")return new Response('<!doctype html><title>Owner fixture</title><input id="target" style="font-size:24px"><button id="button" onclick="this.dataset.clicked=1">Click</button>',{headers:{"content-type":"text/html"}});
  if(path==="/fixture/clerk.js")return new Response(
    "window.Clerk={isSignedIn:true,load:async()=>{},session:{getToken:async()=>"+
    JSON.stringify(env.MCP_ACCESS_TOKEN)+"}};",
    {headers:{"content-type":"application/javascript","cache-control":"no-store"}});
  if(path==="/browser-handoff"){
    const page=await worker.fetch(new Request(clerkOwnerOrigin+path),config);
    const headers=new Headers(page.headers);
    headers.set("content-security-policy",(headers.get("content-security-policy")??"").replace("script-src ","script-src 'self' "));
    // Only the synthetic Clerk SDK source changes; run the actual page script.
    return new Response((await page.text()).replaceAll(clerkBrowserSdk,"/fixture/clerk.js"),
      {status:page.status,headers});
  }
  if(path==="/browser-handoff/devices"||path==="/browser-handoff/start"){
    if(request.method!=="POST"||request.headers.get("authorization")!=="Bearer "+env.MCP_ACCESS_TOKEN)
      return new Response(null,{status:401});
    return owner.fetch("https://device.internal"+path,{method:"POST",
      headers:{"content-type":"application/json"},body:await request.text()});
  }
  if(path.startsWith("/browser-handoff/ws/")){
    const h=new Headers(request.headers);h.set("origin",clerkOwnerOrigin);
    return worker.fetch(new Request(clerkOwnerOrigin+path,{headers:h}),config);
  }
  return worker.fetch(request,env);
}};
