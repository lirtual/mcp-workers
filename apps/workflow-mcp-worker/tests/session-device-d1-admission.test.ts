import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {decideSessionAdmission,decideWebSessionAdmission,decideUbuntuBrowserParent} from '../src/session-device-authority.ts';
import type {Env} from '../src/store.ts';

const attemptId='11111111-1111-4111-8111-111111111111';
const runId='22222222-2222-4222-8222-222222222222';
const action={repository:'lirtual/github-actions',repositoryId:1430925009,workflowId:456,
  workflowPath:'.github/workflows/ubuntu.yml',commitSha:'a'.repeat(40),
  type:'session' as const,contractDigest:'b'.repeat(64)};
const ref='refs/tags/release-v1';
const plan={github_execution_approved:true,github_action_approvals:[action],
  steps:[{id:'launch',uses:'github.run',with:{capability:'github.action',
    action:{...action,ref,inputs:{duration_mode:'explicit',duration_minutes:20}}}}]};

function fixture(onRead?: (readCount:number)=>void){
  const db=new DatabaseSync(':memory:');
  db.exec('PRAGMA foreign_keys=ON');
  for(const name of ['0001_s1.sql','0014_workflow_deletion.sql',
      '0002_native_complete_seen.sql','0003_s3_attempt_claim.sql',
      '0004_s3_callback_receipts.sql','0005_github_workflow_check.sql']){
    db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  }
  db.exec('BEGIN');
  for(const name of ['0006_action_attempt_capabilities.sql',
      '0007_session_executions.sql','0008_session_locator.sql',
      '0009_fixed_sessions.sql','0011_awaited_child_capacity.sql',
      '0019_session_rca_duration.sql','0020_github_action_main_sha.sql']){
    db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  }
  db.exec('COMMIT');
  db.prepare(`INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at)
    VALUES('wf','wf','{}',1,'active',1,1)`).run();
  db.prepare(`INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at)
    VALUES('v','wf','x',?,1)`).run(JSON.stringify(plan));
  db.prepare(`INSERT INTO runs(id,workflow_id,version_id,instance_id,
    request_digest,inputs,outcome,created_at,updated_at)
    VALUES(?,'wf','v','session-attempt','x','{}','succeeded',1,1)`).run(runId);
  db.prepare(`INSERT INTO step_attempts(attempt_id,run_id,step_id,
    capability_id,dispatch_id,state,repository,repository_id,workflow_ref,
    ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,
    created_at,updated_at)
    VALUES(?,?,'launch','github.action','dispatch','claimed',?,?,?, ?,123,2,123,2,1,1)`)
      .run(attemptId,runId,action.repository,String(action.repositoryId),
        action.repository+'/'+action.workflowPath+'@'+ref,ref);
  db.prepare(`INSERT INTO session_executions
    (run_id,step_id,slot,state,created_at,updated_at)
    VALUES(?,'launch',1,'ready',1,1)`).run(runId);
  let readCount=0;
  const adapter={prepare:(sql:string)=>({bind:(...values:unknown[])=>({
    first:async<T>()=>{
      const result=db.prepare(sql).get(...(values as []))??null;
      onRead?.(++readCount);
      return result as T|null;
    },
  })})} as unknown as D1Database;
  const env={DB:adapter,WORKFLOW_GITHUB_ACTION_IDENTITY:JSON.stringify({repository:action.repository,repositoryId:action.repositoryId,ciWorkflowId:999}),
    WORKFLOW_GITHUB_DISPATCH_TOKEN:'test-token',
    WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'test-audience',
    SESSION_DOMAIN:'sessions.example.invalid'} as Env;
  const services={oidc:async()=>true,physical:async()=>({state:'running' as const}),
    jobStart:async()=>Date.now()-60_000};
  const admit=(overrides:object={})=>decideSessionAdmission(env,
    {attempt_id:attemptId,oidc_jwt:'signed-jwt'}, {...services,...overrides});
  const cancel=()=>db.prepare(`INSERT INTO github_action_cancellations
    (attempt_id,run_id,step_id,cancel_requested_at)
    VALUES(?,?,'launch',1)`).run(attemptId,runId);
  return {db,admit,cancel,env,services};
}

