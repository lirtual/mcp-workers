import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {compilePlan,toolSchemaDigest} from '../src/plan.ts';
import {reviewedPortalWriteTools} from '../src/portal-discovery.ts';
import {REVIEWED_DISPATCH_TOOL,reviewedWriteArguments,reviewedWriteTool} from '../src/mcp-write-contract.ts';
import {WorkflowService} from '../src/store.ts';
import type {Env} from '../src/store.ts';

const endpoint='https://mcp-portal.lirtual.dpdns.org/mcp';
const schema={type:'object',properties:{content:{type:'string',minLength:1},
  folder_id:{type:'string'},folder_name:{type:'string'}},required:['content'],
  '$schema':'https://json-schema.org/draft/2020-12/schema'};
const upstream={name:'ima_create_note',inputSchema:schema,
  annotations:{readOnlyHint:false,destructiveHint:false}};
const definition=(content='One reviewed note')=>({version:1,name:'Reviewed IMA MCP write',steps:[
  {id:'note',uses:'mcp.call',with:{endpoint,tool:'ima_create_note',scope:'write',
    input_schema:schema,arguments:{content}}},
]});

test('only source-reviewed IMA ima_create_note is discoverable; annotations never grant a new tool',async()=>{
  assert.equal(reviewedWriteTool(upstream),true);
  assert.equal(reviewedWriteTool({...upstream,name:'create_note'}),false);
  assert.equal(reviewedWriteArguments({content:'a note'}),true);
  for(const invalid of [{content:''},{content:'x'.repeat(2049)},
    {content:'hello',folder_id:'sensitive'},{content:{ref:'inputs.message'}},
    {content:'hello',command:'rm'}])
    assert.equal(reviewedWriteArguments(invalid),false);
  for(const candidate of [
    {...upstream,name:'append_note'},
    {...upstream,annotations:{readOnlyHint:true,destructiveHint:false}},
    {...upstream,annotations:{readOnlyHint:false,destructiveHint:true}},
    {...upstream,inputSchema:{...schema,properties:{...schema.properties,command:{type:'string'}}}},
    {...upstream,inputSchema:{...schema,required:['content','folder_name']}},
  ])assert.equal(reviewedWriteTool(candidate),false);
  const allowed=await reviewedPortalWriteTools([upstream]);
  assert.equal(allowed.length,1);
  assert.equal(allowed[0]?.scope,'write');
  assert.deepEqual(allowed[0]?.arguments,{content:'Owner-reviewed note content'});
  assert.deepEqual(await reviewedPortalWriteTools([upstream,upstream]),[]);
  assert.deepEqual(await reviewedPortalWriteTools([{...upstream,name:'append_note'}]),[]);

});

test('compiler only admits top-level literal reviewed writes and never a dynamic target or foreach write',async()=>{
  const compiled=await compilePlan(definition());
  assert.equal(compiled.plan.steps[0]?.with.scope,'write');
  assert.equal(compiled.plan.steps[0]?.with.schema_digest,await toolSchemaDigest(schema));
  for(const invalid of [
    {tool:'append_note'},
    {tool:'delete_notes'},
    {arguments:{content:{ref:'inputs.text'}}},
    {arguments:{content:'hello',folder_name:'X'}},
    {arguments:{content:'x'.repeat(2049)}},
    {endpoint:'https://evil.invalid/mcp'},
  ])await assert.rejects(()=>compilePlan({version:1,name:'blocked write',steps:[
    {id:'note',uses:'mcp.call',with:{...definition().steps[0].with,...invalid}},
  ]}));
  await assert.rejects(()=>compilePlan({version:1,name:'no multi write fanout',
    steps:[definition().steps[0],{...definition().steps[0],id:'note_again'}]}),
    /excessive_mcp_write_steps/);
  await assert.rejects(()=>compilePlan({version:1,name:'no foreach write',
    inputs:{items:['a']},steps:[{id:'each',flow:'foreach',max_items:1,
      items:{ref:'inputs.items'},template:{uses:'mcp.call',with:definition().steps[0].with}}]}));
});

function fixture(){
  const sqlite=new DatabaseSync(':memory:');
  for(const file of ['0001_s1.sql','0014_workflow_deletion.sql',
    '0016_portal_connection_revocation.sql','0017_http_connection_auth.sql'])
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
  return {sqlite,db,service};
}
const grant=async()=>({endpoint,tool:'ima_create_note',scope:'write' as const,
  schema_digest:await toolSchemaDigest(schema)});
