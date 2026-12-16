// Exact read-only verification of Configuration's two independent Cloudflare
// Access gates. This does NOT create policies, apps, or credentials.
import assert from 'node:assert/strict';

function reject(reason){throw new Error('configuration_access_'+reason)}
const accountPattern=/^[0-9a-f]{32}$/;
const appNames={resource:'Configuration',upstream:'Configuration MCP Upstream'};
const upstreamDomain='config.lirtual.dpdns.org/mcp';
function one(items,predicate){
 const found=items.filter(predicate);
 if(found.length!==1)reject('app_missing_or_ambiguous');
 return found[0];
}
function gatewayPolicy(policy,tokenId){
 if(!policy||policy.name!=='Configuration Gateway Service Auth'||
   policy.decision!=='non_identity'||policy.reusable!==true||
   !Array.isArray(policy.include)||policy.include.length!==1||
   !Array.isArray(policy.exclude)||policy.exclude.length!==0||
   !Array.isArray(policy.require)||policy.require.length!==0||
   JSON.stringify(policy.include)!==JSON.stringify([{service_token:{token_id:tokenId}}]))
  reject('gateway_only_policy_drift');
 return policy.id;
}
function ownerPolicy(policy,expected){
 if(!policy||policy.name!=='Default Allow Rule'||
  policy.id!==expected.id||policy.decision!=='allow'||
  policy.reusable!==true||JSON.stringify(policy.include)!==JSON.stringify(expected.include)||
  !Array.isArray(policy.require)||policy.require.length!==0||
  !Array.isArray(policy.exclude)||policy.exclude.length!==0)
  reject('owner_policy_drift');
}
function responseSuccess(res){
 if(res.status!==200||res.redirected||res.headers.has('location'))reject('read_unavailable');
 return res.json().then(x=>{
  if(x?.success!==true||!Array.isArray(x.result)||x.result_info?.total_pages!==1)
   reject('inventory_unverifiable');
  return x.result;
 }).catch(()=>reject('read_unavailable'));
}
export async function verifyConfigurationAccessPolicies(env,unused,transport=fetch){
 const account=env.CLOUDFLARE_ACCOUNT_ID,apiToken=env.CLOUDFLARE_API_TOKEN;
 if(!accountPattern.test(account??'')||typeof apiToken!=='string'||!apiToken)
  reject('auth_unavailable');
 if(!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.CONFIGURATION_ACCESS_ISSUER??'')||
  !/^[a-f0-9]{64}$/.test(env.CONFIGURATION_ACCESS_AUD??'')||
  !/^[a-z0-9_-]+\.access$/.test(env.MCP_GATEWAY_PORTAL_CLIENT_ID??''))
  reject('source_identity_unavailable');
 const request=async(tail)=>{
  const url='https://api.cloudflare.com/client/v4/accounts/'+account+'/access/'+tail+'?per_page=100';
  let response;
  try{
   response=await transport(new Request(url,{
    method:'GET',redirect:'manual',signal:AbortSignal.timeout(12000),
    headers:{authorization:'Bearer '+apiToken,accept:'application/json'},
   }));
  }catch{reject('read_unavailable')}
  return responseSuccess(response);
 };
 const [apps,tokens]=await Promise.all([request('apps'),request('service_tokens')]);
 const token=one(tokens,t=>t.name==='mcp-gateway-worker'&&
  t.client_id===env.MCP_GATEWAY_PORTAL_CLIENT_ID);
 const portal=one(apps,a=>a.name==='MCP Portal'&&a.type==='mcp_portal');
 const resource=one(apps,a=>a.name===appNames.resource&&a.type==='mcp');
 const upstream=one(apps,a=>a.name===appNames.upstream&&a.type==='self_hosted'&&
  a.domain===upstreamDomain);
 if(upstream.aud!==env.CONFIGURATION_ACCESS_AUD)reject('audience_drift');
 if(!Array.isArray(portal.policies)||!Array.isArray(resource.policies)||
  !Array.isArray(upstream.policies)||resource.policies.length!==2||
  upstream.policies.length!==1)reject('policy_count_drift');
 const owner=one(portal.policies,p=>p.name==='Default Allow Rule'&&p.decision==='allow');
 ownerPolicy(resource.policies[0],owner);
 const resourcePolicyId=gatewayPolicy(resource.policies[1],token.id);
 const upstreamPolicyId=gatewayPolicy(upstream.policies[0],token.id);
 if(resourcePolicyId!==upstreamPolicyId||resource.policies[0].precedence!==1||
  resource.policies[1].precedence!==2||upstream.policies[0].precedence!==1)
  reject('policy_identity_drift');
 return true;
}