test('real D1 migration and persisted ready attempt allow reviewed physical Session',async()=>{
  const f=fixture();
  try {
    const result=await f.admit();
    assert.equal(result.allowed,true);
    if(result.allowed){
      assert.equal(result.github_run_id,123);
      assert.equal(result.github_run_attempt,2);
      assert.equal(result.workflow_name,'ubuntu');
    }
  }finally{f.db.close();}
});

test('durable cancellation committed before admission denies despite Ready parent',async()=>{
  const f=fixture();
  try {f.cancel();assert.deepEqual(await f.admit(),{allowed:false});}
  finally{f.db.close();}
});

test('cancellation committed after physical inspection but before final admission read denies',async()=>{
  const f=fixture();
  try {
    const result=await f.admit({jobStart:async()=>{
      f.cancel();
      return Date.now()-60_000;
    }});
    assert.deepEqual(result,{allowed:false});
  }finally{f.db.close();}
});

test('physical Session leaving Ready while inspection is in flight denies',async()=>{
  const f=fixture();
  try {
    const result=await f.admit({jobStart:async()=>{
      f.db.prepare(`UPDATE session_executions SET state='stopping' WHERE run_id=?`).run(runId);
      return Date.now()-60_000;
    }});
    assert.deepEqual(result,{allowed:false});
  }finally{f.db.close();}
});


test('expired during final cancellation read is denied at the return boundary',async t=>{
  const started=Date.parse('2026-10-30T00:00:00Z');
  const deadline=started+20*60_000;
  let now=deadline-1;
  let reads=0;
  t.mock.method(Date,'now',()=>now);
  const f=fixture(count=>{
    reads=count;
    if(count===2) now=deadline+1;
  });
  try {
    const result=await f.admit({jobStart:async()=>started});
    assert.equal(reads,2,'the final D1 read must have occurred');
    assert.deepEqual(result,{allowed:false});
  }finally{f.db.close();}
});

function useDynamicMain(db: DatabaseSync, frozenSha: string | null = 'c'.repeat(40)) {
  const runtimePlan = structuredClone(plan);
  runtimePlan.steps[0].with.action.ref = 'refs/heads/main';
  db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(runtimePlan));
  db.prepare("UPDATE step_attempts SET ref=?,workflow_ref=?,resolved_sha=? WHERE attempt_id=?")
    .run('refs/heads/main', action.repository+'/'+action.workflowPath+'@refs/heads/main',
      frozenSha, attemptId);
}

test('dynamic main admits only the attempt-frozen physical SHA, not the published baseline', async () => {
  const f=fixture();
  try {
    const runtimeSha='c'.repeat(40);
    useDynamicMain(f.db,runtimeSha);
    let inspectedSha: string | undefined;
    const result=await f.admit({jobStart:async (runtime: {commitSha:string})=>{
      inspectedSha=runtime.commitSha;
      return Date.now()-60_000;
    }});
    assert.equal(result.allowed,true);
    assert.equal(inspectedSha,runtimeSha);
    assert.notEqual(inspectedSha,action.commitSha);
  } finally {f.db.close();}
});

test('dynamic main with missing or invalid frozen SHA is denied', async () => {
  for (const sha of [null,'g'.repeat(40)]) {
    const f=fixture();
    try {
      useDynamicMain(f.db,sha);
      assert.deepEqual(await f.admit(),{allowed:false});
    } finally {f.db.close();}
  }
});

test('session admission denies a changed frozen SHA before its final cancellation check', async () => {
  const f=fixture();
  try {
    useDynamicMain(f.db);
    const result=await f.admit({jobStart:async ()=>{
      f.db.prepare("UPDATE step_attempts SET resolved_sha=? WHERE attempt_id=?")
        .run('d'.repeat(40),attemptId);
      return Date.now()-60_000;
    }});
    assert.deepEqual(result,{allowed:false});
  } finally {f.db.close();}
});