test('write Publish requires exact immutable grant, explicit write approval and risk acceptance',async()=>{
  const {sqlite,service}=fixture();
  try{
    const workflow=await service.create(JSON.stringify(definition()));
    const approval=[await grant()];
    const publishApproved=()=>service.publish(workflow.workflow_id,1,approval,true,false,[],[],[],false,[],false,true);
    const validation=await service.validateDefinition(JSON.stringify(definition()));
    assert.equal(validation.valid,true);
    assert.equal((validation as {requires_mcp_write_execution_approval?:boolean}).requires_mcp_write_execution_approval,true);
    assert.deepEqual((validation as {required_approvals?:unknown}).required_approvals,approval);
    await assert.rejects(()=>service.publish(workflow.workflow_id,1),/external_approval_required/);
    await assert.rejects(()=>service.publish(workflow.workflow_id,1,[{...approval[0],scope:'read'}],true),
      /external_approval_required/);
    await assert.rejects(()=>service.publish(workflow.workflow_id,1,approval,true),
      /mcp_write_approval_required/);
    await assert.rejects(()=>service.publish(workflow.workflow_id,1,approval,false,false,[],[],[],false,[],false,true),
      /target_risk_acknowledgment_required/);
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM workflow_versions').get()?.n,0);
    const published=await publishApproved();
    const saved=sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(published.published_version_id) as {plan:string};
    const pinned=JSON.parse(saved.plan);
    assert.deepEqual(pinned.mcp_approvals,approval);
    assert.equal(pinned.mcp_write_execution_approved,true);
    assert.equal(pinned.mcp_connection_generation,0);
    assert.equal((await publishApproved()).published_version_id,published.published_version_id);
    await service.portalConnectionRevoke();
    await assert.rejects(()=>publishApproved(),/portal_connection_revoked/);
    await service.portalConnectionEnable();
    const newVersion=await publishApproved();
    assert.notEqual(newVersion.published_version_id,published.published_version_id);
    assert.equal(JSON.parse(String((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(newVersion.published_version_id) as {plan:string}).plan)).mcp_connection_generation,1);
  }finally{sqlite.close();}
});

const appendSchema={type:'object',properties:{
  note_id:{type:'string'},content:{type:'string',minLength:1}},
  required:['note_id','content'],
  '$schema':'https://json-schema.org/draft/2020-12/schema'};
const appendTool={name:'ima_append_note',inputSchema:appendSchema,
  annotations:{readOnlyHint:false,destructiveHint:false}};
const appendDefinition=(note_id='7521947772530780',content='Reviewed append content')=>({
  version:1,name:'Reviewed IMA append',steps:[{id:'append',uses:'mcp.call',
    with:{endpoint,tool:'ima_append_note',scope:'write',
      input_schema:appendSchema,arguments:{note_id,content}}}],
});
test('only exact source-reviewed append note schema and bounded literal inputs are accepted',async()=>{
  assert.equal(reviewedWriteTool(appendTool),true);
  assert.equal(reviewedWriteArguments({note_id:'7521947772530780',content:'safe'},'ima_append_note'),true);
  for(const args of [
    {note_id:'',content:'safe'},
    {note_id:'not-an-actual-id',content:'safe'},
    {note_id:'7521947772530780',content:''},
    {note_id:'7521947772530780',content:'x'.repeat(2049)},
    {note_id:{ref:'inputs.note'},content:'safe'},
    {note_id:'7521947772530780',content:{ref:'steps.a.output'}},
    {note_id:'7521947772530780',content:'safe',folder_id:'private'},
  ]){
    assert.equal(reviewedWriteArguments(args,'ima_append_note'),false);
    await assert.rejects(()=>compilePlan({version:1,name:'bad append',steps:[
      {id:'append',uses:'mcp.call',with:{...appendDefinition().steps[0].with,arguments:args}},
    ]}),/unreviewed_write_operation/);
  }
  for(const altered of [
    {...appendTool,name:'append_note'},
    {...appendTool,annotations:{readOnlyHint:true,destructiveHint:false}},
    {...appendTool,annotations:{readOnlyHint:false,destructiveHint:true}},
    {...appendTool,inputSchema:{...appendSchema,required:['content']}},
    {...appendTool,inputSchema:{...appendSchema,properties:{
      ...appendSchema.properties,folder_id:{type:'string'}}}},
  ])assert.equal(reviewedWriteTool(altered),false);
  const contracts=await reviewedPortalWriteTools([upstream,appendTool]);
  assert.deepEqual(contracts.map(x=>x.tool),['ima_create_note','ima_append_note']);
  assert.deepEqual(contracts[1].arguments,{note_id:'0000000000000000',
    content:'Owner-reviewed append content'});
  assert.equal(contracts[1].schema_digest,await toolSchemaDigest(appendSchema));
  assert.deepEqual((await reviewedPortalWriteTools([upstream,appendTool,appendTool]))
    .map(x=>x.tool),['ima_create_note']);
  const compiled=await compilePlan(appendDefinition());
  assert.equal(compiled.plan.steps[0].with.scope,'write');
  assert.equal(compiled.plan.steps[0].with.schema_digest,await toolSchemaDigest(appendSchema));
  await assert.rejects(()=>compilePlan({...appendDefinition(),steps:[
    appendDefinition().steps[0],{...appendDefinition().steps[0],id:'append_again'}]}),
    /excessive_mcp_write_steps/);
  assert.deepEqual(contracts.map(x=>x.tool),
    ['ima_create_note','ima_append_note']);

});

