import test from 'node:test';
import assert from 'node:assert/strict';
import {publishedRunInterface} from '../src/published-run-interface.ts';
import type {Plan} from '../src/plan.ts';

const VERSION='22222222-2222-4222-8222-222222222222';
const describe=(plan:unknown):Record<string,any>=>publishedRunInterface(plan as Plan,VERSION);

test('generic Published input values are never interpreted as type/default or echoed',()=>{
 const viewed=describe({inputs:{token:'PROD_SECRET_SHOULD_NOT_ESCAPE',limit:42},
   steps:[{uses:'result.emit',with:{data:'secret output'}}]});
 assert.equal(viewed.kind,'generic');
 assert.equal(viewed.published_version_id,VERSION);
 assert.deepEqual(viewed.inputs.token,{type:'not_declared',required:'not_declared',
   default:'not_declared'});
 assert.equal(JSON.stringify(viewed).includes('PROD_SECRET_SHOULD_NOT_ESCAPE'),false);
 assert.equal(JSON.stringify(viewed).includes('secret output'),false);
});
test('retired Litterbox Plan remains inspectable but never offers file execution',()=>{
 const raw={inputs:{},triggers:[],cloudflare_execution_approved:true,
  steps:[{uses:'action.run',needs:[],with:{executor:'cloudflare',
   provider:'litterbox',action:'litterbox.upload_file',
   input:Object.fromEntries(['file_name','size_bytes','sha256','time']
     .map(name=>[name,{ref:'inputs.'+name}]))}}]};
 const viewed=describe(raw);
 assert.equal(viewed.kind,'retired_action');
 assert.equal(viewed.available,false);
 assert.equal(viewed.reason,'litterbox_action_retired');
 assert.ok(!Object.hasOwn(viewed,'top_level_file'));
 assert.equal(describe({...raw,triggers:[{type:'cron'}]}).kind,'retired_action');
});
test('historical Drop Plan is inspectable but no longer advertises file admission',()=>{
 const raw={steps:[{id:'drop',uses:'github.run',with:{action:{
  workflowPath:'.github/workflows/drop.yml'}}}]};
 const viewed=describe(raw);
 assert.equal(viewed.kind,'retired_action');
 assert.equal(viewed.available,false);
 assert.equal(viewed.reason,'github_file_action_retired');
 assert.ok(!Object.hasOwn(viewed,'top_level_file'));
});
test('Session override only when every Published Session opts into explicit 1-300 range',()=>{
 const make=(duration:unknown,mode='explicit')=>({
   inputs:{duration_minutes:300,other:'DO_NOT_DISCLOSE'},
   steps:[{uses:'github.run',with:{action:{type:'session',inputs:{
     duration_minutes:duration,duration_mode:mode}}}}]});
 const dynamic=describe(make({ref:'inputs.duration_minutes'}));
 assert.deepEqual(dynamic.inputs.duration_minutes,{type:'integer',required:false,
   default:300,minimum:1,maximum:300});
 const literal=describe(make(300));
 assert.equal(literal.inputs.duration_minutes.type,'not_declared');
 assert.equal(describe(make({ref:'inputs.duration_minutes'},'auto'))
   .inputs.duration_minutes.type,'not_declared');
});

test('historical Chrome Profile selection is not advertised as a current input',()=>{
 const make=(mode:unknown)=>({inputs:{profile_mode:'independent'},steps:[{uses:'github.run',
  with:{action:{type:'session',workflowPath:'.github/workflows/chrome.yml',inputs:{profile_mode:mode}}}}]});
 for(const mode of ['shared','independent',{ref:'inputs.profile_mode'}])
  assert.ok(!Object.hasOwn(describe(make(mode)).inputs,'profile_mode'));
});

test('manual qualification comes from the immutable Plan, not caller inputs',()=>{
 const raw={steps:[{uses:'result.emit',with:{data:1}}]};
 // Historical Plan metadata stays readable but is not a manual grant.
 assert.equal(describe(raw).manual_admission_allowed,false);
 assert.equal(describe({...raw,triggers:[{type:'cron',schedule:'* * * * *'}]}).manual_admission_allowed,false);
 assert.equal(describe({...raw,triggers:[{type:'manual'}]}).manual_admission_allowed,true);
 assert.equal(describe({...raw,manual_admission:'explicit',triggers:[{type:'manual'}]}).manual_admission_allowed,true);
 assert.equal(describe({...raw,manual_admission:'explicit',triggers:[{type:'cron',schedule:'* * * * *'}]}).manual_admission_allowed,false);
});
