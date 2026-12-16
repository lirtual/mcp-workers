import test from 'node:test';
import assert from 'node:assert/strict';
import {configurationPortalTarget as target} from './register-configuration-portal.mjs';
import {verifyConfigurationAccessPolicies} from './verify-configuration-access-policies.mjs';
import {attachFixedPortalServer} from './register-mcp-portal-server.mjs';

const env={
 CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'synthetic-api-token',
 CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
 CONFIGURATION_ACCESS_AUD:'e'.repeat(64),
 MCP_GATEWAY_PORTAL_CLIENT_ID:'synthetic-gateway.access',
 MCP_GATEWAY_PORTAL_CLIENT_SECRET:'synthetic-gateway-secret',
};
const gatewayId='93f24170-6bf8-4a06-bf97-fb11bd9268bf';
const policyId='00000000-1111-4111-8111-000000000001';
const owner={id:'659d043c-e957-4c91-9f33-2416c52ecbe5',
 name:'Default Allow Rule',decision:'allow',reusable:true,precedence:1,
 include:[{email:{email:'synthetic@example.invalid'}}],exclude:[],require:[]};
const service=(precedence=1)=>({
 id:policyId,name:'Configuration Gateway Service Auth',
 decision:'non_identity',reusable:true,precedence,
 include:[{service_token:{token_id:gatewayId}}],exclude:[],require:[],
});
function fixtures(){
 return {
 apps:[
  {name:'MCP Portal',type:'mcp_portal',policies:[{...owner}]},
  {name:'Configuration',type:'mcp',policies:[{...owner},{...service(2)}]},
  {name:'Configuration MCP Upstream',type:'self_hosted',
   domain:'config.lirtual.dpdns.org/mcp',aud:env.CONFIGURATION_ACCESS_AUD,
   policies:[{...service()}]},
 ],
 tokens:[{name:'mcp-gateway-worker',id:gatewayId,client_id:env.MCP_GATEWAY_PORTAL_CLIENT_ID},
         {name:'workflow-mcp-worker',id:'workflow-id',client_id:'workflow.access'}],
 };
}
const api=(data,seen=[])=>async(request)=>{
 seen.push({method:request.method,path:new URL(request.url).pathname});
 const path=new URL(request.url).pathname;
 const payload=path.endsWith('/apps')?data.apps:path.endsWith('/service_tokens')?data.tokens:null;
 assert.ok(payload,'unexpected access request');
 return Response.json({success:true,result:payload,result_info:{page:1,total_pages:1}});
};
const check=(data,config=env)=>verifyConfigurationAccessPolicies(config,{},api(data));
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
 const valid=[
  {name:'configuration_inventory',annotations:{readOnlyHint:true}},
  {name:'configuration_mutate',annotations:{readOnlyHint:false}},
  {name:'configuration_import',annotations:{readOnlyHint:false},
   inputSchema:{required:['project','environment','ciphertext'],properties:{
    project:{},environment:{},ciphertext:{},
   }}},
 ];
 assert.doesNotThrow(()=>target.verifyTools(valid));
 for(const t of [[...valid,{name:'configuration_export'}],valid.slice(1),[
  valid[0],valid[1],{...valid[2],inputSchema:{required:['etag','entries','ciphertext']}},
 ],[valid[0],{...valid[1],annotations:{readOnlyHint:true}},valid[2]]])
  assert.throws(()=>target.verifyTools(t));
});
test('matching Access MCP app, Gateway-only upstream Access and credential ID pass',async()=>{
 const seen=[];
 assert.equal(await verifyConfigurationAccessPolicies(env,{},api(fixtures(),seen)),true);
 assert.equal(seen.length,2);
 assert.ok(seen.every(x=>x.method==='GET'));
});
test('all privilege expansion, drift and incomplete app/Token inventories are rejected',async()=>{
 const scenarios=[
  x=>{x.apps[1].policies[1].include.push({service_token:{token_id:'workflow-id'}});},
  x=>{x.apps[2].policies[0].include.push({service_token:{token_id:'workflow-id'}});},
  x=>{x.apps[2].policies.push({...owner});},
  x=>{x.apps[1].policies[0].include=[{everyone:{}}];},
  x=>{x.apps[2].aud='other';},
  x=>{x.apps[2].domain='config.lirtual.dpdns.org';},
  x=>{x.apps[2].name='Other';},
  x=>{x.apps[1].policies[1].id='different-policy-id';},
  x=>{x.apps[0].policies[0].id='different-owner-policy-id';},
  x=>{x.apps[2].policies[0].include=[{everyone:{}}];},
  x=>{x.tokens=x.tokens.filter(t=>t.name!=='mcp-gateway-worker');},
  x=>{x.apps.push({...x.apps[1]});},
 ];
 for(const change of scenarios){
  const value=fixtures();change(value);
  await assert.rejects(check(value),/configuration_access_/);
 }
 for(const modified of [
  {...env,MCP_GATEWAY_PORTAL_CLIENT_ID:'workflow.access'},
  {...env,CONFIGURATION_ACCESS_AUD:''},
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

test('synthetic Portal enrollment uses native custom Access headers and preserves other servers',async()=>{
 const source=fixtures();
 let portalServers=['workflow','database','raindrop','transcript','ssh','remote-control','github-actions','git-guardian']
  .map(server_id=>({server_id,on_behalf:false,default_disabled:false}));
 const saved=[];
 const tools=[
  {name:'configuration_inventory',annotations:{readOnlyHint:true}},
  {name:'configuration_mutate',annotations:{readOnlyHint:false}},
  {name:'configuration_import',annotations:{readOnlyHint:false},
   inputSchema:{required:['project','environment','ciphertext'],properties:{
    project:{},environment:{},ciphertext:{},
   }}},
 ];
 const json=result=>Response.json({success:true,result,result_info:{page:1,total_pages:1}});
 const transport=async request=>{
  const url=new URL(request.url),path=url.pathname,method=request.method;
  if(path.endsWith('/access/apps'))return json(source.apps);
  if(path.endsWith('/access/service_tokens'))return json(source.tokens);
  if(path.endsWith('/portals/mcp-portal')&&method==='GET')return json({
   id:'mcp-portal',name:'MCP Portal',hostname:'mcp-portal.lirtual.dpdns.org',
   code_mode:false,secure_web_gateway:false,servers:structuredClone(portalServers),
  });
  if(path.endsWith('/servers')&&method==='GET')return json(
   [...portalServers,{server_id:'another'}].map(({server_id})=>({id:server_id})));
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
   saved.push('server-synced');
   return json({status:'ready'});
  }
  if(path.endsWith('/servers/configuration')&&method==='GET')
   return json({id:'configuration',status:'ready',hostname:target.origin,auth_type:'bearer',tools});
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
 const log=console.log;
 const messages=[];
 try{
  console.log=(...args)=>messages.push(args.join(' '));
  assert.equal(await attachFixedPortalServer(env,target,transport),true);
 }finally{console.log=log}
 assert.deepEqual(saved,['server-created','server-synced','portal-attached']);
 assert.ok(portalServers.some(s=>s.server_id==='configuration'));
 assert.ok(!messages.join(' ').includes(env.MCP_GATEWAY_PORTAL_CLIENT_SECRET));
});
