import { createHash } from 'node:crypto';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { PRODUCTION_PORTAL_ENDPOINT, scopedPublicMcpFetch } from '../apps/workflow-mcp-worker/src/mcp-public-fetch.ts';

// Temporary Spec #1476 AC6: only this read-only tool may be disabled, for at most 120s.
const PORTAL_ID = 'mcp-portal';
const SERVER = 'transcript';
const NAME = 'search_transcript';
const SEARCH = 'transcript_search_transcript';
const GET = 'transcript_get_transcript';
const SOURCE = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc';
const ARGS = {source: SOURCE, keywords: ['connect the dots']};
const PREIMAGE = '532d318f336a321558e527180ef1be787edb0e6c5302bc01121080894835833f';
const MODIFIED_AT = '2026-12-24T15:06:52.686Z';
const OWNED_OVERRIDE = {name: NAME, enabled: false};
const canonical = value => Array.isArray(value) ? value.map(canonical) :
  value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])) : value;
const digest = value => createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');
const equal = (a,b) => digest(a)===digest(b);
const safe = (event, fields={}) => console.log(event, JSON.stringify(fields));
function check(ok, code) { if(!ok) throw new Error(code); }
function override(value) {
  check(typeof value.name==='string','invalid_override_name');
  return {name:value.name,
    ...(typeof value.portal_enabled==='boolean'?{enabled:value.portal_enabled}:{}),
    ...(typeof value.portal_alias==='string'?{alias:value.portal_alias}:{}),
    ...(typeof value.portal_description==='string'?{description:value.portal_description}:{})};
}
// GET is a merged server/portal view; round-trip only the writable Portal-specific fields.
export function projectPortal(p) {
  check(p?.id===PORTAL_ID && p.hostname==='mcp-portal.lirtual.dpdns.org' &&
    typeof p.name==='string' && typeof p.description==='string' &&
    typeof p.code_mode==='string' && typeof p.secure_web_gateway==='boolean' &&
    Array.isArray(p.servers),'portal_shape_drift');
  const servers=p.servers.map(s=>{
    check(typeof s.server_id==='string'&&typeof s.on_behalf==='boolean'&&
      typeof s.default_disabled==='boolean'&&Array.isArray(s.updated_tools)&&
      Array.isArray(s.updated_prompts),'portal_mapping_shape_drift');
    return {server_id:s.server_id,on_behalf:s.on_behalf,default_disabled:s.default_disabled,
      updated_tools:s.updated_tools.map(override),updated_prompts:s.updated_prompts.map(override)};
  });
  check(new Set(servers.map(s=>s.server_id)).size===servers.length&&servers.some(s=>s.server_id===SERVER),'portal_mapping_identity_drift');
  return {name:p.name,hostname:p.hostname,description:p.description,code_mode:p.code_mode,secure_web_gateway:p.secure_web_gateway,servers};
}
function mapping(config) { return config.servers.find(s=>s.server_id===SERVER); }
function targetOverrides(config) { return mapping(config).updated_tools.filter(t=>t.name===NAME); }
export function disabledConfig(config) {
  check(targetOverrides(config).length===0,'target_override_already_present');
  const next=structuredClone(config); mapping(next).updated_tools.push(OWNED_OVERRIDE); return next;
}
export function restoredConfig(config) {
  const matches=targetOverrides(config);
  if(matches.length===0) return null;
  check(matches.length===1&&equal(matches[0],OWNED_OVERRIDE),'unexpected_target_override');
  const next=structuredClone(config);
  mapping(next).updated_tools=mapping(next).updated_tools.filter(t=>t.name!==NAME);
  return next;
}
export function explicitToolDenial(message) {
  return typeof message==='string'&&/\btool\b/i.test(message)&&
    !/upstream|transport|timed?\s*out|timeout|network|dependency|connection|failed to fetch/i.test(message)&&
    /unknown tool|no such tool|not found|disabled|not (?:allowed|authorized|permitted|enabled)|does not exist|forbidden|access denied/i.test(message);
}
function timeout(ms, deadline=Infinity) {
  const remaining=Math.min(ms,deadline-Date.now());
  check(remaining>0,'phase_deadline_exceeded');
  return AbortSignal.timeout(Math.max(1,Math.floor(remaining)));
}
async function bounded(operation, deadline, ms=10000) {
  const duration=Math.min(ms,deadline-Date.now());
  check(duration>0,'phase_deadline_exceeded');
  let timer;
  try {return await Promise.race([operation(),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('phase_deadline_exceeded')),duration);})]);}
  finally {clearTimeout(timer);}
}
async function run() {
  const {WORKFLOW_MCP_PORTAL_CLIENT_ID:clientId,WORKFLOW_MCP_PORTAL_CLIENT_SECRET:clientSecret,
    CLOUDFLARE_API_TOKEN:cfToken,CLOUDFLARE_ACCOUNT_ID:account}=process.env;
  check(clientId&&clientSecret&&cfToken&&/^[a-f0-9]{32}$/i.test(account??''),'credentials_unavailable');
  const api='https://api.cloudflare.com/client/v4/accounts/'+account+'/access/ai-controls/mcp/portals/'+PORTAL_ID;
  async function cf(method, body, deadline=Infinity) {
    const r=await fetch(api,{method,redirect:'manual',signal:timeout(6000,deadline),
      headers:{authorization:'Bearer '+cfToken,'content-type':'application/json'},
      ...(body?{body:JSON.stringify(body)}:{})});
    // Never return/log the provider body or headers.
    const data=await r.json();
    safe('AC6_CF_RECEIPT',{method,http:r.status,ok:r.ok&&data.success===true});
    check(r.ok&&data.success===true&&data.result,'portal_api_failed');
    return data.result;
  }
  async function phase(label, deadline, mustBeListed, baseline=false, waitForListing=false, callDeadline=deadline) {
    let observed=null, targetReadOnly=false, siblingListed=false, directCount=0, directHttp=0, siblingCount=0;
    const tracked=scopedPublicMcpFetch(PRODUCTION_PORTAL_ENDPOINT,async request=>{
      let payload;
      if(request.method==='POST') {try{payload=await request.clone().json();}catch{}}
      const direct=payload?.method==='tools/call'&&payload.params?.name===SEARCH;
      const sibling=payload?.method==='tools/call'&&payload.params?.name===GET;
      if(direct) {check(equal(payload.params.arguments,ARGS),'unexpected_search_arguments');directCount++;safe('AC6_DIRECT_CALL_SENT',{phase:label,count:directCount});}
      if(sibling) siblingCount++;
      const r=await fetch(new Request(request,{signal:AbortSignal.any([request.signal,timeout(8000,deadline)])}));
      if(direct) directHttp=r.status;
      return r;
    },{clientId,clientSecret},PRODUCTION_PORTAL_ENDPOINT);
    const client=new Client({name:'spec1476-portal-ac6',version:'1.0.0'});
    const transport=new StreamableHTTPClientTransport(new URL(PRODUCTION_PORTAL_ENDPOINT),{fetch:tracked});
    const result={listed:null,siblingListed:false,ready:false,siblingReady:false,denied:false,directCount:0,directHttp:0,siblingCount:0};
    try {
      await bounded(()=>client.connect(transport),deadline);
      // In the propagation experiment, wait for the actual data-plane listing
      // transition first. Then send the fixed raw call even when not listed.
      try {
        const listed=await bounded(()=>client.request({method:'tools/list'}),deadline);
        const targets=listed.tools.filter(t=>t.name===SEARCH);
        const siblings=listed.tools.filter(t=>t.name===GET);
        // A cursor means absence from this page is not the directory transition.
        observed=listed.nextCursor?null:targets.length===0?false:targets.length===1?true:null;
        targetReadOnly=targets.length===1&&targets[0].annotations?.readOnlyHint===true;
        siblingListed=siblings.length===1&&siblings[0].annotations?.readOnlyHint===true;
      } catch { if(baseline&&!waitForListing) throw new Error('baseline_listing_unconfirmed'); }
      result.listed=observed;
      result.siblingListed=siblingListed;
      if(waitForListing&&observed!==mustBeListed) return false;
      if(baseline) check(observed===true&&targetReadOnly&&siblingListed,'baseline_contract_unconfirmed');
      deadline=callDeadline;
      try {
        const answer=await bounded(()=>client.callTool({name:SEARCH,arguments:ARGS}),deadline);
        if(answer.isError) result.denied=answer.content?.some(x=>x.type==='text'&&explicitToolDenial(x.text))===true;
        else {
          const item=answer.content?.find(x=>x.type==='text');
          const value=item?JSON.parse(item.text):null;
          result.ready=value?.status==='ready'&&value.total_hits>0&&value.hits?.some(h=>h.start>0)===true;
        }
      } catch(e) {
        // An explicit protocol-level tool refusal, not a timeout or generic HTTP/transport error.
        result.denied=typeof e?.code==='number'&&e.code<0&&explicitToolDenial(e.message);
      }
      try {
        const answer=await bounded(()=>client.callTool({name:GET,arguments:{source:SOURCE,language:'en'}}),deadline);
        const item=answer.content?.find(x=>x.type==='text');
        const value=!answer.isError&&item?JSON.parse(item.text):null;
        result.siblingReady=value?.status==='ready'&&Array.isArray(value.segments)&&value.segments.length>0;
      } catch {}
    } finally {
      result.directCount=directCount;
      result.directHttp=directHttp;
      result.siblingCount=siblingCount;
      await Promise.race([client.close().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,1000))]);
      safe('AC6_PHASE_RESULT',{phase:label,...result});
    }
    check(result.listed===mustBeListed&&result.siblingListed&&result.siblingReady&&result.siblingCount===1&&
      result.directCount===1&&result.directHttp>=200&&result.directHttp<300&&
      (mustBeListed?result.ready:result.denied&&!result.ready),'phase_result_unconfirmed');
    return true;
  }

  // Each observation uses a new MCP client/transport so an old session's
  // cached tool directory cannot establish propagation. A timeout never calls
  // the target; only an actual successful list showing the transition may.
  async function propagatedPhase(label, listingDeadline, callDeadline, mustBeListed, baseline=false) {
    while(Date.now()<listingDeadline) {
      if(await phase(label, listingDeadline, mustBeListed, baseline, true, callDeadline)) return;
      await new Promise(resolve=>setTimeout(resolve,Math.min(2000,Math.max(0,listingDeadline-Date.now()))));
    }
    safe('AC6_PROPAGATION_UNCONFIRMED',{phase:label});
    throw new Error('propagation_unconfirmed');
  }

  const initial=await cf('GET');
  check(initial.modified_at===MODIFIED_AT&&digest(projectPortal(initial))===PREIMAGE,'preimage_changed_before_baseline');
  safe('AC6_PREIMAGE_VERIFIED',{modifiedAt:initial.modified_at,digest:PREIMAGE});
  await phase('enabled_baseline',Date.now()+45000,true,true);
  const latest=await cf('GET');
  const original=projectPortal(latest);
  check(latest.modified_at===MODIFIED_AT&&digest(original)===PREIMAGE&&
    mapping(original).on_behalf===false&&mapping(original).default_disabled===false,'preimage_changed_before_disable');
  const disabled=disabledConfig(original);
  let started=Date.now(),deadline=started+120000,bodyFailure=false,restored=false;
  safe('AC6_DISABLE_WINDOW_STARTED',{start:new Date(started).toISOString(),deadline:new Date(deadline).toISOString()});
  try {
    await cf('PUT',disabled,started+65000);
    const readBack=projectPortal(await cf('GET',undefined,started+65000));
    check(equal(readBack,disabled),'disable_readback_mismatch');
    safe('AC6_DISABLE_READBACK',{target:SEARCH,disabled:true,otherConfigUnchanged:true});
    await propagatedPhase('disabled_direct',started+65000,started+78000,false);
  } catch { bodyFailure=true; safe('AC6_DISABLED_PHASE_UNCONFIRMED'); }
  finally {
    // For every attempt, including uncertain PUT, first inspect actual latest
    // writable state; remove only the exact override this probe introduced.
    for(let attempt=0;attempt<2&&!restored;attempt++) {
      try {
        const current=projectPortal(await cf('GET',undefined,deadline));
        const next=restoredConfig(current);
        if(next) {
          // Recheck complete current writable state immediately prior to PUT.
          const fresh=projectPortal(await cf('GET',undefined,deadline));
          check(equal(current,fresh),'restore_preimage_changed');
          await cf('PUT',next,deadline);
          const after=projectPortal(await cf('GET',undefined,deadline));
          check(equal(after,next)&&targetOverrides(after).length===0,'restore_readback_mismatch');
          restored=true;
          safe('AC6_RESTORE_READBACK',{target:SEARCH,restored:true,originalConfig:equal(after,original),elapsedMs:Date.now()-started});
          if(!equal(after,original)) bodyFailure=true;
        } else {
          // Unknown disable result or independent fallback: read again before
          // treating absence as recovery; never blindly repeat an unknown PUT.
          await new Promise(resolve=>setTimeout(resolve,2000));
          const after=projectPortal(await cf('GET',undefined,deadline));
          check(targetOverrides(after).length===0,'late_disable_observed');
          restored=true;
          safe('AC6_RESTORE_READBACK',{target:SEARCH,restored:true,originalConfig:equal(after,original),elapsedMs:Date.now()-started,alreadyAbsent:true});
          if(!equal(after,original))bodyFailure=true;
        }
      } catch {safe('AC6_RECOVERY_RECONCILE',{attempt:attempt+1});}
    }
  }
  check(restored&&Date.now()-started<=120000,'restore_unconfirmed_or_deadline_exceeded');
  const restoredStarted=Date.now();
  await propagatedPhase('restored',restoredStarted+65000,restoredStarted+80000,true,true);
  const final=projectPortal(await cf('GET'));
  check(targetOverrides(final).length===0&&equal(final,original),'final_portal_state_drift');
  check(!bodyFailure,'disabled_phase_unconfirmed');
  safe('AC6_PORTAL_NATIVE_EXECUTION_PASS',{target:SEARCH});
}
if(import.meta.main) {
  try {await run();}
  catch {console.error('AC6_ACCEPTANCE_FAILED_OR_UNCONFIRMED');process.exitCode=1;}
  finally {process.exit(process.exitCode??0);}
}
