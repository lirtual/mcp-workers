import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { posix } from 'node:path';
import { APPLICATIONS, RELEASE_WORKERS } from './select-affected-apps.mjs';

// Offline release contract: test each GitHub Actions entry point independently.
const read = name => readFileSync(new URL('../.github/workflows/' + name + '.yml', import.meta.url), 'utf8');

function sameMembers(actual, expected, name) {
  assert.equal(new Set(actual).size, actual.length, 'Duplicate ' + name);
  assert.deepEqual([...actual].sort(), [...expected].sort(), 'Mismatched ' + name);
}

// Accept the current deliberately simple, explicit OR-list; changing the
// expression shape requires a security review rather than a permissive parser.
export function verifyReleaseWorkers(source, expectedWorkers) {
  assert.ok(expectedWorkers.length > 0, 'Empty releasable Worker list');
  assert.doesNotMatch(source, /MAIL_ENCRYPTION_KEY/, 'Retired Email Secret reference remains');
  const workerInput = source.match(/^      worker:\n([\s\S]*?)(?=^      [a-z][a-z0-9_]*:\n)/m);
  const options = workerInput?.[1].match(/^        options:\n((?:          - [^\n]+\n)+)/m);
  assert.ok(options, 'Missing manual release Worker choices');
  const choices = options[1].trim().split('\n').map(line => line.trim().slice(2).trim());
  sameMembers(choices, expectedWorkers, 'manual release choices');

  const gate = job(source, 'deploy').gate.replace(/\s+/g, ' ').trim();
  const prefix = dollar + "{{ always() && !cancelled() && github.event_name == 'workflow_dispatch' && github.ref == 'refs/heads/main' && github.actor == 'lirtual' && github.triggering_actor == 'lirtual' && inputs.deploy_to_production == true && (inputs.operation == 'sync' || (needs.checks.result == 'success' && needs.checks.outputs.release_ready == 'true')) && ";
  assert.ok(gate.startsWith(prefix) && gate.endsWith(' }}'), 'Unsafe or unsupported release gate');
  const list = gate.slice(prefix.length, -3);
  assert.match(list, /^\(inputs\.worker == '[a-z0-9-]+'(?: \|\| inputs\.worker == '[a-z0-9-]+')*\)$/, 'Unsafe or unsupported Worker allowlist');
  const allowed = [...list.matchAll(/inputs\.worker == '([^']+)'/g)].map(match => match[1]);
  sameMembers(allowed, expectedWorkers, 'release allowlist');

  // Canonical GitHub Repository Secret names must match Worker runtime bindings.
  // Old source names must not be accepted as aliases or fallback inputs.
  const stageStart=source.indexOf('      - name: Stage selected Worker Secrets for every release');
  const stageEnd=source.indexOf('      - name: Stage approved Worker variables',stageStart);
  assert.ok(stageStart>0 && stageEnd>stageStart, 'Missing selected Worker Secret staging boundary');
  const secretStage=source.slice(stageStart,stageEnd);
  assert.doesNotMatch(secretStage,/if: inputs.worker != 'workflow-mcp-worker'/);
  for(const name of ['WORKFLOW_MCP_PORTAL_CLIENT_SECRET','WORKFLOW_GITHUB_DISPATCH_TOKEN'])
    assert.ok(secretStage.includes('secrets.'+name),'Workflow GitHub Secret omitted: '+name);
  const variableStage=source.slice(stageEnd,source.indexOf('      - name: Pin the reviewed unified Actions Worker',stageEnd));
  assert.doesNotMatch(variableStage,/if: inputs.worker != 'workflow-mcp-worker'/);
  for(const name of ['WORKFLOW_MCP_PORTAL_CLIENT_ID','WORKFLOW_GITHUB_ACTION_REPOSITORY'])
    assert.ok(variableStage.includes('vars.'+name),'Workflow GitHub Variable omitted: '+name);

  for(const [canonical,legacy,worker] of [
    ['SSH_ENCRYPTION_KEY','ENCRYPTION_KEY','ssh-mcp-worker'],
  ]) {
    const line=canonical+': '+String.fromCharCode(36)+
      "{{ inputs.worker == '"+worker+"' && secrets."+canonical+" || '' }}";
    assert.equal(secretStage.split('          '+canonical+': ').length-1,1,'Duplicate or missing scoped input '+canonical);
    assert.ok(secretStage.includes('          '+line),'Wrong GitHub Secret source for '+canonical);
    assert.ok(!secretStage.includes('secrets.'+legacy),
      'Legacy GitHub Secret source forbidden: '+legacy);
    assert.ok(!secretStage.includes('          '+legacy+': '),
      'Legacy runtime binding forbidden: '+legacy);
  }
  // Only the selected Worker's nonshared credential reaches the staging process.
  for (const [name, worker] of [
    ['RAINDROP_ACCESS_TOKEN', 'raindrop-mcp-worker'],
    ['ACTIONS_GITHUB_DISPATCH_TOKENS', 'github-actions-mcp-worker'],
  ]) {
    const scoped = '          ' + name + ': ' + String.fromCharCode(36) +
      "{{ inputs.worker == '" + worker + "' && secrets." + name + " || '' }}";
    assert.ok(secretStage.includes(scoped), 'Selected Worker staging leaked or omitted ' + name);
    assert.equal(secretStage.split('          ' + name + ':').length - 1, 1,
      'Duplicate staged Secret ' + name);
  }
  assert.doesNotMatch(secretStage,/WORKFLOW_SESSION_RUNTIME_DATA_KEY:|secrets\.SESSION_RUNTIME_DATA_KEY/,
    'Retired UU Secret source must not be staged into new Worker versions');
}

