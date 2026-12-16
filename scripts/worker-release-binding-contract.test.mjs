import test from 'node:test';
import assert from 'node:assert/strict';
import { verifyBindings } from './manual-worker-release.mjs';

const obs = { enabled: true, logs: { invocation_logs: true } };
const plain = (name, text) => ({ name, type: 'plain_text', text });
const secret = name => ({ name, type: 'secret_text' });
const workflowBase = [{ name: 'DB', type: 'd1', id: 'a4a477cd-6339-478c-ab7c-f7d87bb0d772' }];
const workflowOptions = { mode: 'preflight', expectedWorkflowPortalClientId: 'original',
  expectedWorkflowGrants: '[{"repository":"lirtual/github-actions","repositoryId":42,"commitSha":"' + 'a'.repeat(40) + '"}]' };
const workflowSettings = variables => ({ bindings: [...workflowBase, ...variables], observability: obs });

test('Workflow preflight permits old Portal identity drift before GitHub configuration staging', () => {
  const old = plain('MCP_PORTAL_CLIENT_ID', 'original');
  const newer = plain('WORKFLOW_MCP_PORTAL_CLIENT_ID', 'replacement');
  const approved = plain('GITHUB_ACTION_APPROVED_REPOSITORIES', workflowOptions.expectedWorkflowGrants);
  assert.equal(verifyBindings('workflow-mcp-worker', workflowSettings([old, newer, approved]), [],
    workflowOptions), true);
  assert.equal(verifyBindings('workflow-mcp-worker', workflowSettings([old, plain(newer.name, 'original'), approved]), [], workflowOptions), true);
  assert.throws(() => verifyBindings('workflow-mcp-worker', workflowSettings([plain(newer.name, 'original'), approved]), [],
    {...workflowOptions, expectedWorkflowPortalClientId: ''}), /Portal client identity/);
});

test('Workflow preflight accepts only one historical source and rejects two even if identical', () => {
  const owner=plain('MCP_PORTAL_CLIENT_ID','original');
  const legacy=plain('GITHUB_ACTION_APPROVED_REPOSITORIES','[]');
  const newer=plain('WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES',workflowOptions.expectedWorkflowGrants);
  assert.throws(()=>verifyBindings('workflow-mcp-worker',workflowSettings([owner,legacy,newer]),[],workflowOptions),
    /baseline missing or ambiguous/);
  assert.throws(()=>verifyBindings('workflow-mcp-worker',workflowSettings([owner,
    plain(legacy.name,newer.text),newer]),[],workflowOptions),/baseline missing or ambiguous/);
  assert.equal(verifyBindings('workflow-mcp-worker',workflowSettings([owner,legacy]),[],workflowOptions),true);
  assert.equal(verifyBindings('workflow-mcp-worker',workflowSettings([owner,newer]),[],workflowOptions),true);
});

const limits = {
  MAX_ROWS: ['DATABASE_MAX_ROWS', '500'],
  MAX_RESULT_BYTES: ['DATABASE_MAX_RESULT_BYTES', '1048576'],
  MAX_SCHEMA_BYTES: ['DATABASE_MAX_SCHEMA_BYTES', '524288'],
  QUERY_TIMEOUT_MS: ['DATABASE_QUERY_TIMEOUT_MS', '15000'],
  MAX_WRITE_AFFECTED_ROWS: ['DATABASE_MAX_WRITE_AFFECTED_ROWS', '20'],
};
const dbBase = [
  plain('ACCESS_TEAM_DOMAIN', 'owner.cloudflareaccess.com'),
  plain('OWNER_EMAIL', 'owner@example.com'),
  plain('ACCESS_AUD', 'a'.repeat(64)),
  {name:'RATE_LIMITER', type:'ratelimit', namespace_id:'1001', simple:{limit:120, period:60}},
  {name:'SETUP_RATE_LIMITER', type:'ratelimit', namespace_id:'1002', simple:{limit:20, period:60}},
];
const dbOptions = {mode:'preflight',sharedAccessTeamDomain:'owner.cloudflareaccess.com',sharedOwnerEmail:'owner@example.com',databaseAudience:'a'.repeat(64)};
const dbSettings = variables => ({bindings:[...dbBase, ...variables],observability:obs});

