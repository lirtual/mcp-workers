import {execFileSync} from 'node:child_process';
import test from 'node:test';
import assert from 'node:assert/strict';
import {configurationPortalTarget as target} from './register-configuration-portal.mjs';
import {verifyConfigurationAccessPolicies} from './verify-configuration-access-policies.mjs';
import {verifyWorkflowConfigurationGuard} from './verify-workflow-configuration-guard.mjs';
import {verifyConfigurationWorkerDeployment} from './verify-configuration-worker-deployment.mjs';
import {attachFixedPortalServer} from './register-mcp-portal-server.mjs';
import {OWNER_POLICY,SERVICE_POLICY} from './verify-mcp-access-policies.mjs';

const env={
 CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-api-token',
 CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
 CONFIGURATION_ACCESS_AUD:'e'.repeat(64),
 MCP_GATEWAY_PORTAL_CLIENT_ID:'synthetic-gateway.access',
 MCP_GATEWAY_PORTAL_CLIENT_SECRET:'synthetic-gateway-secret',
 CLERK_OWNER_USER_ID:'user_test',
 CONFIGURATION_RECOVERY_RECIPIENT:'age1test',
};
const workflowGuardSha=execFileSync('git',['rev-parse','HEAD'],{encoding:'utf8'}).trim();
const configurationWorkerBindings=[
 {name:'CONFIGURATION_AGE_IDENTITY',type:'secret_text'},
 {name:'CLERK_OWNER_USER_ID',type:'plain_text',text:env.CLERK_OWNER_USER_ID},
 {name:'CONFIGURATION_RECOVERY_RECIPIENT',type:'plain_text',text:env.CONFIGURATION_RECOVERY_RECIPIENT},
 {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'},
 {name:'CONFIGURATION_ACCESS_ISSUER',type:'plain_text',text:env.CONFIGURATION_ACCESS_ISSUER},
 {name:'CONFIGURATION_ACCESS_AUD',type:'plain_text',text:env.CONFIGURATION_ACCESS_AUD},
 {name:'CONFIGURATION_GATEWAY_CLIENT_ID',type:'plain_text',text:env.MCP_GATEWAY_PORTAL_CLIENT_ID},
];
const responseJson=result=>Response.json({success:true,result,result_info:{page:1,total_pages:1}});
function preflightResponse(path,data,json=responseJson){
 if(path.endsWith('/organizations'))
  return json({auth_domain:'synthetic.cloudflareaccess.com'});
 if(path.endsWith('/apps'))return json(data.apps);
 if(path.endsWith('/workers/scripts/workflow-mcp-worker/deployments'))
  return json({deployments:[{id:'workflow-active',versions:[{version_id:'workflow-version',percentage:100}]}]});
 if(path.endsWith('/workers/scripts/workflow-mcp-worker/versions/workflow-version'))
  return json({annotations:{'workers/tag':workflowGuardSha}});
 if(path.endsWith('/workers/scripts/configuration-worker/deployments'))
  return json({deployments:[{id:'configuration-active',versions:[{version_id:'configuration-version',percentage:100}]}]});
 if(path.endsWith('/workers/scripts/configuration-worker/versions/configuration-version'))
  return json({annotations:{'workers/tag':workflowGuardSha},resources:{bindings:configurationWorkerBindings}});
 if(path.endsWith('/workers/scripts/configuration-worker/settings'))
  return json({observability:{enabled:true,logs:{invocation_logs:true}}});
 return null;
}
const gatewayId='93f24170-6bf8-4a06-bf97-fb11bd9268bf';
const policyId='00000000-1111-4111-8111-000000000001';
const owner=(precedence)=>({
 id:OWNER_POLICY.id,name:OWNER_POLICY.name,decision:OWNER_POLICY.decision,
 reusable:true,precedence,
 include:OWNER_POLICY.values.map(email=>({email:{email}})),exclude:[],require:[],
});
const sharedService=(precedence)=>({
 id:SERVICE_POLICY.id,name:SERVICE_POLICY.name,decision:SERVICE_POLICY.decision,
 reusable:true,precedence,
 include:SERVICE_POLICY.values.map(token_id=>({service_token:{token_id}})),
 exclude:[],require:[],
});
const gateway=(precedence=1)=>({
 id:policyId,name:'Configuration Gateway Service Auth',
 decision:'non_identity',reusable:true,precedence,
 include:[{service_token:{token_id:gatewayId}}],exclude:[],require:[],
});
function fixtures(){
 return {
  apps:[
   {name:'MCP Portal',type:'mcp_portal',domain:'mcp-portal.lirtual.dpdns.org',
    policies:[sharedService(1),owner(2)]},
   {name:'Configuration',type:'mcp',aud:'d'.repeat(64),policies:[owner(1),gateway(2)]},
   {name:'Configuration MCP Upstream',type:'self_hosted',
    domain:'config.lirtual.dpdns.org/mcp',aud:env.CONFIGURATION_ACCESS_AUD,
    policies:[gateway()]},
  ],
 };
}
const api=(data,seen=[])=>async(request)=>{
 seen.push({method:request.method,path:new URL(request.url).pathname});
 const path=new URL(request.url).pathname;
 if(path.endsWith('/organizations'))
  return Response.json({success:true,result:{auth_domain:'synthetic.cloudflareaccess.com'}});
 const response=preflightResponse(path,data);
 assert.ok(response,'unexpected Access/Worker API request');
 return response;
};
const check=(data,config=env)=>verifyConfigurationAccessPolicies(config,{},api(data));
const strictObject=(properties,required=Object.keys(properties))=>({
 type:'object',properties,required,additionalProperties:false,
});
const operation=(name,properties={})=>strictObject({
 operation:{type:'string',const:name},...properties,
});
function toolFixtures(){
 const scope=strictObject({
  project:{type:'string'},environment:{type:'string'},
 });
 const changes=[
  'create_project','rename_project','remove_project','create_environment',
  'rename_environment','remove_environment',
 ].map(name=>operation(name));
 changes.push(operation('set_entry',{
  project:{type:'string'},environment:{type:'string'},
  entry:strictObject({
   kind:{type:'string',const:'variable'},name:{type:'string'},value:{type:'string'},
  },['kind','name','value']),
  mode:{type:'string',enum:['create','replace']},
 }));
 changes.push(operation('remove_entry',{
  project:{type:'string'},environment:{type:'string'},
  kind:{type:'string',enum:['variable','secret']},name:{type:'string'},
 }));
 const mutate={type:'object',oneOf:[
  operation('initialize'),
  operation('change',{
   etag:{type:'string'},
   change:{type:'object',oneOf:changes},
  }),
 ]};
 const inventory=strictObject({scope,
  view:{type:'string',enum:['revision','names']},variable:{type:'string'},
 },[]);
 const imported=strictObject({
  project:{type:'string'},environment:{type:'string'},ciphertext:{type:'string'},
 });
 return [
  {name:'configuration_inventory',annotations:{readOnlyHint:true,idempotentHint:true,openWorldHint:false},inputSchema:inventory},
  {name:'configuration_mutate',annotations:{readOnlyHint:false,idempotentHint:false,openWorldHint:false},inputSchema:mutate},
  {name:'configuration_import',annotations:{readOnlyHint:false,idempotentHint:false,openWorldHint:false},inputSchema:imported},
 ];
}
const tools=toolFixtures();
test('Configuration uses existing Portal and exactly three bounded MCP tools',()=>{
 assert.deepEqual([target.id,target.name,target.origin,target.tools],[
  'configuration','Configuration','https://config.lirtual.dpdns.org/mcp',
  ['configuration_inventory','configuration_mutate','configuration_import']]);
 const authenticated=JSON.parse(target.authCredentials(env));
 assert.deepEqual(authenticated,{headers:{
  'cf-access-client-id':env.MCP_GATEWAY_PORTAL_CLIENT_ID,
  'cf-access-client-secret':env.MCP_GATEWAY_PORTAL_CLIENT_SECRET,
 }});
 assert.throws(()=>target.authCredentials({...env,MCP_GATEWAY_PORTAL_CLIENT_SECRET:''}),
  /credential_unavailable/);
 assert.doesNotThrow(()=>target.verifyPortalMapping({
  server_id:'configuration',on_behalf:false,default_disabled:false,
 }));
 for(const invalid of [
  {server_id:'configuration',on_behalf:true,default_disabled:false},
  {server_id:'configuration',on_behalf:false,default_disabled:true},
  {server_id:'configuration',on_behalf:false,default_disabled:false,
   updated_tools:[{name:'configuration_inventory',alias:'settings_inventory'}]},
 ])assert.throws(()=>target.verifyPortalMapping(invalid));
 assert.doesNotThrow(()=>target.verifyTools(tools));
 for(const invalid of [
  [...tools,{name:'configuration_export'}],tools.slice(1),
  [{...tools[0],inputSchema:strictObject({scope:tools[0].inputSchema.properties.scope},[])},...tools.slice(1)],
  [tools[0],tools[1],{...tools[2],inputSchema:{required:['project','environment','ciphertext'],
   properties:{project:{},environment:{},ciphertext:{},plaintext:{}},additionalProperties:false}}],
  [tools[0],{...tools[1],annotations:{...tools[1].annotations,readOnlyHint:true}},tools[2]],
  [tools[0],{...tools[1],annotations:{...tools[1].annotations,openWorldHint:true}},tools[2]],
 ])assert.throws(()=>target.verifyTools(invalid));
 const unsafeMutation=toolFixtures();
 const setEntry=unsafeMutation[1].inputSchema.oneOf[1].properties.change.oneOf
  .find(x=>x.properties.operation.const==='set_entry');
 setEntry.properties.entry.properties.kind={type:'string',enum:['variable','secret']};
 assert.throws(()=>target.verifyTools(unsafeMutation),
  /configuration_mutate_must_not_accept_secret_plaintext/);
});
test('Access accepts documented complete count metadata when total_pages is omitted',async()=>{
 const data=fixtures();
 const transport=async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/organizations'))return responseJson({auth_domain:'synthetic.cloudflareaccess.com'});
  const result=data.apps;
  return Response.json({success:true,result,result_info:{page:1,per_page:100,count:result.length,total_count:result.length}});
 };
 assert.equal(await verifyConfigurationAccessPolicies(env,{},transport),true);
});
test('Access inventory rejects missing, contradictory and partial completeness evidence',async()=>{
 const data=fixtures();
 for(const result_info of [
  {},{page:1,per_page:100,count:3},{page:2,total_pages:1},
  {page:1,total_pages:2},{page:1,total_pages:1,total_count:99},
  {page:1,total_pages:1,count:0},{page:1,total_count:99},
  {page:1,total_pages:0,total_count:3},
 ]){
  const transport=async request=>{
   const path=new URL(request.url).pathname;
   if(path.endsWith('/organizations'))return responseJson({auth_domain:'synthetic.cloudflareaccess.com'});
   return Response.json({success:true,result:data.apps,result_info});
  };
  await assert.rejects(verifyConfigurationAccessPolicies(env,{},transport),/configuration_access_inventory_unverifiable/);
 }
});
test('Access policy proof does not depend on Service Token inventory visibility',async()=>{
 const data=fixtures();
 const calls=[];
 const transport=async request=>{
  const path=new URL(request.url).pathname;
  calls.push(path);
  if(path.endsWith('/service_tokens'))
   return Response.json({success:true,result:[],result_info:{page:1,per_page:100,count:0,total_count:0,total_pages:0}});
  return preflightResponse(path,data);
 };
 assert.equal(await verifyConfigurationAccessPolicies(env,{},transport),true);
 assert.ok(!calls.some(path=>path.endsWith('/service_tokens')));
});
test('exact Owner, shared Portal and Gateway-only upstream Access policies pass',async()=>{
 const seen=[];
 assert.equal(await verifyConfigurationAccessPolicies(env,{},api(fixtures(),seen)),true);
 assert.equal(seen.length,2);
 assert.ok(seen.every(x=>x.method==='GET'));
});
test('privilege expansion, Owner drift, wrong issuer/audience and incomplete inventories fail closed',async()=>{
 const scenarios=[
  x=>{x.apps[1].policies[1].include.push({service_token:{token_id:'workflow-id'}});},
  x=>{x.apps[2].policies[0].include.push({service_token:{token_id:'workflow-id'}});},
  x=>{x.apps[2].policies.push({...owner(2)});},
  x=>{x.apps[1].policies[0].include=[{everyone:{}}];},
  x=>{x.apps[0].policies[1].include=[{everyone:{}}];},
  x=>{x.apps[0].policies[0].include.push({service_token:{token_id:'unexpected'}});},
  x=>{x.apps[2].aud='other';},
  x=>{x.apps[1].aud='not-a-cloudflare-access-audience';},
  x=>{x.apps[2].domain='config.lirtual.dpdns.org';},
  x=>{x.apps[2].name='Other';},
  x=>{x.apps[1].policies[1].id='different-policy-id';},
  x=>{x.apps[1].policies[1].id=undefined;x.apps[2].policies[0].id=undefined;},
  x=>{x.apps[1].policies[1].id=SERVICE_POLICY.id;x.apps[2].policies[0].id=SERVICE_POLICY.id;},
  x=>{x.apps[0].policies[1].id='different-owner-policy-id';},
  x=>{x.apps[2].policies[0].include=[{everyone:{}}];},
  x=>{x.apps[1].policies[1].include=[{service_token:{token_id:'workflow-id'}}];x.apps[2].policies[0].include=[{service_token:{token_id:'workflow-id'}}];},
  x=>{x.apps.push({...x.apps[1]});},
 ];
 for(const change of scenarios){
  const value=fixtures();change(value);
  await assert.rejects(check(value),/configuration_access_/);
 }
 for(const modified of [
  {...env,MCP_GATEWAY_PORTAL_CLIENT_ID:''},
  {...env,CONFIGURATION_ACCESS_AUD:''},
  {...env,CONFIGURATION_ACCESS_ISSUER:'https://other.cloudflareaccess.com'},
  {...env,CLOUDFLARE_API_TOKEN:''},
 ])await assert.rejects(check(fixtures(),modified),/configuration_access_/);
});
test('Configuration preflight fails before Portal create/sync or attachment',async()=>{
 const bad=fixtures();
 bad.apps[2].policies[0].include.push({service_token:{token_id:'workflow-id'}});
 const operations=[];
 await assert.rejects(
  attachFixedPortalServer(env,target,api(bad,operations)),/configuration_access_/);
 assert.equal(operations.every(x=>x.method==='GET'),true);
 assert.equal(operations.length,2);
});
for(const syncAllowed of [true,false])test(syncAllowed?'synthetic Portal enrollment works with the real eight-server inventory':'native upstream sync rejection cannot attach Configuration',async()=>{
 const source=fixtures();
 let portalServers=['workflow','database','raindrop','transcript','ssh','remote-control','github-actions','git-guardian']
  .map(server_id=>({server_id,on_behalf:false,default_disabled:false}));
 const saved=[];
 const json=result=>Response.json({success:true,result,result_info:{page:1,total_pages:1}});
 const transport=async request=>{
  const url=new URL(request.url),path=url.pathname,method=request.method;
  const admitted=preflightResponse(path,source,json);
  if(admitted)return admitted;
  if(path.endsWith('/access/apps'))return json(source.apps);
  if(path.endsWith('/access/organizations'))
   return json({auth_domain:'synthetic.cloudflareaccess.com'});
  if(path.endsWith('/portals/mcp-portal')&&method==='GET')return json({
   id:'mcp-portal',name:'MCP Portal',hostname:'mcp-portal.lirtual.dpdns.org',
   code_mode:'opt_in',secure_web_gateway:true,servers:structuredClone(portalServers),
  });
  if(path.endsWith('/servers')&&method==='GET')
   return json(portalServers.map(({server_id})=>({id:server_id})));
  if(path.endsWith('/servers')&&method==='POST'){
   const body=await request.json();
   assert.equal(body.id,'configuration');
   assert.equal(body.auth_type,'bearer');
   assert.equal(body.hostname,'https://config.lirtual.dpdns.org/mcp');
   assert.deepEqual(JSON.parse(body.auth_credentials),JSON.parse(target.authCredentials(env)));
   saved.push('server-created');
   return json({id:'configuration'});
  }
  if(path.endsWith('/servers/configuration/sync')&&method==='POST'){
   assert.ok(saved.includes('server-created'));
   if(!syncAllowed)return json({status:'error'});
   saved.push('server-synced');
   return json({status:'ready'});
  }
  if(path.endsWith('/servers/configuration')&&method==='GET')
   return json({id:'configuration',status:'ready',hostname:target.origin,
    auth_type:'bearer',tools});
  if(path.endsWith('/portals/mcp-portal')&&method==='PUT'){
   assert.ok(saved.includes('server-synced'));
   const body=await request.json();
   assert.ok(body.servers.find(s=>s.server_id==='configuration'));
   assert.equal(body.servers.length,9);
   portalServers=structuredClone(body.servers);
   saved.push('portal-attached');
   return json({...body,id:'mcp-portal'});
  }
  throw Error('unexpected API action');
 };
 const log=console.log,messages=[];
 try{
  console.log=(...args)=>messages.push(args.join(' '));
  if(syncAllowed)assert.equal(await attachFixedPortalServer(env,target,transport),true);
  else await assert.rejects(attachFixedPortalServer(env,target,transport),/portal_configuration_sync_failed/);
 }finally{console.log=log}
 assert.deepEqual(saved,syncAllowed?['server-created','server-synced','portal-attached']:['server-created']);
 assert.equal(portalServers.some(s=>s.server_id==='configuration'),syncAllowed);
 assert.ok(!messages.join(' ').includes(env.MCP_GATEWAY_PORTAL_CLIENT_SECRET));
});
test('incomplete existing Portal server inventory blocks before creating a target',async()=>{
 const source=fixtures();
 const portalServers=['workflow','database','raindrop','transcript','ssh','remote-control','github-actions','git-guardian']
  .map(server_id=>({server_id,on_behalf:false,default_disabled:false}));
 const serverInventory=portalServers.filter(x=>x.server_id!=='database');
 const json=result=>Response.json({success:true,result,result_info:{page:1,total_pages:1}});
 const transport=async request=>{
  const path=new URL(request.url).pathname;
  const admitted=preflightResponse(path,source,json);
  if(admitted)return admitted;
  if(path.endsWith('/access/apps'))return json(source.apps);
  if(path.endsWith('/access/organizations'))return json({auth_domain:'synthetic.cloudflareaccess.com'});
  if(path.endsWith('/portals/mcp-portal'))return json({
   id:'mcp-portal',name:'MCP Portal',hostname:'mcp-portal.lirtual.dpdns.org',
   servers:portalServers,
  });
  if(path.endsWith('/servers'))return json(serverInventory.map(x=>({id:x.server_id})));
  throw Error('registration must stop before writes');
 };
 await assert.rejects(attachFixedPortalServer(env,target,transport),/portal_inventory_incomplete/);
});

