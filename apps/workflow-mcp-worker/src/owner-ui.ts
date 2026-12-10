import { CLERK_ACCOUNT_PORTAL, CLERK_BROWSER_SDK, CLERK_CONNECT_SOURCES,
  CLERK_FRAME_SOURCES, CLERK_PUBLISHABLE_KEY, CLERK_SCRIPT_SOURCES,
  CLERK_WORKER_SOURCES } from '@mcp-workers/portal-auth/clerk-public';
import { verifyClerkOwner } from '@mcp-workers/portal-auth/clerk-owner';
import { renderPage } from '@mcp-workers/ui';
import { isOwnerUiId, ownerUiSessionTargetMatches } from './owner-ui-contract.ts';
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
      if (size > 32768) { await reader.cancel(); return null; }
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
const $=id=>document.getElementById(id),feedback=$('feedback'),status=$('status');
let busy=false,selectedId='',selected=null,selectedRunId='',formSpec=null;
const api=(path,body={})=>Clerk.session.getToken().then(token=>fetch(config.api+path,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)}));
function show(message){feedback.textContent=message||'';feedback.hidden=!message;}
function newId(){return crypto.randomUUID().replaceAll('-','');}
function node(tag,text,className){const e=document.createElement(tag);if(text!==undefined)e.textContent=String(text);if(className)e.className=className;return e;}
function button(parent,label,action,className='button'){const b=node('button',label,className);b.type='button';b.dataset.action=action;parent.appendChild(b);return b;}
function setBusy(value){busy=value;for(const b of document.querySelectorAll('button[data-action],button[type=submit]'))b.disabled=value||b.dataset.unavailable==='true';}
async function call(path,body={}){const response=await api(path,body),result=await response.json();if(!response.ok){const error=new Error(result.error||'request_failed');error.status=response.status;error.code=result.error;throw error;}return result;}
function workflowLabel(w){return w.name+' · '+w.state+(w.published_version_id?' · published':' · draft');}
async function loadInventory(query=''){
 setBusy(true);status.textContent='Loading workflows…';
 try{const result=await call('/inventory',query?{query}:{});renderInventory(result);if(selectedId){try{await readSelected();}catch(e){$('workflow-detail').hidden=true;$('run-detail').hidden=true;show('Selected workflow details unavailable: '+String(e.message||e));}}status.textContent=result.truncated?'Showing the 100 most recently updated workflows. Search to find older workflows.':'Workflows loaded.';}
 catch(e){status.textContent='Workflow inventory unavailable.';show(String(e.message||e));}
 finally{setBusy(false);}
}
function renderInventory(result){
 const host=$('workflow-list');host.replaceChildren();
 for(const w of result.workflows||[]){const b=node('button',workflowLabel(w),'button workflow-choice');b.type='button';b.dataset.workflowId=w.workflow_id;b.setAttribute('aria-current',w.workflow_id===selectedId?'true':'false');host.appendChild(b);}
 $('inventory-empty').hidden=(result.workflows||[]).length>0;
 $('inventory-meta').textContent=result.truncated?'Showing the latest 100; search spans all workflows.':'';
 $('active-inventory').replaceChildren();
 const activeRuns=result.active_runs||[],activeSessions=result.active_sessions||[];
 for(const item of activeRuns){const line=node('p',item.name+' · Run '+item.run_id+' · '+(item.recorded_outcome||item.start_state));$('active-inventory').appendChild(line);}
 for(const item of activeSessions){const line=node('p',item.name+' · Session '+item.recorded_state+' · '+item.session_mode+(item.slot?' · Slot #'+item.slot:''));$('active-inventory').appendChild(line);}
 $('active-panel').hidden=activeRuns.length+activeSessions.length===0;
}
async function selectWorkflow(id){
 if(busy)return;selectedId=id;selected=null;selectedRunId='';show('');$('workflow-detail').hidden=true;$('run-detail').hidden=true;
 setBusy(true);status.textContent='Loading workflow…';
 try{await readSelected();status.textContent='Workflow details loaded.';}
 catch(e){status.textContent='Workflow details unavailable.';show(String(e.message||e));}
 finally{setBusy(false);}
}
async function readSelected(){
 const storageKey='workflow-owner-run:'+selectedId;let intent;try{intent=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{}
 const body={workflow_id:selectedId};if(['unknown','rejected'].includes(intent?.state))body.idempotency_key=intent.key;
 selected=await call('/workflow',body);
 const recovered=selected.run_recovery;
 if(recovered){
  const terminal=['succeeded','failed','indeterminate','cancelled'].includes(recovered.recorded_outcome);
  const unresolved=recovered.start_state==='start_unknown'||recovered.recorded_outcome==='indeterminate';
  if(intent){if(terminal&&!unresolved)sessionStorage.removeItem(storageKey);else{intent.run_id=recovered.run_id;intent.state=unresolved?'unknown':'accepted';intent.recorded_outcome=recovered.recorded_outcome;sessionStorage.setItem(storageKey,JSON.stringify(intent));}}
  selected.recent_runs=selected.recent_runs||[];
  if(!selected.recent_runs.some(run=>run.run_id===recovered.run_id))selected.recent_runs.unshift({...recovered,created_at:Date.now(),updated_at:Date.now()});
 }
 else if(intent?.state==='rejected')sessionStorage.removeItem(storageKey);
 renderWorkflow(selected);
}
function makeInputForm(w){
 const host=$('run-inputs');host.replaceChildren();
 const iface=w.published_run_interface,inputs=iface?.inputs&&typeof iface.inputs==='object'?iface.inputs:{};
 const keys=Object.keys(inputs),known=[];
 for(const key of keys){
  const shape=inputs[key];
  if(shape&&typeof shape==='object'&&shape.type==='integer'&&Number.isFinite(shape.minimum)&&Number.isFinite(shape.maximum)){
   known.push({key,shape});
   const wrap=node('label',key);wrap.htmlFor='input-'+key;
   const input=node('input');input.id='input-'+key;input.type='number';input.min=String(shape.minimum);input.max=String(shape.maximum);
   if(Number.isFinite(shape.default))input.value=String(shape.default);
   if(shape.required===true)input.required=true;
   wrap.appendChild(input);host.appendChild(wrap);
  }else if(shape&&typeof shape==='object'&&shape.type==='boolean'){
   known.push({key,shape});
   const wrap=node('label',key);
   if(shape.const===true)wrap.appendChild(node('span',' true'));
   else{const input=node('select');input.id='input-'+key;input.required=shape.required===true;for(const [value,label] of [['','Not supplied'],['true','True'],['false','False']]){const option=node('option',label);option.value=value;input.appendChild(option);}wrap.appendChild(input);}
   host.appendChild(wrap);
  }
 }
 const unknown=keys.filter(key=>!known.some(x=>x.key===key));
 if(unknown.length){
  const label=node('label','Additional JSON inputs (only enter fields you know are supported)');
  const area=node('textarea');area.id='json-inputs';area.rows=5;area.spellcheck=false;
  area.placeholder='{}';label.appendChild(area);host.appendChild(label);
 }
 const unavailableReason=iface?.top_level_file
  ?'This workflow requires a file input that this page cannot provide. Use the existing Workflow MCP interface.'
  :iface?.available===false?'This Published Workflow is unavailable here ('+(iface.reason||'unsupported interface')+').':'';
 return {inputs,known,unknown,unavailable:Boolean(unavailableReason),unavailableReason};
}
function renderWorkflow(w){
 $('workflow-detail').hidden=false;$('workflow-title').textContent=w.name||'Workflow';
 $('workflow-state').textContent=(w.state||'unknown')+' · '+(w.published_version_id?'Published':'Not published');
 $('workflow-id').textContent=w.workflow_id;
 const actions=$('workflow-actions');actions.replaceChildren();
 if(w.published_version_id&&['active','paused'].includes(w.state))button(actions,w.state==='active'?'Pause new Runs':'Resume new Runs',w.state==='active'?'pause':'resume','button');
 const form=$('run-form'),inputs=makeInputForm(w);formSpec=inputs;
 const existingUbuntuSession=Boolean(w.is_fixed_ubuntu&&w.ubuntu_state?.session&&w.ubuntu_state.session.recorded_state!=='terminated');
 const runnable=Boolean(w.published_version_id&&w.state==='active'&&!inputs.unavailable&&w.published_run_interface&&!existingUbuntuSession);
 form.hidden=!w.published_version_id;$('run-submit').dataset.unavailable=String(!runnable);$('run-submit').disabled=!runnable;
 $('run-existing-session').hidden=!existingUbuntuSession;
 $('run-unavailable').hidden=!inputs.unavailable;$('run-unavailable').textContent=inputs.unavailableReason;
 $('run-not-published').hidden=Boolean(w.published_version_id);
 renderRuns(w);
 renderSessions(w);
}
function renderRuns(w){
 const host=$('run-history');host.replaceChildren();const map=new Map();
 for(const run of [...(w.recent_runs||[]),...(w.active_runs||[])])map.set(run.run_id,run);
 const runs=[...map.values()].sort((a,b)=>(b.updated_at||b.created_at||0)-(a.updated_at||a.created_at||0));
 $('run-empty').hidden=runs.length>0;
 for(const run of runs){const state=run.recorded_outcome||run.start_state||'unknown';const b=node('button','Run '+run.run_id+' · '+state,'button');b.type='button';b.dataset.runId=run.run_id;host.appendChild(b);}
}
function renderSessions(w){
 const host=$('session-list');host.replaceChildren();let count=0;
 for(const run of w.session_runs||[])for(const session of run.sessions||[]){
  if(w.is_fixed_ubuntu&&session.session_mode==='fixed')continue;
  count++;const card=node('section');card.className='panel session-card';
  card.appendChild(node('h3','Session · '+(session.recorded_state||'unknown')));
  card.appendChild(node('p','Run '+run.run_id+' · Step '+session.step_id+' · '+session.session_mode+(session.slot?' · Slot #'+session.slot+' / 4':'')));
  if(session.session_url){try{const url=new URL(session.session_url);if(url.protocol==='https:'&&!url.username&&!url.password){const a=node('a','Open verified Session','button primary');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';card.appendChild(a);}else card.appendChild(node('p',session.session_url));}catch{card.appendChild(node('p','Session URL could not be validated.'));}}
  if(session.private_hostname)card.appendChild(node('code','ssh runner@'+session.private_hostname));
  const device=session.device;
  card.appendChild(node('p','RCA '+(device?.status||'unavailable')+(device?.match_count===1&&device.capability_hints?.shell==='reported_enabled'?' · Shell available':'')));
  host.appendChild(card);
 }
 if(w.is_fixed_ubuntu&&w.ubuntu_state?.session){
  const session=w.ubuntu_state.session,device=w.ubuntu_state.device;
  const targetOk=Boolean(device?.match_count===1&&device?.status==='online'&&device?.capability_hints?.shell==='reported_enabled'&&session?.attempt_id&&session?.github_run_id&&session?.github_run_attempt);
  const card=node('section');card.className='panel session-card';card.appendChild(node('h3','Ubuntu Session · '+(session.recorded_state||'unknown')));
  card.appendChild(node('p','Run '+session.run_id+(w.ubuntu_state.slots?.find(x=>x.run_id===session.run_id)?.slot?' · Slot #'+w.ubuntu_state.slots.find(x=>x.run_id===session.run_id).slot+' / 4':'')));
  if(session.private_hostname)card.appendChild(node('code','ssh runner@'+session.private_hostname));
  card.appendChild(node('p','RCA '+(device?.status||'unavailable')+(device?.capability_hints?.shell==='reported_enabled'?' · Shell available':'')));
  if(targetOk&&session.recorded_state==='ready')button(card,'Stop Ubuntu Session','stop-session','button');
  if(targetOk&&sessionStorage.getItem(stopKey(session)))button(card,'Check stop result','check-stop','button');
  host.appendChild(card);count++;
 }
 $('session-empty').hidden=count>0;
}
function stopKey(session){return 'workflow-owner-stop:'+session.attempt_id+':'+session.github_run_id+':'+session.github_run_attempt;}
function storedStopIntent(session){
 const key=stopKey(session);let intent;
 try{intent=JSON.parse(sessionStorage.getItem(key)||'null');}catch{return null;}
 if(intent&&!intent.state){intent={...intent,state:'unknown'};sessionStorage.setItem(key,JSON.stringify(intent));}
 return intent;
}
function stopTarget(){
 const session=selected?.ubuntu_state?.session,device=selected?.ubuntu_state?.device;
 if(!selected?.is_fixed_ubuntu||!session||device?.match_count!==1||device?.status!=='online'||device?.capability_hints?.shell!=='reported_enabled')return null;
 return {attempt_id:session.attempt_id,github_run_id:session.github_run_id,github_run_attempt:session.github_run_attempt,device_id:device.device_id};
}
async function submitRun(event){
 event.preventDefault();if(busy||!selected)return;
 if(selected.is_fixed_ubuntu&&selected.ubuntu_state?.session&&selected.ubuntu_state.session.recorded_state!=='terminated'){show('An existing Ubuntu Session is active. Use its normal Stop control before starting another.');return;}
 if(formSpec?.unavailable){show(formSpec.unavailableReason);return;}
 const form=formSpec||{known:[],unknown:[]},inputs=Object.create(null);
 try{
  for(const {key,shape} of form.known){const input=$('input-'+key);if(shape.type==='integer'){if(input.value!=='')inputs[key]=Number(input.value);}else if(shape.const===true){inputs[key]=true;}else if(input.value!=='')inputs[key]=input.value==='true';}
  if(form.unknown.length){const raw=$('json-inputs').value.trim();if(raw){const parsed=JSON.parse(raw);if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))throw new Error('JSON inputs must be an object');if(Object.keys(parsed).some(key=>form.known.some(item=>item.key===key)))throw new Error('JSON inputs cannot replace a typed field');Object.assign(inputs,parsed);}}
 }catch(e){show(String(e.message||'Invalid inputs'));return;}
 const storageKey='workflow-owner-run:'+selected.workflow_id;let intent;
 try{intent=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{}
 if(intent?.state==='rejected'){show('The prior admission was rejected; refresh to verify its Run receipt before starting another.');return;}
 if(intent?.state==='unknown'&&intent.published_version_id!==selected.published_version_id){show('The original Run is unresolved against an earlier Published Version. Refresh and reconcile that intent before starting another.');return;}
 if(!intent||intent.state==='accepted'){intent={key:newId(),published_version_id:selected.published_version_id,state:'unknown'};sessionStorage.setItem(storageKey,JSON.stringify(intent));}
 setBusy(true);show('Submitting Run…');
 try{const result=await call('/run',{workflow_id:selected.workflow_id,inputs,idempotency_key:intent.key,expected_published_version_id:selected.published_version_id});
  if(result.status==='existing_session'){sessionStorage.removeItem(storageKey);show('Existing fixed Ubuntu Session reused. Refresh to observe it.');}
  else{if(result.run_id){selectedRunId=result.run_id;intent.run_id=result.run_id;intent.state=result.status==='start_unknown'?'unknown':'accepted';sessionStorage.setItem(storageKey,JSON.stringify(intent));}
  show(result.status==='start_unknown'?'Run outcome is unknown. The same intent is retained.':'Run submitted. Refresh to observe its state.');}
 }catch(e){
  if(e.code==='published_version_changed'){
   intent.state='rejected';sessionStorage.setItem(storageKey,JSON.stringify(intent));
   show('The Published Version changed. Checking whether the original intent created a Run before allowing another.');
  }else show('Run result may be unknown. Refresh before retrying; the original intent is retained. '+String(e.message||''));
 }
 finally{setBusy(false);await refreshSelected();}
}
async function refreshSelected(){if(!selectedId||busy)return;try{await readSelected();}catch(e){show('Refresh failed: '+String(e.message||e));}}
async function workflowAction(action){
 if(busy||!selected)return;setBusy(true);show(action==='pause'?'Pausing new Run admission…':'Resuming Run admission…');
 try{await call('/workflow-control',{workflow_id:selected.workflow_id,action});await loadInventory($('search').value.trim());show(action==='pause'?'New Run admission paused. Existing Runs continue.':'New Run admission resumed.');}
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
}
async function loadRun(runId,mode='status'){
 if(busy)return;selectedRunId=runId;setBusy(true);show('');
 try{const result=await call(mode==='result'?'/result':'/status',{run_id:runId});renderRun(result,mode);}
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
}
function renderRun(result,mode){
 $('run-detail').hidden=false;$('run-detail-title').textContent='Run '+result.run_id+' · '+(result.status||result.recorded_outcome||'unknown');
 $('run-detail-content').replaceChildren();
 const pre=node('pre',JSON.stringify(result,null,2));$('run-detail-content').appendChild(pre);
 const actions=$('run-detail-actions');actions.replaceChildren();
 if(mode!=='result')button(actions,'View result','run-result','button');
 const ubuntuSession=selected?.is_fixed_ubuntu&&String(selected.ubuntu_state?.session?.run_id)===String(result.run_id)
  ?selected.ubuntu_state.session:null;
 for(const step of result.steps||[]){const row=node('div');row.className='actions';row.appendChild(node('span',step.step_id+' · '+step.status));
  if(ubuntuSession?.step_id===step.step_id&&ubuntuSession.recorded_state!=='terminated')row.appendChild(node('span','Use normal Stop for this Ubuntu Session.'));
  else{const cancel=button(row,'Request cancellation','cancel:'+result.run_id+':'+step.step_id,'button');cancel.title='The Workflow service decides whether this Run/Step can be cancelled.';}
  actions.appendChild(row);
 }
}
async function cancelStep(runId,stepId){
 if(busy)return;setBusy(true);show('Requesting cancellation…');
 try{const result=await call('/cancel',{run_id:runId,step_id:stepId});show('Cancellation: '+(result.cancellation||result.status||'requested')+'. Physical termination remains separately verified.');}
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
 await loadRun(runId);
}
async function stopSession(action){
 if(busy)return;const target=stopTarget();if(!target){show('The exact Ubuntu Session target is unavailable. Refresh before operating.');return;}
 const session=selected.ubuntu_state.session,key=stopKey(session);let intent=storedStopIntent(session);
 if(action==='request-stop'){
  if(intent?.state==='unknown'){await sendStopIntent(target,key,intent,true);return;}
  if(['pending','checking','stopping'].includes(intent?.state))
   intent={request_id:intent.request_id,operation_id:'web-'+newId(),action:'stop-status'};
  else if(!intent||intent.state==='blocked')
   intent={request_id:newId(),operation_id:'web-'+newId(),action:'request-stop'};
  if(intent)sessionStorage.setItem(key,JSON.stringify(intent));
 }
 if(action==='stop-status'){if(!intent){show('No original stop request is recorded.');return;}intent={request_id:intent.request_id,operation_id:'web-'+newId(),action};sessionStorage.setItem(key,JSON.stringify(intent));}
 intent={...intent,state:'unknown'};sessionStorage.setItem(key,JSON.stringify(intent));
 await sendStopIntent(target,key,intent);
}
async function sendStopIntent(target,key,intent,reconcile=false){
 setBusy(true);show(reconcile?'Checking the original stop operation…':'Requesting normal Session stop…');
 try{
  let result;
  if(reconcile){result=await call('/session-command',{action:'operation-status',operation_id:intent.operation_id,...target});}
  else result=await call('/session-command',{action:intent.action,request_id:intent.request_id,operation_id:intent.operation_id,...target});
  if(result.operation_id!==undefined&&result.operation_id!==intent.operation_id)throw new Error('stop_operation_mismatch');
  if(result.status==='running'||result.status==='admitted'){sessionStorage.setItem(key,JSON.stringify({...intent,state:'unknown'}));show('Stop command is still running. Check its result later.');return;}
  if(!['completed','failed'].includes(result.status)){sessionStorage.setItem(key,JSON.stringify({...intent,state:'unknown'}));show('Stop outcome is unknown. Keep the original request and check again.');return;}
  const sessionId=result.session_id||result.receipt?.session_id;if(!sessionId){sessionStorage.setItem(key,JSON.stringify({...intent,state:'unknown'}));show('Stop command finished without a readable receipt.');return;}
  const output=await call('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...target});
  if(!['completed','failed'].includes(output.status)||output.eof!==true)throw new Error('stop_output_unavailable');
  const receipt=JSON.parse(String(output.text||''));
  if(receipt.request_id!==intent.request_id||!['pending','checking','blocked','stopping','stopped','unknown'].includes(receipt.state))throw new Error('stop_receipt_unverified');
  if(receipt.state==='stopped')sessionStorage.removeItem(key);else sessionStorage.setItem(key,JSON.stringify({...intent,state:receipt.state}));
  show('Normal stop: '+receipt.state+(receipt.reason?' · '+receipt.reason:'')+'. Physical termination is shown only after verified status.');
 }catch(e){sessionStorage.setItem(key,JSON.stringify({...intent,state:'unknown'}));show('Stop result is unknown. The same operation ID is retained for reconciliation. '+String(e.message||''));}
 finally{setBusy(false);await refreshSelected();}
}
async function reconcileStop(){
 const session=selected?.ubuntu_state?.session;if(!session)return;const key=stopKey(session),intent=storedStopIntent(session),target=stopTarget();
 if(!intent||!target){show('Refresh to restore the exact Session target and original stop request.');return;}
 await sendStopIntent(target,key,intent,true);
}
function handleClick(event){
 const b=event.target.closest('button');if(!b)return;
 if(b.dataset.workflowId)return selectWorkflow(b.dataset.workflowId);
 if(b.dataset.runId)return loadRun(b.dataset.runId);
 const action=b.dataset.action||'';
 if(action==='refresh')return loadInventory($('search').value.trim());
 if(action==='search')return loadInventory($('search').value.trim());
 if(action==='pause'||action==='resume')return workflowAction(action);
 if(action==='run-result')return loadRun(selectedRunId,'result');
 if(action.startsWith('cancel:')){const [,runId,stepId]=action.split(':');return cancelStep(runId,stepId);}
 if(action==='stop-session')return stopSession('request-stop');
 if(action==='check-stop'){const intent=storedStopIntent(selected?.ubuntu_state?.session||{});return intent?.state==='unknown'?reconcileStop():stopSession('stop-status');}
}
document.addEventListener('click',handleClick);
$('search-form').addEventListener('submit',event=>{event.preventDefault();loadInventory($('search').value.trim());});
$('run-form').addEventListener('submit',submitRun);
document.getElementById('signin').href=config.signIn;
const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
clerk.onerror=()=>status.textContent='Clerk is unavailable.';
clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){$('signin-panel').hidden=false;status.textContent='Sign in to manage workflows.';return;}await loadInventory();}catch{status.textContent='Owner session could not be verified.';}};
document.head.appendChild(clerk);
`;
  const html = renderPage({ title: 'Workflow Portal', label: 'Workflows', heading: 'Workflow runs', width: 'wide',
    nonce, noReferrer: true,
    styles: `#signin-panel{margin:20px 0}#layout{display:grid;grid-template-columns:minmax(220px,1fr) minmax(0,2fr);gap:20px}#workflow-list,#run-history{display:grid;gap:8px}.workflow-choice{text-align:left}#workflow-detail .panel{margin:12px 0}#feedback{margin:12px 0;white-space:pre-wrap;overflow-wrap:anywhere}#run-inputs{display:grid;gap:10px;margin:12px 0}#run-inputs input,#run-inputs textarea,#run-inputs select{display:block;max-width:100%;width:100%;margin-top:5px;padding:8px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg)}#run-detail pre{white-space:pre-wrap;overflow-wrap:anywhere}#active-inventory p{margin:6px 0}.session-card code{display:block;overflow-wrap:anywhere}@media(max-width:760px){#layout{grid-template-columns:1fr}}`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Loading workflows…</p>
<p id="feedback" role="status" aria-live="polite" hidden></p>
<main id="layout">
<section class="panel"><h2>Workflows</h2><form id="search-form" class="actions"><label for="search">Search name or ID</label><input id="search" type="search"><button class="button" type="submit">Search</button></form><p id="inventory-meta"></p><div id="workflow-list"></div><p id="inventory-empty" hidden>No matching workflows.</p><div id="active-panel" hidden><h3>Active work</h3><div id="active-inventory"></div></div><button class="button" data-action="refresh">Refresh</button></section>
 <section id="workflow-detail" hidden><section class="panel"><h2 id="workflow-title"></h2><p id="workflow-state"></p><code id="workflow-id"></code><div id="workflow-actions" class="actions"></div></section>
  <section id="run-not-published" class="panel" hidden>This workflow has no Published Version and cannot be run here.</section>
  <p id="run-existing-session" class="panel" hidden>An existing fixed Ubuntu Session is active. Reuse it from the Sessions panel, or stop it through its normal Stop control.</p>
  <section id="run-unavailable" class="panel" hidden></section>
  <form id="run-form" class="panel" hidden><h3>Run published workflow</h3><div id="run-inputs"></div><button id="run-submit" type="submit" class="button primary">Run</button></form>
  <section class="panel"><h3>Recent and active Runs</h3><div id="run-history"></div><p id="run-empty" hidden>No recorded Runs.</p></section>
  <section class="panel"><h3>Sessions</h3><div id="session-list"></div><p id="session-empty" hidden>No active Sessions.</p></section>
  <section id="run-detail" class="panel" hidden><h3 id="run-detail-title"></h3><div id="run-detail-actions" class="actions"></div><div id="run-detail-content"></div></section>
 </section>
</main>`, script });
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
function exactKeys(input:Record<string,unknown>,allowed:string[]):boolean {
  return Object.keys(input).every(key=>allowed.includes(key));
}
function isOwnerUiPath(path: string): boolean {
  return path === '/' || path.startsWith(base + '/');
}
export { isOwnerUiPath };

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
    if(url.pathname===base+'/inventory'){
      if(!exactKeys(input,['query'])||(input.query!==undefined&&
        (typeof input.query!=='string'||!input.query.trim()||input.query.length>128)))return json(400,'bad_request');
      return Response.json(await service.ownerUiInventory(input.query as string|undefined),{headers});
    }
    if(url.pathname===base+'/workflow'){
      if(!exactKeys(input,['workflow_id','idempotency_key'])||!isOwnerUiId(input.workflow_id)||
        (input.idempotency_key!==undefined&&!isOwnerUiId(input.idempotency_key)))return json(400,'bad_request');
      const snapshot=await service.ownerUiWorkflow(input.workflow_id);
      const devices= snapshot.session_runs.length ? await env.REMOTE_CONTROL_OWNER?.listDevices().catch(()=>null)??null : null;
      const session_runs=snapshot.session_runs.map((run:any)=>({...run,sessions:run.sessions.map((session:any)=>{
        const matches=Array.isArray(devices)?devices.filter((device:any)=>device?.grant_type==='session'&&
          device.session_attempt_id===session.attempt_id&&device.session_run_id===session.github_run_id&&
          device.session_run_attempt===session.github_run_attempt):[];
        const device=matches.length===1?matches[0]:null;
        return {...session,device:device?{device_id:device.device_id,status:device.status,
          capability_hints:device.capability_hints,match_count:matches.length}:{status:devices===null?'unavailable':'unmatched',match_count:matches.length}};
      })}));
      const runRecovery=typeof input.idempotency_key==='string'
        ?await service.ownerRunStartByAdmissionKey(input.workflow_id,input.idempotency_key):null;
      const response:Record<string,unknown>={...snapshot,session_runs,
        ...(typeof input.idempotency_key==='string'?{run_recovery:runRecovery}: {})};
      if(snapshot.is_fixed_ubuntu){
        const ubuntu=await service.ownerUbuntuSnapshot();
        let device:null|Record<string,unknown>=null;
        if(ubuntu.session){
          const candidates=Array.isArray(devices)?devices.filter((x:any)=>x?.grant_type==='session'&&
            x.session_attempt_id===ubuntu.session?.attempt_id&&x.session_run_id===ubuntu.session?.github_run_id&&
            x.session_run_attempt===ubuntu.session?.github_run_attempt):[];
          if(candidates.length===1){const x=candidates[0] as Record<string,unknown>;device={device_id:x.device_id,
            status:x.status,capability_hints:x.capability_hints,match_count:1};}
          else device={status:devices===null?'unavailable':'unmatched',match_count:candidates.length};
        }
        response.ubuntu_state={...ubuntu,device};
      }
      return Response.json(response,{headers});
    }
    if(url.pathname===base+'/run'){
      if(!exactKeys(input,['workflow_id','inputs','idempotency_key','expected_published_version_id'])||
        !isOwnerUiId(input.workflow_id)||!isOwnerUiId(input.idempotency_key)||
        !isOwnerUiId(input.expected_published_version_id)||(input.inputs!==undefined&&!isObject(input.inputs)))return json(400,'bad_request');
      const existingSessionRun=await service.ownerExistingFixedUbuntuSessionRun(input.workflow_id);
      if(existingSessionRun)return Response.json({status:'existing_session',run_id:existingSessionRun},{headers});
      const result=await service.start(input.workflow_id,input.inputs as Record<string,unknown>|undefined,
        input.idempotency_key,undefined,false,input.expected_published_version_id);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/workflow-control'){
      if(!exactKeys(input,['workflow_id','action'])||!isOwnerUiId(input.workflow_id)||
        !['pause','resume'].includes(String(input.action)))return json(400,'bad_request');
      const result=input.action==='pause'?await service.pause(input.workflow_id):await service.resume(input.workflow_id);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/status'||url.pathname===base+'/result'){
      if(!exactKeys(input,['run_id'])||!isOwnerUiId(input.run_id))return json(400,'bad_request');
      const result=url.pathname===base+'/status'?await service.status(input.run_id):await service.result(input.run_id);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/cancel'){
      if(!exactKeys(input,['run_id','step_id'])||!isOwnerUiId(input.run_id)||!isOwnerUiId(input.step_id))return json(400,'bad_request');
      if(await service.ownerIsActiveFixedUbuntuSessionStep(input.run_id,input.step_id))return json(409,'ubuntu_session_requires_normal_stop');
      return Response.json(await service.cancel(input.run_id,input.step_id,false),{headers});
    }
    if(url.pathname===base+'/session-command'){
      const targetFields=['attempt_id','github_run_id','github_run_attempt','device_id'];
      if(!exactKeys(input,['action','operation_id','request_id','session_id',...targetFields])||
         !isOwnerUiId(input.operation_id))return json(400,'bad_request');
      const allowedActions=new Set(['request-stop','stop-status','operation-status','read-output']);
      if(!allowedActions.has(String(input.action)))return json(400,'bad_request');
      const snapshot=await service.ownerUbuntuSnapshot();
      const session=snapshot.session;
      if(!session||session.recorded_state!=='ready'&&input.action==='request-stop')return json(409,'ubuntu_session_not_ready');
      if(typeof session.attempt_id!=='string'||typeof session.github_run_id!=='number'||
        !Number.isSafeInteger(session.github_run_id)||typeof session.github_run_attempt!=='number'||
        !Number.isSafeInteger(session.github_run_attempt))return json(409,'session_identity_unavailable');
      if(!ownerUiSessionTargetMatches(input,session))return json(409,'session_target_changed');
      const devices=await env.REMOTE_CONTROL_OWNER?.listDevices();
      if(!Array.isArray(devices))return json(503,'rca_unavailable');
      const matches=devices.filter((device:any)=>device?.grant_type==='session'&&device.device_id===input.device_id&&
        device.session_attempt_id===session.attempt_id&&device.session_run_id===session.github_run_id&&
        device.session_run_attempt===session.github_run_attempt);
      if(matches.length!==1)return json(409,'session_device_not_unique');
      const device=matches[0];
      if(device.status!=='online'||device.capability_hints?.shell!=='reported_enabled')return json(409,'session_device_unavailable');
      const target={device_id:device.device_id as string,attempt_id:session.attempt_id,
        run_id:session.github_run_id,run_attempt:session.github_run_attempt};
      if(input.action==='operation-status'){
        if(Object.keys(input).length!==6)return json(400,'bad_request');
        return Response.json(await env.REMOTE_CONTROL_OWNER?.sessionOperationStatus({...target,operation_id:input.operation_id})??{status:'unavailable'},{headers});
      }
      if(input.action==='read-output'){
        if(Object.keys(input).length!==7||typeof input.session_id!=='string'||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.session_id))return json(400,'bad_request');
        return Response.json(await env.REMOTE_CONTROL_OWNER?.readSessionCommand({...target,session_id:input.session_id})??{status:'unavailable'},{headers});
      }
      if(!['request-stop','stop-status'].includes(String(input.action))||!isOwnerUiId(input.request_id)||Object.keys(input).length!==7)return json(400,'bad_request');
      const result=await env.REMOTE_CONTROL_OWNER?.startSessionCommand({...target,action:String(input.action),
        request_id:input.request_id,operation_id:input.operation_id});
      return Response.json(result??{status:'unavailable'},{headers});
    }
    return json(404,'not_found');
  }catch(error){
    if(error instanceof StateError)return json(409,error.code);
    return json(503,'workflow_state_unavailable');
  }
}
