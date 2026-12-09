import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { selectionDetails, selectionForEvent, stageSelection } from '../../../../scripts/select-affected-apps.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const read = (name) => readFileSync(path.join(root, name), 'utf8');

test('five native candidate jobs are scheduled only by applicable main validation and do not publish', () => {
  const ci = read('.github/workflows/ci.yml');
  const candidates = read('.github/workflows/agent-native-candidates.yml');
  const release = read('.github/workflows/release.yml');

  assert.match(ci, /native_candidate_required: \$\{\{ steps\.scope\.outputs\.native_candidate_required \}\}/);
  assert.match(ci, /needs: scope\n    if: needs\.scope\.outputs\.native_candidate_required == 'true'\n    uses: \.\/\.github\/workflows\/agent-native-candidates\.yml\n    with:\n      candidate_tag: \$\{\{ needs\.scope\.outputs\.agent_candidate_tag \}\}/);
  assert.ok(ci.includes("if: steps.scope.outputs.native_candidate_required == 'true'"));
  assert.ok(ci.includes('gh api "repos/$GITHUB_REPOSITORY/releases/latest"'));
  assert.ok(ci.includes('next-candidate-tag'));
  assert.ok(candidates.includes("github.event_name == 'push' && github.workflow_ref == 'lirtual/mcp-workers/.github/workflows/ci.yml@refs/heads/main'"));
  assert.ok(candidates.includes("github.event_name == 'workflow_dispatch' && github.workflow_ref == 'lirtual/mcp-workers/.github/workflows/agent-native-candidates.yml@refs/heads/main'"));
  assert.ok(candidates.includes("RCA_SAVE_CANDIDATE: ${{ github.ref == 'refs/heads/main' &&"));
  assert.ok(candidates.includes('cp -- "$RCA_TEST_TEMP/package/$asset" "$output/$asset"'));
  assert.ok(candidates.includes("Copy-Item -LiteralPath $testedArchive -Destination $zip"));
  assert.doesNotMatch(ci, /\bgh release create\b/);
  assert.doesNotMatch(release, /\bgh release create\b|agent-native-candidates|release-pins/);
  assert.doesNotMatch(candidates, /^  push:/m);
  // Explicit Agent test entrypoints must exist after runtime/test retirement.
  for (const line of candidates.split('\n').filter(line => line.includes('node --experimental-strip-types --test tests/'))) {
    for (const file of line.trim().split(/\s+/).filter(part => part.startsWith('tests/'))) {
      assert.ok(existsSync(path.join(root, 'apps/remote-control-mcp-worker/agent', file)), `missing candidate test: ${file}`);
    }
  }

  assert.match(candidates, /node .*build-agent-release[.]mjs/);
  assert.match(candidates, /linux-systemd-upgrade-recovery[.]integration[.]mjs/);
  assert.doesNotMatch(candidates, /\bgh release (?:create|edit|upload|delete)\b|wrangler deploy|uses: \.\/\.github\/workflows\/release\.yml|release-pins/);
  assert.match(candidates, /^  workflow_dispatch:$/m);
  assert.match(candidates, /if: github.event_name == 'workflow_dispatch' && github.ref != 'refs\/heads\/main'/);
  // New manual candidates use the intended stable tag only; old releases remain historical.
  assert.doesNotMatch(candidates, /rust-candidate/);
  assert.ok(candidates.includes('name: ${{ inputs.candidate_tag }}-windows-x64'));
  assert.ok(candidates.includes('name: ${{ inputs.candidate_tag }}-${{ matrix.runner }}'));
  assert.ok(candidates.includes('cp -- "$output/$asset" "$output/SHA256SUMS.txt" "release-candidate/$RCA_TEST_TARGET/"'));
  assert.ok(!candidates.includes('name: ${{ inputs.candidate_tag }}-${{ matrix.os }}'));
  const linuxReview=candidates.slice(candidates.indexOf('  linux-systemd-upgrade-recovery:'),candidates.indexOf('  macos-native-candidate:'));
  assert.match(linuxReview,/--artifact-profile rust-native-only-v1/);
  const macosReview=candidates.slice(candidates.indexOf('  macos-native-candidate:'),candidates.indexOf('  windows-native-package:'));
  assert.match(macosReview,/--artifact-profile rust-native-only-v1/);
  assert.match(macosReview,/--rust-agent-bin/);
  assert.ok(macosReview.includes('name: ${{ inputs.candidate_tag }}-${{ matrix.target }}'));
  const core=read('.github/workflows/agent-core-checks.yml');
  assert.doesNotMatch(core,/cargo build --locked --release|build-agent-release[.]mjs|macos-native-local-lifecycle[.]integration[.]mjs/);
  assert.match(core,/--test darwin_supervisor --test native_process --test native_process_wss --test native_file_wss --test cli_managed -- --ignored/);

  // ARM still runs all native Rust core checks; they are part of the actual
  // ARM package job and block its success, with one less scarce macOS runner.
  assert.doesNotMatch(core, /"macos-15","macos-15-intel"/);
  assert.match(core, /"macos-15-intel"/);
  assert.match(macosReview, /name: Compile and lint Rust core on native macOS ARM\n\s+if: matrix\.arch == 'arm64'/);
  assert.match(macosReview, /cargo clippy --locked --all-targets -- -D warnings/);
  assert.match(macosReview, /name: Run Unix Rust core tests on native macOS ARM\n\s+if: matrix\.arch == 'arm64'/);
  assert.match(macosReview, /cargo test --locked --all-targets -- --nocapture/);
  assert.match(macosReview, /name: Verify Darwin owned-group and signed managed WSS on native ARM\n\s+if: matrix\.arch == 'arm64'/);
  assert.match(macosReview, /--test darwin_supervisor --test native_process --test native_process_wss --test native_file_wss --test cli_managed -- --ignored/);

  const macJob=macosReview;
  assert.equal((macJob.match(/cargo build --locked --release/g)||[]).length,1);
  assert.equal((macJob.match(/cc -std=c11/g)||[]).length,1);
  for (const marker of ['Interactive menu requires a local terminal','pty.openpty()', 'doctor.findings', 'macos-native-local-lifecycle.integration.mjs','cmp "$temp_dir/first/$asset" "$temp_dir/second/$asset"']) {
    assert.ok(macJob.includes(marker), marker);
  }
  assert.equal(selectionDetails(['apps/remote-control-mcp-worker/agent/native-rust/src/lib.rs']).agentNativeChanged,true);

  assert.doesNotMatch(macosReview,/--node-bin|node_archive_sha256|node-v24[.]21[.]0/);
  assert.doesNotMatch(macosReview,/macos-packaged-runtime-smoke|macos-local[.]test[.]mjs|macos-remote-upgrade[.]test[.]mjs/);
  assert.doesNotMatch(macosReview,/macos-local[.]sh install/);
  const windowsReview=candidates.slice(candidates.indexOf('  windows-native-package:'));
  assert.match(windowsReview,/--artifact-profile rust-native-only-v1/);
  assert.doesNotMatch(windowsReview,/\$nativeOnly = \$tag/);
  assert.doesNotMatch(candidates,/candidate-rust-version\.zip|windows-rust-candidate-reopened/);
  assert.match(candidates, /WINDOWS_RUNNING_WITHOUT_SIGNED_WSS_REJECTED/);
  for (const job of [linuxReview, macosReview, windowsReview]) {
    assert.equal((job.match(/uses: actions\/upload-artifact@/g)||[]).length, 1);
    assert.match(job, /if: env.RCA_SAVE_CANDIDATE == 'true'\n\s+uses: actions\/upload-artifact@/);
  }


  for (const marker of [
    'ubuntu-24.04',
    'ubuntu-24.04-arm',
    'windows-2025',
    'macos-15',
    'macos-15-intel',
    'linux-x64-glibc',
    'linux-arm64-glibc',
    'windows-x64',
    'darwin-arm64',
    'darwin-x64',
    'validate-local-archive.py',
    'build-agent-release.mjs',
    'build-windows-release.mjs',
    'darwin-session-supervisor',
  ]) {
    assert.ok(candidates.includes(marker), marker);
  }

  const agent = selectionDetails(['apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs']);
  assert.equal(agent.agentNativeChanged, true);
  assert.deepEqual(agent.apps, ['remote-control-mcp-worker']);

  const workerOnly = selectionDetails(['apps/remote-control-mcp-worker/src/worker.ts']);
  assert.equal(workerOnly.agentNativeChanged, false);
  assert.equal(workerOnly.remoteControlChanged, true);

  const candidateWorkflow = selectionDetails(['.github/workflows/agent-native-candidates.yml']);
  assert.equal(candidateWorkflow.agentNativeChanged, true);
  assert.deepEqual(candidateWorkflow.apps, ['remote-control-mcp-worker']);

  const publishWorkflow = selectionDetails(['.github/workflows/agent-release.yml']);
  assert.equal(publishWorkflow.agentNativeChanged, true);
  assert.deepEqual(publishWorkflow.apps, ['remote-control-mcp-worker']);

  const placeholder = selectionForEvent({
    EVENT_NAME: 'push',
    MANUAL_REF: 'refs/heads/main',
    BEFORE_SHA: 'abc',
  });
  assert.equal(placeholder.fullNative, true);
  assert.ok(placeholder.selected.includes('ssh-mcp-worker'));

  const history = temporaryPushHistory();
  const previous = process.cwd();
  try {
    process.chdir(history.dir);
    const workerOnlyPush = selectionForEvent({
      EVENT_NAME: 'push',
      MANUAL_REF: 'refs/heads/main',
      BEFORE_SHA: history.base,
      GITHUB_SHA: history.worker,
    }, () => true);
    assert.deepEqual(workerOnlyPush.changedFiles, ['apps/remote-control-mcp-worker/src/worker.ts']);
    assert.equal(selectionDetails(workerOnlyPush.changedFiles).agentNativeChanged, false);
    assert.deepEqual(workerOnlyPush.selected, ['remote-control-mcp-worker', 'workflow-mcp-worker']);

    const agentPush = selectionForEvent({
      EVENT_NAME: 'push',
      MANUAL_REF: 'refs/heads/main',
      BEFORE_SHA: history.worker,
      GITHUB_SHA: history.agent,
    }, () => true);
    assert.deepEqual(agentPush.changedFiles, ['apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs']);
    assert.equal(selectionDetails(agentPush.changedFiles).agentNativeChanged, true);
    const pr = stageSelection({EVENT_NAME:'pull_request',PR_BASE_SHA:history.worker,GITHUB_SHA:history.agent});
    assert.equal(pr.rustCoreChanged,true);
    assert.equal(pr.rustCoreFull,false);
    assert.equal(pr.nativeCandidateRequired,false);
    assert.equal(pr.legacyCandidateRequired,false);
    const main = stageSelection({EVENT_NAME:'push',MANUAL_REF:'refs/heads/main',BEFORE_SHA:history.worker,GITHUB_SHA:history.agent},()=>true);
    assert.equal(main.rustCoreFull,true);
    assert.equal(main.nativeCandidateRequired,true);
    assert.equal(main.legacyCandidateRequired,true);
    const ordinary = stageSelection({EVENT_NAME:'push',MANUAL_REF:'refs/heads/main',BEFORE_SHA:history.base,GITHUB_SHA:history.worker},()=>true);
    assert.equal(ordinary.rustCoreChanged,false);
    assert.equal(ordinary.nativeCandidateRequired,false);
    const git = args => execFileSync('git',args,{cwd:history.dir,env:{...process.env,GIT_AUTHOR_NAME:'test',GIT_AUTHOR_EMAIL:'test@example.com',GIT_COMMITTER_NAME:'test',GIT_COMMITTER_EMAIL:'test@example.com'}}).toString().trim();
    git(['mv','apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs','renamed']);
    git(['commit','-qm','rename']);
    const renamed=git(['rev-parse','HEAD']);
    const move=stageSelection({EVENT_NAME:'push',MANUAL_REF:'refs/heads/main',BEFORE_SHA:history.agent,GITHUB_SHA:renamed},()=>true);
    assert.equal(move.nativeCandidateRequired,true);
    assert.ok(move.changedFiles.includes('renamed'));
    assert.ok(move.changedFiles.includes('apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs'));
    const missing=stageSelection({EVENT_NAME:'push',MANUAL_REF:'refs/heads/main',BEFORE_SHA:'b'.repeat(40),GITHUB_SHA:renamed},()=>true);
    assert.equal(missing.fullNative,true);

  } finally {
    process.chdir(previous);
    rmSync(history.dir, { recursive: true, force: true });
  }
});


