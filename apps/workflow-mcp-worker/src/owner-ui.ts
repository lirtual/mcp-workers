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
const status=document.getElementById('status'),details=document.getElementById('details');
const api=(path,body={})=>Clerk.session.getToken().then(token=>fetch(config.api+path,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)}));
let busy=false,timer,observedState=null;
function show(message){status.textContent=message;}
function element(id,value){document.getElementById(id).textContent=value==null?'':String(value);}
function setBusy(value){busy=value;for(const button of document.querySelectorAll('button[data-action]'))button.disabled=value||button.dataset.unavailable==='true';}
function current(){return JSON.parse(sessionStorage.getItem('workflow-owner-session')||'{}');}
function save(key,value){const data=current();data[key]=value;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function target(){const s=observedState?.session,d=observedState?.device;if(!s?.attempt_id||!Number.isSafeInteger(s.github_run_id)||!Number.isSafeInteger(s.github_run_attempt)||!d?.device_id)return null;return {attempt_id:s.attempt_id,github_run_id:s.github_run_id,github_run_attempt:s.github_run_attempt,device_id:d.device_id};}
function targetKey(t){return t?[t.attempt_id,t.github_run_id,t.github_run_attempt,t.device_id].join(':'):'';}
function bindSession(t){if(!t)return;const data=current(),key=targetKey(t);if(data.target_key!==key){data.target_key=key;data.session_ops={};sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}}
function newId(){return crypto.randomUUID().replaceAll('-','');}
function pendingIntent(action){const data=current(),ops=data.session_ops||{},prior=ops[action];if(prior?.state==='unknown')return prior;const id=newId(),intent={request_id:id,operation_id:'web-'+id,state:'unknown'};ops[action]=intent;data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));return intent;}
function updateIntent(action,intent){const data=current(),ops=data.session_ops||{};ops[action]=intent;data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function finishIntent(action){const data=current(),ops=data.session_ops||{};delete ops[action];data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function clearOperation(action){const data=current(),ops=data.session_ops||{};delete ops[action];data.session_ops=ops;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));document.getElementById('operation-reconcile').hidden=Object.keys(ops).length===0;}
function reconcileRunIntent(state,recovered){const data=current(),intent=data.run_intent;if(!intent)return recovered;const run=recovered||state.recent_runs?.find(x=>x.run_id===intent.run_id);if(run?.run_id){intent.run_id=run.run_id;intent.published_version_id=run.published_version_id;intent.start_state=run.start_state;intent.recorded_outcome=run.recorded_outcome;intent.error_code=run.error_code;intent.state='accepted';if(state.session?.run_id!==run.run_id&&['succeeded','failed','indeterminate','cancelled'].includes(run.recorded_outcome))delete data.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}return run||null;}
async function refresh(){if(busy||document.hidden)return;setBusy(true);show('Reading current Workflow and Session state…');try{
 const savedIntent=current().run_intent;const response=await api('/state',savedIntent?.key?{idempotency_key:savedIntent.key}:{});if(!response.ok)throw new Error('state_unavailable');const state=await response.json();
 const previous=current().target_key||'',priorLink=document.getElementById('browser-link');observedState=state;const activeTarget=target(),activeKey=targetKey(activeTarget);bindSession(activeTarget);const recoveredRun=reconcileRunIntent(state,state.run_recovery);
 const session=state.session,allowed=Boolean(session?.recorded_state==='ready'&&state.device?.status==='online'&&state.device?.capability_hints?.shell==='reported_enabled');
 if(!activeTarget||previous!==activeKey||!allowed){priorLink.hidden=true;priorLink.removeAttribute('href');}
 const pendingOps=current().session_ops||{};document.getElementById('operation-reconcile').hidden=!activeTarget||Object.keys(pendingOps).length===0;
 details.hidden=false;element('plan',state.workflow?.name||'Fixed Ubuntu plan unavailable');element('workflow-state',state.workflow?.state||'unknown');
 const sessionRun=state.recent_runs?.find(x=>x.run_id===session?.run_id)||(recoveredRun?.run_id===session?.run_id?recoveredRun:null);const displayedRun=session?sessionRun:(recoveredRun||state.recent_runs?.[0]);element('run',displayedRun?.run_id||session?.run_id||'No Run recorded');element('run-result',displayedRun?(displayedRun.start_state+' / '+displayedRun.recorded_outcome):(session?.run_id?'Run state unavailable':'No recent Run'));element('physical',session?.recorded_state||'not held');
 if(recoveredRun)element('operation','Recovered start intent: '+JSON.stringify({run_id:recoveredRun.run_id,published_version_id:recoveredRun.published_version_id,
   start_state:recoveredRun.start_state,status:recoveredRun.recorded_outcome,error_code:recoveredRun.error_code,result:recoveredRun.result}));
 element('device',state.device?.status||'not connected');element('hostname',session?.private_hostname||'');
 document.getElementById('ssh').hidden=!session?.private_hostname;
 element('ssh-command',session?.private_hostname?'ssh '+session.private_hostname:'');
 document.getElementById('duration-wrap').hidden=!state.duration?.available;
 const durationInput=document.getElementById('duration');if(durationInput.dataset.initialized!=='true'){durationInput.value=String(state.duration?.default||300);durationInput.dataset.initialized='true';}
 durationInput.hidden=!state.duration?.available;
 for(const id of ['browser-open','browser-status','browser-close','normal-stop','stop-status']){const button=document.getElementById(id);button.dataset.unavailable=String(!allowed);button.disabled=!allowed||busy;}
 if(state.slots)element('slots',state.slots.map(s=>'#'+s.slot+' '+s.recorded_state).join(' · ')||'No held slots');
 show(state.message||'State is current.');
 }catch{show('State is unavailable. Refresh before taking an action.');}finally{setBusy(false);}}
