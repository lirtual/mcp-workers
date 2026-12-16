import {readGitHubRejectionEvidence} from '../apps/workflow-mcp-worker/src/github-dispatch.ts';

/** Verify the native executor identity against reviewed public GitHub metadata. */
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

async function request(path,http,endpoint) {
  let response;
  try {
    response = await http(new Request(API + path, {method:'GET',redirect:'manual',headers:{
      accept:'application/vnd.github+json',
      'x-github-api-version':'2026-03-10',
      'user-agent':'workflow-mcp-executor-release',
    }}));
  } catch {
    // Keep diagnostics useful without exposing request headers, tokens or
    // transport exception details from the protected release environment.
    throw Error('GitHub executor request failed: endpoint=' + endpoint +
      '; category=network_error');
  }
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

/** Release-only metadata proof. No runtime dispatch credential is needed for
 * the reviewed public executor. A renamed/private/changed identity fails. */
export async function verifyPublicWorkflowGitHubExecutor(identity,http=fetch){
  const expected=parseVerifiedExecutorIdentity(identity);
  const name=expected.repository;
  const meta=await request('/repos/'+name,http,'repository_metadata');
  if(meta.full_name!==name||meta.id!==expected.repositoryId||meta.private!==false||meta.default_branch!=='main')
    throw Error('Workflow public executor repository identity mismatch');
  const ci=await request('/repos/'+name+'/actions/workflows/ci.yml',http,'ci_workflow_metadata');
  if(ci.id!==expected.ciWorkflowId||ci.path!=='.github/workflows/ci.yml'||ci.state!=='active')
    throw Error('Workflow public executor CI identity mismatch');
  return Object.freeze(expected);
}

// Validation is invoked only by the environment-free reusable CI checks job.
if (process.argv[1]?.endsWith('/workflow-github-executor.mjs') &&
    process.argv[2]==='validate-source') {
  try { validateExecutorRepository(process.argv[3]); }
  catch { console.error('Repository-level Workflow executor source invalid'); process.exitCode=1; }
}
