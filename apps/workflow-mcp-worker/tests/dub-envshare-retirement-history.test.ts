import assert from 'node:assert/strict';
import test from 'node:test';
import {createHash} from 'node:crypto';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {auxiliaryBarkStepId} from '../src/plan.ts';
import {settleVerifiedAuxiliaryBusiness,verifiedAuxiliaryBusinessOutput} from '../src/auxiliary-bark-recovery.ts';
import {cloudflareActionManifest} from '../src/cloudflare-action-contract.ts';
import {WorkflowService,type Env} from '../src/store.ts';
import type {Plan} from '../src/plan.ts';

const workflowId='11111111-1111-4111-8111-111111111111';
const versionId='22222222-2222-4222-8222-222222222222';
const runId='33333333-3333-4333-8333-333333333333';
const sha=(value:string)=>createHash('sha256').update(value).digest('hex');
const oldDigest={dub:'7affc30ef28efc869a264e6ad5b7bc86226991a15be5d59f5447f0ad26919a20',
 envshare:'15c76abb4ebe16edfdb24e5a63cc55fb97227ea16bc51cfccaa132126c86bb44'};

async function historicalPlan(provider:'dub'|'envshare'):Promise<Plan>{
 const bark=await cloudflareActionManifest('bark');
 const action=provider==='dub'?'dub.shorten_url':'envshare.share_text';
 const input=provider==='dub'?{url:{ref:'inputs.url'},public_stats:false}:
  {encrypted:{ref:'inputs.encrypted'},iv:{ref:'inputs.iv'},ttl:{ref:'inputs.ttl'},reads:{ref:'inputs.reads'}};
 const targetManifest={
  executor:'cloudflare',provider,action,version:1,source_repository:'lirtual/cloudflare-actions',
  service:'cloudflare-actions',entrypoint:'ActionsEntrypoint',
  side_effect:provider==='dub'?'create_public_short_link_at_dub':'store_encrypted_text_at_envshare',
  input_schema:provider==='dub'
   ?{type:'object',additionalProperties:false,required:['url'],properties:{url:{type:'string',maxLength:2048},public_stats:{type:'boolean'}}}
   :{type:'object',additionalProperties:false,required:['encrypted','iv','ttl','reads'],properties:{
      encrypted:{type:'string',maxLength:30000},iv:{type:'string',maxLength:32},ttl:{type:'integer'},reads:{type:'integer'}}},
  output_schema:provider==='dub'
   ?{type:'object',additionalProperties:false,required:['status'],properties:{status:{enum:['accepted','rejected','unknown']},short_link:{type:'string'}}}
   :{type:'object',additionalProperties:false,required:['status'],properties:{status:{enum:['accepted','rejected','unknown']},share_id:{type:'string'}}},
  contract_digest:oldDigest[provider],
 };
 return {version:1,name:provider==='dub'?'Short Link':'Secure Share',
  inputs:provider==='dub'?{url:{type:'string'}}:{encrypted:{type:'string'},iv:{type:'string'},ttl:{type:'number'},reads:{type:'number'}},
  steps:[
   {id:provider==='dub'?'shorten':'share',uses:'action.run',needs:[],with:{
    executor:'cloudflare',provider,action,contract_digest:oldDigest[provider],input}},
   {id:'notify_bark',uses:'action.run',needs:[provider==='dub'?'shorten':'share'],with:{
    executor:'cloudflare',provider:'bark',action:'bark.send_notification',
    contract_digest:bark.contract_digest,input:{notification:{body:'Completed'}}}},
  ],
  cloudflare_execution_approved:true,
  cloudflare_action_approvals:[
   {executor:'cloudflare',provider,action,contract_digest:oldDigest[provider],deployment_id:versionId},
   {executor:'cloudflare',provider:'bark',action:'bark.send_notification',
    contract_digest:bark.contract_digest,deployment_id:versionId},
  ],
  cloudflare_action_contracts:{
   [provider==='dub'?'shorten':'share']:targetManifest,
   notify_bark:bark as unknown as Record<string,unknown>,
  }};
}

