import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync,readFileSync,readdirSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';
import {parseDocument} from 'yaml';
import {parseGitHubAction} from '../src/github-action-contract.ts';
import {validateActionFieldValue} from '../src/action-input-schema.ts';

const appRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
const repoRoot=resolve(appRoot,'../..');
const providerRoot=resolve(process.env.ACTIONS_PROVIDER_ROOT||process.argv[2]||'');
assert.ok(process.env.ACTIONS_PROVIDER_ROOT||process.argv[2],
 'Set ACTIONS_PROVIDER_ROOT to a checked-out lirtual/actions repository');
const gitRevision=path=>execFileSync('git',['-C',path,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
const gitStatus=path=>execFileSync('git',['-C',path,'status','--porcelain'],{encoding:'utf8'}).trim();
const consumerSha=gitRevision(repoRoot)+(gitStatus(repoRoot)?'+working-tree':'');
const providerSha=gitRevision(providerRoot)+(gitStatus(providerRoot)?'+working-tree':'');
const providerCommitSha=providerSha.split('+')[0];
const remote=execFileSync('git',['-C',providerRoot,'remote','get-url','origin'],{encoding:'utf8'}).trim();
const remoteMatch=remote.match(/github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/);
assert.ok(remoteMatch,'Provider checkout must have its GitHub origin configured');
const providerRepository=remoteMatch[1].replace(/\.git$/,'');
const repositoryId=1; // Synthetic identity used only by the in-memory GitHub API fixture.
const token='read-only-contract-fixture';
const workflowRoot=resolve(providerRoot,'.github/workflows');
const workflowFiles=new Map(readdirSync(workflowRoot)
 .filter(name=>/\.ya?ml$/i.test(name))
 .map(name=>['.github/workflows/'+name,readFileSync(resolve(workflowRoot,name),'utf8')]));

const [{createActionDispatcher},{WorkflowService},{discoverCloudflareActionCatalog,needsExplicitCloudflareEffectGrant},
 {listAvailableGitHubActions}]=await Promise.all([
 import(pathToFileURL(resolve(providerRoot,'apps/actions-worker/src/dispatch.ts'))),
 import('../src/store.ts'),
 import('../src/action-catalog.ts'),
 import('../src/github-action-catalog.ts'),
]);

// Read checked-out GitHub Workflow files through the same Consumer discovery
// parser/catalog used at runtime. This adapter is local and pinned to the
// checkout SHA; it cannot contact GitHub or execute a workflow.
function githubApi(files,mutatePath){
 const items=[...files.keys()].map((path,index)=>({id:index+1,path,state:'active'}));
 const byId=new Map(items.map(item=>[item.id,item]));
 return async request=>{
  const url=new URL(request.url);
  const base='/repos/'+providerRepository;
  if(url.pathname===base)
   return Response.json({id:repositoryId,full_name:providerRepository,default_branch:'main'});
  if(url.pathname.startsWith(base+'/commits/')){
   assert.equal(request.headers.get('accept'),'application/vnd.github.sha');
   return new Response(providerCommitSha);
  }
  if(url.pathname===base+'/actions/workflows')
   return Response.json({workflows:items});
  const workflowMatch=url.pathname.match(new RegExp('^'+base+'/actions/workflows/(\\d+)$'));
  if(workflowMatch){
   const item=byId.get(Number(workflowMatch[1]));
   return item?Response.json(item):Response.json({message:'Not Found'},{status:404});
  }
  const contentPrefix=base+'/contents/';
  if(url.pathname.startsWith(contentPrefix)){
   const path=decodeURIComponent(url.pathname.slice(contentPrefix.length));
   const yaml=files.get(path);
   if(yaml===undefined)return Response.json({message:'Not Found'},{status:404});
   const source=path===mutatePath?yaml.replace('url: {type: string, required: true}','endpoint: {type: string, required: true}'):yaml;
   return Response.json({path,encoding:'base64',content:Buffer.from(source).toString('base64')});
  }
  if(url.pathname===base+'/git/ref/heads/main')
   return Response.json({ref:'refs/heads/main',object:{sha:providerCommitSha,type:'commit'}});
  throw Error('Unexpected mocked GitHub API request: '+url.pathname);
 };
}
const sourceIdentity=JSON.stringify({repository:providerRepository,repositoryId,ciWorkflowId:1});
const githubEnv={WORKFLOW_GITHUB_ACTION_IDENTITY:sourceIdentity,
 WORKFLOW_GITHUB_DISPATCH_TOKEN:token};
const cloudflareDispatcher=createActionDispatcher({
 CF_VERSION_METADATA:{id:'11111111-1111-4111-8111-111111111111'},
});
const providerList=await cloudflareDispatcher.listActions();
const discovered=await discoverCloudflareActionCatalog({ACTIONS:cloudflareDispatcher});
const expectedIds=providerList.map(({action_id})=>action_id).sort();
const actualIds=discovered.actions.map(({action_id})=>action_id).sort();
assert.deepEqual(actualIds,expectedIds,
 'Consumer discovery must accept each declared Provider Action and tolerate additions/removals');
const providerContractInputs=JSON.parse(readFileSync(
 resolve(providerRoot,'apps/actions-worker/tests/public-contract-inputs.json'),'utf8'));
assert.deepEqual(Object.keys(providerContractInputs).sort(),expectedIds,
 'Provider-owned contract samples must cover the real Provider catalog exactly');
const cloudflareActionsCompiled=[];
for(const action of discovered.actions){
 const contract=await cloudflareDispatcher.getContract(action.action_id);
 assert.equal(action.contract_digest,contract.contract_digest,action.action_id+' digest');
 assert.equal(action.deployment_id,contract.deployment_id,action.action_id+' deployment identity');
 assert.equal(action.manifest.source_repository,'lirtual/actions');
 assert.equal(action.manifest.service,'cloudflare-actions');
 assert.ok(action.input_schema&&typeof action.input_schema==='object',action.action_id+' input schema');
 if(action.output_schema_status==='declared')
  assert.ok(action.output_schema&&typeof action.output_schema==='object',action.action_id+' output schema');
 else
  assert.equal('output_schema' in action,false,action.action_id+' may omit output schema');
 const service=new WorkflowService({ACTIONS:cloudflareDispatcher});
 const result=await service.validateDefinition(JSON.stringify({version:1,
  name:'provider contract '+action.action_id,
  steps:[{id:'action',uses:'action.run',with:{action_id:action.action_id,
   input:providerContractInputs[action.action_id]}}]}));
 assert.equal(result.valid,true,
  action.action_id+' Consumer compile: '+JSON.stringify(result));
 assert.equal(result.reviewed_actions?.[0]?.action_id,action.action_id);
 assert.equal(result.reviewed_actions?.[0]?.contract_digest,contract.contract_digest);
 const explicit=(result.required_action_approvals??[])
  .some(grant=>grant.action_id===action.action_id);
 assert.equal(explicit,needsExplicitCloudflareEffectGrant(action.manifest),
  action.action_id+' must retain the existing effect-grant behavior');
 cloudflareActionsCompiled.push(action.action_id);
}

// Actual Provider implementations and Runner, with only the external destinations
// and platform bindings isolated. Count boundary calls, not simulated latency.
async function verifyComposedProviderActions(){
 const {DatabaseSync}=await import('node:sqlite');
 const {registerHooks}=await import('node:module');
 const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint { constructor(ctx,env){this.env=env;} }',shortCircuit:true};
  return next(specifier,context);
 }});
 const {WorkflowOrchestrator}=await import('../src/runner.ts').finally(()=>hook.deregister());
 const sqlite=new DatabaseSync(':memory:');
 const priorFetch=globalThis.fetch;
 let mode='accepted',emailCalls=0,barkCalls=0;
 const notes=[];
 const counters={list:0,contracts:0,execute:0,reads:0,writes:0,batches:0};
 const measure=async(fn)=>{for(const key of Object.keys(counters))counters[key]=0;const cpu=process.cpuUsage();const value=await fn();const used=process.cpuUsage(cpu);return {value,cost:{...counters,node_cpu_ms:Math.round((used.user+used.system)/100)/10}};};
 const deployment='11111111-1111-4111-8111-111111111111';
 const testKey='12345678901234567890123456789012';
 const dispatcher=createActionDispatcher({CF_VERSION_METADATA:{id:deployment},
  BARK_DEVICE_KEY:'12345678901234567890',BARK_ENCRYPTION_KEY:testKey,
  EMAIL_SENDER:'actions@notify.example.invalid',EMAIL:{async send(value){
   emailCalls++;assert.equal(value.to,'recipient@example.invalid');
   if(mode==='rejected')throw Object.assign(Error('fixture rejection'),{code:'E_RECIPIENT_NOT_ALLOWED'});
   if(mode==='unknown')throw Object.assign(Error('fixture uncertainty'),{code:'E_DELIVERY_FAILED'});
   return {messageId:'fixture-message-'+emailCalls};
  }}});
 globalThis.fetch=async (url,init)=>{
  assert.equal(String(url),'https://api.day.app/push');barkCalls++;
  const outer=JSON.parse(String(init.body));
  const key=await crypto.subtle.importKey('raw',new TextEncoder().encode(testKey),{name:'AES-GCM'},false,['decrypt']);
  const clear=await crypto.subtle.decrypt({name:'AES-GCM',iv:new TextEncoder().encode(outer.iv)},key,Uint8Array.from(atob(outer.ciphertext),c=>c.charCodeAt(0)));
  notes.push(JSON.parse(new TextDecoder().decode(clear)));return Response.json({code:200});
 };
 try{
  for(const file of ['0001_s1.sql','0014_workflow_deletion.sql','0016_portal_connection_revocation.sql','0002_native_complete_seen.sql','0023_execution_terminal_proof.sql','0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql','0005_github_workflow_check.sql','0011_awaited_child_capacity.sql','0012_event_wait_receipts.sql','0025_trigger_context.sql','0013_cloudflare_action_invocations.sql','0018_cloudflare_action_migration_fence.sql'])
   sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];return {bind(...values){args=values;return this;},
   async first(){counters.reads++;return sqlite.prepare(sql).get(...args)??null;},
   async all(){counters.reads++;return {results:sqlite.prepare(sql).all(...args)};},
   async run(){counters.writes++;return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};}};},
   async batch(stmts){counters.batches++;sqlite.exec('BEGIN IMMEDIATE');try{const result=[];for(const stmt of stmts)result.push(await stmt.run());sqlite.exec('COMMIT');return result;}catch(e){sqlite.exec('ROLLBACK');throw e;}}};
  const env={DB,WORKFLOW:{async create(){},async get(){return {async status(){return {status:'running'};}};}},ACTIONS:{
   async listActions(){counters.list++;return dispatcher.listActions();},
   async getContract(...args){counters.contracts++;return dispatcher.getContract(...args);},
   async execute(...args){counters.execute++;return dispatcher.execute(...args);}}};
  const service=new WorkflowService(env);
  const run=run_id=>new WorkflowOrchestrator({},env).run({payload:{run_id}},{do:async(_name,_opts,callback)=>callback()});
  const bark=(id,body,needs=[],condition)=>({id,uses:'action.run',needs,...(condition===undefined?{}:{if:condition}),with:{action_id:'bark.send_notification',input:{body}}});
  const mail=(id,needs=[])=>({id,uses:'action.run',needs,with:{action_id:'email.send',input:providerContractInputs['email.send']}});
  const create=steps=>service.create(JSON.stringify({version:1,name:'Provider composition fixture',steps}));
  const cost=[];
  for(const n of [1,2]){
   const wf=await create(Array.from({length:n},(_,i)=>bark('note_'+i,'note '+i)));
   const validated=await measure(()=>service.validate(wf.workflow_id,1));
   assert.equal(validated.value.valid,true,JSON.stringify(validated.value));
   assert.equal(validated.value.reviewed_actions.length,1);assert.equal(validated.cost.contracts,1);
   const published=await measure(()=>service.publishReviewed(wf.workflow_id,1));
   assert.equal(published.cost.contracts,2);
   const start=await service.start(wf.workflow_id,{});
   const executed=await measure(()=>run(start.run_id));
   assert.equal((await service.result(start.run_id)).status,'succeeded');
   assert.equal(executed.cost.execute,n);assert.equal(executed.cost.contracts,n);
   cost.push({steps:n,validate:validated.cost,publish:published.cost,run:executed.cost});
  }
  const wf=await create([mail('email_a'),bark('parallel','Independent'),
   bark('after_mail',{ref:'steps.email_a.output.message_id'},['email_a']),
   mail('email_b',['after_mail']),bark('never','Never',['parallel'],false),bark('blocked','Blocked',['never'])]);
  const validated=await measure(()=>service.validate(wf.workflow_id,1));
  assert.equal(validated.value.valid,true,JSON.stringify(validated.value));
  assert.equal(validated.value.reviewed_actions.length,2);assert.equal(validated.cost.contracts,2);
  const grants=validated.value.required_action_approvals;
  assert.equal(grants.length,1);assert.equal(grants[0].action_id,'email.send');
  const barkGrant=validated.value.reviewed_actions.find(g=>g.action_id==='bark.send_notification');
  for(const invalid of [[],[...grants,...grants],[...grants,barkGrant],[{...grants[0],deployment_id:'22222222-2222-4222-8222-222222222222'}],[{...grants[0],action_id:'email.other'}]])
   await assert.rejects(service.publishReviewed(wf.workflow_id,1,{approved_actions:invalid}),/cloudflare_action_explicit_authorization_required/);
  const published=await measure(()=>service.publishReviewed(wf.workflow_id,1,{approved_actions:grants}));
  assert.equal(published.cost.contracts,4);
  const plan=JSON.parse(sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.value.published_version_id).plan);
  assert.equal(plan.cloudflare_action_approvals.length,2);
  for(mode of ['accepted','rejected','unknown']){
   const start=await service.start(wf.workflow_id,{},mode);const before=emailCalls+barkCalls;
   const executed=await measure(()=>run(start.run_id));
   const result=await service.result(start.run_id);
   assert.equal(result.status,mode==='accepted'?'succeeded':mode==='rejected'?'failed':'indeterminate',JSON.stringify(result));
   const statuses=Object.fromEntries(result.steps.map(s=>[s.step_id,s.status]));
   assert.equal(statuses.parallel,'succeeded');assert.equal(statuses.never,'skipped');assert.equal(statuses.blocked,'skipped');
   assert.equal(statuses.after_mail,mode==='accepted'?'succeeded':'skipped');assert.equal(statuses.email_b,mode==='accepted'?'succeeded':'skipped');
   const expected=mode==='accepted'?4:2;
   assert.equal(emailCalls+barkCalls-before,expected);assert.equal(executed.cost.execute,expected);
   const ids=sqlite.prepare('SELECT invocation_id FROM cloudflare_action_invocations WHERE run_id=?').all(start.run_id);
   assert.equal(new Set(ids.map(x=>x.invocation_id)).size,expected);
   if(mode==='accepted')assert.ok(notes.some(n=>/^fixture-message-/.test(n.body)));
   const replay=await measure(()=>run(start.run_id));assert.equal(replay.cost.execute,0);
  }
  console.log(JSON.stringify({real_provider_composition:'pass',cost,mixed_validate:validated.cost,mixed_publish:published.cost}));
 }finally{globalThis.fetch=priorFetch;sqlite.close();}
}
await verifyComposedProviderActions();