test('dynamic main rejects an unreviewed branch ref', async () => {
  const f=fixture();
  try {
    useDynamicMain(f.db);
    const unreviewed='refs/heads/feature';
    const bad=structuredClone(plan);
    bad.steps[0].with.action.ref=unreviewed;
    f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(bad));
    f.db.prepare("UPDATE step_attempts SET ref=?,workflow_ref=? WHERE attempt_id=?")
      .run(unreviewed,action.repository+'/'+action.workflowPath+'@'+unreviewed,attemptId);
    assert.deepEqual(await f.admit(),{allowed:false});
  } finally {f.db.close();}
});

const domain='sessions.example.invalid';
const origin='https://code-server.'+domain;
function webFixture(name:'code-server'|'chrome'='code-server'){
 const f=fixture();
 const sessionOrigin='https://'+name+'.'+domain;
 const web={...action,workflowPath:'.github/workflows/'+name+'.yml'};
 const webPlan={...plan,github_action_approvals:[web],steps:[{id:'launch',uses:'github.run',
  with:{capability:'github.action',action:{...web,ref,inputs:{duration_mode:'explicit',duration_minutes:20}}}}]};
 f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(webPlan));
 f.db.prepare("UPDATE step_attempts SET workflow_ref=? WHERE attempt_id=?").run(web.repository+'/'+web.workflowPath+'@'+ref,attemptId);
 f.db.prepare("UPDATE session_executions SET session_url=?,rca_duration_minutes=20 WHERE run_id=?").run(sessionOrigin+'/',runId);
 return {...f,origin:sessionOrigin,webAdmit:(url=sessionOrigin,overrides={})=>decideWebSessionAdmission(f.env,{attempt_id:attemptId,session_url:url},{...f.services,...overrides})};
}
test('web admission uses exact signed locator, physical deadline and never grants a device',async()=>{
 const f=webFixture();
 try{
  const result=await f.webAdmit();
  assert.equal(result.allowed,true);
  if(result.allowed){assert.equal(result.workflow_name,'code-server');assert.equal(result.session_url,f.origin);assert.equal(result.github_run_id,123);assert.equal(result.github_run_attempt,2);}
  assert.deepEqual(await f.admit(),{allowed:false});
  f.db.prepare('UPDATE session_executions SET rca_duration_minutes=NULL').run();
  assert.deepEqual(await f.webAdmit(),{allowed:false});
  f.db.prepare('UPDATE session_executions SET rca_duration_minutes=20').run();
  for(const invalid of [f.origin+'/',f.origin+'/path',f.origin+'?x=y',
    'https://chrome.sessions.example.invalid','https://session-fixture.trycloudflare.com.evil.test'])
   assert.deepEqual(await f.webAdmit(invalid),{allowed:false});
 }finally{f.db.close();}
});
test('web admission rejects device-only Session and physical cancellation/locator races',async()=>{
 const device=fixture();
 try{assert.deepEqual(await decideWebSessionAdmission(device.env,{attempt_id:attemptId,session_url:origin},device.services),{allowed:false});}finally{device.db.close();}
 const f=webFixture();
 try{
  assert.deepEqual(await f.webAdmit(f.origin,{physical:async()=>({state:'unknown'})}),{allowed:false});
  assert.deepEqual(await f.webAdmit(f.origin,{jobStart:async()=>{
   f.db.prepare("UPDATE session_executions SET session_url=? WHERE run_id=?").run('https://chrome.sessions.example.invalid/',runId);
   return Date.now()-60_000;
  }}),{allowed:false});
 }finally{f.db.close();}
 const cancelled=webFixture();
 try{assert.deepEqual(await cancelled.webAdmit(cancelled.origin,{jobStart:async()=>{cancelled.cancel();return Date.now()-60_000;}}),{allowed:false});}
 finally{cancelled.db.close();}
});

test('Chrome uses exact reviewed physical web admission and is never a device grant',async()=>{
 const f=webFixture('chrome');
 try{
  const a=await f.webAdmit();
  assert.deepEqual(a,{allowed:true,attempt_id:attemptId,github_run_id:123,
   github_run_attempt:2,expires_at:(a as {expires_at:number}).expires_at,
   session_url:f.origin,workflow_name:'chrome'});
  assert.deepEqual(await f.admit(),{allowed:false});
  assert.deepEqual(await f.webAdmit(f.origin+'/'),{allowed:false});
  assert.deepEqual(await f.webAdmit('https://different.trycloudflare.com'),{allowed:false});
  f.cancel();
  assert.deepEqual(await f.webAdmit(),{allowed:false});
 }finally{f.db.close();}
});


