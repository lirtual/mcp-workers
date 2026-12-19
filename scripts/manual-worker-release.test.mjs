import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptExists, activeVersion, parseWranglerVersion, verifyPublishedVersion, verifyWorkflowReleaseConfig, verifyDatabaseCutoverSource, verifyDatabaseHyperdriveSource, retryReleaseReadback, readConfiguration, workflowReleaseIO } from "./manual-worker-release.mjs";

const required = [
  { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
  { name: "RAINDROP_ACCESS_TOKEN", type: "secret_text" },
];
const secretList = [{ name: "MCP_ACCESS_TOKEN" }, { name: "RAINDROP_ACCESS_TOKEN" }];
const goodSettings = { bindings: required, observability: { enabled: true, logs: { invocation_logs: true } } };


test("Workflow deployment readback retries only bounded propagation or read-only Cloudflare 5xx", async () => {
  let count = 0;
  const intervals = [];
  const result = await retryReleaseReadback(async () => {
    count++;
    if (count <= 2) throw Error("Required Secret binding missing: MCP_ACCESS_TOKEN");
    return { ready: true };
  }, async ms => {intervals.push(ms);});
  assert.deepEqual(result,{ready:true});
  assert.equal(count,3);
  assert.deepEqual(intervals,[2000,2000]);

  let immediate = 0;
  await assert.rejects(retryReleaseReadback(async () => {
    immediate++;
    throw Error("Workflow Action OIDC audience drift");
  }, async () => {throw Error("must not sleep");}), /OIDC audience drift/);
  assert.equal(immediate,1);

  let versions = 0;
  const expected = "11111111-1111-4111-8111-111111111111";
  const previous = {mode:"update",version_id:"00000000-0000-4000-8000-000000000000",
    deployment_id:"old-deployment"};
  const verified = await retryReleaseReadback(async () => {
    versions++;
    const observed = {version_id:versions < 3 ? previous.version_id : expected,
      deployment_id:versions < 3 ? previous.deployment_id : "new-deployment"};
    verifyPublishedVersion(previous,observed,expected);
    return observed;
  }, async () => {});
  assert.equal(verified.version_id,expected);
  assert.equal(versions,3);

  let max = 0;
  await assert.rejects(retryReleaseReadback(async () => {
    max++;
    throw Error("Required runtime Secret missing: WORKFLOW_MCP_PORTAL_CLIENT_SECRET");
  }, async () => {}), /runtime Secret missing/);
  assert.equal(max,6);

  // Post-deploy Cloudflare returned HTTP 500 for /secrets in protected run
  // #41206153826. No permission exception or production-binding bypass.
  let transient500 = 0;
  const recovered = await retryReleaseReadback(async () => {
    transient500++;
    if (transient500 < 3) throw Error("Cloudflare read-only /secrets HTTP 500");
    return {verified:true};
  }, async () => {});
  assert.deepEqual(recovered,{verified:true});
  assert.equal(transient500,3);

  for (const msg of ["Cloudflare read-only /secrets HTTP 401",
    "Cloudflare read-only /settings HTTP 403",
    "Cloudflare read-only /secrets HTTP 404",
    "Cloudflare read-only /unknown HTTP 503",
    "Workflow Portal Client ID must be exactly one plaintext Variable"]){
    let calls=0;
    await assert.rejects(retryReleaseReadback(async () => {
      calls++;throw Error(msg);
    }, async () => {throw Error("must not pause");}), err=>err.message===msg);
    assert.equal(calls,1,msg);
  }

  let exhausted=0;
  await assert.rejects(retryReleaseReadback(async () => {
    exhausted++;
    throw Error("Cloudflare read-only /script-settings HTTP 503");
  }, async () => {}), /HTTP 503/);
  assert.equal(exhausted,6);
});

test("fresh Workflow candidate retries only exact GET 404 and fails closed on other outcomes", async t => {
  const {readNewWorkflowVersion}=await import('./manual-worker-release.mjs');
  const candidate='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const worker='b'.repeat(32),account='c'.repeat(32);
  const calls=[],pauses=[];
  let responses=[];
  const fetchMock=t.mock.method(globalThis,'fetch',async(url,options)=>{
    calls.push({url,method:options.method,body:options.body});
    const next=responses.shift();
    if(next instanceof Error)throw next;
    assert.ok(next,'unexpected request');
    return next;
  });
  const missing=()=>new Response('',{status:404});
  const good=()=>Response.json({success:true,result:{id:candidate,modules:[]}});
  const read=()=>readNewWorkflowVersion(account,'fixture-token',worker,candidate,true,async ms=>{pauses.push(ms);});
  responses=[missing(),missing(),good()];
  assert.deepEqual(await read(),{id:candidate,modules:[]});
  assert.equal(calls.length,3);
  assert.deepEqual(pauses,[4000,4000]);
  assert.ok(calls.every(c=>c.method==='GET'&&c.body===undefined&&c.url.endsWith('/workers/'+worker+'/versions/'+candidate+'?include=modules,sourcemaps')));
  for(const status of [401,403,429,500]){
    calls.length=pauses.length=0;responses=[new Response('',{status}),good()];
    await assert.rejects(read(),new RegExp('GET .* HTTP '+status));
    assert.equal(calls.length,1);
    assert.equal(pauses.length,0);
  }
  for(const response of [Response.json({success:false,result:null}),Response.json({success:true,result:{id:'different'}}),new Error('network unavailable')]){
    calls.length=pauses.length=0;responses=[response,good()];
    await assert.rejects(read());
    assert.equal(calls.length,1);
    assert.equal(pauses.length,0);
  }
  calls.length=pauses.length=0;responses=Array.from({length:8},missing);
  await assert.rejects(read(),/new version readback HTTP 404 after bounded wait/);
  assert.equal(calls.length,8);
  assert.equal(pauses.length,7);
  assert.equal(fetchMock.mock.callCount(),18);
});

test("candidate readback time budget includes time spent on requests", async t => {
  const {readNewWorkflowVersion}=await import('./manual-worker-release.mjs');
  let now=0,calls=0;
  const pauses=[];
  t.mock.method(Date,'now',()=>now);
  t.mock.method(globalThis,'fetch',async()=>{
    calls++;now+=12_000;
    return new Response('',{status:404});
  });
  await assert.rejects(readNewWorkflowVersion('a'.repeat(32),'fixture-token','b'.repeat(32),
    'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',true,async ms=>{pauses.push(ms);now+=ms;}),
    /new version readback HTTP 404 after bounded wait/);
  assert.equal(calls,2);
  assert.deepEqual(pauses,[4000,2000]);
  assert.equal(now,30_000);
});


test("Active-version readback requires exactly one 100 percent version", () => {
  const good = { deployments: [{ id: "deployment-one", versions: [{ version_id: "version-one", percentage: 100 }] }] };
  assert.deepEqual(activeVersion(good), { deployment_id: "deployment-one", version_id: "version-one" });
  assert.throws(() => activeVersion({ deployments: [] }), /unambiguous/);
  assert.throws(() => activeVersion({ deployments: [{ id: "mixed", versions: [
    { version_id: "a", percentage: 50 }, { version_id: "b", percentage: 50 },
  ] }] }), /unambiguous/);
});

test('retired Workers are rejected by source release preflight',()=>{
  for(const worker of ['ima-mcp-worker','configuration-worker'])
    assert.throws(()=>readConfiguration(worker,'{}'),/Release target not enabled/);
});


test("Wrangler Prepare failure diagnostic reports only stage and error code", () => {
  const dir = mkdtempSync(join(tmpdir(), "worker-release-safe-diagnostic-"));
  const log = join(dir, "wrangler.log");
  try {
    writeFileSync(log, "Secret=confidential-sample\nCloudflare error code: 10000\n");
    const result = spawnSync(process.execPath,
      ["scripts/manual-worker-release.mjs", "diagnostic", log, "prepare"],
      { encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.match(result.stderr, /Wrangler diagnostic: stage=prepare; code=10000/);
    assert.doesNotMatch(result.stderr, /confidential-sample|Secret=/);
    assert.equal(result.stdout, "");
    const legacy = spawnSync(process.execPath,
      ["scripts/manual-worker-release.mjs", "diagnostic", log],
      { encoding: "utf8" });
    assert.equal(legacy.status, 0);
    assert.match(legacy.stderr, /stage=deploy; code=10000/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("Wrangler output requires a parseable release id, not upload-only success", () => {
  const id = "12345678-1234-4234-8234-123456789abc";
  assert.equal(parseWranglerVersion("Current Version ID: " + id), id);
  assert.throws(() => parseWranglerVersion("Uploaded script"), /release Version ID/);
});

test("Wrangler 4.151 versioned bulk Secret cleanup parses exactly one candidate UUID", () => {
  const id = 'c28c0af8-e773-4400-9106-425779932fcf';
  const other = '6e6bdc39-dce9-4549-be78-c853c98e6853';
  assert.equal(parseWranglerVersion('✨ Success! Created version ' + id +
    ' with 0 secrets created and 3 secrets deleted.\n' +
    '➡️ To deploy this version use wrangler versions deploy.'), id);
  assert.equal(parseWranglerVersion('Current Version ID: '+id+'\n' +
    '✨ Success! Created version '+id+' with 0 secrets created and 3 secrets deleted.'), id);
  for (const invalid of [
    'Uploaded script '+id, 'Created version '+id,
    'Success! Created version '+id, 'Success! Created version abc with 0 secrets created',
    'Current Version ID: '+id+'\nSuccess! Created version '+other+' with 0 secrets created',
  ]) assert.throws(() => parseWranglerVersion(invalid), /unique release Version ID/);
});

test("readback must match exact newly published Wrangler version", () => {
  const old = { version_id: "00000000-0000-4000-8000-000000000000", deployment_id: "old" };
  const id = "12345678-1234-4234-8234-123456789abc";
  const current = { version_id: id, deployment_id: "new" };
  assert.equal(verifyPublishedVersion(old, current, id), true);
  assert.throws(() => verifyPublishedVersion(old, current, "22222222-2222-4222-8222-222222222222"), /does not match/);
  assert.throws(() => verifyPublishedVersion(old, current, ""), /missing or malformed/);
  assert.throws(() => verifyPublishedVersion(old, current, undefined), /missing or malformed/);
  assert.throws(() => verifyPublishedVersion(old, old, old.version_id), /did not change/);
  assert.equal(verifyPublishedVersion({ mode: "bootstrap" }, current, id), true);
  assert.throws(() => verifyPublishedVersion({ mode: "bootstrap" }, current,
    "22222222-2222-4222-8222-222222222222"), /does not match/);
});

test("manual release scope stages the pinned Agent only for Remote Control", () => {
  const workflow = readFileSync(new URL("../.github/workflows/ci.yml", import.meta.url), "utf8");
  assert.ok(workflow.includes("      - id: scope\n") && workflow.includes("        run: node scripts/select-affected-apps.mjs"), "manual scope entry exists");
  const selector = new URL("./select-affected-apps.mjs", import.meta.url);
  function runManual(worker, ref = "refs/heads/main") {
    const dir = mkdtempSync(join(tmpdir(), "remote-release-scope-"));
    const output = join(dir, "outputs");
    try {
      execFileSync(process.execPath, [selector.pathname], {
        env: { ...process.env, EVENT_NAME: "workflow_dispatch", MANUAL_WORKER: worker,
          MANUAL_REF: ref, BEFORE_SHA: "", PR_BASE_SHA: "",
          GITHUB_OUTPUT: output, GITHUB_SHA: "not-read-for-manual" },
        encoding: "utf8",
      });
      return readFileSync(output, "utf8");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  for (const worker of ["remote-control-mcp-worker", "database-mcp-worker",
    "raindrop-mcp-worker", "ssh-mcp-worker", "github-actions-mcp-worker"]) {
    const values = runManual(worker);
    assert.match(values, new RegExp("^apps=" + worker + "$", "m"));
    assert.match(values, new RegExp("^remote_control_changed=" +
      (worker === "remote-control-mcp-worker" ? "true" : "false") + "$", "m"));
    assert.match(values, new RegExp("^database_changed=" +
      (worker === "database-mcp-worker" ? "true" : "false") + "$", "m"));
  }
  assert.throws(() => runManual("missing-worker"), (error) => error.status !== 0);
  assert.throws(() => runManual("remote-control-mcp-worker", "refs/heads/feature"), (error) => error.status !== 0);
});



test("Workflow Source Map missing source content survives native Version API readback",async()=>{
 const {workflowModulesDigest}=await import('./manual-worker-release.mjs');
 const map={version:3,sources:['remote.ts','local.ts'],sourcesContent:[null,'const value = 1;'],
   names:[],mappings:'AAAA;ACAA'};
 const modules=value=>[{name:'index.js',content_type:'application/javascript+module',content_base64:'YQ=='},
   {name:'index.js.map',content_type:'application/source-map',content_base64:Buffer.from(JSON.stringify(value)).toString('base64')}];
 const digest=workflowModulesDigest(modules(map));
 assert.equal(workflowModulesDigest(modules({...map,file:'',sourcesContent:['','const value = 1;']})),digest);
 for(const changed of [
   {...map,sourcesContent:['','const value = 2;']},
   {...map,sourcesContent:[null,null]},
   {...map,sourcesContent:[null]},
   {...map,sourcesContent:[null,'const value = 1;'],mappings:'BBBB'},
   {...map,sources:['other.ts','local.ts']},
 ])assert.notEqual(workflowModulesDigest(modules(changed)),digest);
});



test("manual release retains Owner/main and selected-Worker deployment gates without an Environment", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^ {4}environment:/gm);
  assert.doesNotMatch(workflow, /WORKER_CONFIG_SCOPE/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /baseline-recheck/);
});






test('native initialized Worker retries only transient route propagation without weakening ingress check',()=>{
 const release=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 const step=release.split('      - name: Check unauthenticated MCP surface without credentials')[1];
 for(const marker of ['max_attempts=12','401|403)','404)','attempt < max_attempts','Unexpected unauthenticated MCP status'])
   assert.ok(step.includes(marker),marker);
});



test("Workflow production smoke SQL uses the currently reviewed D1 binding", () => {
  const source=JSON.parse(readFileSync(new URL("../apps/workflow-mcp-worker/wrangler.jsonc",import.meta.url),"utf8"));
  const smoke=readFileSync(new URL("../apps/workflow-mcp-worker/tests/production-smoke.mjs",import.meta.url),"utf8");
  const target=source.d1_databases?.[0]?.database_name;
  assert.equal(target,"workflow-mcp-db");
  assert.ok(smoke.includes("'"+target+"', '--remote', '--json', '--command', statement"));
  assert.ok(!smoke.includes("'workflow-mcp-worker', '--remote', '--json', '--command', statement"));
});

test("Workflow production release must preserve exact reviewed resource and runtime boundaries", () => {
  const owner = JSON.parse(readFileSync(new URL("../apps/workflow-mcp-worker/wrangler.jsonc", import.meta.url), "utf8"));
    assert.equal(verifyWorkflowReleaseConfig(owner), true);
  const brokenOwners = [
    [{ ...owner, routes: [{ pattern: "wrong.lirtual.dpdns.org", custom_domain: true }] }, /public route/],
    [{ ...owner, d1_databases: [{ ...owner.d1_databases[0], database_id: "00000000-0000-0000-0000-000000000000" }] }, /production D1/],
    [{ ...owner, services: [] }, /Service Binding/],
    [{ ...owner, services: [{binding:"UNEXPECTED",service:"fake"}] }, /Service Binding/],
    [{ ...owner, services: [{...owner.services[0],entrypoint:"UnreviewedEntrypoint"}] }, /Service Binding/],
    [{ ...owner, services: [...owner.services,{...owner.services[0],binding:"SECOND"}] }, /Service Binding/],
    [{ ...owner, workflows: [] }, /Workflow binding/],
    [{ ...owner, secrets: { required: [] } }, /Secret/],
    [{ ...owner, vars: { MCP_CALL_ENABLED: "true" } }, /source-owned Variables/],
    [{ ...owner, compatibility_flags: ["global_fetch_strictly_public"] }, /MCP/],
  ];
  for(const [cfg,err] of brokenOwners)assert.throws(()=>verifyWorkflowReleaseConfig(cfg),err);

});

const executorIdentity={repository:'alternate-owner/private-actions',
  repositoryId:987654321,ciWorkflowId:456789012};
const executorBinding={name:'WORKFLOW_GITHUB_ACTION_IDENTITY',
  type:'plain_text',text:JSON.stringify(executorIdentity)};

test("Workflow active executor source must match the immutable 100 percent Version, not only Settings",async()=>{
  const {verifyWorkflowActiveExecutorBaseline}=await import('./manual-worker-release.mjs');
  const identity=executorBinding;
  const legacy={name:"WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES",
    type:"plain_text",text:"[]"};
  assert.deepEqual(verifyWorkflowActiveExecutorBaseline([legacy],[legacy]),{
    name:legacy.name,text:legacy.text
  });
  assert.deepEqual(verifyWorkflowActiveExecutorBaseline([identity],[identity]),{
    name:identity.name,text:identity.text
  });
  assert.throws(()=>verifyWorkflowActiveExecutorBaseline([legacy],[identity]),
    /active Version and Settings/);
  assert.throws(()=>verifyWorkflowActiveExecutorBaseline([identity],[]),
    /missing or ambiguous/);
  assert.throws(()=>verifyWorkflowActiveExecutorBaseline([identity],[identity,legacy]),
    /missing or ambiguous/);
  assert.throws(()=>verifyWorkflowActiveExecutorBaseline([legacy],
    [{...legacy,text:"[{}]"}]),/active Version and Settings/);
});

function workflowReadbackFixture(){
  const bindings=[executorBinding,
    {name:"MCP_ACCESS_TOKEN",type:"secret_text"},
    {name:"MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"test-id"},
    {name:"MCP_PORTAL_CLIENT_SECRET",type:"secret_text"},
    {name:"GITHUB_DISPATCH_TOKEN",type:"secret_text"},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
    {name:"DB",type:"d1",database_id:"a4a477cd-6339-478c-ab7c-f7d87bb0d772"},
    {name:"WORKFLOW",type:"workflow",workflow_name:"workflow-mcp-orchestrator",class_name:"WorkflowOrchestrator"},
    {name:"ACTIONS",type:"service",service:"cloudflare-actions",entrypoint:"ActionsEntrypoint",environment:"production"},
    {name:"REMOTE_CONTROL_OWNER",type:"service",service:"remote-control-mcp-worker",entrypoint:"WorkflowOwnerControl",environment:"production"},
    {name:"CLERK_OWNER_USER_ID",type:"plain_text",text:"user_fixture"},
    {name:"WORKFLOW_MCP_PORTAL_ENDPOINT",type:"plain_text",text:"https://mcp-portal.lirtual.dpdns.org/mcp"},
    {name:"WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE",type:"plain_text",text:"workflow-github-action"},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)},
  ];
  const settings={bindings,observability:{enabled:true,logs:{invocation_logs:true}}};
  const secrets=["MCP_ACCESS_TOKEN","MCP_PORTAL_CLIENT_SECRET",
    "GITHUB_DISPATCH_TOKEN","TUNNEL_API_TOKEN"].map(name=>({name}));
  const sourceConfig=readConfiguration('workflow-mcp-worker',
    readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8'));
  return {bindings,settings,secrets,sourceConfig};
}

test("Workflow release observes the same candidate before and after activation despite 404 at both reads",async t=>{
  const {current,readNewWorkflowVersion,configurationDigest}=await import('./manual-worker-release.mjs');
  const {bindings,settings,secrets,sourceConfig}=workflowReadbackFixture();
  const candidate='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
  const old='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const account='c'.repeat(32),worker='d'.repeat(32),sha='a'.repeat(40);
  const version={id:candidate,bindings,compatibility_date:'2026-09-10',compatibility_flags:['temporal'],annotations:{'workers/tag':sha}};
  let active=old,preReads=0,postReads=0,oldReads=0,postflight=false;
  const calls=[];
  t.mock.method(globalThis,'fetch',async(url,options)=>{
    const p=new URL(url);
    calls.push(p.pathname+p.search);
    assert.ok(!options.method||options.method==='GET');
    const ok=result=>Response.json({success:true,result});
    if(p.pathname.endsWith('/deployments'))return ok({deployments:[{id:active===old?'old-deployment':'new-deployment',versions:[{version_id:active,percentage:100}]}]});
    if(p.pathname.endsWith('/script-settings')||p.pathname.endsWith('/settings'))return ok(settings);
    if(p.pathname.endsWith('/secrets'))return ok(secrets);
    if(p.pathname.endsWith('/workers/workflow-mcp-worker'))return ok({id:worker,name:'workflow-mcp-worker'});
    if(p.pathname.endsWith('/versions/'+old)){oldReads++;return new Response('',{status:404});}
    if(p.pathname.endsWith('/versions/'+candidate)){
      if(p.search){preReads++;return preReads===1?new Response('',{status:404}):ok({...version,modules:[]});}
      assert.equal(postflight,true);postReads++;
      return postReads===1?new Response('',{status:404}):ok(version);
    }
    throw Error('unexpected request '+p.pathname);
  });
  t.mock.timers.enable({apis:['setTimeout']});
  const opts={mode:'readback',expectedVersionId:candidate,expectedWorkflowIdentity:executorIdentity,sourceConfig,readSource:()=>JSON.stringify(sourceConfig)};
  const prev={mode:'update',version_id:old,deployment_id:'old-deployment'};
  await readNewWorkflowVersion(account,'fixture-token',worker,candidate,true,async()=>{});
  assert.equal(preReads,2);
  // Activation was accepted but the deployment list may still show the old ID.
  await assert.rejects(current(account,'workflow-mcp-worker','fixture-token',opts),/Active Worker version does not match/);
  assert.equal(oldReads,0);
  active=candidate;postflight=true;
  const reading=current(account,'workflow-mcp-worker','fixture-token',opts);
  // Flush promise continuations before advancing the retry timer.
  for(let i=0;i<20&&postReads===0;i++)await new Promise(resolve=>setImmediate(resolve));
  assert.equal(postReads,1);
  await new Promise(resolve=>setImmediate(resolve));
  t.mock.timers.tick(4000);
  const observed=await reading;
  assert.equal(postReads,2);
  assert.equal(verifyPublishedVersion(prev,observed,candidate),true);
  assert.equal(observed.workflowSourceTag,sha);
  assert.equal(observed.workflowConfigDigest,configurationDigest(version));
  // Existing active-version reads outside postflight remain strict.
  active=old;
  await assert.rejects(current(account,'workflow-mcp-worker','fixture-token',{...opts,mode:'preflight'}),/HTTP 404/);
  assert.equal(oldReads,1);
});



test("Workflow ordinary release and independently authorized maintenance use separate paths",()=>{
 const release=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
 const maintenance=readFileSync(new URL("../.github/workflows/workflow-maintenance.yml",import.meta.url),"utf8");
 assert.doesNotMatch(release,/workflow-freeze-check|workflow-maintenance-check|UPDATE cloudflare_action_gate/);
 assert.ok(maintenance.includes("workflow-freeze-check workflow-mcp-worker"));
 assert.ok(maintenance.includes("workflow-maintenance-check workflow-mcp-worker"));
 assert.ok(maintenance.includes("group: worker-release-workflow-mcp-worker"));
 assert.ok(release.includes("body.execution_terminal_proof_schema !== 23"));
 assert.ok(release.includes("Unauthenticated MCP request denied"));
 assert.ok(release.includes('health_endpoint="https://workflow.lirtual.dpdns.org/health"'));
 assert.ok(release.includes("needs.checks.outputs.canonical_workflow_executor_repository"));
 assert.doesNotMatch(release,/workflow-backfill|wrangler d1 migrations apply workflow-mcp-db|vars.WORKFLOW_ACTION_APPROVED_REPOSITORIES/);
});








test("current MCP token runbook identifies native binding names and independent consumers",()=>{
  const doc=readFileSync(new URL("../docs/mcp-shared-token-runbook.md",import.meta.url),"utf8");
  for(const [worker,expected,retired] of [
    ["ssh-mcp-worker","ENCRYPTION_KEY","SSH_ENCRYPTION_KEY"],
    ["workflow-mcp-worker","MCP_PORTAL_CLIENT_SECRET","WORKFLOW_MCP_PORTAL_CLIENT_SECRET"],
    ["github-actions-mcp-worker","GITHUB_DISPATCH_TOKENS","ACTIONS_GITHUB_DISPATCH_TOKENS"],
  ]){
    const row=doc.split("\n").find(line=>line.startsWith("| `"+worker+"` |"));
    assert.ok(row?.includes("`"+expected+"`")&&!row.includes("`"+retired+"`"),worker);
  }
  assert.match(doc,/`MCP_PORTAL_CLIENT_ID`/);
  assert.match(doc,/`DB_HOST` is optional/);
});

test("Database Hyperdrive mapping requires exactly matching unique Wrangler IDs", () => {
  const manifest = [{ binding: "HYPERDRIVE_APP", id: "11111111-2222-3333-4444-555555555555" }];
  assert.equal(verifyDatabaseHyperdriveSource({ hyperdrive: [...manifest] }, manifest), true);
  assert.throws(() => verifyDatabaseHyperdriveSource({ hyperdrive: manifest }, []), /manifest\/source mismatch/);
  assert.throws(() => verifyDatabaseHyperdriveSource({ hyperdrive: [...manifest, { ...manifest[0], binding: "HYPERDRIVE_OTHER" }] },
    [...manifest, { ...manifest[0], binding: "HYPERDRIVE_OTHER" }]), /not uniquely/);
});

test("Database Hyperdrive config readback is fail-closed before and after release", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const before = workflow.indexOf("Verify Database Hyperdrive TLS, CA, origin and cache before publication");
  const publish = workflow.indexOf("Publish exactly selected Worker");
  const after = workflow.indexOf("Verify Database Hyperdrive TLS, CA, origin and cache after publication");
  assert.ok(before > 0 && before < publish && after > publish);
  for (const name of [
    "Verify Database Hyperdrive TLS, CA, origin and cache before publication",
    "Verify Database Hyperdrive TLS, CA, origin and cache after publication"
  ]) {
    const section = workflow.slice(workflow.indexOf("- name: " + name), workflow.indexOf("run: node scripts/verify-database-hyperdrive.mjs", workflow.indexOf("- name: " + name)) + 55);
    assert.match(section, /if: inputs.worker == 'database-mcp-worker'/);
    assert.match(section, /CLOUDFLARE_API_TOKEN/);
  }
});

test('production release external actions use immutable commit SHAs', () => {
  const workflow = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const references = [...workflow.matchAll(/^\s*(?:-\s*)?uses:\s*([^\s#]+)/gm)]
    .map(match => match[1])
    .filter(reference => !reference.startsWith('./'));
  assert.ok(references.length > 0, 'expected third-party actions in release workflow');
  for (const reference of references) {
    assert.match(reference, /^[^@\s]+@[a-f0-9]{40}$/, `unlocked release action: ${reference}`);
  }
});







test('Gateway manual release checks the exact Clerk-protected custom-domain resource, not workers.dev', () => {
  const yaml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const smoke = yaml.split('      - name: Check unauthenticated MCP surface without credentials')[1]?.split('\n      - name: ')[0];
  assert.ok(smoke, 'manual release unauthenticated smoke is missing');
  assert.match(smoke, /elif \[\[ "\$SELECTED_WORKER" == "mcp-gateway-worker" \]\]; then/);
  assert.match(smoke, /readFileSync\("apps\/mcp-gateway-worker\/wrangler\.jsonc"/);
  assert.match(smoke, /config\.vars\.GATEWAY_ORIGIN \+ "\/mcp\/raindrop"/);
  assert.match(smoke, /401\|403\)/);
});

// #1046: reconstruct the old release obstruction from the audited pre-CAS
// projection in issue comment 7166814978. Unreported input/plan content is
// deliberately synthetic; the release gate does not depend on it.
test('historical Ubuntu terminal execution reproduces the old Unknown release obstruction (#1046)', () => {
  const db = new DatabaseSync(':memory:');
  try {
    const migrationDir = new URL('../apps/workflow-mcp-worker/migrations/', import.meta.url);
    const files = readdirSync(migrationDir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
    db.exec('CREATE TABLE d1_migrations(name TEXT PRIMARY KEY)');
    for (const file of files.filter(f=>f.slice(0,4)<='0022')) {
      db.exec('BEGIN');
      db.exec(readFileSync(new URL(file,migrationDir),'utf8'));
      db.prepare('INSERT INTO d1_migrations VALUES(?)').run(file);
      db.exec('COMMIT');
    }
    const id='77a9ef72-7e08-47ba-8f85-90f82f1656e8';
    const version='5a3d7d4b-99ff-40a1-bb4f-50675b5c1f4b';
    const attempt='81fc4de2-4936-496a-b51a-7c4f8cac75a3';
    db.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('fixture','ubuntu','{}',0,0)").run();
    db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,'fixture','fixture','{}',0)").run(version);
    db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,result,error_code,created_at,updated_at) VALUES(?,'fixture',?,?,'fixture','{}','started','indeterminate','null','github_session_no_ready',0,1795401799113)").run(id,version,id);
    db.prepare("INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at) VALUES(?,'ubuntu_session','indeterminate','github_session_no_ready',1795401798923),(?,'notify_bark','skipped',NULL,1795401799065)").run(id,id);
    db.prepare("INSERT INTO session_executions(run_id,step_id,slot,state,created_at,updated_at) VALUES(?,'ubuntu_session',1,'terminated',0,0)").run(id);
    db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at,resolved_sha) VALUES(?,?,'ubuntu_session','github.action','fixture','cancelled','autoactions/github-actions','1452488311','autoactions/github-actions/.github/workflows/ubuntu.yml@refs/heads/main','refs/heads/main',45101764677,1,45101764677,1,0,0,'dee9dbaf71c3c2e48bf31a8ad20bb24d21d31c27')").run(attempt,id);
    // Reconstruct only the retired gate's two blocking predicates, not its
    // old operational compatibility code.
    const row=db.prepare(`SELECT
      (SELECT count(*) FROM runs WHERE outcome NOT IN ('succeeded','failed','cancelled')) AS nonterminal_runs,
      (SELECT count(*) FROM run_steps WHERE status NOT IN ('succeeded','failed','skipped','cancelled')) AS unresolved_steps,
      (SELECT count(*) FROM step_attempts WHERE state NOT IN ('rejected','succeeded','failed','cancelled')) AS nonterminal_attempts,
      (SELECT count(*) FROM session_executions WHERE state!='terminated') AS nonterminated_sessions,
      (SELECT count(*) FROM callback_receipts WHERE notification_delivered!=1) AS undelivered_callbacks`).get();
    assert.deepEqual(Object.values(row),[1,1,0,0,0]);
    assert.equal(db.prepare('SELECT outcome FROM runs WHERE id=?').get(id).outcome,'indeterminate');
  } finally {db.close();}
});

// This seam is the shared release verification boundary, not a Worker
// status mutation. Source: #1046 comment 7166814978 and current Attempt readback.
test('verified terminal execution is independent of Unknown business result (#1046)',async()=>{
  const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
  const id='77a9ef72-7e08-47ba-8f85-90f82f1656e8';
  const run={id,instance_id:id,start_state:'started',outcome:'indeterminate'};
  const native={instance_id:id,status:'complete',observed_at:1795402100881};
  const attempt={attempt_id:'81fc4de2-4936-496a-b51a-7c4f8cac75a3',run_id:id,
    step_id:'ubuntu_session',capability_id:'github.action',state:'cancelled',
    repository_id:'1452488311',candidate_run_id:45101764677,candidate_run_attempt:1,
    owner_run_id:45101764677,owner_run_attempt:1};
  const evidence={
    steps:[{run_id:id,step_id:'ubuntu_session',status:'indeterminate'},
      {run_id:id,step_id:'notify_bark',status:'skipped'}],
    attempts:[attempt],sessions:[{run_id:id,step_id:'ubuntu_session',state:'terminated'}],
    callbacks:[],children:[],invocations:[],mcpFences:[],githubCancellations:[],
    cloudflareCancellations:[],childCancellations:[],gates:[],approvals:[],waits:[],
  };
  assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,evidence),
    {instance_id:id,status:'complete',observed_at:1795402100881});
  assert.equal(run.outcome,'indeterminate');
  // A cancellation intent/ACK is retained even after a verified physical
  // termination; it is neither a new active execution nor terminal proof.
  const cancellation={run_id:id,step_id:attempt.step_id,attempt_id:attempt.attempt_id,
    cancel_ack:'accepted',force_ack:null};
  for(const ack of ['accepted','unknown']){
    assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,{...evidence,
      githubCancellations:[{...cancellation,cancel_ack:ack}]}),native);
  }
  const callback={run_id:id,step_id:attempt.step_id,attempt_id:attempt.attempt_id,
    outcome:'failed',notification_delivered:1};
  assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,{...evidence,callbacks:[callback]}),native);
  for(const bad of [
    {...native,instance_id:'different'},{...native,status:'running'},
    {...native,status:'rollingBack'},null,
  ]) assert.throws(()=>verifyWorkflowTerminalEvidence(run,bad,evidence),/native/);
  for(const bad of [
    {...evidence,callbacks:[{...callback,step_id:'notify_bark'}]},
    {...evidence,callbacks:[{...callback,attempt_id:'different'}]},
    {...evidence,githubCancellations:[{...cancellation,attempt_id:'different'}]},
    {...evidence,githubCancellations:[{...cancellation,step_id:'notify_bark'}]},
    {...evidence,githubCancellations:[cancellation],attempts:[{...attempt,state:'claimed'}]},
    {...evidence,githubCancellations:[cancellation],attempts:[{...attempt,state:'rejected',
      candidate_run_id:null,candidate_run_attempt:null,owner_run_id:null,owner_run_attempt:null}],sessions:[]},
    {...evidence,sessions:[{...evidence.sessions[0],state:'stopping'}]},
    {...evidence,attempts:[{...attempt,state:'claimed'}]},
    {...evidence,attempts:[{...attempt,state:'dispatch_unknown'}]},
    {...evidence,attempts:[{...attempt,owner_run_attempt:2}]},
    {...evidence,callbacks:[{run_id:id,attempt_id:attempt.attempt_id,notification_delivered:0}]},
    {...evidence,children:[{id:'child',parent_run_id:id,outcome:'succeeded'}]},
    {...evidence,invocations:[{run_id:id,step_id:'notify_bark'}]},
    {...evidence,mcpFences:[{run_id:id,step_id:'notify_bark'}]},
    {...evidence,steps:[{run_id:id,step_id:'ubuntu_session',status:'running'}]},
    {...evidence,waits:undefined},
  ]) assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,bad),/terminal evidence/);
  assert.throws(()=>verifyWorkflowTerminalEvidence({...run,outcome:'running'},native,evidence),/terminal evidence/);
});

