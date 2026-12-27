import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {WorkflowService,type Env} from '../src/store.ts';
import {success,validateWorkflowTarget} from '../src/tools.ts';
import {cloudflareActionManifest} from '../src/cloudflare-action-contract.ts';
import {inspectPlanConfiguration} from '../src/plan-configuration.ts';

const validDefinition=JSON.stringify({
  version:1,triggers:[{type:'manual' as const}],name:'Inline preview',
  steps:[{id:'emit',uses:'result.emit',with:{data:{message:'ok'}}}],
});
const largeConfigurationDefinition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Large configuration diagnostics',
 steps:Array.from({length:4},(_,stepIndex)=>({id:`send${stepIndex}`,uses:'http.request',with:{
  url:'https://example.com',method:'POST',body:Object.fromEntries(Array.from({length:100},(_,index)=>[
   `value${index}`,{variable:`S${stepIndex}_CONFIG_${index}`},
  ])),
 }}))});

test('inline validation uses published compiler but never touches D1',async()=>{
  const db={prepare(){throw Error('D1 read/write must not occur');},
            batch(){throw Error('D1 write must not occur');}};
  const service=new WorkflowService({DB:db} as unknown as Env);
  const result=await validateWorkflowTarget(service,{definition:validDefinition});
  assert.equal(result.valid,true);
  assert.equal('steps' in result ? result.steps : undefined,1);
  assert.match(String('digest' in result ? result.digest : ''),/^[0-9a-f]{64}$/);
  assert.deepEqual(result.issues,[]);
});

test('inline validation reports configuration readiness separately from definition validity',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('inline validation must not touch D1');}}} as unknown as Env);
 const definition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Business configuration',inputs:{enabled:true,dynamic:'x'},steps:[
  {id:'send',uses:'http.request',if:{eq:[{ref:'inputs.enabled'},true]},with:{
   url:'https://example.com',method:'POST',
   headers:{authorization:{secret:'WEBHOOK'}},
   body:{region:{variable:'REGION'},again:{secret:'WEBHOOK'},caller:{ref:'inputs.dynamic'},expr:{ref:'inputs.dynamic'}},
  }},
 ]});
 const result=await service.validateDefinition(definition);
 assert.equal(result.valid,true);
 assert.deepEqual(result.issues,[]);
 assert.deepEqual('configuration_issues' in result?result.configuration_issues:undefined,[
  {step_id:'send',path:'/steps/0/with',configuration_name:'REGION',configuration_type:'variable',
   expected_binding_name:'VAR_REGION',code:'configuration_key_missing'},
  {step_id:'send',path:'/steps/0/with',configuration_name:'WEBHOOK',configuration_type:'secret',
   expected_binding_name:'SECRET_WEBHOOK',code:'configuration_key_missing'},
 ]);
 assert.equal('required_configuration' in result,false,'HTTP names do not alter the Task contract');
 const ready=new WorkflowService({DB:{prepare(){throw Error('inline validation must not touch D1');}},
  VAR_REGION:'',SECRET_WEBHOOK:'synthetic-secret-value'} as unknown as Env);
 const readyResult=await ready.validateDefinition(definition);
 assert.equal(readyResult.valid,true);
 assert.deepEqual(readyResult.issues,[]);
 assert.deepEqual('configuration_issues' in readyResult?readyResult.configuration_issues:undefined,[]);
 assert.equal(JSON.stringify(readyResult).includes('synthetic-secret-value'),false);
 const draftService=new WorkflowService({DB:{prepare(){return {bind(){return this;},
  async first(){return {draft:definition,draft_revision:1};}};}}} as unknown as Env);
 const draftResult=await draftService.validate('11111111-1111-4111-8111-111111111111',1);
 assert.equal(draftResult.valid,true);
 assert.deepEqual(draftResult.issues,[]);
 assert.deepEqual('configuration_issues' in draftResult?draftResult.configuration_issues:undefined,
  'configuration_issues' in result?result.configuration_issues:undefined);
 const unreadable=new WorkflowService({DB:{prepare(){throw Error('inline validation must not touch D1');}},
  VAR_REGION:'',get SECRET_WEBHOOK(){throw Error('private binding failure');}} as unknown as Env);
 const unreadableResult=await unreadable.validateDefinition(definition);
 assert.equal(unreadableResult.valid,true);
 assert.deepEqual(unreadableResult.issues,[]);
 assert.deepEqual('configuration_issues' in unreadableResult?unreadableResult.configuration_issues:undefined,[{
  step_id:'send',path:'/steps/0/with',configuration_name:'REGION',configuration_type:'variable',
  expected_binding_name:'VAR_REGION',code:'configuration_unverified',status:'unverified'},
  {step_id:'send',path:'/steps/0/with',configuration_name:'WEBHOOK',configuration_type:'secret',
   expected_binding_name:'SECRET_WEBHOOK',code:'configuration_unverified',status:'unverified'}]);
 const conflict=await service.validateDefinition(JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Binding conflict',steps:[{
  id:'send',uses:'http.request',with:{url:'https://example.com',method:'POST',
   body:{variable:{variable:'TOKEN'},secret:{secret:'TOKEN'}}},
 }]}));
 assert.equal(conflict.valid,false);
 assert.deepEqual(conflict.issues,[{code:'configuration_name_conflict',path:'/steps/0/with',
  message:'Workflow definition rejected: configuration_name_conflict'}]);
});

