import test from 'node:test';
import assert from 'node:assert/strict';
import {parseGitHubAction,githubActionInputSchema} from '../src/github-action-contract.ts';
import {compilePublicPlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {normalizeParameterContract,intersectParameterRule,resolveWorkflowParameters,WorkflowInputError} from '../src/workflow-parameters.ts';
import {publishedRunInterface} from '../src/published-run-interface.ts';
import {resolvePublicActionDefinition} from '../src/public-action-definition.ts';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {registerAndDispatchGitHubAction} from '../src/github-action-orchestration.ts';
import {resolvePublicGitHubInputs,readGitHubTaskInputSources} from '../src/github-action-public-inputs.ts';
import {WorkflowService} from '../src/store.ts';

const basic={version:1,triggers:[{type:'manual' as const}],name:'typed',parameters:{
 text:{type:'string',required:true},limit:{type:'integer',minimum:0,maximum:300,default:0},
 active:{type:'boolean',default:false},date:{type:'string',format:'date'},
 urls:{type:'array',items:{type:'string',minLength:1},minItems:1},
 tool:{type:'string',enum:['aria2','PikPak'],default:'aria2'},
},steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.text'}}}]};
test('explicit parameters freeze defaults and constraints, not legacy input literals',async()=>{
 const {plan,digest}=await compilePublicPlan(basic);
 assert.equal(plan.inputs,undefined);
 const view=publishedRunInterface(plan,'version');
 assert.equal(view.undeclared_input_policy,'reject');
 assert.deepEqual({...view.inputs},plan.parameters);
 assert.deepEqual(resolveWorkflowParameters(plan,{text:''}),{text:'',limit:0,active:false,tool:'aria2'});
 assert.deepEqual(resolveWorkflowParameters(plan,{text:'ok',date:'2028-02-29',urls:['a']}),{text:'ok',limit:0,active:false,date:'2028-02-29',urls:['a'],tool:'aria2'});
 for(const [inputs,code,field] of [
  [{},'required_input','text'],[{text:'ok',limit:301},'invalid_input_constraint','limit'],
  [{text:'ok',limit:1.5},'invalid_input_wrong_type','limit'],
  [{text:'ok',active:'false'},'invalid_input_wrong_type','active'],
  [{text:'ok',urls:[]},'invalid_input_constraint','urls'],
  [{text:'ok',urls:['']},'invalid_input_constraint','urls'],
  [{text:'ok',date:'2026-02-29'},'invalid_input_constraint','date'],
  [{text:'ok',tool:'invalid'},'invalid_input_invalid_choice','tool'],
  [{text:'ok',other:'secret'},'unknown_input','other'],
 ] as const)assert.throws(()=>resolveWorkflowParameters(plan,inputs),e=>
  e instanceof WorkflowInputError&&e.code===code&&e.field===field);
 assert.notEqual(digest,(await compilePublicPlan({...basic,parameters:{...basic.parameters,limit:{...basic.parameters.limit,maximum:299}}})).digest);
 assert.equal(digest,(await compilePublicPlan(JSON.stringify(basic))).digest);
 await assert.rejects(()=>compilePublicPlan({...basic,inputs:{secret:'old'}}),/legacy_inputs_with_parameters/);
 await assert.rejects(()=>compilePublicPlan({...basic,steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.missing'}}}]}),/unknown_public_parameter/);
 await assert.rejects(()=>compilePublicPlan({...basic,triggers:[{type:'cron',schedule:'0 8 * * *'}]}),/cron_required_parameters/);
});

test('range and enum intersections retain only valid effective values and reject empty/default conflicts',()=>{
 const base={type:'integer',minimum:1,maximum:300,default:60,required:false};
 assert.deepEqual(intersectParameterRule('minutes',base,{minimum:10,maximum:120}),
  {...base,minimum:10,maximum:120});
 assert.deepEqual(intersectParameterRule('minutes',base,{minimum:0,maximum:400}),base);
 assert.throws(()=>intersectParameterRule('minutes',base,{maximum:50}),/invalid_parameter_default/);
 assert.throws(()=>intersectParameterRule('minutes',base,{minimum:301,maximum:400}),/empty_parameter_constraints/);
 assert.throws(()=>normalizeParameterContract({minutes:{type:'integer',minimum:0.2,maximum:0.8}}),/empty_parameter_constraints/);
 assert.deepEqual(intersectParameterRule('tool',{type:'string',enum:['aria2','PikPak'],default:'aria2'},
  {enum:['aria2','other']}).enum,['aria2']);
 assert.throws(()=>intersectParameterRule('tool',{type:'string',enum:['aria2']},{enum:['PikPak']}),/empty_parameter_constraints/);
 for(const rule of [{type:'object'},{type:'string',pattern:'['},{type:'array',items:{type:'number'}},{type:'boolean',default:'true'}])
  assert.throws(()=>normalizeParameterContract({field:rule}),PlanError);
});

const repo='lirtual/github-actions',repositoryId=1430925009,workflowId=810,ciWorkflowId=901;
const sha='a'.repeat(40),path='.github/workflows/cloud-download.yml';
const yaml=[
 'name: cloud-download','on:','  workflow_dispatch:','    inputs:',
 '      attempt_id: {type: string, required: true}',
 '      dispatch_id: {type: string, required: true}',
 '      capability_id: {type: string, required: true}',
 '      urls: {type: string, required: true}',
 '      path: {type: string, required: true}',
 '      tool: {type: choice, options: [aria2, PikPak], default: aria2}',
 'env:','  WORKFLOW_ACTION_PUBLIC: "true"','  WORKFLOW_ACTION_TYPE: task',
 '  WORKFLOW_ACTION_INPUT_RULES: \'{"urls":{"type":"array","items":{"type":"string","minLength":1},"minItems":1},"path":{"minLength":1,"examples":["/Storage/Folder"]}}\'',
 'jobs:','  run:','    runs-on: ubuntu-latest','    steps: [{run: echo synthetic}]',
].join('\n');
const env={GITHUB_DISPATCH_TOKEN:'synthetic',WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository:repo,repositoryId,ciWorkflowId})};
const base={version:1,triggers:[{type:'manual' as const}],name:'cloud-download',parameters:{
 links:{bind:{step:'download',input:'urls'},maxItems:5},
 path:{bind:{step:'download',input:'path'}},
 tool:{bind:{step:'download',input:'tool'}},
},steps:[{id:'download',uses:'action.run',with:{action_id:'github.cloud-download',input:{}}}]};
test('reviewed native Task parameters bind once, compile to refs and inherit choices without duplicate declarations',async t=>{
 const previous=globalThis.fetch; t.after(()=>{globalThis.fetch=previous;});
 globalThis.fetch=(async (request:Request)=>{
  const p=new URL(request.url).pathname;
  assert.equal(request.method,'GET');
  if(p==='/repos/'+repo)return Response.json({id:repositoryId,full_name:repo,default_branch:'main'});
  if(p.endsWith('/commits/main')||p.endsWith('/commits/'+sha))return new Response(sha);
  if(p.endsWith('/actions/workflows'))return Response.json({workflows:[{id:workflowId,path,state:'active'}]});
  if(p.endsWith('/actions/workflows/'+workflowId))return Response.json({id:workflowId,path,state:'active'});
  if(p.endsWith('/contents/'+path))return Response.json({path,encoding:'base64',content:btoa(yaml)});
  if(p.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha}});
  throw Error('unexpected request '+p);
 }) as typeof fetch;
 const resolved=await resolvePublicActionDefinition(JSON.stringify(base),env);
 const compiled=await compilePublicPlan(resolved.definition,resolved.manifests);
 assert.deepEqual(compiled.plan.parameters?.links,{type:'array',items:{type:'string',minLength:1},minItems:1,maxItems:5,required:true});
 assert.deepEqual(compiled.plan.parameters?.tool,{type:'string',enum:['aria2','PikPak'],required:false,default:'aria2'});
 assert.deepEqual(compiled.plan.parameters?.path,{type:'string',minLength:1,examples:['/Storage/Folder'],required:true});
 assert.deepEqual((compiled.plan.steps[0].with.action as any).inputs,
  {urls:{ref:'inputs.links'},path:{ref:'inputs.path'},tool:{ref:'inputs.tool'}});
 const fixture=setup(t);
 const validation=await fixture.service.validateDefinition(JSON.stringify(base));
 assert.equal(validation.valid,true,JSON.stringify(validation));
 const wf=await fixture.service.create(JSON.stringify(base));
 const approvals=(validation as any).required_action_approvals;
 await assert.rejects(()=>fixture.service.publishReviewed(wf.workflow_id,1),/github_action_approval_required/);
 const published=await fixture.service.publishReviewed(wf.workflow_id,1,{approved_actions:approvals});
 const stored=JSON.parse(fixture.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id)!.plan as string);
 assert.deepEqual(stored.parameters,compiled.plan.parameters);
 assert.deepEqual({...((await fixture.service.get(wf.workflow_id)).published_run_interface?.inputs)},compiled.plan.parameters);
 const request={links:['https://example.com/file'],path:'/download'};
 const sample=await fixture.service.validate(wf.workflow_id,1,{step_id:'download',inputs:request});
 assert.equal(sample.valid,true);
 assert.deepEqual(JSON.parse(JSON.stringify('sample' in sample?sample.sample:null)),{step_id:'download',mode:'sample',status:'checked',
  inputs:{urls:'["https://example.com/file"]',path:'/download',tool:'aria2'}});
 assert.equal(fixture.created(),0);
 const missing=await fixture.service.validate(wf.workflow_id,1,{step_id:'download',inputs:{links:request.links}});
 assert.deepEqual('sample' in missing?missing.sample:null,{step_id:'download',mode:'sample',status:'failed',reason:'required_input'});

 await assert.rejects(()=>fixture.service.start(wf.workflow_id,{links:request.links},'missing-path'),e=>e instanceof WorkflowInputError&&e.code==='required_input'&&e.field==='path');
 for(const [invalid,field] of [[{...request,links:[]},'links'],[{...request,tool:'other'},'tool'],
  [{...request,links:['x'.repeat(4096)]},'links'],[{...request,attempt_id:'fake'},undefined]] as const){
  await assert.rejects(()=>fixture.service.start(wf.workflow_id,invalid,'invalid-key'),e=>
    e instanceof WorkflowInputError&&(field===undefined||e.field===field));
 }
 assert.equal(fixture.created(),0);
 assert.equal(fixture.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,0);
 const run=await fixture.service.start(wf.workflow_id,request,'run-key');
 const row=fixture.db.prepare('SELECT inputs,request_digest FROM runs WHERE id=?').get(run.run_id)!;
 assert.deepEqual(JSON.parse(row.inputs as string),{...request,tool:'aria2'});
 const replay=await fixture.service.start(wf.workflow_id,request,'run-key');
 assert.equal(replay.run_id,run.run_id);
 await assert.rejects(()=>fixture.service.start(wf.workflow_id,{...request,tool:'aria2'},'run-key'),/idempotency_conflict/);
 assert.equal(fixture.created(),1);
 const exact=await resolvePublicGitHubInputs(stored,stored.steps[0],JSON.parse(row.inputs as string));
 assert.deepEqual({...exact},{urls:JSON.stringify(request.links),path:request.path,tool:'aria2'});
 const dispatch={runId:run.run_id,stepId:'download',attemptId:crypto.randomUUID(),dispatchId:crypto.randomUUID(),
  action:stored.github_action_approvals[0],ref:'refs/heads/main',token:'synthetic',inputs:exact,
  executorIdentity:{repository:repo,repositoryId,ciWorkflowId}};
 let posts=0;
 const http=async(req:Request)=>{
  if(req.method==='POST'){
   posts++;
   const body=await req.json() as any;
   assert.equal(body.inputs.urls,JSON.stringify(request.links));
   assert.equal(body.inputs.path,request.path);
   assert.equal(body.inputs.tool,'aria2');
   assert.equal(body.inputs.attempt_id,dispatch.attemptId);
   return Response.json({workflow_run_id:1234});
  }
  if(new URL(req.url).pathname.endsWith('/actions/workflows/ci.yml/runs'))
   return Response.json({workflow_runs:[{id:99,workflow_id:ciWorkflowId,event:'push',head_branch:'main',
    head_sha:sha,status:'completed',conclusion:'success',path:'.github/workflows/ci.yml',
    repository:{id:repositoryId},head_repository:{id:repositoryId}}]});
  return globalThis.fetch(req);
 };
 await assert.rejects(()=>registerAndDispatchGitHubAction(fixture.env.DB,{...dispatch,inputs:{...exact,path:'/forged'}},http),/publication_missing/);
 assert.equal(posts,0);
 assert.equal(fixture.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,0);
 const receipt=await registerAndDispatchGitHubAction(fixture.env.DB,dispatch,http);
 assert.equal(receipt.status,'confirmed');
 assert.equal(posts,1);
 await assert.rejects(()=>registerAndDispatchGitHubAction(fixture.env.DB,{...dispatch,attemptId:crypto.randomUUID(),dispatchId:crypto.randomUUID()},http),/not_registered/);
 assert.equal(posts,1);
 const changed=structuredClone(base) as any;changed.parameters.tool.default='PikPak';
 await fixture.service.update(wf.workflow_id,1,JSON.stringify(changed));
 const next=await fixture.service.publishReviewed(wf.workflow_id,2,{approved_actions:approvals});
 assert.notEqual(next.published_version_id,published.published_version_id);
 const old=await fixture.service.start(wf.workflow_id,request,'run-key');
 assert.equal(old.published_version_id,published.published_version_id);
 assert.deepEqual(JSON.parse(fixture.db.prepare('SELECT inputs FROM runs WHERE id=?').get(run.run_id)!.inputs as string),{...request,tool:'aria2'});

 const conflict=structuredClone(base) as any;conflict.steps[0].with.input.path='/fixed';
 await assert.rejects(()=>resolvePublicActionDefinition(JSON.stringify(conflict),env),/parameter_binding_conflict/);
 const bad=structuredClone(base) as any;bad.parameters.path.bind.input='attempt_id';
 await assert.rejects(()=>resolvePublicActionDefinition(JSON.stringify(bad),env),/invalid_parameter_binding/);
 const independent={...base,parameters:{links:{type:'array',items:{type:'string'},minItems:1,required:true},
 path:{type:'string',required:true},tool:{type:'string',enum:['aria2'],default:'aria2'}},
 steps:[{...base.steps[0],with:{...base.steps[0].with,input:{urls:{ref:'inputs.links'},path:{ref:'inputs.path'},tool:{ref:'inputs.tool'}}}}]};
 const independentPlan=await compilePublicPlan((await resolvePublicActionDefinition(JSON.stringify(independent),env)).definition);
 assert.equal(independentPlan.plan.parameters?.path.minLength,1);
 assert.deepEqual(independentPlan.plan.parameters?.tool.enum,['aria2']);
});

