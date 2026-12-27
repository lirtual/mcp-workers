import test from 'node:test';
import assert from 'node:assert/strict';
import YAML from 'yaml';
import {WorkflowService} from '../src/store.ts';
import {canonical} from '../src/cloudflare-action-contract.ts';
const deployment='11111111-1111-4111-8111-111111111111';
const manifest={executor:'cloudflare',provider:'json',action:'json.report',version:1,
 source_repository:'lirtual/actions',service:'cloudflare-actions',entrypoint:'ActionsEntrypoint',
 side_effect:'none',input_schema:{type:'object',additionalProperties:false,
  required:['message'],properties:{message:{type:'string',maxLength:100}}},
 output_schema:{type:'object',additionalProperties:false,
  required:['status'],properties:{status:{enum:['accepted','rejected','unknown']}}},
};
const digest=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(manifest))));
const contract_digest=Array.from(new Uint8Array(digest),x=>x.toString(16).padStart(2,'0')).join('');
const provider={listActions:async()=>[{action_id:'json.report'}],
 getContract:async()=>({manifest,contract_digest,deployment_id:deployment})};
const service=new WorkflowService({ACTIONS:provider} as any);
const definition=(input:unknown)=>JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'report',steps:[{
 id:'report',uses:'action.run',with:{action_id:'json.report',input},
}]});
test('single action_id compiles to reviewed Cloudflare JSON Action and persists contract',async()=>{
 const result=await service.validateDefinition(definition({message:'hello'}));
 assert.equal(result.valid,true,JSON.stringify(result));
 assert.equal((result as {reviewed_actions?:Array<{action_id:string}>}).reviewed_actions?.[0]?.action_id,'json.report');
});
test('a new side effect compiles from the Provider contract without a Consumer name',async()=>{
 const marked={...manifest,action:'json.mark',side_effect:'record_audited_marker'};
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(marked))));
 const markedDigest=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
 const markedProvider={listActions:async()=>[{action_id:'json.mark'}],
  getContract:async()=>({manifest:marked,contract_digest:markedDigest,deployment_id:deployment})};
 const markedService=new WorkflowService({ACTIONS:markedProvider} as any);
 const result=await markedService.validateDefinition(JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'mark',steps:[{
  id:'mark',uses:'action.run',with:{action_id:'json.mark',input:{message:'hello'}},
 }]}));
 assert.equal(result.valid,true,JSON.stringify(result));
 assert.equal((result as {reviewed_actions?:Array<{action_id:string}>}).reviewed_actions?.[0]?.action_id,'json.mark');
});
test('generic input rejects extra fields and missing required fields before Publish',async()=>{
 for(const input of [{message:'ok',secret:'unreviewed'},{wrong:'missing'},
  {message:'x'.repeat(101)}]){
   const result=await service.validateDefinition(definition(input));
   assert.equal(result.valid,false,JSON.stringify(result));
 }
});

test('input references from Run are allowed but undeclared output fields are not',async()=>{
 const variable=await service.validateDefinition(definition({message:{ref:'inputs.message'}}));
 assert.equal(variable.valid,true,JSON.stringify(variable));
 const leak=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'report',steps:[
  {id:'report',uses:'action.run',with:{action_id:'json.report',input:{message:'hello'}}},
  {id:'emit',uses:'result.emit',needs:['report'],with:{data:{ref:'steps.report.output.secret'}}},
 ]});
 const rejected=await service.validateDefinition(leak);
 assert.equal(rejected.valid,false,JSON.stringify(rejected));
 assert.equal(rejected.issues[0]?.code,'unknown_output_field');
});

test('reviewed generic Action supports a bounded larger input without changing legacy defaults',async()=>{
 const input={message:'中文'.repeat(4000)};
 const extended={...manifest,max_input_bytes:24576,input_schema:{...manifest.input_schema,properties:{message:{type:'string'}}}};
 const legacy={...extended}; delete (legacy as Partial<typeof extended>).max_input_bytes;
 const validate=async (contract:object,payload:unknown)=>{
   const contract_digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
     new TextEncoder().encode(JSON.stringify(canonical(contract))))),x=>x.toString(16).padStart(2,'0')).join('');
   return new WorkflowService({ACTIONS:{...provider,getContract:async()=>({manifest:contract,contract_digest,deployment_id:deployment})}} as any)
    .validateDefinition(definition(payload));
 };
 assert.equal((await validate(legacy,input)).valid,false);
 assert.equal((await validate(extended,input)).valid,true);
 assert.equal((await validate(extended,{message:'中'.repeat(8192)})).valid,false);
 for(const invalid of [0,-1,1.5,24577,'24576',null]){
   await assert.rejects(()=>validate({...extended,max_input_bytes:invalid},{message:'short'}),/cloudflare_action_catalog_untrusted/);
 }
});

