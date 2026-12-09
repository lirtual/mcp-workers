import { CLERK_ACCOUNT_PORTAL, CLERK_BROWSER_SDK, CLERK_CONNECT_SOURCES,
  CLERK_FRAME_SOURCES, CLERK_ISSUER, CLERK_PUBLISHABLE_KEY, CLERK_SCRIPT_SOURCES,
  CLERK_WORKER_SOURCES } from '@mcp-workers/portal-auth/clerk-public';
import { verifyClerkOwner } from '@mcp-workers/portal-auth/clerk-owner';
import { renderPage } from '@mcp-workers/ui';
import { isOwnerUiId, ownerUiDuration, ownerUiSessionTargetMatches } from './owner-ui-contract.ts';
import { WorkflowService, StateError, type Env } from './store.ts';

export const WORKFLOW_OWNER_ORIGIN = 'https://workflow.lirtual.dpdns.org';
const base = '/owner-api';
const headers = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
};
export interface OwnerControl {
  listDevices(): Promise<unknown>;
  startSessionCommand(input: { device_id: string; attempt_id: string; run_id: number;
    run_attempt: number; action: string; request_id: string; operation_id: string }): Promise<unknown>;
  sessionOperationStatus(input: { device_id: string; attempt_id: string; run_id:number;
    run_attempt:number;operation_id:string }):Promise<unknown>;
  readSessionCommand(input: { device_id: string; attempt_id: string; run_id: number;
    run_attempt: number; session_id: string }): Promise<unknown>;
}

function json(status: number, error: string) {
  return Response.json({ error }, { status, headers });
}

async function boundedBody(request: Request): Promise<unknown | null> {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return null;
  try {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 4096) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch { return null; }
}

async function ownerRequest(request: Request, env: Env): Promise<boolean> {
  if (new URL(request.url).origin !== WORKFLOW_OWNER_ORIGIN ||
      request.headers.get('origin') !== WORKFLOW_OWNER_ORIGIN) return false;
  return verifyClerkOwner(request, env, WORKFLOW_OWNER_ORIGIN);
}

function signInUrl(): string {
  return CLERK_ACCOUNT_PORTAL + '/sign-in?redirect_url=' + encodeURIComponent(WORKFLOW_OWNER_ORIGIN + '/');
}