function displayCommand(action,text,status='completed',exitCode=0){const out=document.getElementById('operation'),link=document.getElementById('browser-link');link.hidden=true;out.textContent='';if(status==='failed'){show(action+' command failed (exit code '+exitCode+').');return;}const value=String(text||'').trim();if(action==='browser-open'||action==='browser-status'||action==='browser-close'){
 if(value.startsWith('ready ')){try{const ready=JSON.parse(value.slice(6)),url=new URL(ready.session_url);if(url.protocol==='https:'&&!url.username&&!url.password&&!url.port&&!url.search&&!url.hash&&url.pathname==='/'&&/^[a-z0-9-]+\.trycloudflare\.com$/.test(url.hostname)){link.href=url.href;link.textContent='Open verified Chrome session';link.hidden=false;show('Chrome is ready for Owner interaction.');return;}}catch{}show('Chrome readiness could not be verified.');return;}
 if(['starting','closing','closed','unknown','failed','busy','unavailable'].includes(value)){show(value==='closed'?'Chrome is closed.':'Chrome status: '+value+'.');return;}show('Chrome result is unavailable or unrecognized.');return;}
 if(action==='request-stop'||action==='stop-status'){try{const receipt=JSON.parse(value);if(receipt.request_id===current().last_stop_request&&['pending','checking','blocked','stopping'].includes(receipt.state)){show('Normal stop: '+receipt.state+(receipt.reason?' ('+receipt.reason+')':'')+'.');return;}}catch{}show('Normal stop result is unavailable or unrecognized.');return;}show('Operation result is unavailable.');}
