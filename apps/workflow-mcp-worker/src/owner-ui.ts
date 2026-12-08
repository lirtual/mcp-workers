import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';
import { CLERK_ACCOUNT_PORTAL, CLERK_BROWSER_SDK, CLERK_CONNECT_SOURCES,
  CLERK_FRAME_SOURCES, CLERK_ISSUER, CLERK_PUBLISHABLE_KEY, CLERK_SCRIPT_SOURCES,
  CLERK_WORKER_SOURCES } from '@mcp-workers/portal-auth/clerk-public';
import { renderPage } from '@mcp-workers/ui';
import { isOwnerUiId, ownerUiDuration } from './owner-ui-contract.ts';
import { WorkflowService, StateError, type Env } from './store.ts';

export const WORKFLOW_OWNER_ORIGIN = 'https://workflow.lirtual.dpdns.org';
const base = '/owner-api';
const headers = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
};
const jwks = createRemoteJWKSet(new URL(CLERK_ISSUER + '/.well-known/jwks.json'), {
  [customFetch]: (input, init) => fetch(input, { ...init, redirect: 'manual' }),
});

export interface OwnerControl {
  listDevices(): Promise<unknown>;
  startSessionCommand(input: { device_id: string; attempt_id: string; run_id: number;
    run_attempt: number; action: string; request_id: string; operation_id: string }): Promise<unknown>;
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
      request.headers.get('origin') !== WORKFLOW_OWNER_ORIGIN ||
      typeof env.CLERK_OWNER_USER_ID !== 'string' || !/^user_[A-Za-z0-9]+$/.test(env.CLERK_OWNER_USER_ID)) return false;
  const header = request.headers.get('authorization') ?? '';
  if (header.length > 8192) return false;
  const token = /^Bearer ([\w-]+\.[\w-]+\.[\w-]+)$/.exec(header)?.[1];
  if (!token) return false;
  try {
    const { payload, protectedHeader } = await jwtVerify(token, jwks, {
      issuer: CLERK_ISSUER, algorithms: ['RS256'], clockTolerance: 5,
      requiredClaims: ['exp', 'iat', 'nbf', 'sub'],
    });
    const now = Math.floor(Date.now() / 1000);
    const lifetime = Number(payload.exp) - Number(payload.iat);
    return payload.sub === env.CLERK_OWNER_USER_ID && payload.azp === WORKFLOW_OWNER_ORIGIN &&
      protectedHeader.typ === 'JWT' && typeof protectedHeader.kid === 'string' && protectedHeader.kid.length > 0 &&
      payload.v === 2 && typeof payload.sid === 'string' && payload.sid.startsWith('sess_') &&
      (payload.sts === undefined || payload.sts === 'active') && payload.act === undefined &&
      ['aud', 'client_id', 'scope', 'scp', 'token_type'].every(key => payload[key] === undefined) &&
      Number.isSafeInteger(payload.iat) && Number.isSafeInteger(payload.exp) && Number(payload.iat) <= now + 5 &&
      lifetime > 0 && lifetime <= 60;
  } catch { return false; }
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
let busy=false,timer;
function show(message){status.textContent=message;}
function element(id,value){document.getElementById(id).textContent=value==null?'':String(value);}
function setBusy(value){busy=value;for(const button of document.querySelectorAll('button[data-action]'))button.disabled=value||button.dataset.unavailable==='true';}
function current(){return JSON.parse(sessionStorage.getItem('workflow-owner-session')||'{}');}
function save(key,value){const data=current();data[key]=value;sessionStorage.setItem('workflow-owner-session',JSON.stringify(data));}
function bindSession(attemptId){if(!attemptId)return;const data=current();if(data.session_attempt_id!==attemptId){const next={session_attempt_id:attemptId};if(data.run_key)next.run_key=data.run_key;sessionStorage.setItem('workflow-owner-session',JSON.stringify(next));}}
async function refresh(){if(busy||document.hidden)return;setBusy(true);show('Reading current Workflow and Session state…');try{
 const response=await api('/state');if(!response.ok)throw new Error('state_unavailable');const state=await response.json();
 bindSession(state.session?.attempt_id);
 details.hidden=false;element('plan',state.workflow?.name||'Fixed Ubuntu plan unavailable');element('workflow-state',state.workflow?.state||'unknown');
 const session=state.session,latest=state.recent_runs?.[0];element('run',session?.run_id||latest?.run_id||'No Run recorded');element('run-result',latest?(latest.start_state+' / '+latest.recorded_outcome):'No recent Run');element('physical',session?.recorded_state||'not held');
 element('device',state.device?.status||'not connected');element('hostname',session?.private_hostname||'');
 document.getElementById('ssh').hidden=!session?.private_hostname;
 element('ssh-command',session?.private_hostname?'ssh '+session.private_hostname:'');
 document.getElementById('duration-wrap').hidden=!state.duration?.available;
 document.getElementById('duration').value=String(state.duration?.default||300);
 document.getElementById('duration').hidden=!state.duration?.available;
 const allowed=Boolean(state.session?.recorded_state==='ready'&&state.device?.status==='online'&&state.device?.capability_hints?.shell==='reported_enabled');
 for(const id of ['browser-open','browser-status','browser-close','normal-stop','stop-status']){const button=document.getElementById(id);button.dataset.unavailable=String(!allowed);button.disabled=!allowed||busy;}
 if(state.slots)element('slots',state.slots.map(s=>'#'+s.slot+' '+s.recorded_state).join(' · ')||'No held slots');
 show(state.message||'State is current.');
 }catch{show('State is unavailable. Refresh before taking an action.');}finally{setBusy(false);}}