// Exercise the two representative real-file combinations using actual Provider
// YAML, the published Consumer plan and durable results. Older Provider revisions
// with none of the new Actions remain valid during a coordinated migration.
async function verifyFileHandoffCompositions(){
 const producers=['github.web-screenshot-file','github.feishu-export-file'];
 const archive='github.file-archive';
 const api=githubApi(workflowFiles);
 const catalog=(await listAvailableGitHubActions(githubEnv,api)).actions;
 const ids=new Set(catalog.map(a=>a.action_id));
 const family=[...producers,archive];
 if(family.every(id=>!ids.has(id)))return;
 assert.ok(family.every(id=>ids.has(id)),'The representative file handoff Actions must all be discoverable');
 const {DatabaseSync}=await import('node:sqlite');
 const {checkedTaskOutput}=await import('../src/github-action-task-output.ts');
 const {resolvePublicGitHubInputs,readGitHubTaskInputSources}=await import('../src/github-action-public-inputs.ts');
 const {registerAndDispatchGitHubAction}=await import('../src/github-action-orchestration.ts');
 const sqlite=new DatabaseSync(':memory:');
 const priorFetch=globalThis.fetch;
 try{
  for(const file of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql',
   '0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql','0005_github_workflow_check.sql',
   '0006_action_attempt_capabilities.sql','0011_awaited_child_capacity.sql','0020_github_action_main_sha.sql','0025_trigger_context.sql'])
   sqlite.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  const DB={prepare(sql){let args=[];return {bind(...values){args=values;return this;},
   async first(){return sqlite.prepare(sql).get(...args)??null;},
   async all(){return {results:sqlite.prepare(sql).all(...args)};},
   async run(){return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};}};},
   async batch(stmts){return Promise.all(stmts.map(s=>s.run()));}};
  const service=new WorkflowService({...githubEnv,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-test',DB,WORKFLOW:{async create(){},async get(){return {async status(){return {status:'running'};}};}}});
  globalThis.fetch=api;
  let posts=0;
  for(const [i,producer] of producers.entries()){
   const name=i===0?'screenshot.png':'archive.zip';
   const source_url=i===0?'https://example.com/':'https://example.feishu.cn/wiki/abcdefgh';
   const output={status:'succeeded',stage:'complete',outcome:'uploaded',summary:'fixture',
    reason:'',resume_condition:'',artifact_count:1,uploaded_count:1,skipped_count:0,not_attempted_count:0,
    verified_files:['Uploaded:'+name],verified_files_truncated:false,failed_file:'',unknown_file:'',
    file_key:'files/11111111-1111-4111-8111-111111111111/'+name,size_bytes:3,
    sha256:'ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad'};
   const definition={version:1,name:'file-handoff-'+i,steps:[
    {id:'produce',uses:'action.run',with:{action_id:producer,input:{source_url}}},
    {id:'wait',flow:'wait',duration_seconds:60,needs:['produce']},
    {id:'consume',needs:['produce','wait'],uses:'action.run',with:{action_id:archive,input:{
     file_key:{ref:'steps.produce.output.file_key'},size_bytes:{ref:'steps.produce.output.size_bytes'},
     sha256:{ref:'steps.produce.output.sha256'},destination_dir:'reports'}}}]};
   const validation=await service.validateDefinition(JSON.stringify(definition));
   assert.equal(validation.valid,true,JSON.stringify(validation));
   const wf=await service.create(JSON.stringify(definition));
   await assert.rejects(service.publishReviewed(wf.workflow_id,1),/github_action_approval_required/);
   const published=await service.publishReviewed(wf.workflow_id,1,{approved_actions:validation.required_action_approvals});
   const plan=JSON.parse(sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(published.published_version_id).plan);
   const contracts=plan.github_dynamic_input_contracts;
   assert.deepEqual(contracts.produce.configuration.keys.map(k=>k.name).sort(),['R2_ENDPOINT','R2_UPLOAD_ACCESS_KEY_ID','R2_UPLOAD_SECRET_ACCESS_KEY']);
   assert.deepEqual(contracts.consume.configuration.keys.map(k=>k.name).sort(),['R2_ENDPOINT','R2_READ_ACCESS_KEY_ID','R2_READ_SECRET_ACCESS_KEY']);
   assert.equal(checkedTaskOutput(contracts.produce,JSON.stringify(output)).status,'succeeded');
   const consumer=plan.steps.find(s=>s.id==='consume');
   const start=await service.start(wf.workflow_id,{});
   const read=()=>readGitHubTaskInputSources(DB,start.run_id,consumer);
   await assert.rejects(read,/input_source_unavailable/);
   sqlite.prepare('INSERT INTO run_steps(run_id,step_id,status,output,updated_at) VALUES(?,?,?,?,?)')
    .run(start.run_id,'produce','succeeded',JSON.stringify(output),Date.now());
   sqlite.prepare('INSERT INTO run_steps(run_id,step_id,status,output,updated_at) VALUES(?,?,?,?,?)')
    .run(start.run_id,'wait','succeeded',null,Date.now());
   const exact=await resolvePublicGitHubInputs(plan,consumer,{},await read());
   assert.deepEqual({...exact},{file_key:output.file_key,size_bytes:'3',sha256:output.sha256,destination_dir:'reports'});
   const grant=plan.github_action_approvals.find(a=>a.workflowPath.endsWith('/file-archive.yml'));
   assert.ok(grant);
   const request={runId:start.run_id,stepId:'consume',attemptId:crypto.randomUUID(),dispatchId:crypto.randomUUID(),
    action:grant,ref:consumer.with.action.ref,token,inputs:exact,
    executorIdentity:{repository:providerRepository,repositoryId,ciWorkflowId:1}};
   const http=async req=>{
    if(req.method==='POST'){
     posts++;
     const inputs=(await req.json()).inputs;
     for(const key of Object.keys(exact))assert.equal(inputs[key],exact[key]);
     return Response.json({workflow_run_id:100+i});
    }
    if(new URL(req.url).pathname.endsWith('/actions/workflows/ci.yml/runs'))
     return Response.json({workflow_runs:[{id:99,workflow_id:1,event:'push',head_branch:'main',
      head_sha:providerCommitSha,status:'completed',conclusion:'success',path:'.github/workflows/ci.yml',
      repository:{id:repositoryId},head_repository:{id:repositoryId}}]});
    return api(req);
   };
   const update=sqlite.prepare('UPDATE run_steps SET status=?,output=? WHERE run_id=? AND step_id=?');
   for(const [status,value] of [['indeterminate',output],['failed',output],['skipped',output],
    ['succeeded',{...output,file_key:undefined}],['succeeded',{...output,size_bytes:0}],
    ['succeeded',{...output,sha256:'invalid'}]]){
    update.run(status,JSON.stringify(value),start.run_id,'produce');
    await assert.rejects(()=>registerAndDispatchGitHubAction(DB,request,http));
   }
   assert.equal(posts,i);
   update.run('succeeded',JSON.stringify(output),start.run_id,'produce');
   await assert.rejects(()=>registerAndDispatchGitHubAction(DB,{...request,inputs:{...exact,sha256:'0'.repeat(64)}},http),/publication_missing/);
   assert.equal(posts,i);
   assert.equal((await registerAndDispatchGitHubAction(DB,request,http)).status,'confirmed');
   assert.equal(posts,i+1);
  }
  console.log(JSON.stringify({file_handoff_compositions:'pass',producer_count:2,shared_consumer:archive,simulated_dispatches:posts}));
 }finally{globalThis.fetch=priorFetch;sqlite.close();}
}
await verifyFileHandoffCompositions();

