/** Browser ingress admission only; never grants RCA device or MCP authority. */
const LEGACY_ORIGIN=/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
// Keep old live Sessions during the coordinated cutover only.
export function validBrowserSessionOrigin(value:unknown,domain?:string,service?:string):value is string {
 if(typeof value!=="string")return false;
 if(LEGACY_ORIGIN.test(value))return true;
 if(!domain||! /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain))return false;
 const names=["code-server","chrome","ubuntu"];
 return names.some(name=>(service===undefined||service===name)&&value==="https://"+name+"."+domain);
}
export function browserSessionOrigins(domain?:string):string[]{
 return ["code-server","chrome","ubuntu"].map(name=>"https://"+name+"."+domain).filter(origin=>validBrowserSessionOrigin(origin,domain));
}
const ATTEMPT=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const RANDOM=/^[A-Za-z0-9_-]{43}$/;
const RECORD_KEY="web-session:codes";
const MAX_PENDING=16;
const CODE_TTL=60_000;
type Store=Pick<DurableObjectStorage,"get"|"put"|"delete"|"transaction">;
export type Target={attempt_id:string;session_url:string};
export type Start=Target & {state:string;challenge:string};
type Redeem=Target & {state:string;code:string;verifier:string};
type Admission=Target & {allowed:true;github_run_id:number;github_run_attempt:number;expires_at:number;workflow_name:"code-server"|"chrome"|"ubuntu";gui_generation?:string};
export type AuthorizeWebSession=(target:Target)=>Promise<unknown>;
type RecordEntry=Start & {github_run_id:number;github_run_attempt:number;deadline:number;expires_at:number;gui_generation?:string};
type Records=Record<string,RecordEntry>;
const denied=()=>({status:403,body:{error:"authorization_denied"}});
const unavailable=()=>({status:503,body:{error:"authorization_unavailable"}});
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==="object"&&!Array.isArray(x);
const exact=(x:Record<string,unknown>,keys:string[])=>Object.keys(x).sort().join(",")===keys.sort().join(",");
const randomString=(x:unknown):x is string=>typeof x==="string"&&RANDOM.test(x);
const positive=(x:unknown):x is number=>typeof x==="number"&&Number.isSafeInteger(x)&&x>0;
const b64=(bytes:Uint8Array)=>btoa(String.fromCharCode(...bytes)).replaceAll("+","-").replaceAll("/","_").replace(/=+$/,"");
async function hash(value:string){return b64(new Uint8Array(await crypto.subtle.digest("SHA-256",new TextEncoder().encode(value))));}
function target(x:Record<string,unknown>,domain?:string):x is Record<string,unknown>&Target{
 return typeof x.attempt_id==="string"&&ATTEMPT.test(x.attempt_id)&&validBrowserSessionOrigin(x.session_url,domain);
}
export function parseWebSessionStart(x:unknown,domain?:string):Start|null{
 if(!object(x)||!exact(x,["attempt_id","session_url","state","challenge"])||!target(x,domain)||!randomString(x.state)||!randomString(x.challenge))return null;
 return {attempt_id:x.attempt_id,session_url:x.session_url,state:x.state,challenge:x.challenge};
}
export function parseWebSessionRedeem(x:unknown,domain?:string):Redeem|null{
 if(!object(x)||!exact(x,["attempt_id","session_url","state","code","verifier"])||!target(x,domain)||!randomString(x.state)||!randomString(x.code)||!randomString(x.verifier))return null;
 return {attempt_id:x.attempt_id,session_url:x.session_url,state:x.state,code:x.code,verifier:x.verifier};
}
function admission(x:unknown,t:Target,domain?:string):Admission|null{
 if(!object(x)||x.allowed!==true||x.attempt_id!==t.attempt_id||x.session_url!==t.session_url||(x.workflow_name!=="code-server"&&x.workflow_name!=="chrome"&&x.workflow_name!=="ubuntu")||
    (x.workflow_name==="ubuntu"?(typeof x.gui_generation!=="string"||!/^[a-f0-9]{32}$/.test(x.gui_generation)):x.gui_generation!==undefined)||
    !validBrowserSessionOrigin(t.session_url,domain,x.workflow_name)||!positive(x.github_run_id)||!positive(x.github_run_attempt)||!positive(x.expires_at)||x.expires_at<=Date.now())return null;
 return {allowed:true,attempt_id:t.attempt_id,session_url:t.session_url,workflow_name:x.workflow_name,github_run_id:x.github_run_id,github_run_attempt:x.github_run_attempt,expires_at:x.expires_at,...(x.workflow_name==="ubuntu"?{gui_generation:x.gui_generation as string}:{})};
}
function prune(records:Records,now:number):Records{
 return Object.fromEntries(Object.entries(records).filter(([,r])=>r.expires_at>now));
}
function matches(r:RecordEntry|undefined,input:Redeem,ch:string,now:number):r is RecordEntry{
 return !!r&&r.expires_at>now&&r.deadline>now&&r.attempt_id===input.attempt_id&&r.session_url===input.session_url&&r.state===input.state&&r.challenge===ch;
}
function sameAuthority(r:RecordEntry,a:Admission){
 return r.github_run_id===a.github_run_id&&r.github_run_attempt===a.github_run_attempt&&r.deadline===a.expires_at&&r.gui_generation===a.gui_generation;
}
export async function issueWebSessionCode(store:Store,authorize:AuthorizeWebSession,input:unknown,domain?:string){
 const start=parseWebSessionStart(input,domain);if(!start)return denied();
 try{
  const a=admission(await authorize({attempt_id:start.attempt_id,session_url:start.session_url}),start,domain);
  if(!a)return denied();
  const code=b64(crypto.getRandomValues(new Uint8Array(32))),digest=await hash(code);
  return await store.transaction(async tx=>{
   const now=Date.now(),records=prune(await tx.get<Records>(RECORD_KEY)??{},now);
   if(a.expires_at<=now)return denied();
   if(Object.keys(records).length>=MAX_PENDING||Object.hasOwn(records,digest))return {status:429,body:{error:"authorization_busy"}};
   records[digest]={...start,github_run_id:a.github_run_id,github_run_attempt:a.github_run_attempt,deadline:a.expires_at,...(a.gui_generation?{gui_generation:a.gui_generation}:{}),expires_at:Math.min(now+CODE_TTL,a.expires_at)};
   await tx.put(RECORD_KEY,records);
   return {status:200,body:{code,state:start.state,session_url:start.session_url}};
  });
 }catch{return unavailable();}
}
// Keep denial details inside existing Worker logs, not public response bodies.
type RedeemFailure="invalid_input"|"unknown_code"|"expired_code"|"context_mismatch"|
 "pkce_mismatch"|"current_authority_denied"|"authority_changed"|
 "consumption_race";
