import test from 'node:test';
import assert from 'node:assert/strict';
import {PortalController} from '../frontend/portal-controller.ts';
import {sessionIdentity,type InventorySnapshot} from '../frontend/inventory.ts';
import type {OwnerCall} from '../frontend/owner-api.ts';
import {storedRunIntent,type IntentStorage} from '../frontend/run-intent.ts';
import {storedStopIntent} from '../frontend/stop-intent.ts';
const storage=():IntentStorage=>{
 const map=new Map<string,string>();
 return {getItem:k=>map.get(k)??null,setItem:(k,v)=>{map.set(k,v)},removeItem:k=>{map.delete(k)}};
};
const normal={workflow_id:'w',name:'Report',state:'active',published_version_id:'v',published_run_interface:{inputs:{}},active_runs:[],session_runs:[]};
const inventory=(w=normal):InventorySnapshot=>({workflows:[w],active_runs:[],active_sessions:[]});
const deferred=<T>()=>{let resolve!:(v:T)=>void;const promise=new Promise<T>(r=>{resolve=r});return {promise,resolve};};
test('stale inventory response cannot overwrite the newest search',async t=>{
 const first=deferred<InventorySnapshot>(),second=deferred<InventorySnapshot>();let count=0;
 const call=(async(_path,body)=>{count++;return body?.query==='new'?second.promise:first.promise;}) as OwnerCall;
 const c=new PortalController(call,storage());t.after(()=>c.dispose());
 const pending=c.search();c.query('new');const latest=c.search();
 second.resolve(inventory({...normal,name:'New'}));await latest;
 first.resolve(inventory({...normal,name:'Old'}));await pending;
 assert.equal(count,2);assert.equal(c.getSnapshot().rows[0]?.workflow.name,'New');assert.equal(c.getSnapshot().busy,false);
});
test('no-parameter task executes directly with one intent and no dialog',async t=>{
 const s=storage(),run=deferred<{run_id:string;status:string}>(),calls:string[]=[];
 const call=(async(path,body)=>{
  calls.push(path);
  if(path==='/inventory')return inventory();
  if(path==='/workflow')return normal;
  if(path==='/run'){assert.equal(body?.expected_published_version_id,'v');assert.deepEqual(body?.inputs,{});return run.promise;}
  if(path==='/status')return {run_id:'r',status:'succeeded',steps:[]};
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();
 const selected=c.select(c.getSnapshot().rows[0]!.control);
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(c.getSnapshot().mode,'');assert.equal(c.getSnapshot().pendingWorkflowId,'w');assert.equal(c.getSnapshot().message,'');
 assert.equal(storedRunIntent(s,'w')?.state,'unknown');
 await c.select({workflowId:'w',mode:'start'});
 run.resolve({run_id:'r',status:'queued'});await selected;
 assert.equal(calls.filter(p=>p==='/run').length,1);assert.equal(c.getSnapshot().mode,'');assert.equal(c.getSnapshot().pendingWorkflowId,undefined);
 assert.equal(storedRunIntent(s,'w')?.run_id,'r');
});
test('a stopped command receipt is not physical termination; reload retains it until exact status',async t=>{
 const s=storage(),commands:string[]=[];
 const held={workflow_id:'ubuntu',name:'Ubuntu',run_id:'r',slot:1,step_id:'step',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1,deadline_at:Date.now()+3600000};
 const w={...normal,workflow_id:'ubuntu',name:'Ubuntu',is_singleton_session:true,is_fixed_ubuntu:true};
 const device={device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}};
 let terminated=false,requestId:string|undefined;
 const call=(async(path,body)=>{
  if(path==='/inventory')return {workflows:[w],active_runs:[],active_sessions:terminated?[]:[held]};
  if(path==='/workflow')return {...w,session_runs:terminated?[]:[{run_id:'r',sessions:[held]}],ubuntu_state:{session:terminated?null:held,device}};
  if(path==='/status')return {run_id:'r',status:'succeeded',sessions:[{...held,recorded_state:terminated?'terminated':'ready'}],steps:[]};
  if(path==='/session-command'){
   const action=String(body?.action);commands.push(action);
   if(action==='request-stop'){requestId=String(body?.request_id);return {status:'completed',session_id:'command',operation_id:body?.operation_id};}
   if(action==='read-output')return {status:'completed',eof:true,text:JSON.stringify({request_id:requestId,state:'stopped'})};
  }
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();
 await c.select(c.getSnapshot().rows[0]!.control);
 assert.deepEqual(commands,['request-stop','read-output']);assert.equal(storedStopIntent(s,held)?.state,'stopped');
 assert.equal(c.getSnapshot().rows[0]?.control.mode,'operation');assert.notEqual(c.getSnapshot().message,'Session terminated.');
 c.dispose();
 const refreshed=new PortalController(call,s);t.after(()=>refreshed.dispose());await refreshed.search();
 assert.equal(refreshed.getSnapshot().rows[0]?.control.mode,'operation');
 await refreshed.select(refreshed.getSnapshot().rows[0]!.control);
 terminated=true;
 await refreshed.stop(sessionIdentity('r',held),true);
 assert.deepEqual(commands,['request-stop','read-output']);
 assert.equal(storedStopIntent(s,held),undefined);
 assert.equal(refreshed.getSnapshot().rows[0]?.control.mode,'start');
 assert.equal(refreshed.getSnapshot().message,'Session terminated.');
});
test('an unavailable Run receipt and failed workflow read retain a locked parameter form and the same admission key',async t=>{
 for(const failRefresh of [false,true]){
  const s=storage(),requests:Record<string,unknown>[]=[];
  const w={...normal,published_run_interface:{inputs:{duration_minutes:{type:'integer',default:300,minimum:1,maximum:300}}}};
  const call=(async(path,body)=>{
   if(path==='/inventory')return inventory(w);
   if(path==='/workflow'){if(failRefresh&&requests.length)throw Error('read failed');return {...w,...(body?.idempotency_key?{run_recovery:null}:{})};}
   if(path==='/run'){requests.push(body!);throw Error('lost');}throw Error(path);
  }) as OwnerCall;
  const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();await c.select(c.getSnapshot().rows[0]!.control);
  c.field('duration_minutes','17');await c.submit({duration_minutes:17});
  assert.equal(c.getSnapshot().mode,'parameters');assert.equal(c.getSnapshot().admission?.locked,true);
  assert.equal(c.getSnapshot().admission?.values.duration_minutes?.text,'17');
  c.field('duration_minutes','99');assert.equal(c.getSnapshot().admission?.values.duration_minutes?.text,'17');
  await c.submit({duration_minutes:99});
  assert.deepEqual(requests[1],requests[0]);
  assert.deepEqual(requests[0]?.inputs,{duration_minutes:17});
  c.dispose();
 }
});
test('a new held singleton discovered by inventory refresh invalidates a parameter dialog',async t=>{
 const s=storage(),w={...normal,is_singleton_session:true,published_run_interface:{inputs:{duration_minutes:{type:'integer',default:300}}}};
 const held={workflow_id:w.workflow_id,name:w.name,run_id:'r',slot:1,step_id:'s',recorded_state:'ready',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 let external=false,mutations=0;
 const call=(async(path)=>{
  if(path==='/inventory')return {...inventory(w),active_sessions:external?[held]:[]};
  if(path==='/workflow')return {...w,session_runs:external?[{run_id:'r',sessions:[held]}]:[]};
  if(path==='/run')mutations++;throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().mode,'parameters');external=true;await c.search();
 assert.equal(c.getSnapshot().mode,'');assert.equal(c.getSnapshot().admission?.admissible,false);
 await c.submit({duration_minutes:300});assert.equal(mutations,0);assert.equal(c.getSnapshot().rows[0]?.control.mode,'stop');
});
test('normal Stop is direct and a stale switch cannot stop a replacement Session',async t=>{
 const s=storage(),commands:Record<string,unknown>[]=[];
 const w={...normal,is_singleton_session:true,is_fixed_ubuntu:true};
 const held={workflow_id:w.workflow_id,name:w.name,run_id:'r',slot:1,step_id:'s',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const replacement={...held,run_id:'r2',attempt_id:'a2',github_run_id:43};
 let current=held;
 const call=(async(path,body)=>{
  if(path==='/inventory')return {...inventory(w),active_sessions:[current]};
  if(path==='/workflow')return {...w,session_runs:[{run_id:current.run_id,sessions:[current]}],ubuntu_state:{session:current,device:{device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}}}};
  if(path==='/status')return {run_id:body?.run_id,status:'succeeded',sessions:[body?.run_id==='r'?held:replacement]};
  if(path==='/session-command'){commands.push(body!);return {status:'running',operation_id:body?.operation_id};}
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();
 const old=c.getSnapshot().rows[0]!.control;current=replacement;
 await c.select(old);assert.equal(commands.length,0);assert.equal(c.getSnapshot().mode,'operation');
 c.close();await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().mode,'');assert.equal(commands.length,1);assert.equal(commands[0]?.attempt_id,'a2');
 assert.equal(c.getSnapshot().rows[0]?.control.mode,'operation');assert.equal(c.getSnapshot().rows[0]?.unknown,true);
});
