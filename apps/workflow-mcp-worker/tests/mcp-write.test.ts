import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {compilePlan} from '../src/plan-compiler.ts';
import {toolSchemaDigest} from '../src/plan.ts';
import {reviewedPortalWriteTools} from '../src/portal-discovery.ts';
import {REVIEWED_DISPATCH_TOOL,reviewedWriteArguments,reviewedWriteTool,reviewedReleaseDispatchRuntimeArgs} from '../src/mcp-write-contract.ts';
import {WorkflowService} from '../src/store.ts';
import {evaluateMcpArguments,evaluateEmit} from '../src/step-logic.ts';
import {resolveWorkflowParameters} from '../src/workflow-parameters.ts';
import type {Env} from '../src/store.ts';

const endpoint='https://mcp-portal.lirtual.dpdns.org/mcp';
const dispatchSchema={type:'object',properties:{
  repo:{type:'string',minLength:3,maxLength:150},
  workflow:{type:'string',minLength:1,maxLength:128},
  ref:{type:'string',minLength:1,maxLength:200},
  inputs:{type:'object',propertyNames:{type:'string'},additionalProperties:{type:'string'}},
},required:['repo','workflow','ref'],
'$schema':'https://json-schema.org/draft/2020-12/schema',additionalProperties:false};
const dispatchTool={name:REVIEWED_DISPATCH_TOOL,inputSchema:dispatchSchema,
  annotations:{readOnlyHint:false,idempotentHint:false,openWorldHint:true}};
const dispatchArgs={repo:'ray-workspace/scrape_relay',workflow:'439099141',ref:'main',
  inputs:{mode:'offline'}};
const dispatchDefinition=(args:unknown=dispatchArgs)=>({version:1,name:'Reviewed dispatch',
  triggers:[{type:'cron',schedule:'15 23 * * *'}],steps:[
    {id:'dispatch',uses:'mcp.call',with:{endpoint,tool:REVIEWED_DISPATCH_TOOL,
      scope:'write',input_schema:dispatchSchema,arguments:args}}]});

function fixture(){
  const sqlite=new DatabaseSync(':memory:');
  for(const file of ['0001_s1.sql','0014_workflow_deletion.sql',
    '0016_portal_connection_revocation.sql','0017_http_connection_auth.sql','0025_trigger_context.sql'])
    sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const prepare=(sql:string)=>{
    let args:unknown[]=[];
    return {bind(...v:unknown[]){args=v;return this;},
      async first<T>(){return (sqlite.prepare(sql).get(...args as any[])??null) as T|null;},
      async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as any[]).changes)}};},
      async all<T>(){return {results:sqlite.prepare(sql).all(...args as any[]) as T[]};}};
  };
  const db={prepare,async batch(statements:Array<{run:()=>Promise<{meta:{changes:number}}>}>){
    sqlite.exec('BEGIN');try{const results=[];for(const stmt of statements)results.push(await stmt.run());
      sqlite.exec('COMMIT');return results;
    }catch(e){sqlite.exec('ROLLBACK');throw e;}
  }} as unknown as Env['DB'];
  const service=new WorkflowService({DB:db,WORKFLOW_MCP_PORTAL_ENDPOINT:endpoint} as Env);
  return {sqlite,service};
}