// A generic required-URL Action with no output schema proves that Consumer
// discovery follows the public contract rather than a list of business IDs
// or per-Action example payloads.
const probeManifest={
 executor:'cloudflare',provider:'probe',action:'probe.accept_url',version:1,
 source_repository:'lirtual/actions',service:'cloudflare-actions',
 entrypoint:'ActionsEntrypoint',side_effect:'none',
 input_schema:{type:'object',additionalProperties:false,required:['url'],
  properties:{url:{type:'string'}}},
};
const canonical=value=>{
 if(Array.isArray(value))return value.map(canonical);
 if(value&&typeof value==='object')return Object.fromEntries(
  Object.entries(value).sort(([a],[b])=>a.localeCompare(b,'en')).map(([k,v])=>[k,canonical(v)]));
 return value;
};
const hash=async value=>Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
 new TextEncoder().encode(JSON.stringify(canonical(value))))),b=>b.toString(16).padStart(2,'0')).join('');
const probeDigest=await hash(probeManifest);
const deploymentA='22222222-2222-4222-8222-222222222222';
const dispatcherFor=(deployment_id,manifest=probeManifest)=>({
 async listActions(){return [{action_id:'probe.accept_url'}];},
 async getContract(){return {manifest,contract_digest:probeDigest,deployment_id};},
});
const validateGenericProviderCatalog=async deployment_id=>{
 const catalog=await discoverCloudflareActionCatalog({ACTIONS:dispatcherFor(deployment_id)});
 const action=catalog.actions.find(item=>item.action_id==='probe.accept_url');
 assert.ok(action,'Generic URL Action must be dynamically discovered');
 assert.deepEqual(action.input_schema.required,['url']);
 assert.equal('output_schema' in action,false,'Output schema is optional in the public contract');
 return action;
};
const genericProviderAction=await validateGenericProviderCatalog(deploymentA);
assert.equal(genericProviderAction.deployment_id,deploymentA);
const deploymentB='33333333-3333-4333-8333-333333333333';
const updatedProviderAction=await validateGenericProviderCatalog(deploymentB);
assert.equal(updatedProviderAction.deployment_id,deploymentB);
assert.equal(updatedProviderAction.contract_digest,genericProviderAction.contract_digest,
 'An unchanged public contract remains compatible across Provider deployments');