test('Inline and Draft Validate preserve definition results when configuration diagnostics exceed the response budget',async()=>{
 const workflowId='33333333-3333-4333-8333-333333333333';
 const db={prepare(){return {bind(){return this;},async first(){
  return {draft:largeConfigurationDefinition,draft_revision:7};
 } };}};
 const service=new WorkflowService({DB:db} as unknown as Env);
 for(const result of [await service.validateDefinition(largeConfigurationDefinition),
  await service.validate(workflowId,7)]){
  assert.equal(result.valid,true);
  assert.deepEqual(result.issues,[]);
  assert.equal('configuration_issues_truncated' in result?result.configuration_issues_truncated:undefined,true);
  assert.equal('configuration_issues_total' in result?result.configuration_issues_total:undefined,400);
  assert.ok('configuration_issues' in result&&Array.isArray(result.configuration_issues)&&result.configuration_issues.length<400);
  const response=success(result);
  assert.notEqual('isError' in response&&response.isError,true);
  assert.ok(new TextEncoder().encode(response.content[0]!.text).byteLength<64*1024);
 }
});

test('reviewed Task declarations share the binding check and preserve required_configuration shape',()=>{
 const plan={version:1,name:'Task config',steps:[{id:'backup',uses:'github.run',needs:[],with:{}}],
  github_dynamic_input_contracts:{backup:{name:'backup',type:'task',inputs:{},configuration:{variables:['REGION'],secrets:['TOKEN']}}}};
 const inspected=inspectPlanConfiguration(plan as any,{VAR_REGION:'',SECRET_TOKEN:''});
 assert.deepEqual(inspected.required_configuration,{backup:{variables:['REGION'],secrets:['TOKEN']}});
 assert.deepEqual(inspected.configuration_issues,[{step_id:'backup',path:'/steps/0/with/action',
  configuration_name:'TOKEN',configuration_type:'secret',expected_binding_name:'SECRET_TOKEN',code:'configuration_key_missing'}]);
 const invalidVariable=inspectPlanConfiguration(plan as any,{VAR_REGION:42,SECRET_TOKEN:'synthetic-secret'});
 assert.deepEqual(invalidVariable.configuration_issues,[{step_id:'backup',path:'/steps/0/with/action',
  configuration_name:'REGION',configuration_type:'variable',expected_binding_name:'VAR_REGION',code:'configuration_key_missing'}]);
 const conflict=inspectPlanConfiguration(plan as any,{VAR_REGION:'',SECRET_TOKEN:'set',VAR_TOKEN:'',});
 assert.deepEqual(conflict.configuration_issues,[{step_id:'backup',path:'/steps/0/with/action',
  configuration_name:'TOKEN',configuration_type:'variable_and_secret',
  expected_binding_names:['VAR_TOKEN','SECRET_TOKEN'],code:'configuration_name_conflict'}]);
 const foreach=inspectPlanConfiguration({...plan,steps:[{id:'batch',uses:'flow.foreach',needs:[],with:{
  template:{id:'task',uses:'github.run',with:{capability:'github.action'}},
 }}],github_dynamic_input_contracts:{batch:plan.github_dynamic_input_contracts.backup}} as any,
 {VAR_REGION:'',SECRET_TOKEN:''});
 assert.equal(foreach.configuration_issues[0]?.path,'/steps/0/template/steps/0/with/action');
 const unreadable={get SECRET_TOKEN(){throw Error('do not reveal raw runtime failure');},VAR_REGION:''};
 const unknown=inspectPlanConfiguration(plan as any,unreadable);
 assert.deepEqual(unknown.configuration_issues,[{step_id:'backup',path:'/steps/0/with/action',
  configuration_name:'REGION',configuration_type:'variable',expected_binding_name:'VAR_REGION',
  code:'configuration_unverified',status:'unverified'},
  {step_id:'backup',path:'/steps/0/with/action',configuration_name:'TOKEN',configuration_type:'secret',
   expected_binding_name:'SECRET_TOKEN',code:'configuration_unverified',status:'unverified'}]);
});

