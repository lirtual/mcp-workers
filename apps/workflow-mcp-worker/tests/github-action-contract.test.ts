import test from 'node:test';
import assert from 'node:assert/strict';
import {validateStaticOutputReferences} from '../src/plan-compiler.ts';
import {type Step} from '../src/plan.ts';
import { parseGitHubAction,githubActionInputSchema } from '../src/github-action-contract.ts';
import {validateGitHubActionInputs,validateForeachTaskInputTemplate} from '../src/github-action-inputs.ts';
import {reviewedGitHubAction} from '../src/github-action-review.ts';
import {reviewedGitHubOutputSource} from '../src/github-action-discovery.ts';

const valid = `name: Linux test
on:
  workflow_dispatch:
    inputs:
      attempt_id:
        type: string
        required: true
      dispatch_id:
        type: string
        required: true
      capability_id:
        type: string
        required: true
      duration_minutes:
        type: number
        required: false
        default: 10
      mode:
        type: choice
        options: [smoke, build]
        default: smoke
env:
  WORKFLOW_ACTION_TYPE: session
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    steps:
      - run: echo hello
`;

test('parses one literal native session contract', () => {
  const parsed = parseGitHubAction(valid);
  assert.equal(parsed.type, 'session');
  assert.deepEqual(parsed.inputs.mode.options, ['smoke', 'build']);
  assert.equal(parsed.inputs.duration_minutes.default, 10);
});
test('rejects missing, unknown and dynamic type', () => {
  for (const change of ['', 'other', '${{ github.ref }}']) {
    assert.throws(() => parseGitHubAction(valid.replace('WORKFLOW_ACTION_TYPE: session', 'WORKFLOW_ACTION_TYPE: ' + change)));
  }
});
test('rejects overriding action type in a step', () => {
  assert.throws(() => parseGitHubAction(valid.replace('- run: echo hello', '- run: echo hello\n        env:\n          WORKFLOW_ACTION_TYPE: task')));
});
test('rejects undeclared extra triggers', () => {
  assert.throws(() => parseGitHubAction(valid.replace('on:\n', 'on:\n  push: {}\n')));
});
test('server identity must be declared as required string but never user input', () => {
  const parsed=parseGitHubAction(valid);
  for (const key of ['attempt_id','dispatch_id','capability_id'])
    assert.equal(Object.hasOwn(parsed.inputs,key),false);
  assert.throws(() => parseGitHubAction(valid.replace('      attempt_id:', '      missing_id:')), /missing_identity_inputs/);
  assert.throws(() => parseGitHubAction(valid.replace('      attempt_id:\n        type: string\n        required: true',
    '      attempt_id:\n        type: string\n        required: false')), /reserved_input/);
  assert.throws(() => parseGitHubAction(valid.replace('default: smoke', 'default: unknown')));
  assert.throws(() => parseGitHubAction(valid.replace('default: 10', 'default: ten')));
});
test('rejects duplicate YAML mappings', () => {
  assert.throws(() => parseGitHubAction(valid + '\nenv:\n  WORKFLOW_ACTION_TYPE: task\n'));
});

test('Session enforces one job, cleanup guard =360 and user duration <=300, and bounded duration',()=>{
 for(const revised of [
   valid.replace('    timeout-minutes: 360',''),
   valid.replace('timeout-minutes: 360','timeout-minutes: 359'),
   valid.replace('timeout-minutes: 360','timeout-minutes: ${{ inputs.duration_minutes }}'),
   valid.replace('default: 10','default: 301'),
   valid.replace('default: 10','default: 0'),
   valid.replace('duration_minutes:','minutes:'),
   valid.replace('    timeout-minutes: 360','    timeout-minutes: 5'),
   valid.replace('jobs:\n  test:', 'jobs:\n  other:\n    runs-on: ubuntu-latest\n    timeout-minutes: 360\n    steps: []\n  test:'),
 ]){
  assert.notEqual(revised,valid,'negative fixture must actually change YAML');
  assert.throws(()=>parseGitHubAction(revised));
 }
 const contract=parseGitHubAction(valid);
 assert.equal(contract.inputs.duration_minutes.default,10);
});