test('only the exact reviewed GitHub dispatch contract is discoverable for Portal writes',async()=>{
  assert.equal(REVIEWED_DISPATCH_TOOL,'github-actions_workflow_dispatch');
  assert.equal(reviewedWriteTool(dispatchTool),true);
  assert.equal(reviewedWriteArguments(dispatchArgs,REVIEWED_DISPATCH_TOOL),true);
  const {inputs,...withoutInputs}=dispatchArgs;
  assert.equal(reviewedWriteArguments(withoutInputs,REVIEWED_DISPATCH_TOOL),true);
  for(const bad of [
    {...dispatchArgs,repo:{ref:'inputs.repo'}},{...dispatchArgs,repo:'owner/../repo'},
    {...dispatchArgs,workflow:'../daily-report.yml'},{...dispatchArgs,ref:'../main'},
    {...dispatchArgs,inputs:{mode:{ref:'inputs.mode'}}},{...dispatchArgs,inputs:{ref:'inputs.dynamic'}},
    {...dispatchArgs,inputs:{mode:123}},{...dispatchArgs,inputs:{mode:'x'.repeat(1001)}},
    {...dispatchArgs,inputs:Object.fromEntries(Array.from({length:26},(_,i)=>['key'+i,'x']))},
    {...dispatchArgs,other:true},
  ]){
    assert.equal(reviewedWriteArguments(bad,REVIEWED_DISPATCH_TOOL),false);
    await assert.rejects(()=>compilePlan(dispatchDefinition(bad)),/unreviewed_write_operation/);
  }
  for(const bad of [
    {...dispatchTool,name:'github_actions_workflow_dispatch'},
    {...dispatchTool,name:'github-actions_repository_dispatch'},
    {...dispatchTool,annotations:{readOnlyHint:true,idempotentHint:false}},
    {...dispatchTool,annotations:{readOnlyHint:false,idempotentHint:true}},
    {...dispatchTool,annotations:{...dispatchTool.annotations,destructiveHint:true}},
    {...dispatchTool,inputSchema:{...dispatchSchema,required:['repo','workflow']}},
    {...dispatchTool,inputSchema:{...dispatchSchema,additionalProperties:true}},
    {...dispatchTool,inputSchema:{...dispatchSchema,properties:{...dispatchSchema.properties,
      inputs:{type:'object',additionalProperties:{type:'number'}}}}},
  ])assert.equal(reviewedWriteTool(bad),false);
  assert.equal(reviewedWriteArguments(dispatchArgs,'unreviewed_tool'),false);
  const discovered=await reviewedPortalWriteTools([dispatchTool,
    {name:'legacy_notes_write',inputSchema:dispatchSchema,
      annotations:{readOnlyHint:false,destructiveHint:false}}]);
  assert.deepEqual(discovered.map(x=>x.tool),[REVIEWED_DISPATCH_TOOL]);
  assert.deepEqual(discovered[0].arguments,{repo:'owner/repo',workflow:'example.yml',ref:'main',inputs:{}});
  assert.equal(discovered[0].schema_digest,await toolSchemaDigest(dispatchSchema));
  assert.deepEqual(await reviewedPortalWriteTools([dispatchTool,dispatchTool]),[]);
  const {plan}=await compilePlan(dispatchDefinition());
  assert.equal(plan.triggers?.[0].type,'cron');
  assert.deepEqual(plan.steps[0].with.arguments,dispatchArgs);
  await assert.rejects(()=>compilePlan({...dispatchDefinition(),steps:[
    dispatchDefinition().steps[0],{...dispatchDefinition().steps[0],id:'again'}]}),/excessive_mcp_write_steps/);
});

test('scheduled dispatch still requires its exact write grant and Owner risk acceptance',async()=>{
  const {sqlite,service}=fixture();
  try{
    const draft=await service.create(JSON.stringify(dispatchDefinition()));
    const ownGrant={endpoint,tool:REVIEWED_DISPATCH_TOOL,scope:'write' as const,
      schema_digest:await toolSchemaDigest(dispatchSchema)};
    const validate=await service.validateDefinition(JSON.stringify(dispatchDefinition()));
    assert.equal(validate.valid,true);
    assert.deepEqual((validate as {required_approvals?:unknown}).required_approvals,[ownGrant]);
    const publish=(grants=[ownGrant],risk=true,allow=true)=>service.publish(
      draft.workflow_id,1,grants,risk,false,[],[],[],false,allow);
    await assert.rejects(()=>publish([{...ownGrant,tool:'unreviewed_notes_write'}]),/external_approval_required/);
    await assert.rejects(()=>publish([ownGrant],false),/target_risk_acknowledgment_required/);
    await assert.rejects(()=>publish([ownGrant],true,false),/mcp_write_approval_required/);
    const version=await publish();
    const saved=JSON.parse(String((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(version.published_version_id) as {plan:string}).plan));
    assert.deepEqual(saved.steps[0].with.arguments,dispatchArgs);
    assert.deepEqual(saved.mcp_approvals,[ownGrant]);
    assert.equal(saved.mcp_write_execution_approved,true);
    assert.equal(saved.mcp_connection_generation,0);
  }finally{sqlite.close();}
});

