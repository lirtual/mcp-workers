import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { renderAgentReleaseManifest, RELEASE_MANIFEST_NAME } from '../scripts/agent-release-manifest.mjs';
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  acceptAgentReleaseReadback,
  acceptImmutableBeforeLatest,
  requireReadbackAfterPromotion,
  reviewAgentPublication,
  nextCandidateTag,
} from '../scripts/agent-release-guard.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const workflows = path.join(root, '.github/workflows');
const TAG = 'v0.2.0';
const SOURCE = '0123456789abcdef0123456789abcdef01234567';
const PLATFORMS = [
  ['linux-x64-glibc', 'ubuntu-24.04', '.tar.gz', '11'],
  ['linux-arm64-glibc', 'ubuntu-24.04-arm', '.tar.gz', '22'],
  ['windows-x64', 'windows-x64', '.zip', '33'],
  ['darwin-arm64', 'darwin-arm64', '.tar.gz', '44'],
  ['darwin-x64', 'darwin-x64', '.tar.gz', '55'],
];

function bundleFor(target) {
  const bundle = {
    name: 'remote-control-agent',
    version: TAG,
    target,
    artifact_schema: 1,
    device_protocol: 2,
    upgrade_protocol: null,
  };
  if (target.startsWith('darwin-')) {
    return {
      ...bundle,
      receipt_schema: 1,
      agent_runtime: 'rust-standard-darwin-v1',
      artifact_profile: 'rust-native-only-v1',
      runtime_profile: 'standard-darwin-rust-runtime-v1',
      modules: [],
      candidate_profile: 'darwin-permanent-local-v1',
      native_supervisor: 'darwin-owned-group-v1',
      source_commit: SOURCE,
      upgrade_profile: null,
    };
  }
  const native = { ...bundle, upgrade_profile: 'paired-full-v1',
    artifact_profile: 'rust-native-only-v1', modules: [] };
  if (target === 'windows-x64') return { ...native, preview: true,
    agent_runtime: 'rust-standard-windows-v1', runtime_profile: 'standard-windows-rust-runtime-v1',
    session_runtime: 'rust-session-v1' };
  return { ...native, receipt_schema: 1, agent_runtime: 'rust-standard-linux-v1',
    candidate_profile: 'standard-linux-rust-runtime-v1',
    ...(target === 'linux-x64-glibc' ? {session_runtime:'rust-session-v1'} : {}) };
}

function candidateFor([target, artifact, extension, digestByte]) {
  const sha256 = digestByte.repeat(32);
  return {
    target,
    artifact: `${TAG}-${artifact}`,
    name: `remote-control-agent-${TAG}-${target}${extension}`,
    sha256,
    observedSha256: sha256,
    size: 2048,
    bundle: bundleFor(target),
  };
}

function candidateJobs(manual = true) {
  const core = manual ? 'Manual candidate Rust core / ' : 'Native Rust core / ';
  const pkg = manual ? '' : 'Five-platform native candidates / ';
  const names = [
    ...['ubuntu-24.04','ubuntu-24.04-arm','macos-15-intel','windows-2025'].map(os => core + 'RCA Rust core checks / ' + os),
    ...['Native Agent / ubuntu-24.04','Native Agent / ubuntu-24.04-arm',
      'Real systemd Linux upgrade / linux-x64-glibc','Real systemd Linux upgrade / linux-arm64-glibc',
      'Native macOS package / arm64','Native macOS package / x64',
      'Native Windows package and lifecycle / x64'].map(n => pkg+n),
    ...(manual ? [] : ['Required checks gate']),
  ];
  return {total_count:names.length,jobs:names.map(name=>{
    const requiredSteps = name.includes('Real systemd Linux upgrade / ') ? [
      'Verify actual Node-free Linux archive without development tools',
      'Kill installer after candidate activation and verify real systemd recovery',
      'Verify and retain lifecycle-tested Linux archive',
      'Save reviewed native candidate for manual Release promotion',
    ] : name.includes('Native macOS package / ') ? [
      ...(name.endsWith(' / arm64') ? [
        'Compile and lint Rust core on native macOS ARM',
        'Run Unix Rust core tests on native macOS ARM',
        'Verify Darwin owned-group and signed managed WSS on native ARM',
      ] : []),
      'Build, inspect and verify macOS package lifecycle',
      'Save unpublished macOS candidate for owner-native E2E',
    ] : name.includes('Native Windows package and lifecycle / ') ? [
      'Build native Windows Rust archive (never publish)',
      'Register and remove user-logon task with synthetic identity (no cloud calls)',
      'Uninstall inactive native version without deleting identity or logs',
      'Public Windows install.ps1 offline first-install and repeat fail closed without TTY',
      'Verify and retain lifecycle-tested Windows archive',
      'Save unpublished Windows candidate for independent review',
    ] : [];
    return {name,run_id:123,run_attempt:1,status:'completed',conclusion:'success',
      steps:requiredSteps.map(name=>({name,status:'completed',conclusion:'success'}))};
  })};
}

