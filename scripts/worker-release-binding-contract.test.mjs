import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {readConfiguration,current} from './manual-worker-release.mjs';
import {verifyOrdinaryNativeBindings,nativeRuntimeDigest} from './native-worker-release.mjs';
import {RELEASE_WORKERS} from './select-affected-apps.mjs';

const plain=(name,text)=>({name,type:'plain_text',text});
const secret=name=>({name,type:'secret_text'});
const config=worker=>readConfiguration(worker,readFileSync(new URL('../apps/'+worker+'/wrangler.jsonc',import.meta.url),'utf8'));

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


test('Workflow-only Portal probe validates configuration with no Workflow writes', async () => {
  const {readFileSync}=await import('node:fs');
  const acceptance=readFileSync('.github/workflows/acceptance.yml','utf8');
  const job=acceptance.split('  workflow-mcp-portal-probe:\n')[1]?.split('\n  workflow-github-action-result-cloud:')[0];
  assert.ok(job);
  assert.match(job, /Workflow-only Portal MCP authentication and inline configuration Validate/);
  const source=readFileSync('apps/workflow-mcp-worker/tests/mcp-portal-acceptance.mjs','utf8');
  assert.match(source, /await client\.connect\(transport\)/);
  assert.match(source, /await client\.listTools\(\)/);
  assert.match(source, /\/\(\^\|\[\._-\]\)workflow_validate\$\//);
  assert.match(source, /t\.annotations\?\.readOnlyHint===true/);
  assert.match(source, /t\.annotations\?\.destructiveHint!==true/);
  assert.equal(source.match(/client\.callTool\(/g)?.length,1,'only one Portal tool may be called');
  assert.match(source, /client\.callTool\(\{name:workflow\.name,arguments:\{definition:JSON\.stringify\(definition\)\}\}\)/);
  assert.match(source, /secret:'FEISHU_WEBHOOK'/);
  assert.match(source, /secret:'SPEC_1468_MISSING_ACCEPTANCE'/);
  assert.match(source, /workflow_validate_configuration_diagnostic_mismatch/);
  assert.match(source, /if\(result\.isError\) throw new Error\('workflow_validate_readonly_tool_error'\)/);
  assert.doesNotMatch(source,/workflow_create|workflow_publish|workflow_run|workflow_pause|workflow_delete/);
});


test('production release requires the Owner for dispatch and rerun', async()=>{
  const {readFileSync}=await import('node:fs');
  const workflow=readFileSync('.github/workflows/release.yml','utf8');
  const gates=[...workflow.matchAll(/github\.actor == 'lirtual' &&\s+github\.triggering_actor == 'lirtual'/g)];
  assert.equal(gates.length,1,'production release must check the current triggering actor');
  const validate=workflow.split('- name: Validate current trusted main without deployment credentials\n')[1]?.split('\n      - name:')[0];
  assert.ok(validate,'manual release source and actor check exists');
  assert.match(validate,/TRIGGERING_ACTOR: \$\{\{ github\.triggering_actor \}\}/);
  assert.match(validate,/GITHUB_ACTOR.*TRIGGERING_ACTOR/s);
});

test('all eight retained Worker source declarations use native preservation and minimum required Secrets',()=>{
  assert.equal(RELEASE_WORKERS.length,8);
  for(const worker of RELEASE_WORKERS){
    const source=config(worker);
    assert.equal(source.keep_vars,true,worker);
    assert.deepEqual(source.secrets.required,worker==='mcp-gateway-worker'?
      ['CLERK_SECRET_KEY','CF_ACCESS_CLIENT_SECRET']:['MCP_ACCESS_TOKEN'],worker);
    assert.throws(()=>readConfiguration(worker,JSON.stringify({...source,keep_vars:false})),/ownership|route/);
  }
  const database=config('database-mcp-worker');
  assert.ok(!Object.hasOwn(database.vars,'DATABASE_CONNECTIONS'));
  assert.throws(()=>readConfiguration('database-mcp-worker',JSON.stringify({...database,vars:{...database.vars,DATABASE_CONNECTIONS:'{}'}})),/catalog is native/);
  const gateway=config('mcp-gateway-worker');
  assert.throws(()=>readConfiguration('mcp-gateway-worker',JSON.stringify({...gateway,vars:{...gateway.vars,GATEWAY_ORIGIN:'https://different.invalid'}})),/Gateway release/);
});

test('ordinary release actually reads native latest before publication and exact active version after it',async t=>{
  const worker='ssh-mcp-worker';
  const source=config(worker);
  const old='11111111-1111-4111-8111-111111111111';
  const next='22222222-2222-4222-8222-222222222222';
  const sha='a'.repeat(40);
  const bindings=[secret('MCP_ACCESS_TOKEN'),secret('ENCRYPTION_KEY'),plain('CUSTOM','native'),
    {name:'EDGE_SSH_DB',type:'d1',database_id:source.d1_databases[0].database_id},
    {name:'SSH_OPERATIONS',type:'durable_object_namespace',class_name:'SshOperationsDO',namespace_id:'existing-namespace'}];
  let active=old,latest=old,deployment='before',observed=bindings,tag=sha;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(input,init)=>{
    const path=new URL(typeof input==='string'?input:input.url).pathname;
    calls.push(path);
    assert.ok(!path.endsWith('/settings')&&!path.endsWith('/secrets'),'mutable settings never supply native binding baseline');
    assert.ok(!init?.method||init.method==='GET');
    let result;
    if(path.endsWith('/deployments'))result={deployments:[{id:deployment,versions:[{version_id:active,percentage:100}]}]};
    else if(path.endsWith('/script-settings'))result={observability:{enabled:true,logs:{invocation_logs:true}}};
    else if(path.endsWith('/versions/latest'))result={id:latest,bindings:observed,compatibility_date:source.compatibility_date};
    else if(path.endsWith('/versions/'+active))result={id:active,bindings:observed,compatibility_date:source.compatibility_date,annotations:{'workers/tag':tag}};
    else assert.fail('Unexpected endpoint '+path);
    return Response.json({success:true,result});
  });
  const preflight=()=>current('test-account',worker,'synthetic', {mode:'preflight',sourceConfig:source});
  const previous=await preflight();
  assert.equal(previous.runtimeDigest,nativeRuntimeDigest(bindings));
  assert.ok(calls.some(p=>p.endsWith('/versions/latest')));
  latest=next;
  await assert.rejects(preflight(),/Latest Worker Version differs/);
  latest=old;
  active=next;latest=next;deployment='after';
  await assert.rejects(current('test-account',worker,'synthetic',{mode:'preflight',sourceConfig:source,recheck:true,previous}),/baseline changed/);
  const readback=()=>current('test-account',worker,'synthetic',{mode:'readback',sourceConfig:source,expectedVersionId:next,expectedSourceSha:sha,previous});
  assert.equal((await readback()).version_id,next);
  assert.ok(calls.some(p=>p.endsWith('/versions/'+next)));
  observed=bindings.filter(b=>b.name!=='ENCRYPTION_KEY');
  await assert.rejects(readback(),/configuration changed/);
  observed=bindings;tag='b'.repeat(40);
  await assert.rejects(readback(),/published source tag/);
});
