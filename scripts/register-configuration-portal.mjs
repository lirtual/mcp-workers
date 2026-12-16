// Configuration uses the existing Gateway Access service token, not a shared
// Workflow bearer nor a second long-lived token. Operator approval is enforced
// by the separate protected Workflow Acceptance dispatch before invoking this.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {attachFixedPortalServer} from './register-mcp-portal-server.mjs';
import {verifyConfigurationAccessPolicies} from './verify-configuration-access-policies.mjs';

const tools=['configuration_inventory','configuration_mutate','configuration_import'];
export const configurationPortalTarget={
 id:'configuration',
 name:'Configuration',
 origin:'https://config.lirtual.dpdns.org/mcp',
 description:'Owner-only Configuration inventory, scoped variable management and age-encrypted atomic import. Explicit production authorization is required for every change.',
 tools,
 verifyAccessPolicies:verifyConfigurationAccessPolicies,
 authCredentials(env){
  const id=env.MCP_GATEWAY_PORTAL_CLIENT_ID;
  const secret=env.MCP_GATEWAY_PORTAL_CLIENT_SECRET;
  if(typeof id!=='string'||!/^[a-z0-9_-]+\.access$/.test(id)||
   typeof secret!=='string'||!secret.trim()||/[\r\n]/.test(secret))
   throw Error('configuration_portal_gateway_credential_unavailable');
  // Cloudflare Portal's native bearer auth supports a JSON header object.
  // These headers are sent directly to Cloudflare Access on the upstream.
  return JSON.stringify({headers:{
   'cf-access-client-id':id,'cf-access-client-secret':secret,
  }});
 },
 verifyPortalMapping(mapping){
  assert.equal(mapping?.server_id,'configuration');
  assert.equal(mapping?.on_behalf,false);
  assert.equal(mapping?.default_disabled,false);
  assert.deepEqual(mapping?.updated_tools??[],[],
   'configuration_portal_tool_alias_not_allowed');
  assert.deepEqual(mapping?.updated_prompts??[],[],
   'configuration_portal_prompt_override_not_allowed');
 },
 verifyTools(actual){
  assert.deepEqual(actual?.map(t=>t.name).sort(),[...tools].sort(),
   'configuration_portal_tool_inventory_drift');
  const inventory=actual.find(t=>t.name==='configuration_inventory');
  const mutate=actual.find(t=>t.name==='configuration_mutate');
  const imported=actual.find(t=>t.name==='configuration_import');
  assert.equal(inventory.annotations?.readOnlyHint,true);
  assert.equal(mutate.annotations?.readOnlyHint,false);
  assert.equal(imported.annotations?.readOnlyHint,false);
  assert.deepEqual(imported.inputSchema?.required?.slice().sort(),
    ['project','environment','ciphertext'].sort(),
    'configuration_import_input_contract_drift');
  assert.deepEqual(Object.keys(imported.inputSchema?.properties??{}).sort(),
    ['project','environment','ciphertext'].sort(),
    'configuration_import_plaintext_or_duplicate_authority');
 },
};

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 attachFixedPortalServer(process.env,configurationPortalTarget).catch(error=>{
  const code=String(error?.message??'');
  const safe=/^(?:configuration_(?:access|portal)_[a-z0-9_]+|portal_[a-z0-9_]+)$/.test(code);
  console.error('CONFIGURATION_PORTAL_REGISTRATION_FAILED',safe?code:'portal_unavailable');
  process.exitCode=1;
 });
}
