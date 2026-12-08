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

async function request(path, token, http, endpoint) {
  let response;
  try {
    response = await http(new Request(API + path, {
      redirect: 'manual',
      headers: {
        accept: 'application/vnd.github+json',
        authorization: 'Bearer ' + token,
        'x-github-api-version': '2026-03-10',
        'user-agent': 'workflow-mcp-executor-release',
      },
    }));
  } catch {
    // Keep diagnostics useful without exposing request headers, tokens or
    // transport exception details from the protected release environment.
    throw Error('GitHub executor request failed: endpoint=' + endpoint +
      '; category=network_error');
  }
  if (response.status !== 200) {
    const category = response.status === 401 || response.status === 403
      ? 'permission_denied'
      : response.status === 408 || response.status === 425 ||
        response.status === 429 || response.status >= 500
        ? 'temporarily_unavailable' : 'http_status';
    throw Error('GitHub executor request failed: endpoint=' + endpoint +
      '; category=' + category + '; status=' + response.status);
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