// Actual #179 historical Artifact receipt. Native history expired; the
// protected release step and current physical GitHub run were re-read.
test('historical claimed Artifact requires matched physical proof and delivered receipt (#1046)',async()=>{
  const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
  const id='f99bb918-2909-46df-b196-d07faa64df27';
  const run={id,instance_id:id,workflow_id:'685026cf-abaa-4618-a363-5944fac729d2',
    version_id:'88158dd2-25c9-4e66-b98a-51ac34f829e0',outcome:'indeterminate',
    start_state:'started',error_code:'github_dispatch_unknown'};
  const step={run_id:id,step_id:'verify',status:'indeterminate',error_code:'github_dispatch_unknown'};
  const attempt={run_id:id,step_id:'verify',attempt_id:'c7893834-10ff-41d5-b784-a33d00cc20f5',
    state:'claimed',capability_id:'github.action',repository:'lirtual/github-actions',repository_id:'1430925009',
    workflow_ref:'lirtual/github-actions/.github/workflows/verify-action.yml@refs/tags/v0.1.42-rc.10',
    ref:'refs/tags/v0.1.42-rc.10',owner_run_id:41182432750,owner_run_attempt:1,
    candidate_run_id:41182432750,candidate_run_attempt:1,resolved_sha:null};
  const receipt={run_id:id,step_id:'verify',attempt_id:attempt.attempt_id,outcome:'succeeded',notification_delivered:1};
  const evidence={steps:[step],attempts:[attempt],sessions:[],callbacks:[receipt],children:[],
    invocations:[],mcpFences:[],githubCancellations:[],cloudflareCancellations:[],
    childCancellations:[],gates:[],approvals:[],waits:[]};
  // Exact persisted production fact, independently read from v23 D1 after cutover.
  const proof={instance_id:id,status:'complete',observed_at:1793615724000,
    historical_source:{release_run_id:41429815494,job_id:125225662362,
      step:'Verify twelfth terminal Artifact Task proof (read-only)'},
    github_attempts:[{attempt_id:attempt.attempt_id,repository_id:'1430925009',
      run_id:41182432750,run_attempt:1,workflow_ref:attempt.workflow_ref,
      head_sha:'f5d44ff5a5dbd5b1b444c907e3654266a465da85',conclusion:'success',
      observed_at:1795658336374}]};
  assert.equal(proof.observed_at,Date.parse('2026-11-02T10:35:24Z'));
  assert.deepEqual(verifyWorkflowTerminalEvidence(run,proof,evidence),proof);
  assert.equal(run.outcome,'indeterminate');
  assert.equal(attempt.state,'claimed');
  const {github_attempts,...native}=proof;
  const [github_attempt]=github_attempts;
  assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,evidence),/terminal evidence/);
  for(const patch of [{attempt_id:'wrong'},{repository_id:'wrong'},{run_id:41182432751},
    {run_attempt:2},{conclusion:'failure'},{observed_at:0}]){
    assert.throws(()=>verifyWorkflowTerminalEvidence(run,{...proof,github_attempts:[{...github_attempt,...patch}]},evidence),/terminal evidence/);
  }
  for(const bad of [
    {...evidence,callbacks:[]},
    {...evidence,callbacks:[{...receipt,notification_delivered:0}]},
    {...evidence,callbacks:[{...receipt,outcome:'failed'}]},
    {...evidence,attempts:[{...attempt,owner_run_attempt:2}]},
    {...evidence,attempts:[{...attempt,ref:'refs/heads/main'}]},
    {...evidence,sessions:[{run_id:id,step_id:'verify',state:'terminated'}]},
  ]) assert.throws(()=>verifyWorkflowTerminalEvidence(run,proof,bad),/terminal evidence/);
});

