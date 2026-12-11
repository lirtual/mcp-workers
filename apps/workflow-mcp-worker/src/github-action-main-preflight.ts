import {discoverGitHubActions} from './github-action-discovery.ts';
import {reviewedGitHubAction,type ReviewedGitHubAction} from './github-action-review.ts';
import {isDynamicMainAction,DYNAMIC_MAIN_REF} from './github-action-main.ts';
import {verifyActionDispatchRef} from './github-action-dispatch-ref.ts';
import {isCurrentWorkflowGitHubAction,type WorkflowGitHubExecutor} from './workflow-github-executor.ts';

type Http=(request:Request)=>Promise<Response>;
const LIMIT=128*1024;
const SHA=/^[0-9a-f]{40}$/;

/** Select main HEAD; independently check the approved Action contract, exact
 * success of its main-push CI, then recheck the branch before allowing a POST.
 * Every error is pre-dispatch denial; there is no fallback to an older commit. */
export async function resolveApprovedMainAction(
  baseline:ReviewedGitHubAction,token:string,identity:WorkflowGitHubExecutor,http:Http=fetch,
):Promise<ReviewedGitHubAction> {
  if(!isCurrentWorkflowGitHubAction(identity,baseline)||
     !isDynamicMainAction(baseline,DYNAMIC_MAIN_REF)||!token?.trim())
    throw Error('github_action_main_not_allowed');
  const source=(await discoverGitHubActions({
    repository:identity.repository,repositoryId:identity.repositoryId,token,
    workflowId:baseline.workflowId,workflowPath:baseline.workflowPath,
  },http)).find(s=>s.workflowId===baseline.workflowId&&
     s.workflowPath===baseline.workflowPath);
  if(!source||source.contract.publicMain!==true||!SHA.test(source.commitSha))
    throw Error('github_action_main_unverified');
  const current=await reviewedGitHubAction(source);
  if(current.repository!==baseline.repository||
     current.repositoryId!==baseline.repositoryId||
     current.workflowId!==baseline.workflowId||
     current.workflowPath!==baseline.workflowPath||
     current.type!==baseline.type||
     current.contractDigest!==baseline.contractDigest)
    throw Error('github_action_main_contract_changed');

  const url='https://api.github.com/repos/'+identity.repository+
    '/actions/workflows/ci.yml/runs?event=push&head_sha='+current.commitSha+
    '&per_page=20';
  let response:Response;
  try{
    response=await http(new Request(url,{redirect:'manual',headers:{
      accept:'application/vnd.github+json',authorization:'Bearer '+token,
      'x-github-api-version':'2026-03-10',
      'user-agent':'workflow-mcp-main-ci-check',
    }}));
  }catch{throw Error('github_action_main_ci_unavailable');}
  if(response.status!==200)throw Error('github_action_main_ci_unavailable');
  let parsed:unknown;
  try{
    const body=await response.text();
    if(body.length>LIMIT)throw Error('oversized');
    parsed=JSON.parse(body);
  }catch{throw Error('github_action_main_ci_unavailable');}
  const results=(parsed as {workflow_runs?:unknown})?.workflow_runs;
  if(!Array.isArray(results)||results.length>20||!results.some(run=>{
    const r=run as Record<string,unknown>;
    const repo=r.repository as {id?:unknown}|undefined;
    const headRepo=r.head_repository as {id?:unknown}|undefined;
    return r.workflow_id===identity.ciWorkflowId&&r.event==='push'&&
      r.head_branch==='main'&&r.head_sha===current.commitSha&&
      r.status==='completed'&&r.conclusion==='success'&&
      r.path==='.github/workflows/ci.yml'&&
      repo?.id===baseline.repositoryId&&headRepo?.id===baseline.repositoryId&&
      Number.isSafeInteger(r.id)&&Number(r.id)>0;
  }))throw Error('github_action_main_ci_not_successful');
  await verifyActionDispatchRef(current,DYNAMIC_MAIN_REF,token,http);
  return current;
}

// Only fixed, local diagnostic codes are allowed to reach the Run receipt.
// Never copy an arbitrary upstream exception, response body or credential.
const PREFLIGHT_CODES=new Set([
 'github_action_main_not_allowed','github_action_main_unverified',
 'github_action_main_contract_changed','github_action_main_ci_unavailable',
 'github_action_main_ci_not_successful','github_discovery_invalid_grant',
 'github_discovery_repository_mismatch','github_discovery_invalid_default_branch',
 'github_discovery_revision_mismatch','github_discovery_github_unavailable',
 'github_discovery_oversized_response','github_discovery_invalid_response',
 'github_discovery_invalid_contents','github_action_ref_invalid',
 'github_action_ref_unconfirmed','github_action_ref_mismatch',
]);
export function mainPreflightErrorCode(error:unknown):string {
 const message=error instanceof Error?error.message:'';
 if(PREFLIGHT_CODES.has(message))return message;
 if(message==='Too many subrequests.'||message==='Too many subrequests')
  return 'github_action_main_subrequests_exhausted';
 return 'github_action_main_preflight_unavailable';
}