async function fixture(t:test.TestContext,options:{
 plan:Plan;inputs?:Record<string,unknown>;result?:unknown;outcome?:string;start?:string;
 native?:'missing'|'unavailable'|'missing_then_created';
 provider?:'retired'|'available'|'unavailable';
}){
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql',
  '0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql','0005_github_workflow_check.sql',
  '0006_action_attempt_capabilities.sql','0007_session_executions.sql','0011_awaited_child_capacity.sql',
  '0013_cloudflare_action_invocations.sql','0018_cloudflare_action_migration_fence.sql',
  '0023_execution_terminal_proof.sql','0025_trigger_context.sql'])
  sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const planJSON=JSON.stringify(options.plan),now=Date.now();
 sqlite.prepare('INSERT INTO workflows(id,name,draft,draft_revision,state,active_version_id,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?)')
  .run(workflowId,options.plan.name,planJSON,1,'active',versionId,now,now);
 sqlite.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,?)')
  .run(versionId,workflowId,'old-plan-digest',planJSON,now);
 sqlite.prepare('INSERT INTO runs(id,workflow_id,version_id,instance_id,admission_key,request_digest,inputs,start_state,outcome,result,created_at,updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)')
  .run(runId,workflowId,versionId,runId,'legacy-key',sha('{}'),JSON.stringify(options.inputs??{}),
   options.start??'started',options.outcome??'succeeded',
   options.result===undefined?null:JSON.stringify(options.result),now-1000,now-1000);
 for(const step of options.plan.steps)
  sqlite.prepare('INSERT INTO run_steps(run_id,step_id,status,output,updated_at) VALUES(?,?,?,?,?)')
   .run(runId,step.id,options.outcome??'succeeded',null,now-1000);
 const counters={create:0,get:0,write:0,contract:[] as string[],execute:0};
 const createIds:string[]=[];
 let nativeCreated=false;
 const db={prepare(sql:string){
  let args:unknown[]=[];
  return {bind(...a:unknown[]){args=a;return this;},
   async first<T>(){return (sqlite.prepare(sql).get(...args as any[])??null) as T|null;},
   async all<T>(){return {results:sqlite.prepare(sql).all(...args as any[]) as T[]};},
   async run(){counters.write++;return {meta:{changes:Number(sqlite.prepare(sql).run(...args as any[]).changes)}};}};
 }} as unknown as Env['DB'];
 const env={DB:db,WORKFLOW:{
  create(input:{id:string}){counters.create++;createIds.push(input.id);
   nativeCreated=options.native==='missing_then_created';return {};},
  get(){counters.get++;
   if(options.native==='missing_then_created'&&nativeCreated)
    return {async status(){return {status:'running'};}};
   if(options.native==='missing'||options.native==='missing_then_created')throw Error('instance.not_found');
   throw Error('native get unavailable');
  },
 },ACTIONS:{
  async getContract(action_id:string,contract_digest?:string){
   counters.contract.push(action_id);
   if(options.provider==='retired'||options.provider==='unavailable')
    throw Error(options.provider==='retired'?'action_not_found':'provider_unavailable');
   return {deployment_id:versionId,contract_digest:contract_digest??''};
  },
  async execute(){counters.execute++;return {status:'accepted',input_digest:sha('{}')};},
 }} as unknown as Env;
 return {sqlite,service:new WorkflowService(env),counters,createIds};
}

const EMAIL_CONTRACT_DIGEST='c0065f2b1ad554ab466f2f799380fc12af092f3f3dc89fbec8f5d410d47f49ef';
async function retainedPlan(provider:'bark'|'email'):Promise<Plan>{
 const bark=await cloudflareActionManifest('bark');
 const action=provider==='bark'?'bark.send_notification':'email.send';
 const contract_digest=provider==='bark'?bark.contract_digest:EMAIL_CONTRACT_DIGEST;
 const input=provider==='bark'?{notification:{body:'Retained action'}}:
  {to:'agent@example.invalid',subject:'Retained action',text:'Recovered safely'};
 return {
  version:1,name:'Retained '+provider,inputs:{},
  steps:[{id:'retained',uses:'action.run',needs:[],with:{
   executor:'cloudflare',provider,action,contract_digest,input}}],
  cloudflare_execution_approved:true,
  cloudflare_action_approvals:[{executor:'cloudflare',provider,action,contract_digest,
   deployment_id:versionId}],
 } as unknown as Plan;
}

test('historical EnvShare Plan and one-time-key Run remain inspectable but cannot replay or rebuild a link',async t=>{
 const plan=await historicalPlan('envshare');
 const f=await fixture(t,{plan,
  inputs:{encrypted:'ciphertext',iv:'iv',ttl:86400,reads:1,key_digest:'legacy-key-digest'},
  result:{status:'accepted',share_id:'1'.repeat(16)}});
 const insert=f.sqlite.prepare(`INSERT INTO cloudflare_action_invocations
  (run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,
   contract_digest,deployment_id,created_at) VALUES(?,?,?,?,?,?,?,?,?)`);
 insert.run(runId,'share','share-invocation','share-attempt','a'.repeat(64),0,
  oldDigest.envshare,versionId,Date.now()-1000);
 insert.run(runId,'notify_bark','bark-invocation','bark-attempt','b'.repeat(64),0,
  plan.steps[1]!.with.contract_digest as string,versionId,Date.now()-1000);
 f.sqlite.prepare('UPDATE run_steps SET output=? WHERE run_id=? AND step_id=?')
  .run(JSON.stringify({status:'accepted',share_id:'1'.repeat(16)}),runId,'share');
 f.sqlite.prepare('UPDATE run_steps SET output=? WHERE run_id=? AND step_id=?')
  .run(JSON.stringify({status:'accepted'}),runId,'notify_bark');
 const snapshot=()=>({
  run:f.sqlite.prepare('SELECT * FROM runs WHERE id=?').get(runId),
  steps:f.sqlite.prepare('SELECT * FROM run_steps WHERE run_id=? ORDER BY step_id').all(runId),
  receipts:f.sqlite.prepare('SELECT * FROM cloudflare_action_invocations WHERE run_id=? ORDER BY step_id').all(runId),
 });
 const before=snapshot();
 assert.equal((before.run as {execution_terminal_proof:unknown}).execution_terminal_proof,null);
 await assert.rejects(f.service.start(workflowId,{},'legacy-key'),/historical_run_cannot_be_replayed/);
 const status=await f.service.result(runId);
 assert.equal(status.status,'succeeded');
 assert.equal(status.steps.find(step=>step.step_id==='share')?.status,'succeeded');
 assert.deepEqual(status.result,{status:'accepted',share_id:'1'.repeat(16)});
 assert.equal('share_url' in status,false);
 assert.deepEqual(f.counters,{create:0,get:1,write:0,contract:[],execute:0});
 assert.deepEqual(snapshot(),before,'historical Run, business result, Steps, terminal proof, and receipts are read-only');
 assert.equal(JSON.stringify(status).includes('delivery_key'),false);
 assert.equal(JSON.stringify(status).includes('envshare.dev/unseal'),false);
});

