import {readActiveWorkerVersion,compareDeployedWorkerSource} from './worker-deployment-preflight.mjs';

/** Require the reviewed, fully deployed Workflow source before attaching the
 * privileged Configuration server to the shared Portal. Runtime exclusion is
 * covered by Workflow behavior tests and must also be verified in production.
 */
export async function verifyWorkflowConfigurationGuard(
 env,transport=fetch,compareSource=compareDeployedWorkerSource,
){
 const worker='workflow-mcp-worker';
 const {sha}=await readActiveWorkerVersion(env,worker,transport,'workflow_configuration_guard');
 const state=compareSource(sha,worker);
 if(state==='untrusted')throw Error('workflow_configuration_guard_source_not_in_main');
 if(state!=='matches')throw Error('workflow_configuration_guard_not_deployed');
 return true;
}