test('Configuration Portal alias drift blocks registration before server sync or attachment',async()=>{
 const source=fixtures();
 const servers=['workflow','database','raindrop','transcript','ssh','remote-control','github-actions','git-guardian']
  .map(server_id=>({server_id,on_behalf:false,default_disabled:false}));
 servers.push({server_id:'configuration',on_behalf:false,default_disabled:false,
  updated_tools:[{name:'configuration_inventory',alias:'settings_inventory'}]});
 const json=result=>Response.json({success:true,result,result_info:{page:1,total_pages:1}});
 const transport=async request=>{
  const path=new URL(request.url).pathname;
  const admitted=preflightResponse(path,source,json);
  if(admitted)return admitted;
  if(path.endsWith('/access/apps'))return json(source.apps);
  if(path.endsWith('/access/organizations'))
   return json({auth_domain:'synthetic.cloudflareaccess.com'});
  if(path.endsWith('/portals/mcp-portal'))return json({
   id:'mcp-portal',name:'MCP Portal',hostname:'mcp-portal.lirtual.dpdns.org',
   servers,
  });
  throw Error('alias drift must stop before server lookup or writes');
 };
 await assert.rejects(attachFixedPortalServer(env,target,transport),
  /configuration_portal_tool_alias_not_allowed/);
});