const publicGitHubActionIds=files=>{
 const ids=[];
 for(const [path,source] of files){
  const doc=parseDocument(source,{uniqueKeys:true,strict:true,version:'1.2'});
  if(doc.errors.length)throw Error(path+': '+doc.errors[0].message);
  // A root-level marker declares intent even when its value is invalid.
  // Let the authoritative parser validate every explicit declaration.
  if(!doc.hasIn(['env','WORKFLOW_ACTION_PUBLIC']))continue;
  let contract;
  try{contract=parseGitHubAction(source);}
  catch(error){throw Error(path+': '+String(error?.message??error));}
  assert.equal(contract.publicMain,true,path+' public marker must be accepted');
  ids.push('github.'+path.split('/').at(-1).replace(/\.ya?ml$/,''));
 }
 return ids.sort();
};
// Add/remove a representative GitHub Action in the isolated source fixture.
// No Consumer Action-name list or business-specific inputs are involved.
const probePath='.github/workflows/contract-probe.yml';
assert.equal(workflowFiles.has(probePath),false,'Synthetic fixture path must be unused');
const probeYaml='name: Contract Probe\non:\n  workflow_dispatch:\n    inputs:\n      attempt_id: {type: string, required: true}\n      dispatch_id: {type: string, required: true}\n      capability_id: {type: string, required: true}\n      url: {type: string, required: true}\nenv:\n  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_PUBLIC: "true"\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: echo "read-only fixture"\n';
// The expectation must use the same YAML semantics as discovery. Check both
// valid formatting variations and malformed public declarations in those forms.
const quotedProbe=probeYaml.replace('WORKFLOW_ACTION_PUBLIC: "true"','"WORKFLOW_ACTION_PUBLIC": "true"');
const flowProbe=probeYaml.replace('env:\n  WORKFLOW_ACTION_TYPE: task\n  WORKFLOW_ACTION_PUBLIC: "true"\n',
 'env: {WORKFLOW_ACTION_TYPE: task, WORKFLOW_ACTION_PUBLIC: "true"}\n');
