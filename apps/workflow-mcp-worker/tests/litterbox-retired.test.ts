import test from 'node:test';
import assert from 'node:assert/strict';
import {compilePlan} from '../src/plan-compiler.ts';
import {cloudflareActionManifest} from '../src/cloudflare-action-contract.ts';
import {runPublishedCloudflareAction} from '../src/cloudflare-action-executor.ts';
import {publishedRunInterface} from '../src/published-run-interface.ts';
import type {Plan,Step} from '../src/plan.ts';
import type {Env} from '../src/store.ts';

test('old Litterbox contract is readable, but new Plans and execution refuse it',async()=>{
 const manifest=await cloudflareActionManifest('litterbox');
 const step={id:'upload',uses:'action.run',needs:[],with:{executor:'cloudflare',
  provider:'litterbox',action:manifest.action,contract_digest:manifest.contract_digest,
  input:{file_name:{ref:'inputs.file_name'},size_bytes:{ref:'inputs.size_bytes'},
   sha256:{ref:'inputs.sha256'},time:{ref:'inputs.time'}}}} as unknown as Step;
 const plan={version:1,name:'Historical',steps:[step]} as Plan;
 await assert.rejects(compilePlan(plan),/litterbox_action_retired/);
 const view=publishedRunInterface(plan,'11111111-1111-4111-8111-111111111111');
 assert.equal(view.kind,'retired_action');
 assert.equal((view as {available?:boolean}).available,false);
 const result=await runPublishedCloudflareAction({} as Env,plan,step,
   '22222222-2222-4222-8222-222222222222');
 assert.deepEqual(result,{status:'failed',error_code:'litterbox_action_retired'});
});
