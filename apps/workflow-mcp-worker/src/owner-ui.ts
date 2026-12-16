import {WorkflowInputError} from './workflow-parameters.ts';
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

async function boundedBody(request: Request,maxBytes=32768): Promise<unknown | null> {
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
      if (size > maxBytes) { await reader.cancel(); return null; }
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

function signInUrl(path='/'): string {
  return CLERK_ACCOUNT_PORTAL + '/sign-in?redirect_url=' + encodeURIComponent(WORKFLOW_OWNER_ORIGIN + path);
}

function page(): Response {
  const nonce = crypto.randomUUID().replaceAll('-', '');
  const config = JSON.stringify({ sdk: CLERK_BROWSER_SDK,
    key: CLERK_PUBLISHABLE_KEY, signIn: signInUrl(), api: base });
  const script = `
const config=${config};
const $=id=>document.getElementById(id),feedback=$('feedback'),status=$('status');
let busy=false,selectedId='',selected=null,selectedRunId='',formSpec=null,dialogMode='';
let refreshTimer=null,liveRead=null,visibleRun=null,inventorySnapshot=null,inventoryRequestSequence=0,inventoryLoadRequest=0,slotMarkerNodes=[],searchTimer=null,cronRefreshTimer=null,cronRefreshAt=null;
const watches=new Map();
const pendingStops=new Map();let stopFeedbackKey='';
const api=(path,body={})=>Clerk.session.getToken().then(token=>fetch(config.api+path,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(15000)}));
function show(message){stopFeedbackKey='';feedback.textContent=message||'';feedback.hidden=!message;$('dialog-feedback').textContent=message||'';}
function newId(){return crypto.randomUUID().replaceAll('-','');}
function node(tag,text,className){const e=document.createElement(tag);if(text!==undefined)e.textContent=String(text);if(className)e.className=className;return e;}
function button(parent,label,action,className='button'){const b=node('button',label,className);b.type='button';b.dataset.action=action;parent.appendChild(b);return b;}
function setBusy(value){if(value)liveRead=null;busy=value;const searching=searchTimer!==null||inventoryLoadRequest!==0;for(const b of document.querySelectorAll('button[data-action],button[data-control-workflow],button[data-run-id],button[type=submit]'))b.disabled=(value&&!(searching&&b.dataset.action==='close-search'))||b.dataset.unavailable==='true';$('search').disabled=value&&!searching;if(!value)armLiveRefresh();}
async function call(path,body={}){const response=await api(path,body),result=await response.json();if(!response.ok){const error=new Error(result.error||'request_failed');error.status=response.status;error.code=result.error;error.field=result.field;throw error;}return result;}
function friendlyState(value){return String(value||'unknown').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());}
function timestamp(value){
 if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return '';
 const date=new Date(value);if(!Number.isFinite(date.getTime()))return '';
 const today=new Date(),sameDay=date.toDateString()===today.toDateString();
 const time=date.toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
 return sameDay?'Today, '+time:date.toLocaleDateString(undefined,{...(date.getFullYear()===today.getFullYear()?{}:{year:'numeric'}),month:'short',day:'numeric'})+' · '+time;
}
function localCronDisplay(value){
 const date=new Date(value);if(!Number.isFinite(date.getTime()))return null;
 const today=new Date(Date.now()),sameDay=date.getFullYear()===today.getFullYear()&&date.getMonth()===today.getMonth()&&date.getDate()===today.getDate();
 const time=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(date);
 const dateLabel=sameDay?'':new Intl.DateTimeFormat(undefined,{month:'2-digit',day:'2-digit',...(date.getFullYear()===today.getFullYear()?{}:{year:'2-digit'})}).format(date);
 const full=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(date);
 const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
 return {text:[dateLabel,time].filter(Boolean).join(' '),title:'Next run: '+full+(zone?' ('+zone+')':'')};
}
function triggerShape(svg,tag,attributes){
 const shape=document.createElementNS('http://www.w3.org/2000/svg',tag);
 for(const [key,value] of Object.entries(attributes))shape.setAttribute(key,String(value));
 svg.appendChild(shape);
}
function renderTriggerMarkers(parent,workflow){
 const types=new Set(Array.isArray(workflow.trigger_types)?workflow.trigger_types:[]);
 const ordered=['cron','webhook','github_event','email'].filter(type=>types.has(type));
 if(!ordered.length)return;
 const markers=node('span',undefined,'workflow-trigger-markers');
 const labels={cron:'Cron trigger',webhook:'Webhook trigger',github_event:'GitHub event trigger',email:'Email trigger'};
 for(const type of ordered){
  const item=node('span',undefined,'workflow-trigger-item');item.dataset.triggerType=type;item.setAttribute('role','img');
  const paused=workflow.state==='paused';
  const next=type==='cron'&&!paused&&Number.isSafeInteger(workflow.next_cron_at)?localCronDisplay(workflow.next_cron_at):null;
  const label=type==='cron'?(paused?labels[type]+'. Paused':next?labels[type]+'. '+next.title:labels[type]+'. Next time unavailable'):labels[type];
  item.setAttribute('aria-label',label);item.title=label;
  const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
  svg.setAttribute('class','workflow-trigger-icon');svg.setAttribute('viewBox','0 0 16 16');
  svg.setAttribute('fill','none');svg.setAttribute('stroke','currentColor');svg.setAttribute('stroke-width','1.6');
  svg.setAttribute('stroke-linecap','round');svg.setAttribute('stroke-linejoin','round');
  svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
  if(type==='cron'){
   triggerShape(svg,'circle',{cx:8,cy:8,r:5.5});triggerShape(svg,'path',{d:'M8 4.8v3.4l2.2 1.4'});
  }else if(type==='webhook'){
   triggerShape(svg,'path',{d:'M6.4 9.6 5.1 10.9a2.2 2.2 0 0 1-3.1-3.1l2.3-2.3a2.2 2.2 0 0 1 3.1 0'});
   triggerShape(svg,'path',{d:'m9.6 6.4 1.3-1.3a2.2 2.2 0 0 1 3.1 3.1l-2.3 2.3a2.2 2.2 0 0 1-3.1 0'});
   triggerShape(svg,'path',{d:'m5.8 10.2 4.4-4.4'});
  }else if(type==='github_event'){
   triggerShape(svg,'circle',{cx:4,cy:3,r:1.5});triggerShape(svg,'circle',{cx:4,cy:13,r:1.5});triggerShape(svg,'circle',{cx:12,cy:3,r:1.5});
   triggerShape(svg,'path',{d:'M4 4.5v6.5a2 2 0 0 0 2 2h.5'});triggerShape(svg,'path',{d:'M4 6h5a3 3 0 0 0 3-3'});
  }else if(type==='email'){
   triggerShape(svg,'rect',{x:2, y:3.5, width:12, height:9, rx:1.5});triggerShape(svg,'path',{d:'m2.8 4.7 5.2 4 5.2-4'});
  }
  item.appendChild(svg);
  if(type==='cron'&&next){const time=node('span',next.text,'workflow-cron-time');time.setAttribute('aria-hidden','true');item.appendChild(time);}
  markers.appendChild(item);
 }
 parent.appendChild(markers);
}
function runLabel(run){const created=timestamp(run.created_at),updated=timestamp(run.updated_at);return created||(updated?'Updated '+updated:'Time unavailable');}
function rowButton(parent,label,subtitle){
 const b=node('button',undefined,'button list-row');b.type='button';
 const content=node('span',undefined,'row-copy');content.appendChild(node('span',label,'row-title'));
 if(subtitle){const sub=node('span',subtitle,'row-subtitle');if(/failed|indeterminate|unknown|blocked|unavailable|paused|not published/i.test(subtitle))sub.className+=' warning';content.appendChild(sub);}
 b.appendChild(content);const arrow=node('span','›','row-arrow');arrow.setAttribute('aria-hidden','true');b.appendChild(arrow);parent.appendChild(b);return b;
}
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
function stopLiveRefresh(){if(refreshTimer!==null)clearTimeout(refreshTimer);refreshTimer=null;liveRead=null;}
function trackRun(id,pending){
 if(!id)return;
 if(!pending){if(watches.has(id))watches.get(id).finished=true;return;}
 if(!watches.has(id))watches.set(id,{until:Date.now()+6*60*1000});
}
// Only an explicit new physical Stop operation starts a new observation window.
function beginStopObservation(id){watches.delete(id);trackRun(id,true);}
function needsObservation(result){
 if(result.start_state==='start_unknown'||result.status==='start_unknown'||result.status==='unknown')return false;
 const sessions=result.sessions;
 const active=['queued','running','waiting','starting'].includes(result.status);
 return Array.isArray(sessions)?sessions.some(s=>['queued','starting','stopping'].includes(s.recorded_state)||
   (s.recorded_state!=='terminated'&&pendingStop(result.run_id,s)))||(active&&(result.has_business_result===true||!sessions.length||sessions.every(s=>s.recorded_state==='terminated'))):active;
}
function recordObservation(result){
 trackRun(result.run_id,needsObservation(result));
 const watch=watches.get(result.run_id);
 if(watch)watch.unknown=result.start_state==='start_unknown'||['unknown','start_unknown'].includes(result.status);
}
function scheduleLiveRefresh(result){
 recordObservation(result);
 armLiveRefresh();
}
function watching(w){return !w.finished&&!w.failed&&Date.now()<w.until;}
function armLiveRefresh(){
 if(document.hidden||busy||refreshTimer!==null||liveRead||![...watches.values()].some(watching))return;
 refreshTimer=setTimeout(async()=>{
  refreshTimer=null;
  if(document.hidden||busy)return;
  const next=[...watches].find(([,w])=>watching(w));
  if(!next){if(inventorySnapshot)renderInventory(inventorySnapshot);return;}
  const [runId,watch]=next;
  // One bounded status read per tick; rotate between active visible targets.
  watches.delete(runId);watches.set(runId,watch);
  const read={};liveRead=read;
  const current=()=>liveRead===read&&!busy&&!document.hidden;
  try{
   const result=await call('/status',{run_id:runId});
   if(!current())return;
   if(result.run_id!==runId)throw Error('run_status_mismatch');
   if(selected&&selectedRunId===runId&&dialogMode!=='parameters'){
    if(await observeRun(result,current)){operationStatus('');scheduleLiveRefresh(visibleRun);}
   }else{
    confirmSessionTermination(result);recordObservation(result);
    if(inventoryNeedsRefresh(result))await refreshInventoryProjection(current);
   }
  }catch(e){if(current()){watch.failed=true;if(selectedRunId===runId)operationStatus('Run status unavailable. Check the original Run.',true);else status.textContent='Run status unavailable. Use the workflow control to check it.';}}
  finally{if(liveRead===read){liveRead=null;if(inventorySnapshot&&!busy&&!document.hidden&&(!watching(watch)||[...watches.values()].some(w=>!w.finished&&!w.failed&&Date.now()>=w.until)))renderInventory(inventorySnapshot);}armLiveRefresh();}
 },12000);
}
document.addEventListener('visibilitychange',async()=>{
 if(document.hidden){stopLiveRefresh();stopCronRefresh();}
 else{armLiveRefresh();await checkCronRefresh();}
});
function showDialog(mode){
 dialogMode=mode;
 const dialog=$('workflow-detail');
 $('run-admission').hidden=mode!=='parameters';
 $('current-runs').hidden=mode!=='operation';
 $('run-detail').hidden=mode!=='operation'||!visibleRun;
 $('dialog-feedback').textContent=mode==='loading'?'Loading workflow…':feedback.textContent;
 dialog.dataset.mode=mode;
 if(!dialog.open)dialog.showModal();
 updateAdmission();if(mode==='operation'&&visibleRun)renderRun(visibleRun);
}
function closeDialog(invalidateRead=true){
 const dialog=$('workflow-detail');
 if(dialog.open)dialog.close();
 dialogMode='';if(invalidateRead)liveRead=null;
}
function dismissDialog(){
 if(!$('workflow-detail').open)return;
 closeDialog();
 const control=Array.from(document.querySelectorAll('button[data-control-workflow]')).find(b=>b.dataset.controlWorkflow===selectedId&&!b.disabled);
 (control||($('search-form').hidden?$('search-toggle'):$('search'))).focus();
}
function operationStatus(message,error=false){
 if(dialogMode&&$('workflow-detail').open)$('dialog-feedback').textContent=message||feedback.textContent;
 else if(error||!message)status.textContent=message||'';
}
function selectRun(runId='',keepFeedback=false){
 liveRead=null;selectedRunId=runId;visibleRun=null;
 $('run-detail').hidden=true;
 $('run-detail-content').replaceChildren();
 $('run-primary-state').textContent='';$('run-detail-time').textContent='';
 updateAdmission();if(!keepFeedback)show('');
}
function activeRunIds(w){
 return [...new Set([...(w.session_runs||[]).filter(r=>r.sessions?.some(s=>s.recorded_state!=='terminated')).map(r=>r.run_id),
  ...(w.active_runs||[]).map(r=>r.run_id),...(w.ubuntu_state?.session&&w.ubuntu_state.session.recorded_state!=='terminated'?[w.ubuntu_state.session.run_id]:[])])];
}
function hasHeldUbuntu(){
 return Boolean(selected?.is_fixed_ubuntu&&(
  (selected.ubuntu_state?.session&&selected.ubuntu_state.session.recorded_state!=='terminated')||
  (selected.session_runs||[]).some(r=>r.sessions?.some(s=>s.session_mode==='fixed'&&s.recorded_state!=='terminated'))));
}
function singleton(){return selected?.is_singleton_session===true;}
function hasHeldSingleton(){return singleton()&&activeRunIds(selected).length>0;}
function currentSingletonTarget(runId,session){
 if(!singleton()||session.recorded_state==='terminated')return false;
 const holders=(selected.session_runs||[]).flatMap(r=>(r.sessions||[]).filter(s=>s.recorded_state!=='terminated').map(s=>({runId:r.run_id,session:s})));
 return holders.length===1&&sessionIdentity(runId,session)===sessionIdentity(holders[0].runId,holders[0].session);
}
function updateAdmission(){
 const existing=hasHeldUbuntu()||hasHeldSingleton();
 const runnable=Boolean(selected?.published_version_id&&selected.state==='active'&&selected.published_run_interface&&!formSpec?.unavailable&&!existing);
 const submit=$('run-submit');
 submit.textContent=singleton()?'Start':'Run';
 submit.dataset.unavailable=String(!runnable);submit.disabled=busy||!runnable;
 $('run-capacity').hidden=!(dialogMode==='parameters'&&runnable&&singleton()&&inventorySnapshot&&new Set((inventorySnapshot.active_sessions||[]).map(s=>s.slot)).size===4);
 $('run-admission').hidden=dialogMode!=='parameters'||Boolean(existing||!selected?.published_version_id);
 $('run-not-published').hidden=dialogMode!=='parameters'||Boolean(selected?.published_version_id);
 $('run-unavailable').hidden=dialogMode!=='parameters'||!formSpec?.unavailable;
 // Ordinary workflows can admit another independent Run through the same form.
 // A held singleton never exposes another admission.
 const ids=activeRunIds(selected||{});
 $('current-runs').hidden=dialogMode!=='operation'||ids.every(id=>id===selectedRunId);
 const intent=storedRunIntent(selectedId),recovering=['unknown','rejected'].includes(intent?.state);
 $('check-run').hidden=dialogMode!=='operation';
 $('retry-original').hidden=!(dialogMode==='operation'&&intent?.state==='unknown'&&!selected?.run_recovery&&intent.published_version_id===selected?.published_version_id&&runnable);
 $('additional-run').hidden=!(dialogMode==='operation'&&!singleton()&&runnable&&ids.length&&!recovering);
}
async function loadInventory(query=''){
 if(searchTimer!==null){clearTimeout(searchTimer);searchTimer=null;}
 stopCronRefresh();
 const request=++inventoryRequestSequence;inventoryLoadRequest=request;
 let refreshed=false;
 const hasInventory=Boolean(inventorySnapshot);
 setBusy(true);$('inventory-retry').hidden=true;status.textContent=hasInventory?'':'Loading workflows…';
 try{
  const result=await call('/inventory',query?{query}:{});
  if(request!==inventoryRequestSequence)return;
  renderInventory(result);
  if(selectedId&&(dialogMode||selected?.ubuntu_state?.session&&pendingStop(selected.ubuntu_state.session.run_id,selected.ubuntu_state.session))){
   try{if(!await readSelected(()=>request===inventoryRequestSequence))return;}
   catch(e){if(request!==inventoryRequestSequence)return;selectedId='';selected=null;selectedRunId='';closeDialog();status.textContent='Selected workflow details unavailable: '+String(e.message||e);return;}
   if(request!==inventoryRequestSequence)return;
  }
  if(request!==inventoryRequestSequence)return;
  status.textContent=result.truncated?'Showing the 100 most recently updated workflows. Search to find older workflows.':'';refreshed=true;
 }catch(e){
  if(request!==inventoryRequestSequence)return;
  inventorySnapshot=null;stopCronRefresh();cronRefreshAt=null;status.textContent='Workflow inventory unavailable: '+String(e.message||e);$('inventory-retry').hidden=false;if(selected)updateAdmission();
 }finally{
  if(request===inventoryRequestSequence){if(inventoryLoadRequest===request)inventoryLoadRequest=0;setBusy(false);}
 }
 if(refreshed&&request===inventoryRequestSequence&&dialogMode==='operation')await refreshVisibleRun();
}
function stopCronRefresh(){if(cronRefreshTimer!==null)clearTimeout(cronRefreshTimer);cronRefreshTimer=null;}
function scheduleCronRefresh(){
 stopCronRefresh();
 if(document.hidden||cronRefreshAt===null)return;
 const delay=Math.min(Math.max(0,cronRefreshAt-Date.now()+1000),2147483647);
 cronRefreshTimer=setTimeout(()=>{
  cronRefreshTimer=null;
  if(document.hidden||cronRefreshAt===null)return;
  if(Date.now()>=cronRefreshAt){cronRefreshAt=null;refreshInventoryProjection();}
  else scheduleCronRefresh();
 },delay);
}
function armCronRefresh(workflows){
 stopCronRefresh();
 const times=(workflows||[]).map(w=>w.next_cron_at).filter(value=>Number.isSafeInteger(value)&&value>0);
 cronRefreshAt=times.length?Math.min(...times):null;
 scheduleCronRefresh();
}
async function checkCronRefresh(){
 if(document.hidden||cronRefreshAt===null)return;
 if(Date.now()>=cronRefreshAt){stopCronRefresh();cronRefreshAt=null;await refreshInventoryProjection();}
 else if(cronRefreshTimer===null)scheduleCronRefresh();
}
function slotTone(holder,now=Date.now()){
 if(!holder)return 'empty';
 if(!Number.isSafeInteger(holder.deadline_at)||holder.deadline_at<=0)return 'unknown';
 const remaining=holder.deadline_at-now;
 return remaining>30*60*1000?'green':remaining>=10*60*1000?'yellow':'red';
}
let slotTimer=null;
function renderSlots(holders){
 if(slotTimer!==null)clearTimeout(slotTimer);slotTimer=null;
 const slots=$('session-slots');slots.replaceChildren();
 const now=Date.now(),changes=[];
 for(let n=1;n<=4;n++){
  const holder=holders.find(s=>s.slot===n),segment=node('span',undefined,'slot-segment');
  segment.dataset.occupied=String(Boolean(holder));segment.dataset.tone=slotTone(holder,now);
  segment.setAttribute('aria-hidden','true');slots.appendChild(segment);
  if(holder&&Number.isSafeInteger(holder.deadline_at)){
   for(const delta of [30,10]){const at=holder.deadline_at-delta*60000+1;if(at>now)changes.push(at-now);}
  }
 }
 for(const marker of slotMarkerNodes){
  const holder=holders.find(s=>s.slot===Number(marker.dataset.slot));
  marker.dataset.tone=slotTone(holder,now);
 }
 slots.setAttribute('aria-label',holders.length+' of 4 Session slots occupied');
 if(changes.length)slotTimer=setTimeout(()=>renderSlots(holders),Math.min(...changes));
}
function renderInventory(result){
 inventorySnapshot=result;
 $('layout').hidden=false;$('inventory-retry').hidden=true;
 const host=$('workflow-list');host.replaceChildren();
 const holders=result.active_sessions||[];slotMarkerNodes=[];
 const records=new Map((result.workflows||[]).map(w=>[w.workflow_id,{...w,runs:[],sessions:[]}]));
 for(const [kind,items] of [['runs',result.active_runs||[]],['sessions',holders]])for(const item of items){
  if(!records.has(item.workflow_id))records.set(item.workflow_id,{workflow_id:item.workflow_id,name:item.name,runs:[],sessions:[]});
  records.get(item.workflow_id)[kind].push(item);
 }
 const rows=[...records.values()].sort((a,b)=>String(a.name).localeCompare(String(b.name))||String(a.workflow_id).localeCompare(String(b.workflow_id)));
 for(const w of rows){
  const held=w.sessions,runIds=[...new Set([...held,...w.runs].map(r=>r.run_id))],session=held.length===1?held[0]:null;
  const pending=session&&pendingStop(session.run_id,session);
  let intent;try{intent=JSON.parse(sessionStorage.getItem('workflow-owner-run:'+w.workflow_id)||'null');}catch{}
  const stopIntent=session?.attempt_id&&session?.github_run_id&&session?.github_run_attempt?storedStopIntent(session):null;
  const unknown=['unknown','rejected'].includes(intent?.state)||w.runs.some(r=>r.start_state==='start_unknown')||runIds.some(id=>watches.get(id)?.unknown)||session?.recorded_state==='uncertain'||stopIntent?.state==='unknown'||(session&&pendingStops.get(sessionIdentity(session.run_id,session))==='cancel_unknown');
  const transitional=pending||session&&['queued','starting','stopping'].includes(session.recorded_state)||(!session&&w.runs.length>0);
  if(session&&(['queued','starting','stopping'].includes(session.recorded_state)||pending))trackRun(session.run_id,true);
  for(const run of w.runs)if(run.start_state!=='start_unknown'&&['queued','running'].includes(run.recorded_outcome))trackRun(run.run_id,true);
  const observed=runIds.some(id=>watches.has(id)&&watching(watches.get(id)));
  const activity=unknown?'Check result':stopIntent?.state==='blocked'?'Stop blocked':pending?'Stopping':session?(session.recorded_state==='ready'?'':friendlyState(session.recorded_state)):held.length>1?held.length+' Sessions':w.runs.length?'Running':'';
  const admission=w.state==='paused'?'Paused':w.state&&!w.published_version_id?'Not published':w.state&&w.state!=='active'?friendlyState(w.state):'';
  const row=node('div',undefined,'workflow-row surface');host.appendChild(row);
  const name=node('div',undefined,'workflow-name');name.dataset.workflowId=w.workflow_id;name.title=String(w.name).toUpperCase();
  const copy=node('span',undefined,'row-copy');copy.appendChild(node('span',String(w.name).toUpperCase(),'row-title'));
  name.appendChild(copy);renderTriggerMarkers(name,w);
  const slotSessions=held.filter(s=>Number.isSafeInteger(s.slot)).sort((a,b)=>a.slot-b.slot);
  if(slotSessions.length){
   const markers=node('span',undefined,'workflow-slot-markers');markers.setAttribute('aria-hidden','true');
   for(const slotSession of slotSessions){const marker=node('span',undefined,'workflow-slot-marker');marker.dataset.slot=String(slotSession.slot);markers.appendChild(marker);slotMarkerNodes.push(marker);}
   name.appendChild(markers);
  }
  row.appendChild(name);
  const action=node('button',undefined,'capsule');action.type='button';action.dataset.controlWorkflow=w.workflow_id;action.dataset.mode='start';
  if(w.is_singleton_session===true){
   action.className+=' switch-capsule';action.setAttribute('role','switch');
   const on=Boolean(session&&session.recorded_state==='ready');action.setAttribute('aria-checked',String(on));
   action.dataset.mode=on?'stop':'start';action.setAttribute('aria-label',(on?'Stop ':'Start ')+w.name);
   if(on){action.dataset.runId=session.run_id;action.dataset.stepId=session.step_id;action.dataset.sessionIdentity=sessionIdentity(session.run_id,session);}
  }else{
   action.className+=' run-capsule';action.setAttribute('aria-label','Run '+w.name);
   const svg=document.createElementNS('http://www.w3.org/2000/svg','svg');
   svg.setAttribute('class','run-icon');svg.setAttribute('viewBox','0 0 16 16');svg.setAttribute('aria-hidden','true');svg.setAttribute('focusable','false');
   const path=document.createElementNS('http://www.w3.org/2000/svg','path');
   path.setAttribute('d','M6.1 2.8 C4.2 1.8 2.8 3 2.8 5 V11 C2.8 13 4.2 14.2 6.1 13.2 L12.1 9.8 C13.8 8.8 13.8 7.2 12.1 6.2 Z');
   path.setAttribute('fill','currentColor');svg.appendChild(path);action.appendChild(svg);
  }
  if(unknown||pending||transitional||stopIntent?.state==='blocked'||held.length>1||(!w.is_singleton_session&&held.length)||!w.state){
   action.dataset.mode='operation';action.dataset.pending=String(Boolean(transitional&&!unknown&&observed));action.setAttribute('aria-label','Check '+w.name);
   if(unknown||stopIntent?.state==='blocked'||!observed&&transitional||held.length>1||!w.state)action.dataset.unknown='true';
  }
  if(activity||admission)action.setAttribute('aria-label',action.getAttribute('aria-label')+' · '+[activity,admission].filter(Boolean).join(' · '));
  const unavailable=action.dataset.mode==='start'&&(w.state!=='active'||!w.published_version_id);
  action.dataset.unavailable=String(unavailable);action.disabled=busy||unavailable;
  if(runIds.length===1)action.dataset.runId=runIds[0];
  row.appendChild(action);
 }
 $('inventory-empty').hidden=rows.length!==0;
 $('inventory-meta').textContent=result.truncated?'Showing the latest 100; search spans all workflows.':$('search').value.trim()?'Search: '+$('search').value.trim()+(rows.some(w=>!w.state)?' · active work included':''):'';
 renderSlots(holders);
 armCronRefresh(result.workflows||[]);
 armLiveRefresh();
}
async function refreshInventoryProjection(current=()=>true){
 if(!current())return;
 stopCronRefresh();
 const request=++inventoryRequestSequence,inheritedLoadRequest=inventoryLoadRequest;
 try{
  const query=$('search').value.trim(),result=await call('/inventory',query?{query}:{});
  if(request!==inventoryRequestSequence||!current())return;
  renderInventory(result);
  if(inheritedLoadRequest)status.textContent=result.truncated?'Showing the 100 most recently updated workflows. Search to find older workflows.':'';
 }catch(e){
  if(request!==inventoryRequestSequence||!current())return;
  inventorySnapshot=null;stopCronRefresh();cronRefreshAt=null;
  if(inheritedLoadRequest){
   status.textContent='Workflow inventory unavailable: '+String(e.message||e);$('inventory-retry').hidden=false;
  }
  $('inventory-meta').textContent='Session capacity unavailable. Use browser refresh to check.';
 }finally{
  if(request===inventoryRequestSequence&&inheritedLoadRequest&&inventoryLoadRequest===inheritedLoadRequest&&inheritedLoadRequest<request){
   inventoryLoadRequest=0;setBusy(false);
  }
 }
 if(request===inventoryRequestSequence&&current()&&selected)updateAdmission();
}
async function refreshVisibleRun(){
 if(!selected)return;
 const ids=activeRunIds(selected);
 const runId=selected.run_recovery?.run_id||(singleton()&&ids.length===1?ids[0]:selectedRunId);
 if(runId)await loadRun(runId,true);
}
function inventoryNeedsRefresh(result){
 const priorRun=(inventorySnapshot?.active_runs||[]).find(r=>r.run_id===result.run_id);
 const active=['queued','running','waiting','starting','start_unknown'].includes(result.status)||result.start_state==='start_unknown';
 if(!inventorySnapshot||Boolean(priorRun)!==active||priorRun&&result.start_state&&priorRun.start_state!==result.start_state)return true;
 if(!Array.isArray(result.sessions))return false;
 const projection=sessions=>JSON.stringify(sessions.filter(s=>s.recorded_state!=='terminated')
  .map(s=>[s.step_id,s.recorded_state]).sort((a,b)=>String(a[0]).localeCompare(String(b[0]))));
 const prior=(inventorySnapshot?.active_sessions||[]).filter(s=>s.run_id===result.run_id);
 return !inventorySnapshot||projection(prior)!==projection(result.sessions);
}
async function selectWorkflow(id,preferredRun='',mode='operation',expectedIdentity='',control){
 if(busy)return;
 closeDialog();liveRead=null;selectedId=id;selected=null;selectedRunId='';visibleRun=null;formSpec=null;show('');
 const summary=[...(inventorySnapshot?.workflows||[]),...(inventorySnapshot?.active_runs||[]),...(inventorySnapshot?.active_sessions||[])].find(w=>w.workflow_id===id);
 $('workflow-title').textContent=String(summary?.name||'Workflow').toUpperCase();
 $('workflow-state').textContent='';$('run-primary-state').textContent='';$('run-detail-time').textContent='';
 $('run-detail-content').replaceChildren();$('current-runs').replaceChildren();
 $('run-inputs').replaceChildren();
 $('run-unavailable').hidden=true;$('run-not-published').hidden=true;$('run-capacity').hidden=true;$('run-form').hidden=true;
 if(mode==='operation')showDialog('loading');
 const pending=control?.dataset.pending;
 if(control&&mode!=='operation')control.dataset.pending='true';
 setBusy(true);
 let runId='';
 try{
  await readSelected();const ids=activeRunIds(selected);
  runId=selected.run_recovery?.run_id||(ids.length===1?ids[0]:ids.length===0?preferredRun:'');
  operationStatus('');
 }catch(e){selected=null;showDialog('operation');operationStatus('Workflow unavailable: '+String(e.message||e),true);return;}
 finally{if(control&&mode!=='operation')control.dataset.pending=pending||'false';setBusy(false);}
 if(mode==='start'){
  if(hasHeldUbuntu()||hasHeldSingleton()||['unknown','rejected'].includes(storedRunIntent(id)?.state)){
   showDialog('operation');if(runId)await loadRun(runId,true);return;
  }
  if(!selected.published_version_id||selected.state!=='active'||formSpec?.unavailable){showDialog('parameters');return;}
  if(!singleton()&&!Object.keys(formSpec?.inputs||{}).length){await submitRun({preventDefault(){}});return;}
  showDialog('parameters');return;
 }
 if(mode==='stop'){
  if(preferredRun&&activeRunIds(selected).includes(preferredRun)){
   runId=preferredRun;
   await loadRun(runId,true);
   const session=visibleRun?.status!=='unknown'&&visibleRun?.sessions?.find(s=>sessionIdentity(runId,s)===expectedIdentity&&s.recorded_state==='ready'&&currentSingletonTarget(runId,s));
   if(session&&!pendingStop(runId,session)){
    const key=sessionIdentity(runId,session);
    if(selected.is_fixed_ubuntu&&session.session_mode==='fixed'){
     if(stopTarget(key)){await stopSession('request-stop',key);return;}
    }else{await cancelStep(runId,session.step_id);return;}
   }
  }
  show('Current Session changed or is unavailable. Check its actual state.');
  await refreshInventoryProjection();
 }
 showDialog('operation');
 if(runId&&visibleRun?.run_id!==runId)await loadRun(runId,Boolean(selected?.run_recovery));
}
function storedRunIntent(id){try{return JSON.parse(sessionStorage.getItem('workflow-owner-run:'+id)||'null');}catch{return null;}}
async function readSelected(current=()=>true,resolveSuperseded=false){
 const storageKey='workflow-owner-run:'+selectedId;let intent;try{intent=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{}
 const body={workflow_id:selectedId};if(['unknown','rejected'].includes(intent?.state))body.idempotency_key=intent.key;
 const previous=selected?.ubuntu_state?.session;
 const snapshot=await call('/workflow',body);
 if(!current())return false;
 selected=snapshot;
 const held=selected.ubuntu_state?.session;
 if(previous&&visibleRun?.run_id===previous.run_id&&previous.recorded_state!=='terminated'&&
  (!held||held.recorded_state==='terminated'||sessionIdentity(previous.run_id,previous)!==sessionIdentity(held.run_id,held)))visibleRun=null;
 const recovered=selected.run_recovery;
 let editRejected=null;
 if(recovered){
  const terminal=['succeeded','failed','indeterminate','cancelled'].includes(recovered.recorded_outcome);
  const unresolved=recovered.start_state==='start_unknown'||recovered.recorded_outcome==='indeterminate';
  if(intent){if(terminal&&!unresolved)sessionStorage.removeItem(storageKey);else{intent.run_id=recovered.run_id;intent.state=unresolved?'unknown':'accepted';intent.recorded_outcome=recovered.recorded_outcome;delete intent.inputs;sessionStorage.setItem(storageKey,JSON.stringify(intent));}}

 }
 else if(recovered===null&&intent&&!intent.run_id){
  // The server reads the current Published Version before looking up the
  // admission key. Superseded Version IDs are never reactivated, and the
  // original INSERT is conditional on that exact current Version.
  const superseded=selected.published_version_id&&intent.published_version_id!==selected.published_version_id;
  if(intent.state==='rejected'||(resolveSuperseded&&intent.state==='unknown'&&superseded)){
   sessionStorage.removeItem(storageKey);
   if(intent.rejection&&intent.inputs&&!superseded)editRejected=intent;
   else show('Original admission was not recorded. Review the current Published Version before starting another Run.');
  }
 }
 if(storedRunIntent(selectedId)?.state==='unknown'&&!feedback.textContent)show('Run outcome unknown. Refresh to check the original Run; its intent is retained.');
 renderWorkflow(selected);
 if(editRejected){
  restoreRunFields(formSpec,editRejected.inputs,false);
  const field=formSpec.known.find(x=>x.key===editRejected.rejection.field);
  if(field){
   const control=$('input-'+field.key);
   control?.setAttribute('aria-invalid','true');control?.focus();
  }
  show((field?field.key+': ':'')+friendlyState(editRejected.rejection.code));
 }
 const pending=storedRunIntent(selectedId);
 if(dialogMode==='parameters'&&pending?.state==='unknown'&&(recovered||pending.published_version_id!==selected.published_version_id)){
  show('Check the original Run result before starting another Run.');
  showDialog('operation');
 }
 if(dialogMode==='parameters'&&(recovered||hasHeldSingleton())&&!['unknown','rejected'].includes(pending?.state))closeDialog(false);
 if(visibleRun?.run_id===selectedRunId)renderRun(visibleRun);
 return true;
}
function writeRunField(input,shape,value,present){
 input.dataset.supplied=present?'true':'false';
 if(!present){
  if(input.tagName==='SELECT'&&Object.hasOwn(shape,'default'))value=shape.default;
  else{input.value='';return;}
 }
 if(shape.type==='array')input.value=value.join('\\n');
 else if(Array.isArray(shape.enum))input.value=String(shape.enum.indexOf(value)+1);
 else input.value=String(value);
}
function readRunField(input,shape){
 if(shape.const===true)return {present:true,value:true};
 const value=input.value;
 if(Array.isArray(shape.enum))return value===''?{present:false}:{present:true,value:shape.enum[Number(value)-1]};
 if(shape.type==='boolean')return value===''?{present:false}:{present:true,value:value==='true'};
 if(shape.type==='integer'||shape.type==='number')return value===''?{present:false}:{present:true,value:Number(value)};
 if(shape.format==='date')return value===''?{present:false}:{present:true,value};
 const present=value!==''||shape.required===true||input.dataset.supplied==='true';
 if(shape.type==='array')return {present,value:value===''?[]:value.split('\\n')};
 return {present,value};
}
function makeInputForm(w){
 const host=$('run-inputs');host.replaceChildren();
 const iface=w.published_run_interface,inputs=iface?.inputs&&typeof iface.inputs==='object'?iface.inputs:{};
 const keys=Object.keys(inputs),known=[];
 for(const key of keys){
  const shape=inputs[key];
  if(!shape||typeof shape!=='object'||!['string','integer','number','boolean','array'].includes(shape.type))continue;
  if(shape.type==='array'&&(shape.items?.type!=='string'||(Array.isArray(shape.default)&&shape.default.some(v=>typeof v!=='string'||v.includes('\\n')||v.includes('\\r')))))continue;
  const wrap=node('label',typeof shape.description==='string'&&shape.description.trim()?shape.description:key);
  wrap.htmlFor='input-'+key;
  if(shape.required===true)wrap.appendChild(node('span',' *'));
  let input;
  if(shape.const===true){
   wrap.appendChild(node('span',' true'));
   known.push({key,shape});host.appendChild(wrap);continue;
  }
  if(Array.isArray(shape.enum)||shape.type==='boolean'){
   input=node('select');
   const choices=shape.type==='boolean'?[['true','True'],['false','False']]:shape.enum.map((v,i)=>[
    String(i+1),v===''?'Empty string':v.charAt(0).toUpperCase()+v.slice(1)]);
   if(!Object.hasOwn(shape,'default'))choices.unshift(['',shape.required===true?'Select…':'Not supplied']);
   for(const [value,label] of choices){
    const option=node('option',label);option.value=value;input.appendChild(option);
   }
   input.required=shape.required===true;
  }else if(shape.type==='array'||(shape.type==='string'&&typeof shape.default==='string'&&shape.default.includes('\\n'))){
   input=node('textarea');input.rows=4;input.spellcheck=false;
   if(shape.type==='array'){
    input.placeholder='One item per line';
    input.required=shape.required===true&&Number(shape.minItems)>0;
   }else input.required=shape.required===true&&Number(shape.minLength)>0;
  }else{
   input=node('input');
   if(shape.type==='integer'||shape.type==='number'){
    input.type='number';input.step=shape.type==='integer'?'1':'any';
    if(Number.isFinite(shape.minimum))input.min=String(shape.minimum);
    if(Number.isFinite(shape.maximum))input.max=String(shape.maximum);
    if(Number.isFinite(shape.minimum)&&Number.isFinite(shape.maximum))
     input.placeholder=shape.minimum+'–'+shape.maximum;
    else if(Number.isFinite(shape.minimum))input.placeholder='Min '+shape.minimum;
    else if(Number.isFinite(shape.maximum))input.placeholder='Max '+shape.maximum;
    input.required=shape.required===true;
   }else{
    input.type=shape.format==='date'?'date':'text';
    input.required=shape.required===true&&(shape.format==='date'||Number(shape.minLength)>0);
    if(Number.isInteger(shape.minLength))input.minLength=shape.minLength;
    if(Number.isInteger(shape.maxLength))input.maxLength=shape.maxLength;
    if(input.type==='text'&&Array.isArray(shape.examples)&&typeof shape.examples[0]==='string')input.placeholder=shape.examples[0];
   }
  }
  input.className='field';input.id='input-'+key;
  writeRunField(input,shape,shape.default,Object.hasOwn(shape,'default'));
  input.addEventListener('input',()=>{input.dataset.supplied='true';input.removeAttribute('aria-invalid');if($('dialog-feedback').textContent.startsWith(key+': '))show('');});
  wrap.appendChild(input);
  known.push({key,shape});host.appendChild(wrap);
 }
 const unsupported=keys.filter(key=>!known.some(x=>x.key===key));
 const unavailableReason=iface?.top_level_file
  ?'This workflow requires a file input that this page cannot provide. Use the existing Workflow MCP interface.'
  :iface?.available===false?'This Published Workflow is unavailable here ('+(iface.reason||'unsupported interface')+').'
  :unsupported.length?'Use Workflow MCP for this input contract.':'';
 return {inputs,known,unavailable:Boolean(unavailableReason),unavailableReason};
}
function restoreRunFields(form,values,locked){
 for(const {key,shape} of form.known){
  if(shape.const===true)continue;
  const input=$('input-'+key);
  writeRunField(input,shape,values[key],Object.hasOwn(values,key));
  input.disabled=locked;
 }
}
function renderOriginalInputs(w,form){
 const intent=storedRunIntent(w.workflow_id);
 if(!['unknown','rejected'].includes(intent?.state)||intent.published_version_id!==w.published_version_id||!intent.inputs)return;
 restoreRunFields(form,intent.inputs,true);
}
function renderWorkflow(w){
 $('workflow-title').textContent=String(w.name||'Workflow').toUpperCase();
 $('workflow-state').textContent=w.state==='active'&&w.published_version_id?'':!w.published_version_id?'Not published':friendlyState(w.state);
 const form=$('run-form'),inputs=makeInputForm(w);formSpec=inputs;renderOriginalInputs(w,inputs);
 form.hidden=!w.published_version_id;

 $('run-unavailable').hidden=!inputs.unavailable;$('run-unavailable').textContent=inputs.unavailableReason;
 $('run-not-published').hidden=Boolean(w.published_version_id);
 renderRuns(w);updateAdmission();

 $('run-detail').hidden=dialogMode!=='operation'||!visibleRun||visibleRun.run_id!==selectedRunId;
}
function renderRuns(w){
 const map=new Map();
 for(const run of [...(w.recent_runs||[]),...(w.run_recovery?[w.run_recovery]:[]),...(w.active_runs||[])])map.set(run.run_id,{...map.get(run.run_id),...run});
 const activeIds=activeRunIds(w),active=$('current-runs');active.replaceChildren();
 for(const id of activeIds){const record=map.get(id)||{run_id:id};const resources=(w.session_runs||[]).find(r=>r.run_id===id)?.sessions?.filter(s=>s.recorded_state!=='terminated')||[];
  const b=rowButton(active,runLabel(record),resources.length===1?friendlyState(resources[0].recorded_state):resources.length>1?resources.length+' Sessions':friendlyState(record.recorded_outcome||record.start_state));b.dataset.runId=id;b.setAttribute('aria-current',id===selectedRunId?'true':'false');
 }
}
function sessionCard(session,device,fixed=false){
 const card=node('section',undefined,'session-card');
 card.appendChild(node('h3',friendlyState(session.recorded_state)));
 if(device&&device.status!=='online'&&session.recorded_state!=='terminated')card.appendChild(node('p','Remote control '+friendlyState(device.status||'unavailable'),'warning'));
 if(fixed&&device?.status==='online'&&device.capability_hints?.shell!=='reported_enabled')card.appendChild(node('p','Remote shell unavailable','warning'));
 return card;
}
function stopKey(session){return 'workflow-owner-stop:'+session.attempt_id+':'+session.github_run_id+':'+session.github_run_attempt;}
function storedStopIntent(session){
 const key=stopKey(session);let intent;
 try{intent=JSON.parse(sessionStorage.getItem(key)||'null');}catch{return null;}
 if(intent&&!intent.state){intent={...intent,state:'unknown'};sessionStorage.setItem(key,JSON.stringify(intent));}
 return intent;
}
function stopTarget(expectedIdentity){
 const session=selected?.ubuntu_state?.session,device=selected?.ubuntu_state?.device;
 if(!selected?.is_fixed_ubuntu||!session||session.recorded_state==='terminated'||!session.attempt_id||!session.github_run_id||!session.github_run_attempt||device?.match_count!==1||device?.status!=='online'||device?.capability_hints?.shell!=='reported_enabled')return null;
 const identity=sessionIdentity(session.run_id,session);
 if(expectedIdentity!==identity||visibleRun?.run_id!==selectedRunId||visibleRun.run_id!==session.run_id||
  !visibleRun.sessions?.some(s=>s.recorded_state!=='terminated'&&sessionIdentity(visibleRun.run_id,s)===identity))return null;
 return {attempt_id:session.attempt_id,github_run_id:session.github_run_id,github_run_attempt:session.github_run_attempt,device_id:device.device_id};
}
async function submitRun(event){
 event.preventDefault();if(busy||!selected||selected.state!=='active'||!selected.published_version_id)return;
 if(hasHeldUbuntu()||hasHeldSingleton()){show('An existing Session is active. Stop it before starting another.');return;}
 if(formSpec?.unavailable){show(formSpec.unavailableReason);return;}
 const form=formSpec||{known:[]},inputs=Object.create(null);
 try{
  for(const {key,shape} of form.known){const field=readRunField($('input-'+key),shape);if(field.present)inputs[key]=field.value;}
 }catch(e){show(String(e.message||'Invalid inputs'));return;}
 const storageKey='workflow-owner-run:'+selected.workflow_id;let intent;
 try{intent=JSON.parse(sessionStorage.getItem(storageKey)||'null');}catch{}
 if(intent?.state==='rejected'){show('The prior admission was rejected; refresh to verify its Run receipt before starting another.');return;}
 if(intent?.state==='unknown'&&intent.published_version_id!==selected.published_version_id){show('The original Run is unresolved against an earlier Published Version. Check its receipt before starting another.');return;}
 if(!intent||intent.state==='accepted')intent={key:newId(),published_version_id:selected.published_version_id,state:'unknown',inputs};
 else if(!intent.inputs)intent={...intent,inputs};
 sessionStorage.setItem(storageKey,JSON.stringify(intent));
 renderOriginalInputs(selected,form);
 selectRun();setBusy(true);
 const directControl=!$('workflow-detail').open&&Array.from(document.querySelectorAll('button[data-control-workflow]')).find(b=>b.dataset.controlWorkflow===selectedId);
 if(directControl)directControl.dataset.pending='true';
 else show('Submitting Run…');
 try{const result=await call('/run',{workflow_id:selected.workflow_id,inputs:intent.inputs??inputs,idempotency_key:intent.key,expected_published_version_id:intent.published_version_id});
  if(result.status==='existing_session'){sessionStorage.removeItem(storageKey);intent.run_id=result.run_id;intent.state='accepted';selectedRunId=result.run_id;show('Existing fixed Ubuntu Session reused.');}
  else{if(result.run_id){selectedRunId=result.run_id;intent.run_id=result.run_id;intent.state=result.status==='start_unknown'?'unknown':'accepted';delete intent.inputs;sessionStorage.setItem(storageKey,JSON.stringify(intent));}
  show(result.status==='start_unknown'?'Run outcome is unknown. The same intent is retained.':'');}
  if(result.run_id)closeDialog();
 }catch(e){
  if(e.status===422&&selected?.published_run_interface?.undeclared_input_policy==='reject'){
   intent.state='rejected';intent.rejection={code:e.code,field:e.field};
   sessionStorage.setItem(storageKey,JSON.stringify(intent));
   show('Input rejected. Checking the original admission before editing.');
  }else if(e.code==='published_version_changed'){
   intent.state='rejected';sessionStorage.setItem(storageKey,JSON.stringify(intent));
   show('The Published Version changed. Checking whether the original intent created a Run before allowing another.');
  }else show('Run result may be unknown. Refresh before retrying; the original intent is retained. '+String(e.message||''));
 }
 finally{if(directControl)directControl.dataset.pending='false';setBusy(false);await refreshSelected();await refreshInventoryProjection();}
 const admitted=selected?.run_recovery?.run_id||intent?.run_id;
 if(admitted&&selected){
  if(intent?.state==='accepted'||selected.run_recovery&&storedRunIntent(selectedId)?.state!=='unknown')show('');
  await loadRun(admitted,true);
 }
}
async function refreshSelected(stopSession,resolveSuperseded=false){
 if(!selectedId||busy)return false;
 const previous=selected?.ubuntu_state?.session;
 const original=stopSession||(previous&&(storedStopIntent(previous)||pendingStops.has(sessionIdentity(previous.run_id,previous)))?previous:null);
 setBusy(true);operationStatus('Refreshing workflow…');
 try{
  await readSelected(()=>true,resolveSuperseded);operationStatus('');
  if(original&&(selected?.ubuntu_state?.session?.attempt_id!==original.attempt_id||selected?.ubuntu_state?.session?.recorded_state==='terminated')){
   try{
    const result=await call('/status',{run_id:original.run_id});
    const physical=(result.sessions||[]).find(s=>s.step_id===original.step_id&&s.attempt_id===original.attempt_id&&s.github_run_id===original.github_run_id&&s.github_run_attempt===original.github_run_attempt);
    if(result.run_id===original.run_id&&physical?.recorded_state==='terminated'){pendingStops.delete(sessionIdentity(original.run_id,original));show('Session terminated.');}
   }catch{/* Preserve the original receipt; absence or an unavailable read is not termination proof. */}
  }
  return true;
 }catch(e){operationStatus('Refresh failed: '+String(e.message||e),true);return false;}finally{setBusy(false);}
}
async function loadRun(runId,keepFeedback=false){
 if(busy)return;const changing=runId!==selectedRunId||visibleRun?.run_id!==runId;
 if(changing)selectRun(runId,keepFeedback);
 setBusy(true);operationStatus('Loading run…');
 try{const result=await call('/status',{run_id:runId});if(result.run_id!==runId)throw Error('run_status_mismatch');selectedRunId=runId;if(await observeRun(result))scheduleLiveRefresh(visibleRun);}
 catch(e){const snapshot=selected?.session_runs?.find(r=>r.run_id===runId);if(snapshot){selectedRunId=runId;applyRunObservation({run_id:runId,status:'unknown',sessions:snapshot.sessions,steps:[]});renderRun(visibleRun);}operationStatus('Run details unavailable: '+String(e.message||e),true);stopLiveRefresh();return;}finally{setBusy(false);}
 operationStatus('');
}
async function observeRun(result,current=()=>true){
 if(!current())return false;
 const held=selected?.ubuntu_state?.session,device=selected?.ubuntu_state?.device;
 if(selected?.is_fixed_ubuntu&&result.sessions?.some(s=>s.session_mode==='fixed'&&s.recorded_state==='ready'&&
  (!held||sessionIdentity(result.run_id,s)!==sessionIdentity(held.run_id,held)||held.recorded_state!=='ready'||device?.match_count!==1||device?.status!=='online'||device?.capability_hints?.shell!=='reported_enabled'))){
  try{if(!await readSelected(current))return false;}catch{/* Ready remains known; normal Stop is unavailable until its exact device is known. */}
 }
 if(!current())return false;
 applyRunObservation(result);renderRun(visibleRun);
 if(!dialogMode&&['failed','indeterminate'].includes(visibleRun.status)){const error=visibleRun.error_code||(visibleRun.steps||[]).find(s=>s.error_code)?.error_code;show(String(selected?.name||'Run')+': '+friendlyState(visibleRun.status)+(error?' · '+friendlyState(error):''));}
 if(inventoryNeedsRefresh(visibleRun))await refreshInventoryProjection(current);
 if(current()&&dialogMode==='operation')finishOperationView(visibleRun);
 return current();
}
function applyRunObservation(result){
 // The device lookup also reconciles Session state. Exact termination is
 // final for a physical Attempt, even when the earlier status read was Ready.
 const prior=selected?.session_runs?.find(r=>r.run_id===result.run_id);
 const held=selected?.ubuntu_state?.session;
 const terminated=[...(prior?.sessions||[]),...(held?.run_id===result.run_id?[held]:[])]
  .filter(s=>s.recorded_state==='terminated'&&s.attempt_id&&s.github_run_id&&s.github_run_attempt);
 if(Array.isArray(result.sessions)&&terminated.length){
  result={...result,sessions:result.sessions.map(s=>{
   const ended=terminated.find(t=>sessionIdentity(result.run_id,t)===sessionIdentity(result.run_id,s));
   return ended?{...s,...ended}:s;
  })};
 }
 visibleRun=result;confirmSessionTermination(result);
 const state=result.status||result.recorded_outcome||'unknown';
 const hasSessions=Array.isArray(result.sessions);
 // Update only the exact held physical Session; never substitute another attempt.
 const observedSession=held&&result.run_id===held.run_id&&(result.sessions||[]).find(s=>sessionIdentity(result.run_id,s)===sessionIdentity(held.run_id,held));
 if(observedSession)selected.ubuntu_state.session={...held,...observedSession};
 if(selected&&hasSessions){
  const sessions=result.sessions.map(s=>{
   const previous=prior?.sessions?.find(p=>sessionIdentity(result.run_id,p)===sessionIdentity(result.run_id,s));
   return {...(previous?{slot:previous.slot,device:previous.device}:{}),...s};
  });
  selected.session_runs=[...(selected.session_runs||[]).filter(r=>r.run_id!==result.run_id),{run_id:result.run_id,sessions}];
 }
 if(selected&&state!=='unknown'){
  const record=[...(selected.active_runs||[]),...(selected.recent_runs||[]),...(selected.run_recovery?[selected.run_recovery]:[])].find(r=>r.run_id===result.run_id);
  const observed={...record,run_id:result.run_id,recorded_outcome:state,...(result.start_state?{start_state:result.start_state}:{})};
  const remaining=(selected.active_runs||[]).filter(r=>r.run_id!==result.run_id);
  selected.active_runs=['succeeded','failed','cancelled','indeterminate'].includes(state)&&result.start_state!=='start_unknown'?remaining:[observed,...remaining];
 }
}
function renderRun(result){
 const state=result.start_state==='start_unknown'?'start_unknown':result.status||result.recorded_outcome||'unknown';
 const hasSessions=Array.isArray(result.sessions);
 $('run-detail').hidden=dialogMode!=='operation';renderRuns(selected||{});updateAdmission();
 if(dialogMode!=='operation')return;
 $('run-primary-state').textContent=hasSessions&&result.sessions.length?'':hasSessions&&['queued','running','waiting','starting'].includes(state)?'Starting…':friendlyState(state);
 const record=[...(selected?.recent_runs||[]),...(selected?.active_runs||[])].find(run=>run.run_id===result.run_id);
 const starting=hasSessions&&(!result.sessions.length&&['queued','running','waiting','starting'].includes(state)||result.sessions.some(s=>['queued','starting'].includes(s.recorded_state)));
 const elapsed=starting&&typeof record?.created_at==='number'&&record.created_at>0?Math.max(0,Math.floor((Date.now()-record.created_at)/1000)):null;
 $('run-detail-time').textContent=hasSessions?(elapsed===null?'':Math.floor(elapsed/60)+'m '+(elapsed%60)+'s elapsed'):record?runLabel(record):'';
 const content=$('run-detail-content');const stepsOpen=[...content.children].some(e=>e.dataset.stepsRun===result.run_id&&e.open);content.replaceChildren();
 const ubuntuSession=selected?.is_fixed_ubuntu&&selected.ubuntu_state?.session?.run_id===result.run_id?selected.ubuntu_state.session:null;
 const sessions=result.sessions||[];
 for(const session of sessions){
  const fixed=Boolean(ubuntuSession&&sessionIdentity(result.run_id,ubuntuSession)===sessionIdentity(result.run_id,session));
  const normalStop=selected?.is_fixed_ubuntu&&session.session_mode==='fixed'&&session.recorded_state!=='terminated';
  const key=sessionIdentity(result.run_id,session),intent=fixed?storedStopIntent(session):null;
  const pending=session.recorded_state!=='terminated'&&pendingStop(result.run_id,session);
  const uncertain=pending&&(intent?.state==='unknown'||pendingStops.get(key)==='cancel_unknown');
  const displayed=pending?{...session,recorded_state:uncertain&&session.recorded_state!=='stopping'?'stop_unconfirmed':'stopping'}:session;
  const snapshot=selected?.session_runs?.find(r=>r.run_id===result.run_id)?.sessions?.find(s=>sessionIdentity(result.run_id,s)===key);
  const useSwitch=sessions.length===1&&currentSingletonTarget(result.run_id,session);
  if(singleton()&&sessions.length===1&&session.recorded_state!=='terminated'&&!useSwitch){
   content.appendChild(node('p','Current Session needs verification. Refresh to check it.','warning'));
   continue;
  }
  const card=sessionCard(displayed,fixed?selected.ubuntu_state.device:session.private_hostname?snapshot?.device:null,fixed);
  if(sessions.length>1)card.children[0].textContent=session.step_id+' · '+friendlyState(displayed.recorded_state);
  if(normalStop){
   if(fixed&&stopTarget(key)){
    if(session.recorded_state==='ready'&&ubuntuSession.recorded_state==='ready'&&!pending){
     button(card,'Stop','stop-session','button').dataset.sessionIdentity=key;
    }
    if(storedStopIntent(session))button(card,'Check stop result','check-stop','button').dataset.sessionIdentity=key;
   }else card.appendChild(node('p','Normal Stop unavailable. Refresh to check the Session.','warning'));
  }
  else if(!pending&&['queued','starting','ready','uncertain'].includes(session.recorded_state)){
   const ready=session.recorded_state==='ready';
   const cancel=button(card,ready?'Stop':session.recorded_state==='uncertain'?'Request cancellation':'Cancel','cancel:'+result.run_id+':'+session.step_id,'button');
   if(useSwitch&&ready)cancel.dataset.sessionIdentity=key;
  }
  content.appendChild(card);
 }
 const summary=result.task_report?.result?.summary;
 if(typeof summary==='string'&&summary.trim())content.appendChild(node('p',summary));
 const activeSteps=[];
 for(const step of result.steps||[]){
  if(step.error_code)content.appendChild(node('p',friendlyState(step.error_code),'warning'));
  if(!sessions.some(session=>session.step_id===step.step_id)&&!['succeeded','failed','cancelled','indeterminate'].includes(state)&&['waiting','waiting_approval','running'].includes(step.status))activeSteps.push(step);
 }
 if(activeSteps.length){
  const details=node('details',undefined,'section step-details');details.dataset.stepsRun=result.run_id;details.open=stepsOpen;
  details.appendChild(node('summary','Steps ('+activeSteps.length+')'));
  const list=node('div',undefined,'step-list');
  for(const step of activeSteps){
   const row=node('div',undefined,'step-row'),copy=node('div',undefined,'step-copy');
   copy.appendChild(node('span',step.step_id.replaceAll('_',' '),'step-name'));
   copy.appendChild(node('span',friendlyState(step.status),'step-state'));
   row.appendChild(copy);
   const cancel=button(row,'Cancel','cancel:'+result.run_id+':'+step.step_id,'button step-cancel');cancel.title='Request cancellation';
   list.appendChild(row);
  }
  details.appendChild(list);content.appendChild(details);
 }
 if(result.error_code)content.appendChild(node('p',friendlyState(result.error_code),'warning'));
 else if(hasSessions&&['failed','indeterminate'].includes(state))content.appendChild(node('p',sessions.some(s=>s.recorded_state==='ready')?'A workflow step did not complete.':state==='indeterminate'?'Run outcome is unknown. Refresh to check the original Run.':'Run failed.','warning'));
}
function finishOperationView(result){
 const state=result.start_state==='start_unknown'?'start_unknown':result.status||result.recorded_outcome||'unknown',sessions=result.sessions||[];
 const needsRecovery=['unknown','start_unknown','failed','indeterminate'].includes(state)||['unknown','rejected'].includes(storedRunIntent(selectedId)?.state)||result.error_code||(result.steps||[]).some(s=>s.error_code);
 if(needsRecovery)return;
 const ready=sessions.length===1&&sessions[0].recorded_state==='ready'&&currentSingletonTarget(result.run_id,sessions[0])&&(inventorySnapshot?.active_sessions||[]).some(s=>s.recorded_state==='ready'&&sessionIdentity(s.run_id,s)===sessionIdentity(result.run_id,sessions[0]));
 if(ready&&!feedback.textContent&&!pendingStop(result.run_id,sessions[0])&&(!selected.is_fixed_ubuntu||stopTarget(sessionIdentity(result.run_id,sessions[0]))&&(!selected.is_fixed_ubuntu||!storedStopIntent(sessions[0])))&&activeRunIds(selected).length===1)closeDialog(false);
 else if(['succeeded','cancelled'].includes(state)&&activeRunIds(selected).length===0&&sessions.every(s=>s.recorded_state==='terminated'))closeDialog(false);
}

async function cancelStep(runId,stepId){
 if(busy)return;const session=visibleRun?.run_id===runId?visibleRun.sessions?.find(s=>s.step_id===stepId):null;
 if(session&&pendingStop(runId,session))return;
 setBusy(true);show('Requesting cancellation…');
 try{const result=await call('/cancel',{run_id:runId,step_id:stepId});show('Cancellation: '+(result.cancellation||result.status||'requested')+'. Physical termination remains separately verified.');
  if(session&&['cancel_requested','cancel_unknown','already_requested','terminal_confirmed','requested','requested_unverified'].includes(result.cancellation)){
   const key=sessionIdentity(runId,session);beginStopObservation(runId);pendingStops.set(key,result.cancellation);stopFeedbackKey=key;
   renderRun(visibleRun);if(inventorySnapshot)renderInventory(inventorySnapshot);
  }
 }
 catch(e){show(String(e.message||e));}finally{setBusy(false);}
 await loadRun(runId,true);
}
async function stopSession(action,identity){
 if(busy)return;const target=stopTarget(identity);if(!target){show('The exact Ubuntu Session target is unavailable. Refresh before operating.');return;}
 const session=selected.ubuntu_state.session,key=stopKey(session);let intent=storedStopIntent(session);
 if(action==='request-stop'&&pendingStops.has(sessionIdentity(session.run_id,session))&&!intent){show('Stop was requested; refresh to confirm physical termination.');stopFeedbackKey=sessionIdentity(session.run_id,session);return;}
 if(action==='request-stop'){
  if(intent?.state==='unknown'){await sendStopIntent(target,key,intent,true);return;}
  if(['pending','checking','stopping'].includes(intent?.state))
   intent={request_id:intent.request_id,operation_id:'web-'+newId(),action:'stop-status'};
  else if(!intent||intent.state==='blocked'){
   beginStopObservation(session.run_id);intent={request_id:newId(),operation_id:'web-'+newId(),action:'request-stop'};
  }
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
  setBusy(false);await refreshSelected(original);if(selected&&original?.run_id===selectedRunId)await loadRun(selectedRunId,true);await refreshInventoryProjection();
 }
}
async function reconcileStop(identity){
 const session=selected?.ubuntu_state?.session;if(!session)return;const key=stopKey(session),intent=storedStopIntent(session),target=stopTarget(identity);
 if(!intent||!target){show('Refresh to restore the exact Session target and original stop request.');return;}
 await sendStopIntent(target,key,intent,true);
}
async function handleClick(event){
 const b=event.target.closest('button');if(!b||b.disabled||busy&&!(b.dataset.action==='close-search'&&(searchTimer!==null||inventoryLoadRequest)))return;
 if(b.dataset.controlWorkflow)return selectWorkflow(b.dataset.controlWorkflow,b.dataset.runId||'',b.dataset.mode,b.dataset.sessionIdentity||'',b);
 if(b.dataset.runId&&dialogMode==='operation'&&activeRunIds(selected||{}).includes(b.dataset.runId))return loadRun(b.dataset.runId);
 const action=b.dataset.action||'';
 if(action==='close-dialog')return dismissDialog();
 if(action==='open-search'){
  $('inventory-title').hidden=true;$('search-toggle').hidden=true;$('search-form').hidden=false;$('search').focus();return;
 }
 if(action==='close-search'){
  if(searchTimer!==null){clearTimeout(searchTimer);searchTimer=null;}
  $('search').value='';
  $('search-form').hidden=true;$('inventory-title').hidden=false;$('search-toggle').hidden=false;
  return loadInventory('');
 }
 if(action==='additional-run')return selectWorkflow(selectedId,'','start');
 if(action==='retry-original'){
  if(!await refreshSelected())return;
  const intent=storedRunIntent(selectedId);
  if(!intent||intent.state!=='unknown'||selected.run_recovery||hasHeldUbuntu()||hasHeldSingleton()||intent.published_version_id!==selected.published_version_id)return show('Original Run needs reconciliation.');
  showDialog('parameters');
  show(intent.inputs?'Retry uses the original Run inputs and admission key.':'Re-enter the original inputs; the original admission key is retained.');
  return;
 }
 if(action==='retry-inventory')return loadInventory($('search').value.trim());
 if(action==='check-workflow'){
  if(await refreshSelected(undefined,true)){
   setBusy(true);try{await refreshInventoryProjection();}finally{setBusy(false);}
   await refreshVisibleRun();
   if(dialogMode==='operation'&&activeRunIds(selected||{}).length===0&&!['unknown','rejected'].includes(storedRunIntent(selectedId)?.state)&&!visibleRun)closeDialog();
  }
  return;
 }
 if(action.startsWith('cancel:')){
  const [,runId,stepId]=action.split(':');
  if(b.dataset.sessionIdentity&&(!singleton()||visibleRun?.run_id!==runId||
    !visibleRun.sessions?.some(s=>s.step_id===stepId&&s.recorded_state==='ready'&&currentSingletonTarget(runId,s)&&sessionIdentity(runId,s)===b.dataset.sessionIdentity))){
   show('Refresh to check the current Session.');return;
  }
  return cancelStep(runId,stepId);
 }
 if(action==='stop-session')return stopSession('request-stop',b.dataset.sessionIdentity);
 if(action==='check-stop'){const intent=storedStopIntent(selected?.ubuntu_state?.session||{});return intent?.state==='unknown'?reconcileStop(b.dataset.sessionIdentity):stopSession('stop-status',b.dataset.sessionIdentity);}
}
document.addEventListener('click',handleClick);
$('search-form').addEventListener('submit',event=>{event.preventDefault();if(!busy||searchTimer!==null||inventoryLoadRequest)return loadInventory($('search').value.trim());});
$('search').addEventListener('input',()=>{if(busy&&searchTimer===null&&!inventoryLoadRequest)return;if(searchTimer!==null)clearTimeout(searchTimer);++inventoryRequestSequence;searchTimer=setTimeout(()=>{searchTimer=null;return loadInventory($('search').value.trim());},250);setBusy(true);});
$('run-form').addEventListener('submit',submitRun);
$('workflow-detail').addEventListener('cancel',event=>{event.preventDefault();if(!busy)dismissDialog();});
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
body>main>header{display:none}
#run-primary-state:empty{display:none}
#layout[hidden],#current-runs[hidden],#run-admission[hidden]{display:none}
#run-detail-content .session-card{background:transparent;padding:16px 0;text-align:center}
#run-detail-content .session-card h3{font-size:15px;font-weight:500;color:var(--muted);margin-bottom:12px}
#run-detail-content .session-card button{display:flex;width:fit-content;max-width:100%;min-width:80px;min-height:44px;justify-content:center;margin:8px auto 0}
#inventory-retry{margin:0 0 16px}
#signin-panel{margin:16px 0}#layout{max-width:560px;margin:0 auto}
dialog{width:min(500px,calc(100% - 32px));max-height:calc(100% - 32px);overflow:auto;padding:20px;border:1px solid var(--border);border-radius:24px;background:var(--bg);color:var(--fg)}
dialog::backdrop{background:rgba(0,0,0,.48)}
dialog:not([open]){display:none}
#workflow-title:focus{outline:none}
#workflow-detail .toolbar{gap:12px;margin-bottom:16px}
#workflow-detail .icon-button{background:var(--surface)}
#workflow-detail .icon-button:hover{background:var(--border)}
#dialog-feedback{white-space:pre-wrap;overflow-wrap:anywhere}
#dialog-feedback:empty,body:has(dialog[open]) #feedback{display:none}
.toolbar{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-bottom:12px}
.toolbar h2,.toolbar h3{margin:0;min-width:0;overflow-wrap:anywhere}
.toolbar button{flex:none}
.icon-button{font-size:18px}
.subtle{color:var(--muted);font-size:14px;margin:6px 0 12px}
#status{margin:0 0 8px}#status:empty,#workflow-state:empty,#inventory-meta:empty,#run-detail-time:empty{display:none}
#feedback{margin:8px 0 16px;white-space:pre-wrap;overflow-wrap:anywhere}
.section{padding:16px 0;border-top:1px solid var(--border);margin:0}
.section h3{font-size:15px;font-weight:600;margin:0 0 8px}
#search-form{display:flex;align-items:center;gap:8px;flex:1;min-width:0;margin:0}
#search-form[hidden]{display:none}
#search{flex:1;width:100%;min-width:0;padding:10px 14px;border:1px solid var(--border);border-radius:999px;background:var(--surface);color:var(--fg);min-height:44px}
.list-row{display:flex;justify-content:space-between;align-items:center;text-align:left;gap:12px;width:100%;border:0;border-radius:10px;min-height:48px;padding:10px 12px;background:transparent}
.list-row[aria-current=true]{background:var(--surface)}
.row-copy{display:grid;gap:3px;min-width:0;flex:1;overflow-wrap:anywhere}
#session-slots{display:flex;gap:4px;margin:6px 0 10px;width:100%}
.slot-segment{flex:1;min-width:0;height:5px;border-radius:99px;background:var(--surface)}
.slot-segment[data-tone=empty]{background:var(--surface)}
.slot-segment[data-tone=unknown]{background:var(--control-border)}
.slot-segment[data-tone=green]{background:#22a65b}
.slot-segment[data-tone=yellow]{background:#dba719}
.slot-segment[data-tone=red]{background:#e34c4c}
#workflow-list{display:flex;flex-direction:column;gap:4px}
.workflow-row{display:flex;align-items:center;gap:8px;height:48px;padding-right:6px}
.workflow-name{flex:1;min-width:0;display:flex;align-items:center;gap:8px;min-height:44px;padding:10px 8px}
.workflow-trigger-markers{display:inline-flex;align-items:center;gap:6px;flex:none;white-space:nowrap;color:var(--muted)}
.workflow-trigger-item{display:inline-flex;align-items:center;gap:3px;flex:none;height:16px;color:var(--muted)}
.workflow-trigger-icon{display:block;flex:none;width:16px;height:16px;overflow:visible}
.workflow-cron-time{font-size:12px;line-height:1;color:var(--muted);white-space:nowrap}
.workflow-slot-markers{display:flex;align-items:center;gap:4px;flex:none}
.workflow-slot-marker{width:8px;height:8px;flex:none;border-radius:50%;background:var(--control-border)}
.workflow-slot-marker[data-tone=unknown]{background:var(--control-border)}
.workflow-slot-marker[data-tone=green]{background:#22a65b}
.workflow-slot-marker[data-tone=yellow]{background:#dba719}
.workflow-slot-marker[data-tone=red]{background:#e34c4c}
.capsule{position:relative;width:46px;min-width:46px;height:44px;border:0;padding:0;background:transparent;cursor:pointer;border-radius:999px;color:var(--fg)}
.capsule:disabled{opacity:.45;cursor:default}
.capsule::before{content:'';position:absolute;left:0;top:8px;width:46px;height:28px;box-sizing:border-box;border-radius:99px;background:var(--border);border:0}
.capsule::after{content:'';position:absolute;top:11px;left:3px;width:22px;height:22px;border-radius:50%;background:#fff}
.switch-capsule[aria-checked=true]:not([data-pending=true]):not([data-unknown=true])::before{background:#269a60}
.switch-capsule:not([data-pending=true]):not([data-unknown=true])::after{box-shadow:0 1px 3px #0003}
.switch-capsule[aria-checked=true]::after{left:21px}
.run-capsule:not([data-pending=true]):not([data-unknown=true])::after{content:none}
.run-icon{position:absolute;left:14px;top:13px;width:18px;height:18px;pointer-events:none}
.capsule[data-pending=true] .run-icon,.capsule[data-unknown=true] .run-icon{display:none}
.capsule[data-pending=true]::after{left:14px;top:13px;width:18px;height:18px;box-sizing:border-box;border-radius:50%;clip-path:none;background:none;border:2px solid var(--fg);border-right-color:transparent;animation:turn 1s linear infinite}
.capsule[data-pending=true]:disabled{opacity:1}
.capsule[data-unknown=true]::after{content:'?';left:0;top:8px;width:46px;height:28px;line-height:28px;text-align:center;color:var(--fg);background:none;clip-path:none;border-radius:0}
@media(prefers-color-scheme:light){
 .slot-segment[data-tone=empty]{background:var(--border)}
 .switch-capsule[aria-checked=false]:not([data-pending=true]):not([data-unknown=true])::after{background:color-mix(in srgb,var(--control-border) 95%,var(--fg));box-shadow:none}
}
@keyframes turn{to{transform:rotate(360deg)}}
@media(prefers-reduced-motion:reduce){.capsule[data-pending=true]::after{animation:none}}
#workflow-list .row-copy{display:block;overflow:hidden}
#workflow-list .row-title{display:block;white-space:nowrap;overflow:hidden;text-overflow:ellipsis}
#inventory .toolbar h2{flex:1}
#inventory .toolbar{gap:12px}
.row-title{font-size:15px;font-weight:500;line-height:1.4}
#workflow-title{font-size:24px;letter-spacing:-.025em;line-height:1.3;margin:0}
#search-toggle{flex:none}
#run-inputs{display:grid;gap:12px;margin:8px 0 14px}#run-inputs label{display:block;font-size:14px}
#run-form .field{margin:6px 0}
#run-form textarea.field{min-height:44px}
#run-form [aria-invalid=true]{border-color:var(--danger,#b42318)}\n#run-form .primary{width:100%}
.session-card{background:var(--surface);border-radius:var(--radius);padding:14px;margin:8px 0}
.session-card h3{margin:0 0 6px}.session-card p{margin:6px 0}
.session-card .button{margin:8px 0 0}.session-card details{margin:4px 0}
#workflow-title{flex:1;text-align:left}#run-admission{padding:8px 0}#current-runs{margin-bottom:16px}#run-inputs:empty{display:none}
.operation-actions{display:flex;flex-wrap:wrap;justify-content:center;gap:8px}
.operation-actions:not(:has(button:not([hidden]))){display:none}
.step-list{display:grid;gap:8px;margin-top:12px}
.step-row{display:flex;align-items:center;justify-content:space-between;gap:12px;min-height:44px}
.step-copy{display:grid;gap:2px;min-width:0}
.step-name{overflow-wrap:anywhere}
.step-state{color:var(--muted);font-size:13px}
.step-cancel{flex:none;min-width:80px;min-height:44px}
@media(max-width:760px){
 body{padding:16px var(--space) 32px;padding-top:max(16px,env(safe-area-inset-top))}
 body>main>header h1{margin:0 0 14px;font-size:25px}

}
`,
    content: `<section id="signin-panel" hidden><a class="button primary" id="signin">Sign in with Clerk</a></section>
<p id="status" class="status" role="status" aria-live="polite">Loading workflows…</p>
<button type="button" class="button" id="inventory-retry" data-action="retry-inventory" hidden>Retry</button>
<p id="feedback" role="status" aria-live="polite" hidden></p>
<div id="layout" hidden>
 <nav id="inventory" aria-label="Workflows">
  <div class="toolbar"><h2 id="inventory-title" tabindex="-1">Workflows</h2><form id="search-form" role="search" hidden><input id="search" type="search" aria-label="Search name or ID" placeholder="Search workflows" enterkeyhint="search"><button type="button" class="icon-button" data-action="close-search" aria-label="Close search">×</button></form><button type="button" class="icon-button" id="search-toggle" data-action="open-search" aria-label="Search workflows" aria-controls="search-form" title="Search workflows"><svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><circle cx="10.5" cy="10.5" r="6.5"/><path d="m16 16 5 5"/></svg></button></div>
  <div id="session-slots" role="img" aria-label="Session capacity"></div><p id="inventory-meta" class="subtle"></p><div id="workflow-list"></div><p id="inventory-empty" hidden>No matching workflows.</p>
 </nav>
 <dialog id="workflow-detail" aria-labelledby="workflow-title">
   <div class="toolbar"><h2 id="workflow-title" tabindex="-1" autofocus></h2><button type="button" class="icon-button" data-action="close-dialog" aria-label="Close">×</button></div>
   <p id="dialog-feedback" role="status" aria-live="polite"></p>
   <p id="workflow-state" class="subtle"></p>
   <div id="current-runs" hidden></div>
   <section id="run-detail" hidden>
    <p id="run-primary-state" class="subtle"></p><p id="run-detail-time" class="subtle"></p>
    <div id="run-detail-content"></div>
   </section>
   <p id="run-not-published" class="warning" hidden>This workflow is not published and cannot be run here.</p>
   <p id="run-unavailable" class="warning" hidden></p>
   <p id="run-capacity" class="warning" hidden>All session slots occupied.</p>
   <section id="run-admission"><form id="run-form" hidden><div id="run-inputs"></div><button id="run-submit" type="submit" class="button primary">Run</button></form></section>
   <div class="operation-actions"><button id="check-run" type="button" class="button" data-action="check-workflow" hidden>Check</button><button id="retry-original" type="button" class="button" data-action="retry-original" hidden>Retry original Run</button><button id="additional-run" type="button" class="button" data-action="additional-run" hidden>Run another</button></div>
 </dialog>
</div>`, script });
  return ownerPageResponse(html,nonce);
}

function ownerPageResponse(html:string,nonce:string):Response {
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
  return path === '/' || (path.startsWith(base + '/') && path !== base+'/configuration' && !path.startsWith(base+'/configuration/'));
}
export { isOwnerUiPath };

export async function handleOwnerUi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' && request.method === 'GET' && url.origin === WORKFLOW_OWNER_ORIGIN) return page();
  if (!url.pathname.startsWith(base + '/') || url.pathname===base+'/configuration' || url.pathname.startsWith(base+'/configuration/')) return json(404, 'not_found');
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
      const result=url.pathname===base+'/status'?await service.status(input.run_id,true):await service.result(input.run_id,true);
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
    if(error instanceof WorkflowInputError)return Response.json({error:error.code,...(error.field?{field:error.field}:{})},{status:422,headers});
    if(error instanceof StateError)return json(409,error.code);
    return json(503,'workflow_state_unavailable');
  }
}