test('dispatch callback names a reachable native wait and reserves one input slot',async()=>{
  const definition=dispatchDefinition();
  const write={...definition.steps[0],callback_step:'signal'};
  const signal={id:'signal',flow:'wait_event',needs:['dispatch'],timeout_seconds:30,token_sha256:'a'.repeat(64)};
  const compile=(steps:unknown[])=>compilePlan({...definition,steps});
  const {plan}=await compile([write,signal]);
  assert.equal(plan.steps[0].callback_step,'signal');
  assert.deepEqual(plan.steps[0].with.arguments,dispatchArgs);
  const parallel={...signal,needs:[]};
  await compile([write,parallel,{id:'join',uses:'result.emit',needs:['dispatch','signal'],with:{data:'joined'}}]);
  for(const steps of [
    [write],[{...write,callback_step:'missing'},signal],[write,parallel],
    [{...write,needs:['signal']},parallel],
    [{...write,with:{...write.with,arguments:{...dispatchArgs,inputs:{workflow_event_path:'/events/forged'}}}},signal],
    [{...write,with:{...write.with,arguments:{...dispatchArgs,inputs:Object.fromEntries(Array.from({length:25},(_,i)=>['p'+i,'v']))}}},signal],
    [{...write,with:{...write.with,scope:'read'}},signal],
    [{id:'dispatch',uses:'result.emit',callback_step:'signal',with:{data:1}},signal],
  ])await assert.rejects(()=>compile(steps),/invalid_dispatch_callback/);
  assert.equal((await compilePlan(definition)).plan.steps[0].callback_step,undefined);
});

test('only top-level step conditions can reference trusted admission type',async()=>{
  const base={version:1,triggers:[{type:'manual' as const}],name:'Admission',steps:[{id:'gate',uses:'result.emit',if:{eq:[{ref:'trigger.type'},'cron']},with:{data:true}}]};
  await compilePlan(base);
  await assert.rejects(()=>compilePlan({...base,steps:[{id:'gate',uses:'result.emit',with:{data:{ref:'trigger.type'}}}]}),/invalid_step_reference/);
  await assert.rejects(()=>compilePlan({...base,steps:[{...base.steps[0],if:{eq:[{ref:'trigger.schedule'},'cron']}}]}),/invalid_step_reference/);
});

test('result requirements use only bounded trusted conditions without changing ordinary result or nested templates',async()=>{
  const base={version:1,triggers:[{type:'manual' as const}],name:'Required receipt',steps:[{id:'gate',uses:'result.emit',with:{data:null,require:{eq:[{ref:'trigger.utc_date'},'2026-12-10']}}}]};
  assert.deepEqual((await compilePlan(base)).plan.steps[0].with,base.steps[0].with);
  for(const require of ['false',null,{eq:[{ref:'trigger.id'},'x']},{eq:[{ref:'steps.unrelated.output'},'x']}]){
    await assert.rejects(()=>compilePlan({...base,steps:[{...base.steps[0],with:{data:null,require}}]}));
  }
  await assert.rejects(()=>compilePlan({...base,steps:[{...base.steps[0],with:{data:{ref:'trigger.utc_date'}}}]}),/invalid_step_reference/);
  await assert.rejects(()=>compilePlan({...base,steps:[{id:'loop',flow:'while',max_iterations:2,condition:true,template:{uses:'result.emit',with:{data:0,require:false}}}]}),/unsupported_field/);
});