function page(): Response {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const config = JSON.stringify({ sdk: CLERK_BROWSER_SDK,
    key: CLERK_PUBLISHABLE_KEY, signIn: signInUrl(), api: base });
  const script = `
const config=${config};
const status=document.getElementById('status'),details=document.getElementById('details'),feedback=document.getElementById('feedback');
const api=(path,body={})=>Clerk.session.getToken().then(token=>fetch(config.api+path,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)}));
let busy=false,timer,observedState=null,canStart=false,chromeState='unchecked',chromeTimer=null,chromeChecks=0;
function show(message){feedback.textContent=message;feedback.hidden=!message;}
function showState(message){status.textContent=message;}
function element(id,value){document.getElementById(id).textContent=value==null?'':String(value);}
function chromePending(){return Object.keys(current().session_ops||{}).some(action=>action.startsWith('browser-'));}
function chromeProgress(action){return action==='browser-open'?'Opening Chrome…':action==='browser-close'?'Closing Chrome…':'Checking Chrome…';}
function setBusy(value){
 busy=value;
 for(const button of document.querySelectorAll('button[data-action]'))button.disabled=value||button.dataset.unavailable==='true'||(button.dataset.action?.startsWith('browser-')&&chromePending());
 document.getElementById('start-button').disabled=value||!canStart;
 document.getElementById('operation-reconcile').disabled=value;
}
function renderChrome(){
 const open=document.getElementById('browser-open'),check=document.getElementById('browser-status'),close=document.getElementById('browser-close');
 const allowed=document.getElementById('chrome').hidden===false;
 open.hidden=!allowed||chromeState!=='closed';
 check.hidden=!allowed||!['unchecked','starting','closing','unknown','failed','busy','unavailable'].includes(chromeState);
 close.hidden=!allowed||chromeState!=='ready';
}
function renderStop(){
 const pending=['pending','checking','stopping','unknown'].includes(current().last_stop_state);
 document.getElementById('normal-stop').hidden=pending;
 document.getElementById('stop-status').hidden=!current().last_stop_request;
}
function current(){return JSON.parse(sessionStorage.getItem('workflow-owner-session')||'{}');}
function save(key,value){const data=current();data[key]=value;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function target(){const s=observedState?.session,d=observedState?.device;if(!s?.attempt_id||!Number.isSafeInteger(s.github_run_id)||!Number.isSafeInteger(s.github_run_attempt)||!d?.device_id)return null;return {attempt_id:s.attempt_id,github_run_id:s.github_run_id,github_run_attempt:s.github_run_attempt,device_id:d.device_id};}
function targetKey(t){return t?[t.attempt_id,t.github_run_id,t.github_run_attempt,t.device_id].join(':'):'';}
function bindSession(t){if(!t)return;const data=current(),key=targetKey(t);if(data.target_key!==key){clearTimeout(chromeTimer);chromeChecks=0;if(data.target_key)show('');data.target_key=key;data.session_ops={};delete data.last_stop_state;delete data.last_stop_request;chromeState='unchecked';sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}}
function newId(){return crypto.randomUUID().replaceAll('-','');}
function pendingIntent(action){const data=current(),ops=data.session_ops||{},prior=ops[action];if(prior?.state==='unknown')return prior;const id=newId(),intent={request_id:id,operation_id:'web-'+id,state:'unknown'};ops[action]=intent;data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));return intent;}
function updateIntent(action,intent){const data=current(),ops=data.session_ops||{};ops[action]=intent;data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function finishIntent(action){const data=current(),ops=data.session_ops||{};delete ops[action];data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function clearOperation(action){const data=current(),ops=data.session_ops||{};delete ops[action];data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));document.getElementById('operation-reconcile').hidden=Object.keys(ops).length===0;}
function reconcileRunIntent(state,recovered){const data=current(),intent=data.run_intent;if(!intent)return recovered;const run=recovered||state.recent_runs?.find(x=>x.run_id===intent.run_id);if(run?.run_id){intent.run_id=run.run_id;intent.published_version_id=run.published_version_id;intent.start_state=run.start_state;intent.recorded_outcome=run.recorded_outcome;intent.error_code=run.error_code;intent.state='accepted';if(state.session?.run_id!==run.run_id&&['succeeded','failed','indeterminate','cancelled'].includes(run.recorded_outcome))delete data.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}return run||null;}
async function refresh(){if(busy||document.hidden)return;setBusy(true);if(!observedState)showState('Checking Session…');try{
 const savedIntent=current().run_intent;const response=await api('/state',savedIntent?.key?{idempotency_key:savedIntent.key}:{});if(!response.ok)throw new Error('state_unavailable');const state=await response.json();
 const previous=current().target_key||'',priorLink=document.getElementById('browser-link');observedState=state;const activeTarget=target(),activeKey=targetKey(activeTarget);bindSession(activeTarget);const trackedStart=current().run_intent;const recoveredRun=reconcileRunIntent(state,state.run_recovery);
 const session=state.session,allowed=Boolean(activeTarget&&session?.recorded_state==='ready'&&state.device?.status==='online'&&state.device?.capability_hints?.shell==='reported_enabled');
 if(!activeTarget||previous!==activeKey||!allowed){priorLink.hidden=true;priorLink.removeAttribute('href');chromeState='unchecked';}
 const pendingOps=current().session_ops||{};document.getElementById('operation-reconcile').hidden=!activeTarget||Object.keys(pendingOps).length===0;
 details.hidden=false;

 if(recoveredRun&&trackedStart&&(!state.session||state.session.run_id===recoveredRun.run_id)&&(!feedback.textContent||feedback.textContent.startsWith('Start')||feedback.textContent.startsWith('Run outcome')))show(!state.session&&recoveredRun.recorded_outcome==='failed'?'Ubuntu failed to start.':'Start: '+recoveredRun.start_state+' / '+recoveredRun.recorded_outcome);
 document.getElementById('ssh').hidden=!session?.private_hostname;
 element('ssh-command',session?.private_hostname?'ssh runner@'+session.private_hostname:'');
 canStart=!session&&state.workflow?.state==='active';document.getElementById('start-wrap').hidden=!canStart;
 document.getElementById('duration-wrap').hidden=!canStart||!state.duration?.available;
 const durationInput=document.getElementById('duration');if(durationInput.dataset.initialized!=='true'){durationInput.value=String(state.duration?.default||300);durationInput.dataset.initialized='true';}
 durationInput.hidden=!state.duration?.available;
 document.getElementById('chrome').hidden=!allowed;document.getElementById('stop').hidden=!allowed;
 for(const id of ['browser-open','browser-status','browser-close','normal-stop','stop-status']){const button=document.getElementById(id);button.dataset.unavailable=String(!allowed);button.disabled=!allowed||busy;}
 renderChrome();renderStop();
 const slot=state.slots?.find(s=>s.run_id===session?.run_id&&(!session?.step_id||s.step_id===session.step_id));
 showState(session?(String(session.recorded_state||'unknown').replace(/^./,c=>c.toUpperCase())+' · RCA '+(state.device?.status||'unknown')+(slot?' · Slot #'+slot.slot+' / 4':'')):(state.workflow?.state==='active'?'No active Ubuntu Session':'Ubuntu Workflow unavailable.'));
 }catch{canStart=false;chromeState='unchecked';const link=document.getElementById('browser-link');link.hidden=true;link.removeAttribute('href');details.hidden=false;document.getElementById('start-wrap').hidden=true;document.getElementById('chrome').hidden=true;document.getElementById('stop').hidden=true;showState('Session state unavailable. Refresh before taking an action.');}finally{setBusy(false);followChrome();}}
function displayCommand(action,text,status='completed',exitCode=0){
 const link=document.getElementById('browser-link');
 if(action==='browser-open'||action==='browser-status'||action==='browser-close'){
  link.hidden=true;link.removeAttribute('href');
  if(status==='failed'){chromeState='unknown';show('Chrome command failed (exit code '+exitCode+'). Check its status.');renderChrome();return;}
  const value=String(text||'').trim();
  if(value.startsWith('ready ')){
   const raw=value.slice(6).trim();
   try{
    const url=new URL(raw);
    if(url.protocol==='https:'&&url.origin===raw&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.pathname==='/'&&/^[a-z0-9-]+\\.trycloudflare\\.com$/.test(url.hostname)){
     chromeState='ready';link.href=url.href;link.textContent='Open Chrome';link.hidden=false;show('Chrome is ready.');renderChrome();return;
    }
   }catch{}
   chromeState='unknown';show('Chrome link could not be verified. Check Chrome status.');renderChrome();return;
  }
  chromeState=['starting','closing','closed','unknown','failed','busy','unavailable'].includes(value)?value:'unknown';
  show(chromeState==='closed'?'Chrome is closed.':'Chrome status: '+chromeState+'.');renderChrome();return;
 }
 if(action==='request-stop'||action==='stop-status'){
  if(status==='failed'){save('last_stop_state','unknown');show('Stop result is unknown. Check the original request.');renderStop();return;}
  try{
   const receipt=JSON.parse(String(text||'').trim());
   if(receipt.request_id===current().last_stop_request&&['pending','checking','blocked','stopping'].includes(receipt.state)){
    save('last_stop_state',receipt.state);show('Normal stop: '+receipt.state+(receipt.reason?' ('+receipt.reason+')':'')+'.');renderStop();return;
   }
  }catch{}
  save('last_stop_state','unknown');show('Normal stop result is unavailable. Check the original request.');renderStop();return;
 }
 show(status==='failed'?'Operation failed (exit code '+exitCode+').':'Operation completed.');
}
async function recover(action,intent,t){if(busy)return;setBusy(true);show('Reconciling the original operation…');try{const response=await api('/session-command',{action:'operation-status',operation_id:intent.operation_id,...t});if(response.status===409){const failure=await response.json();if(failure.error==='session_target_changed'){clearOperation(action);show('The Session Attempt changed. Refresh before choosing another action.');return;}document.getElementById('operation-reconcile').hidden=false;show('The original operation is unresolved because the current device is unavailable. Its ID is retained; refresh and reconcile again.');return;}const result=await response.json();if(!response.ok||result.operation_id!==intent.operation_id)throw new Error();
 if(result.status==='running'||result.status==='admitted'){document.getElementById('operation-reconcile').hidden=false;show(action.startsWith('browser-')?chromeProgress(action):'The original operation is still running. Check again later.');return;}
 if(!['completed','failed'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show('The original operation remains unresolved. Its ID is retained for another status check.');return;}
 const sessionId=result.session_id||result.receipt?.session_id;if(!sessionId){finishIntent(action);show('The original command finished without a process output session.');return;}
 const outputResponse=await api('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...t});const output=await outputResponse.json();if(!outputResponse.ok||!['completed','failed'].includes(output.status)||output.eof!==true)throw new Error();
 finishIntent(action);document.getElementById('operation-reconcile').hidden=true;
 if(action==='request-stop'){save('last_stop_request',intent.request_id);displayCommand(action,output.text,output.status,output.exit_code);}
 else displayCommand(action,output.text,output.status,output.exit_code);
 }catch{updateIntent(action,{...intent,state:'unknown'});document.getElementById('operation-reconcile').hidden=false;show('Operation result is still unknown. The same operation ID is retained.');}finally{setBusy(false);followChrome();}}
async function operation(action){if(busy)return;const t=target();if(!t){show('Refresh to select the current Session Attempt before operating.');return;}const hadIntent=Boolean(current().session_ops?.[action]);const intent=pendingIntent(action);const data=current();if(data.target_key!==targetKey(t)){show('The Session Attempt changed. Refresh before operating.');return;}setBusy(true);show('Submitting '+action+'…');try{
 const response=await api('/session-command',{action,request_id:intent.request_id,operation_id:intent.operation_id,...t});const result=await response.json();if(response.status===409){if(result.error==='session_target_changed')clearOperation(action);else if(!hadIntent&&['session_device_unavailable','session_device_not_unique','ubuntu_session_not_ready'].includes(result.error))clearOperation(action);show(result.error==='session_target_changed'?'The Session Attempt changed. Refresh before operating.':'The device is temporarily unavailable. Refresh before retrying; an earlier operation ID is retained when its result may be unknown.');return;}if(!response.ok)throw new Error();
 if(['running','admitted'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show(action.startsWith('browser-')?chromeProgress(action):'The original operation is running. Check its result.');return;}
 if(!['completed','failed'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show('The operation result is unknown. Reconcile it by its existing ID.');return;}
 const sessionId=result.session_id||result.receipt?.session_id;if(!sessionId){finishIntent(action);displayCommand(action,result.status);return;}
 const outputResponse=await api('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...t});const output=await outputResponse.json();if(!outputResponse.ok||!['completed','failed'].includes(output.status)||output.eof!==true)throw new Error();
 finishIntent(action);document.getElementById('operation-reconcile').hidden=true;if(action==='request-stop')save('last_stop_request',intent.request_id);displayCommand(action,output.text,output.status,output.exit_code);
 }catch{updateIntent(action,{...intent,state:'unknown'});document.getElementById('operation-reconcile').hidden=false;show('Outcome is unknown. Reconcile the original operation before creating another intent.');}finally{setBusy(false);followChrome();}}
function followChrome(){
 clearTimeout(chromeTimer);
 if(document.hidden||!target()||document.getElementById('chrome').hidden)return;
 const pending=chromePending(),changing=['starting','closing'].includes(chromeState);
 if(!pending&&!changing){chromeChecks=0;return;}
 if(chromeChecks>=12){
  if(pending)document.getElementById('operation-reconcile').hidden=false;
  show(pending?'Chrome result is still unknown. Use Check result.':'Chrome is still changing. Use Check to update its status.');
  return;
 }
 chromeTimer=setTimeout(async()=>{
  if(document.hidden)return;
  if(busy){followChrome();return;}
  chromeChecks++;
  const entry=Object.entries(current().session_ops||{}).find(([action])=>action.startsWith('browser-'));
  if(entry&&target())await recover(entry[0],entry[1],target());
  else if(['starting','closing'].includes(chromeState))await operation('browser-status');
  followChrome();
 },5000);
}
async function stop(){await operation('request-stop');}
async function checkStop(){const requestId=current().last_stop_request;if(!requestId){show('No known normal-stop request is recorded.');return;}const intent=pendingIntent('stop-status');intent.request_id=requestId;updateIntent('stop-status',intent);await operation('stop-status');}
document.getElementById('signin').href=config.signIn;
for(const button of document.querySelectorAll('button[data-action]'))button.addEventListener('click',()=>{
 const action=button.dataset.action;if(action==='refresh')return refresh();else if(action==='normal-stop')return stop();else if(action==='stop-status')return checkStop();if(action.startsWith('browser-'))chromeChecks=0;return operation(action);
});
document.getElementById('operation-reconcile').addEventListener('click',async()=>{const ops=current().session_ops||{},entry=Object.entries(ops)[0];const t=target();if(!entry||!t){show('Refresh to restore the original Session target before reconciliation.');return;}await recover(entry[0],entry[1],t);});
document.getElementById('duration-form').addEventListener('submit',async event=>{event.preventDefault();if(busy||!canStart)return;const durationInput=document.getElementById('duration');const duration=document.getElementById('duration-wrap').open?Number(durationInput.value):undefined;const data=current();let intent=data.run_intent;let notice;
 if(intent&&['unknown','accepted'].includes(intent.state)&&intent.duration!==duration){show('The original start is unresolved or active. Wait for that Run to finish before changing duration.');return;}
 const retryingExistingIntent=Boolean(intent&&['unknown','accepted'].includes(intent.state));
 if(!intent||!['unknown','accepted'].includes(intent.state)){intent={key:newId(),duration,state:'unknown'};data.run_intent=intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
 setBusy(true);show('Starting or reusing the published Ubuntu plan…');try{const body={idempotency_key:intent.key};if(duration!==undefined)body.duration_minutes=duration;const response=await api('/start',body);const result=await response.json();if(!response.ok){if(response.status<500&&!retryingExistingIntent){const fresh=current();delete fresh.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Start request was rejected ('+(result.error||response.status)+'). You can change the inputs and start a new intent.';}else{const fresh=current();fresh.run_intent={...intent,state:'unknown'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Retry was rejected ('+(result.error||response.status)+'), but the original start outcome is still unknown. Its key is retained for reconciliation.';}}else{
 if(result.run_id){const fresh=current();fresh.run_intent={...intent,run_id:result.run_id,state:result.status==='start_unknown'?'unknown':'accepted'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));}
 if(result.status==='existing_session'){const fresh=current();delete fresh.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));}
 show(result.status==='start_unknown'?'Start result unknown. The original request is retained.':'Start submitted.');
 }}catch{const fresh=current();fresh.run_intent={...intent,state:'unknown'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Run outcome is unknown. Reconcile the same start intent before changing duration or retrying.';}finally{setBusy(false);await refresh();if(notice&&!current().run_intent?.recorded_outcome)show(notice);}});
function schedule(){clearTimeout(timer);if(!document.hidden)timer=setTimeout(()=>{refresh();schedule()},30000);}
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);clearTimeout(chromeTimer);if(!document.hidden){refresh().then(followChrome);schedule();}});
const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
clerk.onerror=()=>showState('Clerk is unavailable.');clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){document.getElementById('signin-panel').hidden=false;showState('Sign in to manage Ubuntu Session.');return;}await refresh();followChrome();schedule();}catch{showState('Owner session could not be verified.');}};document.head.appendChild(clerk);
`;
  const html = renderPage({ title: 'Ubuntu Workspace', label: 'Workspace', heading: 'Ubuntu Session', width: 'wide',
    nonce, noReferrer: true,
    styles: `#signin-panel{margin:20px 0}#details{max-width:640px}#details .panel{margin:12px 0}#duration-wrap summary{cursor:pointer;color:var(--muted)}#duration{min-height:44px;width:100%;margin:8px 0;padding:8px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg)}#feedback{margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere}#browser-link{display:inline-block;margin:10px 0}#ssh{overflow-wrap:anywhere}`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Checking Session…</p>
<section id="details" hidden>
<section id="ssh" class="panel" hidden><code id="ssh-command"></code></section>
<section id="start-wrap" class="panel" hidden><form id="duration-form"><button id="start-button" class="button primary" type="submit">Start Ubuntu</button><details id="duration-wrap" hidden><summary>Options</summary><label for="duration">Duration (minutes)</label><input id="duration" type="number" min="1" max="300" value="300"></details></form></section>
<section id="chrome" class="panel" hidden><h2>Chrome</h2><div class="actions"><button class="button primary" data-action="browser-open" id="browser-open" hidden>Open Chrome</button><button class="button" data-action="browser-status" id="browser-status">Check</button><button class="button" data-action="browser-close" id="browser-close" hidden>Close Chrome</button></div><a class="button primary" id="browser-link" hidden target="_blank" rel="noopener noreferrer">Open Chrome</a></section>
<section id="stop" class="panel" hidden><div class="actions"><button class="button" data-action="normal-stop" id="normal-stop">Stop Session</button><button class="button" data-action="stop-status" id="stop-status" hidden>Check stop</button></div></section>
<p id="feedback" role="status" aria-live="polite" hidden></p>
<button class="button" id="operation-reconcile" hidden>Check result</button>
<div class="actions"><button class="button" data-action="refresh" id="refresh">Refresh</button></div>
</section>`, script });
  const csp = ["default-src 'none'", "base-uri 'none'", "object-src 'none'", "frame-ancestors 'none'", "form-action 'self'",
    "script-src 'self' 'nonce-" + nonce + "' " + CLERK_SCRIPT_SOURCES,
    "connect-src 'self' " + CLERK_CONNECT_SOURCES, "style-src 'self' 'nonce-" + nonce + "'",
    "img-src 'self' data:", "font-src 'self'", "frame-src " + CLERK_FRAME_SOURCES,
    "worker-src " + CLERK_WORKER_SOURCES].join('; ');
  return new Response(html, { headers: { ...headers, 'content-type': 'text/html; charset=utf-8', 'content-security-policy': csp } });
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function isOwnerUiPath(path: string): boolean {
  return path === '/' || path.startsWith(base + '/');
}

export async function handleOwnerUi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'GET' && url.origin === WORKFLOW_OWNER_ORIGIN) return page();
  if (!url.pathname.startsWith(base + '/')) return json(404, 'not_found');
  if (request.method !== 'POST') return json(405, 'method_not_allowed');
  if (url.origin !== WORKFLOW_OWNER_ORIGIN || request.headers.get('origin') !== WORKFLOW_OWNER_ORIGIN) return json(403, 'invalid_origin');
  if (!await ownerRequest(request, env)) return json(401, 'unauthorized');
  const input = await boundedBody(request);
  if (!isObject(input)) return json(400, 'bad_request');
  const service = new WorkflowService(env);
  try {
    if (url.pathname === base + '/state') {
      if (Object.keys(input).some(key=>key!=='idempotency_key') ||
          (Object.hasOwn(input,'idempotency_key')&&!isOwnerUiId(input.idempotency_key))) return json(400, 'bad_request');
      const snapshot = await service.ownerUbuntuSnapshot();
      const runRecovery=typeof input.idempotency_key==='string'
        ?await service.ownerRunByAdmissionKey(snapshot.workflow.workflow_id,input.idempotency_key):null;
      let devices: unknown = null;
      try { devices = await env.REMOTE_CONTROL_OWNER?.listDevices() ?? null; } catch { /* Keep Workflow state and report RCA unknown. */ }
      const candidates = Array.isArray(devices) ? devices.filter((device: any) => device?.grant_type === 'session' &&
        device.session_attempt_id === snapshot.session?.attempt_id && device.session_run_id === snapshot.session?.github_run_id &&
        device.session_run_attempt === snapshot.session?.github_run_attempt) : [];
      const device = candidates.length === 1 ? candidates[0] : null;
      return Response.json({ ...snapshot, ...(typeof input.idempotency_key==='string'?{run_recovery:runRecovery}:{}), device: device ? {
        device_id: device.device_id, status: device.status, capability_hints: device.capability_hints,
        session_attempt_id: device.session_attempt_id,
      } : null,
      message: devices === null ? 'RCA status unavailable; physical device state is unknown.' :
        candidates.length > 1 ? 'More than one matching device; action is disabled.' : undefined }, { headers });
    }
    if (url.pathname === base + '/start') {
      if (Object.keys(input).some(key => !['duration_minutes', 'idempotency_key'].includes(key)) ||
          !isOwnerUiId(input.idempotency_key)) return json(400, 'bad_request');
 const duration = ownerUiDuration(input.duration_minutes);
 if (Object.hasOwn(input,'duration_minutes') && duration === undefined) return json(400, 'invalid_duration');
      const snapshot = await service.ownerUbuntuSnapshot();
      if (snapshot.session)
        return Response.json({ status: 'existing_session', run_id: snapshot.session.run_id }, { headers });
      if (Object.hasOwn(input,'duration_minutes') && !snapshot.duration.available) return json(409, 'duration_not_supported_by_published_plan');
      const result = await service.start(snapshot.workflow.workflow_id,
        duration === undefined ? {} : { duration_minutes: duration }, input.idempotency_key, undefined, false,
        snapshot.workflow.published_version_id);
      return Response.json(result, { headers });
    }
    if (url.pathname === base + '/session-command') {
      const targetFields=['attempt_id','github_run_id','github_run_attempt','device_id'];
      if (Object.keys(input).some(key => !['action', 'operation_id', 'request_id', 'session_id', ...targetFields].includes(key)) ||
          !isOwnerUiId(input.operation_id)) return json(400, 'bad_request');
      const actions = new Set(['browser-open', 'browser-status', 'browser-close', 'request-stop', 'stop-status', 'operation-status', 'read-output']);
      const snapshot = await service.ownerUbuntuSnapshot();
      const session = snapshot.session;
      if (!session || session.recorded_state !== 'ready') return json(409, 'ubuntu_session_not_ready');
      if (typeof session.attempt_id !== 'string' || typeof session.github_run_id !== 'number' ||
          !Number.isSafeInteger(session.github_run_id) || typeof session.github_run_attempt !== 'number' ||
          !Number.isSafeInteger(session.github_run_attempt)) return json(409, 'session_identity_unavailable');
      if (!ownerUiSessionTargetMatches(input, session))
        return json(409, 'session_target_changed');
      const devices = await env.REMOTE_CONTROL_OWNER?.listDevices();
      if (!Array.isArray(devices)) return json(503, 'rca_unavailable');
      const matches = devices.filter((device: any) => device?.grant_type === 'session' &&
        device.device_id === input.device_id &&
        device.session_attempt_id === session.attempt_id && device.session_run_id === session.github_run_id &&
        device.session_run_attempt === session.github_run_attempt);
      if (matches.length !== 1) return json(409, 'session_device_not_unique');
      const device = matches[0];
      if (device.status !== 'online' || device.capability_hints?.shell !== 'reported_enabled') return json(409, 'session_device_unavailable');
      if (input.action === 'operation-status') {
        if (Object.keys(input).length !== 6) return json(400, 'bad_request');
        const result = await env.REMOTE_CONTROL_OWNER?.sessionOperationStatus({device_id:device.device_id as string,
          attempt_id:session.attempt_id,run_id:session.github_run_id,run_attempt:session.github_run_attempt,
          operation_id:input.operation_id});
        return Response.json(result ?? {status:'unavailable'}, {headers});
      }
      if (input.action === 'read-output') {
        if (Object.keys(input).length !== 7 || typeof input.session_id !== 'string' ||
            !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.session_id)) return json(400, 'bad_request');
        const result = await env.REMOTE_CONTROL_OWNER?.readSessionCommand({ device_id: device.device_id as string,
          attempt_id: session.attempt_id, run_id: session.github_run_id, run_attempt: session.github_run_attempt,
          session_id: input.session_id });
        return Response.json(result ?? { status: 'unavailable' }, { headers });
      }
      if (!actions.has(String(input.action)) || input.action==='operation-status' || input.action==='read-output' ||
          !isOwnerUiId(input.request_id) || Object.keys(input).length!==7) return json(400, 'bad_request');
      const result = await env.REMOTE_CONTROL_OWNER?.startSessionCommand({ device_id: device.device_id as string,
        attempt_id: session.attempt_id, run_id: session.github_run_id, run_attempt: session.github_run_attempt,
        action: String(input.action), request_id: input.request_id, operation_id: input.operation_id });
      return Response.json(result ?? { status: 'unavailable' }, { headers });
    }
    return json(404, 'not_found');
  } catch (error) {
    if (error instanceof StateError) return json(409, error.code);
    return json(503, 'workflow_state_unavailable');
  }
}