test('declared GitHub output fields change only the reviewed business contract and remain path-bound',()=>{
 const base=parseGitHubAction(valid);
 assert.equal(base.outputKind,undefined);
 assert.equal(base.outputSchema,undefined);
 const withTailnet=parseGitHubAction(valid.replace('  WORKFLOW_ACTION_TYPE: session',
  '  WORKFLOW_ACTION_TYPE: session\n  WORKFLOW_ACTION_OUTPUT_KIND: tailnet'));
 assert.equal(withTailnet.outputKind,'tailnet');
 assert.deepEqual(Object.keys((withTailnet.outputSchema as any).properties.session.properties),
  ['recorded_state','private_hostname','github_run_id']);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/ubuntu.yml',withTailnet),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/windows.yml',withTailnet),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/chrome.yml',withTailnet),false);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/custom.yml',withTailnet),false);
 const web=parseGitHubAction(valid.replace('  WORKFLOW_ACTION_TYPE: session',
  '  WORKFLOW_ACTION_TYPE: session\n  WORKFLOW_ACTION_OUTPUT_KIND: web'));
 assert.equal(reviewedGitHubOutputSource('.github/workflows/code-server.yml',web),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/ubuntu.yml',web),false);
 for(const kind of ['custom','none']){
  assert.throws(()=>parseGitHubAction(valid.replace('  WORKFLOW_ACTION_TYPE: session',
   '  WORKFLOW_ACTION_TYPE: session\n  WORKFLOW_ACTION_OUTPUT_KIND: '+kind)),/invalid_output_declaration/);
 }
});

test('ordinary none-output Tasks are routable while retired Drop stays closed',()=>{
 const task=parseGitHubAction(valid
  .replace('  WORKFLOW_ACTION_TYPE: session',
   '  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_OUTPUT_KIND: none')
  .replace('    timeout-minutes: 360','    timeout-minutes: 15'));
 assert.equal(task.type,'task');
 assert.equal(task.outputKind,'none');
 assert.equal(reviewedGitHubOutputSource('.github/workflows/drop.yml',task),false);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/download.yml',task),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/ubuntu.yml',task),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/unreviewed.yml',task),true);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/new-task.yml',task),true);
});

test('retired GitHub encrypted-locator declaration is rejected before discovery',()=>{
 const fixture=`name: Arbitrary reviewed file Task
on:
  workflow_dispatch:
    inputs:
      attempt_id: {type: string, required: true}
      dispatch_id: {type: string, required: true}
      capability_id: {type: string, required: true}
      drop_part_0: {type: string, required: true}
      drop_part_1: {type: string, required: false, default: ''}
      drop_part_2: {type: string, required: false, default: ''}
env:
  WORKFLOW_ACTION_TYPE: task
  WORKFLOW_ACTION_OUTPUT_KIND: none
  WORKFLOW_ACTION_SELECTED_FILE: '{"delivery":"github_encrypted_locator_v1","extensions":[".html",".zip"],"max_bytes":10485760,"input_slots":["drop_part_0","drop_part_1","drop_part_2"],"consent":"cloudflare_terms_v1","receipt":"owner_claim_v1"}'
jobs:
  test:
    runs-on: ubuntu-latest
    steps: [{run: echo ok}]
`;
 assert.throws(()=>parseGitHubAction(fixture),/retired_selected_file/);
});


test('generic Action references preserve the source-reviewed web Session output boundary',async()=>{
 const web=parseGitHubAction(valid.replace('  WORKFLOW_ACTION_TYPE: session',
  '  WORKFLOW_ACTION_TYPE: session\n  WORKFLOW_ACTION_OUTPUT_KIND: web'));
 assert.equal(reviewedGitHubOutputSource('.github/workflows/code-server.yml',web),true);
 const manifest={output_schema:{type:'object',additionalProperties:false,
  required:['status'],properties:{status:{type:'string'}}}};
 const steps=(field:string):Step[]=>[
  {id:'launch',uses:'github.run',needs:[],with:{action:{inputs:{}}}},
  {id:'report',uses:'action.run',needs:['launch'],with:{provider:'json',action:'json.report',
    input:{message:{ref:'steps.launch.output.session.'+field}}}},
 ];
 await validateStaticOutputReferences(steps('session_url'),{report:manifest},{launch:web});
 for(const field of ['token','credential','private_hostname','download_url']){
  await assert.rejects(validateStaticOutputReferences(steps(field),{report:manifest},{launch:web}),
   /unknown_output_field/);
 }
});


test('dispatchable input names match declaration parsing',()=>{
 const withField=(name:string)=>valid.replace('      mode:',`      ${name}:\n        type: string\n        required: false\n      mode:`);
 for(const name of ['file-name','_filename'])assert.throws(()=>parseGitHubAction(withField(name)));
 for(const name of ['file_name','filename'])assert.equal(Object.hasOwn(parseGitHubAction(withField(name)).inputs,name),true);
});