test('Legacy candidate is isolated from the Standard release gate and built on shared source changes', () => {
  const ci = read('.github/workflows/ci.yml');
  const standard = read('.github/workflows/agent-native-candidates.yml');
  const legacy = read('.github/workflows/agent-legacy-candidate.yml');
  const release = read('.github/workflows/agent-release.yml');
  assert.doesNotMatch(standard, /linux-legacy-candidate|linux-x64-legacy-glibc/);
  assert.doesNotMatch(release, /agent-legacy-candidate|linux-x64-legacy-glibc/);
  assert.match(ci, /agent-legacy-candidate:\n[^\n]*\n    needs: scope\n    if: needs\.scope\.outputs\.legacy_candidate_required == 'true'\n    uses: \.\/\.github\/workflows\/agent-legacy-candidate\.yml/);
  assert.match(legacy, /if: github.event_name == 'workflow_dispatch' && github.ref != 'refs\/heads\/main'/);
  assert.match(legacy, /if: github.event_name == 'workflow_dispatch'\n\s+uses: actions\/upload-artifact@/);
  assert.match(legacy, /name: \$\{\{ inputs\.candidate_tag \}\}-linux-x64-legacy-glibc/);
  assert.match(legacy, /source-commit\.txt/);
  assert.doesNotMatch(legacy, /gh release (?:create|edit|upload|delete)|contents: write|wrangler deploy/);
  const own = selectionDetails(['.github/workflows/agent-legacy-candidate.yml']);
  assert.equal(own.agentNativeChanged, false);
  assert.equal(own.agentLegacyChanged, true);
  assert.deepEqual(own.apps, ['remote-control-mcp-worker']);
  assert.equal(selectionDetails(['apps/remote-control-mcp-worker/agent/native-rust/src/lib.rs']).agentLegacyChanged, true);
  assert.equal(selectionDetails(['apps/remote-control-mcp-worker/agent/scripts/session-supervisor.c']).agentLegacyChanged, true);
  assert.equal(selectionDetails(['apps/remote-control-mcp-worker/src/worker.ts']).agentLegacyChanged, false);
});