test('Publish returns current configuration diagnostics without changing publication semantics',async t=>{
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 sqlite.exec(`CREATE TABLE workflows(id TEXT PRIMARY KEY,name TEXT,draft TEXT,draft_revision INTEGER,
  active_version_id TEXT,state TEXT,deleted_at INTEGER,updated_at INTEGER);
  CREATE TABLE workflow_versions(id TEXT PRIMARY KEY,workflow_id TEXT,digest TEXT,plan TEXT,created_at INTEGER);`);
 const id='11111111-1111-4111-8111-111111111111';
 const definition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Publish configuration',steps:[{id:'send',uses:'http.request',
  with:{url:'https://example.com',headers:{authorization:{secret:'WEBHOOK'}}}}]});
 sqlite.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?)')
  .run(id,'Publish configuration',definition,1,null,'draft',null,1);
 const db={prepare(sql:string){let args:unknown[]=[];return {
  bind(...values:unknown[]){args=values;return this;},
  async first<T>(){return (sqlite.prepare(sql).get(...args as any[])??null) as T|null;},
  async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as any[]).changes)}};},
 };},async batch(statements:Array<{run:()=>Promise<{meta:{changes:number}}>}>){
  sqlite.exec('BEGIN');try{const results=[];for(const statement of statements)results.push(await statement.run());sqlite.exec('COMMIT');return results;}
  catch(error){sqlite.exec('ROLLBACK');throw error;}
 }} as unknown as Env['DB'];
 const env={DB:db} as unknown as Env;
 const service=new WorkflowService(env);
 const first=await service.publishReviewed(id,1);
 assert.equal(first.state,'active');
 assert.deepEqual('configuration_issues' in first?first.configuration_issues:undefined,[{
  step_id:'send',path:'/steps/0/with',configuration_name:'WEBHOOK',configuration_type:'secret',
  expected_binding_name:'SECRET_WEBHOOK',code:'configuration_key_missing',
 }]);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM workflow_versions').get()?.count,1);
 const reused=await service.publishReviewed(id,1);
 assert.equal(reused.published_version_id,first.published_version_id);
 assert.deepEqual('configuration_issues' in reused?reused.configuration_issues:undefined,first.configuration_issues);
 (env as unknown as Record<string,unknown>).SECRET_WEBHOOK='synthetic-value';
 const published=await service.publishReviewed(id,1);
 assert.equal(published.published_version_id,first.published_version_id);
 assert.equal(published.digest,first.digest);
 assert.deepEqual('configuration_issues' in published?published.configuration_issues:undefined,[]);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM workflow_versions').get()?.count,1);
 assert.equal(JSON.stringify(sqlite.prepare('SELECT plan FROM workflow_versions').get()).includes('synthetic-value'),false);
 Object.defineProperty(env,'SECRET_WEBHOOK',{configurable:true,get(){throw Error('private binding read failure');}});
 const unverified=await service.publishReviewed(id,1);
 assert.equal(unverified.published_version_id,first.published_version_id);
 assert.deepEqual('configuration_issues' in unverified?unverified.configuration_issues:undefined,[{
  step_id:'send',path:'/steps/0/with',configuration_name:'WEBHOOK',configuration_type:'secret',
  expected_binding_name:'SECRET_WEBHOOK',code:'configuration_unverified',status:'unverified',
 }]);

 const largeId='22222222-2222-4222-8222-222222222222';
 sqlite.prepare('INSERT INTO workflows VALUES(?,?,?,?,?,?,?,?)')
  .run(largeId,'Large configuration diagnostics',largeConfigurationDefinition,1,null,'draft',null,1);
 const largePublish=await service.publishReviewed(largeId,1);
 const toolReply=success(largePublish);
 assert.notEqual('isError' in toolReply&&toolReply.isError,true);
 const publishReply=JSON.parse(toolReply.content[0]!.text);
 assert.equal(publishReply.state,'active');
 assert.ok(publishReply.published_version_id);
 assert.equal(publishReply.configuration_issues_truncated,true);
 assert.equal(publishReply.configuration_issues_total,400);
 assert.ok(publishReply.configuration_issues.length<400);
 assert.ok(new TextEncoder().encode(JSON.stringify(publishReply)).byteLength<64*1024);
 assert.equal(sqlite.prepare('SELECT COUNT(*) AS count FROM workflow_versions WHERE workflow_id=?').get(largeId)?.count,1);
});