const task=valid.replace('WORKFLOW_ACTION_TYPE: session','WORKFLOW_ACTION_TYPE: task')
 .replace('      mode:', `      links:
        type: string
        required: true
      day:
        type: string
        required: false
      enabled:
        type: boolean
        default: false
      mode:`);
const rules={duration_minutes:{type:'integer',minimum:1,maximum:300},
 links:{type:'array',items:{type:'string',minLength:1},minItems:1,maxItems:2},
 day:{format:'date'}};
const withRules=(value:unknown,yaml=task)=>yaml.replace('WORKFLOW_ACTION_TYPE: task',
 "WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_INPUT_RULES: '"+JSON.stringify(value)+"'");

test('native input rules only extend native declarations and are enforced before encoding',()=>{
 const contract=parseGitHubAction(withRules(rules));
 const schema=githubActionInputSchema(contract) as any;
 assert.deepEqual(schema.properties.duration_minutes,{type:'integer',default:10,minimum:1,maximum:300});
 assert.deepEqual(schema.properties.links,rules.links);
 assert.deepEqual(schema.properties.mode,{type:'string',enum:['smoke','build'],default:'smoke'});
 assert.deepEqual(schema.required,['links']);
 const inputs={links:['https://example.com/a','magnet:?xt=example'],day:'2028-02-29',enabled:false};
 assert.deepEqual({...validateGitHubActionInputs(contract,inputs)},{
  duration_minutes:'10',links:JSON.stringify(inputs.links),day:'2028-02-29',enabled:'false',mode:'smoke',
 });
 for(const duration_minutes of [1,300])
  assert.equal(validateGitHubActionInputs(contract,{...inputs,duration_minutes}).duration_minutes,String(duration_minutes));
 for(const invalid of [
  {links:[]},{links:['']},{links:['a','b','c']},{links:['a',false]},{links:'["a"]'},
  {duration_minutes:0},{duration_minutes:301},{duration_minutes:1.5},
  {day:'2026-02-29'},{day:'2026-04-31'},{day:'2026-1-01'},{enabled:'false'},
  {links:['x'.repeat(4096)]},{attempt_id:'forged'},
 ])assert.throws(()=>validateGitHubActionInputs(contract,{...inputs,...invalid}));
});

test('Foreach publication validates real literals, not fabricated dynamic values',()=>{
 const contract=parseGitHubAction(withRules(rules));
 const template={links:{ref:'item.value.links'},duration_minutes:{ref:'item.value.minutes'},
  day:{ref:'item.value.day'},enabled:false};
 assert.doesNotThrow(()=>validateForeachTaskInputTemplate(contract,template));
 assert.throws(()=>validateForeachTaskInputTemplate(contract,{...template,duration_minutes:0}),/invalid_constraint/);
 assert.throws(()=>validateForeachTaskInputTemplate(contract,{...template,day:{ref:'item.index'}}),/wrong_type/);
 assert.throws(()=>validateForeachTaskInputTemplate(contract,{...template,links:{ref:'inputs.urls'}}),/invalid_dynamic_input/);
 assert.throws(()=>validateForeachTaskInputTemplate(contract,{...template,missing:{ref:'item.value'}}),/unknown_input/);
 assert.throws(()=>validateForeachTaskInputTemplate(contract,{duration_minutes:1}),/required_input/);
 assert.throws(()=>validateGitHubActionInputs(contract,template),/wrong_type|invalid_duration/);
});