const mediaOptions=['video','audio','subtitles'];
const mediaRule={type:'array',items:{type:'string',enum:mediaOptions},minItems:1};
function enumArrayYAML(rule:Record<string,unknown>,nativeDefault='["video"]'){
 return yaml.replace('      path: {type: string, required: true}',
   "      media: {type: string, default: '"+nativeDefault+"'}\n      path: {type: string, required: true}")
  .replace('"urls":{"type":"array"', '"media":'+JSON.stringify(rule)+',"urls":{"type":"array"');
}
test('native input rules reject invalid nested enums and defaults without adding a scalar choice dialect',()=>{
 const contract=parseGitHubAction(enumArrayYAML(mediaRule));
 const schema=githubActionInputSchema(contract) as {properties:Record<string,unknown>};
 assert.deepEqual(schema.properties.media,{...mediaRule,default:['video']});
 assert.deepEqual(schema.properties.tool,{type:'string',enum:['aria2','PikPak'],default:'aria2'});
 for(const choices of [[],['video','video'],[1],['fake $'+'{{ expression }}'],null])
  assert.throws(()=>parseGitHubAction(enumArrayYAML({...mediaRule,items:{type:'string',enum:choices}})),/invalid_input_rules/);
 assert.throws(()=>parseGitHubAction(enumArrayYAML({...mediaRule,items:{...mediaRule.items,minLength:12}})),/invalid_input_rules/);
 assert.throws(()=>parseGitHubAction(enumArrayYAML({enum:['video']})),/invalid_input_rules/);
 for(const bad of ['[]','"video"','["missing"]','[0]'])
  assert.throws(()=>parseGitHubAction(enumArrayYAML(mediaRule,bad)),/invalid_default/);
});
test('a reviewed native enum array publishes and encodes all seven combinations; only narrowed values are admitted',async t=>{
 const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
 globalThis.fetch=(async (request:Request)=>{
  const p=new URL(request.url).pathname;
  assert.equal(request.method,'GET');
  if(p==='/repos/'+repo)return Response.json({id:repositoryId,full_name:repo,default_branch:'main'});
  if(p.endsWith('/commits/main')||p.endsWith('/commits/'+sha))return new Response(sha);
  if(p.endsWith('/actions/workflows'))return Response.json({workflows:[{id:workflowId,path,state:'active'}]});
  if(p.endsWith('/actions/workflows/'+workflowId))return Response.json({id:workflowId,path,state:'active'});
  if(p.endsWith('/contents/'+path))return Response.json({path,encoding:'base64',content:btoa(enumArrayYAML(mediaRule))});
  if(p.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha}});
  throw Error('unexpected request '+p);
 }) as typeof fetch;
 const definition={...base,parameters:{...base.parameters,media:{bind:{step:'download',input:'media'}}}};
 const f=setup(t);
 const validated=await f.service.validateDefinition(JSON.stringify(definition));
 assert.equal(validated.valid,true,JSON.stringify(validated));
 const workflow=await f.service.create(JSON.stringify(definition));
 const published=await f.service.publishReviewed(workflow.workflow_id,1,{approved_actions:(validated as any).required_action_approvals});
 const view=(await f.service.get(workflow.workflow_id)).published_run_interface;
 assert.deepEqual((view?.inputs as Record<string,unknown>)?.media,{...mediaRule,default:['video'],required:false});
 const plan=JSON.parse(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id)!.plan as string);
 const request={links:['b','a','a'],path:'Downloads/Media'};
 const encoded=async (parameters:Record<string,unknown>)=>resolvePublicGitHubInputs(plan,plan.steps[0],resolveWorkflowParameters(plan,parameters));
 assert.equal((await encoded(request)).media,'["video"]');
 for(const media of [['video'],['audio'],['subtitles'],['video','audio'],['video','subtitles'],['audio','subtitles'],['video','audio','subtitles'],['subtitles','video','video']]){
  const inputs=await encoded({...request,media});
  assert.equal(inputs.media,JSON.stringify(media));
  assert.equal(inputs.urls,'["b","a","a"]');
  assert.equal(inputs.tool,'aria2');
 }
 for(const media of [[],['other'],'video',[0],null])
  await assert.rejects(()=>f.service.start(workflow.workflow_id,{...request,media}),
   e=>e instanceof WorkflowInputError&&e.field==='media');
 await assert.rejects(()=>f.service.start(workflow.workflow_id,{...request,links:['x'.repeat(4096)]}),
  e=>e instanceof WorkflowInputError&&e.field==='links');
 assert.equal(f.created(),0);
 const narrowed={...definition,parameters:{...definition.parameters,media:{...definition.parameters.media,
  items:{type:'string',enum:['audio','video','other']},minItems:0}}};
 const resolved=await resolvePublicActionDefinition(JSON.stringify(narrowed),env);
 const narrowPlan=(await compilePublicPlan(resolved.definition,resolved.manifests)).plan;
 assert.deepEqual(narrowPlan.parameters?.media.items,{type:'string',enum:['video','audio']});
 assert.equal(narrowPlan.parameters?.media.minItems,1);
 assert.throws(()=>resolveWorkflowParameters(narrowPlan,{...request,media:['subtitles']}),/invalid_input_invalid_choice/);
 assert.throws(()=>resolveWorkflowParameters(narrowPlan,{...request,media:[]}),/invalid_input_constraint/);
});

