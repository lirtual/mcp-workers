import { reconcileGitHubPhysicalRun, type PhysicalRunState } from './github-action-run-state.ts';
import type { ReviewedGitHubAction } from './github-action-review.ts';

type Http = (request: Request) => Promise<Response>;
const LIMIT=64*1024;

/** GitHub's stable repository-ID route identifies an already registered Run.
 * Unlike new execution admission, historical physical operations must survive a rename.
 * The caller still verifies the exact persisted grant and physical Run identity.
 */
export function githubPhysicalRunUrl(repositoryId:number,runId:number):string{
  if(!Number.isSafeInteger(repositoryId)||repositoryId<=0||
     !Number.isSafeInteger(runId)||runId<=0)throw Error('github_run_inspection_invalid');
  return 'https://api.github.com/repositories/'+repositoryId+'/actions/runs/'+runId;
}

/** One bounded, read-only API call. No retries when GitHub's response is uncertain. */
async function inspectRun(
  action: ReviewedGitHubAction,runId:number,runAttempt:number,token:string|null,expectedRef:string,
  http:Http=fetch,
):Promise<PhysicalRunState>{
  if(!Number.isSafeInteger(runId)||runId<=0||
     !Number.isSafeInteger(runAttempt)||runAttempt<=0||
     !/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(action.repository))throw Error('github_run_inspection_invalid');
  const url=githubPhysicalRunUrl(action.repositoryId,runId);
  let response:Response;
  try{
    response=await http(new Request(url,{redirect:'manual',headers:{
      accept:'application/vnd.github+json',
      ...(token?{authorization:'Bearer '+token}:{}),
      'x-github-api-version':'2026-03-10',
      'user-agent':'workflow-mcp-physical-run-inspection',
    }}));
  }catch{return {state:'unknown'};}
  if(response.status!==200)return {state:'unknown'};
  try{
    const body=await response.text();
    if(body.length>LIMIT)return {state:'unknown'};
    const parsed=JSON.parse(body);
    if(!parsed||typeof parsed!=='object'||Array.isArray(parsed))return {state:'unknown'};
    return reconcileGitHubPhysicalRun(action,runId,runAttempt,parsed,expectedRef);
  }catch{return {state:'unknown'};}
}

/** Runtime inspection still requires its configured credential. */
export async function inspectGitHubActionRun(
 action:ReviewedGitHubAction,runId:number,runAttempt:number,token:string,expectedRef:string,http:Http=fetch,
):Promise<PhysicalRunState>{
 if(!token?.trim())throw Error('github_run_inspection_invalid');
 return inspectRun(action,runId,runAttempt,token,expectedRef,http);
}

/** Engineering-only read of a persisted public Run. Identical physical proof,
 * no dispatch authority. Private or inaccessible Runs remain Unknown. */
export async function inspectPublicGitHubActionRun(
 action:ReviewedGitHubAction,runId:number,runAttempt:number,expectedRef:string,http:Http=fetch,
):Promise<PhysicalRunState>{
 return inspectRun(action,runId,runAttempt,null,expectedRef,http);
}