async function recover(action,intent,t){if(busy)return;setBusy(true);show('Reconciling the original operation…');try{const response=await api('/session-command',{action:'operation-status',operation_id:intent.operation_id,...t});if(response.status===409){const failure=await response.json();if(failure.error==='session_target_changed'){clearOperation(action);show('The Session Attempt changed. Refresh before choosing another action.');return;}document.getElementById('operation-reconcile').hidden=false;show('The original operation is unresolved because the current device is unavailable. Its ID is retained; refresh and reconcile again.');return;}const result=await response.json();if(!response.ok||result.operation_id!==intent.operation_id)throw new Error();
 if(result.status==='running'||result.status==='admitted'){document.getElementById('operation-reconcile').hidden=false;show('The original operation is still running. Check again later.');return;}
 if(!['completed','failed'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show('The original operation remains unresolved. Its ID is retained for another status check.');return;}
 const sessionId=result.session_id||result.receipt?.session_id;if(!sessionId){finishIntent(action);show('The original command finished without a process output session.');return;}
 const outputResponse=await api('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...t});const output=await outputResponse.json();if(!outputResponse.ok||!['completed','failed'].includes(output.status)||output.eof!==true)throw new Error();
 finishIntent(action);document.getElementById('operation-reconcile').hidden=true;
 if(action==='request-stop'){save('last_stop_request',intent.request_id);displayCommand(action,output.text,output.status,output.exit_code);}
 else displayCommand(action,output.text,output.status,output.exit_code);
 }catch{updateIntent(action,{...intent,state:'unknown'});document.getElementById('operation-reconcile').hidden=false;show('Operation result is still unknown. The same operation ID is retained.');}finally{setBusy(false);}}
async function operation(action){if(busy)return;const t=target();if(!t){show('Refresh to select the current Session Attempt before operating.');return;}const hadIntent=Boolean(current().session_ops?.[action]);const intent=pendingIntent(action);const data=current();if(data.target_key!==targetKey(t)){show('The Session Attempt changed. Refresh before operating.');return;}setBusy(true);show('Submitting '+action+'…');try{
 const response=await api('/session-command',{action,request_id:intent.request_id,operation_id:intent.operation_id,...t});const result=await response.json();if(response.status===409){if(result.error==='session_target_changed')clearOperation(action);else if(!hadIntent&&['session_device_unavailable','session_device_not_unique','ubuntu_session_not_ready'].includes(result.error))clearOperation(action);show(result.error==='session_target_changed'?'The Session Attempt changed. Refresh before operating.':'The device is temporarily unavailable. Refresh before retrying; an earlier operation ID is retained when its result may be unknown.');return;}if(!response.ok)throw new Error();
 if(['running','admitted'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show('The original operation is running. Reconcile it by its existing ID.');return;}
 if(!['completed','failed'].includes(result.status)){document.getElementById('operation-reconcile').hidden=false;show('The operation result is unknown. Reconcile it by its existing ID.');return;}
 const sessionId=result.session_id||result.receipt?.session_id;if(!sessionId){finishIntent(action);displayCommand(action,result.status);return;}
 const outputResponse=await api('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...t});const output=await outputResponse.json();if(!outputResponse.ok||!['completed','failed'].includes(output.status)||output.eof!==true)throw new Error();
 finishIntent(action);document.getElementById('operation-reconcile').hidden=true;if(action==='request-stop')save('last_stop_request',intent.request_id);displayCommand(action,output.text,output.status,output.exit_code);
 }catch{updateIntent(action,{...intent,state:'unknown'});document.getElementById('operation-reconcile').hidden=false;show('Outcome is unknown. Reconcile the original operation before creating another intent.');}finally{setBusy(false);}}
async function stop(){await operation('request-stop');}
async function checkStop(){const requestId=current().last_stop_request;if(!requestId){show('No known normal-stop request is recorded.');return;}const intent=pendingIntent('stop-status');intent.request_id=requestId;updateIntent('stop-status',intent);await operation('stop-status');}
document.getElementById('signin').href=config.signIn;
for(const button of document.querySelectorAll('button[data-action]'))button.addEventListener('click',()=>{
 const action=button.dataset.action;if(action==='refresh')return refresh();else if(action==='normal-stop')return stop();else if(action==='stop-status')return checkStop();return operation(action);
});
document.getElementById('operation-reconcile').addEventListener('click',async()=>{const ops=current().session_ops||{},entry=Object.entries(ops)[0];const t=target();if(!entry||!t){show('Refresh to restore the original Session target before reconciliation.');return;}await recover(entry[0],entry[1],t);});
document.getElementById('duration-form').addEventListener('submit',async event=>{event.preventDefault();if(busy)return;const durationInput=document.getElementById('duration');const duration=durationInput.hidden?undefined:Number(durationInput.value);const data=current();let intent=data.run_intent;let notice;
 if(intent&&['unknown','accepted'].includes(intent.state)&&intent.duration!==duration){show('The original start is unresolved or active. Wait for that Run to finish before changing duration.');return;}
 const retryingExistingIntent=Boolean(intent&&['unknown','accepted'].includes(intent.state));
 if(!intent||!['unknown','accepted'].includes(intent.state)){intent={key:newId(),duration,state:'unknown'};data.run_intent=intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
 setBusy(true);show('Starting or reusing the published Ubuntu plan…');try{const body={idempotency_key:intent.key};if(duration!==undefined)body.duration_minutes=duration;const response=await api('/start',body);const result=await response.json();if(!response.ok){if(response.status<500&&!retryingExistingIntent){const fresh=current();delete fresh.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Start request was rejected ('+(result.error||response.status)+'). You can change the inputs and start a new intent.';}else{const fresh=current();fresh.run_intent={...intent,state:'unknown'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Retry was rejected ('+(result.error||response.status)+'), but the original start outcome is still unknown. Its key is retained for reconciliation.';}}else{
 if(result.run_id){const fresh=current();fresh.run_intent={...intent,run_id:result.run_id,state:result.status==='start_unknown'?'unknown':'accepted'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));}
 if(result.status==='existing_session'){const fresh=current();delete fresh.run_intent;sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));}
 element('operation',result.status||'Run admitted');show(result.status==='start_unknown'?'Run admission is unresolved. Retry only with the same intent.':'Run admitted; physical readiness remains separate.');
 }}catch{const fresh=current();fresh.run_intent={...intent,state:'unknown'};sessionStorage.setItem('workflow-owner-session',JSON.stringify(fresh));notice='Run outcome is unknown. Reconcile the same start intent before changing duration or retrying.';}finally{setBusy(false);await refresh();if(notice)show(notice);}});
function schedule(){clearTimeout(timer);if(!document.hidden)timer=setTimeout(()=>{refresh();schedule()},30000);}
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden){refresh();schedule();}});
const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
clerk.onerror=()=>show('Clerk is unavailable.');clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){document.getElementById('signin-panel').hidden=false;return;}await refresh();schedule();}catch{show('Owner session could not be verified.');}};document.head.appendChild(clerk);
`;
  const html = renderPage({ title: 'Workflow Session', label: 'Workflow', heading: 'Ubuntu Session', width: 'wide',
    nonce, noReferrer: true,
    styles: `#signin-panel{margin:20px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}.grid .panel{margin:8px 0}.key{color:var(--muted);font-size:.875rem}#duration{min-height:44px;width:100%;margin:8px 0;padding:8px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg)}#operation{font-size:.8rem;white-space:pre-wrap;overflow-wrap:anywhere}#signin-panel a{margin:8px 0}#browser-link{display:inline-block;margin:10px 0}`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Checking Owner session…</p>