test('historical Dub plus Bark start_unknown does not recreate after current Provider drops Dub',async t=>{
 const plan=await historicalPlan('dub');
 const f=await fixture(t,{plan,inputs:{url:'https://dub.sh/old'},outcome:'queued',
  start:'start_unknown',native:'missing',provider:'retired'});
 const result=await f.service.start(workflowId,{},'legacy-key');
 assert.equal(result.status,'start_unknown');
 assert.equal(result.start_state,'start_unknown');
 assert.deepEqual(f.counters,{create:0,get:1,write:0,
  contract:['dub.shorten_url'],execute:0});
 const saved=f.sqlite.prepare('SELECT outcome,start_state FROM runs WHERE id=?').get(runId) as
  {outcome:string;start_state:string};
 assert.deepEqual({...saved},{outcome:'queued',start_state:'start_unknown'});
});

test('retired Dub and EnvShare Bark Plans cannot enter auxiliary completion recovery',async t=>{
 for(const provider of ['dub','envshare'] as const){
  const plan=await historicalPlan(provider);
  let reads=0;
  const db={prepare(){reads++;throw Error('historical Cloudflare receipt read is forbidden');}} as
   unknown as Pick<D1Database,'prepare'>;
  assert.equal(auxiliaryBarkStepId(plan),null);
  assert.equal(await verifiedAuxiliaryBusinessOutput(db,plan,runId),null);
  assert.equal(await settleVerifiedAuxiliaryBusiness(db,plan,runId),false);
  assert.equal(reads,0);
 }
});

test('retained Bark and Email contracts permit start_unknown recovery after positive missing evidence',async t=>{
 for(const provider of ['bark','email'] as const){
  await t.test(provider,async sub=>{
   const plan=await retainedPlan(provider);
   const action=provider==='bark'?'bark.send_notification':'email.send';
   const f=await fixture(sub,{plan,outcome:'queued',start:'start_unknown',
    native:'missing_then_created',provider:'available'});
   const result=await f.service.start(workflowId,{},'legacy-key');
   assert.equal(result.status,'queued');
   assert.equal(result.start_state,'started');
   assert.deepEqual(f.createIds,[runId],'reuses the original deterministic instance ID');
   assert.deepEqual(f.counters,{create:1,get:2,write:1,contract:[action],execute:0});
   const saved=f.sqlite.prepare('SELECT outcome,start_state FROM runs WHERE id=?').get(runId) as
    {outcome:string;start_state:string};
   assert.deepEqual({...saved},{outcome:'queued',start_state:'started'});
  });
 }
});

test('temporary Provider outage preserves start_unknown and the existing recovery deadline',async t=>{
 const plan=await retainedPlan('bark');
 const f=await fixture(t,{plan,outcome:'queued',start:'start_unknown',
  native:'missing',provider:'unavailable'});
 const pending=await f.service.start(workflowId,{},'legacy-key');
 assert.equal(pending.status,'start_unknown');
 assert.equal(pending.start_state,'start_unknown');
 assert.deepEqual(f.counters,{create:0,get:1,write:0,
  contract:['bark.send_notification'],execute:0});
 const beforeExpiry=f.sqlite.prepare('SELECT outcome,start_state,error_code FROM runs WHERE id=?').get(runId);
 assert.deepEqual({...beforeExpiry},{outcome:'queued',start_state:'start_unknown',error_code:null});

 f.sqlite.prepare('UPDATE runs SET created_at=? WHERE id=?')
  .run(Date.now()-11*60*1000,runId);
 const expired=await f.service.start(workflowId,{},'legacy-key');
 assert.equal(expired.status,'indeterminate');
 assert.equal(expired.start_state,'start_unknown');
 assert.deepEqual(f.counters,{create:0,get:2,write:1,
  contract:['bark.send_notification'],execute:0});
 const afterExpiry=f.sqlite.prepare('SELECT outcome,start_state,error_code FROM runs WHERE id=?').get(runId);
 assert.deepEqual({...afterExpiry},{outcome:'indeterminate',start_state:'start_unknown',
  error_code:'start_unconfirmed'});
});
