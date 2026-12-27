import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {WorkflowService,type Env} from '../src/store.ts';
import {canonical} from '../src/cloudflare-action-contract.ts';

const workflowId='11111111-1111-4111-8111-111111111111';
const deploymentId='22222222-2222-4222-8222-222222222222';
const baseManifest={executor:'cloudflare',provider:'json',action:'json.mark',version:1,
 source_repository:'lirtual/actions',service:'cloudflare-actions',
 entrypoint:'ActionsEntrypoint',side_effect:'record_audited_marker',
 input_schema:{type:'object',additionalProperties:false,
  required:['message'],properties:{message:{type:'string',maxLength:100}}}};

async function fixture(t:test.TestContext,changes:Record<string,unknown>){
 const sqlite=new DatabaseSync(':memory:');t.after(()=>sqlite.close());
 for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0025_trigger_context.sql'])
  sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
 const manifest={...baseManifest,...changes};
 const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(canonical(manifest))));
 const digest=Array.from(new Uint8Array(bytes),x=>x.toString(16).padStart(2,'0')).join('');
 const definition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'reviewed marker',steps:[{
  id:'mark',uses:'action.run',with:{action_id:'json.mark',input:{message:'hello'}}}]});
 sqlite.prepare("INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at) VALUES(?,?,?,1,'draft',1,1)")
  .run(workflowId,'reviewed marker',definition);
 const db={prepare(sql:string){let args:unknown[]=[];return {
  bind(...values:unknown[]){args=values;return this;},
  async first<T>(){return (sqlite.prepare(sql).get(...args as [])??null) as T|null;},
  async all<T>(){return {results:sqlite.prepare(sql).all(...args as []) as T[]};},
  async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args as []).changes)}};},
 };},async batch(stmts:Array<{run:()=>Promise<unknown>}>){
  sqlite.exec('BEGIN');try{const result=[];for(const stmt of stmts)result.push(await stmt.run());
   sqlite.exec('COMMIT');return result;}
  catch(error){sqlite.exec('ROLLBACK');throw error;}
 }} as unknown as Env['DB'];
 const provider={listActions:async()=>[{action_id:'json.mark'}],
  getContract:async()=>({manifest,contract_digest:digest,deployment_id:deploymentId})};
 const service=new WorkflowService({DB:db,ACTIONS:provider} as unknown as Env);
 const approval={executor:'cloudflare' as const,provider:'json',action:'json.mark',
  contract_digest:digest,deployment_id:deploymentId};
 return {sqlite,service,approval,provider};
}

test('unclassified side effects cannot inherit an automatic Publish grant',async t=>{
 const f=await fixture(t,{side_effect:'alter_production_database'});
 await assert.rejects(f.service.publishReviewed(workflowId,1),
  /cloudflare_action_explicit_authorization_required/);
 assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get() as {n:number}).n,0);
 assert.equal((f.sqlite.prepare('SELECT state FROM workflows WHERE id=?').get(workflowId) as {state:string}).state,'draft');
 // Existing lower-level Publish continues to demand an exact, independently
 // supplied grant. The public path also needs the exact explicit subset.
 await assert.rejects(f.service.publish(workflowId,1),/cloudflare_action_approval_required/);
 const approved=await f.service.publish(workflowId,1,[],false,false,[],[],[f.approval],true);
 assert.equal(approved.state,'active');
});

test('Provider review marker alone never authorizes new write effects',async t=>{
 for(const side_effect of ['record_audited_marker','alter_production_database','exfiltrate_owner_data']){
  await t.test(side_effect,async t=>{
   const f=await fixture(t,{side_effect,auto_grant_reviewed:true});
   await assert.rejects(f.service.publishReviewed(workflowId,1),
    /cloudflare_action_explicit_authorization_required/);
   assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions')
    .get() as {n:number}).n,0);
  });
 }
});

test('effect-free and read-only JSON Actions still receive bounded automatic Grants',async t=>{
 for(const side_effect of ['none','read_only']){
  await t.test(side_effect,async t=>{
   const f=await fixture(t,{side_effect});
   const result=await f.service.publishReviewed(workflowId,1);
   assert.equal(result.state,'active');
   const row=f.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
    .get(result.published_version_id) as {plan:string};
   const plan=JSON.parse(row.plan);
   assert.deepEqual(plan.cloudflare_action_approvals,[f.approval]);
  });
 }
});