function setup(t:test.TestContext){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const name of ['0001_s1','0014_workflow_deletion','0002_native_complete_seen',
 '0003_s3_attempt_claim','0004_s3_callback_receipts','0005_github_workflow_check',
 '0006_action_attempt_capabilities','0011_awaited_child_capacity','0020_github_action_main_sha','0025_trigger_context'])
  db.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 let creates=0;
 const config={...env,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-test',
  DB:{prepare(sql:string){let args:any[]=[];return {
   bind(...values:any[]){args=values;return this;},
   async first(){return db.prepare(sql).get(...args)??null;},
   async all(){return {results:db.prepare(sql).all(...args)};},
   async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
  };},async batch(items:any[]){return Promise.all(items.map(x=>x.run()));}},
  WORKFLOW:{async create(){creates++;},async get(){return {async status(){return {status:'running'};}};}}
 } as any;
 return {db,env:config,service:new WorkflowService(config),created:()=>creates};
}

for(const explicit of [false,true])test((explicit?'declared':'historical')+' typed Session bindings preserve Ubuntu Profile scope and validate duration',async t=>{
 const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
 const names=['ubuntu','windows','chrome','code-server','openlist'];
 const profileRule={pattern:'^(?:Default|Profile [1-9][0-9]{0,8})(?![\\s\\S])',maxLength:17};
 const sessionYaml=(name:string)=>[
  'name: '+name,'on:','  workflow_dispatch:','    inputs:',
  '      attempt_id: {type: string, required: true}',
  '      dispatch_id: {type: string, required: true}',
  '      capability_id: {type: string, required: true}',
  '      duration_minutes: {type: number, default: 300}',
  '      duration_mode: {type: choice, options: [explicit, repository], default: explicit}',
  '      session_mode: {type: choice, options: [fixed, temporary], default: fixed}',
  ...(name==='ubuntu'?['      profile_directory: {type: string, required: false}']:[]),
  'env:','  WORKFLOW_ACTION_TYPE: session','  WORKFLOW_ACTION_PUBLIC: "true"',
  ...(explicit||name==='ubuntu'?["  WORKFLOW_ACTION_INPUT_RULES: '"+JSON.stringify({
   ...(explicit?{duration_minutes:{type:'integer',minimum:1,maximum:300}}:{}),
   ...(name==='ubuntu'?{profile_directory:profileRule}:{}),
  })+"'"]:[]),
  'jobs:','  session:','    runs-on: ubuntu-latest','    timeout-minutes: 360',
  '    steps: [{run: echo synthetic}]',
 ].join('\n');
 const sources=names.map((name,i)=>({name,path:'.github/workflows/'+name+'.yml',id:workflowId+i,state:'active'}));
 globalThis.fetch=(async(req:Request)=>{
  const p=new URL(req.url).pathname;
  assert.equal(req.method,'GET');
  if(p==='/repos/'+repo)return Response.json({id:repositoryId,full_name:repo,default_branch:'main'});
  if(p.endsWith('/commits/main')||p.endsWith('/commits/'+sha))return new Response(sha);
  if(p.endsWith('/actions/workflows'))return Response.json({workflows:sources});
  const source=sources.find(s=>p.endsWith('/actions/workflows/'+s.id)||p.endsWith('/contents/'+s.path));
  if(source)return p.includes('/contents/')?Response.json({path:source.path,encoding:'base64',content:btoa(sessionYaml(source.name))}):Response.json(source);
  if(p.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha}});
  throw Error('unexpected '+p);
 }) as typeof fetch;
 const f=setup(t);
 for(const name of names){
  const definition={version:1,triggers:[{type:'manual' as const}],name,parameters:{minutes:{bind:{step:'session',input:'duration_minutes'}}},
   steps:[{id:'session',uses:'action.run',with:{action_id:'github.'+name,input:{duration_mode:'explicit'}}}]};
  const validated=await f.service.validateDefinition(JSON.stringify(definition));
  assert.equal(validated.valid,true,JSON.stringify(validated));
  const created=await f.service.create(JSON.stringify(definition));
  const p=await f.service.publishReviewed(created.workflow_id,1,{approved_actions:(validated as any).required_action_approvals});
  const plan=JSON.parse(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(p.published_version_id)!.plan as string);
  assert.deepEqual(plan.parameters.minutes,{type:'integer',minimum:1,maximum:300,default:300,required:false});
  for(const value of [0,301,1.5,'60'])await assert.rejects(()=>f.service.start(created.workflow_id,{minutes:value}),e=>e instanceof WorkflowInputError&&e.field==='minutes');
  for(const value of [1,300])assert.equal((await resolvePublicGitHubInputs(plan,plan.steps[0],{minutes:value})).duration_minutes,String(value));
  assert.equal((await resolvePublicGitHubInputs(plan,plan.steps[0],{})).duration_minutes,'300');
  const bad=structuredClone(definition);bad.parameters.minutes.bind.input='session_mode';
  await assert.rejects(()=>resolvePublicActionDefinition(JSON.stringify(bad),env),/unsupported_parameter_binding/);
  const profile=structuredClone(definition);
  profile.parameters.minutes.bind.input='profile_directory';
  if(name!=='ubuntu'){
   await assert.rejects(()=>resolvePublicActionDefinition(JSON.stringify(profile),env),/unsupported_parameter_binding/);
  }else{
   Object.assign(profile.steps[0]!.with.input,{session_mode:'fixed'});
   const selected=await f.service.validateDefinition(JSON.stringify(profile));
   assert.equal(selected.valid,true,JSON.stringify(selected));
   const target=await f.service.create(JSON.stringify(profile));
   const release=await f.service.publishReviewed(target.workflow_id,1,{approved_actions:(selected as any).required_action_approvals});
   const frozen=JSON.parse(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(release.published_version_id)!.plan as string);
   assert.equal((await resolvePublicGitHubInputs(frozen,frozen.steps[0],{minutes:'Profile 1'})).profile_directory,'Profile 1');
   assert.equal((await resolvePublicGitHubInputs(frozen,frozen.steps[0],{})).profile_directory,undefined);
   for(const invalid of ['Profile 0','Profile 012','Profile 1234567890','../Default','Default\n'])
    await assert.rejects(()=>f.service.start(target.workflow_id,{minutes:invalid}),e=>e instanceof WorkflowInputError&&e.field==='minutes');

   Object.assign(profile.steps[0]!.with.input,{session_mode:'temporary'});
   const temp=await f.service.validateDefinition(JSON.stringify(profile));
   assert.equal(temp.valid,true,JSON.stringify(temp));
   const tempWorkflow=await f.service.create(JSON.stringify(profile));
   const tempRelease=await f.service.publishReviewed(tempWorkflow.workflow_id,1,{approved_actions:(temp as any).required_action_approvals});
   const tempPlan=JSON.parse(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(tempRelease.published_version_id)!.plan as string);
   const needsProfile=(e:unknown)=>e instanceof WorkflowInputError&&e.field==='minutes'&&e.message==='github_session_profile_required';
   await assert.rejects(()=>resolvePublicGitHubInputs(tempPlan,tempPlan.steps[0],{}),needsProfile);
   await assert.rejects(()=>f.service.start(tempWorkflow.workflow_id,{}),needsProfile);
   assert.equal(f.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,0);
   assert.equal((await resolvePublicGitHubInputs(tempPlan,tempPlan.steps[0],{minutes:'Default'})).profile_directory,'Default');
   delete (profile as Partial<typeof profile>).parameters;
   Object.assign(profile.steps[0]!.with.input,{profile_directory:'Profile 1'});
   assert.equal((await f.service.validateDefinition(JSON.stringify(profile))).valid,true);
   Object.assign(profile.steps[0]!.with.input,{session_mode:undefined});
   const rejected=await f.service.validateDefinition(JSON.stringify(profile));
   assert.equal(rejected.valid,false,JSON.stringify(rejected));
   assert.match(JSON.stringify(rejected),/invalid_session_profile_binding/);
  }
 }
 assert.equal(f.created(),0);
 assert.equal(f.db.prepare('SELECT count(*) AS n FROM runs').get()?.n,0);
});