test('Ubuntu GUI parent requires a fixed physical Session, frozen deadline and unchanged ownership',async()=>{
 const f=fixture();
 const admit=(overrides={})=>decideUbuntuBrowserParent(f.env,{attempt_id:attemptId},{...f.services,...overrides});
 try{
  assert.deepEqual(await admit(),{allowed:false});
  f.db.prepare("UPDATE session_executions SET fixed_key='fixed-ubuntu',rca_duration_minutes=20 WHERE run_id=?").run(runId);
  const result=await admit();
  assert.equal(result.allowed,true);
  if(result.allowed){
   assert.equal(result.workflow_name,'ubuntu');
   assert.equal(result.github_run_id,123);
   assert.equal(result.github_run_attempt,2);
   assert.equal(Object.hasOwn(result,'session_url'),false);
  }
  assert.deepEqual(await decideWebSessionAdmission(f.env,{attempt_id:attemptId,session_url:origin},f.services),{allowed:false});
  assert.deepEqual(await admit({jobStart:async()=>{
   f.db.prepare("UPDATE session_executions SET fixed_key=NULL WHERE run_id=?").run(runId);
   return Date.now()-60_000;
  }}),{allowed:false});
  f.db.prepare("UPDATE session_executions SET fixed_key='fixed-ubuntu',rca_duration_minutes=NULL WHERE run_id=?").run(runId);
  assert.deepEqual(await admit(),{allowed:false});
  f.db.prepare("UPDATE session_executions SET rca_duration_minutes=20 WHERE run_id=?").run(runId);
  f.cancel();
  assert.deepEqual(await admit(),{allowed:false});
 }finally{f.db.close();}
});

import {reviewedGitHubAction} from '../src/github-action-review.ts';
import type {DiscoveredAction} from '../src/github-action-contract.ts';

test('typed Session bindings retain physical authorization across all four connection paths',async()=>{
 const contract:DiscoveredAction={name:'Session fixture',type:'session',inputs:{
  duration_mode:{type:'choice',required:false,options:['explicit','repository'],default:'explicit'},
  duration_minutes:{type:'number',required:false,default:300},
 }};
 const started=Date.now()-60_000;
 for(const name of ['ubuntu','windows','chrome','code-server']){
  for(const key of ['duration_minutes','minutes']){
   const f=fixture();
   try{
    const grant=await reviewedGitHubAction({...action,workflowPath:'.github/workflows/'+name+'.yml',contract});
    const typed={...plan,parameters:{[key]:{type:'integer',minimum:1,maximum:300,required:false,default:300}},
     github_action_approvals:[grant],github_dynamic_input_contracts:{launch:contract},
     steps:[{id:'launch',uses:'github.run',needs:[],with:{capability:'github.action',
      action:{...grant,ref,inputs:{duration_mode:'explicit',duration_minutes:{ref:'inputs.'+key}}}}}]};
    f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(typed));
    f.db.prepare("UPDATE runs SET inputs=? WHERE id=?").run(JSON.stringify({[key]:60}),runId);
    f.db.prepare("UPDATE step_attempts SET workflow_ref=? WHERE attempt_id=?")
      .run(grant.repository+'/'+grant.workflowPath+'@'+ref,attemptId);
    const sessionOrigin='https://'+name+'.'+domain;
    const sessionUrl=name==='ubuntu'||name==='windows'?null:sessionOrigin+'/';
    f.db.prepare("UPDATE session_executions SET fixed_key='fixed-session',rca_duration_minutes=60,session_url=? WHERE run_id=?")
      .run(sessionUrl,runId);
    const services={...f.services,jobStart:async()=>started};
    const invoke=()=>name==='ubuntu'||name==='windows'?
      decideSessionAdmission(f.env,{attempt_id:attemptId,oidc_jwt:'signed'},services):
      decideWebSessionAdmission(f.env,{attempt_id:attemptId,session_url:sessionOrigin},services);
    const allowed=await invoke();
    assert.equal(allowed.allowed,true,name+'/'+key);
    if(allowed.allowed)assert.equal(allowed.expires_at,started+60*60_000);
    if(name==='ubuntu'){
     const browser=await decideUbuntuBrowserParent(f.env,{attempt_id:attemptId},services);
     assert.equal(browser.allowed,true,key);
     if(browser.allowed)assert.equal(browser.expires_at,started+60*60_000);
    }
    f.db.prepare("UPDATE session_executions SET rca_duration_minutes=61").run();
    assert.deepEqual(await invoke(),{allowed:false},'signed Ready duration mismatch');
    f.db.prepare("UPDATE session_executions SET rca_duration_minutes=60").run();
    for(const invalid of [0,301,1.5,'60']){
     f.db.prepare("UPDATE runs SET inputs=? WHERE id=?").run(JSON.stringify({[key]:invalid}),runId);
     assert.deepEqual(await invoke(),{allowed:false});
    }
    f.db.prepare("UPDATE runs SET inputs=? WHERE id=?").run(JSON.stringify({[key]:60}),runId);
    const changed={...typed,github_dynamic_input_contracts:{launch:{...contract,name:'unreviewed'}}};
    f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(changed));
    assert.deepEqual(await invoke(),{allowed:false},'contract digest mismatch');
    f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(typed));
    f.cancel();
    assert.deepEqual(await invoke(),{allowed:false},'durable cancel');
   }finally{f.db.close();}
  }
 }
});

