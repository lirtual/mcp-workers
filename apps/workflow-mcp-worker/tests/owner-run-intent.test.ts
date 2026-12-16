import test from 'node:test';
import assert from 'node:assert/strict';
import {OwnerApiError,ownerCall,type OwnerCall} from '../frontend/owner-api.ts';
import {runKey,storedRunIntent,submitRunIntent,workflowReadBody,reconcileRun,type IntentStorage} from '../frontend/run-intent.ts';
const storage=():IntentStorage=>{
 const m=new Map<string,string>();return {getItem:k=>m.get(k)??null,setItem:(k,v)=>{m.set(k,v)},removeItem:k=>{m.delete(k)}};
};
const workflow={workflow_id:'w',published_version_id:'v1',published_run_interface:{undeclared_input_policy:'reject'}};
test('Owner transport uses the current bearer, same-origin path, manual redirects and preserves field errors',async()=>{
 const calls:RequestInit[]=[];
 const call=ownerCall({api:'/owner-api'},async()=> 'fixture', (async(path,init)=>{
  assert.equal(path,'/owner-api/run');calls.push(init!);
  return Response.json({error:'invalid_input_constraint',field:'urls'},{status:422});
 }) as typeof fetch);
 await assert.rejects(call('/run',{a:1}),e=>e instanceof OwnerApiError&&e.status===422&&e.field==='urls');
 assert.equal(calls[0]?.redirect,'manual');assert.equal(calls[0]?.credentials,'omit');
 assert.equal((calls[0]?.headers as Record<string,string>).Authorization,'Bearer fixture');
 assert.deepEqual(JSON.parse(String(calls[0]?.body)),{a:1});
});
test('lost Run receipt and refresh retry keep exact key, version and original inputs',async()=>{
 const s=storage(),calls:Record<string,unknown>[]=[];
 const call=(async(path,body)=>{
  assert.equal(path,'/run');calls.push(body!);
  assert.equal(storedRunIntent(s,'w')?.state,'unknown');
  if(calls.length===1)throw Error('acknowledgment lost');
  return {run_id:'r',status:'start_unknown'};
 }) as OwnerCall;
 await submitRunIntent(s,call,workflow,{minutes:17},()=> 'original');
 assert.deepEqual(workflowReadBody(s,'w'),{workflow_id:'w',idempotency_key:'original'});
 reconcileRun(s,{...workflow,run_recovery:null});
 await submitRunIntent(s,call,workflow,{minutes:99},()=>{throw Error('new key');});
 assert.deepEqual(calls[0],calls[1]);assert.equal(storedRunIntent(s,'w')?.run_id,'r');
 reconcileRun(s,{...workflow,run_recovery:null},true);
 assert.equal(storedRunIntent(s,'w')?.state,'unknown');
 reconcileRun(s,{...workflow,run_recovery:{run_id:'r',recorded_outcome:'indeterminate'}});
 assert.equal(storedRunIntent(s,'w')?.state,'unknown');
 reconcileRun(s,{...workflow,run_recovery:{run_id:'r',recorded_outcome:'succeeded'}});
 assert.equal(s.getItem(runKey('w')),null);
});
test('rejected inputs stay locked until authoritative absence; editable original is restored',async()=>{
 const s=storage();
 const call=(async()=>{throw new OwnerApiError(422,'invalid_input_constraint','urls')}) as OwnerCall;
 const original={urls:['old']};
 await submitRunIntent(s,call,workflow,original,()=> 'original');
 assert.equal(storedRunIntent(s,'w')?.state,'rejected');
 assert.equal(reconcileRun(s,workflow).editRejected,undefined);
 const resolved=reconcileRun(s,{...workflow,run_recovery:null});
 assert.deepEqual(resolved.editRejected?.inputs,original);assert.equal(resolved.editRejected?.rejection?.field,'urls');
 assert.equal(storedRunIntent(s,'w'),undefined);
});
test('superseded unknown admission cannot be resubmitted until explicit exact absent read',async()=>{
 const s=storage();
 const fail=(async()=>{throw Error('lost')}) as OwnerCall;
 await submitRunIntent(s,fail,workflow,{},()=> 'original');
 const next={...workflow,published_version_id:'v2'};
 reconcileRun(s,{...next,run_recovery:null});
 let called=false;
 await submitRunIntent(s,(async()=>{called=true;return {}}) as OwnerCall,next,{});
 assert.equal(called,false);assert.equal(storedRunIntent(s,'w')?.key,'original');
 reconcileRun(s,{...next,run_recovery:null},true);
 assert.equal(storedRunIntent(s,'w'),undefined);
});
test('existing fixed Session reuse clears the attempted admission without fabricating a new run',async()=>{
 const s=storage();
 const r=await submitRunIntent(s,(async()=>({run_id:'held',status:'existing_session'})) as OwnerCall,workflow,{},()=> 'key');
 assert.equal(r.result?.run_id,'held');assert.equal(storedRunIntent(s,'w'),undefined);
});
