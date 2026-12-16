// Configuration uses the existing Gateway Access service token, not a shared
// Workflow bearer nor a second long-lived token. Operator approval is enforced
// by the separate protected Workflow Acceptance dispatch before invoking this.
import assert from 'node:assert/strict';
import {resolve} from 'node:path';
import {pathToFileURL} from 'node:url';
import {attachFixedPortalServer} from './register-mcp-portal-server.mjs';
import {verifyConfigurationAccessPolicies} from './verify-configuration-access-policies.mjs';
import {verifyWorkflowConfigurationGuard} from './verify-workflow-configuration-guard.mjs';
import {verifyConfigurationWorkerDeployment} from './verify-configuration-worker-deployment.mjs';

const tools=['configuration_inventory','configuration_mutate','configuration_import'];
export const configurationPortalTarget={
 id:'configuration',
 name:'Configuration',
 origin:'https://config.lirtual.dpdns.org/mcp',
 description:'Owner-only Configuration inventory, scoped variable management and age-encrypted atomic import. Explicit production authorization is required for every change.',
 tools,
 async verifyPreflight(env,unused,transport){
  await verifyConfigurationAccessPolicies(env,unused,transport);
  await verifyWorkflowConfigurationGuard(env,transport);
  await verifyConfigurationWorkerDeployment(env,transport);
 },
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
  for(const [tool,readOnly,idempotent] of [
   [inventory,true,true],[mutate,false,false],[imported,false,false],
  ]){
   assert.equal(tool.annotations?.readOnlyHint,readOnly);
   assert.equal(tool.annotations?.idempotentHint,idempotent);
   assert.equal(tool.annotations?.openWorldHint,false);
  }
  const inventorySchema=inventory.inputSchema;
  assert.deepEqual(Object.keys(inventorySchema?.properties??{}).sort(),['scope','variable','view']);
  assert.deepEqual(inventorySchema?.required??[],[]);
  assert.deepEqual(inventorySchema.properties.view?.enum,['revision','names']);
  assert.equal(inventorySchema.properties.variable?.type,'string');
  assert.equal(inventorySchema?.additionalProperties,false);
  assert.deepEqual(Object.keys(inventorySchema?.properties?.scope?.properties??{}).sort(),
   ['environment','project']);
  assert.deepEqual(inventorySchema?.properties?.scope?.required?.slice().sort(),
   ['environment','project']);
  assert.equal(inventorySchema?.properties?.scope?.additionalProperties,false);

  const mutationBranches=mutate.inputSchema?.oneOf;
  assert.deepEqual(mutationBranches?.map(x=>x.properties?.operation?.const).sort(),
   ['change','initialize']);
  const change=mutationBranches.find(x=>x.properties?.operation?.const==='change');
  assert.deepEqual(Object.keys(change?.properties??{}).sort(),['change','etag','operation']);
  assert.equal(change?.additionalProperties,false);
  const changes=change?.properties?.change?.oneOf;
  assert.deepEqual(changes?.map(x=>x.properties?.operation?.const).sort(),[
   'create_environment','create_project','remove_environment','remove_entry',
   'remove_project','rename_environment','rename_project','set_entry',
  ].sort());
  assert.ok(changes.every(x=>x.additionalProperties===false));
  const setEntry=changes.find(x=>x.properties?.operation?.const==='set_entry');
  const entry=setEntry?.properties?.entry;
  assert.equal(entry?.properties?.kind?.const,'variable',
   'configuration_mutate_must_not_accept_secret_plaintext');
  assert.deepEqual(Object.keys(entry?.properties??{}).sort(),['kind','name','value']);
  assert.equal(entry?.additionalProperties,false);
  const removeEntry=changes.find(x=>x.properties?.operation?.const==='remove_entry');
  assert.deepEqual(removeEntry?.properties?.kind?.enum,['variable','secret']);

  assert.deepEqual(Object.keys(imported.inputSchema?.properties??{}).sort(),
   ['ciphertext','environment','project']);
  assert.deepEqual(imported.inputSchema?.required?.slice().sort(),
   ['ciphertext','environment','project']);
  assert.equal(imported.inputSchema?.additionalProperties,false);
 },
};

if(process.argv[1]&&import.meta.url===pathToFileURL(resolve(process.argv[1])).href){
 attachFixedPortalServer(process.env,configurationPortalTarget).catch(error=>{
  const code=String(error?.message??'');
  const safe=/^(?:configuration_(?:access|portal)_[a-z0-9_]+|configuration_worker_admission_[a-z0-9_]+|workflow_configuration_guard_[a-z0-9_]+|portal_[a-z0-9_]+)$/.test(code);
  console.error('CONFIGURATION_PORTAL_REGISTRATION_FAILED',safe?code:'portal_unavailable');
  process.exitCode=1;
 });
}
