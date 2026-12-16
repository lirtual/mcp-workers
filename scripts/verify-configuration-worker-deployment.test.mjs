import test from 'node:test';
import assert from 'node:assert/strict';
import {verifyConfigurationWorkerDeployment} from './verify-configuration-worker-deployment.mjs';

const env={
 CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-token',
 CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
 CONFIGURATION_ACCESS_AUD:'b'.repeat(64),
 MCP_GATEWAY_PORTAL_CLIENT_ID:'gateway-identity.access',
 CLERK_OWNER_USER_ID:'user_test',
 CONFIGURATION_RECOVERY_RECIPIENT:'age1test',
};
const sha='c'.repeat(40);
const source={
 ancestor:true,
 access:"import {createRemoteJWKSet,jwtVerify} from 'jose'; createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs')); jwtVerify(token,keys??signingKeys(env.CONFIGURATION_ACCESS_ISSUER!),{issuer:env.CONFIGURATION_ACCESS_ISSUER!,audience:env.CONFIGURATION_ACCESS_AUD!,algorithms:['RS256'],requiredClaims:['exp','iat','iss','aud']}); CONFIGURATION_ACCESS_ISSUER CONFIGURATION_ACCESS_AUD CONFIGURATION_GATEWAY_CLIENT_ID payload.type==='app'&&payload.sub===''&&payload.common_name===env.CONFIGURATION_GATEWAY_CLIENT_ID",
 mcp:"server.registerTool('configuration_inventory') server.registerTool('configuration_mutate') server.registerTool('configuration_import') configurationMcpFetch verifyConfigurationAccess if(!accessConfigured(env))return Response.json({error:'configuration_auth_unavailable'},{status:503,headers}); if(!await verify(request,env))",
 owner:"if(url.pathname==='/mcp')return configurationMcpFetch(request,env);",
};
function bindings(overrides={}){
 return [
  {name:'CONFIGURATION_AGE_IDENTITY',type:'secret_text'},
  {name:'CLERK_OWNER_USER_ID',type:'plain_text',text:env.CLERK_OWNER_USER_ID},
  {name:'CONFIGURATION_RECOVERY_RECIPIENT',type:'plain_text',text:env.CONFIGURATION_RECOVERY_RECIPIENT},
  {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'},
  {name:'CONFIGURATION_ACCESS_ISSUER',type:'plain_text',text:env.CONFIGURATION_ACCESS_ISSUER},
  {name:'CONFIGURATION_ACCESS_AUD',type:'plain_text',text:env.CONFIGURATION_ACCESS_AUD},
  {name:'CONFIGURATION_GATEWAY_CLIENT_ID',type:'plain_text',text:env.MCP_GATEWAY_PORTAL_CLIENT_ID},
 ].map(x=>({...x,...(overrides[x.name]||{})}));
}
function transport({
 active=[{versions:[{version_id:'active',percentage:100}]}],
 tag=sha,liveBindings=bindings(),observability={enabled:true,logs:{invocation_logs:true}},
}={}){
 return async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/deployments'))
   return Response.json({success:true,result:{deployments:active}});
  if(path.endsWith('/versions/active'))
   return Response.json({success:true,result:{annotations:{'workers/tag':tag},
    resources:{bindings:liveBindings}}});
  if(path.endsWith('/settings'))
   return Response.json({success:true,result:{observability}});
  throw Error('unexpected Worker API request');
 };
}
test('active Configuration Worker has exact Access identity and storage binding contract',async()=>{
 assert.equal(await verifyConfigurationWorkerDeployment(env,transport(),()=>source),true);
});
test('route-local Access verification admits the lazy MCP handler only after successful verification',async()=>{
 const lazy={...source,
  mcp:source.mcp+' export async function configurationMcpFetchAfterVerifiedAccess(request:Request,env:Env):Promise<Response>{ return handleConfigurationMcpRequest(request,env); }',
  owner:"if(url.pathname==='/mcp'){ if(!accessConfigured(env))return failure(503,'configuration_auth_unavailable'); const {verifyConfigurationAccess}=await import('./access.ts'); if(!await verifyConfigurationAccess(request,env))return failure(403,'unauthorized'); const {configurationMcpFetchAfterVerifiedAccess}=await import('./mcp.ts'); return configurationMcpFetchAfterVerifiedAccess(request,env); }",
 };
 assert.equal(await verifyConfigurationWorkerDeployment(env,transport(),()=>lazy),true);
 for(const missing of [
  "if(!accessConfigured(env))return failure(503,'configuration_auth_unavailable');",
  "if(!await verifyConfigurationAccess(request,env))return failure(403,'unauthorized');",
 ]){
  await assert.rejects(verifyConfigurationWorkerDeployment(env,transport(),
   ()=>({...lazy,owner:lazy.owner.replace(missing,'')})),/configuration_worker_admission_runtime_source_not_deployed/);
 }
});
test('missing, split or partial active Worker deployment fails closed',async()=>{
 for(const active of [
  [],
  [{versions:[{version_id:'active',percentage:99}]}],
  [{versions:[{version_id:'active',percentage:50},{version_id:'other',percentage:50}]}],
  [{versions:[]}],
 ])await assert.rejects(
  verifyConfigurationWorkerDeployment(env,transport({active}),()=>source),
  /configuration_worker_admission_/);
});
test('untagged, untrusted or incomplete Configuration source fails closed',async()=>{
 await assert.rejects(verifyConfigurationWorkerDeployment(env,transport({tag:null}),()=>source),
  /configuration_worker_admission_source_unverifiable/);
 await assert.rejects(verifyConfigurationWorkerDeployment(env,transport(),()=>({...source,ancestor:false})),
  /configuration_worker_admission_source_not_in_main/);
 for(const key of ['access','mcp','owner'])
  await assert.rejects(verifyConfigurationWorkerDeployment(env,transport(),
   ()=>({...source,[key]:'missing security contract'})),
   /configuration_worker_admission_runtime_source_not_deployed/);
 for(const required of [
  "createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs'))",
  'jwtVerify(token,keys??signingKeys(env.CONFIGURATION_ACCESS_ISSUER!),{',
  'issuer:env.CONFIGURATION_ACCESS_ISSUER!',
  'audience:env.CONFIGURATION_ACCESS_AUD!',
 ]){
  await assert.rejects(verifyConfigurationWorkerDeployment(env,transport(),
   ()=>({...source,access:source.access.replace(required,'')})),
   /configuration_worker_admission_runtime_source_not_deployed/);
 }
});
test('wrong, partial or expanded Access/storage bindings fail closed',async()=>{
 const cases=[
  bindings({'CONFIGURATION_ACCESS_ISSUER':{text:'https://other.cloudflareaccess.com'}}),
  bindings({'CONFIGURATION_ACCESS_AUD':{text:'wrong'}}),
  bindings({'CONFIGURATION_GATEWAY_CLIENT_ID':{text:'workflow.access'}}),
  bindings().filter(x=>x.name!=='CONFIGURATION_ACCESS_AUD'),
  bindings().filter(x=>x.name!=='CONFIGURATION_BUCKET'),
  bindings().concat({name:'MCP_ACCESS_TOKEN',type:'secret_text'}),
  bindings({'CONFIGURATION_BUCKET':{type:'plain_text',text:'wrong'}}),
 ];
 for(const liveBindings of cases)
  await assert.rejects(verifyConfigurationWorkerDeployment(env,
   transport({liveBindings}),()=>source),/configuration_worker_admission_binding_contract_failed/);
});
test('disabled observability or mismatched Owner/recovery identity fails closed',async()=>{
 await assert.rejects(verifyConfigurationWorkerDeployment(env,
  transport({observability:{enabled:false,logs:{invocation_logs:false}}}),()=>source),
  /configuration_worker_admission_binding_contract_failed/);
 await assert.rejects(verifyConfigurationWorkerDeployment({
  ...env,CLERK_OWNER_USER_ID:'user_other',
 },transport(),()=>source),/configuration_worker_admission_binding_contract_failed/);
 await assert.rejects(verifyConfigurationWorkerDeployment({
  ...env,CONFIGURATION_RECOVERY_RECIPIENT:'age1other',
 },transport(),()=>source),/configuration_worker_admission_binding_contract_failed/);
});
test('missing release-source identities fail before Cloudflare reads',async()=>{
 let calls=0;
 await assert.rejects(verifyConfigurationWorkerDeployment({
  ...env,CONFIGURATION_ACCESS_AUD:'',
 },async()=>{calls++;throw Error('unexpected')},()=>source),
 /configuration_worker_admission_identity_unavailable/);
 assert.equal(calls,0);
});