for(const source of [quotedProbe,flowProbe]){
 assert.notEqual(source,probeYaml,'Formatting counterexample must mutate the fixture');
 const files=new Map([[probePath,source]]);
 assert.deepEqual(publicGitHubActionIds(files),['github.contract-probe']);
 assert.deepEqual((await listAvailableGitHubActions(githubEnv,githubApi(files))).actions
  .map(action=>action.action_id),['github.contract-probe']);
 const invalid=source.replace('capability_id: {type: string, required: true}','');
 assert.notEqual(invalid,source);
 const invalidFiles=new Map([[probePath,invalid]]);
 assert.throws(()=>publicGitHubActionIds(invalidFiles),/github_action_missing_identity_inputs/);
 assert.deepEqual((await listAvailableGitHubActions(githubEnv,githubApi(invalidFiles))).actions,[]);
}
const scriptText='name: Non-public workflow\non: workflow_dispatch\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: |\n          WORKFLOW_ACTION_PUBLIC: "true"\n';
const scriptFiles=new Map([[probePath,scriptText]]);
assert.deepEqual(publicGitHubActionIds(scriptFiles),[]);
assert.deepEqual((await listAvailableGitHubActions(githubEnv,githubApi(scriptFiles))).actions,[]);
const booleanMarker=probeYaml.replace('WORKFLOW_ACTION_PUBLIC: "true"','WORKFLOW_ACTION_PUBLIC: true');
assert.throws(()=>publicGitHubActionIds(new Map([[probePath,booleanMarker]])),
 /github_action_invalid_public_declaration/);
