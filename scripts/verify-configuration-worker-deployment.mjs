import {verifyConfigurationWorkerBindings} from './configuration-worker-binding-contract.mjs';
import {
 readActiveWorkerVersion,readWorkerScriptSettings,compareDeployedWorkerSource,
} from './worker-deployment-preflight.mjs';

function reject(reason){throw new Error('configuration_worker_admission_'+reason)}

export async function verifyConfigurationWorkerDeployment(
 env,transport=fetch,compareSource=compareDeployedWorkerSource,
){
 for(const name of [
  'CONFIGURATION_ACCESS_ISSUER','CONFIGURATION_ACCESS_AUD',
  'MCP_GATEWAY_PORTAL_CLIENT_ID','CLERK_OWNER_USER_ID',
  'CONFIGURATION_RECOVERY_RECIPIENT',
 ])if(typeof env[name]!=='string'||!env[name].trim())
  reject('identity_unavailable');
 const {sha,version}=await readActiveWorkerVersion(
  env,'configuration-worker',transport,'configuration_worker_admission');
 const state=compareSource(sha,'configuration-worker');
 if(state==='untrusted')reject('source_not_in_main');
 if(state!=='matches')reject('runtime_source_not_deployed');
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
