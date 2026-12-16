import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdtempSync,mkdirSync,writeFileSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {compareDeployedWorkerSource} from './worker-deployment-preflight.mjs';
import {verifyWorkflowConfigurationGuard} from './verify-workflow-configuration-guard.mjs';

const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-token'};
const sha='b'.repeat(40);
function transport({deployments=[{versions:[{version_id:'active-version',percentage:100}]}],
 annotations={'workers/tag':sha},status=200}={}){
 return async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/deployments'))
   return Response.json({success:true,result:{deployments}},{status});
  if(path.endsWith('/versions/active-version'))
   return Response.json({success:true,result:{annotations}},{status});
  throw Error('unexpected Cloudflare request');
 };
}
test('one fully active Workflow version with all three source guards passes',async()=>{
 const calls=[];
 const api=async request=>{
  calls.push(new URL(request.url).pathname);
  return transport()(request);
 };
 assert.equal(await verifyWorkflowConfigurationGuard(env,api,(tag,worker)=>{
  assert.equal(tag,sha);
  assert.equal(worker,'workflow-mcp-worker');
  return 'matches';
 }),true);
 assert.equal(calls.length,2);
});
test('split traffic, missing deployment and invalid version identity fail closed',async()=>{
 for(const deployments of [
  [],
  [{versions:[{version_id:'active-version',percentage:99}]}],
  [{versions:[{version_id:'active-version',percentage:50},{version_id:'other',percentage:50}]}],
  [{versions:[]}],
  [{versions:[{version_id:'',percentage:100}]}],
 ])await assert.rejects(
  verifyWorkflowConfigurationGuard(env,transport({deployments}),()=>'matches'),
  /workflow_configuration_guard_/);
});
test('missing source tag, untrusted commit and different deployed application source fail closed',async()=>{
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  transport({annotations:{}}),()=>'matches'),/source_unverifiable/);
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  transport(),()=>'untrusted'),/source_not_in_main/);
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  transport(),()=>'different'),/workflow_configuration_guard_not_deployed/);
});
test('deployed source comparison uses Git identity rather than text patterns',()=>{
 const cwd=mkdtempSync(join(tmpdir(),'configuration-admission-source-'));
 const git=(...args)=>execFileSync('git',args,{cwd,encoding:'utf8',stdio:['ignore','pipe','ignore']}).trim();
 const put=(path,contents)=>{mkdirSync(join(cwd,path,'..'),{recursive:true});writeFileSync(join(cwd,path),contents);};
 const commit=()=>{git('add','.');git('commit','-qm','synthetic fixture');return git('rev-parse','HEAD');};
 try{
  git('init','-q');git('config','user.name','Synthetic');git('config','user.email','synthetic@example.test');
  const path='apps/workflow-mcp-worker/src/portal-tool-policy.ts';
  put(path,'export function allowed() { return false; }');
  put('apps/configuration-worker/src/mcp.ts','export const enabled = true;');
  const reviewed=commit();
  put('README.md','unrelated documentation');
  put('apps/configuration-worker/tests/example.ts','unrelated test source');
  commit();
  assert.equal(compareDeployedWorkerSource(reviewed,'workflow-mcp-worker',cwd),'matches');
  assert.equal(compareDeployedWorkerSource(reviewed,'configuration-worker',cwd),'matches');
  put(path,'export function allowed() {\n  return false;\n}');
  const formatted=commit();
  assert.equal(compareDeployedWorkerSource(formatted,'workflow-mcp-worker',cwd),'matches');
  assert.equal(compareDeployedWorkerSource(reviewed,'workflow-mcp-worker',cwd),'different');
  assert.equal(compareDeployedWorkerSource(reviewed,'configuration-worker',cwd),'matches');
  put(path,'export function allowed() { return true; }');
  const changed=commit();
  assert.notEqual(changed,formatted);
  assert.equal(compareDeployedWorkerSource(formatted,'workflow-mcp-worker',cwd),'different');
  put('apps/configuration-worker/src/contract.ts','export const contract = 1;');
  commit();
  assert.equal(compareDeployedWorkerSource(changed,'workflow-mcp-worker',cwd),'different');
  assert.equal(compareDeployedWorkerSource(reviewed,'configuration-worker',cwd),'different');
  assert.equal(compareDeployedWorkerSource('0'.repeat(40),'workflow-mcp-worker',cwd),'untrusted');
 }finally{rmSync(cwd,{recursive:true,force:true});}
});
test('Cloudflare read errors and invalid credentials fail closed',async()=>{
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  async()=>new Response('',{status:403}),()=>'matches'),/read_unavailable/);
 await assert.rejects(verifyWorkflowConfigurationGuard({
  ...env,CLOUDFLARE_API_TOKEN:'',
 },transport(),()=>'matches'),/auth_unavailable/);
});
