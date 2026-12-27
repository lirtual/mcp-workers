import {exactSessionIdentity} from './stop-intent.ts';
// Projection of Owner API inventory. No network, DOM or admission side effects.
export interface WorkflowSummary {
  workflow_id:string;
  name:string;
  state?:string;
  draft_revision?:number;
  published_version_id?:string|null;
  is_singleton_session?:boolean;
  manual_admission_allowed?:boolean;
  trigger_types?:string[];
  next_cron_at?:number|null;
}
export type WorkflowLifecycleAction='pause'|'resume'|'delete';
export function workflowLifecycleActions(workflow:WorkflowSummary):WorkflowLifecycleAction[]{
  if(workflow.state==='active')return ['pause'];
  if(workflow.state==='paused')return Number.isSafeInteger(workflow.draft_revision)&&Number(workflow.draft_revision)>0?['resume','delete']:['resume'];
  if(workflow.state==='draft'&&!workflow.published_version_id&&Number.isSafeInteger(workflow.draft_revision)&&Number(workflow.draft_revision)>0)return ['delete'];
  return [];
}
export interface ActiveRun {
  workflow_id:string;
  name:string;
  run_id:string;
  start_state?:string;
  recorded_outcome?:string;
}
export interface ActiveSession extends ActiveRun {
  slot:number;
  step_id:string;
  recorded_state:string;
  deadline_at?:number|null;
  attempt_id?:string|null;
  github_run_id?:number|null;
  github_run_attempt?:number|null;
}
export interface InventorySnapshot {
  workflows:WorkflowSummary[];
  active_runs:ActiveRun[];
  active_sessions:ActiveSession[];
  truncated?:boolean;
}
export interface InventoryObservation {
  runIntent:(workflowId:string)=>string|undefined;
  stopIntent:(session:ActiveSession)=>string|undefined;
  pendingStop:(session:ActiveSession)=>boolean;
  cancellationUnknown:(session:ActiveSession)=>boolean;
  runUnknown:(runId:string)=>boolean;
  watching:(runId:string)=>boolean;
}
export interface WorkflowControl {
  workflowId:string;
  mode:'start'|'stop'|'operation';
  runId?:string;
  sessionIdentity?:string;
  stepId?:string;
}
export interface InventoryRow {
  workflow:WorkflowSummary;
  sessions:ActiveSession[];
  control:WorkflowControl;
  on:boolean;
  pending:boolean;
  unknown:boolean;
  unavailable:boolean;
  controlVisible:boolean;
  label:string;
  activity:string;
  admission:string;
}
export const friendlyState=(value?:string)=>String(value||'unknown').replaceAll('_',' ').replace(/^./,c=>c.toUpperCase());
export const sessionIdentity=exactSessionIdentity;
export function runLabel(run:{created_at?:number;updated_at?:number},now=Date.now()):string {
  const timestamp=(value?:number)=>{
    if(typeof value!=='number'||!Number.isFinite(value)||value<=0)return '';
    const date=new Date(value),today=new Date(now);
    if(!Number.isFinite(date.getTime()))return '';
    const time=date.toLocaleTimeString(undefined,{hour:'numeric',minute:'2-digit'});
    return date.toDateString()===today.toDateString()?'Today, '+time:date.toLocaleDateString(undefined,{...(date.getFullYear()===today.getFullYear()?{}:{year:'numeric'}),month:'short',day:'numeric'})+' · '+time;
  };
  const created=timestamp(run.created_at),updated=timestamp(run.updated_at);
  return created||(updated?'Updated '+updated:'Time unavailable');
}
export function localCronDisplay(value:number,now=Date.now()) {
  const date=new Date(value);
  if(!Number.isFinite(date.getTime()))return null;
  const today=new Date(now);
  const sameDay=date.getFullYear()===today.getFullYear()&&date.getMonth()===today.getMonth()&&date.getDate()===today.getDate();
  const time=new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(date);
  const dateLabel=sameDay?'':new Intl.DateTimeFormat(undefined,{month:'2-digit',day:'2-digit',...(date.getFullYear()===today.getFullYear()?{}:{year:'2-digit'})}).format(date);
  const full=new Intl.DateTimeFormat(undefined,{year:'numeric',month:'long',day:'numeric',hour:'numeric',minute:'2-digit',timeZoneName:'short'}).format(date);
  const zone=Intl.DateTimeFormat().resolvedOptions().timeZone;
  return {text:[dateLabel,time].filter(Boolean).join(' '),title:'Next run: '+full+(zone?' ('+zone+')':'')};
}
export function slotTone(holder:ActiveSession|undefined,now=Date.now()):'empty'|'unknown'|'green'|'yellow'|'red' {
  if(!holder)return 'empty';
  const deadline=holder.deadline_at;
  if(typeof deadline!=='number'||!Number.isSafeInteger(deadline)||deadline<=0)return 'unknown';
  const remaining=deadline-now;
  return remaining>30*60000?'green':remaining>=10*60000?'yellow':'red';
}
export function slotPresentation(holder:ActiveSession|undefined,now:number,inventoryUnavailable=false){
  if(inventoryUnavailable)return {tone:'unknown' as const,status:'Status unavailable'};
  if(!holder)return {tone:'empty' as const,status:'Empty'};
  if(['uncertain','unknown'].includes(holder.recorded_state))
    return {tone:'unknown' as const,status:'Status unknown'};
  const tone=slotTone(holder,now);
  const state=friendlyState(holder.recorded_state);
  const timing=tone==='unknown'?'end time unknown':
    tone==='green'?'more than 30 minutes left':
    tone==='yellow'?'10 to 30 minutes left':
    Number(holder.deadline_at)<=now?'past scheduled end':'under 10 minutes left';
  return {tone,status:state+', '+timing};
}
export function projectInventory(snapshot:InventorySnapshot,observation:InventoryObservation):InventoryRow[] {
  const records=new Map<string,{workflow:WorkflowSummary;runs:ActiveRun[];sessions:ActiveSession[]}>(
    snapshot.workflows.map(workflow=>[workflow.workflow_id,{workflow,runs:[],sessions:[]}]));
  function record(item:ActiveRun){
    let entry=records.get(item.workflow_id);
    if(!entry){
      entry={workflow:{workflow_id:item.workflow_id,name:item.name},runs:[],sessions:[]};
      records.set(item.workflow_id,entry);
    }
    return entry;
  }
  for(const run of snapshot.active_runs)record(run).runs.push(run);
  for(const session of snapshot.active_sessions)record(session).sessions.push(session);
  return [...records.values()].sort((a,b)=>a.workflow.name.localeCompare(b.workflow.name)||a.workflow.workflow_id.localeCompare(b.workflow.workflow_id))
    .map(({workflow:w,runs,sessions:held})=>{
      const runIds=[...new Set([...held,...runs].map(r=>r.run_id))];
      const session=held.length===1?held[0]:undefined;
      const pending=Boolean(session&&observation.pendingStop(session));
      const stopIntent=session?.attempt_id&&session.github_run_id&&session.github_run_attempt?observation.stopIntent(session):undefined;
      const unknown=Boolean(['unknown','rejected'].includes(observation.runIntent(w.workflow_id)??'')||
        runs.some(r=>r.start_state==='start_unknown')||runIds.some(observation.runUnknown)||
        session?.recorded_state==='uncertain'||stopIntent==='unknown'||(session&&observation.cancellationUnknown(session)));
      const transitional=Boolean(pending||(session&&['queued','starting','stopping'].includes(session.recorded_state))||(!session&&runs.length));
      const observed=runIds.some(observation.watching);
      const activity=unknown?'Check result':stopIntent==='blocked'?'Stop blocked':pending?'Stopping':session?
        (session.recorded_state==='ready'?'':friendlyState(session.recorded_state)):held.length>1?held.length+' Sessions':runs.length?'Running':'';
      const admission=w.state==='paused'?'Paused':w.state&&!w.published_version_id?'Not published':w.state&&w.state!=='active'?friendlyState(w.state):'';
      const on=Boolean(w.is_singleton_session&&session?.recorded_state==='ready');
      const control:WorkflowControl={workflowId:w.workflow_id,mode:on?'stop':'start'};
      if(on&&session){
        control.runId=session.run_id;
        control.stepId=session.step_id;
        control.sessionIdentity=sessionIdentity(session.run_id,session);
      }
      if(unknown||pending||transitional||stopIntent==='blocked'||held.length>1||(!w.is_singleton_session&&held.length)||!w.state)control.mode='operation';
      if(runIds.length===1)control.runId=runIds[0];
      const verb=control.mode==='operation'?'Check':control.mode==='stop'?'Stop':w.is_singleton_session?'Start':'Run';
      const label=[verb+' '+w.name,...[activity,admission].filter(Boolean)].join(' · ');
      return {
        workflow:w,sessions:held,control,on,label,activity,admission,
        pending:control.mode==='operation'&&transitional&&!unknown&&observed,
        unknown:control.mode==='operation'&&Boolean(unknown||stopIntent==='blocked'||(!observed&&transitional)||held.length>1||!w.state),
        unavailable:control.mode==='start'&&(w.state!=='active'||!w.published_version_id||w.manual_admission_allowed!==true),
        controlVisible:control.mode!=='start'||w.manual_admission_allowed===true,
      };
    });
}