test('Database preflight permits valid source limit changes without matching current bindings', () => {
  for(const [, [name,defaultValue]] of Object.entries(limits)) {
    const expected = Object.fromEntries(Object.values(limits));
    expected[name] = String(Number(defaultValue) + 1);
    assert.equal(verifyBindings('database-mcp-worker',dbSettings([plain(name,defaultValue)]),[],
      {...dbOptions,expectedDatabaseLimits:expected}),true);
    const [legacy] = Object.entries(limits).find(([, [currentName]]) => currentName === name);
    assert.equal(verifyBindings('database-mcp-worker',dbSettings([plain(legacy,defaultValue)]),[],
      {...dbOptions,expectedDatabaseLimits:expected}),true);
    assert.equal(verifyBindings('database-mcp-worker',dbSettings([]),[],
      {...dbOptions,expectedDatabaseLimits:expected}),true);
  }
});

test('unaffected Worker retains historical extra Secret readback compatibility', () => {
  const names=['MCP_ACCESS_TOKEN','ACTIONS_GITHUB_DISPATCH_TOKENS','LEGACY_AUDITED_SECRET'];
  assert.equal(verifyBindings('github-actions-mcp-worker',
    {bindings:names.map(secret),observability:obs},names.map(name=>({name})),{mode:'readback'}),true);
});

test('Database expected release limits are source-owned and reject malformed source values', async () => {
  const {expectedDatabaseLimits} = await import('./manual-worker-release.mjs');
  const source={vars:Object.fromEntries(Object.values(limits))};
  assert.deepEqual(expectedDatabaseLimits(source),Object.fromEntries(Object.values(limits)));
  assert.deepEqual(expectedDatabaseLimits(source,{DATABASE_MAX_ROWS:'75'}),source.vars);
  for (const invalid of ['0','-1','5001',' 75 ','bad'])
    assert.throws(()=>expectedDatabaseLimits({vars:{...source.vars,DATABASE_MAX_ROWS:invalid}}),/Invalid Database limit/);
});

test('ordinary SSH readback rejects retired runtime Secrets',()=>{
  const req=['MCP_ACCESS_TOKEN','SSH_ENCRYPTION_KEY'];
  const base=[...req.map(secret),
    {name:'EDGE_SSH_DB',type:'d1',id:'bd5cfdc5-3db0-4af7-8e95-cbf3d65cfa94'},
    {name:'SSH_OPERATIONS',type:'durable_object_namespace',class_name:'SshOperationsDO'}];
  const settings = bindings => ({bindings,observability:obs});
  const listed = names => names.map(name=>({name}));
  const old = secret('ENCRYPTION_KEY');
  assert.throws(()=>verifyBindings('ssh-mcp-worker',settings([...base,old]),listed([...req,old.name]),
    {mode:'readback'}),/Unexpected runtime Secret/);
  assert.equal(verifyBindings('ssh-mcp-worker',settings(base),listed(req),
    {mode:'readback'}),true);
  assert.throws(()=>verifyBindings('ssh-mcp-worker',settings([...base,secret('UNKNOWN_SECRET')]),
    listed([...req,'UNKNOWN_SECRET']),{mode:'readback'}),/Unexpected runtime Secret/);
});

test('Database postflight proves exact numeric bindings and missing old names',()=>{
  const values=Object.fromEntries(Object.values(limits));
  const secrets=['MCP_ACCESS_TOKEN'];
  const sourceConfig={hyperdrive:[]};
  const base=[{name:'RATE_LIMITER',type:'ratelimit',namespace_id:'1001',simple:{limit:120,period:60}},
    plain('DATABASE_CONNECTIONS','{}'),...secrets.map(secret)];
  const settings=extra=>({bindings:[...base,...extra],observability:obs});
  const options={mode:'readback',sourceConfig,databaseConnections:'{}',expectedDatabaseLimits:values};
  const good=Object.entries(values).map(([name,value])=>plain(name,value));
  const listed=secrets.map(name=>({name}));
  assert.equal(verifyBindings('database-mcp-worker',settings(good),listed,options),true);
  assert.throws(()=>verifyBindings('database-mcp-worker',settings(good.filter(b=>b.name!=='DATABASE_MAX_ROWS')),listed,options),
    /Database limit readback/);
  assert.throws(()=>verifyBindings('database-mcp-worker',settings(good.map(b=>b.name==='DATABASE_MAX_ROWS'
    ?plain(b.name,'75'):b)),listed,options),/Database limit readback/);
  assert.throws(()=>verifyBindings('database-mcp-worker',settings([...good,plain('MAX_ROWS','123')]),listed,options),
    /old unprefixed/);
});