async function operation(action){if(busy)return;const stored=current();let requestId=stored[action+'_request'];if(!requestId){requestId=crypto.randomUUID().replaceAll('-','');save(action+'_request',requestId);}const operationId=stored[action+'_operation']||('web-'+requestId);save(action+'_operation',operationId);setBusy(true);show('Submitting '+action+'…');try{
 const response=await api('/session-command',{action,request_id:requestId,operation_id:operationId});const result=await response.json();if(!response.ok)throw new Error(result.error||'unavailable');
 if(result.session_id)save(action+'_session',result.session_id);
 element('operation',JSON.stringify(result));show(result.status==='timeout_unknown'?'Outcome unknown. Check the same operation before trying again.':'Request accepted; confirmation is still separate.');
 }catch{show('Outcome could not be confirmed. Reconcile the existing operation before a new request.');}finally{setBusy(false);}}
async function stop(){const active=current();const requestId=active.stop_request||crypto.randomUUID().replaceAll('-','');save('stop_request',requestId);const operationId=active.stop_operation||('web-'+requestId);save('stop_operation',operationId);await operationWith('request-stop',requestId,operationId);}
async function operationWith(action,requestId,operationId){if(busy)return;setBusy(true);show(action==='request-stop'?'Requesting normal Session stop…':'Reading original stop receipt…');try{const response=await api('/session-command',{action,request_id:requestId,operation_id:operationId});const result=await response.json();if(!response.ok)throw new Error();if(result.session_id)save('stop_session',result.session_id);element('operation',JSON.stringify(result));show(result.status==='timeout_unknown'?'Stop outcome unknown; use status for this request ID.':action==='stop-status'?'Stop status receipt returned. Refresh to verify the recorded Session lifecycle.':'Normal stop request submitted; physical termination remains unconfirmed.');}catch{show('Stop result is unknown. Check the same request ID before any further action.');}finally{setBusy(false);}}
async function readOutput(action){const sessionId=current()[action+'_session'];if(!sessionId){show('No recorded operation session is available for this action.');return;}setBusy(true);try{const response=await api('/session-command',{action:'read-output',session_id:sessionId,operation_id:current()[action+'_operation']});const result=await response.json();if(!response.ok)throw new Error();element('operation',result.text||JSON.stringify(result));show('Latest operation receipt read.');}catch{show('Operation receipt unavailable; the effect remains unconfirmed.');}finally{setBusy(false);}}
async function checkStop(){const data=current();if(!data.stop_request){show('No normal-stop request is recorded in this browser.');return;}const operationId='web-stop-status-'+crypto.randomUUID().replaceAll('-','');save('stop_status_operation',operationId);await operationWith('stop-status',data.stop_request,operationId);}
document.getElementById('signin').href=config.signIn;
for(const button of document.querySelectorAll('button[data-action]'))button.addEventListener('click',()=>{
 const action=button.dataset.action;if(action==='refresh')refresh();else if(action==='normal-stop')stop();else if(action==='stop-status')checkStop();else operation(action);
});
document.getElementById('duration-form').addEventListener('submit',async event=>{event.preventDefault();if(busy)return;const data=current();const key=data.run_key||crypto.randomUUID().replaceAll('-','');save('run_key',key);setBusy(true);show('Starting or reusing the published Ubuntu plan…');try{const durationInput=document.getElementById('duration');const body={idempotency_key:key};if(!durationInput.hidden)body.duration_minutes=Number(durationInput.value);const response=await api('/start',body);const result=await response.json();if(!response.ok)throw new Error(result.error||'start_unavailable');element('operation',JSON.stringify(result));show(result.status==='start_unknown'?'Run admission is unresolved. Refresh before another start.':'Run admitted; physical readiness remains separate.');}catch{show('Run outcome is unknown. Refresh and reconcile the same admission before trying again.');}finally{setBusy(false);refresh();}});
document.getElementById('read-output').addEventListener('click',()=>readOutput('browser-open'));
document.getElementById('read-stop-output').addEventListener('click',()=>readOutput('stop'));
function schedule(){clearTimeout(timer);if(!document.hidden)timer=setTimeout(()=>{refresh();schedule()},30000);}
document.addEventListener('visibilitychange',()=>{clearTimeout(timer);if(!document.hidden){refresh();schedule();}});
const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
clerk.onerror=()=>show('Clerk is unavailable.');clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){document.getElementById('signin-panel').hidden=false;return;}await refresh();schedule();}catch{show('Owner session could not be verified.');}};document.head.appendChild(clerk);
`;
  const html = renderPage({ title: 'Workflow Session', label: 'Workflow', heading: 'Ubuntu Session', width: 'wide',
    nonce, noReferrer: true,
    styles: `#signin-panel{margin:20px 0}.grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(190px,1fr));gap:12px}.grid .panel{margin:8px 0}.key{color:var(--muted);font-size:.875rem}#duration{min-height:44px;width:100%;margin:8px 0;padding:8px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg)}#operation{font-size:.8rem;white-space:pre-wrap;overflow-wrap:anywhere}#signin-panel a{margin:8px 0}`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Checking Owner session…</p>