test('input rule declarations reject duplicate native semantics, impossible ranges and invalid defaults',()=>{
 for(const bad of [
  {duration_minutes:{type:'integer',minimum:1,maximum:0}},
  {duration_minutes:{type:'integer',minimum:0.2,maximum:0.8}},
  {duration_minutes:{type:'integer',minimum:11}},
  {duration_minutes:{type:'string'}},
  {duration_minutes:{minimum:1,default:2}},
  {mode:{enum:['smoke']}},
  {links:{type:'array',items:{type:'number'}}},
  {links:{type:'array',items:{type:'string'},minItems:-1}},
  {day:{format:'unimplemented'}},
  {day:{pattern:'['}},
  {day:{examples:[]}},
  {day:{examples:[false]}},
  {day:{pattern:'^/',examples:['wrong']}},
  {links:{type:'array',items:{type:'string',examples:['x']}}},
  {attempt_id:{minLength:1}},
  {unknown:{minLength:1}},
 ])assert.throws(()=>parseGitHubAction(withRules(bad)),/invalid_input_rules|invalid_default/);
 const withDefault=task.replace('      links:\n        type: string\n        required: true',
  '      links:\n        type: string\n        required: false\n        default: \'["a"]\'');
 const parsed=parseGitHubAction(withRules(rules,withDefault));
 assert.deepEqual((githubActionInputSchema(parsed) as any).properties.links.default,['a']);
 assert.equal(validateGitHubActionInputs(parsed,{}).links,'["a"]');
 assert.throws(()=>parseGitHubAction(withRules(rules,withDefault.replace('["a"]','[]'))),/invalid_default/);
 const shadow=withRules(rules).replace('- run: echo hello',
  '- run: echo hello\n        env:\n          WORKFLOW_ACTION_INPUT_RULES: "{}"');
 assert.throws(()=>parseGitHubAction(shadow),/shadowed_type/);
});

test('unchanged Session contract advertises the existing duration rule without changing its digest',async()=>{
 const contract=parseGitHubAction(valid);
 assert.deepEqual((githubActionInputSchema(contract) as any).properties.duration_minutes,
  {type:'integer',minimum:1,maximum:300,default:10});
 const source={repository:'lirtual/actions',repositoryId:123,workflowId:456,
  workflowPath:'.github/workflows/ubuntu.yml',commitSha:'a'.repeat(40)};
 // Exact historical hash for this unchanged native contract.
 const review=await reviewedGitHubAction({...source,contract});
 const native=JSON.stringify({inputs:{duration_minutes:{default:10,required:false,type:'number'},
  mode:{default:'smoke',options:['smoke','build'],required:false,type:'choice'}},name:'Linux test',type:'session'});
 const hash=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(native))),
  byte=>byte.toString(16).padStart(2,'0')).join('');
 assert.equal(review.contractDigest,hash);
 const first=await reviewedGitHubAction({...source,contract:parseGitHubAction(task)});
 const changed=await reviewedGitHubAction({...source,contract:parseGitHubAction(withRules(rules))});
 assert.notEqual(changed.contractDigest,first.contractDigest);
});

test('structured Task output is a source-reviewed closed shape and changes the digest',async()=>{
 const base=valid.replace('WORKFLOW_ACTION_TYPE: session','WORKFLOW_ACTION_TYPE: task');
 const schema={type:'object',additionalProperties:false,required:['verified','count'],
  properties:{verified:{type:'boolean'},count:{type:'integer',minimum:0},labels:{type:'array',items:{type:'string'}}}};
 const declare=(value:unknown)=>base.replace('WORKFLOW_ACTION_TYPE: task',
  "WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_OUTPUT_KIND: structured\n  WORKFLOW_ACTION_OUTPUT_SCHEMA: '"+JSON.stringify(value)+"'");
 const task=parseGitHubAction(declare(schema));
 assert.equal(task.outputKind,'structured');
 assert.deepEqual(task.outputSchema,schema);
 assert.equal(reviewedGitHubOutputSource('.github/workflows/custom.yml',task),true);
 const identity={repository:'owner/repo',repositoryId:1,workflowId:2,workflowPath:'.github/workflows/custom.yml',commitSha:'a'.repeat(40)};
 assert.notEqual((await reviewedGitHubAction({...identity,contract:task})).contractDigest,
   (await reviewedGitHubAction({...identity,contract:parseGitHubAction(base)})).contractDigest);
 for(const malformed of [
  {...schema,additionalProperties:true},
  {...schema,required:['missing']},
  {...schema,properties:{verified:{type:'boolean',default:false}}},
  {...schema,properties:{...schema.properties,count:{type:'integer',minimum:2,maximum:1}}},
  {...schema,properties:{...schema.properties,attempt_id:{type:'string'}}},
 ])assert.throws(()=>parseGitHubAction(declare(malformed)),/invalid_output_declaration/);
 assert.throws(()=>parseGitHubAction(declare(schema).replace('WORKFLOW_ACTION_OUTPUT_KIND: structured','WORKFLOW_ACTION_OUTPUT_KIND: none')),/invalid_output_declaration/);
 assert.throws(()=>parseGitHubAction(declare(schema).replace('- run: echo hello','- run: echo hello\n        env:\n          WORKFLOW_ACTION_OUTPUT_SCHEMA: "{}"')),/shadowed_type/);
});


