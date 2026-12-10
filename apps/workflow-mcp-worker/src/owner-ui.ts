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
let busy=false,selectedId='',selected=null,selectedRunId='',formSpec=null,view='inventory',runMode='status';
let refreshTimer=null,refreshTarget='',refreshUntil=0,liveRead=null,visibleRun=null;
const pendingStops=new Map();let stopFeedbackKey='';
const api=(path,body={})=>Clerk.session.getToken().then(token=>fetch(config.api+path,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)}));
function show(message){stopFeedbackKey='';feedback.textContent=message||'';feedback.hidden=!message;}
function newId(){return crypto.randomUUID().replaceAll('-','');}
function node(tag,text,className){const e=document.createElement(tag);if(text!==undefined)e.textContent=String(text);if(className)e.className=className;return e;}
function button(parent,label,action,className='button'){const b=node('button',label,className);b.type='button';b.dataset.action=action;parent.appendChild(b);return b;}
function setBusy(value){if(value)liveRead=null;busy=value;for(const b of document.querySelectorAll('button[data-action],button[data-workflow-id],button[data-run-id],button[type=submit]'))b.disabled=value||b.dataset.unavailable==='true';if(!value)armLiveRefresh();}
async function call(path,body={}){const response=await api(path,body),result=await response.json();if(!response.ok){const error=new Error(result.error||'request_failed');error.status=response.status;error.code=result.error;throw error;}return result;}
function friendlyState(value){return String(value||'unknown').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());}
function timestamp(value){
 if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return '';
 const date=new Date(value);if(!Number.isFinite(date.getTime()))return '';
 const today=new Date(),sameDay=date.toDateString()===today.toDateString();
 const time=date.toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
 return sameDay?'Today, '+time:date.toLocaleDateString(undefined,{...(date.getFullYear()===today.getFullYear()?{}:{year:'numeric'}),month:'short',day:'numeric'})+' · '+time;
}
function runLabel(run){const created=timestamp(run.created_at),updated=timestamp(run.updated_at);return created||(updated?'Updated '+updated:'Run '+String(run.run_id).slice(0,8)+' · Time unavailable');}
function rowButton(parent,label,subtitle){
 const b=node('button',undefined,'button list-row');b.type='button';
 const content=node('span',undefined,'row-copy');content.appendChild(node('span',label,'row-title'));
 if(subtitle){const sub=node('span',subtitle,'row-subtitle');if(/failed|indeterminate|unknown|blocked|unavailable|paused|not published/i.test(subtitle))sub.className+=' warning';content.appendChild(sub);}
 b.appendChild(content);const arrow=node('span','›','row-arrow');arrow.setAttribute('aria-hidden','true');b.appendChild(arrow);parent.appendChild(b);return b;
}
function markSelection(){for(const b of $('workflow-list').children)b.setAttribute('aria-current',b.dataset.workflowId===selectedId?'true':'false');}
function sessionIdentity(runId,s){
 return JSON.stringify([runId,s.step_id,s.attempt_id??null,s.github_run_id??null,s.github_run_attempt??null]);
}
function pendingStop(runId,s){
 const key=sessionIdentity(runId,s);
 const intent=s.attempt_id&&s.github_run_id&&s.github_run_attempt?storedStopIntent(s):null;
 if(intent?.state==='blocked')return false;
 return pendingStops.has(key)||['pending','checking','stopping','unknown'].includes(intent?.state);
}
function confirmSessionTermination(result){
 for(const s of result.sessions||[]){
  if(s.recorded_state!=='terminated')continue;
  const key=sessionIdentity(result.run_id,s);
  pendingStops.delete(key);
  if(stopFeedbackKey===key)show('Session terminated.');
 }
}
function stopLiveRefresh(){if(refreshTimer!==null)clearTimeout(refreshTimer);refreshTimer=null;refreshTarget='';refreshUntil=0;liveRead=null;}
function scheduleLiveRefresh(result){
 const runId=result.run_id,sessions=result.sessions;
 // The pinned Run contract includes sessions (even an empty array) only for Session plans.
 const pending=Array.isArray(sessions)&&(sessions.some(s=>['queued','starting','stopping'].includes(s.recorded_state)||(s.recorded_state!=='terminated'&&pendingStop(runId,s)))||
  (!sessions.length&&['queued','running','waiting','starting'].includes(result.status)&&result.start_state!=='start_unknown'));
 if(view!=='run'||runMode!=='status'||!pending||!runId||runId!==selectedRunId){stopLiveRefresh();return;}
 if(refreshTarget!==runId){stopLiveRefresh();refreshTarget=runId;refreshUntil=Date.now()+6*60*1000;}
 armLiveRefresh();
}
function armLiveRefresh(){
 const runId=refreshTarget;
 if(!runId||view!=='run'||runMode!=='status'||selectedRunId!==runId||document.hidden||refreshTimer!==null||liveRead||Date.now()>=refreshUntil)return;
 refreshTimer=setTimeout(async()=>{
  refreshTimer=null;
  if(document.hidden||view!=='run'||selectedRunId!==runId||refreshTarget!==runId||Date.now()>=refreshUntil)return;
  if(busy){armLiveRefresh();return;}
  const read={};liveRead=read;
  const current=()=>liveRead===read&&!busy&&!document.hidden&&view==='run'&&runMode==='status'&&selectedRunId===runId&&refreshTarget===runId;
  try{
   const result=await call('/status',{run_id:runId});
   if(!current())return;
   if(result.run_id!==runId)throw Error('run_status_mismatch');
   renderRun(result,'status');status.textContent='';scheduleLiveRefresh(result);
  }catch(e){if(current()){status.textContent='Run details unavailable: '+String(e.message||e);stopLiveRefresh();}}
  finally{if(liveRead===read)liveRead=null;armLiveRefresh();}
 },12000);
}
document.addEventListener('visibilitychange',()=>{
 if(document.hidden){if(refreshTimer!==null)clearTimeout(refreshTimer);refreshTimer=null;liveRead=null;}
 else armLiveRefresh();
});
function setView(next,navigate=false){
 if(next!=='run'){stopLiveRefresh();visibleRun=null;}
 document.body?.setAttribute('data-workflow-view',next);
 view=next;$('layout').dataset.view=next;
 $('workflow-detail').hidden=next==='inventory';$('workflow-main').hidden=next==='run';$('run-detail').hidden=next!=='run';markSelection();
 if(navigate){
  const heading=$(next==='inventory'?'inventory-title':next==='workflow'?'workflow-title':'run-detail-title');
  heading.focus?.({preventScroll:true});
  if(typeof matchMedia==='function'&&matchMedia('(max-width:760px)').matches)globalThis.scrollTo?.({top:0});
 }
}
function backToInventory(){
 if(busy)return;selectedId='';selectedRunId='';selected=null;formSpec=null;show('');setView('inventory',true);return loadInventory($('search').value.trim());
}
function backToWorkflow(){if(busy||!selected)return;selectedRunId='';show('');setView('workflow',true);return refreshSelected();}
async function loadInventory(query=''){
 setBusy(true);$('inventory-retry').hidden=true;status.textContent='Loading workflows…';
 try{const result=await call('/inventory',query?{query}:{});renderInventory(result);if(selectedId){try{await readSelected();}catch(e){selectedId='';selected=null;selectedRunId='';setView('inventory');status.textContent='Selected workflow details unavailable: '+String(e.message||e);return;}}status.textContent=result.truncated?'Showing the 100 most recently updated workflows. Search to find older workflows.':'';}
 catch(e){status.textContent='Workflow inventory unavailable: '+String(e.message||e);$('inventory-retry').hidden=false;}
 finally{setBusy(false);}
}
function renderInventory(result){
 $('layout').hidden=false;$('inventory-retry').hidden=true;
 const host=$('workflow-list');host.replaceChildren();
 const activeRuns=result.active_runs||[],activeSessions=result.active_sessions||[];
 for(const w of result.workflows||[]){
  const description=w.state==='active'&&w.published_version_id?'':!w.published_version_id?'Not published':friendlyState(w.state);
  const b=rowButton(host,w.name,description);b.dataset.workflowId=w.workflow_id;const held=activeSessions.filter(s=>s.workflow_id===w.workflow_id);if(held.length===1&&held[0].run_id)b.dataset.runId=held[0].run_id;b.setAttribute('aria-current',w.workflow_id===selectedId?'true':'false');
 }
 $('inventory-empty').hidden=(result.workflows||[]).length>0;
 $('inventory-meta').textContent=result.truncated?'Showing the latest 100; search spans all workflows.':'';
 $('active-inventory').replaceChildren();
 $('slots-summary').textContent=activeSessions.length+' active '+(activeSessions.length===1?'Session':'Sessions');
 $('active-empty').hidden=activeRuns.length+activeSessions.length>0;
 for(const item of activeSessions){
  const b=rowButton($('active-inventory'),item.name,friendlyState(item.recorded_state));
  b.dataset.workflowId=item.workflow_id;if(item.run_id)b.dataset.runId=item.run_id;
 }
 for(const item of activeRuns.filter(run=>!activeSessions.some(session=>session.run_id===run.run_id))){
  const b=rowButton($('active-inventory'),item.name,'Run · '+friendlyState(item.recorded_outcome||item.start_state));b.dataset.workflowId=item.workflow_id;b.dataset.runId=item.run_id;
 }
}
async function selectWorkflow(id){
 if(busy)return false;selectedId=id;selected=null;selectedRunId='';show('');setView('inventory');
 setBusy(true);status.textContent='Loading workflow…';
 try{await readSelected();setView('workflow',true);status.textContent='';return true;}
 catch(e){selectedId='';selected=null;setView('inventory');status.textContent='Workflow details unavailable: '+String(e.message||e);return false;}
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
  if(!selected.recent_runs.some(run=>run.run_id===recovered.run_id))selected.recent_runs.unshift(recovered);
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
   const wrap=node('label',key==='duration_minutes'?'Duration (minutes)':key);wrap.htmlFor='input-'+key;
   const input=node('input');input.id='input-'+key;input.type='number';input.min=String(shape.minimum);input.max=String(shape.maximum);
   if(Number.isFinite(shape.default))input.value=String(shape.default);
   if(shape.required===true)input.required=true;
   wrap.appendChild(input);wrap.appendChild(node('small',shape.minimum+'–'+shape.maximum+(key==='duration_minutes'?' min':'')));host.appendChild(wrap);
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
 $('workflow-title').textContent=w.name||'Workflow';
 $('workflow-state').textContent=w.state==='active'&&w.published_version_id?'':!w.published_version_id?'Not published':friendlyState(w.state);
 $('workflow-id').textContent=w.workflow_id;
 const actions=$('workflow-actions');actions.replaceChildren();$('workflow-options').open=false;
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
 for(const run of [...(w.recent_runs||[]),...(w.active_runs||[])])map.set(run.run_id,{...map.get(run.run_id),...run});
 const runs=[...map.values()].sort((a,b)=>(b.updated_at||b.created_at||0)-(a.updated_at||a.created_at||0));
 $('run-empty').hidden=runs.length>0;
 for(const run of runs){const state=run.recorded_outcome||run.start_state||'unknown';const b=rowButton(host,runLabel(run),friendlyState(state));b.dataset.runId=run.run_id;b.title='Run '+run.run_id;}
}
function sessionCard(session,runId,device,fixed=false,compact=false){
 const card=node('section',undefined,'session-card');
 card.appendChild(node('h3',compact?friendlyState(session.recorded_state):(fixed?'Ubuntu Session':'Session')+' · '+friendlyState(session.recorded_state)));
 if(session.session_url&&session.recorded_state==='ready'){try{const url=new URL(session.session_url);if(url.protocol==='https:'&&!url.username&&!url.password){const a=node('a','Open','button primary');a.href=url.href;a.target='_blank';a.rel='noopener noreferrer';card.appendChild(a);}else card.appendChild(node('p',session.session_url));}catch{card.appendChild(node('p','Session URL could not be validated.'));}}
 if(session.private_hostname&&session.recorded_state==='ready')card.appendChild(node('code','ssh runner@'+session.private_hostname));
 if(device&&device.status!=='online'&&session.recorded_state!=='terminated')card.appendChild(node('p','Remote control '+friendlyState(device.status||'unavailable'),'warning'));
 if(fixed&&device?.status==='online'&&device.capability_hints?.shell!=='reported_enabled')card.appendChild(node('p','Remote shell unavailable','warning'));
 const details=node(compact?'section':'details');if(!compact)details.appendChild(node('summary','Technical details'));
 details.appendChild(node('code','Run '+runId+' · Step '+session.step_id));
 details.appendChild(node('p',friendlyState(session.session_mode)+(session.slot?' · Slot '+session.slot+' / 4':'')));
 if(device)details.appendChild(node('p','RCA '+(device.status||'unavailable')+(device.match_count===1&&device.capability_hints?.shell==='reported_enabled'?' · Shell available':'')));
 const intent=fixed?storedStopIntent(session):null;
 if(intent)details.appendChild(node('p','Stop receipt: '+friendlyState(intent.state)+' · Operation '+intent.operation_id));
 return {card,details};
}
function renderSessions(w){
 const host=$('session-list');host.replaceChildren();let count=0;
 for(const run of w.session_runs||[])for(const session of run.sessions||[]){
  if(session.recorded_state==='terminated'||(w.is_fixed_ubuntu&&session.session_mode==='fixed'))continue;
  count++;const {card,details}=sessionCard(session,run.run_id,session.device);
  button(card,'View run','view-session-run:'+run.run_id,'button');
  card.appendChild(details);host.appendChild(card);
 }
 if(w.is_fixed_ubuntu&&w.ubuntu_state?.session&&w.ubuntu_state.session.recorded_state!=='terminated'){
  const session=w.ubuntu_state.session,device=w.ubuntu_state.device;
  const targetOk=Boolean(device?.match_count===1&&device?.status==='online'&&device?.capability_hints?.shell==='reported_enabled'&&session?.attempt_id&&session?.github_run_id&&session?.github_run_attempt);
  const slot=w.ubuntu_state.slots?.find(x=>x.run_id===session.run_id)?.slot;
  const {card,details}=sessionCard({...session,slot},session.run_id,device,true);
  if(targetOk&&session.recorded_state==='ready'&&!pendingStops.has(sessionIdentity(session.run_id,session)))button(card,'Stop Ubuntu Session','stop-session','button');
  if(targetOk&&sessionStorage.getItem(stopKey(session)))button(card,'Check stop result','check-stop','button');
  button(card,'View run','view-session-run:'+session.run_id,'button');
  card.appendChild(details);host.appendChild(card);count++;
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
  if(result.status==='existing_session'){sessionStorage.removeItem(storageKey);intent.run_id=result.run_id;intent.state='accepted';selectedRunId=result.run_id;show('Existing fixed Ubuntu Session reused.');}
  else{if(result.run_id){selectedRunId=result.run_id;intent.run_id=result.run_id;intent.state=result.status==='start_unknown'?'unknown':'accepted';sessionStorage.setItem(storageKey,JSON.stringify(intent));}
  show(result.status==='start_unknown'?'Run outcome is unknown. The same intent is retained.':'Run submitted.');}
 }catch(e){
  if(e.code==='published_version_changed'){
   intent.state='rejected';sessionStorage.setItem(storageKey,JSON.stringify(intent));
   show('The Published Version changed. Checking whether the original intent created a Run before allowing another.');
  }else show('Run result may be unknown. Refresh before retrying; the original intent is retained. '+String(e.message||''));
 }
 finally{setBusy(false);await refreshSelected();}
 if(intent?.state==='accepted'&&intent.run_id&&selectedRunId===intent.run_id&&view==='workflow'){show('');await loadRun(intent.run_id,'status');}
}
async function refreshSelected(stopSession){
 if(!selectedId||busy)return false;
 const previous=selected?.ubuntu_state?.session;
 const original=stopSession||(previous&&(storedStopIntent(previous)||pendingStops.has(sessionIdentity(previous.run_id,previous)))?previous:null);
 setBusy(true);status.textContent='Refreshing workflow…';
 try{
  await readSelected();status.textContent='';
  if(original&&(selected?.ubuntu_state?.session?.attempt_id!==original.attempt_id||selected?.ubuntu_state?.session?.recorded_state==='terminated')){
   try{
    const result=await call('/status',{run_id:original.run_id});
    const physical=(result.sessions||[]).find(s=>s.step_id===original.step_id&&s.attempt_id===original.attempt_id&&s.github_run_id===original.github_run_id&&s.github_run_attempt===original.github_run_attempt);
    if(result.run_id===original.run_id&&physical?.recorded_state==='terminated'){pendingStops.delete(sessionIdentity(original.run_id,original));show('Session terminated.');}
   }catch{/* Preserve the original receipt; absence or an unavailable read is not termination proof. */}
  }
  return true;
 }catch(e){status.textContent='Refresh failed: '+String(e.message||e);return false;}finally{setBusy(false);}
}
async function workflowAction(action){
 if(busy||!selected)return;setBusy(true);show(action==='pause'?'Pausing new Run admission…':'Resuming Run admission…');
 try{await call('/workflow-control',{workflow_id:selected.workflow_id,action});await loadInventory($('search').value.trim());show(action==='pause'?'New Run admission paused. Existing Runs continue.':'New Run admission resumed.');}
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
}
async function loadRun(runId,mode='status',keepFeedback=false){
 if(busy)return;if(runId!==selectedRunId)stopLiveRefresh();setBusy(true);status.textContent='Loading run…';if(!keepFeedback&&runId!==selectedRunId)show('');
 try{const result=await call(mode==='result'?'/result':'/status',{run_id:runId});if(result.run_id!==runId)throw Error('run_status_mismatch');selectedRunId=runId;runMode=mode;renderRun(result,mode);setView('run',true);scheduleLiveRefresh(result);}
 catch(e){status.textContent='Run details unavailable: '+String(e.message||e);stopLiveRefresh();return;}finally{setBusy(false);}
 status.textContent='';
}
function renderRun(result,mode){
 visibleRun=result;confirmSessionTermination(result);
 const state=result.status||result.recorded_outcome||'unknown';
 const hasSessions=Array.isArray(result.sessions);
 $('run-detail-title').textContent=selected?.name||'Workflow';
 if(result.run_id!==$('run-technical-details').dataset.runId){$('run-technical-details').open=false;$('run-technical-details').dataset.runId=result.run_id;}
 $('run-primary-state').textContent=hasSessions&&result.sessions.length?'':hasSessions&&['queued','running','waiting','starting'].includes(state)?'Starting…':friendlyState(state);
 const record=[...(selected?.recent_runs||[]),...(selected?.active_runs||[])].find(run=>run.run_id===result.run_id);
 const starting=hasSessions&&(!result.sessions.length&&['queued','running','waiting','starting'].includes(state)||result.sessions.some(s=>['queued','starting'].includes(s.recorded_state)));
 const elapsed=starting&&typeof record?.created_at==='number'&&record.created_at>0?Math.max(0,Math.floor((Date.now()-record.created_at)/1000)):null;
 $('run-detail-time').textContent=hasSessions?(elapsed===null?'':Math.floor(elapsed/60)+'m '+(elapsed%60)+'s elapsed'):record?runLabel(record):'';
 const content=$('run-detail-content');content.replaceChildren();
 const actions=$('run-detail-actions');actions.replaceChildren();
 const ubuntuSession=selected?.is_fixed_ubuntu&&selected.ubuntu_state?.session?.run_id===result.run_id?selected.ubuntu_state.session:null;
 const sessions=result.sessions||[],steps=$('run-steps');steps.replaceChildren();$('run-session-technical').replaceChildren();
 for(const session of sessions){
  const fixed=Boolean(ubuntuSession?.step_id===session.step_id&&ubuntuSession.attempt_id===session.attempt_id);
  const normalStop=selected?.is_fixed_ubuntu&&session.session_mode==='fixed'&&session.recorded_state!=='terminated';
  const key=sessionIdentity(result.run_id,session),intent=fixed?storedStopIntent(session):null;
  const pending=session.recorded_state!=='terminated'&&pendingStop(result.run_id,session);
  const uncertain=pending&&(intent?.state==='unknown'||pendingStops.get(key)==='cancel_unknown');
  const displayed=pending?{...session,recorded_state:uncertain&&session.recorded_state!=='stopping'?'stop_unconfirmed':'stopping'}:session;
  const {card,details}=sessionCard(displayed,result.run_id,fixed?selected.ubuntu_state.device:null,fixed||Boolean(sessionStorage.getItem(stopKey(session))),true);
  if(sessions.length>1)card.children[0].textContent=session.step_id+' · '+friendlyState(displayed.recorded_state);
  if(pending){details.appendChild(node('p','Last recorded physical state: '+friendlyState(session.recorded_state)));if(pendingStops.has(key))details.appendChild(node('p','Stop receipt: '+friendlyState(pendingStops.get(key))));}
  if(normalStop){if(fixed&&stopTarget()){if(session.recorded_state==='ready'&&!pending)button(card,'Stop','stop-session','button');if(storedStopIntent(session))button(card,'Check stop result','check-stop','button');}else button(card,'Manage Session','back-workflow','button');}
  else if(!pending&&['queued','starting','ready','uncertain'].includes(session.recorded_state))button(card,session.recorded_state==='ready'?'Stop':session.recorded_state==='uncertain'?'Request cancellation':'Cancel','cancel:'+result.run_id+':'+session.step_id,'button');
  $('run-session-technical').appendChild(details);content.appendChild(card);
 }
 if(result.error_code)content.appendChild(node('p',friendlyState(result.error_code),'warning'));
 else if(hasSessions&&['failed','indeterminate'].includes(state))content.appendChild(node('p',sessions.some(s=>s.recorded_state==='ready')?'A workflow step did not complete. See Details.':state==='indeterminate'?'Run outcome is unknown. See Details.':'Run failed. See Details.','warning'));
 if(mode==='result'&&result.result!==undefined&&result.result!==null){
  const section=node('section',undefined,'result-section');section.appendChild(node('h3','Result'));section.appendChild(node('pre',typeof result.result==='string'?result.result:JSON.stringify(result.result,null,2)));content.appendChild(section);
 }
 if(mode!=='result')button(hasSessions?$('run-session-technical'):actions,'View result','run-result','button');
 for(const step of result.steps||[]){
  const row=node('div',undefined,'step-row');row.appendChild(node('span',step.step_id+' · '+friendlyState(step.status)));
  if(step.error_code)row.appendChild(node('p',friendlyState(step.error_code),'warning'));
  if(ubuntuSession?.step_id===step.step_id&&ubuntuSession.recorded_state!=='terminated')row.appendChild(node('small','Use normal Stop for this Ubuntu Session.'));
  else if(!sessions.some(session=>session.step_id===step.step_id)&&!['succeeded','failed','cancelled','indeterminate'].includes(state)&&['waiting','waiting_approval','running'].includes(step.status)){
   const cancel=button(row,'Request cancellation','cancel:'+result.run_id+':'+step.step_id,'button');cancel.title='The Workflow service decides whether this Run/Step can be cancelled.';
  }
  steps.appendChild(row);
 }
 const technical=$('run-technical');technical.replaceChildren(node('pre',JSON.stringify(result,null,2)));
}
async function cancelStep(runId,stepId){
 if(busy)return;const session=visibleRun?.run_id===runId?visibleRun.sessions?.find(s=>s.step_id===stepId):null;
 if(session&&pendingStop(runId,session))return;
 setBusy(true);show('Requesting cancellation…');
 try{const result=await call('/cancel',{run_id:runId,step_id:stepId});show('Cancellation: '+(result.cancellation||result.status||'requested')+'. Physical termination remains separately verified.');
  if(session&&['cancel_requested','cancel_unknown','already_requested','terminal_confirmed','requested','requested_unverified'].includes(result.cancellation)){
   const key=sessionIdentity(runId,session);pendingStops.set(key,result.cancellation);stopFeedbackKey=key;
   renderRun(visibleRun,'status');
  }
 }
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
 await loadRun(runId,'status',true);
}
async function stopSession(action){
 if(busy)return;const target=stopTarget();if(!target){show('The exact Ubuntu Session target is unavailable. Refresh before operating.');return;}
 const session=selected.ubuntu_state.session,key=stopKey(session);let intent=storedStopIntent(session);
 if(action==='request-stop'&&pendingStops.has(sessionIdentity(session.run_id,session))&&!intent){show('Stop was requested; refresh to confirm physical termination.');stopFeedbackKey=sessionIdentity(session.run_id,session);return;}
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
  if(receipt.state==='stopped'){
   sessionStorage.removeItem(key);const original=selected.ubuntu_state.session;pendingStops.set(sessionIdentity(original.run_id,original),'stopped');
  }else sessionStorage.setItem(key,JSON.stringify({...intent,state:receipt.state}));
  show('Normal stop: '+receipt.state+(receipt.reason?' · '+receipt.reason:'')+'. Physical termination is shown only after verified status.');
 }catch(e){sessionStorage.setItem(key,JSON.stringify({...intent,state:'unknown'}));show('Stop result is unknown. The same operation ID is retained for reconciliation. '+String(e.message||''));}
 finally{
  const original=selected?.ubuntu_state?.session;
  if(original)stopFeedbackKey=sessionIdentity(original.run_id,original);
  setBusy(false);await refreshSelected(original);if(view==='run'&&original?.run_id===selectedRunId)await loadRun(selectedRunId,'status',true);
 }
}
async function reconcileStop(){
 const session=selected?.ubuntu_state?.session;if(!session)return;const key=stopKey(session),intent=storedStopIntent(session),target=stopTarget();
 if(!intent||!target){show('Refresh to restore the exact Session target and original stop request.');return;}
 await sendStopIntent(target,key,intent,true);
}
async function handleClick(event){
 const b=event.target.closest('button');if(!b||busy)return;
 if(b.dataset.workflowId){if(await selectWorkflow(b.dataset.workflowId)&&b.dataset.runId)await loadRun(b.dataset.runId);return;}
 if(b.dataset.runId)return loadRun(b.dataset.runId);
 const action=b.dataset.action||'';
 if(action==='back-inventory')return backToInventory();
 if(action==='back-workflow')return backToWorkflow();
 if(action==='retry-inventory'||action==='refresh-inventory')return loadInventory($('search').value.trim());
 if(action==='refresh')return view==='run'&&selectedRunId?loadRun(selectedRunId,runMode):view==='workflow'?refreshSelected():loadInventory($('search').value.trim());
 if(action==='search')return loadInventory($('search').value.trim());
 if(action==='pause'||action==='resume')return workflowAction(action);
 if(action==='run-result')return loadRun(selectedRunId,'result');
 if(action.startsWith('view-session-run:'))return loadRun(action.slice('view-session-run:'.length));
 if(action.startsWith('cancel:')){const [,runId,stepId]=action.split(':');return cancelStep(runId,stepId);}
 if(action==='stop-session')return stopSession('request-stop');
 if(action==='check-stop'){const intent=storedStopIntent(selected?.ubuntu_state?.session||{});return intent?.state==='unknown'?reconcileStop():stopSession('stop-status');}
}
document.addEventListener('click',handleClick);
$('search-form').addEventListener('submit',event=>{event.preventDefault();if(!busy)loadInventory($('search').value.trim());});
$('run-form').addEventListener('submit',submitRun);
document.getElementById('signin').href=config.signIn;
const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
clerk.onerror=()=>status.textContent='Clerk is unavailable.';
clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){$('signin-panel').hidden=false;status.textContent='Sign in to manage workflows.';return;}await loadInventory();}catch{status.textContent='Owner session could not be verified.';}};
document.head.appendChild(clerk);
`;
  const html = renderPage({ title: 'Workflow Portal', label: 'Workflow Portal', heading: 'Workflows', width: 'wide',
    nonce, noReferrer: true,
    styles: `
