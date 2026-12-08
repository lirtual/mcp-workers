import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync} from 'node:fs';
import {resolve} from 'node:path';
import {fileURLToPath,pathToFileURL} from 'node:url';

const appRoot=resolve(fileURLToPath(new URL('..',import.meta.url)));
const repoRoot=resolve(appRoot,'../..');
const providerRoot=resolve(process.env.ACTIONS_PROVIDER_ROOT??process.argv[2]??'');
assert.ok(process.env.ACTIONS_PROVIDER_ROOT||process.argv[2],
 'Set ACTIONS_PROVIDER_ROOT to a checked-out lirtual/github-actions repository');
const gitRevision=(path)=>{
 const sha=execFileSync('git',['-C',path,'rev-parse','HEAD'],{encoding:'utf8'}).trim();
 const dirty=execFileSync('git',['-C',path,'status','--porcelain'],{encoding:'utf8'}).trim();
 return sha+(dirty?'+working-tree':'');
};
const consumerSha=gitRevision(repoRoot);
const providerSha=gitRevision(providerRoot);

const [{createActionDispatcher},{WorkflowService},{discoverCloudflareActionCatalog,needsExplicitCloudflareEffectGrant}]=await Promise.all([
 import(pathToFileURL(resolve(providerRoot,'apps/actions-worker/src/dispatch.ts'))),
 import('../src/store.ts'),
 import('../src/action-catalog.ts'),
]);

// A synthetic version identity lets the actual Provider dispatcher compute its
// normal contract digest. Discovery reads only listActions/getContract; it
// never executes an Action or sends an external effect.
const dispatcher=createActionDispatcher({CF_VERSION_METADATA:{id:'11111111-1111-4111-8111-111111111111'}});
const providerList=await dispatcher.listActions();
const discovered=await discoverCloudflareActionCatalog({ACTIONS:dispatcher});
const expectedIds=providerList.map(({action_id})=>action_id).sort();
const actualIds=discovered.actions.map(({action_id})=>action_id).sort();
assert.ok(expectedIds.length>0,'Provider must expose at least one current Action');
assert.deepEqual(actualIds,expectedIds,'Consumer discovery must accept every current Provider Action exactly once');

for(const action of discovered.actions){
 const contract=await dispatcher.getContract(action.action_id);
 assert.equal(action.contract_digest,contract.contract_digest,`${action.action_id} digest`);
 assert.equal(action.deployment_id,contract.deployment_id,`${action.action_id} deployment identity`);
 assert.equal(action.manifest.source_repository,'lirtual/cloudflare-actions');
 assert.equal(action.manifest.service,'cloudflare-actions');
 assert.ok(action.input_schema&&typeof action.input_schema==='object',`${action.action_id} input schema`);
 assert.ok(action.output_schema&&typeof action.output_schema==='object',`${action.action_id} output schema`);

 // Exercise the public action_id -> live Provider discovery -> real compiler
 // path for each declaration. Inputs are synthetic; validation is read-only.
 const input=action.action_id==='email.send'
  ?{to:'recipient@example.invalid',subject:'Contract cross-check'}
  :{body:'Contract cross-check'};
 const service=new WorkflowService({ACTIONS:dispatcher});
 const result=await service.validateDefinition(JSON.stringify({version:1,
  name:`cross-check ${action.action_id}`,steps:[{id:'action',uses:'action.run',
   with:{action_id:action.action_id,input}}]}));
 assert.equal(result.valid,true,`${action.action_id} Consumer validation: ${JSON.stringify(result)}`);
 assert.equal(result.reviewed_actions?.[0]?.action_id,action.action_id);
 assert.equal(result.reviewed_actions?.[0]?.contract_digest,contract.contract_digest);
 const explicit=(result.required_action_approvals??[]).some(x=>x.action_id===action.action_id);
 assert.equal(explicit,needsExplicitCloudflareEffectGrant(action.manifest),
  `${action.action_id} must retain the independent effect-grant behavior`);
}

const bark=discovered.actions.find(({action_id})=>action_id==='bark.send_notification');
assert.ok(bark,'Reviewed Bark Action must remain discoverable');
assert.equal(needsExplicitCloudflareEffectGrant(bark.manifest),false,
 'The Provider cannot change the independently reviewed Bark effect');
const email=discovered.actions.find(({action_id})=>action_id==='email.send');
assert.ok(email,'Email Action must be discoverable without adding a Consumer name allowlist');
assert.equal(needsExplicitCloudflareEffectGrant(email.manifest),true,
 'A new effectful Action still requires the existing explicit grant path');

const result={provider_sha:providerSha,consumer_sha:consumerSha,actions:actualIds};
console.log(JSON.stringify(result));
if(process.env.GITHUB_STEP_SUMMARY){
 appendFileSync(process.env.GITHUB_STEP_SUMMARY,
  `\n### Cloudflare Action contract cross-check\n\n- Provider SHA: \`${providerSha}\`\n- Consumer SHA: \`${consumerSha}\`\n- Actions validated: ${actualIds.map(id=>`\`${id}\``).join(', ')}\n`);
}
