import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { RELEASE_MANIFEST_NAME, renderAgentReleaseManifest } from './agent-release-manifest.mjs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

// Stable tags only. Installers reject a prerelease suffix, and this workflow publishes prerelease=false.
const TAG = /^v0\.[1-9][0-9]*\.[0-9]+$/;
const SHA = /^[a-f0-9]{40}$/;
const DIGEST = /^[a-f0-9]{64}$/;
const CANDIDATE_WORKFLOW = '.github/workflows/agent-native-candidates.yml';
const CI_WORKFLOW = '.github/workflows/ci.yml';
const TARGETS = [
  { target: 'linux-x64-glibc', artifact: 'ubuntu-24.04', extension: '.tar.gz', kind: 'linux' },
  { target: 'linux-arm64-glibc', artifact: 'ubuntu-24.04-arm', extension: '.tar.gz', kind: 'linux' },
  { target: 'windows-x64', artifact: 'windows-x64', extension: '.zip', kind: 'windows' },
  { target: 'darwin-arm64', artifact: 'darwin-arm64', extension: '.tar.gz', kind: 'darwin' },
  { target: 'darwin-x64', artifact: 'darwin-x64', extension: '.tar.gz', kind: 'darwin' },
];

function fail(message) {
  throw new Error(message);
}

