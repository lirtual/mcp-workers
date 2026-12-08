// Deliberately narrow production acceptance: one temporary result-only Workflow, no deployment.
import assert from 'node:assert/strict';
import { randomUUID, randomBytes, createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { scopedPublicMcpFetch, PRODUCTION_PORTAL_ENDPOINT } from '../src/mcp-public-fetch.ts';
import { toolSchemaDigest } from '../src/plan.ts';
import {workflowReleaseProof,workflowReleaseIO} from '../../../scripts/manual-worker-release.mjs';

const token = process.env.MCP_ACCESS_TOKEN;
assert.ok(token, 'MCP_ACCESS_TOKEN must be present in GitHub Repository');
assert.ok(process.env.CLOUDFLARE_API_TOKEN && process.env.CLOUDFLARE_ACCOUNT_ID,
  'Cloudflare read/cleanup credentials must be present in GitHub Repository');

const cwd = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const base = 'https://workflow.lirtual.dpdns.org';
const client = new Client({ name: 'workflow-production-smoke', version: '0.1.0' });
const transport = new StreamableHTTPClientTransport(new URL(base + '/mcp'), {
  requestInit: { headers: { authorization: 'Bearer ' + token } },
});
const terminal = new Set(['succeeded', 'failed', 'cancelled']);
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const label = randomUUID();
const echo = 'workflow-production-smoke-' + label;
let workflowId;
let runId;
let failure;
let githubPhysicalCompleted = false;
let webhookCredential;
let httpConnectionTouched=false;

function sql(statement) {
  // stdout contains JSON only; do not log credentials, SQL args or Wrangler internals.
  const output = execFileSync('pnpm', ['exec', 'wrangler', 'd1', 'execute',
    'workflow-mcp-db', '--remote', '--json', '--command', statement], {
    cwd, encoding: 'utf8', timeout: 45_000,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const parsed = JSON.parse(output);
  assert.ok(Array.isArray(parsed) && parsed[0]?.success, 'Remote D1 statement failed');
  return parsed[0].results ?? [];
}
function quotedId(id) {
  assert.match(id, uuid, 'invalid generated Workflow ID');
  return "'" + id + "'";
}
function workflowRows() {
  const id = quotedId(workflowId);
  return sql(`SELECT outcome FROM runs WHERE workflow_id = ${id}`);
}
function cleanup() {
  if (!workflowId) return;
  const id = quotedId(workflowId);
  const runs = workflowRows();
  if (runs.some(r => !terminal.has(r.outcome))) {
    throw Error('Refusing to delete temporary records: nonterminal Run still exists');
  }
  if((process.env.WORKFLOW_GITHUB_SMOKE==='true' || process.env.WORKFLOW_ACTION_TASK_SMOKE==='true') && runId && !githubPhysicalCompleted)
    throw Error('Refusing GitHub cleanup until physical GitHub Job is completed');
  if(process.env.WORKFLOW_GITHUB_SMOKE==='true' || process.env.WORKFLOW_ACTION_TASK_SMOKE==='true'){
    sql('DELETE FROM callback_receipts WHERE attempt_id IN (SELECT attempt_id FROM step_attempts WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ' + id + '))');
    sql('DELETE FROM step_attempts WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ' + id + ')');
  }
  // Revoke-safe one-shot MCP calls now retain their own D1 reservation.
  sql(`DELETE FROM mcp_dispatch_fences WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ${id})`);
  // Foreign-key order; scoped by the server-returned random Workflow UUID.
  sql(`DELETE FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ${id})`);
  sql(`DELETE FROM runs WHERE workflow_id = ${id}`);
  sql(`DELETE FROM workflow_versions WHERE workflow_id = ${id}`);
  sql(`DELETE FROM workflows WHERE id = ${id}`);
  const rows = sql(`SELECT
    (SELECT count(*) FROM workflows WHERE id = ${id}) AS workflows,
    (SELECT count(*) FROM workflow_versions WHERE workflow_id = ${id}) AS versions,
    (SELECT count(*) FROM runs WHERE workflow_id = ${id}) AS runs,
    (SELECT count(*) FROM run_steps WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ${id})) AS steps,
    (SELECT count(*) FROM mcp_dispatch_fences WHERE run_id IN (SELECT id FROM runs WHERE workflow_id = ${id})) AS mcp_fences`);
  assert.ok(rows.length === 1 && Object.values(rows[0]).every(n => n === 0),
    'Temporary D1 rows were not fully removed');
  console.log('CLEANUP_OK: temporary Workflow, versions, Runs and Steps are absent from D1');
}
async function tool(name, args) {
  const response = await client.callTool({ name, arguments: args });
  assert.ok(response.content?.[0]?.text, name + ' returned no text');
  const value = JSON.parse(response.content[0].text);
  assert.notEqual(response.isError, true, name + ' returned MCP error: ' + JSON.stringify(value));
  return value;
}
async function runSmoke() {
  // This smoke emits only local results. Do not let preserved indeterminate
  // external-effect receipts permanently block an unrelated, isolated Run.
  // Keep the stricter no-ambiguous-Run preflight in all external-effect smokes.
  const active = sql(`SELECT count(*) AS n FROM runs
    WHERE outcome IN ('queued','running')`);
  assert.equal(active[0]?.n, 0, 'Production has active Runs: smoke aborted before writes');

  await client.connect(transport);
  const listed = await client.listTools();
  for (const name of ['workflow_create', 'workflow_validate', 'workflow_publish',
    'workflow_run', 'workflow_status', 'workflow_result']) {
    assert.ok(listed.tools.some(t => t.name === name), 'Missing Workflow tool ' + name);
  }
  assert.ok(!listed.tools.some(t => /s2|webhook|github/i.test(t.name)),
    'Unexpected MCP/GitHub tool exposed');

  // Reuse the existing authenticated native acceptance and cleanup pipeline
  // for a two-stage pure Foreach, retaining a normal final emit Step.
  const definition = {
    version: 1, name: echo, inputs: { items: ['A','B'], subject: echo },
    steps: [
      { id: 'each', flow: 'foreach', items: { ref: 'inputs.items' }, max_items: 2,
        template: { steps: [
          { id: 'prepare', uses: 'result.emit',
            with: { data: { value: { ref: 'item.value' }, index: { ref: 'item.index' } } } },
          { id: 'finish', uses: 'result.emit',
            with: { data: { ref: 'steps.prepare.output.value' } } },
        ] } },
      { id: 'report', needs: ['each'], uses: 'result.emit',
        with: { data: { ref: 'inputs.subject' } } },
    ],
  };
  const draft = await tool('workflow_create', { definition: JSON.stringify(definition) });
  workflowId = draft.workflow_id;
  assert.match(workflowId, uuid);
  assert.equal(draft.state, 'draft');
  assert.equal(draft.draft_revision, 1);
  assert.equal((await tool('workflow_validate', { workflow_id: workflowId, revision: 1 })).valid, true);
  const published = await tool('workflow_publish', { workflow_id: workflowId, expected_revision: 1 });
  assert.ok(published.published_version_id);
  const inputs = { subject: echo, items: ['A','B'] };
  const key = 'prod-smoke-' + label;
  const started = await tool('workflow_run', {
    workflow_id: workflowId, inputs, idempotency_key: key,
  });
  runId = started.run_id;
  assert.match(runId, uuid);
  assert.equal(started.published_version_id, published.published_version_id);
  const replay = await tool('workflow_run', {
    workflow_id: workflowId, inputs, idempotency_key: key,
  });
  assert.equal(replay.run_id, runId, 'Idempotency must reuse the Run');

  let status;
  for (let attempt = 0; attempt < 60; attempt++) {
    status = await tool('workflow_status', { run_id: runId });
    if (terminal.has(status.status) || status.status === 'indeterminate') break;
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  assert.equal(status?.status, 'succeeded', 'Native Workflow did not successfully finish');
  assert.equal(status.steps.length, 6);
  for(const id of ['each','each_0_prepare','each_0_finish',
    'each_1_prepare','each_1_finish','report'])
    assert.equal(status.steps.find(s => s.step_id === id)?.status, 'succeeded', id);
  const result = await tool('workflow_result', { run_id: runId });
  assert.equal(result.result, echo);
  const saved = sql("SELECT output FROM run_steps WHERE run_id = " +
    quotedId(runId) + " AND step_id = 'each'");
  assert.deepEqual(JSON.parse(saved[0]?.output ?? 'null'), ['A','B'],
    'Only the item-local second stage output should be collected');
  console.log('MULTI_EMIT_FOREACH_PRODUCTION_OK: four checkpointed native children, immutable item-local outputs, all D1 Steps terminal');
  console.log('SMOKE_OK: authenticated Draft → Validate → Publish → Run → Result; idempotency and result verified');
  console.log('Verified Workflow ID:', workflowId);
  console.log('Verified Run ID:', runId);
}
async function runS2Smoke() {
  // The exact production Portal and tool/schema must be explicitly approved.
  const pair = { clientId:process.env.WORKFLOW_MCP_PORTAL_CLIENT_ID,
    clientSecret:process.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET };
  assert.ok(pair.clientId && pair.clientSecret, 'Production Portal secrets missing');
  // This path invokes only a pinned, approved read-only Portal tool.
  // Historical indeterminate external effects are preserved for reconciliation,
  // but must not block an unrelated isolated read-only acceptance forever.
  // Still reject every currently active Run before creating test records.
  const active = sql("SELECT count(*) AS n FROM runs WHERE outcome IN ('queued','running')");
  assert.equal(active[0]?.n,0,'Production has active Runs: smoke aborted before writes');
  const portal = new Client({name:'workflow-mcp-production-contract',version:'0.1.0'});
  const portalTransport = new StreamableHTTPClientTransport(new URL(PRODUCTION_PORTAL_ENDPOINT),{
    fetch:scopedPublicMcpFetch(PRODUCTION_PORTAL_ENDPOINT,fetch,pair,PRODUCTION_PORTAL_ENDPOINT),
  });
  let candidate;
  try{
    await portal.connect(portalTransport);
    candidate=(await portal.listTools()).tools.find(t=>t.name==='ima_list_notebooks');
    assert.ok(candidate?.annotations?.readOnlyHint===true &&
      candidate.annotations?.destructiveHint!==true,'IMA read-only tool unavailable');
  }finally{await portal.close().catch(()=>{});}
  await client.connect(transport);
  const definition={version:1,name:'workflow-mcp-production-smoke-'+label,
    steps:[
      {id:'read',uses:'mcp.call',with:{
        endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'ima_list_notebooks',
        scope:'read',arguments:{limit:1},input_schema:candidate.inputSchema,
        ...(candidate.outputSchema?{output_schema:candidate.outputSchema}:{})
      }},
      // Reuse the same reviewed Portal grant; each item runs a pure
      // prepare Step followed by a real read-only MCP call consuming its
      // previously checkpointed result. No new test worker or endpoint.
      {id:'each',flow:'foreach',items:{ref:'inputs.limits'},max_items:2,
        template:{steps:[
          {id:'prepare',uses:'result.emit',with:{data:{ref:'item.value'}}},
          {id:'list',uses:'mcp.call',with:{
            endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'ima_list_notebooks',
            scope:'read',arguments:{limit:{ref:'steps.prepare.output'}},
            input_schema:candidate.inputSchema,
            ...(candidate.outputSchema?{output_schema:candidate.outputSchema}:{})
          }},
        ]}},
      {id:'emit',needs:['read','each'],uses:'result.emit',
        with:{data:{direct:{ref:'steps.read.output'},mapped:{ref:'steps.each.output'}}}},
    ]};
  const draft=await tool('workflow_create',{definition:JSON.stringify(definition)});
  workflowId=draft.workflow_id;
  assert.match(workflowId,uuid);
  const checked=await tool('workflow_validate',{workflow_id:workflowId,revision:1});
  assert.equal(checked.valid,true);
  assert.deepEqual(checked.required_approvals,[{
    endpoint:PRODUCTION_PORTAL_ENDPOINT,tool:'ima_list_notebooks',scope:'read',
    schema_digest:await toolSchemaDigest(candidate.inputSchema,candidate.outputSchema),
  }]);
  const publish=await tool('workflow_publish',{workflow_id:workflowId,expected_revision:1,
    approved_operations:checked.required_approvals,accept_target_risks:true});
  assert.ok(publish.published_version_id);
  const opts={workflow_id:workflowId,inputs:{limits:[1,1]},
    idempotency_key:'mcp-prod-smoke-'+label};
  const started=await tool('workflow_run',opts);
  runId=started.run_id;
  assert.match(runId,uuid);
  assert.equal((await tool('workflow_run',opts)).run_id,runId);
  let outcome;
  for(let i=0;i<90;i++){
    // Read-only result requests may time out; never retry workflow_run.
    try{outcome=await tool('workflow_result',{run_id:runId});}
    catch(error){
      if(!/Request timed out/i.test(String(error))||i>=89)throw error;
      await new Promise(r=>setTimeout(r,1500));
      continue;
    }
    if(terminal.has(outcome.status)||outcome.status==='indeterminate')break;
    await new Promise(r=>setTimeout(r,1000));
  }
  assert.equal(outcome?.status,'succeeded','Production MCP Workflow did not finish successfully');
  assert.equal(outcome.steps.length,7);
  assert.ok(outcome.steps.every(s=>s.status==='succeeded'));
  assert.ok(Array.isArray(outcome.result?.direct?.content),'No static read-only MCP result');
  assert.equal(outcome.result?.mapped?.length,2,'Bounded Foreach result missing');
  assert.ok(outcome.result.mapped.every(x=>Array.isArray(x?.content)),
    'One dynamic MCP child result missing');
  for(const id of ['each','each_0_prepare','each_0_list','each_1_prepare','each_1_list','read','emit'])
    assert.equal(outcome.steps.find(s=>s.step_id===id)?.status,'succeeded',id);
  console.log('MULTI_MCP_FOREACH_PRODUCTION_OK: pinned Portal + per-item prepare result + read-only MCP, native arg checkpoints, published grant and scoped cleanup');
  console.log('MCP_PRODUCTION_SMOKE_OK: pinned Portal + static and bounded dynamic read-only MCP + published Workflow + replay + scoped cleanup');
}

async function runGitHubActionContractSmoke(workflowName) {
  // The only public GitHub Task currently downloads and uploads files. Exercise
  // Catalog → Validate → exact Publish without dispatching that external action.
  const outstanding=sql("SELECT count(*) AS n FROM runs WHERE outcome NOT IN ('succeeded','failed','cancelled')");
  assert.equal(outstanding[0]?.n,0,'Production has nonterminal Runs: GitHub contract smoke aborted');
  await client.connect(transport);
  const catalog=await tool('workflow_action_list',{});
  const candidates=catalog.actions.filter(a=>
    a.action_id==='github.download' && a.name==='download' &&
    a.type==='task' && a.availability==='available');
  assert.equal(candidates.length,1,'Expected one available public GitHub Task');
  const found=candidates[0];
  assert.equal(found.output_schema_status,'none');
  assert.equal(found.input_schema.properties.batch_json.type,'string');
  assert.ok(found.input_schema.required.includes('batch_json'));

  const definition={version:1,name:workflowName+'-'+label,steps:[{
    id:'download',uses:'action.run',with:{
      action_id:found.action_id,input:{batch_json:'{}'},
    },
  }]};
  const draft=await tool('workflow_create',{definition:JSON.stringify(definition)});
  workflowId=draft.workflow_id;
  assert.match(workflowId,uuid);
  const checked=await tool('workflow_validate',{workflow_id:workflowId,revision:1});
  assert.equal(checked.valid,true);
  const approvals=checked.required_action_approvals;
  assert.deepEqual(checked.reviewed_actions,approvals);
  assert.equal(approvals.length,1);
  assert.equal(approvals[0].executor,'github');
  assert.equal(approvals[0].type,'task');
  assert.equal(Object.hasOwn(approvals[0],'action_id'),false);
  const denied=await client.callTool({name:'workflow_publish',arguments:{
    workflow_id:workflowId,expected_revision:1,
  }});
  assert.equal(denied.isError,true,'Missing exact Action approval must be rejected');
  const approved=await tool('workflow_publish',{
    workflow_id:workflowId,expected_revision:1,approved_actions:approvals,
  });
  assert.ok(approved.published_version_id);
  assert.equal(sql('SELECT count(*) AS n FROM runs WHERE workflow_id='+quotedId(workflowId))[0]?.n,0,
    'Contract smoke must not dispatch the external download/upload Task');
  console.log('GITHUB_ACTION_CONTRACT_SMOKE_OK: public Catalog, native name, input schema, exact approval and Publish; no Task dispatch');
}

async function runS3Smoke() {
  await runGitHubActionContractSmoke('workflow-github-contract-smoke');
}

async function runActionTaskSmoke() {
  await runGitHubActionContractSmoke('workflow-action-contract-smoke');
}

async function runWebhookSmoke() {
  const outstanding=sql("SELECT count(*) AS n FROM runs WHERE outcome NOT IN ('succeeded','failed','cancelled')");
  assert.equal(outstanding[0]?.n,0,'Nonterminal production Run blocks acceptance');
  await client.connect(transport);
  webhookCredential=randomBytes(32).toString('base64url');
  assert.equal(webhookCredential.length,43);
  const tokenHash=createHash('sha256').update(webhookCredential).digest('hex');
  const definition={version:1,name:'webhook-production-smoke-'+label,
    inputs:{payload:null},
    triggers:[{type:'webhook',token_sha256:tokenHash}],
    steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.payload'}}}]};
  const checked=await tool('workflow_validate',{definition:JSON.stringify(definition)});
  assert.equal(checked.valid,true);
  const draft=await tool('workflow_create',{definition:JSON.stringify(definition)});
  workflowId=draft.workflow_id;
  assert.match(workflowId,uuid);
  const published=await tool('workflow_publish',{workflow_id:workflowId,expected_revision:1});
  assert.ok(published.published_version_id);

  const endpoint=base+'/triggers/webhook/'+workflowId;
  async function deliver(payload,eventId,credential=webhookCredential){
    return fetch(endpoint,{
      method:'POST',redirect:'manual',signal:AbortSignal.timeout(15000),
      headers:{authorization:'Bearer '+credential,'content-type':'application/json',
        'x-workflow-event-id':eventId},
      body:JSON.stringify({payload}),
    });
  }
  const wrong=await deliver(echo,'untrusted-'+label,randomBytes(32).toString('base64url'));
  assert.equal(wrong.status,401,'Wrong token must not admit a Run');
  assert.equal(workflowRows().length,0,'Wrong token changed D1');

  const stableId='webhook-smoke-'+label;
  const first=await deliver(echo,stableId);
  assert.equal(first.status,202,'First authenticated event must be accepted');
  const firstRun=await first.json();
  runId=firstRun.run_id;
  assert.match(runId,uuid);
  assert.equal(firstRun.published_version_id,published.published_version_id);
  assert.equal(firstRun.deduplication,'stable_event_id');
  const replay=await deliver(echo,stableId);
  assert.equal(replay.status,200,'Duplicate stable event should replay');
  assert.equal((await replay.json()).run_id,runId,'Duplicate event dispatched another Run');
  assert.equal(workflowRows().length,1,'Duplicate event inserted an extra Run');
  assert.equal((await deliver('different',stableId)).status,409,
    'Changing an admitted event payload must conflict');
  const second=await deliver(echo,'distinct-'+label);
  assert.equal(second.status,202);
  const secondRun=await second.json();
  assert.notEqual(secondRun.run_id,runId);
  assert.equal(workflowRows().length,2,'Distinct stable event must create a new Run');

  for(const id of [runId,secondRun.run_id]){
    let result;
    for(let attempt=0;attempt<60;attempt++){
      result=await tool('workflow_result',{run_id:id});
      if(terminal.has(result.status)||result.status==='indeterminate')break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    assert.equal(result?.status,'succeeded','Webhook Run not terminal success');
    assert.equal(result.result,echo);
    assert.deepEqual(result.steps.map(x=>x.status),['succeeded']);
  }
  const rows=sql(`SELECT DISTINCT version_id,admission_key,outcome FROM runs WHERE workflow_id=${quotedId(workflowId)}`);
  assert.equal(rows.length,2);
  assert.ok(rows.every(x=>x.version_id===published.published_version_id &&
    x.outcome==='succeeded' && /^webhook-[a-f0-9]{64}$/.test(x.admission_key)));

  await tool('workflow_pause',{workflow_id:workflowId});
  assert.equal((await deliver(echo,'paused-'+label)).status,409,
    'Paused published plan must not admit events');
  assert.equal(workflowRows().length,2);
  console.log('WEBHOOK_PRODUCTION_SMOKE_OK: wrong-token denied, duplicate stable event deduplicated, two immutable-version Runs succeeded, pause protected');
}

async function runHttpSmoke(){
  // Real Cloudflare Worker egress; only owner-approved public HTTPS GET,
  // and no effect-producing POST or live user business operation.
  const active=sql("SELECT count(*) AS n FROM runs WHERE outcome IN ('queued','running')");
  assert.equal(active[0]?.n,0,'HTTP acceptance blocked by active production Runs');
  const otherHttp=sql("SELECT count(*) AS n FROM workflows w JOIN workflow_versions v ON w.active_version_id=v.id WHERE w.state='active' AND w.deleted_at IS NULL AND instr(v.plan,'http.request')>0");
  assert.equal(otherHttp[0]?.n,0,'HTTP acceptance requires no existing active HTTP Plans');
  await client.connect(transport);
  const tools=(await client.listTools()).tools;
  for(const name of ['workflow_connection_status','workflow_connection_revoke',
    'workflow_connection_enable','workflow_validate','workflow_publish']){
    assert.ok(tools.some(t=>t.name===name),'HTTP acceptance missing tool '+name);
  }
  const initial=await tool('workflow_connection_status',{target:'http'});
  assert.equal(initial.state,'enabled','HTTP Connection must start enabled');
  const definition={version:1,name:'spec176-http-acceptance-'+label,
    steps:[{id:'fetch',uses:'http.request',
      with:{url:'https://example.com/',method:'GET'}}]};
  const invalid=await tool('workflow_validate',{definition:JSON.stringify({
    ...definition,steps:[{id:'fetch',uses:'http.request',
      with:{url:'https://127.0.0.1/',method:'GET'}}]})});
  assert.equal(invalid.valid,false,'Private IP must be rejected before Publish');
  const draft=await tool('workflow_create',{definition:JSON.stringify(definition)});
  workflowId=draft.workflow_id;
  assert.match(workflowId,uuid);
  const validated=await tool('workflow_validate',{workflow_id:workflowId,revision:1});
  assert.equal(validated.valid,true);
  const grant=[{url:'https://example.com/',method:'GET'}];
  assert.deepEqual(validated.required_http_operations,grant);
  // A Draft and a URL are not authorization.
  const denied=await client.callTool({name:'workflow_publish',arguments:{
    workflow_id:workflowId,expected_revision:1}});
  assert.equal(denied.isError,true,'Publish without explicit HTTP grant must fail');
  const approval={workflow_id:workflowId,expected_revision:1,
    approved_http_operations:grant,approve_http_execution:true,accept_target_risks:true};
  const first=await tool('workflow_publish',approval);
  assert.match(first.published_version_id,uuid);
  async function checkedRun(suffix,expected,code){
    const started=await tool('workflow_run',{workflow_id:workflowId,
      idempotency_key:'spec176-http-'+suffix+'-'+label});
    runId=started.run_id;
    assert.match(runId,uuid);
    let state;
    for(let n=0;n<90;n++){
      state=await tool('workflow_status',{run_id:runId});
      if(terminal.has(state.status)||state.status==='indeterminate')break;
      await new Promise(resolve=>setTimeout(resolve,1000));
    }
    assert.equal(state?.status,expected,'HTTP Run did not reach expected terminal state '+suffix);
    const entry=state.steps?.find(x=>x.step_id==='fetch');
    assert.equal(entry?.status,expected,'HTTP Step did not match terminal state '+suffix);
    if(code)assert.equal(entry.error_code,code,'Unexpected HTTP denial code');
    if(expected==='succeeded'){
      const out=await tool('workflow_result',{run_id:runId});
      assert.equal(out.status,'succeeded');
      assert.equal(out.result?.status,200);
      assert.equal(out.result?.ok,true);
    }
    return started;
  }
  await checkedRun('initial','succeeded');
  // Independently revoke *only* the HTTP Connection. The preflight proved no
  // other active HTTP Plan, while existing MCP Portal grants remain unchanged.
  httpConnectionTouched=true;
  const revoked=await tool('workflow_connection_revoke',{target:'http'});
  assert.equal(revoked.state,'revoked');
  assert.equal(revoked.generation,initial.generation+1);
  await checkedRun('revoked','failed','http_dispatch_not_authorized');
  const enabled=await tool('workflow_connection_enable',{target:'http'});
  assert.equal(enabled.state,'enabled');
  assert.equal(enabled.generation,revoked.generation);
  await checkedRun('stale','failed','http_dispatch_not_authorized');
  const fresh=await tool('workflow_publish',approval);
  assert.notEqual(fresh.published_version_id,first.published_version_id,
    'Re-enable must not revive or recycle the old Published Plan');
  await checkedRun('fresh','succeeded');
  const fenced=sql(`SELECT generation FROM mcp_dispatch_fences
    WHERE run_id IN (SELECT id FROM runs WHERE workflow_id=${quotedId(workflowId)})
    ORDER BY created_at`);
  assert.equal(fenced.length,2,'Only successful HTTP Runs reserve effects');
  assert.deepEqual(fenced.map(x=>x.generation).sort((a,b)=>a-b),
    [initial.generation,enabled.generation]);
  console.log('SPEC176_HTTP_PRODUCTION_PASS: public GET, private IP denied, grants enforced, revoke/stale plan denied, explicit republish restored, two durable fences');
}

async function checkRetiredToolCatalog(){
  await client.connect(transport);
  const tools=(await client.listTools()).tools;
  assert.equal(tools.length,19,'Workflow MCP tool count drift');
  assert.ok(!tools.some(t=>t.name==='workflow_session_data_get'),'retired tool present');
}

try {
  await (process.env.WORKFLOW_RETIRED_TOOLS_SMOKE==='true'?checkRetiredToolCatalog():
    process.env.WORKFLOW_ACTION_TASK_SMOKE==='true'?runActionTaskSmoke():
    process.env.WORKFLOW_GITHUB_SMOKE==='true'?runS3Smoke():
    process.env.WORKFLOW_MCP_SMOKE==='true'?runS2Smoke():
    process.env.WORKFLOW_HTTP_SMOKE==='true'?runHttpSmoke():
    process.env.WORKFLOW_WEBHOOK_SMOKE==='true'?runWebhookSmoke():runSmoke());
} catch (e) {
  failure = e;
  if(process.env.WORKFLOW_RETIRED_TOOLS_SMOKE==='true')console.error('RETIRED_TOOL_ACCEPTANCE_FAILED');
  else console.error('SMOKE_FAILED:', String(e?.message ?? e).replaceAll(token, '[redacted]').replaceAll(webhookCredential ?? '__no_webhook_credential__', '[redacted]'));
} finally {
  if(process.env.WORKFLOW_HTTP_SMOKE==='true' && httpConnectionTouched){
    try{
      const restored=await tool('workflow_connection_enable',{target:'http'});
      if(restored.state!=='enabled')throw Error('HTTP Connection not restored');
      console.log('HTTP_CONNECTION_RESTORED');
    }catch(e){
      failure ??= e;
      console.error('HTTP_CONNECTION_RESTORE_FAILED: requires owner verification');
    }
  }
  try { await client.close(); } catch { /* No successful state assumed from close */ }
  try { cleanup(); } catch (e) {
    failure ??= e;
    console.error('CLEANUP_FAILED:', String(e?.message ?? e).replaceAll(token, '[redacted]').replaceAll(webhookCredential ?? '__no_webhook_credential__', '[redacted]'));
    if (workflowId) console.error('Manual follow-up Workflow ID:', workflowId);
  }
}
if (failure) process.exitCode = 1;