// The actual production inventory prefix is v22, not a newly invented
// minimal table. The one additive migration must preserve all audit rows.
test('#1046 v22 to v23 adds only the nullable bounded terminal proof column',()=>{
  const db=new DatabaseSync(':memory:');
  try{
    const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
    const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
    assert.equal(files[22],'0023_execution_terminal_proof.sql');
    for(const name of files.slice(0,22))db.exec(readFileSync(new URL(name,dir),'utf8'));
    db.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)").run();
    db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d','{}',1)").run();
    db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at) VALUES('r','wf','v','i','d','{}','started','indeterminate','execution_interrupted',1,2)").run();
    db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES('r','s','indeterminate',2)").run();
    const original=db.prepare('SELECT * FROM runs').all();
    const originalSteps=db.prepare('SELECT * FROM run_steps').all();
    const schema=()=>db.prepare("SELECT type,name FROM sqlite_master ORDER BY type,name").all();
    const before=schema();
    db.exec(readFileSync(new URL(files[22],dir),'utf8'));
    assert.deepEqual(schema(),before);
    const after=db.prepare('SELECT * FROM runs').all();
    assert.equal(after[0].execution_terminal_proof,null);
    delete after[0].execution_terminal_proof;
    assert.deepEqual(after,original);
    assert.deepEqual(db.prepare('SELECT * FROM run_steps').all(),originalSteps);
  }finally{db.close();}
});