test('generic discovery refuses caller-owned invocation metadata and unbounded error declarations',async()=>{
 for(const change of [
  ...['invocation_id','deployment_id','contract_digest','input_digest'].map(k=>({
   input_schema:{...manifest.input_schema,properties:{...manifest.input_schema.properties,[k]:{type:'string'}}}})),
  ...[[],['E_OK','E_OK'],['raw message'],['x'.repeat(81)],Array.from({length:33},(_,i)=>'E_'+i)].map(error_codes=>({error_codes})),
 ]){
  const changed={...manifest,...change};
  const pin=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
   new TextEncoder().encode(JSON.stringify(canonical(changed))))),x=>x.toString(16).padStart(2,'0')).join('');
  const svc=new WorkflowService({ACTIONS:{...provider,getContract:async()=>({manifest:changed,contract_digest:pin,deployment_id:deployment})}} as any);
  await assert.rejects(()=>svc.validateDefinition(definition({message:'ok'})),/cloudflare_action_catalog_untrusted/);
 }
});
test('ordinary reviewed output is allowed as generic input, undeclared protected fields are not',async()=>{
 const make=(field:string)=>JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'reference',steps:[
  {id:'source',uses:'result.emit',with:{data:{status:'accepted'}}},
  {id:'target',needs:['source'],uses:'action.run',with:{action_id:'json.report',input:{message:{ref:'steps.source.output.'+field}}}},
 ]});
 const allowed=await service.validateDefinition(make('status'));
 assert.equal(allowed.valid,true,JSON.stringify(allowed));
 for(const field of ['credential','session_url','bytes','input_digest']){
  const result=await service.validateDefinition(make(field));
  assert.equal(result.valid,false);
  assert.equal(result.issues[0]?.code,'unknown_output_field');
 }
});

test('public Provider binding inherits the reviewed field and validates native JSON before admission',async()=>{
 const {resolvePublicActionDefinition}=await import('../src/public-action-definition.ts');
 const {compilePublicPlan}=await import('../src/plan-compiler.ts');
 const {checkCloudflarePublicAdmission,materializeCloudflarePublicInput}=await import('../src/cloudflare-public-inputs.ts');
 const {resolveWorkflowParameters}=await import('../src/workflow-parameters.ts');
 const source={version:1,triggers:[{type:'manual' as const}],name:'report',parameters:{message:{bind:{step:'report',input:'message'},minLength:1}},
  steps:[{id:'report',uses:'action.run',with:{action_id:'json.report',input:{}}}]};
 const resolved=await resolvePublicActionDefinition(JSON.stringify(source),{ACTIONS:provider} as any);
 const {plan}=await compilePublicPlan(resolved.definition,resolved.manifests);
 assert.deepEqual(plan.parameters?.message,{type:'string',required:true,minLength:1,maxLength:100});
 const values=resolveWorkflowParameters(plan,{message:'hello'});
 assert.doesNotThrow(()=>checkCloudflarePublicAdmission(plan,plan.steps[0],values));
 assert.throws(()=>resolveWorkflowParameters(plan,{message:'x'.repeat(101)}),/invalid_input_constraint/);
 assert.deepEqual(materializeCloudflarePublicInput({a:{ref:'inputs.a'},b:{ref:'inputs.b'},literal:false},{a:''}),{a:'',literal:false});
});