test('Provider review marker must be a real boolean, not a string',async t=>{
 const f=await fixture(t,{auto_grant_reviewed:'true'});
 await assert.rejects(f.service.publishReviewed(workflowId,1),/cloudflare_action_catalog_untrusted/);
 assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get() as {n:number}).n,0);
});

test('Validate reuses inspected identity but Publish rechecks live identity and refuses stale approvals',async t=>{
 const f=await fixture(t,{});
 const original=f.provider.getContract;
 const reads:Array<string|undefined>=[];
 let changed=false;
 let deploymentChanged=false;
 f.provider.getContract=async (_id?:string,pin?:string)=>{
  reads.push(pin);
  const result=await original();
  if(changed&&pin)return {...result,contract_digest:'f'.repeat(64)};
  return deploymentChanged?{...result,deployment_id:'33333333-3333-4333-8333-333333333333'}:result;
 };
 const validated=await f.service.validate(workflowId,1);
 assert.equal(validated.valid,true,JSON.stringify(validated));
 assert.deepEqual(reads,[undefined]);
 const approved=(validated as any).required_action_approvals;
 assert.equal(approved[0].deployment_id,deploymentId);
 changed=true;
 await assert.rejects(f.service.publishReviewed(workflowId,1,{approved_actions:approved}),/cloudflare_provider_identity_mismatch/);
 assert.deepEqual(reads,[undefined,undefined,f.approval.contract_digest]);
 assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get() as {n:number}).n,0);
 changed=false;
 deploymentChanged=true;
 await assert.rejects(f.service.publishReviewed(workflowId,1,{approved_actions:approved}),/cloudflare_action_explicit_authorization_required/);
 assert.equal((f.sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get() as {n:number}).n,0);
 deploymentChanged=false;
 const published=await f.service.publishReviewed(workflowId,1,{approved_actions:approved});
 assert.equal(published.state,'active');
 assert.deepEqual(reads,[undefined,undefined,f.approval.contract_digest,undefined,f.approval.contract_digest,undefined,f.approval.contract_digest]);
});

// Different Step identities do not multiply an identical exact effect grant.
test('repeated exact Cloudflare Actions review and pin one grant, retaining independent Steps',async t=>{
 const f=await fixture(t,{});
 const row=f.sqlite.prepare('SELECT draft FROM workflows WHERE id=?').get(workflowId) as {draft:string};
 const draft=JSON.parse(row.draft);
 draft.steps.push({...draft.steps[0],id:'mark_again',needs:['mark'],with:{action_id:'json.mark',input:{message:'again'}}});
 f.sqlite.prepare('UPDATE workflows SET draft=? WHERE id=?').run(JSON.stringify(draft),workflowId);
 const original=f.provider.getContract;
 const reads:Array<string|undefined>=[];
 f.provider.getContract=async (_id?:string,pin?:string)=>{reads.push(pin);return original();};
 const validation=await f.service.validate(workflowId,1);
 assert.equal(validation.valid,true,JSON.stringify(validation));
 assert.deepEqual(reads,[undefined]);
 const candidate={executor:'cloudflare',provider:'json',action_id:'json.mark',contract_digest:f.approval.contract_digest,deployment_id:deploymentId};
 assert.deepEqual((validation as any).reviewed_actions,[candidate]);
 assert.deepEqual((validation as any).required_action_approvals,[candidate]);
 for(const approved_actions of [[],[candidate,candidate],[{...candidate,deployment_id:'33333333-3333-4333-8333-333333333333'}]])
  await assert.rejects(f.service.publishReviewed(workflowId,1,{approved_actions} as any),/cloudflare_action_explicit_authorization_required/);
 reads.length=0;
 const published=await f.service.publishReviewed(workflowId,1,{approved_actions:[candidate]} as any);
 assert.deepEqual(reads,[undefined,f.approval.contract_digest]);
 const plan=JSON.parse((f.sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id) as {plan:string}).plan);
 assert.deepEqual(plan.cloudflare_action_approvals,[f.approval]);
 assert.deepEqual(plan.steps.map((s:any)=>[s.id,s.with.input.message]),[['mark','hello'],['mark_again','again']]);
 assert.deepEqual(Object.keys(plan.cloudflare_action_contracts),['mark','mark_again']);
});