// Current durable receipts, not their mere existence, establish closure.
// A native terminal alone does not settle a lost external effect.
test('#1046 current effect and wait receipts do not block after independently known completion',async()=>{
  const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
  const run={id:'r',instance_id:'i',version_id:'v',start_state:'started',outcome:'indeterminate'};
  const native={instance_id:'i',status:'complete',observed_at:1000};
  const digest='a'.repeat(64);
  const plan={cloudflare_execution_approved:true,cloudflare_action_approvals:[{executor:'cloudflare',provider:'bark',action:'bark.send_notification',contract_digest:digest}],mcp_connection_generation:2,http_connection_generation:3,steps:[
    {id:'mcp',uses:'mcp.call',with:{scope:'write'}},
    {id:'task',uses:'github.run',with:{action:{type:'task'}},approval:{required:true}},
    {id:'http',uses:'http.request',with:{method:'GET'}},
    {id:'notify',uses:'action.run',with:{executor:'cloudflare',provider:'bark',action:'bark.send_notification',contract_digest:digest}},
    {id:'wait',uses:'flow.wait_event',with:{}},
    {id:'last',uses:'result.emit',with:{}}
  ]};
  const steps=plan.steps.map(s=>({run_id:'r',step_id:s.id,status:s.id==='last'?'indeterminate':s.id==='http'?'failed':'succeeded',
    error_code:s.id==='http'?'http_response_error':null}));
  const invocation={run_id:'r',step_id:'notify',invocation_id:'invoke',source_attempt_id:'invoke',deployment_id:'provider-version',contract_digest:digest,binding_generation:0};
  const e={plan:{id:'v',plan},steps,attempts:[{run_id:'r',step_id:'task',attempt_id:'task-a',capability_id:'github.action',state:'succeeded',candidate_run_id:12,candidate_run_attempt:1,owner_run_id:12,owner_run_attempt:1}],sessions:[],callbacks:[],children:[],invocations:[invocation],
    mcpFences:[{run_id:'r',step_id:'mcp',generation:2},{run_id:'r',step_id:'http',generation:3}],
    githubCancellations:[],cloudflareCancellations:[],childCancellations:[],
    gates:[{run_id:'r',step_id:'task',version_id:'v',deadline_at:500}],
    approvals:[{run_id:'r',step_id:'task',version_id:'v',decision:'approved',created_at:100,consumed_at:200}],
    waits:[{run_id:'r',step_id:'wait',last_sent_at:100}]};
  assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,e),native);
  const changeStep=(id,status,error_code)=>({...e,steps:steps.map(s=>s.step_id===id?{...s,status,error_code}:s)});
  for(const bad of [
    {...e,plan:undefined},{...e,plan:{...e.plan,id:'wrong'}},
    {...e,invocations:[{...invocation,contract_digest:'different'}]},
    {...e,invocations:[{...invocation,source_attempt_id:'other'}]},
    changeStep('notify','indeterminate','cloudflare_outcome_unknown'),
    changeStep('mcp','indeterminate','external_outcome_unknown'),
    changeStep('http','indeterminate','http_outcome_unknown'),
    {...e,mcpFences:[{...e.mcpFences[0],generation:1},e.mcpFences[1]]},
    {...e,approvals:[{...e.approvals[0],version_id:'old'}]},
    {...e,approvals:[{...e.approvals[0],consumed_at:null}]},
    {...e,waits:[{...e.waits[0],step_id:'last'}]},
    changeStep('wait','waiting',null),
  ])assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,bad),/terminal evidence/);
});

test('#1046 independently verified child closure and Saga cancellation do not require rewriting history',async()=>{
 const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
 const empty={steps:[],attempts:[],sessions:[],callbacks:[],children:[],invocations:[],mcpFences:[],
   githubCancellations:[],cloudflareCancellations:[],childCancellations:[],gates:[],approvals:[],waits:[]};
 const parent={id:'parent',instance_id:'parent',version_id:'pv',start_state:'started',outcome:'indeterminate'};
 const native={instance_id:'parent',status:'errored',observed_at:1000};
 const child={id:'child',instance_id:'child',version_id:'cv',workflow_id:'cw',parent_run_id:'parent',
   parent_step_id:'child_step',start_state:'started',outcome:'indeterminate'};
 const cp={instance_id:'child',status:'complete',observed_at:900};
 const ce={...empty,steps:[{run_id:'child',step_id:'emit',status:'indeterminate'}]};
 const plan={id:'pv',plan:{steps:[{id:'child_step',uses:'flow.child',with:{workflow_id:'cw',version_id:'cv'}}]}};
 const e={...empty,plan,steps:[{run_id:'parent',step_id:'child_step',status:'indeterminate'}],
   children:[{run:child,native:cp,evidence:ce}],
   childCancellations:[{parent_run_id:'parent',parent_step_id:'child_step',child_run_id:'child',termination_attempted_at:800}]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(parent,native,e),native);
 for(const bad of [
   {...e,children:[]},
   {...e,children:[{run:{...child,outcome:'running'},native:cp,evidence:ce}]},
   {...e,children:[{run:{...child,version_id:'wrong'},native:cp,evidence:ce}]},
   {...e,children:[{run:child,native:{...cp,status:'running'},evidence:ce}]},
   {...e,children:[{run:child,native:cp,evidence:{...ce,callbacks:[{run_id:'child',notification_delivered:0}]}}]},
   {...e,childCancellations:[{...e.childCancellations[0],child_run_id:'wrong'}]},
 ])assert.throws(()=>verifyWorkflowTerminalEvidence(parent,native,bad),/terminal evidence/);
 const cancelledChild={...child,start_state:'cancelled_before_start',outcome:'cancelled',error_code:'cancelled_before_start'};
 const prestart={...e,children:[{run:cancelledChild,native:null,evidence:empty}],childCancellations:[]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(parent,native,prestart),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(parent,native,{...prestart,children:[{run:cancelledChild,native:null,evidence:ce}]}),/terminal evidence/);
 const detached={...child,start_state:'reserved',outcome:'failed',error_code:'detached_parent_not_active'};
 const detachedPlan={...e.plan,plan:{steps:[{...e.plan.plan.steps[0],with:{...e.plan.plan.steps[0].with,mode:'detached'}}]}};
 assert.deepEqual(verifyWorkflowTerminalEvidence(parent,native,{...prestart,plan:detachedPlan,children:[{run:detached,native:null,evidence:empty}]}),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(parent,native,{...prestart,children:[{run:detached,native:null,evidence:empty}]}),/terminal evidence/);
 const physicalChild={...child,start_state:'cancelled',outcome:'cancelled',updated_at:900};
 assert.deepEqual(verifyWorkflowTerminalEvidence(parent,native,{...e,children:[{run:physicalChild,native:null,evidence:ce}]}),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(parent,native,{...e,childCancellations:[],children:[{run:physicalChild,native:null,evidence:ce}]}),/terminal evidence/);
 const saga={...empty,plan:{id:'pv',plan:{saga:{on:['failure']},saga_compensation_approved:true,
   steps:[{id:'session',uses:'github.run',with:{action:{type:'session'}},compensate:{kind:'github.session.cancel'}}]}},
   steps:[{run_id:'parent',step_id:'session',status:'succeeded'},{run_id:'parent',step_id:'__saga_session',status:'requested'}],
   attempts:[{run_id:'parent',step_id:'session',attempt_id:'a',capability_id:'github.action',state:'cancelled',
     candidate_run_id:1,candidate_run_attempt:1,owner_run_id:1,owner_run_attempt:1}],
   sessions:[{run_id:'parent',step_id:'session',state:'terminated'}],
   githubCancellations:[{run_id:'parent',step_id:'session',attempt_id:'a'}]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(parent,native,saga),native);
 for(const bad of [
   {...saga,sessions:[{...saga.sessions[0],state:'stopping'}]},
   {...saga,attempts:[{...saga.attempts[0],state:'claimed'}]},
   {...saga,plan:undefined},
   {...saga,steps:[saga.steps[0],{...saga.steps[1],step_id:'__saga_other'}]},
 ])assert.throws(()=>verifyWorkflowTerminalEvidence(parent,native,bad),/terminal evidence/);
});

test('#1046 source-bound Bark closure requires exact persisted lineage and completed source',async()=>{
 const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
 const run={id:'r',instance_id:'r',version_id:'v',start_state:'started',outcome:'indeterminate'};
 const native={instance_id:'r',status:'complete',observed_at:1000};
 const digest='a'.repeat(64),version='11111111-1111-4111-8111-111111111111';
 const action={repository:'autoactions/github-actions',repositoryId:1452488311,
  workflowId:413147310,workflowPath:'.github/workflows/ubuntu.yml',ref:'refs/heads/main',type:'session'};
 const attempt={run_id:'r',step_id:'source',attempt_id:'a',state:'cancelled',capability_id:'github.action',
  repository:action.repository,repository_id:String(action.repositoryId),
  workflow_ref:action.repository+'/'+action.workflowPath+'@'+action.ref,ref:action.ref,
  candidate_run_id:42,candidate_run_attempt:1,owner_run_id:42,owner_run_attempt:1};
 const source={id:'source',uses:'github.run',with:{action}};
 const notify={id:'notify',uses:'action.run',needs:['source'],with:{executor:'cloudflare',provider:'bark',
  action:'bark.send_notification',contract_digest:digest,input:{session_step_id:'source'}}};
 const grant={executor:'cloudflare',provider:'bark',action:'bark.send_notification',contract_digest:digest,deployment_id:version};
 const inv={run_id:'r',step_id:'notify',invocation_id:'n',source_attempt_id:'a',deployment_id:version,
  input_digest:digest,contract_digest:digest,binding_generation:0,created_at:10};
 const steps=[{run_id:'r',step_id:'source',status:'succeeded'},{run_id:'r',step_id:'notify',status:'succeeded'}];
 const e={plan:{id:'v',plan:{steps:[source,notify],cloudflare_execution_approved:true,cloudflare_action_approvals:[grant]}},
  steps,attempts:[attempt],sessions:[{run_id:'r',step_id:'source',state:'terminated'}],callbacks:[],
  children:[],invocations:[inv],mcpFences:[],githubCancellations:[],cloudflareCancellations:[],
  childCancellations:[],gates:[],approvals:[],waits:[]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,e),native);
 for(const bad of [
  {...e,invocations:[{...inv,source_attempt_id:'n'}]},
  {...e,invocations:[{...inv,source_attempt_id:'other'}]},
  {...e,attempts:[{...attempt,repository_id:'99'}]},
  {...e,attempts:[{...attempt,owner_run_id:null,owner_run_attempt:null}]},
  {...e,sessions:[]},
  {...e,plan:{id:'v',plan:{...e.plan.plan,cloudflare_action_approvals:[]}}},
  {...e,steps:[steps[0],{...steps[1],status:'indeterminate'}]},
 ])assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,bad),/terminal evidence/);
 const download={...action,workflowPath:'.github/workflows/download.yml',type:'task'};
 const downloadStep={id:'source',uses:'flow.foreach',with:{max_items:1,template:{id:'task',uses:'github.run',with:{action:download}}}};
 const downloadAttempt={...attempt,step_id:'source_0_task',state:'succeeded',workflow_ref:download.repository+'/'+download.workflowPath+'@'+download.ref};
 const downloadE={...e,plan:{id:'v',plan:{...e.plan.plan,steps:[downloadStep,{...notify,with:{...notify.with,input:{download_step_id:'source'}}}]}},
  steps:[...steps,{run_id:'r',step_id:'source_0_task',status:'succeeded'}],sessions:[],attempts:[downloadAttempt]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,downloadE),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...downloadE,attempts:[{...downloadAttempt,step_id:'source'}]}),/terminal evidence/);
 const business={id:'source',uses:'action.run',with:{executor:'cloudflare',provider:'dub',action:'dub.shorten_url',contract_digest:digest}};
 const historicalPair={...e,plan:{id:'v',plan:{...e.plan.plan,steps:[business,
   {...notify,with:{...notify.with,input:{notification:{body:'Completed'}}}}],
  cloudflare_action_approvals:[grant,{...grant,provider:'dub',action:'dub.shorten_url'}]}},
  attempts:[],sessions:[],invocations:[{...inv,step_id:'source',invocation_id:'p',source_attempt_id:'p'},
    {...inv,source_attempt_id:'p'}]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,historicalPair),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...historicalPair,
  invocations:[{...historicalPair.invocations[0],source_attempt_id:'n'},historicalPair.invocations[1]]}),/terminal evidence/);
 const cancelled={...e,cloudflareCancellations:[{run_id:'r',step_id:'notify',created_at:20}]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,cancelled),native);
 const noDispatch={...e,steps:[steps[0]],invocations:[],cloudflareCancellations:[{run_id:'r',step_id:'notify',created_at:20}]};
 const cancelledRun={...run,outcome:'cancelled',error_code:'cloudflare_action_cancel_requested'};
 assert.deepEqual(verifyWorkflowTerminalEvidence(cancelledRun,native,noDispatch),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,noDispatch),/terminal evidence/);
});