const rejectRedeem=(reason:RedeemFailure)=>{
 console.info("web_session.redeem_denied",{reason});
 return denied();
};
const unavailableRedeem=()=>{
 console.info("web_session.redeem_denied",{reason:"dependency_unavailable"});
 return unavailable();
};

export async function redeemWebSessionCode(store:Store,authorize:AuthorizeWebSession,input:unknown,domain?:string){
 const req=parseWebSessionRedeem(input,domain);if(!req)return rejectRedeem("invalid_input");
 try{
  const [digest,ch]=await Promise.all([hash(req.code),hash(req.verifier)]);
  // Reject unknown codes/verifiers before any GitHub/Workflow I/O.
  const record=(await store.get<Records>(RECORD_KEY))?.[digest];
  if(!record)return rejectRedeem("unknown_code");
  const now=Date.now();
  if(record.expires_at<=now||record.deadline<=now)return rejectRedeem("expired_code");
  if(record.attempt_id!==req.attempt_id||record.session_url!==req.session_url||
     record.state!==req.state)return rejectRedeem("context_mismatch");
  if(record.challenge!==ch)return rejectRedeem("pkce_mismatch");
  const a=admission(await authorize({attempt_id:req.attempt_id,session_url:req.session_url}),req,domain);
  if(!a)return rejectRedeem("current_authority_denied");
  if(!sameAuthority(record,a))return rejectRedeem("authority_changed");
  return await store.transaction(async tx=>{
   const now=Date.now(),records=prune(await tx.get<Records>(RECORD_KEY)??{},now);
   const current=records[digest];
   if(!matches(current,req,ch,now)||!sameAuthority(current,a)||
      current.expires_at!==record.expires_at||a.expires_at<=now)
     return rejectRedeem("consumption_race");
   delete records[digest];
   if(Object.keys(records).length)await tx.put(RECORD_KEY,records);else await tx.delete(RECORD_KEY);
   return {status:200,body:{allowed:true,attempt_id:a.attempt_id,session_url:a.session_url,github_run_id:a.github_run_id,github_run_attempt:a.github_run_attempt,expires_at:a.expires_at}};
  });
 }catch{return unavailableRedeem();}
}
