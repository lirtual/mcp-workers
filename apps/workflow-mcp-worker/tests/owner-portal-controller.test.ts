import test from 'node:test';
import assert from 'node:assert/strict';
import {PortalController} from '../frontend/portal-controller.ts';
import {sessionIdentity,slotPresentation,type InventorySnapshot,type WorkflowSummary} from '../frontend/inventory.ts';
import {OwnerApiError,type OwnerCall} from '../frontend/owner-api.ts';
import {storedRunIntent,type IntentStorage} from '../frontend/run-intent.ts';
import {storedStopIntent} from '../frontend/stop-intent.ts';
const storage=():IntentStorage=>{
 const map=new Map<string,string>();
 return {getItem:k=>map.get(k)??null,setItem:(k,v)=>{map.set(k,v)},removeItem:k=>{map.delete(k)}};
};
const normal={workflow_id:'w',name:'Report',state:'active',published_version_id:'v',manual_admission_allowed:true,published_run_interface:{inputs:{}},active_runs:[],session_runs:[]};
const inventory=(w:WorkflowSummary=normal):InventorySnapshot=>({workflows:[w],active_runs:[],active_sessions:[]});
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
test('a known Run is checked by exact ID when its workflow refresh fails',async t=>{
 for(const confirmed of [true,false]){
  const s=storage(),statusIds:unknown[]=[];
  let admissions=0,inventoryReads=0;
  const call=(async(path,body)=>{
   if(path==='/inventory'){inventoryReads++;return inventory();}
   if(path==='/workflow'){if(admissions)throw Error('workflow read failed');return normal;}
   if(path==='/run'){admissions++;return {run_id:'original',status:'queued'};}
   if(path==='/status'){
    statusIds.push(body?.run_id);
    return confirmed?{run_id:'original',status:'failed',error_code:'task_failed',steps:[]}:
      {run_id:'other-run',status:'succeeded',steps:[]};
   }
   throw Error(path);
  }) as OwnerCall;
  const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();
  await c.select(c.getSnapshot().rows[0]!.control);
  assert.equal(admissions,1);
  assert.ok(inventoryReads>1,'the workflow read failure does not prevent reading inventory');
  assert.deepEqual(statusIds,['original']);
  assert.equal(storedRunIntent(s,'w')?.run_id,'original');
  assert.equal(c.getSnapshot().selectedRunId,'original');
  assert.equal(c.getSnapshot().run?.status,confirmed?'failed':undefined);
  if(!confirmed)assert.match(c.getSnapshot().message,/Run details unavailable.*run_status_mismatch/);
  assert.equal(c.getSnapshot().mode,'operation');
  c.dispose();
 }
});
test('a known Run remains the only target after an unreadable status, close and reload',async t=>{
 const s=storage(),statusIds:unknown[]=[],keys:unknown[]=[];
 let details=false,secondStatus=false;
 const call=(async(path,body)=>{
  if(path==='/inventory')return inventory();
  if(path==='/workflow'){if(keys.length&&!details)throw Error('workflow read failed');return normal;}
  if(path==='/run'){keys.push(body?.idempotency_key);return {run_id:'original',status:'queued'};}
  if(path==='/status'){
   statusIds.push(body?.run_id);
   if(statusIds.length===1)throw Error('status read failed');
   if(!secondStatus)return {run_id:'different',status:'succeeded',steps:[]};
   return {run_id:'original',status:'failed',steps:[]};
  }
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,s);t.after(()=>c.dispose());await c.search();
 await c.select(c.getSnapshot().rows[0]!.control);
 await c.check();
 assert.deepEqual(statusIds,['original','original']);
 c.close();
 assert.equal(c.getSnapshot().rows[0]?.control.mode,'operation');
 c.dispose();
 const reloaded=new PortalController(call,s);t.after(()=>reloaded.dispose());await reloaded.search();
 assert.equal(reloaded.getSnapshot().rows[0]?.control.mode,'operation');
 await reloaded.select(reloaded.getSnapshot().rows[0]!.control);
 assert.deepEqual(statusIds,['original','original','original']);
 assert.equal(reloaded.getSnapshot().run,null);
 details=true;
 await reloaded.check();
 assert.equal(reloaded.getSnapshot().rows[0]?.control.mode,'operation');
 assert.equal(storedRunIntent(s,'w')?.key,keys[0]);
 secondStatus=true;details=false;
 await reloaded.check();
 assert.deepEqual(statusIds,new Array(5).fill('original'));
 assert.equal(reloaded.getSnapshot().run?.status,'failed');
 assert.equal(reloaded.getSnapshot().rows[0]?.control.mode,'start');
 await reloaded.check();
 assert.deepEqual(statusIds,new Array(6).fill('original'),'Check still reads the already-observed Run when workflow details stay unavailable');
 assert.equal(keys.length,1);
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
 assert.equal(refreshed.getSnapshot().message,'');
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

test('hidden during explicit inventory read never leaves the controls permanently busy',async t=>{
 const first=deferred<InventorySnapshot>();let count=0;
 const c=new PortalController((async()=>{count++;return first.promise;}) as OwnerCall,storage());t.after(()=>c.dispose());
 const loading=c.search();c.visibilityChanged(true);first.resolve(inventory());await loading;
 assert.equal(c.getSnapshot().busy,false);assert.equal(c.getSnapshot().rows.length,1);
 c.visibilityChanged(false);assert.equal(count,1);
});

test('initial read error is retryable; the latest failed search cannot be replaced by a stale success',async t=>{
 const old=deferred<InventorySnapshot>();let fail=true;
 const call=(async(_path,body)=>{
  if(body?.query==='old')return old.promise;
  if(fail)throw Error('offline');
  return inventory();
 }) as OwnerCall;
 const c=new PortalController(call,storage());t.after(()=>c.dispose());
 await c.search();assert.equal(c.getSnapshot().inventoryUnavailable,true);assert.match(c.getSnapshot().status,/offline/);
 fail=false;await c.search();assert.equal(c.getSnapshot().inventoryUnavailable,false);assert.equal(c.getSnapshot().status,'');
 c.query('old');const pending=c.search();fail=true;c.query('new');await c.search();
 old.resolve(inventory({...normal,name:'stale'}));await pending;
 assert.equal(c.getSnapshot().inventoryUnavailable,true);assert.equal(c.getSnapshot().busy,false);
 assert.equal(c.getSnapshot().rows[0]?.workflow.name,normal.name);
});

test('search debounce, close while reading and operation exclusion',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const old=deferred<InventorySnapshot>(),calls:Record<string,unknown>[]=[];
 const c=new PortalController((async(path,body)=>{assert.equal(path,'/inventory');calls.push(body??{});return body?.query?old.promise:inventory();}) as OwnerCall,storage());
 t.after(()=>c.dispose());await c.search();
 c.openSearch();c.query('o');c.query('old');assert.equal(c.getSnapshot().searching,true);
 t.mock.timers.tick(249);assert.equal(calls.length,1);
 t.mock.timers.tick(1);await Promise.resolve();assert.deepEqual(calls.at(-1),{query:'old'});
 await c.select(c.getSnapshot().rows[0]!.control);assert.equal(calls.length,2);
 c.closeSearch();await new Promise(resolve=>setImmediate(resolve));
 old.resolve(inventory({...normal,name:'stale'}));await new Promise(resolve=>setImmediate(resolve));
 assert.equal(c.getSnapshot().query,'');assert.equal(c.getSnapshot().searching,false);
 assert.equal(c.getSnapshot().busy,false);assert.equal(c.getSnapshot().rows[0]?.workflow.name,'Report');
 assert.deepEqual(calls,[{},{query:'old'},{}]);
});

test('Cron refreshes once at its local deadline, and when a hidden page returns; paused Cron does not wake',async t=>{
 const now=Date.now();t.mock.timers.enable({apis:['setTimeout','Date'],now});
 const w={...normal,trigger_types:['cron'],next_cron_at:now+60000};
 let next=w.next_cron_at,reads=0,paused=false;
 const c=new PortalController((async()=>{reads++;return inventory({...w,state:paused?'paused':'active',next_cron_at:next});}) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();next+=60000;t.mock.timers.tick(61000);await new Promise(r=>setImmediate(r));assert.equal(reads,2);
 c.visibilityChanged(true);t.mock.timers.tick(60000);assert.equal(reads,2);
 next+=60000;c.visibilityChanged(false);await new Promise(r=>setImmediate(r));assert.equal(reads,3);
 paused=true;await c.search();t.mock.timers.tick(60000);await new Promise(r=>setImmediate(r));assert.equal(reads,4);
});

test('a visible Ready slot marks its scheduled end locally without reading the API again',async t=>{
 const now=Date.now(),deadline=now+8*60000;
 t.mock.timers.enable({apis:['setTimeout','Date'],now});
 const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'s',recorded_state:'ready',deadline_at:deadline};
 let reads=0;
 const c=new PortalController((async(path)=>{
  assert.equal(path,'/inventory');reads++;return {...inventory(),active_sessions:[held]};
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 const label=()=>slotPresentation(held,c.getSnapshot().now).status;
 await c.search();
 t.mock.timers.tick(deadline-now-1);assert.equal(label(),'Ready, under 10 minutes left');
 t.mock.timers.tick(1);assert.equal(label(),'Ready, past scheduled end');
 assert.equal(reads,1);
});

test('bounded live observation does not renew or show permanent loading after status failure',async t=>{
 const now=Date.now();t.mock.timers.enable({apis:['setTimeout','Date'],now});
 const run={workflow_id:'w',name:'Report',run_id:'r',start_state:'started',recorded_outcome:'running'};
 for(const failure of [true,false]){
  let statusReads=0;
  const c=new PortalController((async(path)=>{
    if(path==='/inventory')return {...inventory(),active_runs:[run]};
    if(path==='/status'){statusReads++;if(failure)throw Error('status failed');return {run_id:'r',status:'running',start_state:'started',steps:[]};}
    throw Error(path);
  }) as OwnerCall,storage());
  t.after(()=>c.dispose());await c.search();assert.equal(c.getSnapshot().rows[0]?.pending,true);
  for(let i=0;i<31;i++){t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));}
  assert.equal(statusReads,failure?1:29);assert.equal(c.getSnapshot().rows[0]?.pending,false);
  assert.equal(c.getSnapshot().rows[0]?.unknown,true);
  await c.search();t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));assert.equal(statusReads,failure?1:29);
  c.dispose();
 }
});

test('active Run selection never displays or cancels a previous Run when another status fails',async t=>{
 const w={...normal,active_runs:[{run_id:'r1'},{run_id:'r2'}]};
 let cancels=0;
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {...inventory(w),active_runs:w.active_runs.map(r=>({...r,workflow_id:'w',name:'Report',recorded_outcome:'running'}))};
  if(path==='/workflow')return w;
  if(path==='/status'){if(body?.run_id==='r2')throw Error('unavailable');return {run_id:'r1',status:'running',steps:[{step_id:'s',status:'running'}]};}
  if(path==='/cancel')cancels++;throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();await c.select(c.getSnapshot().rows[0]!.control);assert.equal(c.getSnapshot().mode,'operation');
 await c.selectRun('r1');assert.equal(c.getSnapshot().run?.run_id,'r1');
 await c.selectRun('r2');assert.equal(c.getSnapshot().run,null);assert.match(c.getSnapshot().message,/unavailable/);
 await c.cancel('r1','s');assert.equal(cancels,0);
});

test('normal Stop blocked receipt allows only a new explicit request after status check',async t=>{
 const s=storage(),w={...normal,is_singleton_session:true,is_fixed_ubuntu:true};
 const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'step',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const commands:Record<string,unknown>[]=[];
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {...inventory(w),active_sessions:[held]};
  if(path==='/workflow')return {...w,session_runs:[{run_id:'r',sessions:[held]}],ubuntu_state:{session:held,device:{device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}}}};
  if(path==='/status')return {run_id:'r',status:'succeeded',sessions:[held],steps:[]};
  if(path==='/session-command'){
   commands.push(body!);
   if(body?.action==='read-output')return {status:'completed',eof:true,text:JSON.stringify({request_id:commands.at(-2)?.request_id,state:'blocked',reason:'ssh-busy'})};
   return {status:'completed',session_id:'command',operation_id:body?.operation_id};
  }
  throw Error(path);
 }) as OwnerCall,s);t.after(()=>c.dispose());
 await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().mode,'');assert.equal(c.getSnapshot().rows[0]?.control.mode,'operation');
 assert.equal(storedStopIntent(s,held)?.state,'blocked');
 await c.select(c.getSnapshot().rows[0]!.control);const key=sessionIdentity('r',held);
 await c.stop(key,true);await c.stop(key);
 const operations=commands.filter(x=>x.action!=='read-output');
 assert.deepEqual(operations.map(x=>x.action),['request-stop','stop-status','request-stop']);
 assert.equal(operations[0]?.request_id,operations[1]?.request_id);
 assert.notEqual(operations[0]?.request_id,operations[2]?.request_id);
 assert.equal(new Set(operations.map(x=>x.operation_id)).size,3);
});

