import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { APPLICATIONS, RELEASE_WORKERS } from './select-affected-apps.mjs';
import { verifyDocumentationContracts, verifyReleaseWorkers, verifyStaticWorkflowReferences } from './verify-workflow-dispatch-gates.mjs';

const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');

test('current production release choices, guarded allowlist and releasable Workers agree', () => {
  assert.doesNotThrow(() => verifyReleaseWorkers(release, RELEASE_WORKERS));
});

test('native release rejects reintroduced runtime configuration staging',()=>{
  for(const name of ['SSH_ENCRYPTION_KEY','ENCRYPTION_KEY','RAINDROP_ACCESS_TOKEN','ACTIONS_GITHUB_DISPATCH_TOKENS']){
    assert.throws(()=>verifyReleaseWorkers(release+'\n'+name+': '+String.fromCharCode(36)+'{{ secrets.'+name+' }}',RELEASE_WORKERS),
      /must not stage Worker runtime Secrets/);
  }
  assert.throws(()=>verifyReleaseWorkers(release.replace('wrangler deploy --tag','wrangler deploy --secrets-file config --tag'),RELEASE_WORKERS),
    /Retired release configuration mechanism/);
});

test('static workflow references reject restored job-level Environments', () => {
  assert.throws(() => verifyStaticWorkflowReferences({
    'test.yml': 'jobs:\n  job:\n    environment: retired-worker\n    runs-on: ubuntu-latest',
  }, () => true), /must not bind a GitHub Environment/);
});


test('retired Email encryption secret is not referenced by production release', () => {
  assert.doesNotThrow(() => verifyReleaseWorkers(release, RELEASE_WORKERS));
  assert.throws(() => verifyReleaseWorkers(release + '\nMAIL_ENCRYPTION_KEY: ${{ secrets.MAIL_ENCRYPTION_KEY }}\n', RELEASE_WORKERS),
    /Retired Email Secret reference remains/);
});

test('a missing or duplicated manual Worker choice fails', () => {
  assert.throws(() => verifyReleaseWorkers(release.replace('          - github-actions-mcp-worker\n', ''), RELEASE_WORKERS), /Mismatched manual release choices/);
  assert.throws(() => verifyReleaseWorkers(release.replace('          - github-actions-mcp-worker\n', '          - github-actions-mcp-worker\n          - github-actions-mcp-worker\n'), RELEASE_WORKERS), /Duplicate manual release choices/);
});

test('a missing allowed Worker or an unsafe gate bypass fails', () => {
  assert.throws(() => verifyReleaseWorkers(release.replace("           inputs.worker == 'github-actions-mcp-worker' ||\n", ''), RELEASE_WORKERS), /Mismatched release allowlist/);
  assert.throws(() => verifyReleaseWorkers(release.replace("(inputs.worker == 'raindrop-mcp-worker' ||", "(true || inputs.worker == 'raindrop-mcp-worker' ||"), RELEASE_WORKERS), /Unsafe or unsupported Worker allowlist/);
  assert.throws(() => verifyReleaseWorkers(release.replace("github.triggering_actor == 'lirtual' &&\n          inputs.deploy_to_production == true &&", "true &&\n          inputs.deploy_to_production == true &&"), RELEASE_WORKERS), /Unsafe or unsupported release gate/);
  assert.throws(() => verifyReleaseWorkers(release.replace("github.triggering_actor == 'lirtual' &&\n          inputs.deploy_to_production == true &&", "github.triggering_actor == 'lirtual' &&\n          true &&"), RELEASE_WORKERS), /Unsafe or unsupported release gate/);
});

test('retired HTTP MCP cannot enter the release allowlist', () => {
  assert.ok(!RELEASE_WORKERS.includes('http-mcp-worker'));
  assert.doesNotMatch(release, /http-mcp-worker|HTTP_CREDENTIALS_JSON|register-http-portal/);
});

test('existing static reusable workflows and local scripts pass', () => {
  const available = new Set([
    '.github/workflows/ci.yml',
    'scripts/example.sh',
    'scripts/first.test.mjs',
    'scripts/second.test.mjs',
    'apps/database-mcp-worker/scripts/setup-integration.mjs',
    'apps/workflow-mcp-worker/tests/check.mjs',
  ]);
  const source = [
    '    uses: ./.github/workflows/ci.yml',
    '      - run: bash scripts/example.sh',
    '        run: node --test scripts/first.test.mjs scripts/second.test.mjs',
    '        run: pnpm --filter database-mcp-worker exec node scripts/setup-integration.mjs',
    '        run: node --experimental-strip-types apps/workflow-mcp-worker/tests/check.mjs',
  ].join('\n');
  assert.doesNotThrow(() => verifyStaticWorkflowReferences({ 'test.yml': source }, path => available.has(path)));
});

