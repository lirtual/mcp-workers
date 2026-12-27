import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {generateKeyPair,SignJWT} from 'jose';
import {handleGithubEvent,verifyGithubPushEvent,verifyGithubEventPayload} from '../src/github-event.ts';
import {WorkflowService,StateError,type Env} from '../src/store.ts';
import {compilePlan} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {admitScheduledCron} from '../src/scheduled.ts';

const id='lirtual/mcp-workers',repoId=1414936394;
const aud='workflow-github-event-tests';
const relay='.github/workflows/forward.yml';
const ref='refs/heads/main';
const base='https://workflow.example.org/triggers/github/';
const wf=(overrides:Record<string,unknown>={})=>({
  version:1,name:'GitHub push fixture',inputs:{github:null},
  triggers:[{type:'github_event',repository:id,repository_id:repoId,event:'push',
    ref,workflow_path:relay,...overrides}],
  steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.github'}}}],
});

function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const file of ['0001_s1.sql','0014_workflow_deletion.sql','0002_native_complete_seen.sql','0011_awaited_child_capacity.sql','0025_trigger_context.sql'])
    db.exec(readFileSync(new URL('../migrations/'+file,import.meta.url),'utf8'));
  let dispatches=0;
  const env={WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:aud,
    DB:{prepare(sql:string){
      let args:any[]=[];
      return {
        bind(...values:any[]){args=values;return this;},
        async first(){return db.prepare(sql).get(...args)??null;},
        async all(){return {results:db.prepare(sql).all(...args)};},
        async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
      };
    },async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(x=>x.run()));}},
    WORKFLOW:{async create(){dispatches++;},
      async get(){return {async status(){return {status:'running'};}};}},
  } as unknown as Env;
  return {db,env,service:new WorkflowService(env),get dispatches(){return dispatches;}};
}
const claims={
  repository:id,repository_id:String(repoId),event_name:'push',
  ref,workflow_ref:id+'/'+relay+'@'+ref,
  sha:'a'.repeat(40),run_id:'40196774962',run_attempt:'1',
};
async function sign(privateKey:Awaited<ReturnType<typeof generateKeyPair>>['privateKey'],
  changes:Record<string,unknown>={},audience=aud){
  return new SignJWT({...claims,...changes})
    .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
    .setAudience(audience).setIssuedAt().setExpirationTime('3m').sign(privateKey);
}
const request=(workflowId:string,token:string,body?:string)=>
  new Request(base+workflowId,{method:'POST',headers:{authorization:'Bearer '+token},
    ...(body===undefined?{}:{body})});

test('GitHub event compiler enforces one exact repository, branch, relay and declared normalized input',async()=>{
  const valid=await compilePlan(wf());
  assert.equal(valid.plan.triggers?.[0].type,'github_event');
  for(const change of [
    {repository:'../../forged'}, {repository_id:0},{event:'watch'},
    {ref:'refs/heads/../main'}, {ref:'refs/pull/0/merge'},
    {workflow_path:'.github/workflows/../bad.yml'},
    {workflow_path:'../other.yml'},
    {secret:'should-not-be-in-plan'},
  ])await assert.rejects(()=>compilePlan(wf(change)),PlanError);
  await assert.rejects(()=>compilePlan({...wf(),inputs:{other:null}}),PlanError);
  assert.equal(wf().steps[0].with.data.ref,'inputs.github');
  assert.ok(Object.hasOwn(wf().inputs,'github'),
    'GitHub event Plan must declare its referenced input');
});