function reviewed() {
  return {
    event: 'workflow_dispatch',
    ref: 'refs/heads/main',
    actor: 'lirtual',
    deployWorker: false,
    releaseTag: TAG,
    sourceSha: SOURCE,
    immutableReleases: { enabled: true },
    existingRelease: false,
    existingTag: false,
    candidateJobs: candidateJobs(),
    candidateRun: {
      id:123, run_attempt:1,
      event: 'workflow_dispatch',
      path: '.github/workflows/agent-native-candidates.yml',
      head_branch: 'main',
      head_sha: SOURCE,
      status: 'completed',
      conclusion: 'success',
    },
    candidates: PLATFORMS.map(candidateFor),
  };
}

function published() {
  const input = reviewed();
  const expected = input.candidates.map(({ name, sha256, size }) => ({ name, sha256, size }));
  const manifest = renderAgentReleaseManifest(TAG, expected);
  const digest = createHash('sha256').update(manifest).digest('hex');
  return {
    releaseTag: TAG,
    sourceSha: SOURCE,
    expectedAssets: expected,
    downloaded: [
      ...expected.map((a) => ({ ...a })),
      { name: RELEASE_MANIFEST_NAME, sha256: digest, size: Buffer.byteLength(manifest) },
    ],
    manifest,
    manifestSha256: digest,
    release: {
      tag_name: TAG, draft: false, prerelease: false, immutable: true,
      assets: [
        ...expected.map(({ name, sha256, size }) => ({
          name, size, state: 'uploaded', digest: 'sha256:' + sha256,
        })),
        {
          name: RELEASE_MANIFEST_NAME, size: Buffer.byteLength(manifest),
          state: 'uploaded', digest: 'sha256:' + digest,
          browser_download_url:
            'https://github.com/lirtual/mcp-workers/releases/download/' + TAG + '/' + RELEASE_MANIFEST_NAME,
        },
      ],
    },
    latest: { tag_name: TAG, draft: false, prerelease: false, immutable: true },
    tag: { object: { type: 'commit', sha: SOURCE } },
  };
}

test('a reviewed five-platform candidate can be published manually and read back as immutable Latest', () => {
  assert.deepEqual(reviewAgentPublication(reviewed()), { ok: true });
  assert.deepEqual(acceptAgentReleaseReadback(published()), { ok: true });
});

test('derive a single next patch only from the official immutable stable Latest', () => {
  const latest = {tag_name:'v0.1.99', draft:false, prerelease:false, immutable:true};
  assert.equal(nextCandidateTag(latest), 'v0.1.100');
  for (const invalid of [null, {}, {...latest, draft:true}, {...latest, prerelease:true},
    {...latest, immutable:false}, {...latest, tag_name:'v0.1.99-legacy'},
    {...latest, tag_name:'v0.1.099'}, {...latest, tag_name:'v0.1.9007199254740991'}]) {
    assert.throws(() => nextCandidateTag(invalid), /Latest|patch/);
  }
});