test('missing static workflow or executable scripts fail with a useful location', () => {
  assert.throws(() => verifyStaticWorkflowReferences(
    { 'test.yml': '    uses: ./.github/workflows/retired.yml' }, () => false), /test.yml:1 missing workflow/);
  assert.throws(() => verifyStaticWorkflowReferences(
    { 'test.yml': '        run: node scripts/deleted.mjs' }, () => false), /test.yml:1 missing script scripts\/deleted.mjs/);
  assert.throws(() => verifyStaticWorkflowReferences(
    { 'test.yml': '        run: pnpm --filter database-mcp-worker exec node scripts/deleted.mjs' }, () => false),
  /test.yml:1 missing script apps\/database-mcp-worker\/scripts\/deleted.mjs/);
});

test('external actions and dynamic references are not mistaken for missing static files', () => {
  const source = [
    '      - uses: actions/checkout@v4',
    '      - uses: example/action@v1',
    '      - uses: ${{ inputs.action }}',
    '        run: node "${{ env.EXECUTABLE }}"',
  ].join('\n');
  assert.doesNotThrow(() => verifyStaticWorkflowReferences({ 'test.yml': source }, () => false));
});

test('a local workflow reference cannot traverse out of the workflow directory', () => {
  assert.throws(() => verifyStaticWorkflowReferences(
    { 'test.yml': '    uses: ./.github/workflows/../../other.yml' }, () => true),
  /invalid local workflow/);
});

test('release documentation contracts reject wrong Worker and Secret/Variable drift', () => {
  const docs = {
    raindropReadme: 'Production uses Release Worker.',
    githubActionsReadme: 'inputs={"worker":"github-actions-mcp-worker","expected_release_sha":"<reviewed-main-sha>","deploy_to_production":"true"}',
  };
  assert.doesNotThrow(() => verifyDocumentationContracts(docs));
  assert.throws(() => verifyDocumentationContracts({
    ...docs, raindropReadme: docs.raindropReadme + '\\nwrangler secret put RAINDROP_ACCESS_TOKEN',
  }), /Raindrop must not recommend direct production secret writes/);
  assert.throws(() => verifyDocumentationContracts({
    ...docs, githubActionsReadme: 'inputs={"worker":"remote-control-mcp-worker","deploy_to_production":"true"}',
  }), /GitHub Actions MCP example must select its own Worker/);
});

test('retired Weixin publishing is impossible through the old manual release', () => {
  assert.ok(!APPLICATIONS.includes('weixin-mcp-worker'), 'Retired Weixin app is absent from CI');
  assert.ok(!RELEASE_WORKERS.includes('weixin-mcp-worker'), 'Retire Weixin as an old release target');
  assert.doesNotMatch(release, /weixin-mcp-worker/, 'No Weixin Worker target, D1 migration, or smoke step in old release');
  assert.match(release, /GITHUB_SHA.*git ls-remote origin refs\/heads\/main/, 'Historical reruns must compare to current main');
  assert.match(release, /baseline-recheck/);
});

test('completed UU and Secret cleanup have no executable release or acceptance entry',()=>{
 assert.doesNotMatch(release,/workflow-uu-(?:cleanup-gate|secret-cleanup)\.mjs|legacy-secret-cleanup\.mjs|workflow-version-restore\.mjs/);
 assert.doesNotMatch(release,/^  (?:workflow-uu-table-retirement|legacy-secret-cleanup):/m);
 assert.doesNotMatch(release,/^      (?:uu_cleanup_[a-z_]+|uu_session_secret_cleanup|legacy_(?:secret_cleanup_mode|cleanup_[a-z_]+)):/m);
 const acceptance=readFileSync(new URL('../.github/workflows/acceptance.yml',import.meta.url),'utf8');
 assert.doesNotMatch(acceptance,/legacy-cleanup-readonly|cleanup-readback|cleanup_expected_version/);
});
