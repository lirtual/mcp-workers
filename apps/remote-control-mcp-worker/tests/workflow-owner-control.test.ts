import test from 'node:test';
import {mkdirSync,mkdtempSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {spawnSync} from 'node:child_process';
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
      output:'ready {"session_url":"https://chrome.lirtual.dpdns.org"}',eof:true})});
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
  const args=calls[0]?.arguments as {command:string;timeout_ms:number};
  assert.equal(args.timeout_ms,1000);
  assert.match(args.command,/request-stop req-1$/);
});

test('Owner Stop chooses the current helper before dispatch; legacy path is only a rollout fallback', {
  skip:process.platform==='win32',
},async(t)=>{
  const root=mkdtempSync(join(tmpdir(),'normal stop '));
  t.after(()=>rmSync(root,{recursive:true,force:true}));
  const bin=join(root,'bin');
  mkdirSync(bin);
  writeFileSync(join(bin,'python3'),[
    '#!/bin/sh',
    'test -f "$1" || exit 2',
    'printf "%s|%s|%s\\n" "$1" "$2" "$3"',
    'exit "${FAKE_HELPER_EXIT:-0}"',
  ].join('\n')+'\n',{mode:0o700});
  const active=join(root,'session-rca','normal-stop');
  const legacy=join(root,'session-rca','browser-gui-tools');
  const stage=(path:string)=>{mkdirSync(path,{recursive:true});writeFileSync(join(path,'session_idle.py'),'fixture');};
  const actual=async(action:'request-stop'|'stop-status',code:string)=>{
    const {control,calls}=makeControl();
    await control.startSessionCommand({...target,action,request_id:'req-paired',operation_id:'op-once'});
    assert.equal(calls.length,1);
    assert.equal(calls[0]?.operation_id,'op-once');
    const {command}=calls[0]?.arguments as {command:string};
    return spawnSync('/bin/sh',['-c',command],{encoding:'utf8',env:{
      RUNNER_TEMP:root,PATH:bin,FAKE_HELPER_EXIT:code,
      MCP_ACCESS_TOKEN:'',REMOTE_CONTROL_DEVICE_TOKEN:'',
    }});
  };
  stage(legacy);
  let result=await actual('request-stop','0');
  assert.equal(result.status,0);
  assert.equal(result.stdout,join(legacy,'session_idle.py')+'|request-stop|req-paired\n');
  stage(active);
  result=await actual('stop-status','0');
  assert.equal(result.status,0);
  assert.equal(result.stdout,join(active,'session_idle.py')+'|stop-status|req-paired\n');
  rmSync(legacy,{recursive:true});
  result=await actual('request-stop','0');
  assert.equal(result.status,0);
  assert.equal(result.stdout,join(active,'session_idle.py')+'|request-stop|req-paired\n');
  stage(legacy);
  result=await actual('request-stop','73');
  assert.equal(result.status,73);
  assert.equal(result.stdout,join(active,'session_idle.py')+'|request-stop|req-paired\n');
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
    text:'ready {"session_url":"https://chrome.lirtual.dpdns.org"}'});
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
