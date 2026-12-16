import {readActiveWorkerVersion,readSourceAtCommit} from './worker-deployment-preflight.mjs';

const WORKFLOW_SOURCE_PATHS={
 policy:'apps/workflow-mcp-worker/src/portal-tool-policy.ts',
 discovery:'apps/workflow-mcp-worker/src/portal-discovery.ts',
 compiler:'apps/workflow-mcp-worker/src/plan-compiler.ts',
 runner:'apps/workflow-mcp-worker/src/runner.ts',
};

/**
 * Verify the active production Workflow Worker already enforces the
 * Configuration deny rule. A source merge is not a production deployment.
 * This function is read-only and must run before Configuration is attached
 * to the shared Portal, otherwise the Workflow token becomes a confused deputy.
 */
export async function verifyWorkflowConfigurationGuard(
 env,transport=fetch,sourceReader=readSourceAtCommit,
){
 const {sha}=await readActiveWorkerVersion(
  env,'workflow-mcp-worker',transport,'workflow_configuration_guard');
 const source=sourceReader(sha,WORKFLOW_SOURCE_PATHS);
 if(!source?.ancestor||typeof source.policy!=='string'||
  typeof source.discovery!=='string'||typeof source.compiler!=='string'||
  typeof source.runner!=='string')
  throw Error('workflow_configuration_guard_source_not_in_main');
 const policyPrefix=/const WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES\s*=\s*\[\s*['"]configuration_['"]\s*\]\s+as const;/.test(source.policy);
 const policyBehavior=/endpoint\s*!==\s*PRODUCTION_PORTAL_ENDPOINT[\s\S]{0,120}return\s+!WORKFLOW_FORBIDDEN_PORTAL_TOOL_PREFIXES\.some\(\s*prefix\s*=>\s*tool\.startsWith\(prefix\)\s*\)/.test(source.policy);
 const discoveryCalls=(source.discovery.match(/!isWorkflowPortalToolAllowed\(PRODUCTION_PORTAL_ENDPOINT,[\w.]+\)/g)??[]).length;
 const compilerTargets=(source.compiler.match(/publicMcpEndpoint\(/g)??[]).length;
 const compilerCalls=(source.compiler.match(/if\(!isWorkflowPortalToolAllowed\([\w.]+,[\w.]+\)\)\s*throw new PlanError\('portal_tool_not_available'/g)??[]).length;
 const runnerGuard=/!isWorkflowPortalToolAllowed\(endpoint,tool\)\)\s*throw Error\('portal_tool_not_available'\)/.test(source.runner);
 if(!policyPrefix||!policyBehavior||discoveryCalls<2||compilerTargets===0||compilerCalls!==compilerTargets||!runnerGuard)
  throw Error('workflow_configuration_guard_not_deployed');
 return true;
}