test('Workflow old binding present as wrong type rejects even if new binding matches',()=>{
  const entries=[secret('MCP_PORTAL_CLIENT_ID'),plain('WORKFLOW_MCP_PORTAL_CLIENT_ID','original'),
    plain('GITHUB_ACTION_APPROVED_REPOSITORIES',workflowOptions.expectedWorkflowGrants)];
  assert.throws(()=>verifyBindings('workflow-mcp-worker',workflowSettings(entries),[],workflowOptions),/binding type/);
});


test('Workflow Portal readonly acceptance uses only canonical GitHub Variable and Secret', async () => {
  const {readFileSync} = await import('node:fs');
  const file = readFileSync('.github/workflows/acceptance.yml','utf8');
  assert.doesNotMatch(file, /secrets\.(?:ENCRYPTION_KEY|MCP_PORTAL_CLIENT_SECRET)\b/,
    'Retired GitHub Secret source names must not be consumed by Acceptance');
  assert.doesNotMatch(file, /secret-rename-(?:seal|verify)/,
    'Temporary original-secret migration modes must not remain callable');
  const job = file.split('  workflow-mcp-portal-probe:\n')[1]?.split('\n  workflow-github-action-result-cloud:')[0];
  assert.ok(job, 'existing read-only acceptance job is present');
  assert.match(job, /inputs\.test_type == 'portal-readonly'/);
  assert.match(job, /github\.ref == 'refs\/heads\/main'/);
  assert.ok(job.includes('WORKFLOW_MCP_PORTAL_CLIENT_ID: ${{ vars.WORKFLOW_MCP_PORTAL_CLIENT_ID }}'));
  assert.doesNotMatch(job, /vars\.MCP_PORTAL_CLIENT_ID/);
  assert.ok(job.includes('WORKFLOW_MCP_PORTAL_CLIENT_SECRET: ${{ secrets.WORKFLOW_MCP_PORTAL_CLIENT_SECRET }}'));
  assert.match(job, /node --experimental-strip-types apps\/workflow-mcp-worker\/tests\/mcp-portal-acceptance\.mjs/);
  assert.doesNotMatch(job, /wrangler deploy|secret delete|portal-register|deploy_to_production|workflow_create|workflow_run/);
});