test('only an exact successful main CI candidate at the next patch may be promoted', () => {
  const currentLatest = {tag_name:'v0.2.0', draft:false, prerelease:false, immutable:true};
  const tag = nextCandidateTag(currentLatest);
  const input = reviewed();
  input.releaseTag = tag;
  input.currentLatest = currentLatest;
  input.candidateRun = {...input.candidateRun, event:'push', path:'.github/workflows/ci.yml'};
  input.candidateJobs = candidateJobs(false);
  input.candidates = input.candidates.map(c => ({...c, artifact:c.artifact.replace(TAG,tag),
    name:c.name.replace(TAG,tag), bundle:{...c.bundle,version:tag}}));
  assert.deepEqual(reviewAgentPublication(input), {ok:true});
  for (const changed of [{head_branch:'feature'}, {event:'pull_request'},
    {event:'workflow_dispatch'}, {path:'.github/workflows/release.yml'},
    {status:'in_progress'}, {conclusion:'cancelled'}, {head_sha:'f'.repeat(40)}]) {
    assert.throws(() => reviewAgentPublication({...input,candidateRun:{...input.candidateRun,...changed}}),
      /unreviewed native candidate|candidate source drifted/);
  }
  assert.throws(() => reviewAgentPublication({...input,currentLatest:{...currentLatest,tag_name:tag}}), /stale/);
  assert.throws(() => reviewAgentPublication({...input,currentLatest:null}), /Latest/);
  assert.throws(() => reviewAgentPublication({...input,candidates:[]}), /incomplete/);
  assert.throws(() => reviewAgentPublication({...input,existingTag:true}), /overwritten/);
  const mixed = structuredClone(input);
  mixed.candidates[0].bundle.version = TAG;
  assert.throws(() => reviewAgentPublication(mixed), /damaged/);
});

test('push, an incomplete set, a duplicate, an unreviewed run, drift, damage, and an existing tag are refused', () => {
  assert.throws(() => reviewAgentPublication({ ...reviewed(), event: 'push' }),
    /push-triggered publication is refused/);
  const missing = reviewed();
  missing.candidates = missing.candidates.filter((item) => item.target !== 'darwin-x64');
  assert.throws(() => reviewAgentPublication(missing), /incomplete native candidate/);
  const duplicate = reviewed();
  duplicate.candidates = [...duplicate.candidates, { ...duplicate.candidates[0] }];
  assert.throws(() => reviewAgentPublication(duplicate), /duplicate native candidate/);
  const unreviewed = reviewed();
  unreviewed.candidateRun = { ...unreviewed.candidateRun, conclusion: 'failure' };
  assert.throws(() => reviewAgentPublication(unreviewed), /unreviewed native candidate/);
  const pullRequest = reviewed();
  pullRequest.candidateRun = { ...pullRequest.candidateRun, event: 'pull_request' };
  assert.throws(() => reviewAgentPublication(pullRequest), /unreviewed native candidate/);
  const drifted = reviewed();
  drifted.candidateRun = { ...drifted.candidateRun, head_sha: 'f'.repeat(40) };
  assert.throws(() => reviewAgentPublication(drifted), /candidate source drifted/);
  const damaged = reviewed();
  damaged.candidates = damaged.candidates.map((item, index) => (
    index === 0 ? { ...item, observedSha256: 'ee'.repeat(32) } : item
  ));
  assert.throws(() => reviewAgentPublication(damaged), /damaged native candidate/);
  assert.throws(() => reviewAgentPublication({ ...reviewed(), existingTag: true }),
    /existing release may not be overwritten/);
  assert.throws(() => reviewAgentPublication({ ...reviewed(), existingRelease: true }),
    /existing release may not be overwritten/);
  assert.throws(() => reviewAgentPublication({
    ...reviewed(),
    immutableReleases: { enabled: false },
  }), /immutable releases are not enabled/);
  assert.deepEqual(reviewAgentPublication({
    ...reviewed(),
    immutableReleases: { enabled: false, pendingProbe: true },
  }), { ok: true });
  assert.throws(() => acceptImmutableBeforeLatest({
    releaseTag: TAG,
    release: { tag_name: TAG, draft: false, prerelease: false, immutable: false },
    latest: null,
  }), /immutable releases are not enabled/);
  assert.deepEqual(acceptImmutableBeforeLatest({
    releaseTag: TAG,
    release: { tag_name: TAG, draft: false, prerelease: false, immutable: true },
    latest: null,
  }), { ok: true });
  assert.throws(() => reviewAgentPublication({ ...reviewed(), deployWorker: true }),
    /Worker production release is not part of Agent publication/);
  assert.throws(() => reviewAgentPublication({ ...reviewed(), releaseTag: 'v0.0.0-ci' }),
    /unreviewed native candidate/);
  assert.throws(() => reviewAgentPublication({ ...reviewed(), releaseTag: 'v0.1.53-rc.1' }),
    /unreviewed native candidate/);
});

