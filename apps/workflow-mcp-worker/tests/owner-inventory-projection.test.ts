import test from 'node:test';
import assert from 'node:assert/strict';
import { projectInventory, sessionIdentity, slotPresentation, slotTone, type ActiveSession, type InventoryObservation, type InventorySnapshot } from '../frontend/inventory.ts';
const observation:InventoryObservation={
  runIntent:()=>undefined,stopIntent:()=>undefined,pendingStop:()=>false,cancellationUnknown:()=>false,runUnknown:()=>false,watching:()=>false,
};
const workflow={workflow_id:'w',name:'Ubuntu',state:'active',published_version_id:'v',manual_admission_allowed:true,is_singleton_session:true};
const session:ActiveSession={workflow_id:'w',name:'Ubuntu',run_id:'r',slot:1,step_id:'s',recorded_state:'ready',attempt_id:'a',github_run_id:12,github_run_attempt:1};
const snapshot=(extra:Partial<InventorySnapshot>={}):InventorySnapshot=>({workflows:[workflow],active_runs:[],active_sessions:[],...extra});
const row=(data=snapshot(),state=observation)=>projectInventory(data,state)[0]!;
test('singleton admission and exact confirmed Stop identity are distinct',()=>{
  assert.equal(row().control.mode,'start');
  assert.equal(row().on,false);
  const held=row(snapshot({active_sessions:[session]}));
  assert.equal(held.control.mode,'stop');
  assert.equal(held.on,true);
  assert.deepEqual(held.control,{workflowId:'w',mode:'stop',runId:'r',stepId:'s',sessionIdentity:sessionIdentity('r',session)});
  assert.notEqual(sessionIdentity('r',session),sessionIdentity('r',{...session,github_run_attempt:2}));
});
test('unknown and blocked operations reconcile instead of starting or stopping again',()=>{
  for(const state of [
    {...observation,runIntent:()=> 'unknown'},
    {...observation,stopIntent:()=> 'unknown'},
    {...observation,stopIntent:()=> 'blocked'},
    {...observation,cancellationUnknown:()=>true},
    {...observation,runUnknown:()=>true},
  ]){
    const projected=row(snapshot({active_sessions:[session]}),state);
    assert.equal(projected.control.mode,'operation');
    assert.equal(projected.unknown,true);
    assert.match(projected.label,/^Check /);
  }
  const stopping=row(snapshot({active_sessions:[session]}),{...observation,pendingStop:()=>true,watching:()=>true});
  assert.equal(stopping.control.mode,'operation');
  assert.equal(stopping.pending,true);
  assert.equal(stopping.unknown,false);
});
test('active work outside the filtered inventory stays visible and cannot start',()=>{
  const [item]=projectInventory(snapshot({workflows:[],active_sessions:[session]}),observation);
  assert.equal(item?.control.mode,'operation');
  assert.equal(item?.unknown,true);
  assert.equal(item?.workflow.name,'Ubuntu');
});
test('ordinary runs, pending and unavailable workflows retain separate behavior',()=>{
  const normal={...workflow,is_singleton_session:false};
  assert.equal(row(snapshot({workflows:[normal]})).label,'Run Ubuntu');
  assert.equal(row(snapshot({workflows:[{...normal,state:'paused'}]})).unavailable,true);
  assert.equal(row(snapshot({workflows:[{...normal,published_version_id:null}]})).unavailable,true);
  const pending=row(snapshot({workflows:[normal],active_runs:[{...session,start_state:'started',recorded_outcome:'running'}]}),{...observation,watching:()=>true});
  assert.equal(pending.control.mode,'operation');
  assert.equal(pending.pending,true);
  const unknown=row(snapshot({workflows:[normal],active_runs:[{...session,start_state:'start_unknown'}]}));
  assert.equal(unknown.unknown,true);
  assert.equal(unknown.control.mode,'operation');
  assert.equal(row(snapshot({workflows:[normal],active_sessions:[session]})).control.mode,'operation');
});
test('slot tone distinguishes empty, unavailable deadline and actual threshold boundaries',()=>{
  const now=10000000;
  assert.equal(slotTone(undefined,now),'empty');
  assert.equal(slotTone(session,now),'unknown');
  for(const [delta,tone] of [[1800001,'green'],[1800000,'yellow'],[600000,'yellow'],[599999,'red'],[-1,'red']] as const)
    assert.equal(slotTone({...session,deadline_at:now+delta},now),tone);
});

test('slot presentation conveys state and timing without depending on color',()=>{
  const now=10_000_000, future={...session,deadline_at:now+3_600_000};
  assert.deepEqual(slotPresentation(undefined,now),{tone:'empty',status:'Empty'});
  assert.deepEqual(slotPresentation(undefined,now,true),{tone:'unknown',status:'Status unavailable'});
  assert.deepEqual(slotPresentation(future,now),{tone:'green',status:'Ready, more than 30 minutes left'});
  assert.deepEqual(slotPresentation(session,now),{tone:'unknown',status:'Ready, end time unknown'});
  assert.deepEqual(slotPresentation({...future,recorded_state:'uncertain'},now),{tone:'unknown',status:'Status unknown'});
  assert.deepEqual(slotPresentation({...future,deadline_at:now-1},now),{tone:'red',status:'Ready, past scheduled end'});
});

test('automatic-only published plan has no manual entry but retains active Run and Stop controls',()=>{
  const automatic={...workflow,manual_admission_allowed:false,trigger_types:['cron']};
  const state=snapshot({workflows:[automatic]});
  assert.equal(row(state).controlVisible,false);
  assert.equal(row(state).unavailable,true);
  const running=row({...state,active_runs:[{...session,start_state:'started',recorded_outcome:'running'}]});
  assert.equal(running.control.mode,'operation');
  assert.equal(running.controlVisible,true);
  const ready=row({...state,active_sessions:[session]});
  assert.equal(ready.control.mode,'stop');
  assert.equal(ready.controlVisible,true);
  const legacyUnknown=row(snapshot({workflows:[{...workflow,manual_admission_allowed:undefined}]}));
  assert.equal(legacyUnknown.controlVisible,false);
});