function temporaryPushHistory() {
  const dir = mkdtempSync(path.join(tmpdir(), 'rca-native-schedule-'));
  const git = (args) => execFileSync('git', args, {
    cwd: dir,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'rca-test',
      GIT_AUTHOR_EMAIL: 'rca-test@example.com',
      GIT_COMMITTER_NAME: 'rca-test',
      GIT_COMMITTER_EMAIL: 'rca-test@example.com',
    },
  });
  git(['init', '-q']);
  writeFileSync(path.join(dir, 'README'), 'base\n');
  git(['add', 'README']);
  git(['commit', '-q', '-m', 'base']);
  const base = git(['rev-parse', 'HEAD']).toString().trim();
  mkdirSync(path.join(dir, 'apps/remote-control-mcp-worker/src'), { recursive: true });
  writeFileSync(path.join(dir, 'apps/remote-control-mcp-worker/src/worker.ts'), 'export {}\n');
  git(['add', 'apps/remote-control-mcp-worker/src/worker.ts']);
  git(['commit', '-q', '-m', 'worker']);
  const worker = git(['rev-parse', 'HEAD']).toString().trim();
  mkdirSync(path.join(dir, 'apps/remote-control-mcp-worker/agent/scripts'), { recursive: true });
  writeFileSync(path.join(dir, 'apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs'), 'export {}\n');
  git(['add', 'apps/remote-control-mcp-worker/agent/scripts/build-session-supervisor.mjs']);
  git(['commit', '-q', '-m', 'agent']);
  const agent = git(['rev-parse', 'HEAD']).toString().trim();
  return { dir, base, worker, agent };
}


