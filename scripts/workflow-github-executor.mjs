import {readGitHubRejectionEvidence} from '../apps/workflow-mcp-worker/src/github-dispatch.ts';

/** Resolve the one deployment-approved GitHub executor from its Repository Variable.
 * This is read-only and must run under the protected selected-Worker release.
 * Its result, not the unverified name, is the deployed runtime identity.
 */
const repositoryPattern = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const MAX_RESPONSE_BYTES = 65_536;
const API = 'https://api.github.com';

export function validateExecutorRepository(value) {
  if (typeof value !== 'string' || value.length > 201 ||
      !repositoryPattern.test(value) || value.includes('..') ||
      value.split('/').some(part => part.startsWith('.') || part.endsWith('.'))) {
    throw Error('WORKFLOW_GITHUB_ACTION_REPOSITORY must be one owner/repo');
  }
  return value;
}

/** Canonical attested Worker binding; never accept release-state caller overrides. */
export function parseVerifiedExecutorIdentity(value) {
  let entry;
  try { entry = typeof value === 'string' ? JSON.parse(value) : value; }
  catch { throw Error('Workflow release executor identity invalid'); }
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) ||
      Object.keys(entry).sort().join(',') !== 'ciWorkflowId,repository,repositoryId' ||
      !positiveId(entry.repositoryId) || !positiveId(entry.ciWorkflowId))
    throw Error('Workflow release executor identity invalid');
  validateExecutorRepository(entry.repository);
  return {repository:entry.repository,repositoryId:entry.repositoryId,
    ciWorkflowId:entry.ciWorkflowId};
}

function positiveId(value) {
  return Number.isSafeInteger(value) && value > 0;
}

async function request(path, token, http, endpoint, options={}) {
  let response;
  try {
    const method = options.method ?? 'GET';
    const headers = {
        accept: 'application/vnd.github+json',
        ...(token?{authorization:'Bearer '+token}:{}),
        'x-github-api-version': '2026-03-10',
        'user-agent': 'workflow-mcp-executor-release',
      };
    const init = {method,redirect:'manual',headers};
    if (options.body !== undefined) {
      headers['content-type'] = 'application/json';
      init.body = JSON.stringify(options.body);
    }
    response = await http(new Request(API + path, init));
  } catch {
    // Keep diagnostics useful without exposing request headers, tokens or
    // transport exception details from the protected release environment.
    throw Error('GitHub executor request failed: endpoint=' + endpoint +
      '; category=network_error');
  }
  if (response.status === 404 && options.allowNotFound === true) return null;
  if (response.status !== 200) {
    const retryAfter = response.headers.get('retry-after')?.trim();
    const rateLimited = response.status === 403 &&
      (response.headers.get('x-ratelimit-remaining')?.trim() === '0' ||
       !!retryAfter);
    const category = response.status === 401
      ? 'permission_denied'
      : response.status === 403
        ? rateLimited ? 'temporarily_unavailable' : 'http_status'
        : response.status === 408 || response.status === 425 ||
          response.status === 429 || response.status >= 500
          ? 'temporarily_unavailable' : 'http_status';
    const evidence=await readGitHubRejectionEvidence(response);
    throw Error('GitHub executor request failed: endpoint=' + endpoint +
      '; category=' + category + '; status=' + response.status +
      '; reason=' + evidence.reason + (evidence.request_id?'; request_id='+evidence.request_id:''));
  }
  let body;
  try {
    const text = await response.text();
    if (new TextEncoder().encode(text).length > MAX_RESPONSE_BYTES)
      throw Error('oversized');
    body = JSON.parse(text);
  } catch {
    throw Error('GitHub executor ' + endpoint + ' response invalid');
  }
  if (!body || typeof body !== 'object' || Array.isArray(body))
    throw Error('GitHub executor ' + endpoint + ' response invalid');
  return body;
}

/**
 * Verify Actions:write without invoking a business Task. The existing
 * verify-action workflow rejects malformed server-owned attempt IDs before it
 * requests OIDC or contacts the Workflow Worker. The expected failed Run is
 * read back to prove both dispatch and run-status access.
 */