test('#1046 real D1 projection binds immutable Plan and callback to their owning attempt',async()=>{
 const {readWorkflowTerminalEvidence,verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
 const db=new DatabaseSync(':memory:');
 try{
  const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
  const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
  for(const name of files)db.exec(readFileSync(new URL(name,dir),'utf8'));
  db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)");
  db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d',?,1)")
    .run(JSON.stringify({steps:[{id:'task',uses:'github.run',with:{action:{type:'task'}}}]}));
  for(const id of ['r','unrelated'])
   db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at) VALUES(?,'wf','v',?,'d','{}','started','indeterminate',1,2)").run(id,id);
  db.exec("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES('r','task','indeterminate',2)");
  db.exec("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES('unrelated','task','running',2)");
  db.exec("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES('a','r','task','github.action','d1','succeeded','owner/repo','1','owner/repo/.github/workflows/test.yml@refs/heads/main','refs/heads/main',1,1,1,1,1,2),('other','unrelated','task','github.action','d2','claimed','owner/repo','1','owner/repo/.github/workflows/test.yml@refs/heads/main','refs/heads/main',2,1,2,1,1,2)");
  db.exec("INSERT INTO callback_receipts(callback_id,attempt_id,outcome,result_json,notification_delivered,created_at) VALUES('c','a','succeeded','{}',1,2),('other-c','other','succeeded','{}',0,2)");
  const query=async(sql,params)=>db.prepare(sql).all(...params);
  const native={instance_id:'r',status:'complete',observed_at:1000};
  const before=await readWorkflowTerminalEvidence(query,'r',{observe:async()=>native});
  assert.equal(before.evidence.callbacks.length,1);
  assert.equal(before.evidence.callbacks[0].run_id,'r');
  assert.equal(before.evidence.callbacks[0].step_id,'task');
  assert.equal(before.evidence.plan.id,'v');
  assert.deepEqual(verifyWorkflowTerminalEvidence(before.run,before.native,before.evidence),native);
  await assert.rejects(()=>readWorkflowTerminalEvidence(query,'missing',{observe:async()=>native}),/projection/);
  db.prepare("UPDATE runs SET execution_terminal_proof=? WHERE id='r'").run(JSON.stringify(native));
  const after=await readWorkflowTerminalEvidence(query,'r',{observe:async()=>{throw Error('unnecessary external query');}});
  assert.deepEqual(after,before);
  db.exec("UPDATE callback_receipts SET notification_delivered=0 WHERE attempt_id='a'");
  const pending=await readWorkflowTerminalEvidence(query,'r',{});
  assert.throws(()=>verifyWorkflowTerminalEvidence(pending.run,pending.native,pending.evidence),/callback unresolved/);
  // Deliberately corrupt only the isolated fixture to challenge the join.
  db.exec("PRAGMA foreign_keys=OFF; UPDATE workflow_versions SET workflow_id='other-owner' WHERE id='v'");
  await assert.rejects(()=>readWorkflowTerminalEvidence(query,'r',{}),/projection/);
 }finally{db.close();}
});

test('#1175 compatible inventory selects execution risk, not ended business Unknown; strict proof remains independent',async()=>{
 const {verifyWorkflowReleaseInventory}=await import('./manual-worker-release.mjs');
 const db=new DatabaseSync(':memory:');
 try{
  const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
  const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
  db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
  for(const name of files){
   db.exec(readFileSync(new URL(name,dir),'utf8'));
   db.prepare('INSERT INTO d1_migrations VALUES(?)').run(name);
  }
  db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)");
  db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d',?,1)")
   .run(JSON.stringify({name:'test',github_execution_approved:true,github_action_approvals:[{repository:'owner/repo',repositoryId:1,workflowId:12,workflowPath:'.github/workflows/test.yml',commitSha:'a'.repeat(40),type:'session',contractDigest:'b'.repeat(64)}],steps:[{id:'session',uses:'github.run',with:{capability:'github.action',action:{repository:'owner/repo',repositoryId:1,workflowId:12,workflowPath:'.github/workflows/test.yml',commitSha:'a'.repeat(40),type:'session',contractDigest:'b'.repeat(64),ref:'refs/heads/main',inputs:{}}}}]}));
  const add=(id,outcome,proof=null)=>{
   db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at,execution_terminal_proof) VALUES(?,'wf','v',?,'d','{}','started',?,1,2,?)")
    .run(id,id,outcome,proof?JSON.stringify(proof):null);
   db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,'session',?,2)").run(id,outcome==='indeterminate'?'indeterminate':'succeeded');
  };
  for(let i=0;i<400;i++)add('settled-'+i,'succeeded');
  const fact={instance_id:'arbitrary-new-unknown',status:'complete',observed_at:1000};
  add(fact.instance_id,'indeterminate',fact);
  add('ready','succeeded');
  db.exec("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES('a','ready','session','github.action','d1','claimed','owner/repo','1','owner/repo/.github/workflows/test.yml@refs/heads/main','refs/heads/main',1,1,1,1,1,2)");
  db.exec("INSERT INTO session_executions(run_id,step_id,slot,state,created_at,updated_at) VALUES('ready','session',1,'ready',1,2)");
  db.exec("UPDATE step_attempts SET resolved_sha='"+'a'.repeat(40)+"' WHERE attempt_id='a'");
  const seen=[];
  const query=async(sql,params=[])=>{seen.push({sql,params});return db.prepare(sql).all(...params);};
  const result=await verifyWorkflowReleaseInventory(query,{mode:'compatible',sourceFiles:files,
   observe:async()=>{throw Error('unexpected external observation');}});
  assert.equal(result.schema,29);assert.equal(result.run_count,402);assert.equal(result.ready_sessions,1);
  assert.deepEqual(Object.keys(result.proofs),[]);
  assert.equal(seen.filter(q=>q.params.includes(fact.instance_id)).length,0,
    'historical business Unknown alone does not trigger a physical proof read');
  assert(!seen.some(q=>q.params.some(p=>String(p).startsWith('settled-'))));
  await assert.rejects(()=>verifyWorkflowReleaseInventory(query,{mode:'strict',sourceFiles:files}),/terminal evidence/);
  db.exec("UPDATE step_attempts SET workflow_ref='owner/repo/.github/workflows/wrong.yml@refs/heads/main' WHERE attempt_id='a'");
  await assert.rejects(()=>verifyWorkflowReleaseInventory(query,{mode:'compatible',sourceFiles:files}),/immutable Attempt identity mismatch/);
  db.exec("UPDATE step_attempts SET workflow_ref='owner/repo/.github/workflows/test.yml@refs/heads/main' WHERE attempt_id='a'");
  // Model a corrupt/imported physical identity in this isolated fixture.
  db.exec("PRAGMA ignore_check_constraints=ON; UPDATE step_attempts SET owner_run_id=2 WHERE attempt_id='a'; PRAGMA ignore_check_constraints=OFF");
  await assert.rejects(()=>verifyWorkflowReleaseInventory(query,{mode:'compatible',sourceFiles:files}),/terminal evidence/);
  db.exec("UPDATE step_attempts SET owner_run_id=1,state='cancelled' WHERE attempt_id='a'; UPDATE session_executions SET state='terminated' WHERE run_id='ready'");
  assert.equal((await verifyWorkflowReleaseInventory(query,{mode:'strict',sourceFiles:files})).ready_sessions,0);
  db.exec("UPDATE runs SET execution_terminal_proof=NULL WHERE id='arbitrary-new-unknown'");
  const {workflowReleaseProof}=await import('./manual-worker-release.mjs');
  const io={query,sourceFiles:files,observe:async()=>{throw Error('unexpected historical native read');},
    nativeDrain:async ids=>assert.deepEqual(ids,[]),maintenance:async()=>{}};
  assert.deepEqual((await workflowReleaseProof('workflow-check',io,{})).proofs,{});
  await assert.rejects(()=>workflowReleaseProof('workflow-check',{
    ...io,nativeDrain:async()=>{throw Error('native execution active outside Ready inventory');}
  },{}),/native execution active/);
  await assert.rejects(()=>workflowReleaseProof('workflow-maintenance-check',io,{ACTIONS_INGRESS_QUIESCED:'true'}),/unexpected historical native read/);
  // Observed production shapes: Bark has a distinct source Attempt and a
  // successful parent Run; Litterbox is self-sourced with an Unknown parent.
  // Include a previously unseen provider outcome: no name/digest exception.
  const invoke=db.prepare("INSERT INTO cloudflare_action_invocations(run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,contract_digest,deployment_id,created_at) VALUES(?,'session',?,?,?,0,?,'deployment',1)");
  const attempt=db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES(?,?,'session','github.action',?,'succeeded','owner/repo','1','owner/repo/.github/workflows/test.yml@refs/heads/main','refs/heads/main',3,1,3,1,1,2)");
  for(const [id,outcome,code,distinct] of [
    ['bark-shape','succeeded','bark_outcome_unknown',true],
    ['litterbox-shape','indeterminate','litterbox_outcome_unknown',false],
    ['new-provider-shape','indeterminate','some_future_provider_unknown',false],
  ]){
    add(id,outcome,{instance_id:id,status:'complete',observed_at:1000});
    db.prepare("UPDATE run_steps SET status='indeterminate',error_code=? WHERE run_id=?").run(code,id);
    if(distinct)attempt.run('source-'+id,id,'dispatch-'+id);
    invoke.run(id,'invoke-'+id,distinct?'source-'+id:'invoke-'+id,'a'.repeat(64),'b'.repeat(64));
  }
  const receiptsBefore=db.prepare('SELECT * FROM cloudflare_action_invocations ORDER BY run_id').all();
  const stepsBefore=db.prepare('SELECT * FROM run_steps ORDER BY run_id').all();
  assert.deepEqual((await workflowReleaseProof('workflow-check',io,{})).proofs,{});
  assert.deepEqual(db.prepare('SELECT * FROM cloudflare_action_invocations ORDER BY run_id').all(),receiptsBefore);
  assert.deepEqual(db.prepare('SELECT * FROM run_steps ORDER BY run_id').all(),stepsBefore);
  // A currently running invocation cannot be excluded by a terminal-looking Step.
  db.exec("UPDATE runs SET outcome='running' WHERE id='litterbox-shape'; INSERT INTO cloudflare_action_cancellations(run_id,step_id,created_at) VALUES('litterbox-shape','session',20)");
  await assert.rejects(()=>workflowReleaseProof('workflow-check',io,{}),/terminal|unresolved|active/i);
  db.exec("UPDATE runs SET outcome='indeterminate' WHERE id='litterbox-shape'; DELETE FROM cloudflare_action_cancellations");
  db.exec("DELETE FROM d1_migrations WHERE name='0029_failure_notifications.sql'");
  for(const mode of ['strict','compatible'])
   await assert.rejects(()=>verifyWorkflowReleaseInventory(query,{mode,sourceFiles:files}),/exact v29/);
  db.prepare('INSERT INTO d1_migrations VALUES(?)').run(files.at(-1));
  db.exec("DELETE FROM d1_migrations WHERE name='0022_drop_claim_receipts.sql'");
  await assert.rejects(()=>verifyWorkflowReleaseInventory(query,{mode:'compatible',sourceFiles:files}),/inventory|prefix/);
 }finally{db.close();}
});

