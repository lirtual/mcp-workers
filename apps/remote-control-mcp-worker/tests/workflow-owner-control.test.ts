import test from 'node:test';
import assert from 'node:assert/strict';
import { WorkflowOwnerControl } from '../src/worker.ts';

const deviceId='123e4567-e89b-42d3-a456-426614174001';
const attemptId='123e4567-e89b-42d3-a456-426614174002';
const device={device_id:deviceId,grant_type:'session',status:'online',session_attempt_id:attemptId,
  session_run_id:42,session_run_attempt:3,capability_hints:{shell:'reported_enabled'}};

function makeControl(){
  const calls:Array<Record<string,unknown>>=[];
  const stub={async fetch(request:Request|string,init?:RequestInit){
    const path=new URL(typeof request==='string'?request:request.url).pathname;
    if(path==='/devices')return Response.json([device]);
    const body=JSON.parse(String(init?.body)) as Record<string,unknown>;
    calls.push(body);
    if(body.tool==='read_process_output')return Response.json({status:'completed',text:JSON.stringify({state:'completed',exit_code:0,
      output:'ready {"session_url":"https://example.trycloudflare.com"}',eof:true})});
    return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  }};
  const env={DEVICE_COORDINATOR:{idFromName:(name:string)=>name,get:()=>stub}} as any;
  return {control:new WorkflowOwnerControl({} as any,env),calls};
}

const target={device_id:deviceId,attempt_id:attemptId,run_id:42,run_attempt:3};

test('Owner normal Stop preserves the native start_process arguments contract',async()=>{
  const {control,calls}=makeControl();
  const result=await control.startSessionCommand({...target,action:'request-stop',request_id:'req-1',operation_id:'op-1'}) as any;
  assert.equal(result.status,'completed');
  assert.equal(calls.length,1);
  assert.equal(calls[0]?.tool,'start_process');
  assert.equal(calls[0]?.operation_id,'op-1');
  assert.deepEqual(calls[0]?.arguments,{command:'python3 "$RUNNER_TEMP/session-rca/browser-gui-tools/session_idle.py" request-stop req-1',timeout_ms:1000});
});

test('Workflow Owner adapter no longer dispatches Chrome-specific operations',async()=>{
  const {control,calls}=makeControl();
  const result=await control.startSessionCommand({...target,action:'browser-open',request_id:'req-1',operation_id:'op-1'}) as any;
  assert.deepEqual(result,{status:'bad_request'});
  assert.equal(calls.length,0);
});

test('Owner operation recovery asks RCA for the original receipt by the same ID',async()=>{
  const {control,calls}=makeControl();
  const result=await control.sessionOperationStatus({...target,operation_id:'op-original'}) as any;
  assert.deepEqual(result,{operation_id:'op-original',status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  assert.deepEqual(calls[0],{device_id:deviceId,tool:'get_operation_status',operation_id:'op-original',arguments:{operation_id:'op-original'}});
});

test('Owner read adapts the native process output envelope and verifies EOF and exit status',async()=>{
  const {control,calls}=makeControl();
  const result=await control.readSessionCommand({...target,session_id:'123e4567-e89b-42d3-a456-426614174003'}) as any;
  assert.deepEqual(result,{status:'completed',state:'completed',exit_code:0,eof:true,
    text:'ready {"session_url":"https://example.trycloudflare.com"}'});
  assert.deepEqual(calls[0],{device_id:deviceId,tool:'read_process_output',
    arguments:{session_id:'123e4567-e89b-42d3-a456-426614174003',offset:0,length:4096}});
});

test('an old physical Attempt is rejected before any command can reach a newer device',async()=>{
  const {control,calls}=makeControl();
  const result=await control.startSessionCommand({...target,attempt_id:'123e4567-e89b-42d3-a456-426614174099',
    action:'request-stop',request_id:'req-old',operation_id:'op-old'}) as any;
  assert.equal(result.status,'offline_or_unverified');
  assert.equal(calls.length,0);
});