test('additional GitHub event types bind OIDC identity to bounded payload and stable event identity',async t=>{
 const pair=await generateKeyPair('RS256');
 for(const event of ['release','issues','pull_request','workflow_run','repository_dispatch']){
  const eventRef=event==='release'?'refs/tags/v1.2.3':event==='pull_request'?'refs/pull/9/merge':ref;
  const configuredRef=event==='release'?'refs/tags/*':event==='pull_request'?'refs/pull/*/merge':ref;
  const source={...wf({event}),triggers:[{type:'github_event',repository:id,repository_id:repoId,event,ref:configuredRef,workflow_ref:ref,workflow_path:relay}]};
  const compiled=await compilePlan(source),trigger=compiled.plan.triggers![0];
  assert.equal(trigger?.type,'github_event');if(trigger.type!=='github_event')throw Error('bad trigger');
  const body=event==='issues'?{action:'opened',repository:{id:repoId,full_name:id},issue:{id:88,number:8,title:'bug',state:'open',updated_at:'2026-01-01T00:00:00Z',user:{login:'author'}}}:
   event==='pull_request'?{action:'opened',repository:{id:repoId,full_name:id},pull_request:{id:99,number:9,title:'change',state:'open',updated_at:'2026-01-01T00:00:00Z',user:{login:'author'},base:{ref:'main'},head:{ref:'feature',sha:'b'.repeat(40)}}}:
   event==='release'?{action:'published',repository:{id:repoId,full_name:id},release:{id:77,tag_name:'v1',published_at:'2026-01-01T00:00:00Z'}}:
   event==='workflow_run'?{action:'completed',repository:{id:repoId,full_name:id},workflow_run:{id:66,run_attempt:1,name:'CI',event:'push',status:'completed',conclusion:'success'}}:
   {action:'deploy',repository:{id:repoId,full_name:id},client_payload:{environment:'preview'}};
  const token=await sign(pair.privateKey,{event_name:event,ref:eventRef,workflow_ref:id+'/'+relay+'@'+eventRef,job_workflow_ref:id+'/'+relay+'@'+ref});
  const signed=await verifyGithubEventPayload(token,aud,trigger,body,pair.publicKey);assert.ok(signed);assert.ok(signed.payload);assert.equal(signed.ref,eventRef);
  assert.equal(await verifyGithubEventPayload(await sign(pair.privateKey,{event_name:'push',ref:eventRef}),aud,trigger,body,pair.publicKey),null);
  assert.equal(await verifyGithubEventPayload(await sign(pair.privateKey,{event_name:event,ref:'refs/heads/attacker',workflow_ref:id+'/'+relay+'@'+ref}),aud,trigger,body,pair.publicKey),null);
  const forged=structuredClone(body) as any;forged.repository.full_name='someone/else';assert.equal(await verifyGithubEventPayload(token,aud,trigger,forged,pair.publicKey),null);
 }
 const workflowRunSource={...wf({event:'workflow_run'}),triggers:[{type:'github_event',repository:id,repository_id:repoId,event:'workflow_run',ref,workflow_path:relay}]};
 const workflowRunTrigger=(await compilePlan(workflowRunSource)).plan.triggers![0];
 if(workflowRunTrigger.type!=='github_event')throw Error('invalid_test_trigger');
 const workflowRunBody={action:'completed',repository:{id:repoId,full_name:id},workflow_run:{id:66,run_attempt:1,name:'CI',event:'push',status:'completed',conclusion:'success'}};
 const workflowRunToken=await sign(pair.privateKey,{event_name:'workflow_run'});
 const attemptOne=await verifyGithubEventPayload(workflowRunToken,aud,workflowRunTrigger,workflowRunBody,pair.publicKey);
 const attemptTwo=await verifyGithubEventPayload(workflowRunToken,aud,workflowRunTrigger,{...workflowRunBody,workflow_run:{...workflowRunBody.workflow_run,run_attempt:2}},pair.publicKey);
 assert.ok(attemptOne&&attemptTwo);assert.notEqual(attemptOne.event_id,attemptTwo.event_id);
 assert.equal(await verifyGithubEventPayload(workflowRunToken,aud,workflowRunTrigger,{...workflowRunBody,workflow_run:{...workflowRunBody.workflow_run,run_attempt:0}},pair.publicKey),null);
 const s=setup(t),source={...wf({event:'issues'}),triggers:[{type:'github_event',repository:id,repository_id:repoId,event:'issues',ref,workflow_path:relay}]};
 const created=await s.service.create(JSON.stringify(source));await s.service.publish(created.workflow_id,1);
 const payload={action:'opened',repository:{id:repoId,full_name:id},issue:{id:88,number:8,title:'bug',state:'open',updated_at:'2026-01-01T00:00:00Z',user:{login:'author'}}};
 const invoke=(updated:string)=>handleGithubEvent(request(created.workflow_id,awaitToken,' '),s.env,pair.publicKey);
 const awaitToken=await sign(pair.privateKey,{event_name:'issues'});
 const send=()=>handleGithubEvent(new Request(base+created.workflow_id,{method:'POST',headers:{authorization:'Bearer '+awaitToken},body:JSON.stringify(payload)}),s.env,pair.publicKey);
 assert.equal((await send()).status,202);assert.equal((await send()).status,200);assert.equal(s.dispatches,1);
 payload.issue.updated_at='2026-01-02T00:00:00Z';assert.equal((await send()).status,202);assert.equal(s.dispatches,2);
 const run=s.db.prepare('SELECT inputs FROM runs ORDER BY created_at LIMIT 1').get() as {inputs:string};
 assert.equal(JSON.parse(run.inputs).github.event,'issues');assert.equal(JSON.parse(run.inputs).github.payload.issue.number,8);
});