test('lost Stop receipt never becomes termination unless the physical identity is exact',async t=>{
 for(const exact of [true,false]){
  const s=storage(),w={...normal,is_singleton_session:true,is_fixed_ubuntu:true};
  const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'step',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1};
  const commands:string[]=[];let requested=false;
  const c=new PortalController((async(path,body)=>{
   if(path==='/inventory')return {...inventory(w),active_sessions:[held]};
   if(path==='/workflow')return {...w,session_runs:requested?[]:[{run_id:'r',sessions:[held]}],ubuntu_state:{session:requested?null:held,device:{device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}}}};
   if(path==='/status')return {run_id:'r',status:'succeeded',sessions:[{...held,recorded_state:requested?'terminated':'ready',attempt_id:requested&&!exact?'other':held.attempt_id}],steps:[]};
   if(path==='/session-command'){commands.push(String(body?.action));requested=true;throw Error('device offline');}
   throw Error(path);
  }) as OwnerCall,s);t.after(()=>c.dispose());
  await c.search();await c.select(c.getSnapshot().rows[0]!.control);
  assert.deepEqual(commands,['request-stop']);assert.equal(storedStopIntent(s,held)?.state,'unknown');
  if(exact)assert.equal(c.getSnapshot().message,'');else assert.match(c.getSnapshot().message,/Stop result is unknown/);
  c.dispose();
 }
});