test('#265 strict maintenance keeps unknown Provider effects fenced across the complete inventory',async t=>{
 const {workflowReleaseProof}=await import('./manual-worker-release.mjs');
 const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
 const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
 const digest='a'.repeat(64),deployment='11111111-1111-4111-8111-111111111111';
 const ref='refs/heads/main';
 const action={repository:'fixture/repo',repositoryId:1234,workflowId:12,
  workflowPath:'.github/workflows/ubuntu.yml',type:'session',ref,commitSha:'b'.repeat(40),contractDigest:digest};
 const modes=['workflow-freeze-check','workflow-maintenance-check'];
 const env={ACTIONS_INGRESS_QUIESCED:'true'};
 async function scenario({provider='bark',attempt='succeeded',proof='none',mutation,settled=false,sessionLinked=provider==='bark'}={}){
  const db=new DatabaseSync(':memory:');
  try{
   db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
   for(const name of files){
    db.exec(readFileSync(new URL(name,dir),'utf8'));
    db.prepare('INSERT INTO d1_migrations VALUES(?)').run(name);
   }
   const bark=provider==='bark',weixin=provider==='weixin';
   const name=bark?'bark.send_notification':weixin?'weixin.send_text':
    provider==='litterbox'?'litterbox.upload_file':provider+'.execute';
   const errorCode=bark?'bark_outcome_unknown':provider+'_outcome_unknown';
   const withAction={executor:'cloudflare',provider,action:name,contract_digest:digest,
    input:sessionLinked?{session_step_id:'source'}:provider==='litterbox'?
      {file_name:'sample.txt',size_bytes:12,sha256:digest,time:'1h'}:{text:'historical fixture'}};
   const notify={id:'notify',uses:'action.run',needs:sessionLinked?['source']:[],with:withAction};
   const plan={version:1,github_execution_approved:sessionLinked,github_action_approvals:sessionLinked?[action]:[],
    cloudflare_execution_approved:true,
    cloudflare_action_approvals:[{executor:'cloudflare',provider,action:name,contract_digest:digest,deployment_id:deployment}],
    steps:[...(sessionLinked?[{id:'source',uses:'github.run',with:{capability:'github.action',action}}]:[]),notify]};
   const native={instance_id:'run',status:'complete',observed_at:1000};
   if(proof==='retired')Object.assign(native,{
    historical_source:{release_run_id:11,job_id:22,step:'Read synthetic retirement evidence'},
    retired_invocation:{invocation_id:'effect',deployment_id:deployment,retirement_release_id:33,observed_at:1100},
   });
   const rows={
    step:'notify',source:sessionLinked?'physical-source':'effect',deployment,
    generation:weixin?1:0,
   };
   if(mutation==='wrong scope'){
    rows.step='different';
    plan.steps.push({id:'different',uses:'result.emit',with:{data:null}});
   }
   if(mutation==='wrong deployment')rows.deployment='22222222-2222-4222-8222-222222222222';
   if(mutation==='wrong native identity')native.instance_id='unrelated';
   if(mutation==='wrong source')rows.source='unrelated-attempt';
   // Historical self-sourced Weixin plans predate explicit action grants.
   if(weixin&&!sessionLinked)delete plan.cloudflare_action_approvals;
   if(mutation==='self-source for linked notification')rows.source='effect';
   if(mutation==='retirement observation precedes native observation')native.retired_invocation.observed_at=999;
   if(mutation==='wrong generation')rows.generation=0;
   if(mutation==='invalid historical artifact')native.historical_source.job_id=0;
   if(mutation==='steps null')plan.steps=null;
   if(mutation==='malformed source input')withAction.input.session_step_id=42;
   if(mutation==='wrong contract')plan.cloudflare_action_approvals[0].contract_digest='c'.repeat(64);
   if(mutation==='unapproved')plan.cloudflare_execution_approved=false;
   if(mutation==='untrusted proof')delete native.historical_source;
   db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','fixture','{}',1,1)");
   db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d',?,1)").run(JSON.stringify(plan));
   if(mutation==='wrong version'){
    const differentPlan=structuredClone(plan);
    differentPlan.steps.find(s=>s.id==='notify').with.contract_digest='d'.repeat(64);
    differentPlan.cloudflare_action_approvals[0].contract_digest='d'.repeat(64);
    db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('other-version','wf','different',?,1)")
     .run(JSON.stringify(differentPlan));
   }
   db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,execution_terminal_proof) VALUES('run','wf','v','run','d','{}','started',?,?,1,2,?)")
    .run(bark||settled?'succeeded':'indeterminate',bark||settled?null:errorCode,JSON.stringify(native));
   if(mutation==='no immutable plan')db.exec("UPDATE workflow_versions SET plan='null' WHERE id='v'");
   if(mutation==='wrong version')db.exec("UPDATE runs SET version_id='other-version' WHERE id='run'");
   const step=db.prepare("INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at) VALUES('run',?,?,?,2)");
   if(mutation!=='no step or invocation')step.run('notify',settled?'succeeded':'indeterminate',settled?null:errorCode);
   if(rows.step!=='notify')step.run(rows.step,'indeterminate',errorCode);
   if(sessionLinked){
    step.run('source','succeeded',null);
    db.exec("INSERT INTO session_executions(run_id,step_id,slot,state,created_at,updated_at) VALUES('run','source',1,'terminated',1,2)");
    if(attempt!=='absent'){
     db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,resolved_sha,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES('physical-source','run','source','github.action','dispatch',?,?,?,?,?,?,42,1,42,1,1,2)")
      .run(attempt,action.repository,String(action.repositoryId),action.repository+'/'+action.workflowPath+'@'+ref,ref,action.commitSha);
    }
   }
   if(!['no invocation','no step or invocation'].includes(mutation)){
    db.prepare("INSERT INTO cloudflare_action_invocations(run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,contract_digest,deployment_id,created_at) VALUES('run',?,'effect',?,?,?,?,?,1)")
     .run(rows.step,rows.source,digest,rows.generation,digest,rows.deployment);
   }
   const snapshot=()=>Object.fromEntries(['runs','run_steps','step_attempts','cloudflare_action_invocations'].map(table=>
    [table,db.prepare('SELECT * FROM '+table+' ORDER BY rowid').all()]));
   const before=snapshot(),maintenance=[];
   const io={sourceFiles:files,query:async(sql,params=[])=>db.prepare(sql).all(...params),
    observe:async()=>{throw Error('unexpected native request');},
    observeRelated:async(_run,fact)=>fact,
    nativeDrain:async ids=>assert.deepEqual(ids,[]),
    maintenance:async phase=>maintenance.push(phase),
   };
   const rejectionReason={
    'no invocation':/without exactly one Invocation reservation/,
    'wrong scope':/without exactly one Invocation reservation/,
    'no step or invocation':/execution receipt missing/,
    'steps null':/immutable Plan invalid/,
    'no immutable plan':/immutable Plan invalid/,
    'wrong native identity':/native terminal observation unavailable or mismatched/,
    'wrong contract':/immutable Step or source evidence mismatch/,
    'unapproved':/immutable Step or source evidence mismatch/,
    'wrong version':/immutable Step or source evidence mismatch/,
    'wrong source':/immutable Step or source evidence mismatch/,
    'self-source for linked notification':/immutable Step or source evidence mismatch/,
    'malformed source input':/authorization or source evidence mismatch/,
   }[mutation]??(attempt==='claimed'?/physical termination or identity unresolved/:
    attempt==='absent'?/authorization or source evidence mismatch/:
    proof==='retired'?/retired invocation identity or execution proof unresolved/:
    /Cloudflare execution closure not proven/);
   const rejects=mutation==='malformed source input'||
    (!settled&&(proof!=='retired'||!weixin||!!mutation||(sessionLinked&&attempt!=='succeeded')));
   for(const mode of modes){
    if(rejects)await assert.rejects(()=>workflowReleaseProof(mode,io,env),rejectionReason,mode);
    else{
     const result=await workflowReleaseProof(mode,io,env);
     if(proof==='retired')assert.deepEqual(result.proofs.run,native);
    }
    assert.deepEqual(snapshot(),before,'maintenance must not rewrite or replay historical business evidence');
   }
   if(attempt!=='claimed'){
    await workflowReleaseProof('workflow-check',io,{});
    assert.deepEqual(snapshot(),before,'ordinary release must remain read-only');
   }
   assert(maintenance.length>=2);
  }finally{db.close();}
 }
 for(const [label,opts] of [
  ['Bark completed source alone is not Provider proof',{}],
  ['Bark absent source', {attempt:'absent'}],
  ['Bark claimed source', {attempt:'claimed'}],
  ['successful Bark parent with neither Step nor Invocation is still inspected', {mutation:'no step or invocation'}],
  ['Litterbox self-source alone', {provider:'litterbox'}],
  ['new unrelated Provider is not implicitly exempt', {provider:'fixture-provider'}],
  ['deleting the sole invocation does not turn Unknown into success', {provider:'litterbox',mutation:'no invocation'}],
  ['old Weixin retirement evidence with a terminal Session source', {provider:'weixin',proof:'retired',sessionLinked:true}],
  ['old Weixin self-sourced retirement evidence without an explicit grant', {provider:'weixin',proof:'retired'}],
  ['Bark cannot borrow historical retirement evidence', {proof:'retired'}],
  ['Litterbox cannot borrow historical retirement evidence', {provider:'litterbox',proof:'retired'}],
  ...['no invocation','wrong scope','wrong deployment','wrong native identity','wrong source',
   'wrong contract','unapproved','wrong version','untrusted proof','invalid historical artifact',
   'steps null','no immutable plan','no step or invocation','self-source for linked notification',
   'retirement observation precedes native observation','wrong generation']
   .map(mutation=>[mutation,{provider:'weixin',proof:'retired',sessionLinked:true,mutation}]),
  ['malformed old source input cannot authenticate an unknown receipt', {mutation:'malformed source input'}],
  ['actually completed Provider remains accepted', {settled:true}],
 ])await t.test(label,()=>scenario(opts));
});

test('#1046 arbitrary new Task identity can be proven by live physical read and persisted additively, not a historical exception',async()=>{
 const {workflowReleaseProof,observeRelatedTaskFacts}=await import('./manual-worker-release.mjs');
 const {observeGitHubTaskTerminalFact}=await import('../apps/workflow-mcp-worker/src/github-action-attempt-inspection.ts');
 const {inspectGitHubActionRun}=await import('../apps/workflow-mcp-worker/src/github-action-run-inspection.ts');
 const db=new DatabaseSync(':memory:');
 try{
  const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
  const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
  db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
  for(const name of files){db.exec(readFileSync(new URL(name,dir),'utf8'));db.prepare('INSERT INTO d1_migrations VALUES(?)').run(name);}
  const action={repository:'autoactions/github-actions',repositoryId:1452488311,workflowId:413147310,
   workflowPath:'.github/workflows/download.yml',commitSha:'a'.repeat(40),type:'task',contractDigest:'b'.repeat(64)};
  const ref='refs/heads/main',sha='c'.repeat(40);
  const plan={version:1,name:'Current task',github_execution_approved:true,github_action_approvals:[action],
   steps:[{id:'task',uses:'github.run',needs:[],with:{capability:'github.action',action:{...action,ref,inputs:{}}}}]};
  const id='12345678-1234-4123-8123-123456789abc',attemptId='12345678-1234-4123-8123-123456789def';
  const native={instance_id:id,status:'complete',observed_at:1000};
  db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','test','{}',1,1)");
  db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','wf','d',?,1)").run(JSON.stringify(plan));
  db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,execution_terminal_proof) VALUES(?,'wf','v',?,'d','{}','started','indeterminate','github_action_native_check_unconfirmed',1,2,?)").run(id,id,JSON.stringify(native));
  db.prepare("INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at) VALUES(?,'task','indeterminate','github_action_native_check_unconfirmed',2)").run(id);
  db.prepare("INSERT INTO step_attempts(attempt_id,run_id,step_id,capability_id,dispatch_id,state,repository,repository_id,workflow_ref,ref,resolved_sha,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt,created_at,updated_at) VALUES(?,?,'task','github.action','dispatch','claimed',?,?,?,?,?,42,1,42,1,1,2)")
   .run(attemptId,id,action.repository,String(action.repositoryId),action.repository+'/'+action.workflowPath+'@'+ref,ref,sha);
  const query=async(sql,params=[])=>db.prepare(sql).all(...params);
  const rowBefore=db.prepare('SELECT * FROM step_attempts').all();
  const runBefore=db.prepare('SELECT id,outcome,error_code,updated_at FROM runs').all();
  let physicalReads=0,badHead=false;
  const inspect=(p,a)=>observeGitHubTaskTerminalFact(p,a,'test-only',
   (reviewed,r,n,t,f)=>inspectGitHubActionRun(reviewed,r,n,t,f,async()=>{
    physicalReads++;
    return Response.json({id:r,workflow_id:action.workflowId,run_attempt:n,repository:{id:action.repositoryId,full_name:action.repository},
     path:action.workflowPath,head_branch:'main',head_sha:badHead?'d'.repeat(40):sha,
     event:'workflow_dispatch',status:'completed',conclusion:'failure'});
   }),2000);
  const io={query,sourceFiles:files,observe:async()=>{throw Error('native proof already persisted');},
   observeRelated:(r,n,e)=>observeRelatedTaskFacts(r,n,e,inspect),maintenance:async()=>{},
   nativeDrain:async ids=>assert.deepEqual(ids,[]),
   };
  badHead=true;
  await assert.rejects(()=>workflowReleaseProof('workflow-check',io,{ACTIONS_INGRESS_QUIESCED:'false'}),/terminal evidence/);
  badHead=false;
  const live=await workflowReleaseProof('workflow-check',io,{ACTIONS_INGRESS_QUIESCED:'false'});
  assert.equal(live.proofs[id].github_attempts[0].attempt_id,attemptId);
  assert.equal(live.proofs[id].github_attempts[0].conclusion,'failure');
  assert.equal(JSON.parse(db.prepare('SELECT execution_terminal_proof AS p FROM runs').get().p).github_attempts,undefined,
   'routine release is read-only');
  const persisted=JSON.parse(db.prepare('SELECT execution_terminal_proof AS p FROM runs').get().p);
  db.prepare('UPDATE runs SET execution_terminal_proof=? WHERE id=?')
   .run(JSON.stringify({...persisted,github_attempts:live.proofs[id].github_attempts}),id);
  const reads=physicalReads;
  const reused=await workflowReleaseProof('workflow-check',io,{ACTIONS_INGRESS_QUIESCED:'false'});
  assert.equal(physicalReads,reads,'persisted physical Task facts require no external query');
  assert.deepEqual(reused.proofs[id].github_attempts,live.proofs[id].github_attempts);
  assert.deepEqual(db.prepare('SELECT * FROM step_attempts').all(),rowBefore);
  assert.deepEqual(db.prepare('SELECT id,outcome,error_code,updated_at FROM runs').all(),runBefore);
 }finally{db.close();}
});

