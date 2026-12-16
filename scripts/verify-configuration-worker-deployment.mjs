import {verifyConfigurationWorkerBindings} from './configuration-worker-binding-contract.mjs';
import {
 readActiveWorkerVersion,readWorkerScriptSettings,readSourceAtCommit,
} from './worker-deployment-preflight.mjs';

const CONFIGURATION_SOURCE_PATHS={
 access:'apps/configuration-worker/src/access.ts',
 mcp:'apps/configuration-worker/src/mcp.ts',
 owner:'apps/configuration-worker/src/owner.ts',
};

function reject(reason){throw new Error('configuration_worker_admission_'+reason)}

export async function verifyConfigurationWorkerDeployment(
 env,transport=fetch,sourceReader=readSourceAtCommit,
){
 for(const name of [
  'CONFIGURATION_ACCESS_ISSUER','CONFIGURATION_ACCESS_AUD',
  'MCP_GATEWAY_PORTAL_CLIENT_ID','CLERK_OWNER_USER_ID',
  'CONFIGURATION_RECOVERY_RECIPIENT',
 ])if(typeof env[name]!=='string'||!env[name].trim())
  reject('identity_unavailable');
 const {sha,version}=await readActiveWorkerVersion(
  env,'configuration-worker',transport,'configuration_worker_admission');
 const source=sourceReader(sha,CONFIGURATION_SOURCE_PATHS);
 if(!source?.ancestor||typeof source.access!=='string'||
  typeof source.mcp!=='string'||typeof source.owner!=='string')
  reject('source_not_in_main');
 if(!source.access.includes('jwtVerify')||
  !source.access.includes("createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs'))")||
  !source.access.includes('jwtVerify(token,keys??signingKeys(env.CONFIGURATION_ACCESS_ISSUER!),{')||
  !source.access.includes('issuer:env.CONFIGURATION_ACCESS_ISSUER!')||
  !source.access.includes('audience:env.CONFIGURATION_ACCESS_AUD!')||
  !source.access.includes('CONFIGURATION_ACCESS_ISSUER')||
  !source.access.includes('CONFIGURATION_ACCESS_AUD')||
  !source.access.includes('CONFIGURATION_GATEWAY_CLIENT_ID')||
  !source.access.includes("algorithms:['RS256']")||
  !source.access.includes("requiredClaims:['exp','iat','iss','aud']")||
  !source.access.includes("payload.type==='app'&&payload.sub===''&&")||
  !source.access.includes('payload.common_name===env.CONFIGURATION_GATEWAY_CLIENT_ID')||
  !['configuration_inventory','configuration_mutate','configuration_import']
   .every(name=>source.mcp.includes("registerTool('"+name+"'"))||
  !source.mcp.includes('configurationMcpFetch')||
  !source.mcp.includes('verifyConfigurationAccess')||
  !source.mcp.includes("if(!accessConfigured(env))return Response.json({error:'configuration_auth_unavailable'},{status:503,headers});")||
  !source.mcp.includes('if(!await verify(request,env))')||
  !source.owner.includes("url.pathname==='/mcp'")||
  !(
   source.owner.includes('configurationMcpFetch(request,env)')||
   /if\(url\.pathname==='\/mcp'\)\{\s*(?:\/\/[^\n]*\n\s*)?if\(!accessConfigured\(env\)\)return failure\(503,'configuration_auth_unavailable'\);\s*const \{verifyConfigurationAccess\}=await import\('\.\/access\.ts'\);\s*if\(!await verifyConfigurationAccess\(request,env\)\)return failure\(403,'unauthorized'\);\s*const \{configurationMcpFetchAfterVerifiedAccess\}=await import\('\.\/mcp\.ts'\);\s*return configurationMcpFetchAfterVerifiedAccess\(request,env\);\s*\}/.test(source.owner)
   &&source.mcp.includes('export async function configurationMcpFetchAfterVerifiedAccess(request:Request,env:Env):Promise<Response>{')
   &&source.mcp.includes('return handleConfigurationMcpRequest(request,env);')
  ))
  reject('runtime_source_not_deployed');
 const bindings=version.resources?.bindings;
 if(!Array.isArray(bindings))reject('bindings_unverifiable');
 const scriptSettings=await readWorkerScriptSettings(
  env,'configuration-worker',transport,'configuration_worker_admission');
 const secrets=bindings.filter(x=>x?.type==='secret_text').map(x=>({name:x.name}));
 const expectedConfigurationAccess={
  CONFIGURATION_ACCESS_ISSUER:env.CONFIGURATION_ACCESS_ISSUER,
  CONFIGURATION_ACCESS_AUD:env.CONFIGURATION_ACCESS_AUD,
  CONFIGURATION_GATEWAY_CLIENT_ID:env.MCP_GATEWAY_PORTAL_CLIENT_ID,
 };
 try{
  verifyConfigurationWorkerBindings({
   bindings,observability:scriptSettings.observability,
  },secrets,{
   mode:'readback',
   expectedConfigurationOwner:env.CLERK_OWNER_USER_ID,
   expectedConfigurationRecipient:env.CONFIGURATION_RECOVERY_RECIPIENT,
   expectedConfigurationAccess,
  });
 }catch{reject('binding_contract_failed')}
 return true;
}