<section id="details" hidden>
<div class="grid"><section class="panel"><h2>Workflow Run</h2><div class="key">Plan</div><div id="plan"></div><div class="key">Workflow state</div><div id="workflow-state"></div><div class="key">Latest Run</div><div id="run"></div><div class="key">Run start / outcome</div><div id="run-result"></div></section>
<section class="panel"><h2>Physical Session</h2><div class="key">Recorded state</div><div id="physical"></div><div class="key">RCA device</div><div id="device"></div><div class="key">Tailnet hostname</div><div id="hostname"></div><div id="ssh" hidden>Connect with <code id="ssh-command"></code></div></section>
<section class="panel"><h2>Four Session slots</h2><div id="slots"></div></section></div>
<section class="panel"><h2>Start or reuse Ubuntu</h2><form id="duration-form"><label id="duration-wrap" hidden for="duration">Session duration in minutes (1–300; default 300)</label><input id="duration" type="number" min="1" max="300" value="300" hidden><button class="button primary" type="submit">Start or reuse</button></form></section>
<section class="panel"><h2>Chrome handoff</h2><div class="actions"><button class="button" data-action="browser-open" id="browser-open">Open Chrome</button><button class="button" data-action="browser-status" id="browser-status">Check Chrome</button><button class="button" data-action="browser-close" id="browser-close">Close Chrome</button></div></section>
<section class="panel"><h2>Normal stop</h2><p>The stop request follows the existing activity check, freeze, drain and Profile save path. A request receipt does not confirm physical termination.</p><div class="actions"><button class="button primary" data-action="normal-stop" id="normal-stop">Request normal stop</button><button class="button" data-action="stop-status" id="stop-status">Check original stop</button></div><button class="button" id="read-stop-output">Read stop command receipt</button></section>
<section class="panel"><h2>Command receipt</h2><pre id="operation"></pre><button class="button" id="read-output">Read Chrome command receipt</button></section>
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
      if (Object.keys(input).length) return json(400, 'bad_request');
      const snapshot = await service.ownerUbuntuSnapshot();
      let devices: unknown = null;
      try { devices = await env.REMOTE_CONTROL_OWNER?.listDevices() ?? null; } catch { /* Keep Workflow state and report RCA unknown. */ }
      const candidates = Array.isArray(devices) ? devices.filter((device: any) => device?.grant_type === 'session' &&
        device.session_attempt_id === snapshot.session?.attempt_id && device.session_run_id === snapshot.session?.github_run_id &&
        device.session_run_attempt === snapshot.session?.github_run_attempt) : [];
      const device = candidates.length === 1 ? candidates[0] : null;
      return Response.json({ ...snapshot, device: device ? {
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
      if (Object.keys(input).some(key => !['action', 'operation_id', 'request_id', 'session_id'].includes(key)) ||
          !isOwnerUiId(input.operation_id)) return json(400, 'bad_request');
      const actions = new Set(['browser-open', 'browser-status', 'browser-close', 'request-stop', 'stop-status']);
      const snapshot = await service.ownerUbuntuSnapshot();
      const session = snapshot.session;
      if (!session || session.recorded_state !== 'ready') return json(409, 'ubuntu_session_not_ready');
      if (typeof session.attempt_id !== 'string' || typeof session.github_run_id !== 'number' ||
          !Number.isSafeInteger(session.github_run_id) || typeof session.github_run_attempt !== 'number' ||
          !Number.isSafeInteger(session.github_run_attempt)) return json(409, 'session_identity_unavailable');
      const devices = await env.REMOTE_CONTROL_OWNER?.listDevices();
      if (!Array.isArray(devices)) return json(503, 'rca_unavailable');
      const matches = devices.filter((device: any) => device?.grant_type === 'session' &&
        device.session_attempt_id === session.attempt_id && device.session_run_id === session.github_run_id &&
        device.session_run_attempt === session.github_run_attempt);
      if (matches.length !== 1) return json(409, 'session_device_not_unique');
      const device = matches[0];
      if (device.status !== 'online' || device.capability_hints?.shell !== 'reported_enabled') return json(409, 'session_device_unavailable');
      if (input.action === 'read-output') {
        if (Object.keys(input).length !== 3 || typeof input.session_id !== 'string' || !/^[0-9a-f-]{36}$/i.test(input.session_id)) return json(400, 'bad_request');
        const result = await env.REMOTE_CONTROL_OWNER?.readSessionCommand({ device_id: device.device_id as string,
          attempt_id: session.attempt_id, run_id: session.github_run_id, run_attempt: session.github_run_attempt,
          session_id: input.session_id });
        return Response.json(result ?? { status: 'unavailable' }, { headers });
      }
      if (!actions.has(String(input.action)) || !isOwnerUiId(input.request_id)) return json(400, 'bad_request');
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
