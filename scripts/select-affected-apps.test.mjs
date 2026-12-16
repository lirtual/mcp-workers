import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectAffectedApps, selectionDetails, APPLICATIONS, RELEASE_WORKERS, selectionForEvent, stageSelection, successfulPrecedingRun } from './select-affected-apps.mjs';

test('an ssh-mcp-worker-only change selects and schedules its app check', () => {
  const selection = selectionDetails(['apps/ssh-mcp-worker/src/hosts.ts']);
  assert.deepEqual(selection.apps, ['ssh-mcp-worker']);
  assert.equal(selection.apps.includes('ssh-mcp-worker'), true);
});

test('retired cross-repo Agent paths do not select Remote Control or a native build', () => {
  for (const file of ['scripts/stage-public-remote-control-agent.sh', 'apps/remote-control-agent/src/v2-main.ts']) {
    const selection = selectionDetails([file]);
    assert.deepEqual(selection.apps, [], file);
    assert.equal(selection.remoteControlChanged, false, file);
    assert.equal(selection.agentNativeChanged, false, file);
  }
});

test('a nested Agent edit selects Remote Control compatibility checks, and a Worker-only edit does not select a five-platform native build', () => {
  const agent = selectionDetails(['apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs']);
  assert.deepEqual(agent.apps, ['remote-control-mcp-worker']);
  assert.equal(agent.remoteControlChanged, true);
  assert.equal(agent.agentNativeChanged, true);
  assert.equal(agent.apps.includes('ssh-mcp-worker'), false);

  const workerOnly = selectionDetails(['apps/remote-control-mcp-worker/src/worker.ts']);
  assert.deepEqual(workerOnly.apps, ['remote-control-mcp-worker']);
  assert.equal(workerOnly.remoteControlChanged, true);
  assert.equal(workerOnly.agentNativeChanged, false);

  const ssh = selectionDetails(['apps/ssh-mcp-worker/src/hosts.ts']);
  assert.deepEqual(ssh.apps, ['ssh-mcp-worker']);
  assert.equal(ssh.remoteControlChanged, false);
  assert.equal(ssh.agentNativeChanged, false);
  assert.equal(ssh.apps.includes('remote-control-mcp-worker'), false);
});

test('Rust source changes run core CI and verify affected native packages', () => {
  const rust = selectionDetails(['apps/remote-control-mcp-worker/agent/native-rust/src/lib.rs']);
  assert.equal(rust.rustCoreChanged, true);
  assert.equal(rust.agentNativeChanged, true);
  assert.equal(rust.remoteControlChanged, true);
  const mixed = selectionDetails([
    'apps/remote-control-mcp-worker/agent/native-rust/src/lib.rs',
    'apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs',
  ]);
  assert.equal(mixed.rustCoreChanged, true);
  assert.equal(mixed.agentNativeChanged, true);
  assert.equal(selectionDetails(['apps/remote-control-mcp-worker/src/worker.ts']).rustCoreChanged, false);
  const ci = selectionDetails(['.github/workflows/ci.yml']);
  assert.equal(ci.rustCoreChanged, true);
  assert.equal(ci.agentNativeChanged, true);
});

test('native Rust core checks cover Standard platforms including ARM core checks on the package runner', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const rustJob = await readFile(new URL('../.github/workflows/agent-core-checks.yml', import.meta.url), 'utf8');
  const native = await readFile(new URL('../.github/workflows/agent-native-candidates.yml', import.meta.url), 'utf8');
  assert.match(workflow, /uses: .\/\.github\/workflows\/agent-core-checks.yml/);
  assert.match(workflow, /uses: .\/\.github\/workflows\/agent-native-candidates.yml/);
  assert.match(rustJob, /\["ubuntu-24\.04","ubuntu-24\.04-arm","macos-15-intel","windows-2025"\]/);
  assert.match(native, /runner: macos-15\n/);
  assert.match(native, /name: Run Unix Rust core tests on native macOS ARM\n\s+if: matrix\.arch == 'arm64'/);
  assert.match(native, /cargo clippy --locked --all-targets -- -D warnings/);
  assert.match(native, /cargo test --locked --all-targets -- --nocapture/);
  assert.match(native, /--test darwin_supervisor --test native_process --test native_process_wss --test native_file_wss --test cli_managed -- --ignored/);
  assert.match(rustJob, /cargo clippy --locked --all-targets -- -D warnings/);
  assert.match(rustJob, /cargo test --locked --all-targets/);
  assert.doesNotMatch(rustJob, /upload-artifact|agent-release\.yml/);
});