test('explicit Session duration rules use the ordinary declaration and validation path',async()=>{
 const declare=(rules:unknown)=>valid.replace('WORKFLOW_ACTION_TYPE: session',
  "WORKFLOW_ACTION_TYPE: session\n  WORKFLOW_ACTION_INPUT_RULES: '"+JSON.stringify({duration_minutes:rules})+"'");
 const declared=parseGitHubAction(declare({type:'integer',minimum:5,maximum:90}));
 assert.deepEqual(declared.inputs.duration_minutes.rules,{type:'integer',minimum:5,maximum:90});
 assert.deepEqual((githubActionInputSchema(declared) as any).properties.duration_minutes,
  {type:'integer',minimum:5,maximum:90,default:10});
 assert.equal(validateGitHubActionInputs(declared,{duration_minutes:5}).duration_minutes,'5');
 assert.equal(validateGitHubActionInputs(declared,{duration_minutes:90}).duration_minutes,'90');
 assert.throws(()=>validateGitHubActionInputs(declared,{duration_minutes:4}),/invalid_constraint/);
 assert.throws(()=>validateGitHubActionInputs(declared,{duration_minutes:91}),/invalid_constraint/);
 assert.throws(()=>validateGitHubActionInputs(declared,{duration_minutes:'10'}),/wrong_type/);
 // Session execution still has an absolute physical lifetime bound.
 for(const rules of [{type:'integer',minimum:0,maximum:300},{type:'integer',minimum:1,maximum:301},
  {minimum:1,maximum:300},{type:'integer',maximum:300},{type:'integer',minimum:1}])
  assert.throws(()=>parseGitHubAction(declare(rules)),/invalid_session_duration/);
 const source={repository:'lirtual/actions',repositoryId:123,workflowId:456,
  workflowPath:'.github/workflows/ubuntu.yml',commitSha:'a'.repeat(40)};
 const legacy=parseGitHubAction(valid);
 const equivalent=parseGitHubAction(declare({type:'integer',minimum:1,maximum:300}));
 assert.deepEqual(githubActionInputSchema(equivalent),githubActionInputSchema(legacy));
 assert.equal((await reviewedGitHubAction({...source,contract:equivalent})).contractDigest,
  (await reviewedGitHubAction({...source,contract:legacy})).contractDigest);
 assert.notEqual((await reviewedGitHubAction({...source,contract:declared})).contractDigest,
  (await reviewedGitHubAction({...source,contract:legacy})).contractDigest);
});

test('Task configuration declaration is literal, flat, part of review digest, and cannot be shadowed',async()=>{
 const task=valid.replace('WORKFLOW_ACTION_TYPE: session','WORKFLOW_ACTION_TYPE: task');
 const declaration={variables:['USER'],secrets:['API_KEY']};
 const withConfig=task.replace('WORKFLOW_ACTION_TYPE: task','WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_CONFIGURATION: '+JSON.stringify(JSON.stringify(declaration)));
 const contract=parseGitHubAction(withConfig);
 assert.deepEqual(contract.configuration,declaration);
 for(const invalid of [{variables:['SAME'],secrets:['SAME']},{variables:['USER','USER'],secrets:[]},{variables:[],secrets:[]},{variables:['lowercase'],secrets:[]},{project:'old',environment:'Production',keys:[]}]){
  const yaml=task.replace('WORKFLOW_ACTION_TYPE: task','WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_CONFIGURATION: '+JSON.stringify(JSON.stringify(invalid)));
  assert.throws(()=>parseGitHubAction(yaml),/invalid_configuration_declaration/);
 }

 const source={repository:'lirtual/actions',repositoryId:123,workflowId:12,workflowPath:'.github/workflows/backup.yml',commitSha:'a'.repeat(40)};
 assert.notEqual((await reviewedGitHubAction({...source,contract})).contractDigest,(await reviewedGitHubAction({...source,contract:parseGitHubAction(task)})).contractDigest);
 assert.throws(()=>parseGitHubAction(withConfig.replace('WORKFLOW_ACTION_TYPE: task','WORKFLOW_ACTION_TYPE: session')),/invalid_configuration_declaration/);
 assert.throws(()=>parseGitHubAction(withConfig.replace('API_KEY','\x24{{ inputs.environment }}')),/invalid_configuration_declaration/);
 assert.throws(()=>parseGitHubAction(withConfig.replace('- run: echo hello','- run: echo hello\n        env:\n          WORKFLOW_ACTION_CONFIGURATION: other')),/shadowed_type/);
});