test('only the fixed Scrape Relay release dispatch may bind the three explicit Run inputs',async()=>{
  const pinned={repo:'ray-workspace/scrape_relay',workflow:'release.yml',ref:'main',inputs:{
    sha:{ref:'inputs.sha'},version:{ref:'inputs.version'},message:{ref:'inputs.message'},
  }};
  const actual={repo:pinned.repo,workflow:pinned.workflow,ref:pinned.ref,inputs:{
    sha:'a'.repeat(40),version:'2.1.0',message:'Agent 确认的发布摘要\n和说明',
  }};
  assert.equal(reviewedWriteArguments(pinned,REVIEWED_DISPATCH_TOOL),true);
  assert.equal(reviewedWriteArguments(actual,REVIEWED_DISPATCH_TOOL),true);
  assert.equal(reviewedReleaseDispatchRuntimeArgs(pinned,actual),true);
  const {plan}=await compilePlan({...dispatchDefinition(pinned),parameters:{
    sha:{type:'string',required:false,minLength:40,maxLength:40,pattern:'^[0-9a-f]{40}$'},
    version:{type:'string',required:false,pattern:'^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$'},
    message:{type:'string',required:false,minLength:1,maxLength:1000},
  }});
  assert.deepEqual(plan.steps[0].with.arguments,pinned);

  const badPinned=[
    {...pinned,repo:'other/repo'},
    {...pinned,workflow:'other.yml'},
    {...pinned,ref:'release'},
    {...pinned,inputs:{...pinned.inputs,sha:{ref:'inputs.other'}}},
    {...pinned,inputs:{...pinned.inputs,version:{ref:'inputs.sha'}}},
    {...pinned,inputs:{...pinned.inputs,extra:{ref:'inputs.extra'}}},
    {...pinned,inputs:{sha:pinned.inputs.sha,message:pinned.inputs.message}},
    {...pinned,inputs:{...pinned.inputs,sha:{calc:['concat','a','b']}}},
    {...pinned,inputs:{...pinned.inputs,sha:{ref:'steps.gate.output.sha'}}},
  ];
  for(const bad of badPinned){
    assert.equal(reviewedWriteArguments(bad,REVIEWED_DISPATCH_TOOL),false);
    await assert.rejects(()=>compilePlan(dispatchDefinition(bad)),/unreviewed_write_operation/);
  }
  for(const bad of [
    {...actual,repo:'other/repo'},
    {...actual,inputs:{...actual.inputs,sha:'not-a-sha'}},
    {...actual,inputs:{...actual.inputs,version:'release-v2.1.0'}},
    {...actual,inputs:{...actual.inputs,version:'02.1.0'}},
    {...actual,inputs:{...actual.inputs,message:' '}},
    {...actual,inputs:{...actual.inputs,message:'x'.repeat(1001)}},
    {...actual,inputs:{...actual.inputs,workflow_event_path:'/events/unexpected'}},
  ])assert.equal(reviewedReleaseDispatchRuntimeArgs(pinned,bad),false);
});


