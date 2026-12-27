import type {OwnerCall} from './owner-api.ts';
import {describeRunForm,initialValues,type RunInputs,type RunForm,type FormValues} from './run-form.ts';
import {needsRunRecovery,reconcileRun,storedRunIntent,submitRunIntent,workflowReadBody,type RunSelection,type IntentStorage,type RunSubmissionOutcome} from './run-intent.ts';
import type {SessionAttempt,SessionDevice} from './stop-intent.ts';
export interface RunRecord {run_id:string;created_at?:number;updated_at?:number;recorded_outcome?:string;start_state?:string}
export interface WorkflowDetails extends RunSelection{
  name:string;state:string;is_fixed_ubuntu?:boolean;is_singleton_session?:boolean;manual_admission_allowed?:boolean;
  active_runs?:RunRecord[];recent_runs?:RunRecord[];
  session_runs?:{run_id:string;sessions:SessionAttempt[]}[];
  ubuntu_state?:{session?:SessionAttempt|null;device?:SessionDevice|null};
}
export interface Admission{
  workflow:WorkflowDetails;form:RunForm;values:FormValues;
  locked:boolean;admissible:boolean;invalidField?:string;message:string;
}
export function activeRunIds(w:WorkflowDetails):string[]{
  const held=w.ubuntu_state?.session;
  return [...new Set([...(w.session_runs??[]).filter(r=>r.sessions.some(s=>s.recorded_state!=='terminated')).map(r=>r.run_id),
    ...(w.active_runs??[]).map(r=>r.run_id),...(held?.run_id&&held.recorded_state!=='terminated'?[held.run_id]:[])])];
}
export function heldSession(w:WorkflowDetails):boolean{
  const held=w.ubuntu_state?.session;
  return Boolean(w.is_fixed_ubuntu&&((held&&held.recorded_state!=='terminated')||
    w.session_runs?.some(r=>r.sessions.some(s=>s.session_mode==='fixed'&&s.recorded_state!=='terminated'))))||
    Boolean(w.is_singleton_session&&activeRunIds(w).length);
}
export function admissionView(storage:IntentStorage,workflow:WorkflowDetails,resolveSuperseded=false):Admission{
  const recovery=reconcileRun(storage,workflow,resolveSuperseded);
  const intent=storedRunIntent(storage,workflow.workflow_id);
  const original=intent&&['unknown','rejected'].includes(intent.state)&&intent.published_version_id===workflow.published_version_id?intent.inputs:undefined;
  const form=describeRunForm(workflow.published_run_interface);
  const rejection=recovery.editRejected?.rejection;
  return {workflow,form,values:initialValues(form,recovery.editRejected?.inputs??original),locked:original!==undefined,
    admissible:Boolean(workflow.state==='active'&&workflow.manual_admission_allowed===true&&workflow.published_version_id&&workflow.published_run_interface&&!form.unavailableReason&&!heldSession(workflow)&&intent?.state!=='rejected'&&
      !(intent?.state==='unknown'&&(intent.published_version_id!==workflow.published_version_id||workflow.run_recovery||intent.run_id))),
    invalidField:rejection?.field,message:rejection?((rejection.field?rejection.field+': ':'')+rejection.code.replaceAll('_',' ').replace(/^./,c=>c.toUpperCase())):recovery.message??''};
}
export async function readAdmission(storage:IntentStorage,call:OwnerCall,id:string,current=()=>true,resolveSuperseded=false):Promise<Admission|undefined>{
  const workflow=await call<WorkflowDetails>('/workflow',workflowReadBody(storage,id));
  // Stale reads must not mutate recovery storage or replace a newer selection.
  if(!current())return;
  if(workflow.workflow_id!==id)throw Error('workflow_status_mismatch');
  const intent=storedRunIntent(storage,id);
  if(intent?.run_id&&workflow.run_recovery&&intent.run_id!==workflow.run_recovery.run_id)throw Error('run_receipt_mismatch');
  return admissionView(storage,workflow,resolveSuperseded);
}
export function entryMode(storage:IntentStorage,a:Admission):'operation'|'parameters'|'direct'{
  const w=a.workflow,intent=storedRunIntent(storage,w.workflow_id);
  if(heldSession(w)||needsRunRecovery(intent))return 'operation';
  if(!a.admissible||w.is_singleton_session||a.form.fields.length)return 'parameters';
  return 'direct';
}
export async function submitAdmission(storage:IntentStorage,call:OwnerCall,a:Admission,inputs:RunInputs):Promise<RunSubmissionOutcome>{
  if(!a.admissible||heldSession(a.workflow))return {message:a.form.unavailableReason||'This workflow is not available for a new Run.'};
  return submitRunIntent(storage,call,a.workflow,inputs);
}