test('a ready singleton with another active Run can Stop only its exact held temporary Session',async t=>{
 const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'web',recorded_state:'ready',session_mode:'temporary',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const w={...normal,is_singleton_session:true,active_runs:[{run_id:'r'},{run_id:'other'}],session_runs:[{run_id:'r',sessions:[held]}]};
 const cancels:Record<string,unknown>[]=[];
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {...inventory(w),active_runs:w.active_runs.map(r=>({...r,workflow_id:'w',name:'Report',recorded_outcome:'running'})),active_sessions:[held]};
  if(path==='/workflow')return w;
  if(path==='/status')return {run_id:body?.run_id,status:'running',sessions:body?.run_id==='r'?[held]:[],steps:[]};
  if(path==='/cancel'){cancels.push(body!);return {cancellation:'requested'};}
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();assert.equal(c.getSnapshot().rows[0]?.control.mode,'stop');
 await c.select(c.getSnapshot().rows[0]!.control);
 assert.deepEqual(cancels,[{run_id:'r',step_id:'web'}]);assert.equal(c.getSnapshot().mode,'');
});

test('temporary Session cancellation is observed until exact termination without repeat mutation',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 for(const receipt of ['cancel_requested','cancel_unknown','already_requested']){
  const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'web',recorded_state:'ready',session_mode:'temporary',attempt_id:'a',github_run_id:42,github_run_attempt:1};
  let reads=0,cancels=0;
  const c=new PortalController((async(path,body)=>{
   if(path==='/inventory')return {...inventory(),active_sessions:reads>=3?[]:[held]};
   if(path==='/workflow')return normal;
   if(path==='/status'){reads++;return {run_id:'r',status:'succeeded',sessions:[{...held,recorded_state:reads>=3?'terminated':'ready'}],steps:[]};}
   if(path==='/cancel'){assert.deepEqual(body,{run_id:'r',step_id:'web'});cancels++;return {cancellation:receipt};}
   throw Error(path);
  }) as OwnerCall,storage());t.after(()=>c.dispose());
  await c.search();await c.select(c.getSnapshot().rows[0]!.control);
  await c.cancel('r','web');assert.equal(c.pendingStop('r',held),true);assert.equal(c.getSnapshot().message,'');
  assert.equal(c.cancellationUnknown('r',held),receipt==='cancel_unknown');
  await c.cancel('r','web');assert.equal(cancels,1);
  t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));
  assert.equal(c.getSnapshot().mode,'');assert.equal(c.getSnapshot().message,'');
  assert.equal(c.pendingStop('r',held),false);assert.equal(cancels,1);
  c.dispose();
 }
});