test('stable accepts exactly the phased runtime and Session profiles; rejects prerelease labels', () => {
  assert.deepEqual(reviewAgentPublication(reviewed()), {ok:true});
  const cases = [
    ['linux-x64-glibc', {artifact_profile:null}],
    ['linux-x64-glibc', {agent_runtime:'node-v2'}],
    ['linux-x64-glibc', {candidate_profile:'wrong'}],
    ['linux-x64-glibc', {session_runtime:null}],
    ['linux-x64-glibc', {receipt_schema:0}],
    ['linux-arm64-glibc', {session_runtime:'rust-session-v1'}],
    ['linux-arm64-glibc', {node:'v24.21.0'}],
    ['windows-x64', {artifact_profile:null}],
    ['windows-x64', {agent_runtime:'node-standard-windows-v2'}],
    ['windows-x64', {runtime_profile:'wrong'}],
    ['windows-x64', {session_runtime:null}],
    ['windows-x64', {preview:false}],
    ['windows-x64', {modules:['v2-main.js']}],
    ['windows-x64', {browser_runtime:'node'}],
    ['darwin-x64', {agent_runtime:'node-v2', node:'v24.21.0'}],
    ['darwin-arm64', {artifact_profile:null}],
    ['darwin-x64', {modules:['legacy-runtime.js']}],
    ['darwin-arm64', {runtime_profile:'wrong'}],
    ['darwin-arm64', {session_runtime:'rust-session-v1'}],
    ['darwin-x64', {source_commit:'f'.repeat(40)}],
  ];
  for (const [target, patch] of cases) {
    const input = reviewed();
    const item = input.candidates.find(c => c.target === target);
    Object.assign(item.bundle, patch);
    assert.throws(() => reviewAgentPublication(input), /damaged native candidate/,
      target + ': ' + JSON.stringify(patch));
  }
  assert.throws(() => reviewAgentPublication({...reviewed(), releaseTag:'v0.1.58-rust-candidate.1'}),
    /unreviewed native candidate/);
});

test('readback stops unless the release is a complete immutable stable Latest', () => {
  assert.throws(() => acceptAgentReleaseReadback({ ...published(), releaseTag: 'v0.1.53-rc.1' }),
    /Release is not an immutable stable Latest/);
  const otherLatest = published();
  otherLatest.latest = { ...otherLatest.latest, tag_name: 'v0.1.51' };
  assert.throws(() => acceptAgentReleaseReadback(otherLatest),
    /Release is not an immutable stable Latest/);
  const mutable = published();
  mutable.release = { ...mutable.release, immutable: false };
  assert.throws(() => acceptAgentReleaseReadback(mutable),
    /Release is not an immutable stable Latest/);
  const prerelease = published();
  prerelease.release = { ...prerelease.release, prerelease: true };
  assert.throws(() => acceptAgentReleaseReadback(prerelease),
    /Release is not an immutable stable Latest/);
  const partial = published();
  partial.release = {
    ...partial.release,
    assets: partial.release.assets.filter((asset) => !asset.name.includes('darwin-x64')),
  };
  assert.throws(() => acceptAgentReleaseReadback(partial), /partial native Release/);
  const conflict = published();
  conflict.release = { ...conflict.release, tag_name: 'v0.2.1' };
  assert.throws(() => acceptAgentReleaseReadback(conflict), /GitHub release conflict/);
  const badDownload = published();
  badDownload.downloaded = badDownload.downloaded.map((item, index) => (
    index === 2 ? { ...item, sha256: '99'.repeat(32) } : item
  ));
  assert.throws(() => acceptAgentReleaseReadback(badDownload), /damaged native candidate/);
});

