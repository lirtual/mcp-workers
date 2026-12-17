// Read-only verification of the current unified Actions binding and gate.
import {pathToFileURL} from 'node:url';
import {resolve} from 'node:path';
import {verifyConsumerBinding} from './reviewed-actions-provider-pin.mjs';
const fail=(reason)=>{throw Error('Workflow Actions cutover blocked: '+reason);};
export function verifyUnifiedActionsBindings(bindings){
 // #1431: the active preflight may still use the exact Configuration RPC
 // that this release removes. Keep the published Consumer check strict.
 const legacy=Array.isArray(bindings)?bindings.filter(b=>b.name==='CONFIGURATION'):[];
 if(legacy.length!==0){
  const [binding]=legacy;
  if(legacy.length!==1||binding.type!=='service'||
     binding.service!=='configuration-worker'||binding.entrypoint!=='ConfigurationEntrypoint'||
     (binding.environment!==undefined&&binding.environment!=='production'))
   fail('legacy Configuration binding does not match the approved cutover baseline');
 }
 verifyConsumerBinding({bindings:legacy.length===1?bindings.filter(b=>b!==legacy[0]):bindings});
 return true;
}
export function verifyActionsCutoverReadback(currentBindings,rawD1){
 verifyUnifiedActionsBindings(currentBindings);
 if(!Array.isArray(rawD1)||rawD1.length!==1||rawD1[0]?.success!==true||
    rawD1[0]?.results?.length!==1)fail('D1 fence read unavailable');
 const gate=rawD1[0].results[0];
 if(!['open','frozen'].includes(gate?.gate_state))fail('D1 fence row missing');
 return {gate:gate.gate_state,physical_drain_proven:false};
}
// A read-only D1/native snapshot cannot prove that an old ingress is blocked.
// Owner's separately authorized, externally performed ingress quiescence is
// an explicit prerequisite, not something this script silently assumes.
export function requireIngressQuiescence(value){
 if(value!=='true')fail('maintenance requires independently verified ingress quiescence');
 return true;
}
// Native instances retain their originally compiled Workflow version.
// A D1 fence in NEW source cannot stop dispatch by a still-live OLD instance.
// Only a bounded read of official status counts is accepted; missing counts
// or pagination metadata fail closed.
export const NONTERMINAL_NATIVE_STATUSES=Object.freeze([
 'queued','running','paused','waiting','waitingForPause','rollingBack'
]);
export function verifyNativeInstanceResponse(status,body,allowedIds=[]){
 if(!NONTERMINAL_NATIVE_STATUSES.includes(status))fail('unsupported native status');
 const info=body?.result_info;
 // An empty current page is not an empty inventory if another page exists.
 // Cloudflare's total_count is deprecated; require no results AND no next cursor.
 if(body?.success!==true||!Array.isArray(body.result)||
    !Number.isSafeInteger(info?.count)||info.count!==body.result.length||
    (info?.cursor!==undefined&&info.cursor!==null&&info.cursor!=='')||
    (info?.next_cursor!==undefined&&info.next_cursor!==null&&info.next_cursor!=='')||
    (info?.total_count!==undefined&&(!Number.isSafeInteger(info.total_count)||info.total_count<0))||
    (info?.total_pages!==undefined&&(!Number.isSafeInteger(info.total_pages)||info.total_pages>1)))
  fail('native inventory incomplete');
 if((info.total_count!==undefined&&info.total_count!==body.result.length)||
    body.result.some(item=>typeof item?.id!=='string'||!allowedIds.includes(item.id))||
    new Set(body.result.map(item=>item.id)).size!==body.result.length)
  fail('native Workflow instances are still '+status+' outside the reviewed Ready exception');
 return true;
}
export async function checkNativeWorkflowRelease(account,headers,allowedIds,fetcher=fetch){
 for(const status of NONTERMINAL_NATIVE_STATUSES){
  const url=new URL('https://api.cloudflare.com/client/v4/accounts/'+account+
   '/workflows/workflow-mcp-orchestrator/instances');
  url.searchParams.set('status',status);
  url.searchParams.set('per_page','100');
  let res;
  try{res=await fetcher(url,{redirect:'manual',headers,signal:AbortSignal.timeout(30000)});}
  catch(error){
   if(error?.name==='TimeoutError'||error?.name==='AbortError')
    fail('native status inventory request timed out for '+status);
   throw error;
  }
  if(!res.ok)fail('native status inventory request failed for '+status);
  verifyNativeInstanceResponse(status,await res.json(),allowedIds);
 }
 return true;
}

export function checkNativeWorkflowDrain(account,headers,fetcher=fetch){
 return checkNativeWorkflowRelease(account,headers,[],fetcher);
}

async function main(){
 const account=process.env.CLOUDFLARE_ACCOUNT_ID,token=process.env.CLOUDFLARE_API_TOKEN;
 if(!/^[a-f0-9]{32}$/i.test(account??'')||!token)fail('read credential unavailable');
 const res=await fetch(`https://api.cloudflare.com/client/v4/accounts/${account}/workers/scripts/workflow-mcp-worker/settings`,{
  redirect:'manual',headers:{authorization:'Bearer '+token,accept:'application/json'},
  signal:AbortSignal.timeout(15000)});
 if(!res.ok)fail('runtime inventory request failed');
 const current=await res.json();
 if(current?.success!==true||!Array.isArray(current?.result?.bindings))
  fail('runtime inventory unavailable');
 const chunks=[];for await(const part of process.stdin)chunks.push(part);
 let parsed;try{parsed=JSON.parse(Buffer.concat(chunks).toString('utf8'));}
 catch{fail('D1 fence read malformed');}
 verifyActionsCutoverReadback(current.result.bindings,parsed);
 console.log('Existing unified Actions binding: D1 fence state verified; native-instance drain was not checked');
}
if(process.argv[1]&&pathToFileURL(resolve(process.argv[1])).href===import.meta.url)
 main().catch(e=>{console.error(e.message);process.exitCode=1;});