test('exact status of an active business step can be cancelled but no historical result is read',async t=>{
 const w={...normal,active_runs:[{run_id:'r'}],recent_runs:[{run_id:'history',recorded_outcome:'succeeded'}]};
 let cancelled=false;const paths:string[]=[];
 const c=new PortalController((async(path,body)=>{
  paths.push(path);
  if(path==='/inventory')return {...inventory(w),active_runs:cancelled?[]:[{run_id:'r',workflow_id:'w',name:'Report',recorded_outcome:'running'}]};
  if(path==='/workflow')return {...w,active_runs:cancelled?[]:w.active_runs};
  if(path==='/status'){assert.equal(body?.run_id,'r');return {run_id:'r',status:cancelled?'cancelled':'running',steps:[{step_id:'task',status:cancelled?'cancelled':'running'}]};}
  if(path==='/cancel'){assert.deepEqual(body,{run_id:'r',step_id:'task'});cancelled=true;return {cancellation:'requested'};}
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 await c.selectRun('history');await c.cancel('r','not-a-step');assert.equal(cancelled,false);
 await c.cancel('r','task');assert.equal(cancelled,true);assert.equal(c.getSnapshot().mode,'');
 assert.equal(paths.includes('/result'),false);assert.equal(paths.filter(p=>p==='/cancel').length,1);
});

test('fixed Ubuntu observes reservation becoming Ready and refreshes its exact device once',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'ubuntu',recorded_state:'ready',session_mode:'fixed',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const device={device_id:'d',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}};
 const w={...normal,is_singleton_session:true,is_fixed_ubuntu:true,published_run_interface:{inputs:{duration_minutes:{type:'integer',default:300}}}};
 let started=false,reads=0,workflowReads=0,mutations=0;
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {...inventory(w),active_runs:started&&reads<2?[{workflow_id:'w',name:'Report',run_id:'r',recorded_outcome:'running'}]:[],active_sessions:reads>=2?[held]:[]};
  if(path==='/workflow'){workflowReads++;return {...w,active_runs:started&&reads<2?[{run_id:'r'}]:[],session_runs:reads>=2?[{run_id:'r',sessions:[held]}]:[],ubuntu_state:{session:reads>=2?held:null,device:reads>=2?device:null}};}
  if(path==='/run'){mutations++;started=true;assert.deepEqual(body?.inputs,{duration_minutes:300});return {run_id:'r',status:'admitted'};}
  if(path==='/status'){reads++;return {run_id:'r',status:reads>=2?'succeeded':'running',sessions:reads>=2?[held]:[],steps:[]};}
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();
 await c.select(c.getSnapshot().rows[0]!.control);await c.submit({duration_minutes:300});
 t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));
 assert.equal(c.getSnapshot().rows[0]?.control.mode,'stop');assert.equal(c.getSnapshot().mode,'');
 assert.deepEqual(c.normalStopTarget(sessionIdentity('r',held)),{attempt_id:'a',github_run_id:42,github_run_attempt:1,device_id:'d'});
 assert.equal(workflowReads,3);assert.equal(mutations,1);
 t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));assert.equal(reads,2);
});