test('append requires its own exact immutable write grant and fresh Connection generation',async()=>{
  const {sqlite,service}=fixture();
  try{
    const draft=await service.create(JSON.stringify(appendDefinition()));
    const ownGrant={endpoint,tool:'ima_append_note',scope:'write' as const,
      schema_digest:await toolSchemaDigest(appendSchema)};
    const foreignGrant={...ownGrant,tool:'ima_create_note'};
    const publish=(g=[ownGrant],allow=true)=>service.publish(
      draft.workflow_id,1,g,true,false,[],[],[],false,[],false,allow);
    await assert.rejects(()=>publish([foreignGrant]),/external_approval_required/);
    await assert.rejects(()=>publish([ownGrant],false),/mcp_write_approval_required/);
    const version=await publish();
    const original=sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(version.published_version_id) as {plan:string};
    const plan=JSON.parse(original.plan);
    assert.equal(plan.mcp_write_execution_approved,true);
    assert.deepEqual(plan.mcp_approvals,[ownGrant]);
    await service.portalConnectionRevoke();
    await assert.rejects(()=>publish(),/portal_connection_revoked/);
    await service.portalConnectionEnable();
    const next=await publish();
    assert.notEqual(next.published_version_id,version.published_version_id);
  }finally{sqlite.close();}
});


// Current production Portal-synced GitHub Actions workflow_dispatch schema.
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

test('reviewed GitHub dispatch admits exact Portal schema and literal bounded target and inputs',async()=>{
  assert.equal(REVIEWED_DISPATCH_TOOL,'github-actions_workflow_dispatch');
  assert.equal(reviewedWriteTool(dispatchTool),true);
  assert.equal(reviewedWriteArguments(dispatchArgs,REVIEWED_DISPATCH_TOOL),true);
  assert.equal(reviewedWriteArguments({...dispatchArgs,inputs:{mode:'better_stack_daily'}},REVIEWED_DISPATCH_TOOL),true);
  const {inputs,...withoutInputs}=dispatchArgs;
  assert.equal(reviewedWriteArguments(withoutInputs,REVIEWED_DISPATCH_TOOL),true);
  for(const bad of [
    {...dispatchArgs,repo:{ref:'inputs.repo'}},{...dispatchArgs,repo:'owner/../repo'},
    {...dispatchArgs,workflow:'../daily-report.yml'},{...dispatchArgs,ref:'../main'},
    {...dispatchArgs,inputs:{mode:{ref:'inputs.mode'}}},{...dispatchArgs,inputs:{ref:'inputs.dynamic'}},
    {...dispatchArgs,inputs:{not:'literal'}},{...dispatchArgs,inputs:{mode:123}},
    {...dispatchArgs,inputs:{mode:'x'.repeat(1001)}},{...dispatchArgs,inputs:Array(26).fill('x')},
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
  const discovered=await reviewedPortalWriteTools([upstream,dispatchTool]);
  assert.deepEqual(discovered.map(x=>x.tool),['ima_create_note',REVIEWED_DISPATCH_TOOL]);
  assert.deepEqual(discovered[1].arguments,{repo:'owner/repo',workflow:'example.yml',ref:'main',inputs:{}});
  assert.equal(discovered[1].schema_digest,await toolSchemaDigest(dispatchSchema));
  assert.deepEqual(await reviewedPortalWriteTools([dispatchTool,dispatchTool]),[]);
  const {plan}=await compilePlan(dispatchDefinition());
  assert.equal(plan.triggers?.[0].type,'cron');
  assert.deepEqual(plan.steps[0].with.arguments,dispatchArgs);
  await assert.rejects(()=>compilePlan({...dispatchDefinition(),steps:[
    dispatchDefinition().steps[0],{...dispatchDefinition().steps[0],id:'again'}]}),/excessive_mcp_write_steps/);
});

test('scheduled dispatch still requires its exact write grant and owner risk acceptance',async()=>{
  const {sqlite,service}=fixture();
  try{
    const draft=await service.create(JSON.stringify(dispatchDefinition()));
    const ownGrant={endpoint,tool:REVIEWED_DISPATCH_TOOL,scope:'write' as const,
      schema_digest:await toolSchemaDigest(dispatchSchema)};
    const validate=await service.validateDefinition(JSON.stringify(dispatchDefinition()));
    assert.equal(validate.valid,true);
    assert.deepEqual((validate as {required_approvals?:unknown}).required_approvals,[ownGrant]);
    const publish=(grants=[ownGrant],risk=true,allow=true)=>service.publish(
      draft.workflow_id,1,grants,risk,false,[],[],[],false,[],false,allow);
    await assert.rejects(()=>publish([{...ownGrant,tool:'ima_create_note'}]),/external_approval_required/);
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