import {generateKeyPair,SignJWT} from 'jose';
import {readSessionTunnelCredentials} from '../src/session-tunnel.ts';
import {handleGithubActionClaimRequest} from '../src/github-action-ingress.ts';

const tunnelId='f70ff985-a4ef-4643-bbbc-4a0ed4fc8415', testAccount='a'.repeat(32), tunnelDomain='sessions.example.invalid', tunnelAudience='workflow-github-action', tunnelToken='fixture-connector-token', tunnelApiToken='fixture-account-management-secret';
async function tunnelFixture(service='chrome',options:{mode?:string;state?:string;outcome?:string;type?:'session'|'task';durationMode?:'explicit'|'repository';started?:number;duration?:number}={}){
 const f=fixture();
 const a={...action,workflowPath:'.github/workflows/'+service+'.yml',type:options.type??'session'};
 const p={...plan,github_action_approvals:[a],steps:[{id:'launch',uses:'github.run',with:{capability:'github.action',action:{...a,ref,inputs:{duration_mode:options.durationMode??'explicit',duration_minutes:20,session_mode:options.mode??'fixed'}}}}]};
 f.db.prepare("UPDATE workflow_versions SET plan=? WHERE id='v'").run(JSON.stringify(p));
 f.db.prepare("UPDATE step_attempts SET workflow_ref=? WHERE attempt_id=?").run(a.repository+'/'+a.workflowPath+'@'+ref,attemptId);
 f.db.prepare("UPDATE session_executions SET state=?,fixed_key=? WHERE run_id=?").run(options.state??'starting',String(a.repositoryId)+':'+a.workflowPath,runId);
 f.db.prepare("UPDATE runs SET outcome=? WHERE id=?").run(options.outcome??'running',runId);
 if(options.state==='ready')f.db.prepare('UPDATE session_executions SET rca_duration_minutes=20').run();
 const env={...f.env,WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:tunnelAudience,SESSION_DOMAIN:tunnelDomain,TUNNEL_API_TOKEN:tunnelApiToken,CLOUDFLARE_ACCOUNT_ID:testAccount};
 const {privateKey,publicKey}=await generateKeyPair('RS256');
 const sign=(extra:Record<string,unknown>={})=>new SignJWT({repository:a.repository,repository_id:String(a.repositoryId),workflow_ref:a.repository+'/'+a.workflowPath+'@'+ref,ref,sha:a.commitSha,run_id:'123',run_attempt:'2',event_name:'workflow_dispatch',...extra}).setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com').setAudience(tunnelAudience).setIssuedAt().setExpirationTime('5m').sign(privateKey);
 const calls:Request[]=[];
 const entry={id:tunnelId,name:'session-'+service,config_src:'cloudflare',deleted_at:null};
 const list=()=>Response.json({success:true,result:[entry],result_info:{total_count:1}});
 const token=()=>Response.json({success:true,result:tunnelToken});
 const upstream=async(request:Request)=>request.url.endsWith('/token')?token():list();
 const started=options.started??Date.now()-60_000;
 const get=async(http=upstream,extra:Record<string,unknown>={},state='running',duration=options.duration,jobStart:()=>Promise<number|null>=async()=>started)=>readSessionTunnelCredentials(env,attemptId,await sign(extra),publicKey,async()=>({state:state as 'running'}),async request=>{calls.push(request);return http(request);},duration,jobStart);
 return {...f,env,publicKey,sign,get,calls,entry,list,token};
}