test('a background Ready lookup cannot commit after selection changes',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const session={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'ubuntu',session_mode:'fixed',recorded_state:'starting',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const ready={...session,recorded_state:'ready'};
 const w={...normal,is_singleton_session:true,is_fixed_ubuntu:true,session_runs:[{run_id:'r',sessions:[session]}],ubuntu_state:{session,device:{status:'unmatched',match_count:0}}};
 const other={...normal,workflow_id:'other',name:'Other',published_run_interface:{inputs:{minutes:{type:'integer',default:17}}}};
 const deviceLookup=deferred<unknown>();let workflowReads=0,statusReads=0;
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {workflows:[w,other],active_runs:[],active_sessions:[session]};
  if(path==='/workflow'){
   if(body?.workflow_id==='other')return other;
   if(++workflowReads===1)return w;
   return deviceLookup.promise;
  }
  if(path==='/status'){statusReads++;return {run_id:'r',status:statusReads===1?'running':'succeeded',sessions:[statusReads===1?session:ready],steps:[]};}
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();await c.select(c.getSnapshot().rows.find(r=>r.workflow.workflow_id==='w')!.control);
 t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));assert.equal(workflowReads,2);
 c.close();await c.select(c.getSnapshot().rows.find(r=>r.workflow.workflow_id==='other')!.control);
 deviceLookup.resolve({...w,ubuntu_state:{session:ready,device:{status:'online',match_count:1,device_id:'d',capability_hints:{shell:'reported_enabled'}}}});
 await new Promise(r=>setImmediate(r));assert.equal(c.getSnapshot().admission?.workflow.workflow_id,'other');assert.equal(c.getSnapshot().mode,'parameters');
 assert.equal(c.getSnapshot().run,null);
});