// Presence, not the marker value, establishes an attempted public declaration.
for(const marker of ['"ture"','"false"','false','null','""','1','[]']){
 const invalid=probeYaml.replace('WORKFLOW_ACTION_PUBLIC: "true"','WORKFLOW_ACTION_PUBLIC: '+marker);
 assert.notEqual(invalid,probeYaml);
 const files=new Map([[probePath,invalid]]);
 assert.throws(()=>publicGitHubActionIds(files),/github_action_invalid_public_declaration/,
  'Invalid explicit public marker must fail: '+marker);
}
const unlistedProbe=probeYaml.replace('  WORKFLOW_ACTION_PUBLIC: "true"\n','');
const unlistedFiles=new Map([[probePath,unlistedProbe]]);
assert.deepEqual(publicGitHubActionIds(unlistedFiles),[]);
assert.deepEqual((await listAvailableGitHubActions(githubEnv,githubApi(unlistedFiles))).actions,[]);
const filesWithProbe=new Map(workflowFiles);
filesWithProbe.set(probePath,probeYaml);
const addedActions=await listAvailableGitHubActions(githubEnv,githubApi(filesWithProbe));
const expectedAddedIds=publicGitHubActionIds(filesWithProbe);
assert.deepEqual(addedActions.actions.map(action=>action.action_id).sort(),expectedAddedIds,
 'Every publicly declared GitHub Action must parse and appear in the catalog');