test('Workflow-only Portal probe reads exclusively workflow_list after authenticated MCP discovery', async () => {
  const {readFileSync}=await import('node:fs');
  const acceptance=readFileSync('.github/workflows/acceptance.yml','utf8');
  const job=acceptance.split('  workflow-mcp-portal-probe:\n')[1]?.split('\n  workflow-github-action-result-cloud:')[0];
  assert.ok(job);
  assert.match(job, /Workflow-only Portal MCP authentication, tools\/list, and workflow_list/);
  const source=readFileSync('apps/workflow-mcp-worker/tests/mcp-portal-acceptance.mjs','utf8');
  assert.match(source, /await client\.connect\(transport\)/);
  assert.match(source, /await client\.listTools\(\)/);
  assert.match(source, /\/\(\^\|\[\._-\]\)workflow_list\$\//);
  assert.match(source, /t\.annotations\?\.readOnlyHint===true/);
  assert.match(source, /t\.annotations\?\.destructiveHint!==true/);
  assert.equal(source.match(/client\.callTool\(/g)?.length,1,'only one Portal tool may be called');
  assert.match(source, /client\.callTool\(\{name:workflow\.name,arguments:\{\}\}\)/);
  assert.match(source, /if\(result\.isError\) throw new Error\('workflow_readonly_tool_error'\)/);
  assert.doesNotMatch(source,/toolSchemaDigest|workflow_run|workflow_publish/);
});

test('Configuration independent release has exactly its own resource and identity bindings', async()=>{
  const {readConfiguration}=await import('./manual-worker-release.mjs');
  const {readFileSync}=await import('node:fs');
  const {collectWorkerVars}=await import('./worker-release-variables.mjs');
  const worker='configuration-worker';
  const owner='user_test',recipient='age1test';
  const vars={CLERK_OWNER_USER_ID:owner,CONFIGURATION_RECOVERY_RECIPIENT:recipient,WORKFLOW_MCP_PORTAL_CLIENT_ID:'other'};
  assert.deepEqual(collectWorkerVars(worker,vars),['CLERK_OWNER_USER_ID:'+owner,'CONFIGURATION_RECOVERY_RECIPIENT:'+recipient]);
  assert.throws(()=>collectWorkerVars(worker,{...vars,CONFIGURATION_RECOVERY_RECIPIENT:''}),/recipient/);
  const access={CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
    CONFIGURATION_ACCESS_AUD:'a'.repeat(64),MCP_GATEWAY_PORTAL_CLIENT_ID:'gateway-identity.access'};
  assert.deepEqual(collectWorkerVars(worker,{...vars,...access}),[
    'CLERK_OWNER_USER_ID:'+owner,'CONFIGURATION_RECOVERY_RECIPIENT:'+recipient,
    'CONFIGURATION_ACCESS_ISSUER:'+access.CONFIGURATION_ACCESS_ISSUER,
    'CONFIGURATION_ACCESS_AUD:'+access.CONFIGURATION_ACCESS_AUD,
    'CONFIGURATION_GATEWAY_CLIENT_ID:'+access.MCP_GATEWAY_PORTAL_CLIENT_ID,
  ]);
  assert.throws(()=>collectWorkerVars(worker,{...vars,CONFIGURATION_ACCESS_AUD:access.CONFIGURATION_ACCESS_AUD}),/Access/);
  const releaseYml=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
  const stageSection=releaseYml.split('- name: Stage approved Worker variables')[1]?.split('- name:')[0];
  const readbackSection=releaseYml.split('- name: Verify exact active version and required production bindings')[1]?.split('- name:')[0];
  assert.ok(stageSection&&readbackSection);
  for(const section of [stageSection,readbackSection])
    assert.equal((section.match(/^\s+MCP_GATEWAY_PORTAL_CLIENT_ID:/gm)??[]).length,1,
      'selected-worker release environment must not duplicate the Gateway Client ID key');
  assert.match(stageSection,/inputs.worker == 'mcp-gateway-worker' \|\| inputs.worker == 'configuration-worker'/);
  const source=readFileSync(new URL('../apps/configuration-worker/wrangler.jsonc',import.meta.url),'utf8');
  assert.ok(readConfiguration(worker,source));
  assert.throws(()=>readConfiguration(worker,JSON.stringify({...JSON.parse(source),d1_databases:[{binding:'DB'}]})),/boundary/);
  const id='CONFIGURATION_AGE_IDENTITY';
  const bindings=[secret(id),plain('CLERK_OWNER_USER_ID',owner),
    plain('CONFIGURATION_RECOVERY_RECIPIENT',recipient),
    {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'}];
  const options={mode:'readback',expectedConfigurationOwner:owner,expectedConfigurationRecipient:recipient};
  const verify=bindings=>verifyBindings(worker,{bindings,observability:obs},[{name:id}],options);
  assert.equal(verify(bindings),true);
  assert.throws(()=>verify(bindings.slice(0,3)),/Configuration/);
  assert.throws(()=>verify([...bindings,secret('MCP_ACCESS_TOKEN')]),/Configuration/);
  assert.throws(()=>verify(bindings.map(x=>x.name==='CLERK_OWNER_USER_ID'?plain(x.name,'user_other'):x)),/ownership/);
  const accessBindings=[
    plain('CONFIGURATION_ACCESS_ISSUER',access.CONFIGURATION_ACCESS_ISSUER),
    plain('CONFIGURATION_ACCESS_AUD',access.CONFIGURATION_ACCESS_AUD),
    plain('CONFIGURATION_GATEWAY_CLIENT_ID',access.MCP_GATEWAY_PORTAL_CLIENT_ID),
  ];
  const accessOptions={...options,expectedConfigurationAccess:{
    CONFIGURATION_ACCESS_ISSUER:access.CONFIGURATION_ACCESS_ISSUER,
    CONFIGURATION_ACCESS_AUD:access.CONFIGURATION_ACCESS_AUD,
    CONFIGURATION_GATEWAY_CLIENT_ID:access.MCP_GATEWAY_PORTAL_CLIENT_ID,
  }};
  assert.equal(verifyBindings(worker,{bindings:[...bindings,...accessBindings],observability:obs},
    [{name:id}],accessOptions),true);
  assert.throws(()=>verifyBindings(worker,{bindings:[...bindings,...accessBindings.slice(0,2)],observability:obs},
    [{name:id}],accessOptions),/ownership|drift/);
  assert.throws(()=>verifyBindings(worker,{bindings:[...bindings,...accessBindings],observability:obs},
    [{name:id}],options),/Access/);
  assert.throws(()=>verifyBindings(worker,{bindings:[...bindings,...accessBindings.map(x=>x.name==='CONFIGURATION_GATEWAY_CLIENT_ID'?
    plain(x.name,'workflow-service.access'):x)],observability:obs},[{name:id}],accessOptions),/Access/);
});
test('Configuration release postflight matches the active fail-closed MCP contract', async()=>{
  const {readFileSync}=await import('node:fs');
  const workflow=readFileSync('.github/workflows/release.yml','utf8');
  const boundary=workflow.split('- name: Verify Configuration HTTP authorization boundary\n')[1]?.split('\n      - name:')[0];
  assert.ok(boundary,'Configuration authorization postflight exists');
  assert.match(boundary,/CONFIGURATION_ACCESS_ISSUER: \$\{\{ vars\.CONFIGURATION_ACCESS_ISSUER \|\| '' \}\}/);
  assert.match(boundary,/CONFIGURATION_ACCESS_AUD: \$\{\{ vars\.CONFIGURATION_ACCESS_AUD \|\| '' \}\}/);
  assert.match(boundary,/MCP_GATEWAY_PORTAL_CLIENT_ID:/);
  assert.match(boundary,/CONFIGURATION_ACCESS_ISSUER.*CONFIGURATION_ACCESS_AUD.*MCP_GATEWAY_PORTAL_CLIENT_ID/);
  assert.match(boundary,/\\\.cloudflareaccess\\\.com/,'issuer validation matches the Worker Access contract');
  assert.match(boundary,/expected_mcp_status=403/,'configured Access must reject an unauthenticated MCP request');
  assert.match(boundary,/expected_mcp_status=503/,'unconfigured Access must fail closed as unavailable');
  assert.ok(boundary.includes('elif [[ -z "$CONFIGURATION_ACCESS_ISSUER" && -z "$CONFIGURATION_ACCESS_AUD" ]]; then'),'an existing Gateway Client ID alone must not enable Configuration Access');
  assert.match(boundary,/\[\[ \"\$status\" == \"\$expected_mcp_status\" \]\]/);
  assert.match(boundary,/\[\[ \"\$status\" == \"401\" \]\]/,'Owner API must reject missing Clerk credentials');
});

test('production release and configuration sync require the Owner for dispatch and rerun', async()=>{
  const {readFileSync}=await import('node:fs');
  const workflow=readFileSync('.github/workflows/release.yml','utf8');
  const gates=[...workflow.matchAll(/github\.actor == 'lirtual' &&\s+github\.triggering_actor == 'lirtual'/g)];
  assert.equal(gates.length,2,'both privileged release jobs must check the current triggering actor');
  const validate=workflow.split('- name: Validate current trusted main without deployment credentials\n')[1]?.split('\n      - name:')[0];
  assert.ok(validate,'manual release source and actor check exists');
  assert.match(validate,/TRIGGERING_ACTOR: \$\{\{ github\.triggering_actor \}\}/);
  assert.match(validate,/GITHUB_ACTOR.*TRIGGERING_ACTOR/s);
});

test('Configuration release attaches reviewed source tag and independently verifies it',async()=>{
 const {readFileSync}=await import('node:fs');
 const workflow=readFileSync('.github/workflows/release.yml','utf8');
 const release=readFileSync('scripts/manual-worker-release.mjs','utf8');
 assert.ok(workflow.includes('if [[ "$SELECTED_WORKER" == "configuration-worker" ]]; then\n              deploy_args+=(--tag "$GITHUB_SHA")'));
 assert.ok(release.includes("if(worker==='configuration-worker'&&options.mode==='readback')"));
 assert.ok(release.includes("version.annotations?.['workers/tag']===options.expectedSourceSha"));
 assert.ok(release.includes('expectedSourceSha: sourceSha'));
});