test('newer exact termination from device refresh supersedes an earlier Ready status',async t=>{
 const session={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'ubuntu',session_mode:'fixed',recorded_state:'starting',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const ended={...session,recorded_state:'terminated'};
 const w={...normal,is_singleton_session:true,is_fixed_ubuntu:true};
 let workflowReads=0,commands=0;
 const c=new PortalController((async(path)=>{
  if(path==='/inventory')return {...inventory(w),active_sessions:workflowReads>=2?[]:[session]};
  if(path==='/workflow'){
   const s=++workflowReads===1?session:ended;
   return {...w,session_runs:[{run_id:'r',sessions:[s]}],ubuntu_state:{session:s,device:{status:'unmatched',match_count:0}}};
  }
  if(path==='/status')return {run_id:'r',status:'succeeded',sessions:[{...session,recorded_state:'ready'}]};
  if(path==='/session-command')commands++;
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().run?.sessions?.[0]?.recorded_state,'terminated');
 assert.equal(c.getSnapshot().rows[0]?.control.mode,'start');
 await c.stop(sessionIdentity('r',session));assert.equal(commands,0);
});

test('a Run with remaining business work is still observed after Session termination',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const held={workflow_id:'w',name:'Report',run_id:'r',slot:1,step_id:'web',recorded_state:'terminated',attempt_id:'a',github_run_id:42,github_run_attempt:1};
 const w={...normal,active_runs:[{run_id:'r'}]};
 let reads=0;
 const c=new PortalController((async(path)=>{
  if(path==='/inventory')return {...inventory(w),active_runs:[{workflow_id:'w',name:'Report',run_id:'r',recorded_outcome:'running'}]};
  if(path==='/workflow')return w;
  if(path==='/status'){reads++;return {run_id:'r',status:'running',has_business_result:true,sessions:[held],steps:[{step_id:'business',status:'running'}]};}
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));assert.equal(reads,2);
 assert.equal(c.getSnapshot().rows[0]?.pending,true);
});

test('only explicit exact absence resolves superseded unknown admission; missing or mismatched receipts remain unresolved',async t=>{
 for(const kind of ['absent','omitted','failure','known-run','same-version','mismatch']){
  const s=storage(),key='workflow-owner-run:w',original={key:'old',published_version_id:'v',state:'unknown',inputs:{minutes:17},...(['known-run','mismatch'].includes(kind)?{run_id:'existing'}:{})};
  s.setItem(key,JSON.stringify(original));
  const w={...normal,published_version_id:kind==='same-version'?'v':'v2',published_run_interface:{inputs:{minutes:{type:'integer',default:300}}}};
  let reads=0,mutations=0;
  const c=new PortalController((async(path,body)=>{
   if(path==='/inventory')return inventory(w);
   if(path==='/workflow'){
    assert.equal(body?.idempotency_key,'old');reads++;
    if(kind==='failure'&&reads>1)throw Error('unavailable');
    return {...w,...(kind==='omitted'?{}:{run_recovery:kind==='mismatch'?{run_id:'different',start_state:'started',recorded_outcome:'succeeded'}:null})};
   }
   if(path==='/status')return {run_id:body?.run_id,status:'start_unknown',steps:[]};
   if(path==='/run')mutations++;throw Error(path);
  }) as OwnerCall,s);t.after(()=>c.dispose());await c.search();await c.select(c.getSnapshot().rows[0]!.control);
  assert.equal(storedRunIntent(s,'w')?.key,'old',kind);
  await c.check();
  assert.equal(mutations,0);
  if(kind==='absent')assert.equal(storedRunIntent(s,'w'),undefined);
  else assert.equal(storedRunIntent(s,'w')?.key,'old',kind);
  c.dispose();
 }
});

test('legacy unresolved admission without stored inputs is retried only by explicit action with original key',async t=>{
 const s=storage(),w={...normal,published_run_interface:{inputs:{minutes:{type:'integer',default:300}}}};
 s.setItem('workflow-owner-run:w',JSON.stringify({key:'legacy',state:'unknown',published_version_id:'v'}));
 const requests:Record<string,unknown>[]=[];
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return inventory(w);
  if(path==='/workflow')return {...w,run_recovery:null};
  if(path==='/run'){requests.push(body!);throw Error('lost');}
  throw Error(path);
 }) as OwnerCall,s);t.after(()=>c.dispose());await c.search();
 await c.select(c.getSnapshot().rows[0]!.control);assert.equal(c.canRetryOriginal(),true);assert.equal(requests.length,0);
 await c.retryOriginal();assert.equal(c.getSnapshot().mode,'parameters');assert.equal(c.getSnapshot().admission?.locked,false);
 await c.submit({minutes:17});assert.equal(requests[0]?.idempotency_key,'legacy');assert.deepEqual(requests[0]?.inputs,{minutes:17});
});

