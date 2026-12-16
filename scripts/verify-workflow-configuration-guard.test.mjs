import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyWorkflowConfigurationGuard} from './verify-workflow-configuration-guard.mjs';

const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-token'};
const sha='b'.repeat(40);
const source={
 ancestor:true,
 policy:"const WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES=['configuration_'] as const; export function isWorkflowPortalToolAllowed(endpoint,tool){if(endpoint!==PRODUCTION_PORTAL_ENDPOINT)return true;return !WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES.some(prefix=>tool.startsWith(prefix));}",
 discovery:'!isWorkflowPortalToolAllowed(PRODUCTION_PORTAL_ENDPOINT,tool.name);!isWorkflowPortalToolAllowed(PRODUCTION_PORTAL_ENDPOINT,name);',
 compiler:"publicMcpEndpoint(withData.endpoint); if(!isWorkflowPortalToolAllowed(withData.endpoint,withData.tool)) throw new PlanError('portal_tool_not_available');".repeat(4),
 runner:"if(!isWorkflowPortalToolAllowed(endpoint,tool)) throw Error('portal_tool_not_available');",
};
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
 assert.equal(await verifyWorkflowConfigurationGuard(env,api,tag=>{
  assert.equal(tag,sha);return source;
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
  verifyWorkflowConfigurationGuard(env,transport({deployments}),()=>source),
  /workflow_configuration_guard_/);
});
test('missing source tag, untrusted commit and any missing isolation layer fail closed',async()=>{
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  transport({annotations:{}}),()=>source),/source_unverifiable/);
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  transport(),()=>({...source,ancestor:false})),/source_not_in_main/);
 for(const key of ['policy','discovery','compiler','runner'])
  await assert.rejects(verifyWorkflowConfigurationGuard(env,transport(),
   ()=>({...source,[key]:'missing guard'})),/workflow_configuration_guard_not_deployed/);
 const compilerWithMissingMultiStepForeachGuard={
  ...source,
  compiler:source.compiler.replace(
   "if(!isWorkflowPortalToolAllowed(withData.endpoint,withData.tool))",
   "if(isWorkflowPortalToolAllowed(withData.endpoint,withData.tool)",
  ),
 };
 await assert.rejects(verifyWorkflowConfigurationGuard(env,transport(),
  ()=>({...source,compiler:source.compiler.replace('publicMcpEndpoint(', 'validatedEndpoint(')})),
  /workflow_configuration_guard_not_deployed/);
 await assert.rejects(verifyWorkflowConfigurationGuard(env,transport(),
  ()=>compilerWithMissingMultiStepForeachGuard),/workflow_configuration_guard_not_deployed/);
 await assert.rejects(verifyWorkflowConfigurationGuard(env,transport(),
  ()=>({...source,policy:"const WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES=['configuration_'] as const; return true;"})),
  /workflow_configuration_guard_not_deployed/);
});
test('Cloudflare read errors and invalid credentials fail closed',async()=>{
 await assert.rejects(verifyWorkflowConfigurationGuard(env,
  async()=>new Response('',{status:403}),()=>source),/read_unavailable/);
 await assert.rejects(verifyWorkflowConfigurationGuard({
  ...env,CLOUDFLARE_API_TOKEN:'',
 },transport(),()=>source),/auth_unavailable/);
});