export function nextCandidateTag(latest) {
  const match = /^v0\.([1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(latest?.tag_name ?? '');
  if (!match || latest.draft !== false || latest.prerelease !== false || latest.immutable !== true) {
    fail('official immutable stable Latest is unavailable');
  }
  const patch = Number(match[2]);
  if (!Number.isSafeInteger(patch) || !Number.isSafeInteger(patch + 1)) fail('invalid Latest patch');
  return 'v0.' + match[1] + '.' + (patch + 1);
}

function absent(value) {
  return value == null;
}

function bundleMatches(spec, bundle, input) {
  if (!bundle
    || bundle.name !== 'remote-control-agent'
    || bundle.version !== input.releaseTag
    || bundle.target !== spec.target
    || bundle.artifact_schema !== 1
    || bundle.device_protocol !== 2
    || !absent(bundle.upgrade_protocol)) return false;
  // One complete same-source five-target Release; every platform is Rust-only.
  if (spec.kind === 'darwin') {
    return bundle.receipt_schema === 1
      && bundle.agent_runtime === 'rust-standard-darwin-v1'
      && bundle.artifact_profile === 'rust-native-only-v1'
      && bundle.runtime_profile === 'standard-darwin-rust-runtime-v1'
      && absent(bundle.node)
      && absent(bundle.browser_runtime)
      && Array.isArray(bundle.modules)
      && bundle.modules.length === 0
      && absent(bundle.session_runtime)
      && bundle.candidate_profile === 'darwin-permanent-local-v1'
      && bundle.native_supervisor === 'darwin-owned-group-v1'
      && absent(bundle.upgrade_profile)
      && bundle.source_commit === input.sourceSha;
  }
  if (bundle.upgrade_profile !== 'paired-full-v1'
    || bundle.artifact_profile !== 'rust-native-only-v1'
    || !absent(bundle.node)
    || !absent(bundle.browser_runtime)
    || !Array.isArray(bundle.modules)
    || bundle.modules.length !== 0) return false;
  if (spec.kind === 'linux') {
    return bundle.receipt_schema === 1
      && bundle.agent_runtime === 'rust-standard-linux-v1'
      && bundle.candidate_profile === 'standard-linux-rust-runtime-v1'
      && absent(bundle.native_supervisor)
      && (spec.target === 'linux-x64-glibc'
        ? bundle.session_runtime === 'rust-session-v1'
        : absent(bundle.session_runtime));
  }
  return bundle.agent_runtime === 'rust-standard-windows-v1'
    && bundle.runtime_profile === 'standard-windows-rust-runtime-v1'
    && bundle.preview === true
    && bundle.session_runtime === 'rust-session-v1';
}

// Require the complete current same-run validation contract, not only a
// workflow conclusion that could belong to the historical package-only entry.
function requireCandidateChecks(run, receipt, manual) {
  const corePrefix = manual ? 'Manual candidate Rust core / ' : 'Native Rust core / ';
  const packagePrefix = manual ? '' : 'Five-platform native candidates / ';
  const required = [
    ...['ubuntu-24.04', 'ubuntu-24.04-arm', 'macos-15-intel', 'windows-2025']
      .map(os => corePrefix + 'RCA Rust core checks / ' + os),
    ...['Native Agent / ubuntu-24.04', 'Native Agent / ubuntu-24.04-arm',
      'Real systemd Linux upgrade / linux-x64-glibc',
      'Real systemd Linux upgrade / linux-arm64-glibc',
      'Native macOS package / arm64', 'Native macOS package / x64',
      'Native Windows package and lifecycle / x64'].map(name => packagePrefix + name),
    ...(manual ? [] : ['Required checks gate']),
  ];
  const jobs = receipt?.jobs;
  if (!Number.isSafeInteger(run.id) || run.id < 1 || !Number.isSafeInteger(run.run_attempt)
      || run.run_attempt < 1 || !Array.isArray(jobs) || receipt.total_count !== jobs.length
      || jobs.length > 100) fail('incomplete candidate validation receipt');
  for (const name of required) {
    const matches = jobs.filter(job => job.name === name);
    if (matches.length !== 1 || matches[0].run_id !== run.id
        || matches[0].run_attempt !== run.run_attempt || matches[0].status !== 'completed'
        || matches[0].conclusion !== 'success') fail('incomplete candidate validation receipt: ' + name);
    // Job success alone cannot establish that a conditional lifecycle step ran.
    const steps = name.startsWith(packagePrefix + 'Real systemd Linux upgrade / ') ? [
      'Verify actual Node-free Linux archive without development tools',
      'Kill installer after candidate activation and verify real systemd recovery',
      'Verify and retain lifecycle-tested Linux archive',
      'Save reviewed native candidate for manual Release promotion',
    ] : name.startsWith(packagePrefix + 'Native macOS package / ') ? [
      ...(name === packagePrefix + 'Native macOS package / arm64' ? [
        'Compile and lint Rust core on native macOS ARM',
        'Run Unix Rust core tests on native macOS ARM',
        'Verify Darwin owned-group and signed managed WSS on native ARM',
      ] : []),
      'Build, inspect and verify macOS package lifecycle',
      'Save unpublished macOS candidate for owner-native E2E',
    ] : name === packagePrefix + 'Native Windows package and lifecycle / x64' ? [
      'Build native Windows Rust archive (never publish)',
      'Register and remove user-logon task with synthetic identity (no cloud calls)',
      'Uninstall inactive native version without deleting identity or logs',
      'Public Windows install.ps1 offline first-install and repeat fail closed without TTY',
      'Verify and retain lifecycle-tested Windows archive',
      'Save unpublished Windows candidate for independent review',
    ] : [];
    for (const step of steps) {
      const observed = Array.isArray(matches[0].steps)
        ? matches[0].steps.filter(item => item.name === step) : [];
      if (observed.length !== 1 || observed[0].status !== 'completed'
          || observed[0].conclusion !== 'success')
        fail('incomplete candidate validation receipt: ' + name + ' / ' + step);
    }
  }
}

export function reviewAgentPublication(input) {
  if (input?.event === 'push') fail('push-triggered publication is refused');
  if (input?.event !== 'workflow_dispatch'
    || input.ref !== 'refs/heads/main'
    || input.actor !== 'lirtual') {
    fail('Agent publication requires a manual main workflow');
  }
  if (input.deployWorker === true) fail('Worker production release is not part of Agent publication');
  if (!TAG.test(input.releaseTag ?? '')) fail('unreviewed native candidate');
  if (!SHA.test(input.sourceSha ?? '')) fail('candidate source drifted');
  // GITHUB_TOKEN cannot read the admin-only immutable-releases setting (HTTP 403).
  // pendingProbe defers that proof to a non-latest published release, before make_latest.
  if (input.immutableReleases?.enabled !== true && input.immutableReleases?.pendingProbe !== true) {
    fail('immutable releases are not enabled');
  }
  if (input.existingRelease || input.existingTag) fail('existing release may not be overwritten');

  const run = input.candidateRun ?? {};
  const manual = run.event === 'workflow_dispatch' && run.path === CANDIDATE_WORKFLOW;
  const mainCI = run.event === 'push' && run.path === CI_WORKFLOW;
  if ((!manual && !mainCI)
    || run.head_branch !== 'main'
    || run.status !== 'completed'
    || run.conclusion !== 'success') {
    fail('unreviewed native candidate');
  }
  if (run.head_sha !== input.sourceSha) {
    fail('candidate source drifted');
  }
  if (mainCI && nextCandidateTag(input.currentLatest) !== input.releaseTag) fail('main CI candidate version is stale');
  requireCandidateChecks(run, input.candidateJobs, manual);

  const candidates = Array.isArray(input.candidates) ? input.candidates : [];
  const targets = candidates.map((item) => item?.target);
  if (new Set(targets).size !== targets.length) fail('duplicate native candidate');
  if (candidates.length !== TARGETS.length) fail('incomplete native candidate');
  for (const spec of TARGETS) {
    const item = candidates.find((candidate) => candidate?.target === spec.target);
    if (!item) fail('incomplete native candidate');
    const name = `remote-control-agent-${input.releaseTag}-${spec.target}${spec.extension}`;
    const artifact = `${input.releaseTag}-${spec.artifact}`;
    if (!Number.isSafeInteger(item.size) || item.size < 1 || item.size > 180_000_000) fail('damaged native candidate');
    if (item.name !== name
      || item.artifact !== artifact
      || item.sha256 !== item.observedSha256
      || !DIGEST.test(item.sha256 ?? '')
      || !bundleMatches(spec, item.bundle, input)) {
      fail('damaged native candidate');
    }
  }
  return { ok: true };
}

/** All six assets are re-downloaded and rehashed after immutable Latest promotion. */
export function requireReadbackAfterPromotion(workflow) {
  const marker = 'Publish the draft, then require an immutable stable Latest readback';
  const step = String(workflow).slice(String(workflow).indexOf(marker));
  const mark = step.indexOf('make_latest=true');
  const latest = step.indexOf('releases/latest');
  const immutable = step.indexOf('.immutable');
  const download = step.indexOf('gh release download');
  const hash = step.indexOf('sha256sum');
  const readback = step.indexOf('agent-release-guard.mjs readback');
  if (step.indexOf(marker) !== 0 || mark < 0 || latest < 0 || immutable < 0
    || download < 0 || hash < 0 || readback < 0
    || !(mark < latest && latest < immutable && immutable < download && download < hash && hash < readback)) {
    fail('six official assets must be downloaded and rehashed after the Release is stable, latest, and immutable');
  }
  return { ok: true };
}

/** A published, non-draft release must already be immutable before it is made Latest. */
export function acceptImmutableBeforeLatest(input) {
  const release = input?.release ?? {};
  if (release.tag_name !== input?.releaseTag
    || release.draft !== false
    || release.prerelease !== false
    || release.immutable !== true) {
    fail('immutable releases are not enabled');
  }
  const latest = input.latest ?? null;
  if (latest?.tag_name === input.releaseTag && latest.immutable !== true) {
    fail('immutable releases are not enabled');
  }
  return { ok: true };
}

export function acceptAgentReleaseReadback(input) {
  const release = input?.release ?? {};
  const latest = input?.latest ?? {};
  if (!TAG.test(input?.releaseTag ?? '')) fail('Release is not an immutable stable Latest');
  if (release.tag_name !== input?.releaseTag) fail('GitHub release conflict');
  if (release.draft !== false
    || release.prerelease !== false
    || release.immutable !== true
    || latest.tag_name !== input.releaseTag
    || latest.draft !== false
    || latest.prerelease !== false
    || latest.immutable !== true) {
    fail('Release is not an immutable stable Latest');
  }
  if (input.tag?.object?.type !== 'commit' || input.tag.object.sha !== input.sourceSha) {
    fail('candidate source drifted');
  }
  const expected = Array.isArray(input.expectedAssets) ? input.expectedAssets : [];
  const downloaded = Array.isArray(input.downloaded) ? input.downloaded : [];
  const assets = Array.isArray(release.assets) ? release.assets : [];
  if (expected.length !== TARGETS.length
    || downloaded.length !== TARGETS.length + 1
    || assets.length !== TARGETS.length + 1) {
    fail('partial native Release');
  }
  for (const spec of TARGETS) {
    const name = `remote-control-agent-${input.releaseTag}-${spec.target}${spec.extension}`;
    const want = expected.find((item) => item.name === name);
    const got = assets.find((item) => item.name === name);
    const file = downloaded.find((item) => item.name === name);
    if (!want || !got || !file || got.state !== 'uploaded') fail('partial native Release');
    const digest = typeof got.digest === 'string' && got.digest.startsWith('sha256:')
      ? got.digest.slice('sha256:'.length)
      : '';
    if (want.sha256 !== file.sha256 || want.sha256 !== digest ||
        got.size !== want.size || file.size !== want.size ||
        !DIGEST.test(want.sha256 ?? '')) {
      fail('damaged native candidate');
    }
  }
  // Sixth asset: canonical five-archive manifest, independently rehashed.
  const content = renderAgentReleaseManifest(input.releaseTag, expected);
  const sha256 = createHash('sha256').update(content).digest('hex');
  const manifest = assets.find((a) => a?.name === RELEASE_MANIFEST_NAME);
  const manifestFile = downloaded.find((f) => f?.name === RELEASE_MANIFEST_NAME);
  if (input.manifest !== content || input.manifestSha256 !== sha256 ||
      !manifestFile || manifestFile.sha256 !== sha256 ||
      manifestFile.size !== Buffer.byteLength(content) ||
      !manifest || manifest.state !== 'uploaded' ||
      manifest.browser_download_url !==
        ('https://github.com/lirtual/mcp-workers/releases/download/' + input.releaseTag + '/' + RELEASE_MANIFEST_NAME) ||
      manifest.size !== Buffer.byteLength(content) ||
      manifest.digest !== 'sha256:' + sha256) {
    fail('invalid immutable Release manifest');
  }
  if (new Set(downloaded.map((a) => a?.name)).size !== TARGETS.length + 1 ||
      new Set(assets.map((a) => a?.name)).size !== TARGETS.length + 1) {
    fail('duplicate immutable Release asset');
  }
  return { ok: true };
}

function main() {
  const mode = process.argv[2];
  let input;
  try {
    input = JSON.parse(readFileSync(0, 'utf8'));
  } catch {
    process.stderr.write('Agent publication input is unreadable\n');
    process.exit(1);
  }
  try {
    if (mode === 'next-candidate-tag') process.stdout.write(nextCandidateTag(input) + '\n');
    else if (mode === 'preflight') reviewAgentPublication(input);
    else if (mode === 'probe') acceptImmutableBeforeLatest(input);
    else if (mode === 'readback') acceptAgentReleaseReadback(input);
    else {
      process.stderr.write('unknown guard mode\n');
      process.exit(2);
    }
  } catch (error) {
    process.stderr.write(`${error.message}\n`);
    process.exit(1);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