test('dynamic GitHub event uses the fixed reusable Job identity, never the caller identity alone',async t=>{
 const s=setup(t),pair=await generateKeyPair('RS256');
 for(const [event,eventRef,pattern] of [
  ['pull_request','refs/pull/27/merge','refs/pull/*/merge'],
  ['release','refs/tags/v1.2.3','refs/tags/*'],
 ] as const){
  const definition={...wf({event}),triggers:[{type:'github_event',repository:id,repository_id:repoId,event,ref:pattern,workflow_ref:ref,workflow_path:relay}]};
  const created=await s.service.create(JSON.stringify(definition));await s.service.publish(created.workflow_id,1);
  const body=event==='pull_request'?{action:'opened',repository:{id:repoId,full_name:id},pull_request:{id:27,number:27,title:'fixture',state:'open'}}:
   {action:'published',repository:{id:repoId,full_name:id},release:{id:28,tag_name:'v1.2.3',published_at:'2026-01-01T00:00:00Z'}};
  const caller={event_name:event,ref:eventRef,workflow_ref:id+'/.github/workflows/caller.yml@'+eventRef};
  const trusted=id+'/'+relay+'@'+ref;
  const send=async(changes:Record<string,unknown>)=>handleGithubEvent(request(created.workflow_id,await sign(pair.privateKey,{...caller,...changes}),JSON.stringify(body)),s.env,pair.publicKey);
  const before=s.dispatches;
  for(const changes of [{},{job_workflow_ref:id+'/'+relay+'@'+eventRef},{job_workflow_ref:'other/repo/'+relay+'@'+ref},{job_workflow_ref:trusted,repository:'other/repo'},{job_workflow_ref:trusted,event_name:'push'}])assert.equal((await send(changes)).status,401);
  assert.equal(s.dispatches,before);
  const accepted=await send({job_workflow_ref:trusted});assert.equal(accepted.status,202);
  const first=await accepted.json() as {run_id:string};
  const repeated=await send({job_workflow_ref:trusted,run_attempt:'2'});assert.equal(repeated.status,200);
  assert.equal((await repeated.json() as {run_id:string}).run_id,first.run_id);
  assert.equal(s.dispatches,before+1);
 }
});

test('closed merged PR uses the destination branch while open PR uses the merge ref',async t=>{
 const s=setup(t),pair=await generateKeyPair('RS256');
 const definition={...wf(),triggers:[
  {type:'github_event',id:'pr_open',repository:id,repository_id:repoId,event:'pull_request',ref:'refs/pull/*/merge',workflow_ref:ref,workflow_path:relay},
  {type:'github_event',id:'pr_merged',repository:id,repository_id:repoId,event:'pull_request',ref,workflow_ref:ref,workflow_path:relay}
 ]};
 const created=await s.service.create(JSON.stringify(definition));const published=await s.service.publish(created.workflow_id,1);
 const payload={action:'closed',repository:{id:repoId,full_name:id},pull_request:{id:27,number:27,title:'Merged change',state:'closed',merged:true,updated_at:'2026-01-01T00:00:00Z',base:{ref:'main'},head:{ref:'feature',sha:'b'.repeat(40)}}};
 const token=await sign(pair.privateKey,{event_name:'pull_request',ref,workflow_ref:id+'/.github/workflows/caller.yml@'+ref,job_workflow_ref:id+'/'+relay+'@'+ref});
 const send=(source:string)=>handleGithubEvent(new Request(base+created.workflow_id+'/'+source,{method:'POST',headers:{authorization:'Bearer '+token},body:JSON.stringify(payload)}),s.env,pair.publicKey);
 assert.equal((await send('pr_open')).status,401);assert.equal(s.dispatches,0);
 const first=await send('pr_merged');assert.equal(first.status,202);
 const receipt=await first.json() as {run_id:string;published_version_id:string};
 assert.equal(receipt.published_version_id,published.published_version_id);
 const repeated=await send('pr_merged');assert.equal(repeated.status,200);assert.equal((await repeated.json() as {run_id:string}).run_id,receipt.run_id);
 const row=s.db.prepare('SELECT inputs,trigger_context FROM runs WHERE id=?').get(receipt.run_id)!;
 const github=JSON.parse(String(row.inputs)).github;
 assert.equal(github.ref,ref);assert.equal(github.payload.pull_request.merged,true);
 assert.equal(github.payload.pull_request.base.ref,'main');
 assert.equal(JSON.parse(String(row.trigger_context)).source_id,'pr_merged');assert.equal(s.dispatches,1);
});