test('unknown capability returns stable structured issue without D1',async()=>{
  const db={prepare(){throw Error('unexpected D1 access');}};
  const service=new WorkflowService({DB:db} as unknown as Env);
  const invalid=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Invalid',
    steps:[{id:'run',uses:'shell',with:{}}]});
  const result=await validateWorkflowTarget(service,{definition:invalid});
  assert.equal(result.valid,false);
  assert.deepEqual(result.issues[0].code,'unsupported_capability');
  assert.equal(result.issues[0].path,'/steps/0/uses');
  assert.ok(result.issues[0].message);
  assert.ok(result.issues[0].suggestion);
});

test('validation target is an exclusive choice',async()=>{
  let called=0;
  const service={
    async validate(){called++;return {valid:true};},
    async validateDefinition(){called++;return {valid:true};},
  } as unknown as WorkflowService;
  const both=await validateWorkflowTarget(service,{
    workflow_id:'00000000-0000-4000-8000-000000000001',
    revision:1,definition:validDefinition,
  });
  assert.equal(both.valid,false);
  assert.equal(both.issues[0].code,'invalid_validate_target');
  assert.equal(called,0);
  assert.equal((await validateWorkflowTarget(service,{})).valid,false);
  assert.equal(called,0);
  assert.equal((await validateWorkflowTarget(service,{workflow_id:'00000000-0000-4000-8000-000000000001'})).valid,false);
  assert.equal((await validateWorkflowTarget(service,{revision:1})).valid,false);
  assert.equal(called,0);
  assert.equal((await validateWorkflowTarget(service,{workflow_id:'00000000-0000-4000-8000-000000000001',revision:1})).valid,true);
  assert.equal(called,1);
});