test('typed email content can bind but the reviewed recipient remains a literal',async()=>{
 const {resolvePublicActionDefinition}=await import('../src/public-action-definition.ts');
 const {compilePublicPlan}=await import('../src/plan-compiler.ts');
 const {checkCloudflarePublicAdmission}=await import('../src/cloudflare-public-inputs.ts');
 const email={...manifest,action:'email.send',provider:'email',
  side_effect:'send_email_to_account_verified_recipient',max_input_bytes:80,
  input_schema:{type:'object',additionalProperties:false,required:['to','subject'],
   properties:{to:{type:'string',pattern:'@'},subject:{type:'string',minLength:1},text:{type:'string'},html:{type:'string'}}}};
 const pin=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(email))))),x=>x.toString(16).padStart(2,'0')).join('');
 const actions={listActions:async()=>[{action_id:'email.send'}],
  getContract:async()=>({manifest:email,contract_digest:pin,deployment_id:deployment})};
 const env={ACTIONS:actions} as any;
 const source={version:1,triggers:[{type:'manual' as const}],name:'mail',parameters:{subject:{bind:{step:'mail',input:'subject'}},
  text:{bind:{step:'mail',input:'text'}}},
  steps:[{id:'mail',uses:'action.run',with:{action_id:'email.send',input:{to:'owner@example.test'}}}]};
 const resolved=await resolvePublicActionDefinition(JSON.stringify(source),env);
 const {plan}=await compilePublicPlan(resolved.definition,resolved.manifests);
 assert.doesNotThrow(()=>checkCloudflarePublicAdmission(plan,plan.steps[0],{subject:'Test',text:'hello'}));
 assert.throws(()=>checkCloudflarePublicAdmission(plan,plan.steps[0],{subject:'Test',text:'x'.repeat(100)}),/invalid_input_serialized_size/);
 const invalid=structuredClone(source) as any;
 delete invalid.steps[0].with.input.to;
 invalid.parameters.recipient={bind:{step:'mail',input:'to'}};
 await assert.rejects(()=>resolvePublicActionDefinition(JSON.stringify(invalid),env),/unsupported_parameter_binding/);
});

test('ordinary definitions reuse the already checked YAML/JSON document without changing compiled Plan or digest',async()=>{
 const {resolvePublicActionDefinition}=await import('../src/public-action-definition.ts');
 const {compilePublicPlan}=await import('../src/plan-compiler.ts');
 const source={version:1,triggers:[{type:'manual' as const}],name:'sample',steps:[{id:'emit',uses:'result.emit',with:{data:{value:'Order 123'}}}]};
 for(const definition of [JSON.stringify(source),`version: 1\nname: sample\ntriggers: [{type: manual}]\nsteps:\n  - id: emit\n    uses: result.emit\n    with:\n      data: { value: 'Order 123' }\n`]){
  const resolved=await resolvePublicActionDefinition(definition,{});
  assert.equal(typeof resolved.definition,'object');
  assert.deepEqual(await compilePublicPlan(resolved.definition,resolved.manifests),await compilePublicPlan(definition));
 }
 const duplicate='{"version":1,"version":1,"name":"sample","steps":[]}';
 await assert.rejects(()=>resolvePublicActionDefinition(duplicate,{}),/invalid_yaml_or_json/);
 const oversized=JSON.stringify({...source,name:'sample',steps:[{id:'emit',uses:'result.emit',with:{data:'中'.repeat(11000)}}]});
 assert.ok(oversized.length<32768&&new TextEncoder().encode(oversized).byteLength>32768);
 const result=await new WorkflowService({} as any).validateDefinition(oversized);
 assert.equal(result.valid,false);assert.equal(result.issues[0]?.code,'definition_too_large');
});


test('validating one public Action does not fetch unreferenced Provider contracts',async()=>{
 const reads:string[]=[];
 const environment={ACTIONS:{
  listActions:async()=>[{action_id:'json.other'},{action_id:'json.report'}],
  getContract:async(id:string)=>{
   reads.push(id);
   if(id!=='json.report')throw Error('unreferenced_provider_contract');
   return {manifest,contract_digest,deployment_id:deployment};
  },
 }} as any;
 const result=await new WorkflowService(environment).validateDefinition(definition({message:'hello'}));
 assert.equal(result.valid,true,JSON.stringify(result));
 assert.deepEqual(reads,['json.report']);
});

