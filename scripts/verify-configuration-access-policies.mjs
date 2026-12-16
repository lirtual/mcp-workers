// Read-only preflight for Configuration's distinct Gateway-only Access path.
// Never creates or broadens production Access policies.
import {PORTAL_NAME,PORTAL_HOSTNAME,OWNER_POLICY,SERVICE_POLICY} from './verify-mcp-access-policies.mjs';

function reject(reason){throw new Error('configuration_access_'+reason)}
const accountPattern=/^[0-9a-f]{32}$/;
const CONFIGURATION_UPSTREAM_DOMAIN='config.lirtual.dpdns.org/mcp';
const CONFIGURATION_GATEWAY_POLICY_NAME='Configuration Gateway Service Auth';

function one(items,predicate){
 const found=items.filter(predicate);
 if(found.length!==1)reject('app_missing_or_ambiguous');
 return found[0];
}
function assertPolicy(policy,spec,precedence){
 if(!policy||policy.name!==spec.name||policy.id!==spec.id||
  policy.decision!==spec.decision||policy.reusable!==true||
  policy.precedence!==precedence||!Array.isArray(policy.include)||
  policy.include.length!==spec.values.length||
  !Array.isArray(policy.exclude)||policy.exclude.length!==0||
  !Array.isArray(policy.require)||policy.require.length!==0)
  reject('policy_identity_or_precedence_drift');
 const seen=new Set();
 for(const selector of policy.include){
  const value=selector?.[spec.selector];
  if(!selector||typeof selector!=='object'||Array.isArray(selector)||
   Object.keys(selector).length!==1||!value||typeof value!=='object'||
   Array.isArray(value)||Object.keys(value).length!==1||
   !spec.values.includes(value[spec.field])||seen.has(value[spec.field]))
   reject('policy_selector_drift');
  seen.add(value[spec.field]);
 }
}
function assertGatewayPolicy(policy,tokenId,precedence){
 if(!policy||typeof policy.id!=='string'||!policy.id||
  policy.id===OWNER_POLICY.id||policy.id===SERVICE_POLICY.id||
  policy.name!==CONFIGURATION_GATEWAY_POLICY_NAME||
  policy.decision!=='non_identity'||policy.reusable!==true||
  policy.precedence!==precedence||!Array.isArray(policy.include)||
  policy.include.length!==1||!Array.isArray(policy.exclude)||
  policy.exclude.length!==0||!Array.isArray(policy.require)||
  policy.require.length!==0)reject('gateway_only_policy_drift');
 const selector=policy.include[0],value=selector?.service_token;
 if(!selector||Object.keys(selector).length!==1||!value||
  Object.keys(value).length!==1||value.token_id!==tokenId)
  reject('gateway_only_policy_drift');
}
async function requestJson(transport,url,headers){
 let response;
 try{
  response=await transport(new Request(url,{
   method:'GET',redirect:'manual',signal:AbortSignal.timeout(12000),headers,
  }));
 }catch{reject('read_unavailable')}
 if(response.status!==200||response.redirected||response.headers.has('location'))
  reject('read_unavailable');
 try{
  const body=await response.json();
  if(body?.success!==true)reject('read_unavailable');
  return body;
 }catch{reject('read_unavailable')}
}
// Cloudflare's page metadata fields are optional in the API schema. A
// complete count is equivalent evidence to a single page, not a bypass.
// Retain safe endpoint/count diagnostics when the API cannot establish it.
function completeInventory(body,kind){
 const items=body.result,info=body.result_info??{};
 const length=Array.isArray(items)?items.length:null;
 const number=key=>Number.isInteger(info[key])?info[key]:null;
 const page=number('page'),pages=number('total_pages'),count=number('count'),
  total=number('total_count'),perPage=number('per_page');
 const present=key=>Object.hasOwn(info,key);
 const valid=['page','total_pages','count','total_count','per_page']
  .every(key=>!present(key)||number(key)!==null);
 if(length===null||length===0||length>100||!valid||
  (page!==null&&page!==1)||(pages!==null&&pages!==1)||
  (count!==null&&count!==length)||(total!==null&&total!==length)||
  (perPage!==null&&(perPage<length||perPage>100))||
  !(pages===1||(page===1&&total===length))){
  console.error('CONFIGURATION_ACCESS_INVENTORY_METADATA',JSON.stringify({
   kind,length,page,pages,count,total,perPage,
  }));
  reject('inventory_unverifiable');
 }
 return items;
}
export async function verifyConfigurationAccessPolicies(env,_target,transport=fetch){
 const account=env.CLOUDFLARE_ACCOUNT_ID,apiToken=env.CLOUDFLARE_API_TOKEN;
 if(!accountPattern.test(account??'')||typeof apiToken!=='string'||!apiToken.trim())
  reject('auth_unavailable');
 const issuer=env.CONFIGURATION_ACCESS_ISSUER;
 const audience=env.CONFIGURATION_ACCESS_AUD;
 const clientId=env.MCP_GATEWAY_PORTAL_CLIENT_ID;
 if(typeof issuer!=='string'||!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)||
  typeof audience!=='string'||!/^[a-f0-9]{64}$/.test(audience)||
  typeof clientId!=='string'||!/^[A-Za-z0-9._-]+\.access$/.test(clientId))
  reject('source_identity_unavailable');
 const base='https://api.cloudflare.com/client/v4/accounts/'+account+'/access/';
 const headers={authorization:'Bearer '+apiToken,accept:'application/json'};
 const [appBody,tokenBody,orgBody]=await Promise.all([
  requestJson(transport,base+'apps?per_page=100&page=1',headers),
  requestJson(transport,base+'service_tokens?per_page=100&page=1',headers),
  requestJson(transport,base+'organizations',headers),
 ]);
 const apps=completeInventory(appBody,'apps'),tokens=completeInventory(tokenBody,'service_tokens');
 const org=orgBody.result;
 if(!org||org.auth_domain!==issuer.slice('https://'.length))
  reject('issuer_drift');
 const token=one(tokens,t=>t.name==='mcp-gateway-worker'&&t.client_id===clientId);
 if(typeof token.id!=='string'||token.id!==SERVICE_POLICY.values[0]||
  token.enabled!==true||!Number.isFinite(Date.parse(token.expires_at))||
  Date.parse(token.expires_at)<=Date.now()||token.leak_reported_at)
  reject('gateway_token_unavailable');
 const portal=one(apps,a=>a.name===PORTAL_NAME&&a.type==='mcp_portal'&&
  a.domain===PORTAL_HOSTNAME);
 const resource=one(apps,a=>a.name==='Configuration'&&a.type==='mcp');
 const upstream=one(apps,a=>a.name==='Configuration MCP Upstream'&&
  a.type==='self_hosted'&&a.domain===CONFIGURATION_UPSTREAM_DOMAIN);
 if(!/^[a-f0-9]{64}$/.test(resource.aud??''))
  reject('resource_audience_unavailable');
 if(upstream.aud!==audience||!Array.isArray(portal.policies)||
  portal.policies.length!==2||!Array.isArray(resource.policies)||
  resource.policies.length!==2||!Array.isArray(upstream.policies)||
  upstream.policies.length!==1)reject('policy_count_or_audience_drift');
 // Keep the existing Portal's two approved identities unchanged.
 assertPolicy(portal.policies[0],SERVICE_POLICY,1);
 assertPolicy(portal.policies[1],OWNER_POLICY,2);
 // Configuration MCP keeps the exact Owner identity and permits only the
 // Gateway service identity; the ordinary Workflow token is never included.
 assertPolicy(resource.policies[0],OWNER_POLICY,1);
 assertGatewayPolicy(resource.policies[1],token.id,2);
 assertGatewayPolicy(upstream.policies[0],token.id,1);
 if(resource.policies[1].id!==upstream.policies[0].id)
  reject('gateway_policy_identity_drift');
 return true;
}