test('diagnostics locate unsupported trigger, Action and step field without leaking input',async()=>{
  const service=new WorkflowService({DB:{
    prepare(){throw Error('validation must not touch D1');},
  }} as unknown as Env);
  const base={version:1,triggers:[{type:'manual' as const}],name:'Inspect',steps:[{
    id:'one',uses:'result.emit',with:{data:'ok'},
  }]};
  for(const [definition,expectedCode,expectedPath] of [
    [{...base,triggers:[{type:'webhook',token_sha256:'invalid'}]},'invalid_webhook_token_hash','/triggers/0/token_sha256'],
    [{...base,steps:[{id:'one',uses:'shell',with:{}}]},'unsupported_capability','/steps/0/uses'],
    [{...base,steps:[{...base.steps[0],repeat:{times:2}}]},'unsupported_field','/steps/0/repeat'],
    [{...base,inputs:Object.fromEntries(Array.from({length:33},(_,i)=>['key'+i,i]))},
      'too_many_inputs','/inputs'],
  ] as const){
    const response=await validateWorkflowTarget(service,{definition:JSON.stringify(definition)});
    assert.equal(response.valid,false);
    assert.equal(response.issues[0].code,expectedCode);
    assert.equal(response.issues[0].path,expectedPath);
    assert.ok(response.issues[0].suggestion);
  }
  const secretKey='MySensitiveCallerTokenShouldStaySecret';
  const rejected=await validateWorkflowTarget(service,{definition:JSON.stringify({...base,[secretKey]:'secret-value'})});
  assert.equal(rejected.valid,false);
  assert.equal(rejected.issues[0].code,'unsupported_field');
  assert.equal(rejected.issues[0].path,'/');
  assert.equal(JSON.stringify(rejected).includes(secretKey),false);
  assert.equal(JSON.stringify(rejected).includes('secret-value'),false);
  const syntax=await validateWorkflowTarget(service,{definition:'name: [broken'});
  assert.equal(syntax.valid,false);
  assert.equal(syntax.issues[0].code,'invalid_yaml_or_json');
  assert.equal(syntax.issues[0].path,'/');
});

test('MCP field errors include stable paths while inline validation stays D1-free',async()=>{
  const service=new WorkflowService({DB:{
    prepare(){throw Error('inline validation touched D1');},
  }} as unknown as Env);
  const base={version:1,triggers:[{type:'manual' as const}],name:'Read',steps:[{
    id:'read',uses:'mcp.call',with:{
      endpoint:'https://mcp-portal.lirtual.dpdns.org/mcp',
      tool:'catalog_lookup',scope:'read',arguments:{limit:1},
      input_schema:{type:'object',properties:{limit:{type:'number'}}},
    },
  }]};
  for(const [property,value,code,path] of [
    ['endpoint','http://localhost/mcp','invalid_endpoint','/steps/0/with/endpoint'],
    ['tool','invalid tool!','invalid_tool','/steps/0/with/tool'],
    ['scope','write','unreviewed_write_operation','/steps/0/with'],
  ] as const){
    const malformed={...base,steps:[{...base.steps[0],
      with:{...base.steps[0].with,[property]:value}}]};
    const result=await validateWorkflowTarget(service,{definition:JSON.stringify(malformed)});
    assert.equal(result.valid,false);
    assert.equal(result.issues[0].code,code);
    assert.equal(result.issues[0].path,path);
  }
});