test('reviewed Web Sessions get only their own native connector credential',async()=>{
 for(const service of ['chrome','code-server','openlist','ubuntu']){
  const f=await tunnelFixture(service);
  try{
   const result=await f.get();
   assert.deepEqual(result,{status:200,origin:'https://'+service+'.'+tunnelDomain,token:tunnelToken});
   assert.equal(f.calls.length,2);
   const list=new URL(f.calls[0].url);
   assert.equal(list.pathname,'/client/v4/accounts/'+testAccount+'/cfd_tunnel');
   assert.equal(list.searchParams.get('name'),'session-'+service);
   assert.equal(list.searchParams.get('is_deleted'),'false');
   assert.equal(new URL(f.calls[1].url).pathname,list.pathname+'/'+tunnelId+'/token');
   for(const call of f.calls){
    assert.equal(call.method,'GET');
    assert.equal(call.redirect,'manual');
    assert.equal(call.headers.get('authorization'),'Bearer '+tunnelApiToken);
   }
   assert.ok(!JSON.stringify(result).includes(tunnelApiToken));
  }finally{f.db.close();}
 }
});

test('fixed Ubuntu can obtain GUI credential after its parent succeeds and SSH is Ready',async()=>{
 const f=await tunnelFixture('ubuntu',{state:'ready',outcome:'succeeded'});
 try{assert.equal((await f.get()).status,200);}finally{f.db.close();}
});

test('Task, Windows, temporary Ubuntu, stopped or settled non-Ubuntu sessions never contact Tunnel API',async()=>{
 for(const [service,options] of [
  ['chrome',{type:'task'}],['windows',{}],['ubuntu',{mode:'temporary'}],
  ['chrome',{state:'ready',outcome:'succeeded'}],['ubuntu',{state:'stopping'}],
  ['chrome',{state:'terminated'}],['chrome',{state:'uncertain'}],
 ] as const){
  const f=await tunnelFixture(service,options);
  try{assert.equal((await f.get()).status,403);assert.equal(f.calls.length,0);}
  finally{f.db.close();}
 }
});

test('wrong OIDC Run, unclaimed Attempt, wrong Slot holder, physical unknown and cancellation deny credential',async()=>{
 const f=await tunnelFixture();
 try{
  assert.equal((await f.get(undefined,{run_id:'124'})).status,403);
  assert.equal((await f.get(undefined,{},'unknown')).status,503);
  f.db.prepare("UPDATE step_attempts SET state='confirmed',owner_run_id=NULL,owner_run_attempt=NULL").run();
  assert.equal((await f.get()).status,403);
  f.db.prepare("UPDATE step_attempts SET state='claimed',owner_run_id=123,owner_run_attempt=2").run();
  f.db.prepare("UPDATE session_executions SET fixed_key='wrong'").run();
  assert.equal((await f.get()).status,403);
  f.db.prepare("UPDATE session_executions SET fixed_key=?").run(String(action.repositoryId)+':.github/workflows/chrome.yml');
  f.cancel();
  assert.equal((await f.get()).status,403);
  assert.equal(f.calls.length,0);
 }finally{f.db.close();}
});

test('Tunnel response cannot cross a durable cancellation committed during native API call',async()=>{
 const f=await tunnelFixture();
 try{
  const result=await f.get(async request=>{
   if(request.url.endsWith('/token')){f.cancel();return f.token();}
   return f.list();
  });
  assert.equal(result.status,403);
  assert.equal(f.calls.length,2);
 }finally{f.db.close();}
});