test('#1046 Session release recognizes definitive rejection and never-dispatched slots, not an unresolved dispatch',async()=>{
 const {verifyWorkflowTerminalEvidence}=await import('./manual-worker-release.mjs');
 const run={id:'r',instance_id:'r',version_id:'v',start_state:'started',outcome:'failed'};
 const native={instance_id:'r',status:'complete',observed_at:1000};
 const attempt={run_id:'r',step_id:'session',attempt_id:'a',capability_id:'github.action',state:'rejected',
  candidate_run_id:null,candidate_run_attempt:null,owner_run_id:null,owner_run_attempt:null};
 const e={steps:[{run_id:'r',step_id:'session',status:'failed',error_code:'github_session_dispatch_rejected'}],
  attempts:[attempt],sessions:[{run_id:'r',step_id:'session',state:'terminated'}],callbacks:[],children:[],
  invocations:[],mcpFences:[],githubCancellations:[],cloudflareCancellations:[],childCancellations:[],gates:[],approvals:[],waits:[]};
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,e),native);
 assert.deepEqual(verifyWorkflowTerminalEvidence(run,native,{...e,attempts:[]}),native);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...e,attempts:[{...attempt,state:'dispatch_unknown'}]}),/terminal evidence/);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...e,attempts:[{...attempt,candidate_run_id:42}]}),/terminal evidence/);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...e,sessions:[{...e.sessions[0],state:'starting'}]}),/terminal evidence/);
 assert.throws(()=>verifyWorkflowTerminalEvidence(run,native,{...e,attempts:[],steps:[]}),/terminal evidence/);
});

test('current Workflow release D1 evidence is read-only and API failures identify the target',async()=>{
 const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'test-only'};
 const io=workflowReleaseIO(env,async()=>new Response('{}',{status:403}));
 assert.equal(io.write,undefined);
 await assert.rejects(()=>io.query('UPDATE runs SET outcome=?',['failed']),/must be SELECT/);
 await assert.rejects(()=>io.query('SELECT name FROM d1_migrations'),error=>
  error.message.includes('HTTP 403 api.cloudflare.com/client/v4/accounts/')&&
  error.message.endsWith('/query)'));
});

test('Workflow release evidence reads allow 30 seconds and identify timed-out endpoints',async()=>{
 const env={CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),CLOUDFLARE_API_TOKEN:'test-only'};
 const original=AbortSignal.timeout,observed=[];
 AbortSignal.timeout=ms=>{observed.push(ms);return original(ms);};
 try{
  const io=workflowReleaseIO(env,async url=>{
   if(String(url).endsWith('/query'))return new Response(JSON.stringify({success:true,
    result:[{success:true,results:[{name:'0001'}],meta:{changed_db:false,changes:0}}]}));
   return new Response('{}',{status:404});
  });
  assert.deepEqual(await io.query('SELECT name FROM d1_migrations'),[{name:'0001'}]);
  assert.equal(await io.observe({instance_id:'00000000-0000-4000-8000-000000000001'}),null);
 }finally{AbortSignal.timeout=original;}
 assert.deepEqual(observed,[30_000,30_000]);
 const io=workflowReleaseIO(env,async()=>{throw new DOMException('The operation was aborted due to timeout','TimeoutError');});
 await assert.rejects(()=>io.query('SELECT name FROM d1_migrations'),/Workflow release evidence request timed out at .*\/query/);
});


test('native Workflow candidate preserves active runtime values and applies reviewed source bindings', async()=>{
 const {nativeWorkflowVersionCandidate,configurationDigest,verifyWorkflowCandidate,workflowModulesDigest}=await import('./manual-worker-release.mjs');
 const activeId='11111111-1111-4111-8111-111111111111';
 const nextId='22222222-2222-4222-8222-222222222222';
 const sha='a'.repeat(40);
 const modules=[{name:'index.js',content_type:'application/javascript+module',content_base64:'YQ=='}];
 const version={id:activeId,compatibility_date:'2026-09-10',compatibility_flags:[],bindings:[
   {name:'SECRET_REQUIRED',type:'secret_text'},
   {name:'SECRET_NEW_CREDENTIAL',type:'secret_text'},
   {name:'VAR_NEW_BUSINESS',type:'plain_text',text:'current'},
   {name:'STABLE_VALUE',type:'plain_text',text:'old-source'},
   {name:'DB',type:'d1',database_id:'old-db'},
   {name:'CONFIGURATION',type:'service',service:'old-config',entrypoint:'Read',environment:'production'},
   {name:'WORKFLOW',type:'workflow',workflow_name:'orchestrator',class_name:'Runner'},
 ]};
 const source={compatibility_date:'2026-09-12',compatibility_flags:['temporal'],
   secrets:{required:['SECRET_REQUIRED']},vars:{STABLE_VALUE:'new-source'},
   d1_databases:[{binding:'DB',database_id:'new-db'}],
   services:[{binding:'ACTIONS',service:'actions',entrypoint:'Execute'}],
   workflows:[{binding:'WORKFLOW',name:'orchestrator',class_name:'Runner'}]};
 const {body,desiredWorkflowConfigDigest}=nativeWorkflowVersionCandidate(version,modules,sha,source);
 const expectedBindings=[
   {name:'STABLE_VALUE',type:'plain_text',text:'new-source'},
   {name:'DB',type:'d1',database_id:'new-db'},
   {name:'ACTIONS',type:'service',service:'actions',entrypoint:'Execute',environment:'production'},
   {name:'WORKFLOW',type:'workflow',workflow_name:'orchestrator',class_name:'Runner'},
   ...version.bindings.slice(0,3)
 ];
 assert.deepEqual(body.bindings,[...expectedBindings.slice(0,4),...expectedBindings.slice(4).map(({name})=>
   ({name,type:'inherit',version_id:activeId}))]);
 assert.ok(!('id' in body)&&!('env' in body));
 assert.equal(body.compatibility_date,source.compatibility_date);
 assert.deepEqual(body.compatibility_flags,source.compatibility_flags);
 assert.ok(!body.bindings.some(b=>b.name==='CONFIGURATION'));
 assert.ok(body.bindings.filter(b=>b.type==='inherit').every(b=>!('text' in b)));
 const candidate={...body,id:nextId,bindings:expectedBindings.map(b=>b.type==='d1'?{...b,id:b.database_id}:b)};
 assert.equal(desiredWorkflowConfigDigest,configurationDigest(candidate));
 const previous={desiredWorkflowConfigDigest,desiredWorkflowModuleDigest:workflowModulesDigest(modules)};
 assert.equal(verifyWorkflowCandidate(previous,candidate,nextId,sha),true);
 assert.throws(()=>verifyWorkflowCandidate(previous,{...candidate,bindings:candidate.bindings.map(b=>
   b.type==='d1'?{...b,id:'wrong-db'}:b)},nextId,sha),/D1 binding identity mismatch/);

 const stale={...candidate,bindings:expectedBindings.map(b=>b.name==='VAR_NEW_BUSINESS'?{...b,text:'undeployed-candidate'}:b)};
 assert.throws(()=>verifyWorkflowCandidate(previous,stale,nextId,sha),/differs/);
 const missing={...version,bindings:version.bindings.filter(b=>b.name!=='SECRET_REQUIRED')};
 assert.throws(()=>nativeWorkflowVersionCandidate(missing,modules,sha,source),/Required runtime Secret missing/);
 const collision={...source,vars:{SECRET_REQUIRED:'not-a-secret'}};
 assert.throws(()=>nativeWorkflowVersionCandidate(version,modules,sha,collision),/conflicts with runtime binding/);
 const resourceCollision={...source,services:[{binding:'VAR_NEW_BUSINESS',service:'actions',entrypoint:'Execute'}]};
 assert.throws(()=>nativeWorkflowVersionCandidate(version,modules,sha,resourceCollision),/conflicts with runtime binding/);
 const duplicate={...source,vars:{DB:'wrong'}};
 assert.throws(()=>nativeWorkflowVersionCandidate(version,modules,sha,duplicate),/Duplicate Workflow source binding/);
 assert.throws(()=>nativeWorkflowVersionCandidate({...version,id:'latest'},modules,sha,source),/exact active Version/);
});

test('Workflow release uses native active-version inheritance and exact candidate readback',()=>{
 const release=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 const script=readFileSync(new URL('./manual-worker-release.mjs',import.meta.url),'utf8');
 const publish=release.slice(release.indexOf('      - name: Publish exactly selected Worker'));
 assert.match(publish,/versions upload --dry-run/);
 assert.ok(publish.indexOf('candidate-upload workflow-mcp-worker')<publish.indexOf('candidate-activate workflow-mcp-worker'));
 for(const marker of ['nativeWorkflowVersionCandidate(version,modules,sourceSha,sourceConfig)','readNativeVersion(account,token,id,previous.version_id)','readNewWorkflowVersion(account,token,id,candidate,true)'])
   assert.ok(script.includes(marker),marker);
 assert.doesNotMatch(script,/pinnedWorkflowVersionBody|readWorkflowStagedVariables|configurationSync/);
 assert.doesNotMatch(release,/inputs.operation|RELEASE_OPERATION|WORKER_SECRETS_FILE|WORKER_VARIABLES_FILE|secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN/);
 assert.ok(release.includes('always() && !cancelled()'));
 const step=release.slice(release.indexOf('- name: Recheck Workflow GitHub executor and unchanged baseline'),release.indexOf('- name: Recheck unified Actions Worker before Workflow publication'));
 assert.doesNotMatch(step,/WORKFLOW_GITHUB_DISPATCH_TOKEN|WORKFLOW_MCP_PORTAL_CLIENT_ID|CLERK_OWNER_USER_ID/);
 assert.match(step,/identity-recheck/);
});