const addedProbe=addedActions.actions.find(action=>action.action_id==='github.contract-probe');
assert.ok(addedProbe,'A newly declared URL Action must be discovered without Consumer code changes');
assert.deepEqual(addedProbe.input_schema.required,['url']);
const invalidProbeFiles=new Map(filesWithProbe);
const invalidProbeYaml=probeYaml.replace('capability_id: {type: string, required: true}','');
assert.notEqual(invalidProbeYaml,probeYaml,'Invalid-public counterexample must mutate the fixture');
invalidProbeFiles.set(probePath,invalidProbeYaml);
assert.throws(()=>publicGitHubActionIds(invalidProbeFiles),
 /contract-probe\.yml: github_action_missing_identity_inputs/,
 'A malformed public declaration must fail CI even when runtime discovery skips it');
const noProbeActions=await listAvailableGitHubActions(githubEnv,githubApi(workflowFiles));
assert.equal(noProbeActions.actions.some(action=>action.action_id==='github.contract-probe'),false,
 'Removing an Action declaration must remove it from Consumer discovery');

// Exercise the normalized public schema, not the native dispatch transport.
// A new constraint needing a different sample must fail the cross-check,
// rather than bypass validation or introduce an Action-name special case.
function sampleInput(rule){
 const candidates=rule.default!==undefined?[rule.default]:
  Array.isArray(rule.enum)?rule.enum:
  rule.type==='array'?[Array.from({length:rule.minItems??1},()=>sampleInput(rule.items)),[]]:
  rule.type==='boolean'?[false,true]:
  rule.type==='number'||rule.type==='integer'?[1,rule.minimum,rule.maximum,0]:
  [...(rule.examples??[]),'Contract cross-check','/contract-check','https://example.test/contract-check','2026-01-01','x'.repeat(Math.min(rule.minLength??1,4096)),''];
 const sample=candidates.find(value=>validateActionFieldValue(rule,value)===null);
 assert.notEqual(sample,undefined,'No valid contract cross-check sample for '+JSON.stringify(rule));
 return sample;
}
const makeInputs=schema=>Object.fromEntries(Object.entries(schema.properties)
 .filter(([name,input])=>schema.required.includes(name)||input.default!==undefined)
 .map(([name,input])=>[name,sampleInput(input)]));