test('immutable manifest cannot be missing, modified, mismatched or duplicated', () => {
  const valid = published();
  const bad = published(); bad.manifest = bad.manifest.replace('2048','2049');
  assert.throws(() => acceptAgentReleaseReadback(bad), /invalid immutable Release manifest/);
  const badDigest = published(); badDigest.manifestSha256 = '0'.repeat(64);
  assert.throws(() => acceptAgentReleaseReadback(badDigest), /invalid immutable Release manifest/);
  const missing = published();
  missing.release.assets = missing.release.assets.slice(0, 5);
  assert.throws(() => acceptAgentReleaseReadback(missing), /partial native Release/);
  const duplicate = published();
  duplicate.release.assets[5] = { ...duplicate.release.assets[1] };
  assert.throws(() => acceptAgentReleaseReadback(duplicate), /invalid immutable Release manifest/);
  const change = published();
  change.release.assets[5] = { ...change.release.assets[5], size: 42 };
  assert.throws(() => acceptAgentReleaseReadback(change), /invalid immutable Release manifest/);
  assert.match(valid.manifest, /^rca-release-v1 v0[.]2[.]0\n/);
  assert.equal(valid.manifest.trim().split('\n').length, 6);
});

test('the guard command refuses a push fixture and does not require GitHub', () => {
  const guard = fileURLToPath(new URL('../scripts/agent-release-guard.mjs', import.meta.url));
  const result = spawnSync(process.execPath, [guard, 'preflight'], {
    input: JSON.stringify({ ...reviewed(), event: 'push' }),
    encoding: 'utf8',
  });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /push-triggered publication is refused/);
});

test('only the manual Agent workflow can publish, and it does not deploy the Worker', () => {
  const files = readdirSync(workflows).filter((name) => /\.ya?ml$/.test(name));
  const publishers = files.filter((name) => (
    /\bgh release create\b/.test(readFileSync(path.join(workflows, name), 'utf8'))
  ));
  assert.deepEqual(publishers, ['agent-release.yml']);
  const workflow = readFileSync(path.join(workflows, 'agent-release.yml'), 'utf8');
  const triggers = workflow.match(/^on:\n([\s\S]*?)^permissions:/m)?.[1];
  assert.ok(triggers);
  assert.match(triggers, /^  workflow_dispatch:$/m);
  assert.doesNotMatch(triggers, /^  push:/m);
  assert.doesNotMatch(triggers, /release-pins|pull_request:|workflow_run:/);
  assert.match(workflow, /Agent publication requires the manual main workflow/);
  assert.match(workflow, /node apps\/remote-control-mcp-worker\/agent\/scripts\/agent-release-guard\.mjs preflight/);
  assert.match(workflow, /node apps\/remote-control-mcp-worker\/agent\/scripts\/agent-release-guard\.mjs readback/);
  assert.match(workflow, /agent-release-manifest[.]mjs generate/);
  assert.match(workflow, /--rawfile manifest/);
  assert.match(workflow, /manifestSha256/);
  assert.equal((workflow.match(/"\$work\/publish\/remote-control-agent-manifest[.]txt"/g) ?? []).length >= 3, true);

  assert.match(workflow, /repos\/\$GH_REPO\/immutable-releases/);
  const preflight = workflow.slice(0, workflow.indexOf('Publish the draft'));
  const probeAt = preflight.indexOf('agent-release-guard.mjs probe');
  assert.ok(preflight.includes('HTTP 403'));
  assert.ok(preflight.indexOf('pendingProbe') < preflight.indexOf('make_latest=false'));
  assert.ok(preflight.indexOf('make_latest=false') < probeAt);
  assert.ok(probeAt < preflight.indexOf('awaiting-latest'));
  assert.doesNotMatch(preflight, /make_latest=true/);
  const promotion = workflow.slice(workflow.indexOf('Publish the draft'));
  assert.ok(promotion.indexOf('awaiting-latest') < promotion.indexOf('make_latest=true'));
  assert.doesNotMatch(workflow, /-X (?:PUT|DELETE)|--method (?!GET|PATCH)\w+[^\n]*immutable-releases|immutable-releases[^\n]*-X PUT/);
  assert.match(workflow, /make_latest=true/);
  assert.match(workflow, /prerelease=false/);
  assert.deepEqual(requireReadbackAfterPromotion(workflow), { ok: true });
  const hashedBeforePromotion = workflow.replace(
    'release="$(gh api "repos/$GH_REPO/releases/tags/$RELEASE_TAG")"',
    'gh release download "$RELEASE_TAG" --repo "$GH_REPO" --dir "$work/recheck" --clobber\n          sha256sum "$work/recheck/early"\n          release="$(gh api "repos/$GH_REPO/releases/tags/$RELEASE_TAG")"',
  );
  assert.throws(() => requireReadbackAfterPromotion(hashedBeforePromotion),
    /downloaded and rehashed after/);
  assert.doesNotMatch(workflow, /wrangler|uses: \.\/\.github\/workflows\/release\.yml|workflow-mcp-worker/);
  for (const name of [
    'remote-control-agent-$RELEASE_TAG-linux-x64-glibc.tar.gz',
    'remote-control-agent-$RELEASE_TAG-linux-arm64-glibc.tar.gz',
    'remote-control-agent-$RELEASE_TAG-windows-x64.zip',
    'remote-control-agent-$RELEASE_TAG-darwin-arm64.tar.gz',
    'remote-control-agent-$RELEASE_TAG-darwin-x64.tar.gz',
  ]) assert.ok(workflow.includes(name), name);
  assert.equal(existsSync(path.join(root, 'install.ps1')), false);
  assert.equal(existsSync(path.join(root, 'apps/remote-control-mcp-worker/agent/install.ps1')), true);
  assert.equal(existsSync(path.join(root, '.github/release-pins')), false);
});