test('bounded native event projection admits a large release without forwarding unrelated data',async t=>{
 const s=setup(t),pair=await generateKeyPair('RS256');
 const definition=wf({event:'release',ref:'refs/tags/*',workflow_ref:ref});
 const created=await s.service.create(JSON.stringify(definition));await s.service.publish(created.workflow_id,1);
 const token=await sign(pair.privateKey,{event_name:'release',ref:'refs/tags/v1.2.3',workflow_ref:id+'/.github/workflows/caller.yml@refs/tags/v1.2.3',job_workflow_ref:id+'/'+relay+'@'+ref});
 const release={id:28,tag_name:'v1.2.3',name:'Release',draft:false,prerelease:false,html_url:'https://example.org/release',published_at:'2026-01-01T00:00:00Z',updated_at:'2026-01-01T00:00:00Z',body:'汉'.repeat(18000)};
 const raw={action:'published',repository:{id:repoId,full_name:id,extra:'x'.repeat(50000)},release:{...release,assets:Array.from({length:20},()=>({description:'x'.repeat(3000)}))}};
 const send=(payload:unknown)=>handleGithubEvent(request(created.workflow_id,token,JSON.stringify(payload)),s.env,pair.publicKey);
 assert.ok(Buffer.byteLength(JSON.stringify(raw))>48*1024);
 const oversized=await send(raw);assert.ok([400,413].includes(oversized.status));assert.equal(s.dispatches,0);
 const projected={action:raw.action,repository:{id:repoId,full_name:id},release:{...release,body:release.body.slice(0,8192)}};
 assert.ok(Buffer.byteLength(JSON.stringify(projected))<48*1024);
 const accepted=await send(projected);assert.equal(accepted.status,202);
 const first=await accepted.json() as {run_id:string};
 const stored=s.db.prepare('SELECT inputs FROM runs WHERE id=?').get(first.run_id)!;
 const event=JSON.parse(String(stored.inputs)).github.payload.release;
 assert.equal(event.id,28);assert.equal(event.tag_name,'v1.2.3');assert.equal(event.body,release.body.slice(0,8192));assert.equal(Object.hasOwn(event,'assets'),false);
 const replay=await send(projected);assert.equal(replay.status,200);assert.equal((await replay.json() as {run_id:string}).run_id,first.run_id);assert.equal(s.dispatches,1);
});

test('explicit mismatched Job identity must never fall back to a matching caller',async()=>{
 const pair=await generateKeyPair('RS256');const trigger=(await compilePlan(wf())).plan.triggers![0];
 if(trigger.type!=='github_event')throw Error('invalid_test_trigger');
 assert.ok(await verifyGithubPushEvent(await sign(pair.privateKey,{job_workflow_ref:claims.workflow_ref}),aud,trigger,pair.publicKey));
 for(const job_workflow_ref of ['other/repo/'+relay+'@'+ref,'',null,123]){
  assert.equal(await verifyGithubPushEvent(await sign(pair.privateKey,{job_workflow_ref}),aud,trigger,pair.publicKey),null);
 }
});

test('a wildcard Push requires an explicit fixed relay reference',async()=>{
 await assert.rejects(()=>compilePlan(wf({ref:'refs/heads/*'})),/github_event_workflow_ref_required/);
 const compiled=await compilePlan(wf({ref:'refs/heads/*',workflow_ref:ref}));
 assert.equal(compiled.plan.triggers?.[0]?.type,'github_event');
 const tag=(await compilePlan(wf({event:'release',ref:'refs/tags/v1.2.3'}))).plan.triggers![0];
 assert.equal(tag.type,'github_event');
 if(tag.type==='github_event')assert.equal(tag.workflow_ref,'refs/tags/v1.2.3');
});