test('missing deployed Workflow guard blocks before any Portal lookup or write',async()=>{
 const operations=[];
 const guardedTarget={
  ...target,
  async verifyPreflight(env,unused,transport){
   await verifyConfigurationAccessPolicies(env,unused,transport);
   await verifyWorkflowConfigurationGuard(env,transport,()=>({
    ancestor:true,policy:'',discovery:'',compiler:'',runner:'',
   }));
  },
 };
 await assert.rejects(
  attachFixedPortalServer(env,guardedTarget,api(fixtures(),operations)),
  /workflow_configuration_guard_not_deployed/);
 assert.equal(operations.length,4);
 assert.ok(operations.every(x=>x.method==='GET'));
 assert.ok(!operations.some(x=>x.path.includes('/portals/')||x.path.endsWith('/servers')));
});

test('Configuration Worker binding drift blocks before any Portal lookup or write',async()=>{
 const operations=[];
 const transport=async request=>{
  const path=new URL(request.url).pathname;
  if(path.endsWith('/workers/scripts/configuration-worker/versions/configuration-version')){
   operations.push({method:request.method,path});
   const bad=configurationWorkerBindings.filter(x=>x.name!=='CONFIGURATION_ACCESS_AUD');
   return responseJson({annotations:{'workers/tag':workflowGuardSha},resources:{bindings:bad}});
  }
  const response=preflightResponse(path,fixtures());
  if(response){operations.push({method:request.method,path});return response;}
  throw Error('Configuration binding drift must stop before Portal access');
 };
 await assert.rejects(
  attachFixedPortalServer(env,target,transport),
  /configuration_worker_admission_binding_contract_failed/);
 assert.ok(operations.some(x=>x.path.endsWith('/workers/scripts/configuration-worker/settings')));
 assert.ok(operations.every(x=>x.method==='GET'));
 assert.ok(!operations.some(x=>x.path.includes('/portals/')||x.path.endsWith('/servers')));
});