test('shared dependency inputs schedule native Agent CI, unlike unrelated Worker edits', () => {
  for (const file of ['package.json', 'pnpm-lock.yaml', 'pnpm-workspace.yaml', '.npmrc']) {
    const selection = selectionDetails([file]);
    assert.ok(selection.apps.includes('remote-control-mcp-worker'), file);
    assert.equal(selection.agentNativeChanged, true, file);
    assert.equal(selection.rustCoreChanged, true, file);
  }
  for (const file of ['apps/ssh-mcp-worker/src/hosts.ts',
    'apps/remote-control-mcp-worker/src/worker.ts',
    'packages/portal-auth/src/index.ts']) {
    assert.equal(selectionDetails([file]).agentNativeChanged, false, file);
  }
});

test('shared package and lockfile changes select every app, including ssh-mcp-worker', () => {
  for (const file of ['packages/portal-auth/src/index.ts', 'pnpm-lock.yaml', 'scripts/worker-release-variables.mjs', 'scripts/bootstrap-worker-secrets.mjs']) {
    const selection = selectionDetails([file]);
    assert.ok(selection.apps.includes('ssh-mcp-worker'), file);
    assert.equal(selection.portalAuthChanged, file.startsWith('packages/portal-auth/'));
  }
});

test('SSH remains CI-checked and can be manually selected for production release', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const release = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(workflow, /node scripts\/select-affected-apps\.mjs/);
  assert.match(workflow, /pnpm --filter "\$app" check/);
  assert.equal(release.includes('\n          - ssh-mcp-worker\n'), true);
  for (const files of [['apps/ssh-mcp-worker/src/hosts.ts'], ['packages/portal-auth/src/index.ts'], ['pnpm-lock.yaml']]) {
    assert.equal(selectAffectedApps(files).includes('ssh-mcp-worker'), true, files.join(','));
  }
});

test('shared UI changes select both Workflow and its private RCA adapter', () => {
  const apps=selectAffectedApps(['packages/ui/src/index.ts']);
  assert.ok(apps.includes('workflow-mcp-worker'));
  assert.ok(apps.includes('remote-control-mcp-worker'));
});

test('GitHub Actions MCP is CI-checked and manually deployable from main', async () => {
  assert.deepEqual(selectAffectedApps(['apps/github-actions-mcp-worker/src/index.ts']), ['github-actions-mcp-worker']);
  assert.equal(selectAffectedApps(['pnpm-lock.yaml']).includes('github-actions-mcp-worker'), true);
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.equal(workflow.includes('\n          - github-actions-mcp-worker\n'), true);
});

test('retired Preview cannot be redeployed, and production still requires main', async () => {
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.doesNotMatch(workflow, /remote-control-preview|deploy-preview:|wrangler\\.v2-preview/);
  const run=(worker,ref)=>'Selected applications: '+selectionForEvent({EVENT_NAME:'workflow_dispatch',
    MANUAL_WORKER:worker,MANUAL_REF:ref}).selected.join(' ');
  assert.throws(()=>run('remote-control-preview','refs/heads/topic-review'),/Unsupported manual Worker selection/);
  assert.throws(()=>run('remote-control-preview','refs/heads/main'),/Unsupported manual Worker selection/);
  assert.throws(()=>run('remote-control-mcp-worker','refs/heads/topic-review'),/Unsupported manual Worker selection/);
  assert.match(run('remote-control-mcp-worker','refs/heads/main'),/Selected applications: remote-control-mcp-worker/);
});