test('missing ambiguous deleted local or incomplete named tunnel discovery never obtains token',async()=>{
 const f=await tunnelFixture();
 try{
  for(const result of [
   [],[f.entry,f.entry],[{...f.entry,name:'session-other'}],[{...f.entry,deleted_at:'2026-01-01'}],[{...f.entry,config_src:'local'}]
  ]){
   f.calls.length=0;
   const response=await f.get(async()=>Response.json({success:true,result,result_info:{total_count:result.length}}));
   assert.equal(response.status,503);
   assert.equal(f.calls.length,1);
  }
  f.calls.length=0;
  assert.equal((await f.get(async()=>Response.json({success:true,result:[f.entry],result_info:{total_count:2}}))).status,503);
  assert.equal(f.calls.length,1);
 }finally{f.db.close();}
});

test('native credential API failures are bounded and do not expose upstream response',async()=>{
 const f=await tunnelFixture();
 try{
  for(const status of [403,429]){
   f.calls.length=0;
   const result=await f.get(async()=>new Response(tunnelApiToken,{status,headers:{'retry-after':'3600'}}));
   assert.equal(result.status,503);
   assert.equal(f.calls.length,1);
   assert.ok(!JSON.stringify(result).includes(tunnelApiToken));
  }
 }finally{f.db.close();}
});

test('Tunnel ingress accepts only the claimed Attempt and never a caller-selected Tunnel',async()=>{
 const f=await tunnelFixture();
 try{
  const jwt=await f.sign();
  const request=(body:object)=>new Request('https://workflow.example.invalid/github/action/tunnel',{
   method:'POST',headers:{authorization:'Bearer '+jwt,'content-type':'application/json'},body:JSON.stringify(body)
  });
  const inspect=async()=>({state:'running' as const});
  const invalid=await handleGithubActionClaimRequest(request({attemptId,tunnelId}),f.env,f.publicKey,inspect);
  assert.equal(invalid.status,400);
  const wrong=await handleGithubActionClaimRequest(request({attemptId:'33333333-3333-4333-8333-333333333333'}),f.env,f.publicKey,inspect);
  assert.equal(wrong.status,403);
  const unconfigured=await handleGithubActionClaimRequest(request({attemptId}),{...f.env,TUNNEL_API_TOKEN:undefined},f.publicKey,inspect);
  assert.equal(unconfigured.status,503);
  assert.ok(!JSON.stringify(await unconfigured.json()).includes(tunnelApiToken));
 }finally{f.db.close();}
});

test('configured fixed origin still requires the exact physical Web Session and its signed locator',async()=>{
 const f=webFixture('chrome');
 try{
  const env={...f.env,SESSION_DOMAIN:'sessions.example.invalid'};
  const origin='https://chrome.sessions.example.invalid';
  f.db.prepare('UPDATE session_executions SET session_url=?').run(origin+'/');
  const admit=(url:string)=>decideWebSessionAdmission(env,{attempt_id:attemptId,session_url:url},f.services);
  assert.equal((await admit(origin)).allowed,true);
  for(const url of ['https://code-server.sessions.example.invalid','https://chrome.sessions.example.invalid.evil.test',origin+'/',origin+'?x=1'])
   assert.equal((await admit(url)).allowed,false);
  f.db.prepare('UPDATE session_executions SET session_url=?').run('https://code-server.sessions.example.invalid');
  assert.equal((await admit('https://code-server.sessions.example.invalid')).allowed,false);
 }finally{f.db.close();}
});

test('expired physical Session never reads a connector credential, even during cleanup',async t=>{
 let now=Date.now();t.mock.method(Date,'now',()=>now);
 for(const service of ['ubuntu','chrome','code-server','openlist']){
  const f=await tunnelFixture(service,{state:service==='ubuntu'?'ready':'starting',outcome:service==='ubuntu'?'succeeded':'running',started:now-20*60_000});
  try{
   assert.equal((await f.get()).status,403,service);
   assert.equal(f.calls.length,0,service);
  }finally{f.db.close();}
 }
});