/** The superseded historical D1 activation job must never be reachable. */
export function verifyStaticWorkflowReferences(workflows, exists) {
  const command = /(?:(?:pnpm\s+--filter\s+([a-z0-9-]+)\s+exec\s+)?node(?:\s+--[a-z0-9-]+)*|bash)\s+((?:(?:scripts|apps)\/[a-zA-Z0-9_./-]+\.(?:mjs|sh))(?:\s+(?:scripts|apps)\/[a-zA-Z0-9_./-]+\.(?:mjs|sh))*)/g;
  for (const [workflow, source] of Object.entries(workflows)) {
    assert.doesNotMatch(source, /^ {4}environment:/gm, workflow + ' must not bind a GitHub Environment');
    for (const [index, line] of source.split('\n').entries()) {
      if (line.trimStart().startsWith('#')) continue;
      const loc = workflow + ':' + (index + 1);
      const local = line.match(/^\s*(?:-\s*)?uses:\s*(\.\/\.github\/workflows\/[a-zA-Z0-9_./-]+\.ya?ml)\s*(?:#.*)?$/);
      if (local) {
        const path = posix.normalize(local[1].slice(2));
        assert.match(path, /^\.github\/workflows\/[^/]+\.ya?ml$/, loc + ' invalid local workflow');
        assert.ok(exists(path), loc + ' missing workflow ' + path);
      }
      for (const match of line.matchAll(command)) {
        const prefix = match[1] ? 'apps/' + match[1] + '/' : '';
        for (const script of match[2].split(/\s+/)) {
          const path = posix.normalize(prefix + script);
          assert.ok(!posix.isAbsolute(path) && !path.startsWith('../'), loc + ' invalid script path');
          assert.ok(exists(path), loc + ' missing script ' + path);
        }
      }
    }
  }
}

const ci = read('ci');
const release = read('release');
const acceptance = read('acceptance');
const dollar = String.fromCharCode(36);
function job(source, name) {
  const start = source.indexOf('\n  ' + name + ':\n');
  assert.ok(start >= 0, 'Missing job ' + name);
  const rest = source.slice(start + name.length + 6);
  const next = /\n  [a-z][a-z0-9-]*:\n/.exec(rest);
  const content = source.slice(start, next ? start + name.length + 6 + next.index : undefined);
  const gate = content.match(/\n    if: >-\n([\s\S]*?)\n    runs-on:/)?.[1] ?? content.match(/\n    if: (\$\{\{[^\n]+\}\})\n/)?.[1];
  assert.ok(gate, 'Missing gated job ' + name);
  return { content, gate };
}

assert.doesNotMatch(ci, /^  deploy:$/m);
assert.match(ci, /node scripts\/select-affected-apps\.mjs/);
assert.match(ci, /database-integration:/);
assert.match(ci, /run: node scripts\/verify-workflow-dispatch-gates\.mjs/);

assert.match(release, /  workflow_dispatch:/);
assert.match(release, /      worker:/);
assert.match(release, /      deploy_to_production:/);
assert.match(release, /      expected_release_sha:\n        description:[^\n]+\n        required: true\n        type: string/);
assert.doesNotMatch(release,/database_expected_release_sha/);
assert.match(release, /        default: false/);
assert.match(release, /uses: \.\/\.github\/workflows\/ci\.yml/);
assert.ok(release.includes('worker: ' + dollar + '{{ inputs.worker }}'));
const deploy = job(release, 'deploy');
for (const clause of [
  "github.event_name == 'workflow_dispatch'",
  "github.ref == 'refs/heads/main'",
  'inputs.deploy_to_production == true',
  "needs.checks.result == 'success'",
  "needs.checks.outputs.release_ready == 'true'",
]) assert.ok(deploy.gate.includes(clause), 'Unsafe production release: ' + clause);
assert.ok(RELEASE_WORKERS.every(worker => APPLICATIONS.includes(worker)), 'Releasable Worker missing from CI applications');
const dispatchInputs = release.slice(release.indexOf('    inputs:'),release.indexOf('\npermissions:'));
assert.deepEqual([...dispatchInputs.matchAll(/^      ([a-z][a-z0-9_]*):$/gm)].map(match=>match[1]).sort(),
  ['deploy_to_production','expected_release_sha','operation','worker'],
  'Release retains only selected Worker, operation, production approval and exact main SHA');
assert.doesNotMatch(release, /browser_access_readonly|browser-access-readonly|browser-mcp-worker|register-browser-portal/, 'Retired Browser release entry remains');

// Completed destructive migrations must not regain a special publisher.
assert.doesNotMatch(release,/^  (?:workflow-uu-table-retirement|legacy-secret-cleanup):/m);
assert.doesNotMatch(release,/workflow-prepare|workflow-backfill|workflow-cutover-recheck|wrangler d1 migrations apply workflow-mcp-db/,'Completed v23 migration must not regain an execution path');
assert.ok(!release.slice(release.indexOf('      - name: Stage selected Worker Secrets for every release'),
  release.indexOf('      - name: Stage approved Worker variables'))
  .includes('secrets.SESSION_RUNTIME_DATA_KEY'),
  'ordinary Worker release may not re-upload the retired UU Secret');
const maintenance=read('workflow-maintenance');
const prepare=job(maintenance,'workflow-actions-gate-freeze');
assert.ok(prepare.gate.includes("inputs.operation == 'freeze'")&&
  prepare.gate.includes("github.actor == 'lirtual'"),'Gate-freeze authorization missing');
assert.doesNotMatch(maintenance,/wrangler (?:versions )?deploy|wrangler d1 migrations apply/);
assert.ok(prepare.content.includes('manual-worker-release.mjs workflow-freeze-check'));
assert.doesNotMatch(release,/workflow_code_only|actions_gate_(?:freeze|reopen)|actions_ingress_quiesced|UPDATE cloudflare_action_gate/);
assert.ok(deploy.gate.includes("github.actor == 'lirtual'") &&
  deploy.gate.includes("github.triggering_actor == 'lirtual'"),
  'Production release Owner dispatch and rerun gate missing');
const executorProbe=job(release,'verify-executor-permissions');
assert.ok(executorProbe.gate.includes("github.actor == 'lirtual'") &&
  executorProbe.gate.includes("github.triggering_actor == 'lirtual'"),
  'Workflow permission probe Owner rerun gate missing');
assert.ok(deploy.content.includes('[[ "$GITHUB_SHA" == "$EXPECTED_RELEASE_SHA" ]]'),
  'Owner-reviewed release expected SHA gate missing');
verifyReleaseWorkers(release, RELEASE_WORKERS);
assert.doesNotMatch(release, /^    environment:/gm, 'Release jobs must not bind a GitHub Environment');
assert.ok(deploy.content.includes('group: worker-release-' + dollar + '{{ inputs.worker }}'), 'Release lock missing');
for (const marker of [
  'Stage selected Worker Secrets for every release',
  'Stage approved Worker variables',
  'node scripts/manual-worker-release.mjs preflight',
  'workflow-check workflow-mcp-worker',
  'Publish exactly selected Worker',
  'Verify exact active version and required production bindings',
  'Check unauthenticated MCP surface without credentials',
]) assert.ok(deploy.content.includes(marker), 'Missing release safeguard: ' + marker);
for (const key of ['WORKFLOW_GITHUB_DISPATCH_TOKEN','ACTIONS_GITHUB_DISPATCH_TOKENS']) {
  assert.ok(deploy.content.includes(key + ': ' + dollar) && deploy.content.includes('secrets.' + key),
    'Missing selected release Secret ' + key);
}
for (const key of ['WORKFLOW_MCP_PORTAL_CLIENT_ID']) {
  assert.ok(deploy.content.includes(key + ': ' + dollar) && deploy.content.includes('vars.' + key),
    'Missing selected release Variable ' + key);
}
assert.ok(smokeKeyPresent(release, 'WORKFLOW_GITHUB_DISPATCH_TOKEN', 'secrets'));
assert.ok(smokeKeyPresent(acceptance, 'WORKFLOW_GITHUB_DISPATCH_TOKEN', 'secrets'));
assert.ok(smokeKeyPresent(acceptance, 'WORKFLOW_MCP_PORTAL_CLIENT_ID', 'vars'));
assert.ok(smokeKeyPresent(release, 'WORKFLOW_MCP_PORTAL_CLIENT_ID', 'vars'));
for (const source of [release, acceptance]) {
  assert.ok(!smokeKeyPresent(source, 'WORKFLOW_MCP_PORTAL_CLIENT_ID', 'secrets'),
    'Portal Client ID incorrectly sourced from GitHub Secret');
  for (const old of ['WORKFLOW_EXECUTOR_GITHUB_TOKEN', 'MCP_BROKER_TOKEN', 'GH_TOKEN', 'API_KEY', 'ACTIONS_MCP_TOKENS']) {
    assert.ok(!source.includes(old + ': ' + dollar + '{{ secrets.' + old + ' }}'),
      'Legacy secret still staged: ' + old);
  }
}
function smokeKeyPresent(source, key, kind) {
  return source.includes(key + ': ' + dollar) && source.includes(kind + '.' + key);
}
assert.doesNotMatch(release, /Verify fixed GitHub registered executor|Verify dedicated GitHub token/);
assert.match(acceptance, /      test_type:/);
assert.match(acceptance, /      confirm_portal_write:/);
assert.match(acceptance, /        default: false/);
assert.match(acceptance, /        type: choice/);
assert.doesNotMatch(acceptance, /      deploy_to_production:/);
assert.doesNotMatch(acceptance, /      mcp_portal_target:/);
assert.match(acceptance, /uses: \.\/\.github\/workflows\/ci\.yml/);
for (const [name, option] of [
  ['workflow-production-smoke', 'production-native'],
  ['workflow-mcp-portal-probe', 'portal-readonly'],
  ['workflow-github-action-result-cloud', 'github-action-result-cloud'],
  ['workflow-portal-register', 'portal-register'],
]) {
  const checked = job(acceptance, name);
  assert.ok(checked.gate.includes("github.ref == 'refs/heads/main'"), 'Unsafe acceptance ref: ' + name);
  assert.ok(checked.gate.includes(option), 'Missing acceptance selector: ' + name);
}
const smoke = job(acceptance, 'workflow-production-smoke');
assert.ok(smoke.gate.includes("needs.checks.result == 'success'"));
assert.ok(smoke.gate.includes("needs.checks.outputs.release_ready == 'true'"));
for (const [env, option] of [
  ['WORKFLOW_MCP_SMOKE', 'production-mcp'],
  ['WORKFLOW_GITHUB_SMOKE', 'production-github'],
  ['WORKFLOW_ACTION_TASK_SMOKE', 'production-action-task'],
]) assert.ok(smoke.content.includes(env + ": " + dollar + "{{ inputs.test_type == '" + option + "' }}"), 'Smoke selector ' + env);
assert.doesNotMatch(job(acceptance, 'workflow-mcp-portal-probe').content, /MCP_PORTAL_TARGET:/);
const registration = job(acceptance, 'workflow-portal-register');
assert.ok(registration.gate.includes("needs.checks.result == 'success'"));
assert.ok(registration.gate.includes("needs.checks.outputs.release_ready == 'true'"));
assert.ok(registration.gate.includes('inputs.confirm_portal_write == true'));
assert.ok(registration.gate.includes("github.actor == 'lirtual'"));
assert.ok(registration.gate.includes("github.triggering_actor == 'lirtual'"));
assert.ok(registration.content.includes('group: mcp-portal-registration'));
assert.ok(registration.content.includes('run: node scripts/register-workflow-portal.mjs'));
const transcriptRegistration=job(acceptance,'transcript-portal-register');
const configRegistration=job(acceptance,'configuration-portal-register');
for(const [name,registrationJob] of [
 ['Transcript',transcriptRegistration],['Configuration',configRegistration],
]){
 assert.ok(registrationJob.gate.includes("github.actor == 'lirtual'"),name+' Portal write Owner gate missing');
 assert.ok(registrationJob.gate.includes("github.triggering_actor == 'lirtual'"),name+' Portal write rerun Owner gate missing');
}
assert.ok(transcriptRegistration.content.includes('group: mcp-portal-registration'));
assert.ok(configRegistration.content.includes('group: mcp-portal-registration'));
assert.equal([registration,transcriptRegistration,configRegistration].filter(x=>
  x.content.includes('group: mcp-portal-registration')).length,3,
  'All Portal mapping writes must share one concurrency lock');
assert.ok(ci.includes('run: node --test scripts/register-workflow-portal.test.mjs'));
for(const fragment of [
  "inputs.test_type == 'configuration-portal-register'",
  'inputs.confirm_portal_write == true',
  "needs.checks.result == 'success'",
  "needs.checks.outputs.release_ready == 'true'",
  "github.actor == 'lirtual'",
  "github.triggering_actor == 'lirtual'",
])assert.ok(configRegistration.gate.includes(fragment),'Configuration Portal write not fully gated: '+fragment);
assert.ok(configRegistration.content.includes('group: mcp-portal-registration'));
assert.ok(configRegistration.content.includes('run: node scripts/register-configuration-portal.mjs'));
assert.ok(configRegistration.content.includes('CLERK_OWNER_USER_ID:'));
assert.ok(configRegistration.content.includes('CONFIGURATION_RECOVERY_RECIPIENT:'));
assert.doesNotMatch(configRegistration.content,/pnpm\/action-setup|pnpm install/,
  'Configuration admission preflight must stay dependency-free');
for(const variable of [
  'MCP_GATEWAY_PORTAL_CLIENT_ID:',
  'MCP_GATEWAY_PORTAL_CLIENT_SECRET:',
  'CONFIGURATION_ACCESS_ISSUER:',
  'CONFIGURATION_ACCESS_AUD:',
])assert.ok(configRegistration.content.includes(variable),'Configuration admission input missing: '+variable);
assert.ok(ci.includes('scripts/register-configuration-portal.test.mjs'));
assert.ok(ci.includes('scripts/verify-workflow-configuration-guard.test.mjs'));
assert.ok(ci.includes('scripts/verify-configuration-worker-deployment.test.mjs'));
for (const src of [ci, release, acceptance])
  assert.doesNotMatch(src, /wip\/workflow-mcp-public-readonly|wip\/workflow-github-executor/);
// Narrow operator-documentation contracts: prevent unsafe release examples and
// credential-type regressions without introducing a general Markdown linter.
export function verifyDocumentationContracts({ raindropReadme, githubActionsReadme }) {
  assert.match(raindropReadme, /Release Worker/, 'Raindrop must use the selected-Worker release');
  assert.doesNotMatch(raindropReadme, /wrangler\s+secret\s+put/, 'Raindrop must not recommend direct production secret writes');
  assert.match(githubActionsReadme, /inputs=\{"worker":"github-actions-mcp-worker","expected_release_sha":"<reviewed-main-sha>","deploy_to_production":"true"\}/,
    'GitHub Actions MCP example must select its own Worker');
}

verifyDocumentationContracts({
  raindropReadme: readFileSync(new URL('../apps/raindrop-mcp-worker/README.md', import.meta.url), 'utf8'),
  githubActionsReadme: readFileSync(new URL('../apps/github-actions-mcp-worker/README.md', import.meta.url), 'utf8'),
});

const workflowDir = new URL('../.github/workflows/', import.meta.url);
const workflows = Object.fromEntries(readdirSync(workflowDir)
  .filter(name => /\.ya?ml$/.test(name))
  .map(name => [name, readFileSync(new URL(name, workflowDir), 'utf8')]));
verifyStaticWorkflowReferences(workflows,
  path => existsSync(new URL('../' + path, import.meta.url)));

console.log('WORKFLOW_RELEASE_GATE_CONTRACT_OK');