test('Workflow MCP Workflow is CI-checked and may only be manually released from main', async () => {
  assert.deepEqual(selectAffectedApps(['apps/workflow-mcp-worker/src/index.ts']), ['workflow-mcp-worker']);
  assert.ok(selectAffectedApps(['pnpm-lock.yaml']).includes('workflow-mcp-worker'));
  const workflow = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.equal(workflow.includes('\n          - workflow-mcp-worker\n'), true);
});


test('retired Browser Worker is neither selected nor releasable', () => {
  assert.ok(!APPLICATIONS.includes('browser-mcp-worker'));
  assert.ok(!RELEASE_WORKERS.includes('browser-mcp-worker'));
  assert.deepEqual(selectAffectedApps(['apps/browser-mcp-worker/src/worker.ts']), []);
  assert.throws(() => selectionForEvent({EVENT_NAME:'workflow_dispatch',MANUAL_WORKER:'browser-mcp-worker',MANUAL_REF:'refs/heads/main'}), /Unsupported manual Worker selection/);
});

test('retired Email Worker is neither test-selected nor deployable', async () => {
 assert.ok(!APPLICATIONS.includes('email-mcp-worker'));
 assert.ok(!RELEASE_WORKERS.includes('email-mcp-worker'));
 assert.deepEqual(selectAffectedApps(['apps/email-mcp-worker/src/index.ts']),[]);
 const run=event=>selectionForEvent({EVENT_NAME:event,MANUAL_WORKER:'email-mcp-worker',
   REUSABLE_WORKER:event==='workflow_call'?'email-mcp-worker':'',MANUAL_REF:'refs/heads/main'});
 assert.throws(()=>run('workflow_dispatch'),/Unsupported manual Worker selection/);
 assert.throws(()=>run('workflow_call'),/Unsupported reusable Worker selection/);
 const release=await readFile(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 assert.ok(!release.includes('\n          - email-mcp-worker\n'));
});

test('retired Weixin Worker is neither test-selected nor deployable',async()=>{
 assert.ok(!APPLICATIONS.includes('weixin-mcp-worker'));
 assert.ok(!RELEASE_WORKERS.includes('weixin-mcp-worker'));
 assert.deepEqual(selectAffectedApps(['apps/weixin-mcp-worker/poc/protocol.mjs']),[]);
 const run=event=>selectionForEvent({EVENT_NAME:event,MANUAL_WORKER:'weixin-mcp-worker',
    REUSABLE_WORKER:event==='workflow_call'?'weixin-mcp-worker':'',MANUAL_REF:'refs/heads/main'});
 assert.throws(()=>run('workflow_dispatch'),/Unsupported manual Worker selection/);
 assert.throws(()=>run('workflow_call'),/Unsupported reusable Worker selection/);
 const release=await readFile(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 assert.ok(!release.includes('\n          - weixin-mcp-worker\n'));
});



test('main push without a trusted predecessor validates every active Worker', () => {
  const result = selectionForEvent({EVENT_NAME: 'push', MANUAL_REF: 'refs/heads/main',
    BEFORE_SHA: 'unavailable'});
  assert.deepEqual(result.selected, APPLICATIONS);
  assert.deepEqual(result.changedFiles, []);
  assert.equal(result.fullNative, true);
});

test('CI cancels only obsolete PR runs and isolates release callers', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  assert.match(workflow, /^concurrency:\n  group: mcp-workers-ci-.*github\.run_id.*\n  cancel-in-progress: \$\{\{ github\.event_name == 'pull_request' \}\}/m);
  assert.doesNotMatch(workflow, /^    concurrency:/m);
});

test('Gateway runs shared CI and requires manual main-branch release admission', async () => {
  assert.deepEqual(selectAffectedApps(['apps/mcp-gateway-worker/src/worker.ts']), ['mcp-gateway-worker']);
  assert.ok(selectAffectedApps(['pnpm-lock.yaml']).includes('mcp-gateway-worker'));
  assert.ok(APPLICATIONS.includes('mcp-gateway-worker'));
  assert.equal(RELEASE_WORKERS.includes('mcp-gateway-worker'), true);
  const release = await readFile(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.equal(release.includes('\n          - mcp-gateway-worker\n'), true);
});


test('independent validation jobs run from the selected scope, not from application-check success', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const block = (name, next) => workflow.split(`  ${name}:\n`)[1]?.split(`  ${next}:\n`)[0] ?? '';
  const scope = block('scope', 'checks');
  const checks = block('checks', 'agent-native-candidates');
  const native = block('agent-native-candidates', 'agent-legacy-candidate');
  const legacy = block('agent-legacy-candidate', 'rust-core-checks');
  const rust = block('rust-core-checks', 'database-integration');
  const database = block('database-integration', 'release-gate');
  const gate = workflow.split('  release-gate:\n')[1] ?? '';
  assert.ok(scope.includes('node scripts/select-affected-apps.mjs'));
  assert.ok(checks.includes('needs: scope'));
  assert.ok(checks.includes('needs.scope.outputs.apps'));
  assert.ok(native.includes('needs: scope'));
  assert.ok(native.includes('needs.scope.outputs.native_candidate_required'));
  assert.ok(legacy.includes('needs: scope'));
  assert.ok(legacy.includes('needs.scope.outputs.legacy_candidate_required'));
  assert.ok(rust.includes('needs: scope'));
  assert.ok(rust.includes('needs.scope.outputs.rust_core_changed'));
  assert.ok(database.includes('needs: scope'));
  assert.ok(database.includes('needs.scope.outputs.database_changed'));
  assert.ok(gate.includes('needs: [scope, checks, database-integration, rust-core-checks, agent-native-candidates, agent-legacy-candidate]'));
  assert.ok(gate.includes('APP_RESULT: ${{ needs.checks.result }}'));
  assert.ok(gate.includes('DATABASE_CHANGED: ${{ needs.scope.outputs.database_changed }}'));
  assert.ok(gate.includes('[[ "$APP_RESULT" == \'success\' ]]'));
  assert.ok(gate.includes('true:success|false:skipped'));
});

test('the actual aggregate gate script admits only successful applicable checks', async () => {
  const workflow = await readFile(new URL('../.github/workflows/ci.yml', import.meta.url), 'utf8');
  const gate = workflow.split('  release-gate:\n')[1];
  assert.ok(gate);
  assert.match(gate, /name: Required checks gate/);
  assert.ok(gate.includes('if: ${{ always() }}'));
  assert.ok(gate.includes('if: ${{ cancelled() }}\n        run: exit 1'));
  assert.ok(gate.includes('id: gate\n        if: ${{ !cancelled() }}'));
  assert.ok(gate.includes('SCOPE_RESULT: ${{ needs.scope.result }}'));
  const conditional = [
    ['DATABASE', 'database_changed', 'database-integration'],
    ['RUST', 'rust_core_changed', 'rust-core-checks'],
    ['NATIVE', 'native_candidate_required', 'agent-native-candidates'],
    ['LEGACY', 'legacy_candidate_required', 'agent-legacy-candidate'],
  ];
  for (const [prefix, scope, job] of conditional) {
    assert.ok(gate.includes(prefix + '_CHANGED: ${{ needs.scope.outputs.' + scope + ' }}'));
    assert.ok(gate.includes(prefix + '_RESULT: ${{ needs.' + job + '.result }}'));
  }
  // Execute the actual YAML shell body rather than a separately implemented gate.
  const script = gate.split('        run: |\n')[1].split('\n')
    .map(line => line.slice(10)).join('\n');
  assert.ok(script.startsWith('set -euo pipefail'));
  const dir = await mkdtemp(join(tmpdir(), 'ci-gate-'));
  const output = join(dir, 'output');
  const base = { SCOPE_RESULT: 'success', APP_RESULT: 'success' };
  for (const [prefix] of conditional) {
    base[prefix + '_CHANGED'] = 'false';
    base[prefix + '_RESULT'] = 'skipped';
  }
  const run = async (overrides, pass) => {
    await writeFile(output, '');
    const env = { PATH: process.env.PATH, ...base, ...overrides, GITHUB_OUTPUT: output };
    const result = spawnSync('bash', ['-c', script], { env, encoding: 'utf8' });
    assert.ifError(result.error);
    assert.equal(result.status === 0, pass, JSON.stringify(overrides) + ': ' + result.stderr);
    assert.equal(await readFile(output, 'utf8'), pass ? 'release_ready=true\n' : '');
  };
  try {
    await run({}, true);
    const all = {};
    for (const [prefix] of conditional) {
      all[prefix + '_CHANGED'] = 'true';
      all[prefix + '_RESULT'] = 'success';
    }
    await run(all, true);
    for (const [prefix] of conditional) {
      for (const changed of ['true', 'false', '']) {
        for (const result of ['success', 'skipped', 'failure', 'cancelled', '']) {
          await run({ [prefix + '_CHANGED']: changed, [prefix + '_RESULT']: result },
            (changed === 'true' && result === 'success') || (changed === 'false' && result === 'skipped'));
        }
      }
    }
    for (const field of ['SCOPE_RESULT', 'APP_RESULT']) {
      for (const value of ['failure', 'cancelled', 'skipped', '']) await run({ [field]: value }, false);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('UI-only changes select the real Worker consumer, not native Agent builds', async () => {
  for (const file of ['packages/ui/src/index.ts', 'packages/ui/test/render.test.mjs', 'packages/ui/package.json']) {
    const selected = selectionDetails([file]);
    assert.deepEqual(selected.apps, ['configuration-worker','remote-control-mcp-worker','workflow-mcp-worker']);
    assert.equal(selected.remoteControlChanged, true);
    assert.equal(selected.agentNativeChanged, false);
    assert.equal(selected.agentLegacyChanged, false);
    assert.equal(selected.rustCoreChanged, false);
  }
  const manifest = JSON.parse(await readFile(new URL('../apps/remote-control-mcp-worker/package.json', import.meta.url), 'utf8'));
  assert.equal(manifest.dependencies['@mcp-workers/ui'], 'workspace:*');
  assert.match(manifest.scripts.check, /pnpm --filter @mcp-workers\/ui check/);
  const workflow = JSON.parse(await readFile(new URL('../apps/workflow-mcp-worker/package.json', import.meta.url), 'utf8'));
  assert.equal(workflow.dependencies['@mcp-workers/ui'], 'workspace:*');
  assert.match(workflow.scripts.check, /pnpm --filter @mcp-workers\/ui check/);
});


test('the preceding main receipt must be unique, exact, and currently successful', () => {
  const sha = 'a'.repeat(40), repository = 'lirtual/mcp-workers';
  const run = {id:123,head_sha:sha, head_branch:'main', event:'push', path:'.github/workflows/ci.yml',
    repository:{full_name:repository}, status:'completed', conclusion:'success', run_attempt:1};
  const response = {total_count:1, workflow_runs:[run]};
  assert.equal(successfulPrecedingRun(response, sha, repository), true);
  for (const patch of [{status:'in_progress'}, {status:'queued'}, {conclusion:'cancelled'},
    {conclusion:'failure'}, {head_sha:'b'.repeat(40)}, {head_branch:'topic'}, {event:'pull_request'},
    {path:'.github/workflows/release.yml'}, {repository:{full_name:'other/repo'}}, {run_attempt:null}]) {
    assert.equal(successfulPrecedingRun({...response,workflow_runs:[{...run,...patch}]},sha,repository),false);
  }
  for (const value of [null,{}, {total_count:2,workflow_runs:[run]}, {total_count:0,workflow_runs:[]},
    {total_count:2,workflow_runs:[run,{...run,conclusion:'failure'}]}]) {
    assert.equal(successfulPrecedingRun(value,sha,repository),false);
  }
  assert.equal(successfulPrecedingRun({...response,workflow_runs:[{...run,run_attempt:2}]},sha,repository),true);
});

test('unknown main predecessor validates all native paths; selected Worker release does not', () => {
  const main = {EVENT_NAME:'push',MANUAL_REF:'refs/heads/main',BEFORE_SHA:'unavailable'};
  for (const trusted of [()=>false,()=>{throw Error('API unavailable')}]) {
    const selection = stageSelection(main,trusted);
    assert.deepEqual(selection.apps,APPLICATIONS);
    assert.equal(selection.portalAuthChanged,true);
    assert.equal(selection.databaseChanged,true);
    for(const key of ['rustCoreChanged','rustCoreFull','nativeCandidateRequired','legacyCandidateRequired']) assert.equal(selection[key],true,key);
  }
  const manual = stageSelection({EVENT_NAME:'workflow_dispatch',MANUAL_REF:'refs/heads/main',REUSABLE_WORKER:'remote-control-mcp-worker'},()=>{throw Error('must not query')});
  assert.deepEqual(manual.apps,['remote-control-mcp-worker']);
  for(const key of ['rustCoreChanged','rustCoreFull','nativeCandidateRequired','legacyCandidateRequired']) assert.equal(manual[key],false,key);
});

test('Transcript source selects only Transcript and is a valid manual release target', () => {
  assert.deepEqual(selectAffectedApps(['apps/transcript-mcp-worker/src/index.ts']), ['transcript-mcp-worker']);
  assert.ok(RELEASE_WORKERS.includes('transcript-mcp-worker'));
});

test('main CI uses the current exact receipt, applies the real Git diff, and falls back safely', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'main-ci-scope-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const git = (...args) => {
    const r = spawnSync('git', ['-C', dir, ...args], { encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    return r.stdout.trim();
  };
  const write = async (path, text) => {
    await mkdir(join(dir, path, '..'), { recursive: true });
    await writeFile(join(dir, path), text);
  };
  const commit = label => {
    git('add', '-A');
    git('-c', 'user.name=CI fixture', '-c', 'user.email=ci@example.test', 'commit', '-qm', label);
    return git('rev-parse', 'HEAD');
  };
  git('init', '-qb', 'main');
  await write('.git/info/exclude', '/bin/\n/outputs\n/queried\n');
  await write('.github/workflows/ci.yml', 'scope contract\n');
  await write('scripts/select-affected-apps.mjs', 'scope contract\n');
  const transcript = 'apps/transcript-mcp-worker/src/index.ts';
  await write(transcript, 'baseline\n');
  const base = commit('baseline');
  const bin = join(dir, 'bin');
  await mkdir(bin);
  await writeFile(join(bin, 'gh'), `#!/bin/sh
case "$4" in
  */attempts/2/jobs) printf '%s' "$CI_FIXTURE_JOBS" ;;
  */actions/workflows/ci.yml/runs)
    if test -e "$CI_FIXTURE_MARKER"; then
      printf '%s' "$CI_FIXTURE_LATEST"
    else
      touch "$CI_FIXTURE_MARKER"
      printf '%s' "$CI_FIXTURE_RUN"
    fi ;;
  *) exit 1 ;;
esac
`, { mode: 0o755 });
  const repository = 'lirtual/mcp-workers';
  const main = async (head, options = {}) => {
    const prev = options.prev ?? base;
    const run = { id: 45, head_sha: prev, head_branch: 'main', event: 'push',
      path: '.github/workflows/ci.yml', repository: { full_name: repository },
      status: 'completed', conclusion: 'success', run_attempt: 2, ...options.run };
    const runs = JSON.stringify({ total_count: options.total ?? 1, workflow_runs: [run] });
    const gate = { name: 'Required checks gate', status: 'completed', conclusion: 'success',
      head_sha: prev, ...options.gate };
    const output = join(dir, 'outputs');
    const marker = join(dir, 'queried');
    await rm(marker, { force: true });
    await writeFile(output, '');
    const r = spawnSync(process.execPath, [fileURLToPath(new URL('./select-affected-apps.mjs', import.meta.url))], {
      cwd: dir, encoding: 'utf8', env: { PATH: bin + ':' + process.env.PATH, EVENT_NAME: 'push',
        MANUAL_REF: 'refs/heads/main', GITHUB_SHA: head, BEFORE_SHA: prev, GITHUB_REPOSITORY: repository,
        GITHUB_OUTPUT: output, CI_FIXTURE_RUN: runs, CI_FIXTURE_MARKER: marker,
        CI_FIXTURE_LATEST: options.restarted ? JSON.stringify({ total_count: 1, workflow_runs: [{...run, run_attempt: 3}] }) : runs,
        CI_FIXTURE_JOBS: options.badJobs ? '{' : JSON.stringify({ total_count: options.jobCount ?? 1, jobs: [gate] }),
      },
    });
    assert.equal(r.status, 0, r.stderr);
    return Object.fromEntries((await readFile(output, 'utf8')).trimEnd().split('\n').map(line => line.split('=')));
  };
  await write(transcript, 'transcript change\n');
  const local = commit('transcript only');
  assert.deepEqual(await main(local), {
    apps: 'transcript-mcp-worker', database_changed: 'false', portal_auth_changed: 'false',
    remote_control_changed: 'false', rust_core_changed: 'false', native_candidate_required: 'false',
    legacy_candidate_required: 'false', rust_core_full: 'false',
  });
  const fallbacks = [{ run: {status: 'in_progress'} }, { run: {conclusion: 'failure'} },
    { run: {conclusion: 'cancelled'} }, { total: 2 }, { gate: {conclusion: 'skipped'} },
    { gate: {head_sha: '0'.repeat(40)} }, { jobCount: 2 }, { badJobs: true },
    { restarted: true }, { prev: '1'.repeat(40) }];
  for (const options of fallbacks) {
    const result = await main(local, options);
    assert.equal(result.apps, APPLICATIONS.join(' '), JSON.stringify(options));
    for (const key of ['database_changed', 'portal_auth_changed', 'native_candidate_required'])
      assert.equal(result[key], 'true', key);
  }
  const db = 'apps/database-mcp-worker/src/index.ts';
  await mkdir(join(dir, db, '..'), {recursive: true});
  await rename(join(dir, transcript), join(dir, db));
  const moved = commit('move file');
  const renameScope = await main(moved, {prev: local});
  assert.equal(renameScope.apps, 'database-mcp-worker transcript-mcp-worker');
  assert.equal(renameScope.database_changed, 'true');

  await write('packages/ui/src/index.ts', 'updated UI\n');
  const ui = commit('shared UI');
  const uiScope = await main(ui, {prev: moved});
  assert.equal(uiScope.apps, 'configuration-worker remote-control-mcp-worker workflow-mcp-worker');
  assert.equal(uiScope.native_candidate_required, 'false');

  await write('apps/workflow-mcp-worker/src/session-device-admission.ts', 'changed service\n');
  const service = commit('workflow service');
  assert.equal((await main(service, {prev: ui})).apps, 'remote-control-mcp-worker workflow-mcp-worker');

  await write('packages/portal-auth/src/index.ts', 'shared auth\n');
  const auth = commit('shared auth');
  assert.equal((await main(auth, {prev: service})).portal_auth_changed, 'true');

  await write('pnpm-lock.yaml', 'changed lockfile\n');
  const lock = commit('lockfile');
  assert.equal((await main(lock, {prev: auth})).apps, APPLICATIONS.join(' '));

  await write('.github/workflows/ci.yml', 'changed contract\n');
  const contract = commit('new scope contract');
  assert.equal((await main(contract, {prev: lock})).apps, APPLICATIONS.join(' '));
  git('switch', '-qc', 'unrelated', base);
  await write('unrelated.txt', 'unrelated\n');
  const unrelated = commit('non-ancestor');
  assert.equal((await main(local, {prev: unrelated})).apps, APPLICATIONS.join(' '));
});

test('Configuration source selects its transitional Workflow consumer; independent release selects only Configuration',()=>{
  assert.deepEqual(selectAffectedApps(['apps/configuration-worker/src/configuration.ts']),['configuration-worker','workflow-mcp-worker']);
  for(const name of ['http-action.ts','configuration-read.ts','configuration.ts'])
    assert.deepEqual(selectAffectedApps(['apps/workflow-mcp-worker/src/'+name]),['configuration-worker','workflow-mcp-worker']);
  assert.deepEqual(selectionForEvent({EVENT_NAME:'workflow_dispatch',MANUAL_WORKER:'configuration-worker',MANUAL_REF:'refs/heads/main'}).selected,['configuration-worker']);
});
