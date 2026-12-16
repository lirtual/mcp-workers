import { execFileSync } from 'node:child_process';
import { appendFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

export const APPLICATIONS = [
  'configuration-worker',
  'database-mcp-worker',
  'github-actions-mcp-worker',
  'mcp-gateway-worker',
  'raindrop-mcp-worker',
  'remote-control-mcp-worker',
  'ssh-mcp-worker',
  'transcript-mcp-worker',
  'workflow-mcp-worker',
];

// Only the selected main-branch manual workflow may deploy; CI never deploys.
// Weixin is published only by cloudflare-actions after the separately authorized handoff.
export const RELEASE_WORKERS = [...APPLICATIONS];

function requiresAllApps(file) {
  return file === 'package.json'
    || file === 'pnpm-lock.yaml'
    || file === 'pnpm-workspace.yaml'
    || file === '.npmrc'
    || (file.startsWith('packages/') && !file.startsWith('packages/ui/'))
    || ['ci.yml', 'release.yml', 'acceptance.yml'].some(name => file === '.github/workflows/' + name)
    || file.startsWith('scripts/select-affected-apps')
    || file.startsWith('scripts/manual-worker-release')
    || file.startsWith('scripts/bootstrap-worker-secrets')
    || file.startsWith('scripts/worker-release-variables');
}

const MAIN_SCOPE_CONTRACT = [
  '.github/workflows/ci.yml',
  'scripts/select-affected-apps.mjs',
];

const SESSION_OWNERS = ['remote-control-mcp-worker', 'workflow-mcp-worker'];

function selectMainApps(changedFiles) {
  const affected = new Set(selectAffectedApps(changedFiles));
  // Workflow owns the SessionAuthorization service; RCA is its bound consumer.
  if (changedFiles.some(file => SESSION_OWNERS.some(app => file.startsWith(`apps/${app}/`)))) {
    for (const app of SESSION_OWNERS) affected.add(app);
  }
  return APPLICATIONS.filter(app => affected.has(app));
}

const AGENT_NATIVE_WORKFLOW = '.github/workflows/agent-native-candidates.yml';
const AGENT_LEGACY_WORKFLOW = '.github/workflows/agent-legacy-candidate.yml';
const AGENT_CORE_WORKFLOW = '.github/workflows/agent-core-checks.yml';
const AGENT_RELEASE_WORKFLOW = '.github/workflows/agent-release.yml';

function selectsRemoteControl(file) {
  return file.startsWith('apps/remote-control-mcp-worker/')
    || file.startsWith('packages/ui/')
    || file === AGENT_NATIVE_WORKFLOW
    || file === AGENT_CORE_WORKFLOW
    || file === AGENT_LEGACY_WORKFLOW
    || file === AGENT_RELEASE_WORKFLOW;
}

function selectsWorkflow(file) {
  return file.startsWith('apps/workflow-mcp-worker/') || file.startsWith('apps/configuration-worker/src/') || file.startsWith('apps/configuration-worker/tests/configuration-fixture.ts') || file.startsWith('packages/ui/');
}

export function selectAffectedApps(changedFiles) {
  if (changedFiles.some(requiresAllApps)) return [...APPLICATIONS];
  return APPLICATIONS.filter(app => changedFiles.some(file =>
    file.startsWith(`apps/${app}/`)
    || (app === 'configuration-worker' && (file.startsWith('packages/ui/') ||
      ['http-action.ts','configuration-read.ts','configuration.ts'].some(name=>file === 'apps/workflow-mcp-worker/src/'+name)))
    || (app === 'workflow-mcp-worker' && selectsWorkflow(file))
    || (app === 'remote-control-mcp-worker' && selectsRemoteControl(file))));
}

export function selectionDetails(changedFiles) {
  const apps = selectAffectedApps(changedFiles);
  const checkAll = changedFiles.some(requiresAllApps);
  const remoteControlChanged = checkAll || changedFiles.some(selectsRemoteControl);
  const validationChanged = changedFiles.some(file =>
    file === '.github/workflows/ci.yml' || file === AGENT_CORE_WORKFLOW
    || file === AGENT_RELEASE_WORKFLOW || file.startsWith('scripts/select-affected-apps'));
  const agentNativeChanged = validationChanged || changedFiles.some(file =>
    file.startsWith('apps/remote-control-mcp-worker/agent/')
    || file === AGENT_NATIVE_WORKFLOW
    || ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc'].includes(file));
  const agentLegacyChanged = agentNativeChanged || changedFiles.includes(AGENT_LEGACY_WORKFLOW);
  const rustCoreChanged = agentLegacyChanged;
  return {
    apps,
    databaseChanged: apps.includes('database-mcp-worker'),
    portalAuthChanged: changedFiles.some(file => file.startsWith('packages/portal-auth/')),
    remoteControlChanged,
    agentNativeChanged,
    agentLegacyChanged,
    rustCoreChanged,
  };
}

function changedFilesForCurrentEvent(env) {
  if (env.EVENT_NAME === 'workflow_dispatch') return [];
  const base = env.EVENT_NAME === 'pull_request' ? env.PR_BASE_SHA : env.BEFORE_SHA;
  if (!base || /^0+$/.test(base)) {
    return execFileSync('git', ['ls-tree', '-r', '--name-only', '-z', env.GITHUB_SHA], { encoding: 'utf8' }).split('\0').filter(Boolean);
  }
  return execFileSync('git', ['diff', '--no-renames', '--name-only', '-z', base, env.GITHUB_SHA], { encoding: 'utf8' }).split('\0').filter(Boolean);
}

// A single, unambiguous completed run for the exact preceding main push.
export function successfulPrecedingRun(response, sha, repository) {
  if (response?.total_count !== 1 || response.workflow_runs?.length !== 1) return false;
  const run = response.workflow_runs[0];
  return run.head_sha === sha && run.head_branch === 'main' && run.event === 'push'
    && run.path === '.github/workflows/ci.yml'
    && run.repository?.full_name === repository
    && run.status === 'completed' && run.conclusion === 'success'
    && Number.isSafeInteger(run.id) && run.id > 0
    && Number.isSafeInteger(run.run_attempt) && run.run_attempt > 0;
}

function trustedPrecedingMain(env) {
  const sha = env.BEFORE_SHA;
  if (!/^[0-9a-f]{40}$/.test(sha ?? '') || !/^[0-9a-f]{40}$/.test(env.GITHUB_SHA ?? '')
      || !env.GITHUB_REPOSITORY || sha === env.GITHUB_SHA) return false;
  const repo = 'repos/' + env.GITHUB_REPOSITORY;
  const read = (path, fields = []) => JSON.parse(execFileSync('gh',
    ['api', '--method', 'GET', repo + path, ...fields.flatMap(field => ['-f', field])],
    {encoding: 'utf8', env, timeout: 15000, stdio: ['ignore', 'pipe', 'pipe']}));
  const list = () => read('/actions/workflows/ci.yml/runs',
    ['branch=main', 'event=push', 'head_sha=' + sha, 'per_page=100']);
  try {
    execFileSync('git', ['merge-base', '--is-ancestor', sha, env.GITHUB_SHA], {stdio: 'ignore', env});
    // An old selector or workflow cannot attest coverage under today's contract.
    execFileSync('git', ['diff', '--quiet', '--no-ext-diff', sha, env.GITHUB_SHA, '--',
      ...MAIN_SCOPE_CONTRACT], {stdio: 'ignore', env});
    const response = list();
    if (!successfulPrecedingRun(response, sha, env.GITHUB_REPOSITORY)) return false;
    const {id, run_attempt: attempt} = response.workflow_runs[0];
    const jobs = read('/actions/runs/' + id + '/attempts/' + attempt + '/jobs', ['per_page=100']);
    if (!Array.isArray(jobs?.jobs) || jobs.total_count !== jobs.jobs.length) return false;
    const gates = jobs.jobs.filter(job => job.name === 'Required checks gate');
    if (gates.length !== 1 || gates[0].status !== 'completed'
        || gates[0].conclusion !== 'success' || gates[0].head_sha !== sha) return false;
    // Refuse a receipt that changed while we read its attempt.
    const current = list();
    return successfulPrecedingRun(current, sha, env.GITHUB_REPOSITORY)
      && current.workflow_runs[0].id === id && current.workflow_runs[0].run_attempt === attempt;
  } catch {
    return false;
  }
}

export function selectionForEvent(env, trustedBefore = trustedPrecedingMain) {
  let selected;
  let changedFiles;
  let fullNative = false;
  if (env.REUSABLE_WORKER) {
    if (!RELEASE_WORKERS.includes(env.REUSABLE_WORKER)) {
      throw new Error(`Unsupported reusable Worker selection: ${env.REUSABLE_WORKER}`);
    }
    selected = [env.REUSABLE_WORKER];
    changedFiles = [];
  } else if (env.EVENT_NAME === 'workflow_dispatch') {
    const production = env.MANUAL_REF === 'refs/heads/main'
      && RELEASE_WORKERS.includes(env.MANUAL_WORKER);
    if (!production) {
      throw new Error(`Unsupported manual Worker selection: ${env.MANUAL_WORKER ?? ''}`);
    }
    selected = [env.MANUAL_WORKER];
    changedFiles = [];
  } else if (env.EVENT_NAME === 'push' && env.MANUAL_REF === 'refs/heads/main') {
    try {
      if (!trustedBefore(env)) throw new Error('untrusted predecessor');
      changedFiles = changedFilesForCurrentEvent(env);
      selected = selectMainApps(changedFiles);
    } catch {
      selected = [...APPLICATIONS];
      changedFiles = [];
      fullNative = true;
    }
  } else {
    changedFiles = changedFilesForCurrentEvent(env);
    selected = selectAffectedApps(changedFiles);
  }

  return {selected, changedFiles, fullNative};
}

export function stageSelection(env, trustedBefore) {
  const {selected, changedFiles, fullNative} = selectionForEvent(env, trustedBefore);
  const details = selectionDetails(changedFiles);
  details.apps = selected;
  if (fullNative || (env.EVENT_NAME === 'push' && env.MANUAL_REF === 'refs/heads/main'
      && !env.REUSABLE_WORKER && changedFiles.some(requiresAllApps))) details.portalAuthChanged = true;
  if (selected.includes('remote-control-mcp-worker')) details.remoteControlChanged = true;
  details.databaseChanged = selected.includes('database-mcp-worker');
  const mainPush = env.EVENT_NAME === 'push' && env.MANUAL_REF === 'refs/heads/main' && !env.REUSABLE_WORKER;
  if (fullNative) {
    details.agentNativeChanged = details.agentLegacyChanged = details.rustCoreChanged = true;
  }
  return {...details, changedFiles, fullNative,
    nativeCandidateRequired: mainPush && details.agentNativeChanged,
    legacyCandidateRequired: mainPush && details.agentLegacyChanged,
    rustCoreFull: mainPush && details.agentNativeChanged};
}

function main(env = process.env) {
  const details = stageSelection(env);
  const selected = details.apps;
  process.stdout.write('Changed files:\n' + details.changedFiles.map(file => '  ' + file + '\n').join(''));
  if (details.fullNative) process.stdout.write('Untrusted preceding main validation: select full application, shared and native checks.\n');
  else if (env.EVENT_NAME === 'push' && env.MANUAL_REF === 'refs/heads/main' && !env.REUSABLE_WORKER) process.stdout.write('Trusted preceding main validation: select affected application, shared and native checks.\n');
  if (env.GITHUB_OUTPUT) {
    appendFileSync(env.GITHUB_OUTPUT, [
      `apps=${selected.join(' ')}`,
      `portal_auth_changed=${details.portalAuthChanged}`,
      `database_changed=${details.databaseChanged}`,
      `remote_control_changed=${details.remoteControlChanged}`,
      `rust_core_changed=${details.rustCoreChanged}`,
      `native_candidate_required=${details.nativeCandidateRequired}`,
      `legacy_candidate_required=${details.legacyCandidateRequired}`,
      `rust_core_full=${details.rustCoreFull}`,
    ].join('\n') + '\n');
  }
  process.stdout.write(selected.length ? `Selected applications: ${selected.join(' ')}\n` : 'No application checks are required for this change set.\n');
  process.stdout.write(`Portal auth package changed: ${details.portalAuthChanged}\n`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) main();