test('nested references pinpoint safe fields without reflecting private argument names or values',async()=>{
  const service=new WorkflowService({DB:{
    prepare(){throw Error('inline validation touched D1');},
  }} as unknown as Env);
  for(const [definition,expectedPath] of [
    [{version:1,triggers:[{type:'manual' as const}],name:'Unknown dependency',steps:[
      {id:'one',uses:'result.emit',with:{data:{ref:'steps.missing.output'}}},
    ]},'/steps/0/with/data/ref'],
    [{version:1,triggers:[{type:'manual' as const}],name:'Broken conditional',steps:[
      {id:'one',uses:'result.emit',if:{and:[true,{eq:[{ref:'steps.secret.output'},'ok']} ]},with:{data:'ok'}},
    ]},'/steps/0/if/and/1/eq/0/ref'],
    [{version:1,triggers:[{type:'manual' as const}],name:'Malformed reference',steps:[
      {id:'one',uses:'result.emit',with:{data:{ref:'bad token'}}},
    ]},'/steps/0/with/data/ref'],
  ] as const){
    const answer=await validateWorkflowTarget(service,{definition:JSON.stringify(definition)});
    assert.equal(answer.valid,false);
    assert.equal(answer.issues[0].path,expectedPath);
    assert.ok(['invalid_reference','invalid_step_reference'].includes(answer.issues[0].code));
  }
  const privateField='DoNotExposePrivateAccountNumber';
  const privateValue='DoNotExposeRawSecretValue';
  const answer=await validateWorkflowTarget(service,{definition:JSON.stringify({
    version:1,triggers:[{type:'manual' as const}],name:'Private fields',steps:[{
      id:'one',uses:'result.emit',with:{data:{[privateField]:{ref:privateValue}}},
    }],
  })});
  assert.equal(answer.valid,false);
  assert.equal(answer.issues[0].path,'/steps/0/with/data/ref');
  assert.equal(JSON.stringify(answer).includes(privateField),false);
  assert.equal(JSON.stringify(answer).includes(privateValue),false);
});


test('inline validation rejects proven missing literal output fields at the consumer reference',async()=>{
  const service=new WorkflowService({DB:{prepare(){throw Error('no D1 reads or writes');}}} as unknown as Env);
  const steps=[
    {id:'source',uses:'result.emit',with:{data:{answer:42,nested:{label:'yes'}}}},
    {id:'consumer',needs:['source'],uses:'result.emit',with:{data:{ref:'steps.source.output.field_that_does_not_exist'}}},
  ];
  const validate=async()=>validateWorkflowTarget(service,{definition:JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Static references',steps})});
  let response=await validate();
  assert.equal(response.valid,false);
  assert.equal(response.issues[0].code,'unknown_output_field');
  assert.equal(response.issues[0].path,'/steps/1/with/data/ref');
  assert.ok(response.issues[0].suggestion);
  steps[1]!.with.data={ref:'steps.source.output.nested.label'};
  response=await validate();
  assert.equal(response.valid,true);
  steps[1]!.with.data={ref:'steps.source.output.nested.absent'};
  response=await validate();
  assert.equal(response.issues[0].code,'unknown_output_field');
});

test('numeric comparison rejects proven incompatible output type, but unknown output remains allowed',async()=>{
  const service=new WorkflowService({DB:{prepare(){throw Error('no D1 access');}}} as unknown as Env);
  const source:{id:string;uses:string;with:{data:unknown}}={id:'source',uses:'result.emit',with:{data:{answer:'text'}}};
  const consumer={id:'consumer',needs:['source'],uses:'result.emit',
    if:{gt:[{ref:'steps.source.output.answer'},0]},with:{data:'ok'}};
  const validate=(steps:unknown[])=>validateWorkflowTarget(service,{definition:JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Types',steps})});
  let response=await validate([source,consumer]);
  assert.equal(response.valid,false);
  assert.equal(response.issues[0].code,'incompatible_output_type');
  assert.equal(response.issues[0].path,'/steps/1/if/gt/0/ref');
  source.with.data={answer:12};
  assert.equal((await validate([source,consumer])).valid,true);
  source.with.data='text';
  consumer.if.gt[0]={ref:'steps.source.output'};
  assert.equal((await validate([source,consumer])).issues[0].code,'incompatible_output_type');
  source.with.data={ref:'inputs.dynamic'};
  assert.equal((await validate([source,consumer])).valid,true);
});


test('reviewed closed Cloudflare output schema rejects undeclared fields but accepts declared ones',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('no D1 access');}}} as unknown as Env);
 const {contract_digest}=await cloudflareActionManifest('bark');
 const source={id:'notify',uses:'action.run',with:{executor:'cloudflare',provider:'bark',
   action:'bark.send',contract_digest,input:{notification:{body:'reviewed'}}}};
 const output={id:'done',needs:['notify'],uses:'result.emit',with:{data:{ref:'steps.notify.output.unknown_key'}}};
 const validate=()=>validateWorkflowTarget(service,{definition:JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Reviewed contract',steps:[source,output]})});
 const rejected=await validate();
 assert.equal(rejected.valid,false);
 assert.equal(rejected.issues[0].code,'unknown_output_field');
 output.with.data.ref='steps.notify.output.status';
 assert.equal((await validate()).valid,true);
});

test('untrusted MCP declared output and runtime inputs cannot be claimed as statically closed',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('no D1 access');}}} as unknown as Env);
 const definition={version:1,triggers:[{type:'manual' as const}],name:'Unknown outputs',steps:[
   {id:'call',uses:'mcp.call',with:{endpoint:'https://mcp-portal.lirtual.dpdns.org/mcp',
     tool:'catalog_lookup',scope:'read',arguments:{},input_schema:{type:'object'},
     output_schema:{type:'object',additionalProperties:false,properties:{known:{type:'string'}}}}},
   {id:'done',uses:'result.emit',needs:['call'],with:{data:{ref:'steps.call.output.other'}}},
 ]};
 assert.equal((await validateWorkflowTarget(service,{definition:JSON.stringify(definition)})).valid,true);
});


