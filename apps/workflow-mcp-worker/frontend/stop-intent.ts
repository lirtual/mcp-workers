import type {OwnerCall} from './owner-api.ts';
import {newId,readStored,type IntentStorage} from './run-intent.ts';

export interface SessionAttempt {
  run_id?:string;step_id:string;recorded_state:string;session_mode?:string;
  private_hostname?:string|null;device?:SessionDevice;
  attempt_id?:string|null;github_run_id?:number|null;github_run_attempt?:number|null;
}
export interface SessionDevice {device_id?:string;status?:string;match_count?:number;capability_hints?:{shell?:string}}
export interface StopTarget {attempt_id:string;github_run_id:number;github_run_attempt:number;device_id:string}
export interface StopIntent{
  request_id:string;operation_id:string;action:'request-stop'|'stop-status';
  state:'unknown'|'pending'|'checking'|'blocked'|'stopping'|'stopped';
}
export const stopKey=(s:SessionAttempt)=>'workflow-owner-stop:'+s.attempt_id+':'+s.github_run_id+':'+s.github_run_attempt;
export function exactSessionIdentity(runId:string,s:SessionAttempt):string{
  return JSON.stringify([runId,s.step_id,s.attempt_id??null,s.github_run_id??null,s.github_run_attempt??null]);
}
export function storedStopIntent(storage:IntentStorage,s:SessionAttempt):StopIntent|undefined{
  if(!s.attempt_id||!s.github_run_id||!s.github_run_attempt)return;
  const key=stopKey(s),intent=readStored<StopIntent>(storage,key);
  if(intent&&!intent.state){intent.state='unknown';storage.setItem(key,JSON.stringify(intent));}
  return intent;
}
export function stopTarget(input:{
  fixedUbuntu:boolean;session?:SessionAttempt|null;device?:SessionDevice|null;
  expectedIdentity:string;selectedRunId:string;visibleRun?:{run_id:string;status?:string;start_state?:string;sessions?:SessionAttempt[]}|null;
}):StopTarget|undefined{
  const {session:s,device:d,visibleRun:r}=input;
  if(!input.fixedUbuntu||!s||s.recorded_state==='terminated'||!s.attempt_id||!s.github_run_id||!s.github_run_attempt||
    d?.match_count!==1||d.status!=='online'||d.capability_hints?.shell!=='reported_enabled'||!d.device_id||!s.run_id)return;
  const identity=exactSessionIdentity(s.run_id,s);
  if(input.expectedIdentity!==identity||r?.run_id!==input.selectedRunId||r.run_id!==s.run_id||['unknown','start_unknown'].includes(r.status??'')||r.start_state==='start_unknown'||
    !r.sessions?.some(a=>a.recorded_state!=='terminated'&&exactSessionIdentity(r.run_id,a)===identity))return;
  return {attempt_id:s.attempt_id,github_run_id:s.github_run_id,github_run_attempt:s.github_run_attempt,device_id:d.device_id};
}
interface CommandResult {operation_id?:string;status?:string;session_id?:string;receipt?:{session_id?:string}}
interface CommandOutput {status?:string;eof?:boolean;text?:string}
export interface StopOutcome{message:string;receiptState?:StopIntent['state'];intent?:StopIntent}
export async function executeStop(storage:IntentStorage,call:OwnerCall,s:SessionAttempt,target:StopTarget,
  action:'request-stop'|'stop-status'|'operation-status',idFactory=newId):Promise<StopOutcome>{
  const key=stopKey(s);
  let intent=storedStopIntent(storage,s);
  const save=(value:StopIntent)=>storage.setItem(key,JSON.stringify(value));
  if(intent?.state==='stopped')return {intent,receiptState:'stopped',message:'Stop was requested; refresh to confirm physical termination.'};
  // An unknown command must first reconcile its original operation ID, even after refresh.
  const reconcile=action==='operation-status'||action==='request-stop'&&intent?.state==='unknown';
  if(reconcile){
    if(!intent)return {message:'No original stop request is recorded.'};
  }else if(action==='stop-status'||action==='request-stop'&&intent&&['pending','checking','stopping'].includes(intent.state)){
    if(!intent)return {message:'No original stop request is recorded.'};
    intent={request_id:intent.request_id,operation_id:'web-'+idFactory(),action:'stop-status',state:'unknown'};
  }else if(!intent||intent.state==='blocked'){
    intent={request_id:idFactory(),operation_id:'web-'+idFactory(),action:'request-stop',state:'unknown'};
  }
  if(!intent)return {message:'No original stop request is recorded.'};
  intent={...intent,state:'unknown'};
  save(intent);
  const unknown=(message:string):StopOutcome=>({intent,receiptState:'unknown',message});
  try{
    const result=await call<CommandResult>('/session-command',reconcile?
      {action:'operation-status',operation_id:intent.operation_id,...target}:
      {action:intent.action,request_id:intent.request_id,operation_id:intent.operation_id,...target});
    if(result.operation_id!==undefined&&result.operation_id!==intent.operation_id)throw Error('stop_operation_mismatch');
    if(result.status==='running'||result.status==='admitted')return unknown('Stop command is still running. Check its result later.');
    if(!['completed','failed'].includes(result.status??''))return unknown('Stop outcome is unknown. Keep the original request and check again.');
    const sessionId=result.session_id||result.receipt?.session_id;
    if(!sessionId)return unknown('Stop command finished without a readable receipt.');
    const output=await call<CommandOutput>('/session-command',{action:'read-output',operation_id:intent.operation_id,session_id:sessionId,...target});
    if(!['completed','failed'].includes(output.status??'')||output.eof!==true)throw Error('stop_output_unavailable');
    const receipt=JSON.parse(String(output.text||''));
    if(receipt.request_id!==intent.request_id||!['pending','checking','blocked','stopping','stopped','unknown'].includes(receipt.state))throw Error('stop_receipt_unverified');
    const state=receipt.state as StopIntent['state'];
    intent={...intent,state};save(intent);
    // A stopped command receipt is not proof of physical termination.
    return {receiptState:state,intent,message:'Normal stop: '+state+(receipt.reason?' · '+receipt.reason:'')+'. Physical termination is shown only after verified status.'};
  }catch(e){return unknown('Stop result is unknown. The same operation ID is retained for reconciliation. '+(e instanceof Error?e.message:String(e)));}
}