test('paused, unpublished, automatic-only, unsupported and file interfaces do not expose new Run admission',async t=>{
 for(const w of [
  {...normal,state:'paused'},{...normal,published_version_id:null,manual_admission_allowed:false},
  {...normal,manual_admission_allowed:false},
  {...normal,published_run_interface:{inputs:{object:{type:'object'}}}},
  {...normal,published_run_interface:{inputs:{},top_level_file:{name:'file'}}}
 ]){
  let mutations=0;
  const c=new PortalController((async(path)=>{
   if(path==='/inventory')return {workflows:[w],active_runs:[],active_sessions:[]};
   if(path==='/workflow')return w;
   if(path==='/run')mutations++;throw Error(path);
  }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();
  await c.select({workflowId:'w',mode:'start'});assert.equal(c.getSnapshot().admission?.admissible,false);
  await c.submit({});assert.equal(mutations,0);
  c.dispose();
 }
});

test('reloading an unresolved admission never automatically displays another active Run as its result',async t=>{
 for(const known of [false,true]){
  const s=storage(),prior={run_id:'prior',recorded_outcome:'running',start_state:'started'};
  s.setItem('workflow-owner-run:w',JSON.stringify({key:'original',published_version_id:'v',state:'unknown',...(known?{run_id:'original-run'}:{inputs:{}})}));
  const statuses:string[]=[];
  const c=new PortalController((async(path,body)=>{
   if(path==='/inventory')return {...inventory(),active_runs:[{...prior,workflow_id:'w',name:'Report'}]};
   if(path==='/workflow'){assert.equal(body?.idempotency_key,'original');return {...normal,active_runs:[prior],run_recovery:null};}
   if(path==='/status'){statuses.push(String(body?.run_id));return {run_id:body?.run_id,status:'start_unknown',steps:[]};}
   throw Error(path);
  }) as OwnerCall,s);t.after(()=>c.dispose());
  await c.search();await c.select(c.getSnapshot().rows[0]!.control);
  assert.equal(c.getSnapshot().mode,'operation');
  assert.equal(c.getSnapshot().run?.run_id,known?'original-run':undefined);
  await c.check();
  assert.equal(c.getSnapshot().run?.run_id,known?'original-run':undefined);
  assert.ok(statuses.every(id=>id==='original-run'));assert.equal(storedRunIntent(s,'w')?.key,'original');
  c.dispose();
 }
});

test('failed background read cannot leave the previous Run status as current in an open operation dialog',async t=>{
 t.mock.timers.enable({apis:['setTimeout','Date'],now:Date.now()});
 const record={run_id:'r',recorded_outcome:'running',start_state:'started'};
 let reads=0,mutations=0;
 const c=new PortalController((async(path,body)=>{
  if(path==='/inventory')return {...inventory(),active_runs:[{...record,workflow_id:'w',name:'Report'}]};
  if(path==='/workflow')return {...normal,active_runs:[record]};
  if(path==='/status'){if(++reads>1)throw Error('offline');return {run_id:body?.run_id,status:'running',steps:[{step_id:'step',status:'running'}]};}
  if(path==='/cancel')mutations++;
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());
 await c.search();await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().run?.status,'running');
 t.mock.timers.tick(12000);await new Promise(r=>setImmediate(r));
 assert.match(c.getSnapshot().message,/Run status unavailable/);
 assert.equal(c.getSnapshot().run?.status,'unknown');
 await c.cancel('r','step');assert.equal(mutations,0);
});

test('lifecycle uses exact readback and keeps uncertainty at the affected row',async t=>{
 const seen:string[]=[];
 const call=(async(path,body)=>{
  seen.push(path);
  if(path==='/inventory')return inventory();
  assert.equal(body?.workflow_id,'w');
  if(path==='/workflow-control')return {state:'paused'};
  if(path==='/workflow')return normal;
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,storage());t.after(()=>c.dispose());await c.search();
 await c.controlWorkflow(normal,'pause');
 assert.deepEqual(seen,['/inventory','/workflow-control','/workflow']);
 const state=c.getSnapshot();
 assert.equal(state.rows[0]?.workflow.state,'active');
 assert.match(state.lifecycleFeedback.w!,/not confirmed/);
 assert.equal(state.status,'');
});

test('ambiguous Delete reconciles by exact workflow, never by resend',async t=>{
 const paused={...normal,state:'paused',draft_revision:4};
 const seen:string[]=[];let sent=false;
 const call=(async(path,body)=>{
  seen.push(path);
  if(path==='/inventory')return inventory(paused);
  if(path==='/workflow-control'){
   assert.deepEqual(body,{workflow_id:'w',action:'delete',expected_revision:4});
   sent=true;throw Error('response lost');
  }
  if(path==='/workflow'){
   assert.deepEqual(body,{workflow_id:'w'});
   if(sent)throw new OwnerApiError(409,'workflow_not_found');
   return paused;
  }
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,storage());t.after(()=>c.dispose());await c.search();
 await Promise.all([c.controlWorkflow(paused,'delete'),c.controlWorkflow(paused,'delete')]);
 assert.deepEqual(seen,['/inventory','/workflow','/workflow-control','/workflow']);
 assert.deepEqual(c.getSnapshot().rows,[]);
});

test('confirmed Resume refreshes Cron from current scoped inventory, not workflow details',async t=>{
 const paused={...normal,state:'paused',next_cron_at:null};
 const cron=Date.now()+3600000;
 const seen:string[]=[];let resumed=false;
 const call=(async(path,body)=>{
  seen.push(path);
  if(path==='/inventory'){
   assert.deepEqual(body,{query:'Report'});
   return inventory(resumed?{...normal,next_cron_at:cron}:paused);
  }
  if(path==='/workflow-control'){
   assert.deepEqual(body,{workflow_id:'w',action:'resume'});
   resumed=true;return {state:'active'};
  }
  if(path==='/workflow')return normal;
  throw Error(path);
 }) as OwnerCall;
 const c=new PortalController(call,storage());t.after(()=>c.dispose());c.query('Report');await c.search();
 await c.controlWorkflow(paused,'resume');
 assert.deepEqual(seen,['/inventory','/workflow-control','/workflow','/inventory']);
 assert.equal(c.getSnapshot().rows[0]?.workflow.state,'active');
 assert.equal(c.getSnapshot().rows[0]?.workflow.next_cron_at,cron);
});

test('Resume keeps confirmed state and local feedback if the schedule read fails',async t=>{
 const paused={...normal,state:'paused',next_cron_at:Date.now()-60000};
 let sent=0;
 const c=new PortalController((async(path)=>{
  if(path==='/inventory'){if(sent)throw Error('offline');return inventory(paused);}
  if(path==='/workflow-control'){sent++;return {state:'active'};}
  if(path==='/workflow')return normal;
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();
 await c.controlWorkflow(paused,'resume');
 const state=c.getSnapshot();
 assert.equal(sent,1);
 assert.equal(state.status,'');
 assert.equal(state.rows[0]?.workflow.state,'active');
 assert.equal(state.rows[0]?.workflow.next_cron_at,null);
 assert.match(state.lifecycleFeedback.w!,/resumed.*next scheduled Run/);
});

test('rejected Resume shows the known Plan requirement in its row',async t=>{
 const paused={...normal,state:'paused'};
 const c=new PortalController((async(path)=>{
  if(path==='/inventory')return inventory(paused);
  if(path==='/workflow-control')throw new OwnerApiError(409,'http_plan_requires_republish');
  if(path==='/workflow')return paused;
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();
 await c.controlWorkflow(paused,'resume');
 assert.equal(c.getSnapshot().rows[0]?.workflow.state,'paused');
 assert.match(c.getSnapshot().lifecycleFeedback.w!,/Republish.*HTTP steps/);
});

test('a delayed Cron inventory read cannot overwrite the exact Pause result',async t=>{
 const now=Date.now();
 t.mock.timers.enable({apis:['setTimeout','Date'],now});
 const active={...normal,next_cron_at:now+1000};
 const paused={...normal,state:'paused'};
 const mutation=deferred<{state:string}>(),stale=deferred<InventorySnapshot>();
 let reads=0,mutations=0;
 const c=new PortalController((async(path)=>{
  if(path==='/inventory')return ++reads===1?inventory(active):stale.promise;
  if(path==='/workflow-control'){mutations++;return mutation.promise;}
  if(path==='/workflow')return paused;
  throw Error(path);
 }) as OwnerCall,storage());t.after(()=>c.dispose());await c.search();
 const pending=c.controlWorkflow(active,'pause');
 t.mock.timers.tick(2000);
 assert.equal(reads,2);
 mutation.resolve({state:'paused'});await pending;
 stale.resolve(inventory(active));await new Promise(r=>setImmediate(r));
 assert.equal(mutations,1);
 assert.equal(c.getSnapshot().rows[0]?.workflow.state,'paused');
 assert.equal(c.getSnapshot().status,'');
});

test('an eligible inventory row cannot admit after the Published Version no longer permits manual starts',async t=>{
 const s=storage();let mutations=0;
 const c=new PortalController((async(path)=>{
  if(path==='/inventory')return inventory();
  if(path==='/workflow')return {...normal,published_version_id:'automatic',manual_admission_allowed:false};
  if(path==='/run')mutations++;
  throw Error(path);
 }) as OwnerCall,s);
 t.after(()=>c.dispose());await c.search();
 assert.equal(c.getSnapshot().rows[0]?.controlVisible,true);
 await c.select(c.getSnapshot().rows[0]!.control);
 assert.equal(c.getSnapshot().admission?.admissible,false);
 await c.submit({});
 assert.equal(mutations,0);
 assert.equal(storedRunIntent(s,'w'),undefined);
});