test('static output reference failures never echo arbitrary user object keys',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('no D1 access');}}} as unknown as Env);
 const key='PRIVATE_Access_Token_123';
 const result=await validateWorkflowTarget(service,{definition:JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Safe errors',steps:[
   {id:'source',uses:'result.emit',with:{data:{ok:true}}},
   {id:'done',uses:'result.emit',needs:['source'],with:{data:{[key]:{ref:'steps.source.output.no_such_field'}}}},
 ]})});
 assert.equal(result.issues[0].code,'unknown_output_field');
 assert.equal(result.issues[0].path,'/steps/1/with/data/ref');
 assert.equal(JSON.stringify(result).includes(key),false);
});

test('Create and Update reject retired public github.run syntax before any D1 write',async()=>{
 let touched=0;
 const service=new WorkflowService({DB:{prepare(){touched++;throw Error('unexpected_d1_access');}}} as unknown as Env);
 const id='11111111-1111-4111-8111-111111111111';
 for(const definition of [
  JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'legacy',steps:[{id:'old',uses:'github.run',with:{capability:'github.action'}}]}),
  'version: 1\nname: legacy\nsteps:\n  - id: batch\n    flow: foreach\n    template:\n      steps:\n        - id: old\n          uses: github.run\n',
  'version: 1\nname: legacy\nsteps:\n  - id: retry\n    flow: repeat\n    template:\n      uses: github.run\n',
 ]){
  await assert.rejects(service.create(definition),/github_run_retired_use_action_run/);
  await assert.rejects(service.update(id,1,definition),/github_run_retired_use_action_run/);
 }
 assert.equal(touched,0);
});