test('manual candidates reuse the core with the correct platform scope', () => {
  for(const [file,full] of [['agent-native-candidates.yml','true'],['agent-legacy-candidate.yml','false']]) {
    const workflow=read('.github/workflows/'+file);
    assert.ok(workflow.includes("if: github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main'\n    uses: ./.github/workflows/agent-core-checks.yml\n    with:\n      full: "+full));
  }
});

test('main scope checks the real ancestry and exact predecessor API before narrowing', () => {
  const history=temporaryPushHistory();
  const previous=process.cwd();
  try {
    process.chdir(history.dir);
    const bin=path.join(history.dir,'bin');
    mkdirSync(bin);
    const repo='lirtual/mcp-workers';
    const response={total_count:1,workflow_runs:[{id:123,head_sha:history.base,head_branch:'main',event:'push',
      path:'.github/workflows/ci.yml',repository:{full_name:repo},status:'completed',conclusion:'success',run_attempt:1}]};
    const receipt={total_count:1,jobs:[{name:'Required checks gate',head_sha:history.base,
      status:'completed',conclusion:'success'}]};
    writeFileSync(path.join(bin,'gh'), `#!/bin/sh
[ "$1" = api ] && [ "$2" = --method ] && [ "$3" = GET ] && [ "$FAIL_QUERY" != 1 ] || exit 2
case "$4" in
  repos/lirtual/mcp-workers/actions/workflows/ci.yml/runs)
    [ "$5" = -f ] && [ "$6" = branch=main ] && [ "$7" = -f ] && [ "$8" = event=push ] &&
      [ "$9" = -f ] && [ "\${10}" = "head_sha=$BEFORE_SHA" ] || exit 2
    printf '%s' "$FIXTURE" ;;
  repos/lirtual/mcp-workers/actions/runs/123/attempts/1/jobs) printf '%s' "$GATE_RECEIPT" ;;
  *) exit 2 ;;
esac
`,{mode:0o700});
    const env={...process.env,PATH:bin+path.delimiter+process.env.PATH,GITHUB_REPOSITORY:repo,EVENT_NAME:'push',
      MANUAL_REF:'refs/heads/main',BEFORE_SHA:history.base,GITHUB_SHA:history.worker,FIXTURE:JSON.stringify(response),GATE_RECEIPT:JSON.stringify(receipt)};
    const valid=stageSelection(env);
    assert.equal(valid.fullNative,false);
    assert.equal(valid.nativeCandidateRequired,false);
    for(const patch of [{FAIL_QUERY:'1'}, {BEFORE_SHA:'0'.repeat(40)},
      {BEFORE_SHA:history.agent}, {BEFORE_SHA:'b'.repeat(40)},
      {FIXTURE:JSON.stringify({...response,workflow_runs:[{...response.workflow_runs[0],conclusion:'failure'}]})}]) {
      const invalid=stageSelection({...env,...patch});
      assert.equal(invalid.fullNative,true,JSON.stringify(patch));
      assert.equal(invalid.rustCoreFull,true);
      assert.equal(invalid.nativeCandidateRequired,true);
    }
  } finally {
    process.chdir(previous);
    rmSync(history.dir,{recursive:true,force:true});
  }
});