export async function verifyWorkflowGitHubDispatchPermission(repository, token,
  http=fetch, pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))) {
  const name=validateExecutorRepository(repository);
  const workflow=await request('/repos/'+name+'/actions/workflows/verify-action.yml',
    token,http,'permission_probe_workflow');
  if(!positiveId(workflow.id)||workflow.path!=='.github/workflows/verify-action.yml'||
     workflow.state!=='active')
    throw Error('GitHub executor safe permission probe workflow unavailable');
  const content=await request('/repos/'+name+
    '/contents/.github/workflows/verify-action.yml',token,http,
    'permission_probe_workflow_contents');
  if(content.type!=='file'||content.path!=='.github/workflows/verify-action.yml'||
     content.encoding!=='base64'||typeof content.content!=='string')
    throw Error('GitHub executor safe permission probe source invalid');
  let source;
  try { source=Buffer.from(content.content,'base64').toString('utf8'); }
  catch { throw Error('GitHub executor safe permission probe source invalid'); }
  const jobsOffset=source.indexOf('\njobs:\n');
  const jobsSource=jobsOffset<0?'':source.slice(jobsOffset+6);
  const jobIds=[...jobsSource.matchAll(/^  ([A-Za-z0-9_-]+):\s*$/gm)].map(match=>match[1]);
  const claimStep=source.indexOf('      - name: Claim approved physical Run before any task work');
  const capabilityGuard=source.indexOf('os.environ.get("CAPABILITY_ID") != "github.action"');
  const reject=source.indexOf('sys.exit("Action claim configuration or server-owned identity invalid")');
  const oidc=source.indexOf('ACTIONS_ID_TOKEN_REQUEST_URL');
  if(!source.includes('workflow_dispatch:')||jobIds.length!==1||jobIds[0]!=='verify'||
     claimStep<0||capabilityGuard<claimStep||reject<0||oidc<0||
     capabilityGuard>reject||reject>oidc)
    throw Error('GitHub executor safe permission probe no longer rejects before OIDC');
  // Read-only proof using the actual production-configured PAT; do not infer
  // concurrency-group access from the separate GitHub App identity.
  const groups=await request('/repos/'+name+
    '/actions/concurrency_groups?per_page=1',token,http,'concurrency_group_list');
  if(!Number.isSafeInteger(groups.total_count)||groups.total_count<0||
     !Array.isArray(groups.concurrency_groups)||
     groups.concurrency_groups.length>1||
     (groups.total_count===0&&groups.concurrency_groups.length!==0))
    throw Error('GitHub executor concurrency group list response invalid');
  const result=await request('/repos/'+name+
    '/actions/workflows/verify-action.yml/dispatches',token,http,
    'workflow_dispatch_permission_probe',{method:'POST',body:{ref:'main',inputs:{
      attempt_id:'00000000-0000-4000-8000-000000000001',
      dispatch_id:'00000000-0000-4000-8000-000000000002',
      capability_id:'permission-probe-invalid',outcome:'success',hold_seconds:'0'},
      return_run_details:true}});
  if(!positiveId(result.workflow_run_id))
    throw Error('GitHub executor permission probe Run identity invalid');
  let run;
  for(let attempt=0;attempt<20;attempt++){
    run=await request('/repos/'+name+'/actions/runs/'+result.workflow_run_id,
      token,http,'workflow_run_status',{allowNotFound:true});
    if(!run) {
      if(attempt<19)await pause(1000);
      continue;
    }
    if(run.id!==result.workflow_run_id||
       !['queued','in_progress','completed','requested','waiting','pending'].includes(run.status))
      throw Error('GitHub executor permission probe Run status invalid');
    if(run.status==='completed')break;
    if(attempt<19)await pause(1000);
  }
  if(run?.status!=='completed'||run.conclusion!=='failure')
    throw Error('GitHub executor permission probe did not reject invalid Attempt');
  const jobs=await request('/repos/'+name+'/actions/runs/'+result.workflow_run_id+
    '/jobs?per_page=10',token,http,'workflow_run_jobs');
  const job=Array.isArray(jobs.jobs)&&jobs.jobs.length===1?jobs.jobs[0]:undefined;
  const steps=Array.isArray(job?.steps)?job.steps:[];
  const businessSteps=['Hold bounded Task after signed Claim',
    'Execute bounded verification Task',
    'Submit small signed Task result after successful work'];
  const expectedSteps=['Claim approved physical Run before any task work',...businessSteps];
  const runnerSteps=new Set(['Set up job','Complete job']);
  const observedSteps=steps.filter(step=>!runnerSteps.has(step?.name));
  const taskSteps=expectedSteps.map(name=>{
    const matches=observedSteps.filter(step=>step?.name===name);
    return matches.length===1?matches[0]:undefined;
  });
  if(!job||job.status!=='completed'||job.conclusion!=='failure'||
     taskSteps.some(step=>!step)||taskSteps[0]?.conclusion!=='failure'||
     taskSteps.slice(1).some(step=>step.conclusion!=='skipped')||
     observedSteps.some(step=>!expectedSteps.includes(step?.name)))
    throw Error('GitHub executor permission probe exceeded the pre-claim rejection boundary');
  return Object.freeze({workflowRunId:result.workflow_run_id,
    result:'dispatch_and_status_permissions_verified',businessAttempt:'not_claimed'});
}

