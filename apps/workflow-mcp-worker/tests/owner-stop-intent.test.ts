import test from 'node:test';
import assert from 'node:assert/strict';
import {exactSessionIdentity,stopTarget,executeStop,storedStopIntent,type SessionAttempt,type StopTarget} from '../frontend/stop-intent.ts';
import type {OwnerCall} from '../frontend/owner-api.ts';
import type {IntentStorage} from '../frontend/run-intent.ts';
const storage=():IntentStorage=>{
 const m=new Map<string,string>();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>{m.set(k,v)},removeItem:k=>{m.delete(k)}};
};
const session:SessionAttempt={run_id:'r',step_id:'s',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1};
const target:StopTarget={attempt_id:'a',github_run_id:42,github_run_attempt:1,device_id:'d'};
test('normal Stop requires the exact current physical Session, Run, device and visible observation',()=>{
 const input={fixedUbuntu:true,session,device:{device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}},expectedIdentity:exactSessionIdentity('r',session),selectedRunId:'r',visibleRun:{run_id:'r',status:'succeeded',sessions:[session]}};
 assert.deepEqual(stopTarget(input),target);
 for(const changes of [
  {fixedUbuntu:false},{expectedIdentity:'stale'},{selectedRunId:'other'},
  {device:{...input.device,match_count:2}},{device:{...input.device,status:'offline'}},
  {visibleRun:{run_id:'r',sessions:[{...session,github_run_attempt:2}]}},
  {visibleRun:{run_id:'r',sessions:[{...session,recorded_state:'terminated'}]}},
  {visibleRun:{run_id:'r',status:'unknown',sessions:[session]}},
 ])assert.equal(stopTarget({...input,...changes}),undefined);
});
test('lost Stop response preserves request and operation; refresh reconciles without a second stop',async()=>{
 const s=storage(),calls:Record<string,unknown>[]=[];
 const call=(async(path,body)=>{
  assert.equal(path,'/session-command');calls.push(body!);
  if(calls.length===1)throw Error('lost acknowledgment');
  if(body?.action==='operation-status')return {status:'completed',operation_id:'web-op',session_id:'shell'};
  return {status:'completed',eof:true,text:JSON.stringify({request_id:'req',state:'stopping'})};
 }) as OwnerCall;
 const ids=['req','op'];
 await executeStop(s,call,session,target,'request-stop',()=>ids.shift()!);
 assert.equal(storedStopIntent(s,session)?.state,'unknown');
 await executeStop(s,call,session,target,'request-stop',()=>{throw Error('unexpected new operation')});
 assert.deepEqual(calls[0],{action:'request-stop',request_id:'req',operation_id:'web-op',...target});
 assert.deepEqual(calls[1],{action:'operation-status',operation_id:'web-op',...target});
 assert.equal(storedStopIntent(s,session)?.state,'stopping');
});
test('pending Stop check retains request ID, blocked Stop permits a fresh explicit intent',async()=>{
 const s=storage(),calls:Record<string,unknown>[]=[];
 let receiptState='pending';
 const call=(async(_path,body)=>{
  calls.push(body!);
  if(body?.action==='read-output'){
   const preceding=calls[calls.length-2]!;
   return {status:'completed',eof:true,text:JSON.stringify({request_id:preceding.request_id,state:receiptState})};
  }
  return {status:'completed',session_id:'shell'};
 }) as OwnerCall;
 const ids=['req1','op1','op2','req2','op3'];
 const id=()=>ids.shift()!;
 await executeStop(s,call,session,target,'request-stop',id);
 receiptState='blocked';
 await executeStop(s,call,session,target,'request-stop',id);
 assert.deepEqual(calls[2],{action:'stop-status',request_id:'req1',operation_id:'web-op2',...target});
 receiptState='stopped';
 const r=await executeStop(s,call,session,target,'request-stop',id);
 assert.deepEqual(calls[4],{action:'request-stop',request_id:'req2',operation_id:'web-op3',...target});
 assert.equal(r.receiptState,'stopped');assert.match(r.message,/Physical termination is shown only after verified status/);
 assert.equal(storedStopIntent(s,session)?.state,'stopped');
 const after=await executeStop(s,call,session,target,'request-stop',()=>{throw Error('must not redispatch')});
 assert.equal(after.receiptState,'stopped');assert.equal(calls.length,6);
});
test('a mismatched or incomplete operation receipt never clears the original intent',async()=>{
 for(const output of [
  {status:'completed',eof:true,text:JSON.stringify({request_id:'other',state:'stopped'})},
  {status:'completed',eof:false,text:JSON.stringify({request_id:'req',state:'stopped'})},
 ]){
  const s=storage(),ids=['req','op'];
  const call=(async(_path,body)=>body?.action==='read-output'?output:{status:'completed',session_id:'shell'}) as OwnerCall;
  const r=await executeStop(s,call,session,target,'request-stop',()=>ids.shift()!);
  assert.equal(r.receiptState,'unknown');assert.equal(storedStopIntent(s,session)?.operation_id,'web-op');
 }
});