const makeGithubDefinition=action=>JSON.stringify({version:1,name:'contract cross-check '+action.action_id,steps:[{id:'action',uses:'action.run',with:{action_id:action.action_id,input:makeInputs(action.input_schema)}}]});
const api=githubApi(filesWithProbe);
const previousFetch=globalThis.fetch;
const validatedGithubActions=[];
try{
 globalThis.fetch=api;
 const githubActions=await listAvailableGitHubActions(githubEnv,api);
 const expectedPublicIds=publicGitHubActionIds(filesWithProbe);
 assert.deepEqual(githubActions.actions.map(action=>action.action_id).sort(),expectedPublicIds,
  'The runtime catalog must contain every valid, publicly declared Provider Action');
 const service=new WorkflowService({ACTIONS:cloudflareDispatcher,...githubEnv});
 for(const action of githubActions.actions){
  const result=await service.validateDefinition(makeGithubDefinition(action));
  assert.equal(result.valid,true,
   action.action_id+' Consumer validation: '+JSON.stringify(result));
  assert.equal(result.reviewed_actions?.[0]?.workflow_path,action.workflowPath);
  assert.equal(result.reviewed_actions?.[0]?.contract_digest,action.contractDigest);
  validatedGithubActions.push(action.action_id);
 }

 // The same reviewed declaration must be rejected if its native YAML contract
 // changes at the checked-out source revision.
 const action=githubActions.actions.find(item=>item.action_id==='github.contract-probe');
 assert.ok(action,'The generic GitHub probe must be catalogued for drift rejection');
 const drifted=await new WorkflowService({ACTIONS:cloudflareDispatcher,...githubEnv})
  .validateDefinition(makeGithubDefinition(action));
 assert.equal(drifted.valid,true,'Baseline GitHub probe contract must validate');
 globalThis.fetch=githubApi(filesWithProbe,probePath);
 const rejected=await new WorkflowService({ACTIONS:cloudflareDispatcher,...githubEnv})
  .validateDefinition(makeGithubDefinition(action));
 assert.equal(rejected.valid,false,'A changed native YAML contract must invalidate the reviewed candidate');
}finally{
 globalThis.fetch=previousFetch;
}
const result={provider_sha:providerSha,consumer_sha:consumerSha,
 cloudflare_actions:actualIds,github_workflows_scanned:workflowFiles.size,
 github_actions_validated:validatedGithubActions,synthetic_add_remove:'pass',
 generic_url_no_output_discovery:'pass',cloudflare_actions_compiled:cloudflareActionsCompiled,
 invalid_public_github_rejected:'pass',semantic_public_declaration:'pass',contract_drift_rejection:'pass',
 compatible_provider_version_update:'pass'};
console.log(JSON.stringify(result));
if(process.env.GITHUB_STEP_SUMMARY){
 appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  '\n### Actions Provider/Consumer contract cross-check\n\n'+
  '- Provider SHA: '+providerSha+'\n'+
  '- Consumer SHA: '+consumerSha+'\n'+
  '- Real GitHub Workflow YAML files scanned: '+workflowFiles.size+'\n'+
  '- GitHub Actions compiled: '+(validatedGithubActions.join(', ')||'none')+'\n'+
  '- Cloudflare Actions discovered: '+(actualIds.join(', ')||'none')+'\n'+
  '- Cloudflare Actions compiled: '+cloudflareActionsCompiled.join(', ')+'\n'+
  '- Generic URL/no-output discovery, add/remove, invalid-public rejection, semantic public declaration, contract drift rejection and compatible Provider update: passed\n');
}