test('Workflow version release refuses unsupported script-level source changes',()=>{
 const config=readConfiguration('workflow-mcp-worker',readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8'));
 for(const mutate of [
  c=>delete c.build,
  c=>c.build={command:'pnpm other'},
  c=>c.build={...c.build,cwd:'../other'},
  c=>c.triggers.crons=['*/5 * * * *'],
  c=>c.routes[0].pattern='unexpected.example',
  c=>c.workers_dev=true,
  c=>c.preview_urls=true,
  c=>c.kv_namespaces=[{binding:'KV',id:'other'}],
  c=>c.services.push({binding:'CONFIGURATION',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint'}),
  c=>c.secrets.required.push('OPTIONAL_BUSINESS'),
 ]){const changed=structuredClone(config);mutate(changed);assert.throws(()=>verifyWorkflowReleaseConfig(changed));}
});

test('native Workflow verifies required bindings, reviewed identity, types and exact source resources',async()=>{
 const {verifyNativeWorkflowBindings}=await import('./manual-worker-release.mjs');
 const {bindings,sourceConfig}=workflowReadbackFixture();
 const base={id:'11111111-1111-4111-8111-111111111111',compatibility_date:'2026-09-10',compatibility_flags:['temporal']};
 const verify=(rows,options={})=>verifyNativeWorkflowBindings({...base,bindings:rows},sourceConfig,
  {mode:'readback',expectedWorkflowIdentity:executorIdentity,...options});
 assert.equal(verify(bindings),true);
 assert.equal(verify(bindings.map(b=>b.type==='d1'?{...b,id:b.database_id}:b)),true);
 assert.throws(()=>verify(bindings.map(b=>b.type==='d1'?{...b,id:'wrong-db'}:b)),/D1 binding identity mismatch/);

 assert.equal(verify(bindings.filter(b=>!['GITHUB_DISPATCH_TOKEN','MCP_PORTAL_CLIENT_SECRET','TUNNEL_API_TOKEN'].includes(b.name))),true);
 assert.equal(verify([...bindings,{name:'VAR_REGION',type:'plain_text',text:'fixture'},{name:'SECRET_WEBHOOK',type:'secret_text'}]),true);
 assert.throws(()=>verify(bindings.filter(b=>b.name!=='MCP_ACCESS_TOKEN')),/Required runtime Secret missing/);
 assert.throws(()=>verify([...bindings,{name:'VAR_REGION',type:'secret_text'}]),/name.type conflict/);
 assert.throws(()=>verify([...bindings,{name:'SECRET_REGION',type:'plain_text',text:'fixture'}]),/name.type conflict/);
 assert.throws(()=>verify([...bindings,{name:'VAR_REGION',type:'plain_text',text:'fixture'},{name:'SECRET_REGION',type:'secret_text'}]),/name.type conflict/);
 assert.throws(()=>verify([...bindings,bindings[0]]),/inventory invalid/);
 assert.throws(()=>verify(bindings,{expectedWorkflowIdentity:{...executorIdentity,repositoryId:9}}),/executor identity/);
 for(const name of ['DB','WORKFLOW','ACTIONS','REMOTE_CONTROL_OWNER','WORKFLOW_MCP_PORTAL_ENDPOINT','WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE']){
  assert.throws(()=>verify(bindings.filter(b=>b.name!==name)),/source resource or Variable/);
 }
 assert.throws(()=>verify([...bindings,{name:'CONFIGURATION',type:'service',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint',environment:'production'}]),/source resource or Variable/);
 assert.throws(()=>verify(bindings.map(b=>b.name==='SESSION_DOMAIN'?{...b,text:'invalid domain'}:b)),/Session domain/);
});

test('maintenance accepts only a complete, identity-bound private execution fact without changing business Unknown',async t=>{
 const {workflowReleaseProof}=await import('./manual-worker-release.mjs');
 const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
 const files=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
 const run='11111111-1111-4111-8111-111111111111',version='22222222-2222-4222-8222-222222222222';
 const invocation='33333333-3333-4333-8333-333333333333',deployment='44444444-4444-4444-8444-444444444444';
 const other='55555555-5555-4555-8555-555555555555',digest='a'.repeat(64),input='b'.repeat(64);
 const step='effect',grant={executor:'cloudflare',provider:'fixture',action:'fixture.effect',contract_digest:digest,deployment_id:deployment};
 for(const scenario of [
  'exact','compatible Provider deployment','missing private closure','wrong run','wrong Plan','wrong Step','wrong Invocation','wrong deployment',
  'wrong input digest','wrong contract digest','unknown closure kind','awaiting continuation',
  'duplicate proof','missing reservation','late reservation','missing approval','malformed original deployment','ambiguous original approval',
  'disputed native status','current cancellation','still waiting','affected resource drift',
 ])await t.test(scenario,async()=>{
  const db=new DatabaseSync(':memory:');
  const plan={version:1,cloudflare_execution_approved:scenario!=='missing approval',
   cloudflare_action_approvals:[{...grant,deployment_id:scenario==='compatible Provider deployment'?other:
    scenario==='malformed original deployment'?'unbound':deployment},...(scenario==='ambiguous original approval'?[{...grant,deployment_id:other}]:[])],
   steps:[{id:step,uses:'action.run',with:{...grant,input:{value:'synthetic'}}}]};
  const closure={kind:'synchronous-v1',run_id:run,step_id:step,invocation_id:invocation,deployment_id:deployment,input_digest:input,contract_digest:digest};
  const changes={
   'wrong run':{run_id:other},'wrong Step':{step_id:'different'},
   'wrong Invocation':{invocation_id:other},'wrong deployment':{deployment_id:other},
   'wrong input digest':{input_digest:'c'.repeat(64)},'wrong contract digest':{contract_digest:'c'.repeat(64)},
   'unknown closure kind':{kind:'unknown-future'},'awaiting continuation':{continuation:'queued'},
  };
  Object.assign(closure,changes[scenario]);
  const completed={kind:'cloudflare-execution-closures-v1',run_id:run,version_id:scenario==='wrong Plan'?other:version,closures:[closure]};
  if(scenario==='duplicate proof')completed.closures.push(closure);
  const native={instance_id:run,status:scenario==='disputed native status'?'errored':'complete',observed_at:30,
   ...(scenario==='missing private closure'?{}:{cloudflare_executions:completed})};
  try{
   db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
   for(const file of files){
    db.exec(readFileSync(new URL(file,dir),'utf8'));
    db.prepare('INSERT INTO d1_migrations VALUES(?)').run(file);
   }
   db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('wf','fixture','{}',1,1)");
   db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,'wf','d',?,1)").run(version,JSON.stringify(plan));
   db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,error_code,created_at,updated_at,execution_terminal_proof) VALUES(?,'wf',?,?,'d','{}','started','indeterminate','cloudflare_outcome_unknown',1,2,?)").run(run,version,run,JSON.stringify(native));
   db.prepare("INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at) VALUES(?,?,'indeterminate','cloudflare_outcome_unknown',2)").run(run,step);
   if(scenario==='still waiting')
    db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,'wait','running',2)").run(run);
   if(scenario!=='missing reservation')
    db.prepare("INSERT INTO cloudflare_action_invocations(run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,contract_digest,deployment_id,created_at) VALUES(?,?,?,?,?,0,?,?,?)")
     .run(run,step,invocation,invocation,input,digest,deployment,scenario==='late reservation'?31:2);
   if(scenario==='current cancellation')
    db.prepare("INSERT INTO cloudflare_action_cancellations(run_id,step_id,created_at) VALUES(?,?,10)").run(run,step);
   const snapshot=()=>Object.fromEntries(['runs','run_steps','cloudflare_action_invocations'].map(t=>
    [t,db.prepare('SELECT * FROM '+t).all()]));
   const before=snapshot();
   let resourceChecks=0,nativeFallbacks=0;
   const io={sourceFiles:files,query:async(sql,params=[])=>{
    assert.match(sql,/^\s*(SELECT|WITH)\b/i);return db.prepare(sql).all(...params);
   },observe:async()=>{nativeFallbacks++;throw Error('unexpected lookup');},
   maintenance:async()=>{
    resourceChecks++;
    if(scenario==='affected resource drift'&&resourceChecks===2)throw Error('changed relevant release resource');
   },nativeDrain:async ids=>assert.deepEqual(ids,[])};
   for(const mode of ['workflow-freeze-check','workflow-maintenance-check']){
    resourceChecks=0;
    if(['exact','compatible Provider deployment'].includes(scenario)){
     const verified=await workflowReleaseProof(mode,io,{ACTIONS_INGRESS_QUIESCED:'true'});
     assert.deepEqual(verified.proofs[run].cloudflare_executions,completed);
     assert.equal(resourceChecks,2);
    }else{
     await assert.rejects(()=>workflowReleaseProof(mode,io,{ACTIONS_INGRESS_QUIESCED:'true'}),/execution|terminal|identity|related|resource|authorization/i);
    }
    assert.deepEqual(snapshot(),before);
   }
   assert.equal(nativeFallbacks,0);
   if(scenario==='exact')await workflowReleaseProof('workflow-check',io,{});
  }finally{db.close();}
 });
});

test('a Bark contract transition cannot use the ordinary upload or activation proof',async t=>{
 const {workflowPublicationProof}=await import('./manual-worker-release.mjs');
 const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
 const sourceFiles=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
 for(const name of sourceFiles){
  db.exec(readFileSync(new URL(name,dir),'utf8'));db.prepare('INSERT INTO d1_migrations VALUES(?)').run(name);
 }
 const {BARK_CLOUDFLARE_ACTION:{action:currentBark}}=await import('../apps/workflow-mcp-worker/src/cloudflare-action-contract.ts');
 const oldBark=['bark.send_notification','bark.send'].find(name=>name!==currentBark);
 assert.ok(oldBark);
 const plan={steps:[{id:'notify',uses:'action.run',with:{executor:'cloudflare',provider:'bark',action:oldBark}}]};
 const versions=db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,1)");
 const work=db.prepare("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES(?,?,'{}',1,1)");
 work.run('w','current');versions.run('old','w','a',JSON.stringify(plan));
 versions.run('new','w','b',JSON.stringify({steps:[{id:'notify',uses:'action.run',with:{executor:'cloudflare',provider:'bark',action:currentBark}}]}));
 const use=db.prepare("UPDATE workflows SET active_version_id=?,state=? WHERE id='w'");
 const gate=db.prepare("UPDATE cloudflare_action_gate SET state=? WHERE id=1");
 const phases=[];
 const io={sourceFiles,query:async(sql,args=[])=>db.prepare(sql).all(...args),
  observe:async()=>{throw Error('unexpected native request');},nativeDrain:async ids=>{assert.deepEqual(ids,[]);phases.push('ordinary');},
  maintenance:async phase=>{assert.equal(phase,'frozen');phases.push(phase);
   assert.equal(db.prepare("SELECT count(*) AS n FROM workflows WHERE state='active'").get().n,0);
   assert.equal(db.prepare("SELECT state FROM cloudflare_action_gate").get().state,'frozen');
  }};
 const stop={ACTIONS_INGRESS_QUIESCED:'true'};
 gate.run('open');use.run('old','active');
 await assert.rejects(()=>workflowPublicationProof(io,{}),/published Bark contract requires a frozen cutover/);
 assert.deepEqual(phases,[]);
 use.run('old','paused');
 await assert.rejects(()=>workflowPublicationProof(io,{}),/published Bark contract requires a frozen cutover/);
 await assert.rejects(()=>workflowPublicationProof(io,stop),/requested cutover is not frozen/i);
 gate.run('frozen');
 await assert.rejects(()=>workflowPublicationProof(io,{}),/independently verified ingress quiescence/);
 assert.deepEqual(phases,[]);
 await workflowPublicationProof(io,stop);assert.deepEqual(phases.splice(0),['frozen','frozen']);
 db.prepare("UPDATE workflow_versions SET plan=? WHERE id='old'").run(JSON.stringify({steps:[],failure_notification:true,cloudflare_action_approvals:[{action:oldBark}]}));
 gate.run('open');
 await assert.rejects(()=>workflowPublicationProof(io,{}),/published Bark contract requires a frozen cutover/);
 use.run('new','active');await workflowPublicationProof(io,{});assert.deepEqual(phases.splice(0),['ordinary']);
 // A historical retired identity does not block an ordinary unaffected publish.
 assert.equal(db.prepare("SELECT json_extract(plan,'$.cloudflare_action_approvals[0].action') AS action FROM workflow_versions WHERE id='old'").get().action,oldBark);
 // Gate drift during a check must not leave a proof reusable.
 await assert.rejects(()=>workflowPublicationProof({...io,nativeDrain:async()=>gate.run('frozen')},{}),/gate changed during/);
});

test('the protected non-compatible drain rejects scheduled notification work outside native Workflow',async t=>{
 const {workflowReleaseProof}=await import('./manual-worker-release.mjs');
 const dir=new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url);
 const sourceFiles=readdirSync(dir).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 db.exec('CREATE TABLE d1_migrations(name TEXT NOT NULL UNIQUE)');
 for(const name of sourceFiles){
  db.exec(readFileSync(new URL(name,dir),'utf8'));db.prepare('INSERT INTO d1_migrations VALUES(?)').run(name);
 }
 db.exec("INSERT INTO workflows(id,name,draft,created_at,updated_at) VALUES('w','fixture','{}',1,1); INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES('v','w','d','{}',1)");
 const insert=db.prepare("INSERT INTO workflow_failure_notifications(id,workflow_id,version_id,outcome,occurred_at,status,invocation_id,receipt_code,updated_at) VALUES(?,'w','v','not_started',1,?,?,?,1)");
 const io={sourceFiles,query:async(sql,args=[])=>db.prepare(sql).all(...args),maintenance:async()=>{},nativeDrain:async()=>{}};
 const env={ACTIONS_INGRESS_QUIESCED:'true'};
 const maintenance=readFileSync(new URL('../.github/workflows/workflow-maintenance.yml',import.meta.url),'utf8');
 const transition=Object.fromEntries([...maintenance.matchAll(/--command "(UPDATE cloudflare_action_gate SET state='(open|frozen)'[^"]+)"/g)].map(([,sql,phase])=>[phase,sql]));
 db.exec("UPDATE cloudflare_action_gate SET state='open' WHERE id=1");
 insert.run('pending','pending',null,null);
 assert.equal(db.prepare(transition.frozen).run().changes,0);
 assert.equal(db.prepare("SELECT state FROM cloudflare_action_gate WHERE id=1").get().state,'open');
 await assert.rejects(()=>workflowReleaseProof('workflow-freeze-check',io,env),/failure notification dispatch is not drained/);
 await workflowReleaseProof('workflow-check',io,{});
 await workflowReleaseProof('workflow-maintenance-check',io,env);
 assert.equal(db.prepare("SELECT status FROM workflow_failure_notifications WHERE id='pending'").get().status,'pending');
 insert.run('reserved','unknown','synthetic-invocation','bark_outcome_unconfirmed');
 assert.equal(db.prepare(transition.frozen).run().changes,0);
 db.exec("UPDATE cloudflare_action_gate SET state='frozen' WHERE id=1");
 await assert.rejects(()=>workflowReleaseProof('workflow-maintenance-check',io,env),/failure notification dispatch is not drained/);
 assert.equal(db.prepare(transition.open).run().changes,0);
 db.exec("UPDATE workflow_failure_notifications SET status='accepted',receipt_code='bark_accepted' WHERE id='reserved'");
 await workflowReleaseProof('workflow-maintenance-check',io,env);
 const future=Date.now()+60_000;
 db.prepare("UPDATE cloudflare_action_gate SET changed_at=? WHERE id=1").run(future);
 assert.equal(db.prepare(transition.open).run().changes,1);
 assert.equal(db.prepare("SELECT changed_at FROM cloudflare_action_gate WHERE id=1").get().changed_at,future+1);
 assert.equal(db.prepare("SELECT status FROM workflow_failure_notifications WHERE id='pending'").get().status,'pending');
});
