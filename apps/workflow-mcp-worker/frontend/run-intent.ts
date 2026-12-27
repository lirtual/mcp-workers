import {OwnerApiError,type OwnerCall} from './owner-api.ts';
import type {RunInputs,PublishedInterface} from './run-form.ts';

export interface IntentStorage{getItem(key:string):string|null;setItem(key:string,value:string):void;removeItem(key:string):void}
export interface RunIntent{
  key:string;published_version_id:string;state:'unknown'|'accepted'|'rejected';
  inputs?:RunInputs;run_id?:string;recorded_outcome?:string;awaiting_status?:true;
  rejection?:{code:string;field?:string};
}
export interface RunReceipt{run_id:string;start_state?:string;recorded_outcome?:string}
export interface RunSelection{
  workflow_id:string;published_version_id?:string|null;
  published_run_interface?:PublishedInterface|null;
  run_recovery?:RunReceipt|null;
}
export const newId=()=>crypto.randomUUID().replaceAll('-','');
export const runKey=(workflowId:string)=>'workflow-owner-run:'+workflowId;
export function readStored<T>(storage:IntentStorage,key:string):T|undefined{
  try{return JSON.parse(storage.getItem(key)||'null')??undefined;}catch{return undefined;}
}
export const storedRunIntent=(storage:IntentStorage,workflowId:string)=>readStored<RunIntent>(storage,runKey(workflowId));
const save=(storage:IntentStorage,id:string,intent:RunIntent)=>storage.setItem(runKey(id),JSON.stringify(intent));
export const needsRunRecovery=(intent?:RunIntent)=>intent?.awaiting_status===true||intent?.state==='unknown'||intent?.state==='rejected';
export function confirmRunStatus(storage:IntentStorage,workflowId:string,receipt:RunReceipt){
  const intent=storedRunIntent(storage,workflowId);
  if(!intent?.awaiting_status||intent.run_id!==receipt.run_id||
    receipt.start_state==='start_unknown'||!['queued','running','waiting','starting','succeeded','failed','cancelled'].includes(receipt.recorded_outcome??''))return;
  const {awaiting_status:_,...confirmed}=intent;
  save(storage,workflowId,{...confirmed,state:'accepted',recorded_outcome:receipt.recorded_outcome});
}
export function workflowReadBody(storage:IntentStorage,workflowId:string):Record<string,unknown>{
  const intent=storedRunIntent(storage,workflowId);
  return {workflow_id:workflowId,...(intent&&needsRunRecovery(intent)?{idempotency_key:intent.key}:{})};
}
/** Only an exact authoritative receipt or explicit absent read may resolve an intent. */
export function reconcileRun(storage:IntentStorage,workflow:RunSelection,resolveSuperseded=false):{editRejected?:RunIntent;message?:string}{
  const id=workflow.workflow_id,intent=storedRunIntent(storage,id),receipt=workflow.run_recovery;
  if(intent?.awaiting_status&&(!receipt||receipt.run_id!==intent.run_id||receipt.start_state==='start_unknown'||
    !['succeeded','failed','cancelled'].includes(receipt.recorded_outcome??'')))
    return {message:'Check the original Run before starting another.'};
  if(receipt&&intent){
    if(intent.run_id&&intent.run_id!==receipt.run_id)return {message:'Run receipt does not match the original Run. Check its actual state.'};
    const terminal=['succeeded','failed','indeterminate','cancelled'].includes(receipt.recorded_outcome??'');
    const unresolved=receipt.start_state==='start_unknown'||receipt.recorded_outcome==='indeterminate';
    if(terminal&&!unresolved)storage.removeItem(runKey(id));
    else{
      const {inputs:_,...remaining}=intent;
      save(storage,id,{...remaining,run_id:receipt.run_id,state:unresolved?'unknown':'accepted',recorded_outcome:receipt.recorded_outcome});
    }
  }else if(receipt===null&&intent&&!intent.run_id){
    const superseded=Boolean(workflow.published_version_id&&intent.published_version_id!==workflow.published_version_id);
    if(intent.state==='rejected'||resolveSuperseded&&intent.state==='unknown'&&superseded){
      storage.removeItem(runKey(id));
      if(intent.rejection&&intent.inputs&&!superseded)return {editRejected:intent};
      return {message:'Original admission was not recorded. Review the current Published Version before starting another Run.'};
    }
  }
  return storedRunIntent(storage,id)?.state==='unknown'?
    {message:'Run outcome unknown. Refresh to check the original Run; its intent is retained.'}:{};
}
export interface RunSubmission{run_id?:string;status?:string}
export interface RunSubmissionOutcome{intent?:RunIntent;result?:RunSubmission;message:string}
export async function submitRunIntent(storage:IntentStorage,call:OwnerCall,workflow:RunSelection,inputs:RunInputs,idFactory=newId):Promise<RunSubmissionOutcome>{
  const id=workflow.workflow_id,version=workflow.published_version_id;
  if(!version)return {message:'This workflow is not published.'};
  let intent=storedRunIntent(storage,id);
  if(intent?.awaiting_status||intent?.state==='unknown'&&intent.run_id)return {intent,message:'Check the original Run before starting another.'};
  if(intent?.state==='rejected')return {intent,message:'The prior admission was rejected; refresh to verify its Run receipt before starting another.'};
  if(intent?.state==='unknown'&&intent.published_version_id!==version)return {intent,message:'The original Run is unresolved against an earlier Published Version. Check its receipt before starting another.'};
  if(!intent||intent.state==='accepted')intent={key:idFactory(),published_version_id:version,state:'unknown',inputs};
  else if(!intent.inputs)intent={...intent,inputs};
  // Persist before the first network effect. Reuse the original key, version and inputs.
  save(storage,id,intent);
  try{
    const result=await call<RunSubmission>('/run',{workflow_id:id,inputs:intent.inputs??inputs,idempotency_key:intent.key,expected_published_version_id:intent.published_version_id});
    if(result.status==='existing_session'&&result.run_id){
      storage.removeItem(runKey(id));
      return {result,intent:{...intent,run_id:result.run_id,state:'accepted'},message:'Existing fixed Ubuntu Session reused.'};
    }
    if(result.run_id){
      const {inputs:_,...remaining}=intent;
      intent={...remaining,run_id:result.run_id,state:result.status==='start_unknown'?'unknown':'accepted',awaiting_status:true};
      save(storage,id,intent);
    }
    return {result,intent,message:result.status==='start_unknown'?'Run outcome is unknown. The same intent is retained.':result.run_id?'':'Run result may be unknown. Refresh before retrying; the original intent is retained.'};
  }catch(e){
    if(e instanceof OwnerApiError&&e.status===422&&workflow.published_run_interface?.undeclared_input_policy==='reject'){
      intent={...intent,state:'rejected',rejection:{code:e.code,field:e.field}};save(storage,id,intent);
      return {intent,message:'Input rejected. Checking the original admission before editing.'};
    }
    if(e instanceof OwnerApiError&&e.status===409&&e.code==='manual_trigger_required'){
      intent={...intent,state:'rejected'};save(storage,id,intent);
      return {intent,message:'This Published Version does not allow manual runs. Checking the original Run receipt.'};
    }
    if(e instanceof OwnerApiError&&e.code==='published_version_changed'){
      intent={...intent,state:'rejected'};save(storage,id,intent);
      return {intent,message:'The Published Version changed. Checking whether the original intent created a Run before allowing another.'};
    }
    return {intent,message:'Run result may be unknown. Refresh before retrying; the original intent is retained. '+(e instanceof Error?e.message:'')};
  }
}