test('automatic and manual Standard retain the actual lifecycle-tested archive without repackaging', () => {
  const workflow=read('.github/workflows/agent-native-candidates.yml');
  const linux=workflow.slice(workflow.indexOf('  linux-systemd-upgrade-recovery:'),workflow.indexOf('  macos-native-candidate:'));
  const mac=workflow.slice(workflow.indexOf('  macos-native-candidate:'),workflow.indexOf('  windows-native-package:'));
  const win=workflow.slice(workflow.indexOf('  windows-native-package:'));
  assert.ok(workflow.includes('RCA_TEST_TARGET_VERSION: ${{ inputs.candidate_tag }}'));
  assert.doesNotMatch(workflow,/v0[.]1[.]61/);
  assert.doesNotMatch(mac,/GITHUB_EVENT_NAME/);
  assert.ok(mac.includes('RCA_MACOS_NATIVE_CANDIDATE_ARCHIVE="$archive"'));
  assert.ok(mac.includes('node --test "$source_root/tests/macos-native-local-lifecycle.integration.mjs"'));
  assert.equal((linux.match(/build-agent-release[.]mjs/g)||[]).length,1);
  assert.equal((win.match(/build-windows-release[.]mjs/g)||[]).length,1);
  assert.ok(linux.indexOf('linux-systemd-upgrade-recovery.integration.mjs')<linux.indexOf('name: Verify and retain lifecycle-tested Linux archive'));
  assert.ok(linux.includes('sha256sum -c "$RCA_TEST_TEMP/lifecycle-archive.sha256"'));
  assert.ok(win.includes('Lifecycle-tested Windows archive changed'));
  assert.ok(win.includes('Retained Windows archive differs from lifecycle-tested bytes'));
  assert.ok(mac.includes('= "$lifecycle_digest"'));
  assert.ok(read('.github/workflows/agent-release.yml').includes('steps:[.steps[]|{name,status,conclusion}]'));
});