test('published Workflow output inherits the re-reviewed Action schema and never the current Draft',async t=>{
 const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
 const schema={type:'object',additionalProperties:false,required:['verified'],properties:{verified:{type:'boolean'}}};
 let source=yaml.replace('  WORKFLOW_ACTION_TYPE: task',
  "  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_OUTPUT_KIND: structured\n  WORKFLOW_ACTION_OUTPUT_SCHEMA: '"+JSON.stringify(schema)+"'");
 globalThis.fetch=(async(req:Request)=>{
  const p=new URL(req.url).pathname;
  assert.equal(req.method,'GET');
  if(p==='/repos/'+repo)return Response.json({id:repositoryId,full_name:repo,default_branch:'main'});
  if(p.endsWith('/commits/main')||p.endsWith('/commits/'+sha))return new Response(sha);
  if(p.endsWith('/actions/workflows'))return Response.json({workflows:[{id:workflowId,path,state:'active'}]});
  if(p.endsWith('/actions/workflows/'+workflowId))return Response.json({id:workflowId,path,state:'active'});
  if(p.endsWith('/contents/'+path))return Response.json({path,encoding:'base64',content:btoa(source)});
  if(p.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha}});
  throw Error('unexpected request '+p);
 }) as typeof fetch;
 const f=setup(t),definition={...base,output:{step:'download'}};
 const validation=await f.service.validateDefinition(JSON.stringify(definition));
 assert.equal(validation.valid,true,JSON.stringify(validation));
 assert.deepEqual((validation as any).output_schema,schema);
 const wf=await f.service.create(JSON.stringify(definition));
 const published=await f.service.publishReviewed(wf.workflow_id,1,{approved_actions:(validation as any).required_action_approvals});
 const stored=JSON.parse(String(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id)!.plan));
 assert.deepEqual(stored.output,{step:'download',schema});
 const view=()=>f.service.get(wf.workflow_id);
 assert.deepEqual((await view()).published_run_interface?.output_schema,schema);
 await f.service.update(wf.workflow_id,1,JSON.stringify({...base,output:null}));
 assert.deepEqual((await view()).published_run_interface?.output_schema,schema);
 for(const bad of [{step:'missing'}, {step:'download',schema}]){
  const result=await f.service.validateDefinition(JSON.stringify({...base,output:bad}));
  assert.equal(result.valid,false);
 }
 source=yaml.replace('  WORKFLOW_ACTION_TYPE: task','  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_OUTPUT_KIND: none');
 const absent=await f.service.validateDefinition(JSON.stringify(definition));
 assert.equal(absent.valid,false);
 assert.equal(absent.issues[0]?.code,'output_schema_not_declared');
 assert.equal(f.created(),0);
 assert.deepEqual((await view()).published_run_interface?.output_schema,schema);
});