test('single Step sample verifies representative email logic without execution or storage',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('unexpected D1');}},
  WORKFLOW:{create(){throw Error('unexpected Run');}}} as unknown as Env);
 const definition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Sample email',steps:[
  {id:'source',uses:'result.emit',with:{data:{body:{ref:'inputs.body'}}}},
  {id:'report',uses:'result.emit',needs:['source'],
   if:{matches:[{ref:'steps.source.output.body'},'Order [0-9]+']},
   with:{require:{eq:[{ref:'inputs.enabled'},true]},data:{subject:{concat:['Received ',{extract:[{ref:'steps.source.output.body'},'Order ([0-9]+)']}]}}}}
 ]});
 const check=(sample:NonNullable<Parameters<typeof validateWorkflowTarget>[1]['sample']>)=>
  validateWorkflowTarget(service,{definition,sample});
 const body={body:'Order 123'};
 const sample={step_id:'report',inputs:{enabled:true},steps:{source:{status:'succeeded',output:body}}};
 const good=await check(sample);
 assert.equal(good.valid,true);
 assert.deepEqual('sample' in good?good.sample:null,{step_id:'report',mode:'sample',status:'checked',output:{subject:'Received 123'}});
 for(const [candidate,status,reason] of [
  [{...sample,steps:{source:{status:'succeeded',output:{body:'Nothing'}}}},'skipped','condition_false'],
  [{...sample,steps:{source:{status:'indeterminate'}}},'skipped','dependency_blocked'],
  [{...sample,inputs:{enabled:false}},'failed','result_condition_failed'],
  [{...sample,steps:{}},'unverified','missing_dependency_sample'],
  [{...sample,steps:{source:{status:'succeeded',output:{}}}},'unverified','unresolved_required_reference'],
 ] as const){
  const actual=await check(candidate);
  assert.equal(actual.valid,true);
  assert.deepEqual('sample' in actual?actual.sample:null,{step_id:'report',mode:'sample',status,reason});
 }
 assert.equal('sample' in await validateWorkflowTarget(service,{definition}),false);
 const invalid=await validateWorkflowTarget(service,{definition:'{}',sample});
 assert.equal(invalid.valid,false);
 assert.equal('sample' in invalid,false);
});

test('HTTP sample prepares real request syntax but cannot resolve runtime credentials',async()=>{
 const env={DB:{prepare(){throw Error('unexpected D1');}},SECRET_SAMPLE:'synthetic-secret-value'} as unknown as Env;
 const service=new WorkflowService(env);
 const definition=(headers:unknown)=>JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'HTTP sample',steps:[
  {id:'request',uses:'http.request',with:{url:'https://example.com/orders',method:'POST',headers,body:{message:{ref:'inputs.message'}}}}
 ]});
 const sample={step_id:'request',inputs:{message:'fixture'}};
 const good=await service.validateDefinition(definition({'x-fixture':'ok'}),sample);
 assert.equal(good.valid,true);
 assert.deepEqual('sample' in good?good.sample:null,{step_id:'request',mode:'sample',status:'checked',request:{
  url:'https://example.com/orders',method:'POST',headers:{'content-type':'application/json','x-fixture':'ok'},
  body:'{"message":"fixture"}',timeout_ms:12000,redirect:'manual'}});
 const unknown=await service.validateDefinition(definition({'x-token':{secret:'SAMPLE'}}),sample);
 assert.equal(unknown.valid,true);
 assert.deepEqual('sample' in unknown?unknown.sample:null,{step_id:'request',mode:'sample',status:'unverified',reason:'runtime_secret_not_resolved'});
 assert.equal(JSON.stringify('sample' in unknown?unknown.sample:null).includes('synthetic-secret-value'),false);
});

test('ordinary Bark sample normalizes content and rejects a wrong field type without dispatch',async()=>{
 const service=new WorkflowService({DB:{prepare(){throw Error('unexpected D1');}},
  ACTIONS:{execute(){throw Error('unexpected notification');}}} as unknown as Env);
 const {contract_digest}=await cloudflareActionManifest('bark');
 const definition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'Notification sample',steps:[
  {id:'notify',uses:'action.run',with:{executor:'cloudflare',provider:'bark',
   action:'bark.send',contract_digest,input:{notification:{body:{ref:'inputs.body'},title:{ref:'inputs.title'}}}}}
 ]});
 const evaluate=(title:unknown)=>service.validateDefinition(definition,{step_id:'notify',inputs:{body:{count:3},title}});
 const good=await evaluate('Report');
 assert.equal(good.valid,true);
 assert.deepEqual('sample' in good?good.sample:null,{step_id:'notify',mode:'sample',status:'checked',input:{body:'{"count":3}',title:'Report'}});
 const bad=await evaluate(42);
 assert.equal(bad.valid,true);
 assert.deepEqual('sample' in bad?bad.sample:null,{step_id:'notify',mode:'sample',status:'failed',reason:'invalid_bark_notification'});
});