test('signed GitHub identity is verified against every immutable trigger binding',async()=>{
  const pair=await generateKeyPair('RS256');
  const plan=(await compilePlan(wf())).plan;
  const trigger=plan.triggers![0];
  if(trigger.type!=='github_event')throw Error('invalid_test_plan');
  assert.ok(await verifyGithubPushEvent(await sign(pair.privateKey),aud,trigger,pair.publicKey));
  for(const changed of [
    {repository:'other/repo'},{repository_id:'123'},{event_name:'workflow_dispatch'},
    {ref:'refs/heads/feature'},{workflow_ref:'other/repo/'+relay+'@'+ref},
    {sha:'bad'},{run_id:'not-a-number'},{run_attempt:'0'},
  ]) assert.equal(await verifyGithubPushEvent(
    await sign(pair.privateKey,changed),aud,trigger,pair.publicKey),null);
  assert.equal(await verifyGithubPushEvent(await sign(pair.privateKey,{},'wrong-audience'),
    aud,trigger,pair.publicKey),null);
  const forged=await generateKeyPair('RS256');
  assert.equal(await verifyGithubPushEvent(await sign(forged.privateKey),aud,
    trigger,pair.publicKey),null);
  const expired=await new SignJWT({...claims})
    .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
    .setAudience(aud).setIssuedAt(Math.floor(Date.now()/1000)-3600)
    .setExpirationTime(Math.floor(Date.now()/1000)-3540).sign(pair.privateKey);
  assert.equal(await verifyGithubPushEvent(expired,aud,trigger,pair.publicKey),null);
  const notGithub=await new SignJWT({...claims})
    .setProtectedHeader({alg:'RS256'}).setIssuer('https://attacker.example.invalid')
    .setAudience(aud).setIssuedAt().setExpirationTime('3m').sign(pair.privateKey);
  assert.equal(await verifyGithubPushEvent(notGithub,aud,trigger,pair.publicKey),null);
});

test('GitHub OIDC ingress admits one Run per verified Actions run; rerun replays even if attempt changed',async t=>{
  const s=setup(t),pair=await generateKeyPair('RS256');
  const created=await s.service.create(JSON.stringify(wf()));
  const published=await s.service.publish(created.workflow_id,1);
  const token=await sign(pair.privateKey);
  const invoke=(jwt:string,body?:string)=>
    handleGithubEvent(request(created.workflow_id,jwt,body),s.env,pair.publicKey);
  assert.equal((await invoke('invalid')).status,401);
  assert.equal((await invoke(token,'{"forged":"field"}')).status,400);
  assert.equal(s.dispatches,0);
  assert.equal((await invoke(token,'')).status,202,
    'zero-byte POST stream must behave like a bodyless signed event');
  assert.equal(s.dispatches,1);
  await assert.rejects(()=>s.service.start(created.workflow_id,{},'github-event-forged'),
    (e:unknown)=>e instanceof StateError&&e.code==='reserved_idempotency_key');
  const first=await invoke(token);
  assert.equal(first.status,200);
  const data=await first.json() as {run_id:string;published_version_id:string};
  assert.equal(data.published_version_id,published.published_version_id);
  assert.equal((await invoke(token)).status,200);
  const rerun=await invoke(await sign(pair.privateKey,{run_attempt:'2'}));
  assert.equal(rerun.status,200,'rerun must not re-dispatch the same GitHub event');
  assert.equal((await rerun.json() as {run_id:string}).run_id,data.run_id);
  assert.equal(s.dispatches,1);
  const inserted=s.db.prepare('SELECT admission_key,inputs FROM runs LIMIT 1').get() as
    {admission_key:string;inputs:string};
  assert.equal(inserted.admission_key,'github-event-40196774962');
  assert.deepEqual(JSON.parse(inserted.inputs).github,{
    repository:id,repository_id:repoId,event:'push',ref,sha:'a'.repeat(40),run_id:'40196774962',
  });
  assert.equal((await invoke(await sign(pair.privateKey,{run_id:'40196774963'}))).status,202);
  assert.equal(s.dispatches,2);
  assert.equal((await admitScheduledCron(s.env,Date.UTC(2026,9,25,12,30))).failed,0);
  await s.service.pause(created.workflow_id);
  assert.equal((await invoke(await sign(pair.privateKey,{run_id:'40196774964'}))).status,409);
  await s.service.resume(created.workflow_id);
  await s.service.update(created.workflow_id,1,JSON.stringify(wf({ref:'refs/heads/release'})));
  await s.service.publish(created.workflow_id,2);
  assert.equal((await invoke(token)).status,401,'old ref is no longer an authorized source');
  await s.service.update(created.workflow_id,2,JSON.stringify({...wf(),name:'New published revision'}));
  await s.service.publish(created.workflow_id,3);
  assert.equal((await invoke(token)).status,409,
    'same signed identity must not reuse an old event Run under a new Published Version');
  assert.equal(s.dispatches,2);
});