body{padding-top:24px}.wide main{max-width:1000px}.page-label{display:none}
body>main>header h1{font-size:28px;letter-spacing:-.025em;margin:0 0 24px}
body[data-workflow-view=workflow]>main>header,body[data-workflow-view=run]>main>header{display:none}
#run-primary-state:empty{display:none}
#run-detail-content .session-card{background:transparent;padding:16px 0;text-align:center}
#run-detail-content .session-card h3{font-size:26px;margin-bottom:16px}
#run-detail-content .session-card .primary{display:flex;width:100%;justify-content:center;min-height:44px}
#run-detail-content .session-card button{min-height:44px}
#run-technical-details{color:var(--muted)}
#inventory-retry{margin:0 0 16px;border-radius:999px}
#signin-panel{margin:16px 0}#layout{display:grid;grid-template-columns:minmax(210px,1fr) minmax(0,2fr);gap:28px;align-items:start}
#layout[data-view=inventory]{grid-template-columns:minmax(0,1fr);max-width:560px;margin:0 auto}
#inventory{min-width:0}#layout:not([data-view=inventory]) #inventory{border-right:1px solid var(--border);padding-right:20px}
#workflow-detail,#workflow-main,#run-detail{min-width:0}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.toolbar h2,.toolbar h3{margin:0;min-width:0;overflow-wrap:anywhere}
.toolbar button,.icon-button{flex:none}
.icon-button{min-width:44px;min-height:44px;border:0;border-radius:999px;padding:8px;background:transparent;color:var(--fg);font-size:18px;cursor:pointer}
.icon-button:hover,.back-button:hover{background:var(--surface)}
.back-button{border:0;background:transparent;border-radius:999px;padding:8px 12px;min-height:44px;color:var(--fg);font:inherit;text-align:left;cursor:pointer}
.subtle{color:var(--muted);font-size:14px;margin:6px 0 12px}
#status{margin:0 0 8px}#status:empty,#workflow-state:empty,#inventory-meta:empty,#run-detail-time:empty{display:none}
#feedback{margin:8px 0 16px;white-space:pre-wrap;overflow-wrap:anywhere}
.section{padding:16px 0;border-top:1px solid var(--border);margin:0}
.section h3{font-size:15px;font-weight:600;margin:0 0 8px}
#active-panel{margin-bottom:16px}
#active-panel .toolbar{margin:0}
#slots-summary{font-size:12px;white-space:normal;text-align:right;margin:0;color:var(--muted)}
#search-form{display:flex;gap:8px;align-items:center;margin:8px 0 12px}
#search{width:100%;min-width:0;padding:10px 14px;border:1px solid var(--border);border-radius:999px;background:var(--surface);color:var(--fg);min-height:44px}
#search-form .button{border:0;border-radius:999px;padding:8px 12px;flex:none}
.list-row{display:flex;justify-content:space-between;align-items:center;text-align:left;gap:12px;width:100%;border:0;border-radius:10px;min-height:48px;padding:10px 12px;background:transparent}
.list-row[aria-current=true]{background:var(--surface)}
.row-copy{display:grid;gap:3px;min-width:0;flex:1;overflow-wrap:anywhere}
.row-title{font-size:15px;line-height:1.4}.row-subtitle{font-size:13px;color:var(--muted)}.row-subtitle.warning{color:var(--warning)}.row-arrow{color:var(--muted);font-size:20px;flex:none}
#workflow-title{font-size:24px;letter-spacing:-.025em;line-height:1.3;margin:0}
#workflow-options{position:relative;flex:none}
#workflow-options>summary{display:flex;align-items:center;justify-content:center;list-style:none;min-height:44px;min-width:44px;border-radius:999px;font-size:20px;color:var(--fg)}
#workflow-options>summary::-webkit-details-marker{display:none}
#workflow-options[open]>summary,#workflow-options>summary:hover{background:var(--surface)}
.options-menu{position:absolute;right:0;top:100%;z-index:1;background:var(--bg);border:1px solid var(--border);border-radius:14px;padding:8px;min-width:200px;max-width:min(270px,80vw);box-shadow:0 6px 20px rgba(0,0,0,.12)}
.options-menu .button{width:100%;justify-content:flex-start;border:0;background:transparent}.options-menu .button:hover{background:var(--surface)}
.options-menu code{display:block;font-size:12px;overflow-wrap:anywhere;margin:0 8px 8px}
#run-inputs{display:grid;gap:12px;margin:8px 0 14px}#run-inputs label{display:block;font-size:14px}
#run-inputs input,#run-inputs textarea,#run-inputs select{display:block;max-width:100%;width:100%;margin:6px 0;padding:12px;border:1px solid var(--control-border);border-radius:var(--radius);background:var(--bg);color:var(--fg);min-height:44px}
#run-form .primary{border-radius:999px;width:100%;min-height:44px}
.session-card{background:var(--surface);border-radius:16px;padding:14px;margin:8px 0}
.session-card h3{margin:0 0 6px}.session-card p{margin:6px 0}.session-card code{display:block;overflow-wrap:anywhere;font-size:13px;margin:8px 0}
.session-card .button{margin:8px 8px 0 0;border-radius:999px}.session-card details{margin:4px 0}
#run-detail pre{white-space:pre-wrap;overflow-wrap:anywhere}
.step-row{padding:10px 0;border-top:1px solid var(--border);display:flex;flex-wrap:wrap;align-items:center;gap:8px;justify-content:space-between}
.step-row p,.step-row small{flex:1 1 100%;margin:0}.step-row .button{border-radius:999px;font-size:13px}
#run-detail-title{font-size:23px;line-height:1.3}
#run-detail-actions{margin:0 0 10px}
#run-technical-details{padding-top:8px}
@media(max-width:760px){
 body{padding:16px var(--space) 32px;padding-top:max(16px,env(safe-area-inset-top))}
 body>main>header h1{margin:0 0 14px;font-size:25px}
 #layout{grid-template-columns:1fr;gap:0}
 #layout:not([data-view=inventory]) #inventory{display:none}
 #layout[data-view=inventory]{max-width:none}
 #workflow-main,#run-detail{scroll-margin-top:12px}
}
`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Loading workflows…</p>
<button type="button" class="button" id="inventory-retry" data-action="retry-inventory" hidden>Retry</button>
<p id="feedback" role="status" aria-live="polite" hidden></p>
<div id="layout" data-view="inventory" hidden>
 <nav id="inventory" aria-label="Workflows">
  <section id="active-panel"><div class="toolbar"><h2>Active work</h2><p id="slots-summary"></p></div><p id="active-empty" class="subtle" hidden>No active work.</p><div id="active-inventory"></div></section>
  <div class="toolbar"><h2 id="inventory-title" tabindex="-1">Available workflows</h2><button type="button" class="icon-button" data-action="refresh-inventory" aria-label="Refresh workflows" title="Refresh workflows">↻</button></div>
  <form id="search-form"><input id="search" type="search" aria-label="Search name or ID" placeholder="Search workflows"><button class="button" type="submit">Search</button></form>
  <p id="inventory-meta" class="subtle"></p><div id="workflow-list"></div><p id="inventory-empty" hidden>No matching workflows.</p>
 </nav>
 <section id="workflow-detail" hidden>
  <div id="workflow-main">
   <div class="toolbar"><button type="button" class="back-button" data-action="back-inventory">‹ Workflows</button><button type="button" class="icon-button" data-action="refresh" aria-label="Refresh workflow" title="Refresh workflow">↻</button></div>
   <div class="toolbar"><h2 id="workflow-title" tabindex="-1"></h2><details id="workflow-options"><summary aria-label="Workflow options" title="Workflow options">···</summary><div class="options-menu"><div id="workflow-actions"></div><small>Workflow ID</small><code id="workflow-id"></code></div></details></div>
   <p id="workflow-state" class="subtle"></p>
   <section id="session-section"><div id="session-list"></div><p id="session-empty" class="subtle" hidden>No active session.</p></section>
   <p id="run-not-published" class="warning" hidden>This workflow is not published and cannot be run here.</p>
   <p id="run-existing-session" class="subtle" hidden>Reuse the existing Session above, or stop it normally before starting another.</p>
   <p id="run-unavailable" class="warning" hidden></p>
   <form id="run-form" class="section" hidden><div id="run-inputs"></div><button id="run-submit" type="submit" class="button primary">Run workflow</button></form>
   <details class="section" id="run-history-details"><summary>Recent and active runs</summary><div id="run-history"></div><p id="run-empty" class="subtle" hidden>No recorded runs.</p></details>
  </div>
  <section id="run-detail" hidden>
   <div class="toolbar"><button type="button" class="back-button" data-action="back-workflow">‹ Workflow</button><button type="button" class="icon-button" data-action="refresh" aria-label="Refresh run" title="Refresh run">↻</button></div>
   <h2 id="run-detail-title" tabindex="-1"></h2><p id="run-primary-state" class="subtle"></p><p id="run-detail-time" class="subtle"></p>
   <div id="run-detail-content"></div><div id="run-detail-actions" class="actions"></div>
   <details id="run-technical-details"><summary>Details</summary><div id="run-session-technical"></div><div id="run-steps"></div><div id="run-technical"></div></details>
  </section>
 </section>
</div>`, script });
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