test('examples annotate strings without supplying values or strengthening runtime constraints',()=>{
 const base={type:'string',required:true,minLength:2,examples:['/Storage/Folder']};
 assert.deepEqual(normalizeParameterContract({target:base}).target,base);
 const narrowed=intersectParameterRule('target',base,{maxLength:3});
 assert.equal(narrowed.examples,undefined);
 assert.deepEqual(resolveWorkflowParameters({parameters:{target:narrowed}},{target:'/a'}),{target:'/a'});
 assert.throws(()=>resolveWorkflowParameters({parameters:{target:narrowed}},{}),/required_input/);
 assert.throws(()=>normalizeParameterContract({target:{...base,examples:'bad'}}),PlanError);
});

test('direct Task output mapping uses the reviewed contract and durable successful source at dispatch',async t=>{
 const previous=globalThis.fetch;t.after(()=>{globalThis.fetch=previous;});
 const schema={type:'object',additionalProperties:false,required:['urls','path'],properties:{
   urls:{type:'array',items:{type:'string',minLength:1},minItems:1},
   path:{type:'string',minLength:1}}};
 const source=yaml.replace('  WORKFLOW_ACTION_TYPE: task',
  "  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_OUTPUT_KIND: structured\n  WORKFLOW_ACTION_OUTPUT_SCHEMA: '"+JSON.stringify(schema)+"'");
 globalThis.fetch=(async(req:Request)=>{
  const p=new URL(req.url).pathname;
  assert.equal(req.method,'GET');
  if(p==='/repos/'+repo)return Response.json({id:repositoryId,full_name:repo,default_branch:'main'});
  if(p.endsWith('/commits/main')||p.endsWith('/commits/'+sha))return new Response(sha);
  if(p.endsWith('/actions/workflows'))return Response.json({workflows:[{id:workflowId,path,state:'active'}]});
  if(p.endsWith('/actions/workflows/'+workflowId))return Response.json({id:workflowId,path,state:'active'});
  if(p.endsWith('/contents/'+path))return Response.json({path,encoding:'base64',content:btoa(source)});
  if(p.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{type:'commit',sha}});
  throw Error('unexpected request '+p);
 }) as typeof fetch;
 const f=setup(t);
 const output={urls:['https://example.com/result'],path:'/result'};
 const definition={version:1,triggers:[{type:'manual' as const}],name:'data-composition',parameters:{tool:{type:'string',enum:['aria2','PikPak'],default:'aria2'}},
  steps:[{id:'produce',uses:'action.run',with:{action_id:'github.cloud-download',input:{urls:['https://example.com/source'],path:'/source'}}},
   {id:'consume',needs:['produce'],uses:'action.run',with:{action_id:'github.cloud-download',
    input:{urls:{ref:'steps.produce.output.urls'},path:{ref:'steps.produce.output.path'},tool:{ref:'inputs.tool'}}}}]};
 const valid=await f.service.validateDefinition(JSON.stringify(definition));
 assert.equal(valid.valid,true,JSON.stringify(valid));
 for(const ref of ['steps.produce.output.missing','steps.other.output.path','steps.produce.status','steps.produce.output.constructor','steps.produce.output.urls','steps.produce.output']){
  const bad=structuredClone(definition);bad.steps[1]!.with.input.path={ref} as never;
  assert.equal((await f.service.validateDefinition(JSON.stringify(bad))).valid,false,ref);
 }
 const noParameters=structuredClone(definition) as any;
 delete noParameters.parameters;delete noParameters.steps[1].with.input.tool;
 assert.equal((await f.service.validateDefinition(JSON.stringify(noParameters))).valid,true);
 const wf=await f.service.create(JSON.stringify(definition));
 const p=await f.service.publishReviewed(wf.workflow_id,1,{approved_actions:(valid as any).required_action_approvals});
 const plan=JSON.parse(String(f.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(p.published_version_id)!.plan));
 const consumer=plan.steps[1];
 const sample=await f.service.validate(wf.workflow_id,1,{step_id:'consume',steps:{produce:{status:'succeeded',output}}});
 assert.equal(sample.valid,true);
 assert.deepEqual(JSON.parse(JSON.stringify('sample' in sample?sample.sample:null)),{
  step_id:'consume',mode:'sample',status:'checked',inputs:{urls:JSON.stringify(output.urls),path:output.path,tool:'aria2'}});
 const run=await f.service.start(wf.workflow_id,{},'composition-run');
 const read=()=>readGitHubTaskInputSources(f.env.DB,run.run_id,consumer);
 await assert.rejects(read,/input_source_unavailable/);
 const insert=f.db.prepare('INSERT INTO run_steps(run_id,step_id,status,output,updated_at) VALUES(?,?,?,?,?)');
 insert.run(run.run_id,'produce','succeeded',JSON.stringify(output),Date.now());
 const update=f.db.prepare('UPDATE run_steps SET status=?,output=? WHERE run_id=? AND step_id=?');
 const resolve=async()=>resolvePublicGitHubInputs(plan,consumer,{tool:'aria2'},await read());
 const exact=await resolve();
 assert.deepEqual({...exact},{urls:JSON.stringify(output.urls),path:output.path,tool:'aria2'});
 const dispatch={runId:run.run_id,stepId:'consume',attemptId:crypto.randomUUID(),dispatchId:crypto.randomUUID(),
  action:plan.github_action_approvals[0],ref:'refs/heads/main',token:'synthetic',inputs:exact,
  executorIdentity:{repository:repo,repositoryId,ciWorkflowId}};
 let posts=0;
 const http=async(req:Request)=>{
  if(req.method==='POST'){
   posts++;
   const body=await req.json() as any;
   assert.equal(body.inputs.path,output.path);
   assert.equal(body.inputs.urls,JSON.stringify(output.urls));
   return Response.json({workflow_run_id:1234});
  }
  if(new URL(req.url).pathname.endsWith('/actions/workflows/ci.yml/runs'))
   return Response.json({workflow_runs:[{id:99,workflow_id:ciWorkflowId,event:'push',head_branch:'main',
    head_sha:sha,status:'completed',conclusion:'success',path:'.github/workflows/ci.yml',
    repository:{id:repositoryId},head_repository:{id:repositoryId}}]});
  return globalThis.fetch(req);
 };
 for(const [status,value] of [['failed',output],['skipped',output],['indeterminate',output],['succeeded',{urls:output.urls}],['succeeded',{...output,path:17}],['succeeded',{...output,path:'x'.repeat(4097)}]] as const){
  update.run(status,JSON.stringify(value),run.run_id,'produce');
  await assert.rejects(resolve);
  await assert.rejects(()=>registerAndDispatchGitHubAction(f.env.DB,dispatch,http));
 }
 update.run('succeeded',JSON.stringify(output),run.run_id,'produce');
 await assert.rejects(()=>registerAndDispatchGitHubAction(f.env.DB,{...dispatch,inputs:{...exact,path:'/forged'}},http),/publication_missing/);
 assert.equal(posts,0);
 assert.equal(f.db.prepare('SELECT count(*) AS n FROM step_attempts').get()?.n,0);
 assert.equal((await registerAndDispatchGitHubAction(f.env.DB,dispatch,http)).status,'confirmed');
 assert.equal(posts,1);
});