test('typed GitHub event freezes business defaults separately from verified trigger identity',async t=>{
 const s=setup(t),pair=await generateKeyPair('RS256');
 const definition={...wf(),triggers:[{type:'manual'},...wf().triggers],inputs:undefined,parameters:{
  enabled:{type:'boolean',default:false},count:{type:'integer',default:0},
 }};
 await assert.rejects(()=>compilePlan({...definition,parameters:{count:{type:'integer',required:true}}}),/github_event_required_parameters/);
 await assert.rejects(()=>compilePlan({...definition,parameters:{github:{type:'string'}}}),/invalid_parameter_name/);
 const created=await s.service.create(JSON.stringify(definition));
 await s.service.publish(created.workflow_id,1);
 await assert.rejects(()=>s.service.start(created.workflow_id,{github:{repository:id}},'manual'),/unknown_input/);
 await assert.rejects(()=>s.service.start(created.workflow_id,{},'github-event-fake'),/reserved_idempotency_key/);
 assert.equal(s.dispatches,0);
 const token=await sign(pair.privateKey);
 const invoke=(jwt:string,body?:string)=>handleGithubEvent(request(created.workflow_id,jwt,body),s.env,pair.publicKey);
 assert.equal((await invoke(token,'{"count":9}')).status,400);
 const response=await invoke(token);
 assert.equal(response.status,202);
 const data=await response.json() as {run_id:string};
 const row=s.db.prepare('SELECT inputs FROM runs WHERE id=?').get(data.run_id)!;
 assert.deepEqual(JSON.parse(String(row.inputs)),{enabled:false,count:0,github:{
  repository:id,repository_id:repoId,event:'push',ref,sha:'a'.repeat(40),run_id:'40196774962',
 }});
 const replay=await invoke(await sign(pair.privateKey,{run_attempt:'2'}));
 assert.equal(replay.status,200);
 assert.equal((await replay.json() as {run_id:string}).run_id,data.run_id);
 assert.equal(s.dispatches,1);
});

test('stable GitHub trigger IDs deduplicate per source and route independently of array order',async t=>{
 const s=setup(t),pair=await generateKeyPair('RS256');
 const def=(reverse=false)=>({...wf(),triggers:(reverse?
  [{...wf().triggers[0],id:'second'},{...wf().triggers[0],id:'first'}]:
  [{...wf().triggers[0],id:'first'},{...wf().triggers[0],id:'second'}])});
 const created=await s.service.create(JSON.stringify(def()));await s.service.publish(created.workflow_id,1);
 const invoke=(source:string,jwt:string)=>handleGithubEvent(new Request(base+created.workflow_id+'/'+source,{method:'POST',headers:{authorization:'Bearer '+jwt}}),s.env,pair.publicKey);
 const token=await sign(pair.privateKey);
 assert.equal((await invoke('first',token)).status,202);assert.equal((await invoke('first',token)).status,200);
 assert.equal((await invoke('second',token)).status,202);assert.equal(s.dispatches,2);
 const contexts=s.db.prepare('SELECT trigger_context FROM runs ORDER BY created_at').all() as Array<{trigger_context:string}>;
 assert.deepEqual(contexts.map(x=>JSON.parse(x.trigger_context).source_id),['first','second']);
 await s.service.update(created.workflow_id,1,JSON.stringify(def(true)));await s.service.publish(created.workflow_id,2);
 const fresh=await sign(pair.privateKey,{run_id:'40196774963'});
 assert.equal((await invoke('second',fresh)).status,202);assert.equal((await invoke('first',fresh)).status,202);assert.equal(s.dispatches,4);
});