test('zero-parameter release can bind only one reviewed bump level with an internal patch default',async()=>{
  const pinned={repo:'ray-workspace/scrape_relay',workflow:'release.yml',ref:'main',
    inputs:{bump:{ref:'inputs.bump'}}};
  const definition={...dispatchDefinition(pinned),parameters:{
    bump:{type:'string',required:false,default:'patch',enum:['patch','minor','major']},
  }};
  const {plan}=await compilePlan(definition);
  assert.deepEqual(plan.steps[0].with.arguments,pinned);
  assert.equal(reviewedWriteArguments(pinned,REVIEWED_DISPATCH_TOOL),true);
  const defaultInputs=resolveWorkflowParameters(plan,{});
  assert.deepEqual(defaultInputs,{bump:'patch'});
  for(const level of ['patch','minor','major']){
    const inputs=resolveWorkflowParameters(plan,level==='patch'?{}:{bump:level});
    const actual=evaluateMcpArguments(plan.steps[0],{inputs,steps:{}},true);
    assert.deepEqual(actual,{repo:pinned.repo,workflow:pinned.workflow,ref:pinned.ref,inputs:{bump:level}});
    assert.equal(reviewedReleaseDispatchRuntimeArgs(pinned,actual),true);
  }
  for(const bad of [
    {...pinned,repo:'other/repo'},
    {...pinned,inputs:{bump:{ref:'inputs.other'}}},
    {...pinned,inputs:{bump:{ref:'steps.gate.output.bump'}}},
    {...pinned,inputs:{bump:{ref:'inputs.bump'},sha:{ref:'inputs.sha'}}},
    {...pinned,inputs:{bump:{calc:['concat','patch','']}}},
  ]){
    assert.equal(reviewedWriteArguments(bad,REVIEWED_DISPATCH_TOOL),false);
    await assert.rejects(()=>compilePlan(dispatchDefinition(bad)),/unreviewed_write_operation/);
  }
  for(const bad of [
    {bump:'PATCH'},{bump:'version'},{bump:''},{bump:'minor',sha:'a'.repeat(40)},
  ]){
    const actual={repo:pinned.repo,workflow:pinned.workflow,ref:pinned.ref,inputs:bad};
    assert.equal(reviewedReleaseDispatchRuntimeArgs(pinned,actual),false);
  }
  for(const bad of ['PATCH','version','']){
    assert.throws(()=>resolveWorkflowParameters(plan,{bump:bad}));
  }
});


test('manual release parameters reach the reviewed dispatch and missing values fail before effects',async()=>{
  const bindings={repo:'ray-workspace/scrape_relay',workflow:'release.yml',ref:'main',inputs:{
    sha:{ref:'inputs.sha'},version:{ref:'inputs.version'},message:{ref:'inputs.message'},
  }};
  const sha='a'.repeat(40),message='已审查的功能与修复';
  const required={and:[
    {matches:[{ref:'inputs.sha'},'^[0-9a-f]{40}$']},
    {matches:[{ref:'inputs.version'},'^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$']},
    {matches:[{ref:'inputs.message'},'^[\\s\\S]{1,1000}$']},
  ]};
  const definition={version:1,triggers:[{type:'manual' as const}],name:'Agent-driven release',parameters:{
    sha:{type:'string',required:false,minLength:40,maxLength:40,pattern:'^[0-9a-f]{40}$'},
    version:{type:'string',required:false,pattern:'^(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)$'},
    message:{type:'string',required:false,minLength:1,maxLength:1000},
  },steps:[
    {id:'gate',uses:'result.emit',with:{data:null,require:required}},
    {id:'dispatch',uses:'mcp.call',needs:['gate'],callback_step:'result',with:{
      endpoint,tool:REVIEWED_DISPATCH_TOOL,scope:'write',input_schema:dispatchSchema,arguments:bindings}},
    {id:'result',flow:'wait_event',needs:['dispatch'],timeout_seconds:30,token_sha256:'a'.repeat(64)},
  ]};
  const {plan}=await compilePlan(definition);
  const gate=plan.steps[0]!,dispatch=plan.steps[1]!;
  const good={inputs:{sha,version:'2.1.0',message},steps:{}};
  assert.equal(evaluateEmit(plan,gate,good,x=>x,true).status,'succeeded');
  const args=evaluateMcpArguments(dispatch,{...good,steps:{gate:{status:'succeeded'}}},true);
  assert.equal(reviewedReleaseDispatchRuntimeArgs(dispatch.with.arguments,args),true);
  assert.deepEqual(args, {repo:bindings.repo,workflow:'release.yml',ref:'main',
    inputs:{sha,version:'2.1.0',message}});
  assert.equal(evaluateEmit(plan,gate,{inputs:{},steps:{}},x=>x).status,'failed');
});