test('transformed definitions preserve the prior JSON projection and compile with one YAML parse',async t=>{
 const {resolvePublicActionDefinition}=await import('../src/public-action-definition.ts');
 const {compilePublicPlan}=await import('../src/plan-compiler.ts');
 const {normalizeParameterContract}=await import('../src/workflow-parameters.ts');
 const source=[
  'version: 1','name: normalized','triggers: [{type: manual}]','parameters: {text: {type: string}}','steps:',
  '  - id: first','    uses: result.emit','    with:','      data: &data',
  '        date: !!timestamp 2026-12-14','        bytes: !!binary aGk=',
  '        set: !!set {a: null, b: null}','        zero: -0',
  '  - id: second','    uses: result.emit','    with: {data: *data}',
 ].join('\n');
 const prior=YAML.parseDocument(source,{uniqueKeys:true,strict:true}).toJS({maxAliasCount:16});
 prior.parameters=normalizeParameterContract(prior.parameters);
 const baseline=await compilePublicPlan(JSON.stringify(prior));
 const parse=t.mock.method(YAML,'parseDocument');
 const resolved=await resolvePublicActionDefinition(source,{});
 assert.equal(typeof resolved.definition,'object');
 assert.deepEqual(await compilePublicPlan(resolved.definition,resolved.manifests),baseline);
 assert.equal(parse.mock.callCount(),1);
 const raw=resolved.definition as typeof prior;
 assert.notEqual(raw.steps[0].with.data,raw.steps[1].with.data);
 assert.equal(Object.is(raw.steps[0].with.data.zero,-0),false);
 const action=await resolvePublicActionDefinition(definition({message:'hello'}),{ACTIONS:provider} as any);
 assert.equal(typeof action.definition,'object');
 await compilePublicPlan(action.definition,action.manifests);
 assert.equal(parse.mock.callCount(),2);
});

test('transformed paths reject nonfinite numbers and preserve original and expanded UTF-8 limits',async()=>{
 const {resolvePublicActionDefinition}=await import('../src/public-action-definition.ts');
 for(const parameters of ['', 'parameters: {text: {type: string}}\n']){
  const action=parameters?'':'  - id: report\n    uses: action.run\n    with: {action_id: json.report, input: {message: hello}}\n';
  for(const invalid of ['.nan','.inf','-.inf']){
   const source='version: 1\nname: invalid\ntriggers: [{type: manual}]\n'+parameters+'steps:\n'+action+
    '  - id: emit\n    uses: result.emit\n    with: {data: '+invalid+'}\n';
   const result=await service.validateDefinition(source);
   assert.equal(result.valid,false,JSON.stringify(result));
   assert.equal(result.issues[0]?.code,'non_finite_number');
  }
 }
 const padded='version: 1\nname: size\nparameters: {}\nsteps: [{id: emit, uses: result.emit, with: {data: ok}}]\n#'+'中'.repeat(11000);
 await assert.rejects(()=>resolvePublicActionDefinition(padded,{}),/definition_too_large/);
 const expanded='version: 1\nname: size\nparameters: {}\nsteps:\n'+
  '  - {id: first, uses: result.emit, with: {data: &data "'+'中'.repeat(6000)+'"}}\n'+
  '  - {id: second, uses: result.emit, with: {data: *data}}\n';
 assert.ok(new TextEncoder().encode(expanded).byteLength<32768);
 await assert.rejects(()=>resolvePublicActionDefinition(expanded,{}),/definition_too_large/);
});

test('Validate falls back to pinned lookup when inspected deployment identity is invalid and checks lifecycle separately',async()=>{
 const reads:Array<[string,string|undefined]>=[];
 const svc=new WorkflowService({ACTIONS:{...provider,getContract:async(id:string,pin?:string)=>{
  reads.push([id,pin]);
  if(id==='bark.send')throw Error('unavailable');
  return {manifest,contract_digest,deployment_id:pin?deployment:'11111111-1111-0111-0111-111111111111'};
 }}} as any);
 const source=JSON.stringify({...JSON.parse(definition({message:'hello'})),failure_notification:true});
 const result=await svc.validateDefinition(source);
 assert.equal(result.valid,true,JSON.stringify(result));
 assert.deepEqual(reads.map(([id])=>id).sort(),['bark.send','json.report','json.report']);
 assert.ok(reads.some(([id,pin])=>id==='json.report'&&pin===contract_digest));
 assert.ok(reads.some(([id,pin])=>id==='bark.send'&&typeof pin==='string'));
 const reviewed=(result as any).reviewed_actions;
 assert.equal(reviewed.find((x:any)=>x.action_id==='json.report').deployment_id,deployment);
 assert.equal(reviewed.find((x:any)=>x.action_id==='bark.send').deployment_id,null);
});