<section id="details" hidden>
<div class="grid"><section class="panel"><h2>Workflow Run</h2><div class="key">Plan</div><div id="plan"></div><div class="key">Workflow state</div><div id="workflow-state"></div><div class="key">Latest Run</div><div id="run"></div><div class="key">Run start / outcome</div><div id="run-result"></div></section>
<section class="panel"><h2>Physical Session</h2><div class="key">Recorded state</div><div id="physical"></div><div class="key">RCA device</div><div id="device"></div><div class="key">Tailnet hostname</div><div id="hostname"></div><div id="ssh" hidden>Connect with <code id="ssh-command"></code></div></section>
<section class="panel"><h2>Four Session slots</h2><div id="slots"></div></section></div>
<section class="panel"><h2>Start or reuse Ubuntu</h2><form id="duration-form"><label id="duration-wrap" hidden for="duration">Session duration in minutes (1–300; default 300)</label><input id="duration" type="number" min="1" max="300" value="300" hidden><button class="button primary" type="submit">Start or reuse</button></form></section>
<section class="panel"><h2>Chrome handoff</h2><div class="actions"><button class="button" data-action="browser-open" id="browser-open">Open Chrome</button><button class="button" data-action="browser-status" id="browser-status">Check Chrome</button><button class="button" data-action="browser-close" id="browser-close">Close Chrome</button></div><a class="button primary" id="browser-link" hidden target="_blank" rel="noopener noreferrer">Open verified Chrome session</a></section>
<section class="panel"><h2>Normal stop</h2><p>The stop request follows the existing activity check, freeze, drain and Profile save path. A request receipt does not confirm physical termination.</p><div class="actions"><button class="button primary" data-action="normal-stop" id="normal-stop">Request normal stop</button><button class="button" data-action="stop-status" id="stop-status">Check original stop</button></div></section>
<section class="panel"><h2>Operation result</h2><p id="operation" aria-live="polite"></p><button class="button" id="operation-reconcile" hidden>Reconcile original operation</button></section>
<div class="actions"><button class="button" data-action="refresh" id="refresh">Refresh state</button></div>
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