test('manual candidate requires current successful same-run core and package receipts', () => {
  for (const mutate of [
    x => delete x.candidateJobs,
    x => {x.candidateJobs.jobs = x.candidateJobs.jobs.filter(j=>!j.name.includes('Rust core')); x.candidateJobs.total_count=x.candidateJobs.jobs.length;},
    x => {x.candidateJobs.jobs[0].conclusion='skipped';},
    x => {x.candidateJobs.jobs[0].run_attempt=2;},
    x => {x.candidateJobs.jobs[0].run_id=456;},
    x => {x.candidateJobs.total_count++;},
    x => {x.candidateJobs.jobs.push(x.candidateJobs.jobs[0]); x.candidateJobs.total_count++;},
  ]) {
    const x=reviewed(); mutate(x);
    assert.throws(()=>reviewAgentPublication(x), /incomplete candidate validation receipt/);
  }
});


test('successful package jobs with missing or skipped lifecycle steps cannot promote', () => {
  for (const manual of [true,false]) {
    for (const job of candidateJobs(manual).jobs.filter(j=>j.steps.length)) {
      for (const step of job.steps) {
        for (const bad of ['missing','skipped','failure','cancelled','in_progress','duplicate']) {
          const x=reviewed();
          if (!manual) {
            x.candidateRun.event='push'; x.candidateRun.path='.github/workflows/ci.yml';
            x.candidateJobs=candidateJobs(false);
            x.currentLatest={tag_name:'v0.2.0',draft:false,prerelease:false,immutable:true};
            x.releaseTag=nextCandidateTag(x.currentLatest);
            x.candidates=x.candidates.map(c=>({...c,artifact:c.artifact.replace(TAG,x.releaseTag),name:c.name.replace(TAG,x.releaseTag),bundle:{...c.bundle,version:x.releaseTag}}));
          }
          const target=x.candidateJobs.jobs.find(j=>j.name===job.name);
          const entry=target.steps.find(s=>s.name===step.name);
          if (bad==='missing') target.steps=target.steps.filter(s=>s!==entry);
          else if (bad==='duplicate') target.steps.push({...entry});
          else if (bad==='in_progress') entry.status=bad;
          else entry.conclusion=bad;
          assert.throws(()=>reviewAgentPublication(x), /incomplete candidate validation receipt/, job.name+' / '+step.name+' / '+bad);
        }
      }
    }
  }
});