/** Release-only metadata proof. No runtime dispatch credential is needed for
 * the reviewed public executor. A renamed/private/changed identity fails. */
export async function verifyPublicWorkflowGitHubExecutor(identity,http=fetch){
  const expected=parseVerifiedExecutorIdentity(identity);
  const name=expected.repository;
  const meta=await request('/repos/'+name,undefined,http,'repository_metadata');
  if(meta.full_name!==name||meta.id!==expected.repositoryId||meta.private!==false||meta.default_branch!=='main')
    throw Error('Workflow public executor repository identity mismatch');
  const ci=await request('/repos/'+name+'/actions/workflows/ci.yml',undefined,http,'ci_workflow_metadata');
  if(ci.id!==expected.ciWorkflowId||ci.path!=='.github/workflows/ci.yml'||ci.state!=='active')
    throw Error('Workflow public executor CI identity mismatch');
  return Object.freeze(expected);
}

/** A GitHub API redirect, renamed repository, inactive CI, or private repo
 * without token read access is an authorization failure, never a fallback. */
export async function verifyWorkflowGitHubExecutor(repository, token, http=fetch) {
  const name = validateExecutorRepository(repository);
  if (typeof token !== 'string' || !token.trim() || token.length > 8192)
    throw Error('WORKFLOW_GITHUB_DISPATCH_TOKEN unavailable');
  const meta = await request('/repos/' + name, token, http, 'repository_metadata');
  if (meta.full_name !== name || !positiveId(meta.id) ||
      meta.default_branch !== 'main')
    throw Error('GitHub executor name, ID or default branch mismatch');
  const ci = await request('/repos/' + name + '/actions/workflows/ci.yml', token, http, 'ci_workflow_metadata');
  if (!positiveId(ci.id) || ci.path !== '.github/workflows/ci.yml' ||
      ci.state !== 'active')
    throw Error('GitHub executor CI workflow identity mismatch');
  const content = await request('/repos/' + name +
    '/contents/.github/workflows/ci.yml', token, http, 'ci_workflow_contents');
  if (content.type !== 'file' || content.path !== '.github/workflows/ci.yml')
    throw Error('GitHub executor CI workflow contents mismatch');
  const listed = await request('/repos/' + name +
    '/actions/runs?per_page=1', token, http, 'workflow_run_list');
  if (!Number.isSafeInteger(listed.total_count) || listed.total_count < 0 ||
      !Array.isArray(listed.workflow_runs))
    throw Error('GitHub executor workflow run list response invalid');
  if (listed.total_count > 0) {
    const first = listed.workflow_runs[0];
    if (!first || !positiveId(first.id))
      throw Error('GitHub executor workflow run identity invalid');
    const run = await request('/repos/' + name + '/actions/runs/' + first.id,
      token, http, 'workflow_run_status');
    if (run.id !== first.id || !['queued','in_progress','completed',
      'requested','waiting','pending'].includes(run.status))
      throw Error('GitHub executor workflow run status invalid');
  }
  return Object.freeze({repository: name, repositoryId: meta.id, ciWorkflowId: ci.id});
}


// Validation is invoked only by the environment-free reusable CI checks job.
if (process.argv[1]?.endsWith('/workflow-github-executor.mjs') &&
    process.argv[2]==='validate-source') {
  try { validateExecutorRepository(process.argv[3]); }
  catch { console.error('Repository-level Workflow executor source invalid'); process.exitCode=1; }
}
if (process.argv[1]?.endsWith('/workflow-github-executor.mjs') &&
    process.argv[2]==='permission-probe') {
  const repository=process.env.WORKFLOW_GITHUB_ACTION_REPOSITORY;
  const token=process.env.WORKFLOW_GITHUB_DISPATCH_TOKEN;
  verifyWorkflowGitHubExecutor(repository,token)
    .then(identity=>verifyWorkflowGitHubDispatchPermission(repository,token)
      .then(result=>({repositoryId:identity.repositoryId,ciWorkflowId:identity.ciWorkflowId,...result})))
    .then(result=>console.log(JSON.stringify(result)))
    .catch(error=>{
      console.error(error.message);
      process.exitCode=1;
    });
}