test('Tunnel credential cannot cross the existing physical Session deadline',async t=>{
 let now=Date.now();t.mock.method(Date,'now',()=>now);
 const f=await tunnelFixture('ubuntu',{state:'ready',outcome:'succeeded',started:now-20*60_000+1000});
 try{
  assert.equal((await f.get()).status,200);
  f.calls.length=0;
  const result=await f.get(async request=>{
   if(request.url.endsWith('/token')){now+=1000;return f.token();}
   return f.list();
  });
  assert.equal(result.status,403);
  assert.equal(f.calls.length,2);
 }finally{f.db.close();}
});

test('repository duration before Ready requires the signed reviewed Runner duration, after Ready uses frozen duration',async()=>{
 for(const service of ['chrome','code-server','openlist']){
  const f=await tunnelFixture(service,{durationMode:'repository'});
  try{
   assert.equal((await f.get()).status,403);
   assert.equal(f.calls.length,0);
   assert.equal((await f.get(undefined,{},'running',20)).status,200);
  }finally{f.db.close();}
 }
 const f=await tunnelFixture('ubuntu',{durationMode:'repository',state:'ready',outcome:'succeeded'});
 try{
  assert.equal((await f.get()).status,200);
  f.calls.length=0;
  assert.equal((await f.get(undefined,{},'running',21)).status,403);
  assert.equal(f.calls.length,0);
 }finally{f.db.close();}
});

test('unknown physical job start and inconsistent frozen duration never query Cloudflare',async()=>{
 const f=await tunnelFixture('ubuntu',{state:'ready',outcome:'succeeded'});
 try{
  assert.equal((await f.get(undefined,{},'running',undefined,async()=>null)).status,503);
  assert.equal(f.calls.length,0);
  f.db.prepare('UPDATE session_executions SET rca_duration_minutes=21').run();
  assert.equal((await f.get()).status,403);
  assert.equal(f.calls.length,0);
 }finally{f.db.close();}
});

test('expiry during tunnel discovery stops before token read',async t=>{
 let now=Date.now();t.mock.method(Date,'now',()=>now);
 const f=await tunnelFixture('chrome',{started:now-20*60_000+1000});
 try{
  const result=await f.get(async()=>{now+=1000;return f.list();});
  assert.equal(result.status,403);
  assert.equal(f.calls.length,1);
 }finally{f.db.close();}
});

test('HTTP tunnel route verifies exact physical job, uses reviewed duration and returns no-store',async t=>{
 const f=await tunnelFixture('openlist',{durationMode:'repository'});
 try{
  const jwt=await f.sign();
  const requests:string[]=[];
  t.mock.method(globalThis,'fetch',async(request:Request)=>{
   const url=new URL(request.url);
   requests.push(url.hostname+url.pathname);
   if(url.hostname==='api.github.com'){
    assert.equal(url.pathname,'/repos/lirtual/github-actions/actions/runs/123/attempts/2/jobs');
    return Response.json({total_count:1,jobs:[{id:7,run_id:123,head_sha:action.commitSha,name:'session',
      workflow_name:'openlist',status:'in_progress',started_at:new Date(Date.now()-60_000).toISOString()}]});
   }
   assert.equal(url.hostname,'api.cloudflare.com');
   return url.pathname.endsWith('/token')?f.token():f.list();
  });
  const request=(durationMinutes:unknown)=>new Request('https://workflow.example.invalid/github/action/tunnel',{
   method:'POST',headers:{authorization:'Bearer '+jwt,'content-type':'application/json'},
   body:JSON.stringify({attemptId,durationMinutes})
  });
  const inspect=async()=>({state:'running' as const});
  assert.equal((await handleGithubActionClaimRequest(request(301),f.env,f.publicKey,inspect)).status,400);
  assert.equal(requests.length,0);
  const result=await handleGithubActionClaimRequest(request(20),f.env,f.publicKey,inspect);
  assert.equal(result.status,200);
  assert.equal(result.headers.get('cache-control'),'no-store');
  assert.deepEqual(await result.json(),{result:'tunnel_credentials',origin:'https://openlist.'+tunnelDomain,token:tunnelToken});
  assert.equal(requests.length,3);
 }finally{f.db.close();}
});
