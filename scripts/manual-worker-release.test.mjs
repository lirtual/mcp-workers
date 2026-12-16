import test from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { DatabaseSync } from "node:sqlite";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { scriptExists, activeVersion, verifyBindings, parseWranglerVersion, verifyPublishedVersion, verifyWorkflowReleaseConfig, verifyDatabaseCutoverSource, verifyDatabaseHyperdriveSource, retryReleaseReadback, readConfiguration, workflowReleaseIO } from "./manual-worker-release.mjs";

const required = [
  { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
  { name: "RAINDROP_ACCESS_TOKEN", type: "secret_text" },
];
const secretList = [{ name: "MCP_ACCESS_TOKEN" }, { name: "RAINDROP_ACCESS_TOKEN" }];
const goodSettings = { bindings: required, observability: { enabled: true, logs: { invocation_logs: true } } };

test("Raindrop required Secret names and bindings are preserved", () => {
  assert.equal(verifyBindings("raindrop-mcp-worker", goodSettings, secretList), true);
  assert.throws(() => verifyBindings("raindrop-mcp-worker", goodSettings, []), /Secret missing/);
  assert.throws(() => verifyBindings("raindrop-mcp-worker", { ...goodSettings, bindings: [] }, secretList),
    /binding missing/);
  assert.throws(() => verifyBindings("raindrop-mcp-worker", { ...goodSettings, observability: {} }, secretList),
    /Invocation Logs/);
  assert.throws(() => verifyBindings("not-a-worker", goodSettings, secretList), /target/);
});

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

test("preflight accepts absent old runtime Secret bindings; readback does not",()=>{
 assert.equal(verifyBindings("raindrop-mcp-worker",goodSettings,[],{mode:"preflight"}),true);
 assert.throws(()=>verifyBindings("raindrop-mcp-worker",goodSettings,[],{mode:"readback"}),
   /Required runtime Secret missing/);
 assert.equal(verifyBindings("raindrop-mcp-worker",goodSettings,secretList,
   {mode:"readback"}),true);
});

test("Active-version readback requires exactly one 100 percent version", () => {
  const good = { deployments: [{ id: "deployment-one", versions: [{ version_id: "version-one", percentage: 100 }] }] };
  assert.deepEqual(activeVersion(good), { deployment_id: "deployment-one", version_id: "version-one" });
  assert.throws(() => activeVersion({ deployments: [] }), /unambiguous/);
  assert.throws(() => activeVersion({ deployments: [{ id: "mixed", versions: [
    { version_id: "a", percentage: 50 }, { version_id: "b", percentage: 50 },
  ] }] }), /unambiguous/);
});

test("retired IMA is rejected by release preflight", () => {
  assert.throws(() => verifyBindings("ima-mcp-worker", {}, []), /Release target not enabled/);
});

test("Remote production requires its local DeviceCoordinator and rejects legacy bindings", () => {
  const worker = "remote-control-mcp-worker";
  const productionNs = "abcd1234abcd1234abcd1234abcd1234";
  const sessionRpc={name:"WORKFLOW_SESSION_AUTHORIZATION",type:"service",
    service:"workflow-mcp-worker",entrypoint:"SessionAuthorization"};
  const clerkIdentity={CLERK_PUBLISHABLE_KEY:"pk_live_"+Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),CLERK_OWNER_USER_ID:"user_fixture"};
  const prod = { bindings: [
    ...Object.entries(clerkIdentity).map(([name,text])=>({name,type:"plain_text",text})),
    sessionRpc,
    { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
    { name: "REMOTE_CONTROL_INSTALL_ORIGIN", type: "plain_text", text: "https://rca.lirtual.dpdns.org" },
    {name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},
    { name: "DEVICE_COORDINATOR", class_name: "DeviceCoordinator",
      type: "durable_object_namespace", namespace_id: productionNs },
  ], observability: { enabled: true, logs: { invocation_logs: false } } };
  const secrets = [{name:"MCP_ACCESS_TOKEN"}];
  const options = { mode: "readback", expectedRcaClerkIdentity:clerkIdentity,
    sourceConfig: { routes: [{ pattern: "rca.lirtual.dpdns.org", custom_domain: true }] } };
  const reviewed=readConfiguration(worker,
    readFileSync(new URL('../apps/remote-control-mcp-worker/wrangler.jsonc',import.meta.url),'utf8'));
  assert.deepEqual(reviewed.services,[{
    binding:"WORKFLOW_SESSION_AUTHORIZATION",service:"workflow-mcp-worker",
    entrypoint:"SessionAuthorization"}]);
  for(const sourceBindings of [[],[{...reviewed.services[0],service:"untrusted-worker"}],
    [{...reviewed.services[0],entrypoint:"OtherEntrypoint"}],
    [...reviewed.services,reviewed.services[0]]])
    assert.throws(()=>readConfiguration(worker,JSON.stringify({...reviewed,
      services:sourceBindings})),/Session Service Binding/);
  assert.equal(verifyBindings(worker, prod, secrets, options), true);
  for(const name of Object.keys(clerkIdentity)){
    assert.throws(()=>verifyBindings(worker,{...prod,bindings:prod.bindings.filter(x=>x.name!==name)},secrets,options),/Clerk public identity/);
    assert.throws(()=>verifyBindings(worker,{...prod,bindings:prod.bindings.map(x=>x.name===name?{...x,text:"wrong"}:x)},secrets,options),/Clerk public identity/);
  }
  assert.equal(verifyBindings(worker,{...prod,bindings:prod.bindings.filter(
    b=>b.name!==sessionRpc.name)},secrets,{mode:"preflight"}),true);
  assert.throws(()=>verifyBindings(worker,{...prod,bindings:prod.bindings.filter(
    b=>b.name!==sessionRpc.name)},secrets,options),/Session Authorization Service Binding|Duplicate runtime binding/);
  for(const wrong of [{...sessionRpc,service:"untrusted-worker"},
    {...sessionRpc,entrypoint:"OtherEntrypoint"},
    {...sessionRpc,type:"plain_text"}])
    assert.throws(()=>verifyBindings(worker,{...prod,bindings:prod.bindings.map(
      b=>b.name===sessionRpc.name?wrong:b)},secrets,options),
      /Session Authorization Service Binding|Duplicate runtime binding/);
  assert.throws(()=>verifyBindings(worker,{...prod,
    bindings:[...prod.bindings,sessionRpc]},secrets,options),
    /Session Authorization Service Binding|Duplicate runtime binding/);
  assert.throws(() => verifyBindings(worker, prod, [], options), /Secret missing/);
  for (const name of ["BROWSER_APPROVAL_ACCESS_ISSUER",
    "BROWSER_APPROVAL_ACCESS_AUD","BROWSER_APPROVAL_ALLOWED_EMAIL",
    "BROWSER_APPROVAL_PUBLIC_ORIGIN"]) {
    assert.throws(() => verifyBindings(worker, { ...prod, bindings: [...prod.bindings,
      { name, type: name === "BROWSER_APPROVAL_PUBLIC_ORIGIN" ? "plain_text" : "secret_text" }] },
      secrets, options), /Retired Remote Control approval bindings|Unexpected runtime Secret/);
  }
  assert.throws(() => verifyBindings(worker, { ...prod,
    bindings: prod.bindings.filter(x => x.name !== "REMOTE_CONTROL_INSTALL_ORIGIN"),
  }, secrets, options), /installer origin/);
  assert.throws(() => verifyBindings(worker, { ...prod,
    bindings: prod.bindings.map(x => x.name === "REMOTE_CONTROL_INSTALL_ORIGIN"
      ? { ...x, text: "https://evil.example" } : x),
  }, secrets, options), /installer origin/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: prod.bindings.map(x => x.name === "DEVICE_COORDINATOR"
      ? { ...x, class_name: "LegacyCoordinator" } : x),
  }, secrets, options), /DeviceCoordinator/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: prod.bindings.map(x => x.name === "DEVICE_COORDINATOR"
      ? { ...x, script_name: "another-worker" } : x),
  }, secrets, options), /local DeviceCoordinator/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: [...prod.bindings,
      { name: "REMOTE_CONTROL_V2_ONLY", type: "plain_text", text: "true" }],
  }, secrets, options), /retired runtime switches/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: [...prod.bindings,
      { name: "REMOTE_CONTROL_V2_PREVIEW_ONLY", type: "plain_text", text: "true" }],
  }, secrets, options), /retired runtime switches/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: [...prod.bindings,
      { name: "V2_OWNER", type: "durable_object_namespace", namespace_id: "legacy-namespace",
        class_name: "LegacyCoordinator", script_name: "legacy-worker" }],
  }, secrets, { mode: "preflight" }), /legacy coordinator binding/);
  assert.throws(() => verifyBindings(worker, {
    ...prod, bindings: [...prod.bindings,
      { name: "V2_OWNER", type: "durable_object_namespace", namespace_id: "legacy-namespace",
        class_name: "LegacyCoordinator", script_name: "legacy-worker" }],
  }, secrets, options), /legacy coordinator binding/);
  const legacyVpc = { ...prod, bindings: [...prod.bindings,
    { name: "REMOTE_CONTROL_DEVICE", type: "vpc_service" }] };
  assert.throws(() => verifyBindings(worker, legacyVpc, secrets, options), /VPC/);
  assert.throws(() => verifyBindings(worker, legacyVpc, secrets, { mode: "preflight" }), /VPC/);
  assert.equal(verifyBindings(worker, prod, secrets,
    { mode: "preflight" }), true, "preflight accepts the current binding inventory only");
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

test("SSH release requires EdgeSSH D1, own DO and scoped key", () => {
  const worker = "ssh-mcp-worker";
  const source = JSON.parse(readFileSync(new URL("../apps/ssh-mcp-worker/wrangler.jsonc", import.meta.url), "utf8"));
  assert.deepEqual(source.secrets?.required, ["MCP_ACCESS_TOKEN", "SSH_ENCRYPTION_KEY"]);
  const secrets = [{ name: "MCP_ACCESS_TOKEN" }, { name: "SSH_ENCRYPTION_KEY" }];
  const bindings = [
    { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
    { name: "SSH_ENCRYPTION_KEY", type: "secret_text" },
    { name: "EDGE_SSH_DB", type: "d1", id: "bd5cfdc5-3db0-4af7-8e95-cbf3d65cfa94" },
    { name: "SSH_OPERATIONS", type: "durable_object_namespace", class_name: "SshOperationsDO" },
  ];
  const settings = { bindings, observability: { enabled: true, logs: { invocation_logs: true } } };
  assert.equal(verifyBindings(worker, settings, secrets), true);
  assert.throws(() => verifyBindings(worker, {
    ...settings, bindings: bindings.filter(b => b.name !== "SSH_OPERATIONS"),
  }, secrets), /SSH Durable Object/);
  assert.throws(() => verifyBindings(worker, {
    ...settings, bindings: bindings.filter(b => b.name !== "EDGE_SSH_DB"),
  }, secrets), /D1 binding/);
  assert.throws(() => verifyBindings(worker, {
    ...settings, bindings: [...bindings, { name: "EDGE_SSH_BROKER", type: "service" }],
  }, secrets), /legacy broker/);
  assert.throws(() => verifyBindings(worker, settings, secrets.slice(0, 1)), /Secret missing/);
});

test("Workflow release retires direct Configuration storage and preserves active-code sync",async()=>{
 const {configurationDigest,reviewedWorkflowConfigDigest,workflowModulesDigest,
  verifyWorkflowCandidate,pinnedWorkflowVersionBody,readWorkflowStagedVariables}=
  await import('./manual-worker-release.mjs');
 const workflow=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
 const releaseSource=readFileSync(new URL('./manual-worker-release.mjs',import.meta.url),'utf8');
 assert.match(releaseSource,/const version=await readNewWorkflowVersion\(account,token,id,candidate,true\);/);
 assert.match(workflow,/inputs.operation == 'sync'/);
 assert.match(releaseSource,/configurationSync/);
 assert.match(releaseSource,/Workflow legacy Configuration storage must be retired by a code release before configuration sync/);
 assert.match(workflow,/always\(\) && !cancelled\(\)/);
 assert.match(releaseSource,/\?include=modules/);
 const publish=workflow.slice(workflow.indexOf('      - name: Publish exactly selected Worker'));
 assert.ok(publish.includes('versions upload --dry-run --outdir "$bundle"'));
 assert.ok(publish.indexOf('candidate-upload workflow-mcp-worker')<
   publish.indexOf('candidate-activate workflow-mcp-worker'));
 const activeId='2b22ecb6-d67a-4ff2-83c6-828d92017ccf';
 const candidateId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',sha='a'.repeat(40);
 const modules=[{name:'index.js',content_type:'application/javascript+module',content_base64:'YQ=='},
  {name:'index.js.map',content_type:'application/source-map',content_base64:Buffer.from(
    '{"version":3,"sources":["index.ts"],"names":[],"mappings":"AAAA"}').toString('base64')}];
 const secrets={MCP_ACCESS_TOKEN:'new-portal',WORKFLOW_MCP_PORTAL_CLIENT_SECRET:'new-client',
   WORKFLOW_GITHUB_DISPATCH_TOKEN:'new-verified-credential',TUNNEL_API_TOKEN:'fixture-tunnel-token'};
 const variables={SESSION_DOMAIN:'sessions.example.invalid',CLOUDFLARE_ACCOUNT_ID:'a'.repeat(32),WORKFLOW_MCP_PORTAL_CLIENT_ID:'client-id',
   CLERK_OWNER_USER_ID:'user_fixture',
   WORKFLOW_MCP_PORTAL_ENDPOINT:'https://mcp-portal.lirtual.dpdns.org/mcp',
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-action',
   WORKFLOW_GITHUB_ACTION_IDENTITY:'{"repository":"autoactions/github-actions","repositoryId":3,"ciWorkflowId":5}'};
 const version={id:activeId,annotations:{'workers/tag':sha},bindings:[
   {name:'MCP_ACCESS_TOKEN',type:'secret_text'},
   {name:'WORKFLOW_GITHUB_DISPATCH_TOKEN',type:'secret_text'},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
   {name:'WORKFLOW_MCP_PORTAL_CLIENT_SECRET',type:'secret_text'},
   {name:'WORKFLOW_MCP_PORTAL_CLIENT_ID',type:'plain_text',text:'old-client'},
   {name:'DB',type:'d1',database_id:'db'},
   {name:'ACTIONS',type:'service',service:'actions',entrypoint:'Entrypoint',environment:'production'},
   {name:'CONFIGURATION',type:'service',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint',environment:'production'},
   {name:'WORKFLOW',type:'workflow',workflow_name:'orchestrator',class_name:'Runner'}],
   compatibility_date:'2026-09-10',compatibility_flags:[],usage_model:'standard',
   limits:{cpu_ms:50},placement:{mode:'smart'},cache_options:{enabled:false}};
 const sourceConfig={services:[
   {binding:'ACTIONS',service:'actions',entrypoint:'Entrypoint'},
   {binding:'CONFIGURATION',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint'},
   {binding:'REMOTE_CONTROL_OWNER',service:'remote-control-mcp-worker',entrypoint:'WorkflowOwnerControl'},
 ]};
 const body=pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables},sourceConfig);
 const legacyBindings=[
   {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'},
   {name:'CONFIGURATION_AGE_IDENTITY',type:'secret_text'},
   {name:'CONFIGURATION_RECOVERY_RECIPIENT',type:'plain_text',text:'age1fixture'},
 ];
 const legacyVersion={...version,bindings:[...version.bindings,...legacyBindings]};
 const retiredCandidate=pinnedWorkflowVersionBody(legacyVersion,modules,sha,{secrets,variables},sourceConfig);
 assert.equal(retiredCandidate.bindings.some(b=>['CONFIGURATION_BUCKET','CONFIGURATION_AGE_IDENTITY','CONFIGURATION_RECOVERY_RECIPIENT'].includes(b.name)),false);
 assert.deepEqual(retiredCandidate.bindings.find(b=>b.name==='CONFIGURATION'),
   {name:'CONFIGURATION',type:'service',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint',environment:'production'});
 assert.throws(()=>pinnedWorkflowVersionBody({...legacyVersion,bindings:legacyVersion.bindings.filter(b=>b.name!=='CONFIGURATION_RECOVERY_RECIPIENT')},
   modules,sha,{secrets,variables},sourceConfig),/binding group incomplete/);
 assert.throws(()=>pinnedWorkflowVersionBody(legacyVersion,modules,sha,
   {secrets:{...secrets,CONFIGURATION_AGE_IDENTITY:'AGE-SECRET-KEY-1FIXTURE'},variables},sourceConfig),/must not stage/);
 assert.throws(()=>pinnedWorkflowVersionBody(legacyVersion,modules,sha,
   {secrets,variables:{...variables,CONFIGURATION_RECOVERY_RECIPIENT:'age1fixture'}},sourceConfig),/must not stage/);
 assert.throws(()=>pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables},
   {...sourceConfig,r2_buckets:[{binding:'CONFIGURATION_BUCKET',bucket_name:'mcp-workers-configuration'}]}),/source still declares/);
 assert.throws(()=>pinnedWorkflowVersionBody({...legacyVersion,bindings:legacyVersion.bindings.map(b=>
   b.name==='CONFIGURATION_BUCKET'?{...b,bucket_name:'wrong'}:b)},modules,sha,{secrets,variables},sourceConfig),/binding inventory invalid|binding group incomplete/);
 assert.throws(()=>pinnedWorkflowVersionBody(legacyVersion,modules,sha,{secrets,variables},sourceConfig,
   {configurationSync:true}),/retired by a code release before configuration sync/);
 assert.equal(body.bindings.find(b=>b.name==='WORKFLOW_GITHUB_DISPATCH_TOKEN').text,
   secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 assert.deepEqual(body.bindings.find(b=>b.name==='DB'),version.bindings.find(b=>b.name==='DB'));
 assert.equal(body.bindings.find(b=>b.name==='WORKFLOW_MCP_PORTAL_CLIENT_ID').text,'client-id');
 assert.equal(body.bindings.find(b=>b.name==='CLERK_OWNER_USER_ID').text,'user_fixture');
 assert.deepEqual(body.bindings.find(b=>b.name==='REMOTE_CONTROL_OWNER'),
   {name:'REMOTE_CONTROL_OWNER',type:'service',service:'remote-control-mcp-worker',entrypoint:'WorkflowOwnerControl',environment:'production'});
 const wrongEnvironment=structuredClone(version);
 wrongEnvironment.bindings.find(b=>b.name==='ACTIONS').environment='staging';
 assert.throws(()=>pinnedWorkflowVersionBody(wrongEnvironment,modules,sha,{secrets,variables},sourceConfig),
   /Service Binding differs/);
 const unexpectedField=structuredClone(version);
 unexpectedField.bindings.find(b=>b.name==='ACTIONS').script_name='unexpected';
 assert.throws(()=>pinnedWorkflowVersionBody(unexpectedField,modules,sha,{secrets,variables},sourceConfig),
   /Service Binding differs/);
 assert.equal(body.modules,modules);
 assert.equal(body.usage_model,'standard');
 assert.ok(!('id' in body)&&!('env' in body));
 assert.notEqual(reviewedWorkflowConfigDigest(body),configurationDigest(version));
 const candidate={...version,id:candidateId,modules:structuredClone(modules),
   bindings:body.bindings.map(b=>b.type==='secret_text'?{name:b.name,type:'secret_text'}:b)};
 const previous={desiredWorkflowConfigDigest:reviewedWorkflowConfigDigest(body),
   desiredWorkflowModuleDigest:workflowModulesDigest(modules)};
 assert.equal(verifyWorkflowCandidate(previous,candidate,candidateId,sha),true);
 const temporalSource={...sourceConfig,compatibility_flags:['temporal']};
 const temporalBody=pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables},temporalSource);
 assert.deepEqual(temporalBody.compatibility_flags,['temporal']);
 const nativeWithoutFlags=structuredClone(version);
 delete nativeWithoutFlags.compatibility_flags;
 assert.deepEqual(pinnedWorkflowVersionBody(nativeWithoutFlags,modules,sha,{secrets,variables},temporalSource),temporalBody,
   'native Version API may omit empty compatibility flags');
 assert.equal(temporalBody.compatibility_date,version.compatibility_date);
 assert.deepEqual({...temporalBody,compatibility_flags:body.compatibility_flags},body);
 const syncBody=pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables},temporalSource,{configurationSync:true});
 assert.deepEqual(syncBody.bindings,body.bindings,'configuration sync must preserve the active RPC binding set');
 assert.deepEqual(syncBody.compatibility_flags,version.compatibility_flags,
   'configuration sync must preserve active runtime flags rather than apply source changes');
 const temporalExpected={...previous,desiredWorkflowConfigDigest:reviewedWorkflowConfigDigest(temporalBody)};
 const temporalCandidate={...candidate,compatibility_flags:['temporal']};
 assert.equal(verifyWorkflowCandidate(temporalExpected,temporalCandidate,candidateId,sha),true);
 assert.throws(()=>verifyWorkflowCandidate(temporalExpected,candidate,candidateId,sha),/candidate/);
 assert.deepEqual(pinnedWorkflowVersionBody({...version,compatibility_flags:['temporal']},modules,sha,
   {secrets,variables},temporalSource).compatibility_flags,['temporal']);
 for(const flags of [['nodejs_compat'],['temporal','nodejs_compat'],['temporal','temporal']])
   assert.throws(()=>pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables},
     {...sourceConfig,compatibility_flags:flags}),/compatibility flags/);
 assert.throws(()=>pinnedWorkflowVersionBody({...version,compatibility_flags:['temporal']},modules,sha,
   {secrets,variables},sourceConfig),/compatibility flags/);
 const serializedSourceMap=Buffer.from(JSON.stringify({mappings:'AAAA',names:[],
   sources:['index.ts'],version:3},null,2)).toString('base64');
 const equivalentCandidate=structuredClone(candidate);
 equivalentCandidate.modules[1].content_base64=serializedSourceMap;
 assert.equal(verifyWorkflowCandidate(previous,equivalentCandidate,candidateId,sha),true,
   'Cloudflare JSON serialization differences preserve Source Map meaning');
 const cloudflareReadback=structuredClone(candidate);
 cloudflareReadback.modules[1].content_base64=Buffer.from(JSON.stringify({
   ...JSON.parse(Buffer.from(modules[1].content_base64,'base64').toString('utf8')),
   file:'',
 })).toString('base64');
 assert.equal(verifyWorkflowCandidate(previous,cloudflareReadback,candidateId,sha),true,
   'Cloudflare Version API file field does not change Source Map mapping');
 const changedSourceMap=structuredClone(candidate);
 changedSourceMap.modules[1].content_base64=Buffer.from(
   '{"version":3,"sources":["other.ts"],"names":[],"mappings":"AAAA"}').toString('base64');
 assert.throws(()=>verifyWorkflowCandidate(previous,changedSourceMap,candidateId,sha),/candidate/);
 const nonemptyFileSourceMap=structuredClone(candidate);
 nonemptyFileSourceMap.modules[1].content_base64=Buffer.from(JSON.stringify({
   ...JSON.parse(Buffer.from(modules[1].content_base64,'base64').toString('utf8')),
   file:'unexpected.js',
 })).toString('base64');
 assert.throws(()=>verifyWorkflowCandidate(previous,nonemptyFileSourceMap,candidateId,sha),/candidate/,
   'non-empty Source Map file values remain covered by integrity verification');
 const namedSourceMap=[{...modules[1],content_base64:Buffer.from(JSON.stringify({
   ...JSON.parse(Buffer.from(modules[1].content_base64,'base64').toString('utf8')),
   file:'original.js',
 })).toString('base64')}];
 const changedNamedSourceMap=[{...namedSourceMap[0],content_base64:Buffer.from(JSON.stringify({
   ...JSON.parse(Buffer.from(namedSourceMap[0].content_base64,'base64').toString('utf8')),
   file:'changed.js',
 })).toString('base64')}];
 assert.notEqual(workflowModulesDigest(namedSourceMap),workflowModulesDigest(changedNamedSourceMap),
   'different non-empty Source Map file values produce different integrity digests');
 for(const mutate of [
   v=>v.bindings.find(b=>b.name==='WORKFLOW_MCP_PORTAL_CLIENT_ID').text='old-client',
   v=>v.bindings.splice(1,1),
   v=>v.bindings.find(b=>b.name==='DB').database_id='wrong-db',
   v=>v.compatibility_flags.push('nodejs_compat'),
   v=>v.modules[0].content_base64='Yg==',
   v=>v.modules[0].content_type='application/source-map',
   v=>v.modules[0].name='renamed.js',
   v=>v.modules[1].content_type='application/javascript+module',
   v=>v.modules.push(structuredClone(v.modules[0])),
   v=>v.annotations['workers/tag']='wrong',v=>v.id='wrong',
 ]){
   const changed=structuredClone(candidate);mutate(changed);
   assert.throws(()=>verifyWorkflowCandidate(previous,changed,candidateId,sha),/candidate/);
 }
 assert.throws(()=>pinnedWorkflowVersionBody(version,modules,sha,undefined),/stage required/);
 assert.throws(()=>pinnedWorkflowVersionBody(version,modules,sha,{
   secrets:{...secrets,WORKFLOW_GITHUB_DISPATCH_TOKEN:''},variables}),/Secrets missing/);
 assert.deepEqual(readWorkflowStagedVariables('A:a\nB:b\n'),{A:'a',B:'b'});
 assert.throws(()=>readWorkflowStagedVariables('A:x\nA:y'),/duplicate/);
 assert.equal(body.bindings.some(b=>b.type==='inherit'),false);
 // GitHub is the complete desired business configuration; active values are
 // neither inherited nor retained when retired.
 const businessName='WORKFLOW_SECRET_NOTIFICATION_URL';
 const retired='WORKFLOW_SECRET_RETIRED';
 const added='WORKFLOW_SECRET_NEW';
 const businessVersion={...version,bindings:[...version.bindings,
   {name:businessName,type:'secret_text'},{name:retired,type:'secret_text'}]};
 const desired={...secrets,[businessName]:'rotated',[added]:'new'};
 const businessBody=pinnedWorkflowVersionBody(businessVersion,modules,sha,{secrets:desired,variables},sourceConfig);
 assert.deepEqual(businessBody.bindings.find(b=>b.name===businessName),
   {name:businessName,type:'secret_text',text:'rotated'});
 assert.deepEqual(businessBody.bindings.find(b=>b.name===added),
   {name:added,type:'secret_text',text:'new'});
 assert.equal(businessBody.bindings.some(b=>b.name===retired||b.type==='inherit'),false);
 assert.equal(businessBody.bindings.find(b=>b.name==='WORKFLOW_GITHUB_DISPATCH_TOKEN').text,
   secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 const businessCandidate={...candidate,bindings:businessBody.bindings.map(b=>
   b.type==='secret_text'?{name:b.name,type:'secret_text'}:b)};
 assert.equal(reviewedWorkflowConfigDigest(businessBody),configurationDigest(businessCandidate));
 const expected={...previous,desiredWorkflowConfigDigest:reviewedWorkflowConfigDigest(businessBody)};
 assert.equal(verifyWorkflowCandidate(expected,businessCandidate,candidateId,sha),true);
 for(const drift of [candidate,{...businessCandidate,bindings:[...businessCandidate.bindings,{name:retired,type:'secret_text'}]},
   {...businessCandidate,bindings:businessCandidate.bindings.map(b=>b.name===added?{...b,type:'plain_text',text:'unexpected'}:b)}]){
   assert.throws(()=>verifyWorkflowCandidate(expected,drift,candidateId,sha),/candidate/);
 }
 const empty=pinnedWorkflowVersionBody(businessVersion,modules,sha,{secrets,variables},sourceConfig);
 assert.deepEqual(empty.bindings,body.bindings);
 assert.throws(()=>pinnedWorkflowVersionBody(version,modules,sha,{secrets:{...secrets,OTHER_CREDENTIAL:'x'},variables}),/Secrets missing/);

 assert.throws(()=>pinnedWorkflowVersionBody({...version,bindings:[...version.bindings,
   {name:'UNREVIEWED_SECRET',type:'secret_text'}]},modules,sha,{secrets,variables}),/unexpected active Secret/);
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

test("Workflow ordinary release refuses any unmaintained source declaration change",async()=>{
 const {verifyWorkflowUnchangedDeclaration,workflowDeployedSource}=await import('./manual-worker-release.mjs');
 const raw=readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8');
 const config=readConfiguration('workflow-mcp-worker',raw);
 const legacy={id:'2b22ecb6-d67a-4ff2-83c6-828d92017ccf',annotations:{}};
 const sha='b'.repeat(40),tagged={id:'candidate',bindings:[],annotations:{'workers/tag':sha},compatibility_flags:['temporal']};
 assert.equal(workflowDeployedSource(legacy),'ff4504dbe2fc34f2068167ea498f1536ee988565');
 assert.throws(()=>workflowDeployedSource({id:'unknown'}),/provenance unavailable/);
 assert.equal(verifyWorkflowUnchangedDeclaration(config,tagged,observed=>{assert.equal(observed,sha);return raw;}),true);
 const beforeTemporal=structuredClone(config);
 delete beforeTemporal.compatibility_flags;
 const activeWithoutTemporal={...tagged};
 delete activeWithoutTemporal.compatibility_flags;
 assert.equal(verifyWorkflowUnchangedDeclaration(config,activeWithoutTemporal,()=>JSON.stringify(beforeTemporal)),true,
   'the reviewed Temporal flag may be introduced only with the ordinary code release');
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,activeWithoutTemporal,()=>raw),/compatibility flags/);
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(beforeTemporal)),/compatibility flags/);
 for(const mutate of [
   c=>c.compatibility_flags=['temporal','nodejs_compat'],
   c=>c.compatibility_flags=['nodejs_compat'],
   c=>c.compatibility_flags=['temporal','temporal'],
   c=>c.compatibility_date='2026-12-01',
   c=>c.triggers.crons=['*/5 * * * *'],
 ]) {
   const changed=structuredClone(config);mutate(changed);
   assert.throws(()=>verifyWorkflowUnchangedDeclaration(changed,activeWithoutTemporal,()=>JSON.stringify(beforeTemporal)),
     /declaration changed/);
 }
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(beforeTemporal,tagged,()=>raw),/declaration changed/);
 const beforeTunnel=structuredClone(config);
 beforeTunnel.secrets.required=['MCP_ACCESS_TOKEN','WORKFLOW_MCP_PORTAL_CLIENT_SECRET','WORKFLOW_GITHUB_DISPATCH_TOKEN'];
 assert.equal(verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(beforeTunnel)),true,
   'the reviewed Tunnel Secret may be introduced through the ordinary release');
 for(const mutate of [
   c=>c.secrets.required.pop(),
   c=>c.secrets.required.push('OTHER_SECRET'),
   c=>c.secrets.required.push('TUNNEL_API_TOKEN','TUNNEL_API_TOKEN'),
   c=>c.secrets.other='unexpected',
   c=>c.routes[0].pattern='unexpected.example',
 ]) {
   const mutated=structuredClone(beforeTunnel);mutate(mutated);
   assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(mutated)),
     /declaration changed/);
 }
 const beforeOwner=structuredClone(config);
 beforeOwner.services=beforeOwner.services.filter(item=>item.binding!=='REMOTE_CONTROL_OWNER');
 assert.equal(beforeOwner.services.length,2);
 const beforeRpc=structuredClone(config);
 beforeRpc.services=beforeRpc.services.filter(item=>item.binding!=='CONFIGURATION');
 assert.equal(verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(beforeRpc)),true);
 const wrongRpc=structuredClone(config);wrongRpc.services.find(item=>item.binding==='CONFIGURATION').entrypoint='WrongEntrypoint';
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(wrongRpc,tagged,()=>JSON.stringify(beforeRpc)),/declaration changed/);
 assert.equal(verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(beforeOwner)),true,
   'only the reviewed new Owner binding may differ from the prior deployed source');
 const beforeStorageRetirement=structuredClone(config);
 beforeStorageRetirement.r2_buckets=[{binding:'CONFIGURATION_BUCKET',bucket_name:'mcp-workers-configuration'}];
 const legacyStorageVersion={...tagged,bindings:[
   {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'},
   {name:'CONFIGURATION_AGE_IDENTITY',type:'secret_text'},
   {name:'CONFIGURATION_RECOVERY_RECIPIENT',type:'plain_text',text:'age1fixture'},
 ]};
 assert.equal(verifyWorkflowUnchangedDeclaration(config,legacyStorageVersion,
   ()=>JSON.stringify(beforeStorageRetirement)),true,
   'the exact former Workflow R2/age group may be removed after RPC consumer acceptance');
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,
   {...legacyStorageVersion,bindings:legacyStorageVersion.bindings.slice(0,2)},
   ()=>JSON.stringify(beforeStorageRetirement)),/binding group incomplete/);
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,
   {...legacyStorageVersion,bindings:legacyStorageVersion.bindings.map(b=>
     b.name==='CONFIGURATION_BUCKET'?{...b,bucket_name:'unexpected'}:b)},
   ()=>JSON.stringify(beforeStorageRetirement)),/binding group incomplete/);
 assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,tagged,
   ()=>JSON.stringify(beforeStorageRetirement)),/R2 declaration remains without its binding group/,
   'the old storage declaration cannot disappear without the exact live legacy binding group');
 for(const mutate of [
   c=>c.services[0].service='unexpected-provider',
   c=>c.services[0].entrypoint='WrongEntrypoint',
   c=>c.routes[0].pattern='unexpected.example',
   c=>c.triggers.crons=['*/5 * * * *'],
 ]) {
   const mutated=structuredClone(beforeOwner);mutate(mutated);
   assert.throws(()=>verifyWorkflowUnchangedDeclaration(config,tagged,()=>JSON.stringify(mutated)),
     /declaration changed/);
 }
 for(const mutate of [c=>c.limits={cpu_ms:50},c=>c.triggers.crons=['*/5 * * * *'],
   c=>c.kv_namespaces=[{binding:'KV',id:'other'}],c=>c.compatibility_date='2026-12-01']){
   const changed=structuredClone(config);mutate(changed);
   assert.throws(()=>verifyWorkflowUnchangedDeclaration(changed,tagged,()=>raw),/declaration changed/);
 }
});

test("Workflow identity recheck receives the reviewed Owner and Portal identities", () => {
 const yaml=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 const start=yaml.indexOf('- name: Recheck Workflow GitHub executor and unchanged baseline');
 const end=yaml.indexOf('- name: Recheck unified Actions Worker before Workflow publication',start);
 assert.ok(start>=0&&end>start);
 const step=yaml.slice(start,end);
 assert.ok(step.includes('WORKFLOW_MCP_PORTAL_CLIENT_ID: ' + String.fromCharCode(36) + '{{ vars.WORKFLOW_MCP_PORTAL_CLIENT_ID }}'));
 assert.ok(step.includes('CLERK_OWNER_USER_ID: ' + String.fromCharCode(36) + '{{ vars.CLERK_OWNER_USER_ID }}'));
});

test("manual release retains Owner/main and selected-Worker deployment gates without an Environment", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.doesNotMatch(workflow, /^ {4}environment:/gm);
  assert.doesNotMatch(workflow, /WORKER_CONFIG_SCOPE/);
  assert.match(workflow, /github\.event_name == 'workflow_dispatch'/);
  assert.match(workflow, /github\.ref == 'refs\/heads\/main'/);
  assert.match(workflow, /Stage selected Worker Secrets for every release/);
});

test("Repository-scoped jobs never bind an Environment and staging limits app Secrets to the selected Worker", () => {
  for (const name of ["release", "acceptance", "agent-release"]) {
    const source = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^ {4}environment:/gm, `${name} must not bind a GitHub Environment`);
  }
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const secretStep = release.split("      - name: Stage selected Worker Secrets for every release")[1]
    ?.split("      - name: Stage approved Worker variables")[0];
  assert.ok(secretStep);
  for (const [name,worker] of [
    ["RAINDROP_ACCESS_TOKEN","raindrop-mcp-worker"],
    ["ACTIONS_GITHUB_DISPATCH_TOKENS","github-actions-mcp-worker"],
      ]) {
    const expression = `          ${name}: ` + '$' +
      `{{ inputs.worker == '${worker}' && secrets.${name} || '' }}`;
    assert.ok(secretStep.includes(expression), `${name} must be nonblank only for ${worker}`);
    assert.equal(secretStep.split(`          ${name}:`).length - 1, 1,
      `${name} must have exactly one staging source`);
  }
});

test("manual release always syncs selected Worker Secrets from GitHub and never silently falls back", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const secretStart = workflow.indexOf("      - name: Stage selected Worker Secrets for every release");
  const variableStart = workflow.indexOf("      - name: Stage approved Worker variables", secretStart);
  assert.ok(secretStart > 0 && variableStart > secretStart);
  const secretStep = workflow.slice(secretStart, variableStart);
  assert.doesNotMatch(secretStep,/if: inputs.worker != 'workflow-mcp-worker'/,
    "Workflow and other Workers must stage GitHub Secrets");
  for (const name of ["MCP_ACCESS_TOKEN", "RAINDROP_ACCESS_TOKEN",
    "DATABASE_B2B_PASSWORD", "DATABASE_SCRAPE_RELAY_PASSWORD", "ACTIONS_GITHUB_DISPATCH_TOKENS"]) {
    assert.ok(secretStep.includes("secrets." + name), "GitHub must provide " + name);
  }
  assert.ok(secretStep.includes("SSH_ENCRYPTION_KEY: ${{ inputs.worker == 'ssh-mcp-worker' && secrets.SSH_ENCRYPTION_KEY || '' }}"),
    "SSH Repository Secret source and runtime binding must use the same canonical name");
  for(const name of ["WORKFLOW_MCP_PORTAL_CLIENT_SECRET","WORKFLOW_GITHUB_DISPATCH_TOKEN"])
    assert.ok(secretStep.includes("secrets."+name));
  assert.ok(!secretStep.includes("WORKFLOW_SESSION_RUNTIME_DATA_KEY:") &&
    !secretStep.includes("secrets.SESSION_RUNTIME_DATA_KEY"),
    "retired UU GitHub source must not be restored during normal Worker releases");
  assert.equal(secretStep.includes('DATABASE_KEY_ID'),false,'retired D1 key is not staged');
  assert.equal(secretStep.includes("secrets.DATABASE_CONFIG"), false,
    "releases must never restage the retired whole-catalog Secret");
  const variableStep = workflow.slice(variableStart,
    workflow.indexOf("      - name: Recheck current main inside acquired release lock", variableStart));
  const deployStart = workflow.indexOf("      - name: Publish exactly selected Worker");
  const deployEnd = workflow.indexOf("      - name: Remove temporary deployment configuration", deployStart);
  assert.ok(deployStart > 0 && deployEnd > deployStart);
  const deployStep = workflow.slice(deployStart, deployEnd);
  assert.ok(deployStep.includes('test -s "$RUNNER_TEMP/mcp-worker-secrets.json"'),
    "do not allow publishing when staged Secrets are missing");
  assert.ok(deployStep.includes('deploy_args=(--secrets-file "$RUNNER_TEMP/mcp-worker-secrets.json")'),
    "other Workers retain the existing Secret synchronization contract");
  assert.doesNotMatch(deployStep, /steps\.preflight\.outputs\.bootstrap/,
    "Secret upload must not be limited to bootstrap");
  assert.equal(workflow.includes("mcp-bootstrap-secrets.json"), false);
  assert.ok(workflow.includes('run: rm -f "$RUNNER_TEMP/mcp-worker-secrets.json"'),
    "temporary secret material must always be deleted");
});

test("Wrangler never preserves unmanaged dashboard Variables on any selected Worker", () => {
  for (const worker of ["raindrop-mcp-worker", "database-mcp-worker",
    "ssh-mcp-worker", "remote-control-mcp-worker", "github-actions-mcp-worker"]) {
    const file = readFileSync(new URL("../apps/" + worker + "/wrangler.jsonc", import.meta.url), "utf8");
    assert.match(file, /"keep_vars": false/, worker);
  }
});

test("preflight allows GitHub to restore a missing runtime Secret, but readback fails closed", () => {
  const settings = {
    bindings: [{ name: "RAINDROP_ACCESS_TOKEN", type: "secret_text" }],
    observability: { enabled: true, logs: { invocation_logs: true } },
  };
  assert.equal(verifyBindings("raindrop-mcp-worker", settings,
    [{ name: "RAINDROP_ACCESS_TOKEN" }], { mode: "preflight" }), true);
  assert.throws(() => verifyBindings("raindrop-mcp-worker", settings,
    [{ name: "RAINDROP_ACCESS_TOKEN" }], { mode: "readback" }), /Required runtime Secret missing/);
  const filled = { ...settings, bindings: [
    { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
    { name: "RAINDROP_ACCESS_TOKEN", type: "secret_text" },
  ] };
  assert.equal(verifyBindings("raindrop-mcp-worker", filled,
    [{ name: "MCP_ACCESS_TOKEN" }, { name: "RAINDROP_ACCESS_TOKEN" }],
    { mode: "readback" }), true);
});


test("first GitHub Actions Worker release retries only transient 404s without weakening ingress check", () => {
  const workflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const step = workflow.slice(workflow.indexOf("      - name: Check unauthenticated MCP surface without credentials"));
  assert.match(step, /FIRST_DEPLOY: \$\{\{ steps\.preflight\.outputs\.bootstrap \}\}/);
  assert.match(step, /\[\[ "\$SELECTED_WORKER" == "github-actions-mcp-worker" && "\$FIRST_DEPLOY" == "true" \]\]/);
  assert.match(step, /max_attempts=1/);
  assert.match(step, /max_attempts=12/);
  assert.match(step, /401\|403\)/);
  assert.match(step, /404\)/);
  assert.match(step, /attempt < max_attempts/);
  assert.match(step, /Unexpected unauthenticated MCP status/);
});


test("GitHub Actions deploy requires only one PAT Secret and no repository lists", () => {
  const worker = "github-actions-mcp-worker";
  const secrets = [{ name: "MCP_ACCESS_TOKEN" }, { name: "ACTIONS_GITHUB_DISPATCH_TOKENS" }];
  const bindings = [
    { name: "MCP_ACCESS_TOKEN", type: "secret_text" },
    { name: "ACTIONS_GITHUB_DISPATCH_TOKENS", type: "secret_text" },
  ];
  const settings = { bindings, observability: { enabled: true,
    logs: { invocation_logs: true } } };
  assert.equal(verifyBindings(worker, settings, secrets, { mode: "readback" }), true);
  assert.throws(() => verifyBindings(worker, { ...settings,
    bindings: [...bindings, { name: "GITHUB_REPOS", type: "plain_text",
      text: "autoactions/tsrv" }],
  }, secrets, { mode: "readback" }), /Legacy GitHub Actions repository allowlists/);
  assert.throws(() => verifyBindings(worker, settings,
    [{ name: "MCP_ACCESS_TOKEN" }], { mode: "readback" }), /Required runtime Secret missing/);
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.ok(release.includes("ACTIONS_GITHUB_DISPATCH_TOKENS: ${{ inputs.worker == 'github-actions-mcp-worker' && secrets.ACTIONS_GITHUB_DISPATCH_TOKENS || '' }}"));
  assert.ok(!release.includes("GH_TOKEN: ${{ secrets.GH_TOKEN }}"));
  assert.ok(!release.includes("ACTIONS_MCP_TOKENS: ${{ secrets.ACTIONS_MCP_TOKENS }}"));
  assert.ok(!release.includes("MCP_BROKER_TOKEN: ${{ secrets.MCP_BROKER_TOKEN }}"));
  assert.ok(!release.includes("GH_TOKEN_SECONDARY"));
  assert.throws(() => verifyBindings(worker, { ...settings,
    bindings: [...bindings, { name: "DANGEROUS_RESOURCE", type: "service" }] },
    secrets, { mode: "readback" }), /Unexpected production resource/);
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
    [{ ...owner, vars: { MCP_CALL_ENABLED: "true" } }, /MCP/],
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
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"test-id"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_SECRET",type:"secret_text"},
    {name:"WORKFLOW_GITHUB_DISPATCH_TOKEN",type:"secret_text"},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
    {name:"DB",type:"d1",id:"a4a477cd-6339-478c-ab7c-f7d87bb0d772"},
    {name:"WORKFLOW",type:"workflow",workflow_name:"workflow-mcp-orchestrator",class_name:"WorkflowOrchestrator"},
    {name:"ACTIONS",type:"service",service:"cloudflare-actions",entrypoint:"ActionsEntrypoint"},
    {name:"CONFIGURATION",type:"service",service:"configuration-worker",entrypoint:"ConfigurationEntrypoint"},
    {name:"REMOTE_CONTROL_OWNER",type:"service",service:"remote-control-mcp-worker",entrypoint:"WorkflowOwnerControl"},
    {name:"CLERK_OWNER_USER_ID",type:"plain_text",text:"user_fixture"},
    {name:"WORKFLOW_MCP_PORTAL_ENDPOINT",type:"plain_text",text:"https://mcp-portal.lirtual.dpdns.org/mcp"},
    {name:"WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE",type:"plain_text",text:"workflow-github-action"},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)},
  ];
  const settings={bindings,observability:{enabled:true,logs:{invocation_logs:true}}};
  const secrets=["MCP_ACCESS_TOKEN","WORKFLOW_MCP_PORTAL_CLIENT_SECRET",
    "WORKFLOW_GITHUB_DISPATCH_TOKEN","TUNNEL_API_TOKEN"].map(name=>({name}));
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

test("Workflow readback verifies one integrated runtime, GitHub Action audience and Portal",()=>{
  const {bindings,settings,secrets,sourceConfig}=workflowReadbackFixture();
  const check=(list=bindings,ss=secrets)=>
    verifyBindings("workflow-mcp-worker",{...settings,bindings:list},ss,{mode:"readback",expectedWorkflowIdentity:executorIdentity,sourceConfig});
  assert.equal(check(),true);
  const configBindings=[
    {name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration'},
    {name:'CONFIGURATION_AGE_IDENTITY',type:'secret_text'},
    {name:'CONFIGURATION_RECOVERY_RECIPIENT',type:'plain_text',text:'age1fixture'},
  ];
  const configSecrets=[...secrets,{name:'CONFIGURATION_AGE_IDENTITY'}];
  assert.throws(()=>check([...bindings,...configBindings],configSecrets),/legacy Configuration storage bindings remain/);
  const preflight=(list=bindings)=>verifyBindings("workflow-mcp-worker",
    {...settings,bindings:list},secrets,{mode:"preflight",sourceConfig});
  assert.equal(preflight([...bindings,...configBindings]),true,
    'preflight may read the exact prior topology so the release can remove it');
  assert.throws(()=>check([...bindings,...configBindings.slice(0,2)],configSecrets),/binding group incomplete/);
  assert.throws(()=>check([...bindings,...configBindings.map(b=>b.type==='r2_bucket'?{...b,bucket_name:'wrong'}:b)],configSecrets),/binding group incomplete/);
  const name='WORKFLOW_SECRET_WEBHOOK';
  assert.equal(check([...bindings,{name,type:'secret_text'}],[...secrets,{name}]),true);
  assert.throws(()=>check([...bindings,{name,type:'plain_text',text:'fixture'}]),/Unexpected runtime Secret/);
  const malformed='WORKFLOW_SECRET_invalid';
  assert.throws(()=>check([...bindings,{name:malformed,type:'secret_text'}],[...secrets,{name:malformed}]),/Unexpected runtime Secret/);
  assert.equal(preflight(),true);
  for(const value of ["workflow-github-action:production",""]){
    assert.equal(preflight(bindings.map(binding=>
      binding.name==="WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE"?{...binding,text:value}:binding)),true);
  }
  assert.throws(()=>check([...bindings,{name:"WORKFLOW_SESSION_RUNTIME_DATA_KEY",type:"secret_text"}],
    [...secrets,{name:"WORKFLOW_SESSION_RUNTIME_DATA_KEY"}]),/Unexpected runtime Secret/);
  assert.throws(()=>check([...bindings,{name:"WEIXIN_ACTION_PROVIDER",type:"service",service:"weixin-mcp-worker"}]),
    /Service Binding/);
  assert.throws(()=>check(bindings.map(x=>x.name==="ACTIONS"?{...x,entrypoint:"UnexpectedEntrypoint"}:x)),
    /Service Binding/);
  const oldPin={name:"ACTIONS_DEPLOYMENT_ID",type:"plain_text",
    text:"33333333-3333-4333-8333-333333333333"};
  assert.equal(verifyBindings("workflow-mcp-worker",
    {...settings,bindings:[...bindings,oldPin]},secrets,{mode:"preflight"}),true);
  assert.throws(()=>check([...bindings,oldPin]),/legacy Provider deployment pin/);
  assert.throws(()=>check([...bindings,{...oldPin,text:"latest"}]),/legacy Provider deployment pin/);
  assert.throws(()=>check([...bindings,{name:"WORKFLOW_LEGACY",type:"workflow",workflow_name:"workflow-mcp-runner",class_name:"WorkflowRunner"}]),/Unexpected production resource binding/);
  assert.throws(()=>check(bindings.filter(x=>x.name!=="WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE")),
    /Action OIDC audience/);
  assert.throws(()=>check(bindings.map(x=>x.name==="WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE"
    ? {...x,text:"workflow-github-action:staging"} : x)),/Action OIDC audience/);
  for(const name of ["DB","WORKFLOW"]){
    assert.throws(()=>check(bindings.filter(x=>x.name!==name)),/binding drift/);
  }
  for(const name of ["WORKFLOW_MCP_PORTAL_CLIENT_SECRET","WORKFLOW_GITHUB_DISPATCH_TOKEN"]){
    assert.throws(()=>check(bindings,secrets.filter(x=>x.name!==name)),/Secret missing/);
  }
  assert.throws(()=>check(bindings.map(x=>x.name==="WORKFLOW_MCP_PORTAL_CLIENT_ID" ?
    {...x,type:"secret_text"}:x)),/plaintext Variable|Unexpected runtime Secret|Duplicate runtime binding/);
  assert.throws(()=>check([...bindings,{name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"duplicate"}]),
    /plaintext Variable|Unexpected runtime Secret|Duplicate runtime binding/);
  assert.throws(()=>check([...bindings,{name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"secret_text"}]),
    /plaintext Variable|Unexpected runtime Secret|Duplicate runtime binding/);
  assert.throws(()=>check(bindings,[...secrets,{name:"WORKFLOW_MCP_PORTAL_CLIENT_ID"}]),
    /plaintext Variable|Unexpected runtime Secret|Duplicate runtime binding/);
  assert.throws(()=>check([...bindings,{name:"MCP_CALL_ENABLED",type:"plain_text",text:"true"}]),/Obsolete stage flag/);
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
 assert.ok(release.includes("vars.WORKFLOW_GITHUB_ACTION_REPOSITORY"));
 assert.doesNotMatch(release,/workflow-backfill|wrangler d1 migrations apply workflow-mcp-db|vars.WORKFLOW_ACTION_APPROVED_REPOSITORIES/);
});

test("Workflow canonical GitHub Secrets/Variables are staged, not inherited",()=>{
 const release=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
 const stage=release.slice(release.indexOf("      - name: Stage selected Worker Secrets"),
   release.indexOf("      - name: Pin the reviewed unified Actions Worker"));
 for(const name of ['WORKFLOW_GITHUB_DISPATCH_TOKEN','WORKFLOW_MCP_PORTAL_CLIENT_SECRET'])
   assert.ok(stage.includes('secrets.'+name));
 for(const name of ['WORKFLOW_MCP_PORTAL_CLIENT_ID','CLERK_OWNER_USER_ID','WORKFLOW_GITHUB_ACTION_REPOSITORY'])
   assert.ok(stage.includes('vars.'+name));
 assert.doesNotMatch(stage,/if: inputs.worker != 'workflow-mcp-worker'/);
 assert.doesNotMatch(stage,/secrets.SESSION_RUNTIME_DATA_KEY|vars.MCP_PORTAL_CLIENT_ID/);
 assert.ok(release.includes('RELEASE_OPERATION:'));
 assert.ok(release.includes('if [[ "$RELEASE_OPERATION" == "sync"'));
 assert.ok(stage.includes("CONFIGURATION_AGE_IDENTITY: ${{ inputs.worker == 'configuration-worker' && secrets.CONFIGURATION_AGE_IDENTITY || '' }}"));
 assert.ok(stage.includes("CONFIGURATION_RECOVERY_RECIPIENT: ${{ inputs.worker == 'configuration-worker' && vars.CONFIGURATION_RECOVERY_RECIPIENT || '' }}"));
 assert.doesNotMatch(stage,/CONFIGURATION_AGE_IDENTITY: \$\{\{ inputs\.worker == 'workflow-mcp-worker'/);
 assert.doesNotMatch(stage,/CONFIGURATION_RECOVERY_RECIPIENT: \$\{\{ inputs\.worker == 'workflow-mcp-worker'/);
});

test("Workflow release pins the exact Portal and rejects target drift",()=>{
  const bindings=[executorBinding,
    {name:"MCP_ACCESS_TOKEN",type:"secret_text"},{name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"test-id"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_SECRET",type:"secret_text"},{name:"WORKFLOW_GITHUB_DISPATCH_TOKEN",type:"secret_text"},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
    {name:"DB",type:"d1",id:"a4a477cd-6339-478c-ab7c-f7d87bb0d772"},
    {name:"WORKFLOW",type:"workflow",workflow_name:"workflow-mcp-orchestrator",class_name:"WorkflowOrchestrator"},
    {name:"ACTIONS",type:"service",service:"cloudflare-actions",entrypoint:"ActionsEntrypoint"},
    {name:"CONFIGURATION",type:"service",service:"configuration-worker",entrypoint:"ConfigurationEntrypoint"},
    {name:"REMOTE_CONTROL_OWNER",type:"service",service:"remote-control-mcp-worker",entrypoint:"WorkflowOwnerControl"},
    {name:"CLERK_OWNER_USER_ID",type:"plain_text",text:"user_fixture"},
    {name:"WORKFLOW_MCP_PORTAL_ENDPOINT",type:"plain_text",text:"https://mcp-portal.lirtual.dpdns.org/mcp"},
    {name:"WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE",type:"plain_text",text:"workflow-github-action"},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)},
  ];
  const settings={observability:{enabled:true,logs:{invocation_logs:true}}};
  const secrets=["MCP_ACCESS_TOKEN","WORKFLOW_MCP_PORTAL_CLIENT_SECRET",
    "WORKFLOW_GITHUB_DISPATCH_TOKEN","TUNNEL_API_TOKEN"].map(name=>({name}));
  const sourceConfig=JSON.parse(readFileSync(new URL("../apps/workflow-mcp-worker/wrangler.jsonc",import.meta.url),"utf8"));
  const check=(updated)=>verifyBindings("workflow-mcp-worker",{...settings,bindings:updated},secrets,{mode:"readback",expectedWorkflowIdentity:executorIdentity,sourceConfig});
  assert.equal(check(bindings),true);
  assert.throws(()=>check(bindings.map(x=>x.name==="WORKFLOW_MCP_PORTAL_ENDPOINT"
    ?{...x,text:"https://retired.example.org/mcp"}:x)),/pinned Workflow MCP Portal|Pinned Workflow MCP Portal/);
  assert.throws(()=>check(bindings.map(x=>x.name==="WORKFLOW_MCP_PORTAL_ENDPOINT"
    ?{...x,text:"https://mcp.lirtual.dpdns.org/mcp"}:x)),/pinned Workflow MCP Portal|Pinned Workflow MCP Portal/);
  assert.throws(()=>check([...bindings,{name:"MCP_DIRECT_TARGETS_ENABLED",type:"plain_text",text:"true"}]),
    /Obsolete stage flag/);
});


test("Workflow production readback rejects retired fixed executor pins",()=>{
  const bindings=[executorBinding,
    {name:"MCP_ACCESS_TOKEN",type:"secret_text"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"test-id"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_SECRET",type:"secret_text"},
    {name:"WORKFLOW_GITHUB_DISPATCH_TOKEN",type:"secret_text"},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
    {name:"DB",type:"d1",id:"a4a477cd-6339-478c-ab7c-f7d87bb0d772"},
    {name:"WORKFLOW",type:"workflow",workflow_name:"workflow-mcp-orchestrator",class_name:"WorkflowOrchestrator"},
    {name:"ACTIONS",type:"service",service:"cloudflare-actions",entrypoint:"ActionsEntrypoint"},
    {name:"CONFIGURATION",type:"service",service:"configuration-worker",entrypoint:"ConfigurationEntrypoint"},
    {name:"REMOTE_CONTROL_OWNER",type:"service",service:"remote-control-mcp-worker",entrypoint:"WorkflowOwnerControl"},
    {name:"CLERK_OWNER_USER_ID",type:"plain_text",text:"user_fixture"},
    {name:"WORKFLOW_MCP_PORTAL_ENDPOINT",type:"plain_text",text:"https://mcp-portal.lirtual.dpdns.org/mcp"},
    {name:"WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE",type:"plain_text",text:"workflow-github-action"},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)},
  ];
  const secrets=["MCP_ACCESS_TOKEN","WORKFLOW_MCP_PORTAL_CLIENT_SECRET","WORKFLOW_GITHUB_DISPATCH_TOKEN","TUNNEL_API_TOKEN"].map(name=>({name}));
  const settings={observability:{enabled:true,logs:{invocation_logs:true}}};
  const sourceConfig=JSON.parse(readFileSync(new URL("../apps/workflow-mcp-worker/wrangler.jsonc",import.meta.url),"utf8"));
  const verify=list=>verifyBindings("workflow-mcp-worker",{...settings,bindings:list},secrets,{mode:"readback",expectedWorkflowIdentity:executorIdentity,sourceConfig});
  assert.equal(verify(bindings),true);
  for(const name of ["GITHUB_EXECUTOR_REPOSITORY","GITHUB_EXECUTOR_REPOSITORY_ID","GITHUB_EXECUTOR_REF","GITHUB_EXECUTOR_AUDIENCE"])
    assert.throws(()=>verify([...bindings,{name,type:"plain_text",text:"obsolete"}]),/Retired fixed GitHub executor variables/);
});

test("Workflow preflight tolerates removed service bindings, readback rejects them",()=>{
  const secrets=["MCP_ACCESS_TOKEN","WORKFLOW_MCP_PORTAL_CLIENT_SECRET",
    "WORKFLOW_GITHUB_DISPATCH_TOKEN","TUNNEL_API_TOKEN"].map(name=>({name}));
  const bindings=[executorBinding,
    {name:"MCP_ACCESS_TOKEN",type:"secret_text"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_SECRET",type:"secret_text"},
    {name:"WORKFLOW_GITHUB_DISPATCH_TOKEN",type:"secret_text"},{name:"TUNNEL_API_TOKEN",type:"secret_text"},
    {name:"WORKFLOW_MCP_PORTAL_CLIENT_ID",type:"plain_text",text:"test-id"},
    {name:"DB",type:"d1",id:"a4a477cd-6339-478c-ab7c-f7d87bb0d772"},
    {name:"WORKFLOW",type:"workflow",workflow_name:"workflow-mcp-s1",class_name:"WorkflowOrchestrator"},
    {name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)},
    {name:"OLD_TEST_SERVICE",type:"service",service:"unused-test-worker"},
    {name:"MCP_CALL_ENABLED",type:"plain_text",text:"true"}
  ];
  const settings={bindings,observability:{enabled:true,logs:{invocation_logs:true}}};
  assert.equal(verifyBindings("workflow-mcp-worker",settings,secrets,{mode:"preflight"}),true);
  assert.throws(()=>verifyBindings("workflow-mcp-worker",settings,secrets,{mode:"readback",expectedWorkflowIdentity:executorIdentity}),/Workflow native Workflow binding drift/);
});


test("worker release documentation stays aligned with the selected-Worker contract", async () => {
  const { BOOTSTRAP_SECRETS } = await import("./bootstrap-worker-secrets.mjs");
  const { WORKER_VARIABLES } = await import("./worker-release-variables.mjs");
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const options = release.match(/\n\s+options:\n([\s\S]*?)\n\s+[a-z][a-z_]+:/);
  assert.ok(options, "missing worker release choice options");
  const selected = [...options[1].matchAll(/^\s+- ([a-z-]+-worker)$/gm)].map(m => m[1]).sort();
  const { RELEASE_WORKERS } = await import("./select-affected-apps.mjs");
  assert.deepEqual(selected, [...RELEASE_WORKERS].sort());
  assert.ok(selected.every(worker => Object.hasOwn(BOOTSTRAP_SECRETS, worker)));
  assert.ok(selected.every(worker => Object.hasOwn(WORKER_VARIABLES, worker)));

  for (const path of ["../docs/MANUAL-WORKER-BOOTSTRAP.md",
    "../docs/runtime-configuration.md", "../docs/mcp-shared-token-runbook.md",
    "../docs/ingress-policy.md"]) {
    const doc = readFileSync(new URL(path, import.meta.url), "utf8");
    for (const worker of selected) assert.ok(doc.includes("`" + worker + "`"), path + " omits " + worker);
  }
  const bootstrap = readFileSync(new URL("../docs/MANUAL-WORKER-BOOTSTRAP.md", import.meta.url), "utf8");
  for (const [worker, secrets] of Object.entries(BOOTSTRAP_SECRETS)) {
    const row = bootstrap.split("\n").find(line => line.startsWith("| `" + worker + "` |"));
    assert.ok(row, "missing Worker Environment row for " + worker);
    for (const secret of secrets.filter(x => x !== "MCP_ACCESS_TOKEN")) {
      const githubName=secret;
      assert.ok(row.includes("`" + githubName + "`"),
        worker + " docs omit GitHub Secret input " + githubName);
      assert.ok(row.includes("`" + secret + "`"),
        worker + " docs omit runtime binding " + secret);
    }
  }
  const actions = readFileSync(new URL("../apps/github-actions-mcp-worker/README.md", import.meta.url), "utf8");
  assert.match(actions, /"worker":"github-actions-mcp-worker","expected_release_sha":"<reviewed-main-sha>","deploy_to_production":"true"/);
  assert.doesNotMatch(actions, /"worker":"remote-control-mcp-worker"/);
  const releaseWorkflow = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.doesNotMatch(releaseWorkflow, /ima-mcp-worker|IMA_API_KEY|IMA_CLIENT_ID|IMA_BASE_URL/);
  const ingress = readFileSync(new URL("../docs/ingress-policy.md", import.meta.url), "utf8");
  for (const worker of ["workflow-mcp-worker"])
    assert.match(ingress, new RegExp(worker));
  assert.match(ingress, /workers_dev: false/);
});

test("current MCP token runbook lists canonical SSH/Workflow Secret sources", () => {
  const runbook = readFileSync(new URL("../docs/mcp-shared-token-runbook.md", import.meta.url), "utf8");
  const rows = runbook.split("\n");
  for (const [worker, expected, retired] of [
    ["ssh-mcp-worker", "SSH_ENCRYPTION_KEY", "ENCRYPTION_KEY"],
    ["workflow-mcp-worker", "WORKFLOW_MCP_PORTAL_CLIENT_SECRET", "MCP_PORTAL_CLIENT_SECRET"],
  ]) {
    const row = rows.find(line => line.startsWith("| `" + worker + "` |"));
    assert.ok(row?.includes("`" + expected + "`"), worker + " must document the current source");
    assert.ok(!row.includes("`" + retired + "`"), worker + " must not document retired sources");
  }
  assert.match(runbook, /`WORKFLOW_MCP_PORTAL_CLIENT_ID`/);
  assert.doesNotMatch(runbook, /`MCP_PORTAL_CLIENT_ID`/);
  assert.match(runbook, /`DB_HOST` is optional/);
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

test('Workflow ordinary readback rejects retired Secret bindings', () => {
  const required=['MCP_ACCESS_TOKEN','WORKFLOW_MCP_PORTAL_CLIENT_SECRET',
    'WORKFLOW_GITHUB_DISPATCH_TOKEN',"TUNNEL_API_TOKEN"];
  const secrets=required.map(name=>({name}));
  const old=['MCP_PORTAL_CLIENT_SECRET','SESSION_RUNTIME_DATA_KEY'];
  const bindings=[executorBinding,...required.map(name=>({name,type:'secret_text'})),
    {name:'WORKFLOW_MCP_PORTAL_CLIENT_ID',type:'plain_text',text:'test-id'},
    {name:'DB',type:'d1',id:'a4a477cd-6339-478c-ab7c-f7d87bb0d772'},
    {name:'WORKFLOW',type:'workflow',workflow_name:'workflow-mcp-orchestrator',class_name:'WorkflowOrchestrator'},
    {name:'ACTIONS',type:'service',service:'cloudflare-actions',entrypoint:'ActionsEntrypoint'},
    {name:'REMOTE_CONTROL_OWNER',type:'service',service:'remote-control-mcp-worker',entrypoint:'WorkflowOwnerControl'},
    {name:'CLERK_OWNER_USER_ID',type:'plain_text',text:'user_fixture'},
    {name:'WORKFLOW_MCP_PORTAL_ENDPOINT',type:'plain_text',text:'https://mcp-portal.lirtual.dpdns.org/mcp'},
    {name:'WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE',type:'plain_text',text:'workflow-github-action'},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)}];
  const wrap=x=>({bindings:x,observability:{enabled:true,logs:{invocation_logs:true}}});
  const inventory=[...bindings,...old.map(name=>({name,type:'secret_text'}))];
  const listed=[...secrets,...old.map(name=>({name}))];
  assert.throws(()=>verifyBindings('workflow-mcp-worker',wrap(inventory),listed,
    {mode:'readback',expectedWorkflowIdentity:executorIdentity}),/Unexpected runtime Secret/);
  assert.equal(verifyBindings('workflow-mcp-worker',wrap(bindings),secrets,
    {mode:'readback',expectedWorkflowIdentity:executorIdentity}),true);
  assert.throws(()=>verifyBindings('workflow-mcp-worker',wrap([...bindings,
    {name:'UNREVIEWED_SECRET',type:'secret_text'}]),[...secrets,{name:'UNREVIEWED_SECRET'}],
    {mode:'readback',expectedWorkflowIdentity:executorIdentity}),/Unexpected runtime Secret/);
});

test('Database ordinary readback accepts only current Secret contracts', () => {
  const worker='database-mcp-worker';
  const config=readConfiguration(worker,readFileSync('apps/database-mcp-worker/wrangler.jsonc','utf8'));
  const catalog=JSON.stringify({
    b2b:'mysql://u:${DATABASE_B2B_PASSWORD}@#{DB_HOST}:3306/b2b',
    scrape:'mysql://u:${DATABASE_SCRAPE_RELAY_PASSWORD}@#{DB_HOST}:3306/scrape',
  });
  const secretNames=['MCP_ACCESS_TOKEN','DATABASE_B2B_PASSWORD','DATABASE_SCRAPE_RELAY_PASSWORD'];
  const limits={DATABASE_MAX_ROWS:'500',DATABASE_MAX_RESULT_BYTES:'1048576',DATABASE_MAX_SCHEMA_BYTES:'524288',DATABASE_QUERY_TIMEOUT_MS:'15000',DATABASE_MAX_WRITE_AFFECTED_ROWS:'20'};
  const bindings=[...secretNames.map(name=>({name,type:'secret_text'})),
    {name:'DATABASE_CONNECTIONS',type:'plain_text',text:catalog},{name:'DB_HOST',type:'plain_text',text:'db.example.invalid'},
    ...Object.entries(limits).map(([name,text])=>({name,type:'plain_text',text})),
    {name:'RATE_LIMITER',type:'ratelimit',namespace_id:'1001',simple:{limit:120,period:60}}];
  const wrap=items=>({bindings:items,observability:{enabled:true,logs:{invocation_logs:true}}});
  const listed=secretNames.map(name=>({name}));
  const options={mode:'readback',sourceConfig:config,databaseConnections:catalog,
    databaseVariables:{DB_HOST:'db.example.invalid'},expectedDatabaseLimits:limits};
  assert.equal(verifyBindings(worker,wrap(bindings),listed,options),true);
  assert.throws(()=>verifyBindings(worker,wrap([...bindings,{name:'DATABASE_ENCRYPTION_KEY',type:'secret_text'}]),
    [...listed,{name:'DATABASE_ENCRYPTION_KEY'}],options),/Unexpected runtime Secret/);
  assert.throws(()=>verifyBindings(worker,wrap([...bindings,{name:'DATABASE_CONFIG',type:'secret_text'}]),
    [...listed,{name:'DATABASE_CONFIG'}],options),/Unexpected runtime Secret/);
  assert.throws(()=>verifyBindings(worker,wrap(bindings.map(binding=>binding.name==='DB_HOST'?{...binding,text:'changed'}:binding)),listed,options),/reference Variable/);
  assert.throws(()=>verifyBindings(worker,wrap(bindings.map(binding=>binding.name==='RATE_LIMITER'?{...binding,simple:{limit:1,period:60}}:binding)),listed,options),/RATE_LIMITER/);
  assert.throws(()=>verifyBindings(worker,wrap(bindings.filter(binding=>binding.name!=='DATABASE_B2B_PASSWORD')),
    listed.filter(secret=>secret.name!=='DATABASE_B2B_PASSWORD'),options),/named Secret is missing/);
  const ordinary=[...listed,{name:'DATABASE_CONFIG'}];
  const ordinaryBindings=[...bindings,{name:'DATABASE_CONFIG',type:'secret_text'}];
  assert.throws(()=>verifyBindings(worker,wrap(ordinaryBindings),ordinary,options),/Unexpected runtime Secret/);
});

test('Workflow intentional executor migration preserves old baseline but requires exactly the new identity at readback', () => {
  const req=['MCP_ACCESS_TOKEN','WORKFLOW_MCP_PORTAL_CLIENT_SECRET','WORKFLOW_GITHUB_DISPATCH_TOKEN',"TUNNEL_API_TOKEN"];
  const secrets=req.map(name=>({name}));
  const grants=JSON.stringify([{repository:'lirtual/github-actions',repositoryId:1430925009,
    commitSha:'d0774dde3a87c7722a939403dbda45507f44b8e0'}]);
  const common=[...req.map(name=>({name,type:'secret_text'})),
    {name:'DB',type:'d1',id:'a4a477cd-6339-478c-ab7c-f7d87bb0d772'},
    {name:'WORKFLOW',type:'workflow',workflow_name:'workflow-mcp-orchestrator',class_name:'WorkflowOrchestrator'},
    {name:'ACTIONS',type:'service',service:'cloudflare-actions',entrypoint:'ActionsEntrypoint'},
    {name:'REMOTE_CONTROL_OWNER',type:'service',service:'remote-control-mcp-worker',entrypoint:'WorkflowOwnerControl'},
    {name:'CLERK_OWNER_USER_ID',type:'plain_text',text:'user_fixture'},
    {name:'WORKFLOW_MCP_PORTAL_ENDPOINT',type:'plain_text',text:'https://mcp-portal.lirtual.dpdns.org/mcp'},
    {name:'WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE',type:'plain_text',text:'workflow-github-action'},{name:"SESSION_DOMAIN",type:"plain_text",text:"sessions.example.invalid"},{name:"CLOUDFLARE_ACCOUNT_ID",type:"plain_text",text:"a".repeat(32)}];
  const legacy={name:'WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES',type:'plain_text',text:grants};
  const previous=[...common,{name:'WORKFLOW_MCP_PORTAL_CLIENT_ID',type:'plain_text',text:'approved-client'},legacy];
  const next=[...common,{name:'WORKFLOW_MCP_PORTAL_CLIENT_ID',type:'plain_text',text:'approved-client'},executorBinding];
  const verify=(bindings,options)=>verifyBindings('workflow-mcp-worker',
    {bindings,observability:{enabled:true,logs:{invocation_logs:true}}},secrets,
    {expectedWorkflowPortalClientId:'approved-client',expectedWorkflowIdentity:executorIdentity,...options});
  const baseline={name:legacy.name,text:legacy.text};
  assert.equal(verify(previous,{mode:'preflight',workflowExecutorBaseline:baseline}),true);
  assert.equal(verify(next,{mode:'readback'}),true);
  assert.throws(()=>verify(previous,{mode:'readback'}),/new executor|baseline|identity invalid/);
  assert.throws(()=>verify(next,{mode:'readback',expectedWorkflowIdentity:{...executorIdentity,repositoryId:9}}),
    /new executor/);
  assert.throws(()=>verify(previous,{mode:'preflight',
    workflowExecutorBaseline:{...baseline,text:'[]'}}),/baseline changed/);
  assert.throws(()=>verify(next,{mode:'readback',expectedWorkflowPortalClientId:''}),/Portal client identity/);
});


test('Gateway source and live bindings are verified by the same protected release gate', () => {
  const path = new URL('../apps/mcp-gateway-worker/wrangler.jsonc', import.meta.url);
  const source = readFileSync(path, 'utf8');
  assert.equal(readConfiguration('mcp-gateway-worker', source).workers_dev, false);
  const names = ['CLERK_SECRET_KEY', 'CF_ACCESS_CLIENT_SECRET'];
  const expectedGatewayClerkIdentity = {
    CLERK_PUBLISHABLE_KEY: 'pk_live_Y2xlcmsubGlydHVhbC5kcGRucy5vcmck',
    CLERK_OWNER_USER_ID: 'user_fixture',
    CLERK_ISSUER: 'https://clerk.lirtual.dpdns.org',
  };
  const settings = {
    bindings: [
      ...names.map(name => ({ name, type: 'secret_text' })),
      ...Object.entries(expectedGatewayClerkIdentity).map(([name, text]) => ({ name, type: 'plain_text', text })),
      ...['GATEWAY_ORIGIN', 'PORTAL_MCP_URL', 'CF_ACCESS_CLIENT_ID'].map(name => ({ name, type: 'plain_text', text: 'test' })),
    ],
    observability: { enabled: true, logs: { invocation_logs: true } },
  };
  const inventory = names.map(name => ({ name }));
  const readbackOptions = { mode: 'readback', expectedGatewayClerkIdentity };
  assert.equal(verifyBindings('mcp-gateway-worker', settings, inventory, readbackOptions), true);
  for (const [name] of Object.entries(expectedGatewayClerkIdentity)) {
    const tampered = {
      ...settings,
      bindings: settings.bindings.map(binding => binding.name === name
        ? { ...binding, text: binding.text + '_wrong' } : binding),
    };
    assert.throws(() => verifyBindings('mcp-gateway-worker', tampered, inventory, readbackOptions),
      /Gateway shared Clerk identity/);
  }
  assert.throws(() => verifyBindings('mcp-gateway-worker', settings, inventory, { mode: 'readback' }),
    /Gateway shared Clerk identity/);
  assert.throws(() => verifyBindings('mcp-gateway-worker', settings, [], { mode: 'readback' }), /Secret/);
  assert.throws(() => verifyBindings('mcp-gateway-worker', {
    ...settings, bindings: [...settings.bindings, { name: 'UNREVIEWED', type: 'plain_text', text: 'untrusted' }],
  }, inventory, { mode: 'readback' }), /Gateway/);
  const tampered = JSON.parse(source);
  tampered.routes[0].pattern = 'renamed-gateway.example.org';
  assert.doesNotThrow(() => readConfiguration('mcp-gateway-worker', JSON.stringify(tampered)));
  tampered.routes[0].pattern = '*.example.org';
  assert.throws(() => readConfiguration('mcp-gateway-worker', JSON.stringify(tampered)), /Gateway/);
  tampered.routes[0].pattern = 'renamed-gateway.example.org';
  tampered.workers_dev = true;
  assert.throws(() => readConfiguration('mcp-gateway-worker', JSON.stringify(tampered)), /Gateway/);
});

test('Gateway release secrets and variables are selected without leaking them into other workers', () => {
  const release = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  assert.match(release, /MCP_GATEWAY_PORTAL_CLIENT_SECRET: \$\{\{ inputs\.worker == 'mcp-gateway-worker' && secrets\.MCP_GATEWAY_PORTAL_CLIENT_SECRET/);
  assert.match(release, /MCP_GATEWAY_PORTAL_CLIENT_ID: \$\{\{ \(inputs\.worker == 'mcp-gateway-worker' \|\| inputs\.worker == 'configuration-worker'\) && vars\.MCP_GATEWAY_PORTAL_CLIENT_ID/);
  assert.match(release, /CLERK_OWNER_USER_ID: \$\{\{ \(inputs\.worker == 'mcp-gateway-worker' \|\| inputs\.worker == 'remote-control-mcp-worker' \|\| inputs\.worker == 'workflow-mcp-worker' \|\| inputs\.worker == 'configuration-worker'\) && vars\.CLERK_OWNER_USER_ID/);
  assert.match(release, /github\.actor == 'lirtual'/);
  assert.match(release, /github\.ref == 'refs\/heads\/main'/);
  assert.match(release, /needs\.checks\.outputs\.release_ready == 'true'/);
});

test('Gateway manual release checks the exact Clerk-protected custom-domain resource, not workers.dev', () => {
  const yaml = readFileSync(new URL('../.github/workflows/release.yml', import.meta.url), 'utf8');
  const smoke = yaml.split('      - name: Check unauthenticated MCP surface without credentials')[1]?.split('\n      - name: ')[0];
  assert.ok(smoke, 'manual release unauthenticated smoke is missing');
  assert.match(smoke, /elif \[\[ "\$SELECTED_WORKER" == "mcp-gateway-worker" \]\]; then/);
  assert.match(smoke, /readFileSync\("apps\/mcp-gateway-worker\/wrangler\.jsonc"/);
  assert.match(smoke, /gatewayOriginFromConfig\(config\) \+ "\/mcp\/raindrop"/);
  assert.match(smoke, /"\$SELECTED_WORKER" == "mcp-gateway-worker" && "\$FIRST_DEPLOY" == "true"/);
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

test('Workflow RPC cutover readback requires exact Configuration service',()=>{
 const {bindings,settings,secrets}=workflowReadbackFixture();
 const sourceConfig=JSON.parse(readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8'));
 const options={mode:'readback',sourceConfig,expectedWorkflowIdentity:executorIdentity};
 const check=items=>verifyBindings('workflow-mcp-worker',{...settings,bindings:items},secrets,options);
 assert.equal(check(bindings),true);
 assert.throws(()=>check(bindings.filter(b=>b.name!=='CONFIGURATION')),/Service Binding/);
 assert.throws(()=>check(bindings.map(b=>b.name==='CONFIGURATION'?{...b,service:'other'}:b)),/Service Binding/);
 assert.throws(()=>check(bindings.map(b=>b.name==='CONFIGURATION'?{...b,environment:'staging'}:b)),/Service Binding/);
});

test('native Workflow candidate preserves active runtime values and applies reviewed source bindings', async()=>{
 const {nativeWorkflowVersionCandidate,configurationDigest,verifyWorkflowCandidate,workflowModulesDigest}=await import('./manual-worker-release.mjs');
 const activeId='11111111-1111-4111-8111-111111111111';
 const nextId='22222222-2222-4222-8222-222222222222';
 const sha='a'.repeat(40);
 const modules=[{name:'index.js',content_type:'application/javascript+module',content_base64:'YQ=='}];
 const version={id:activeId,compatibility_date:'2026-09-10',compatibility_flags:[],bindings:[
   {name:'SECRET_REQUIRED',type:'secret_text'},
   {name:'SECRET_NEW_BUSINESS',type:'secret_text'},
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
 const candidate={...body,id:nextId,bindings:expectedBindings};
 assert.equal(desiredWorkflowConfigDigest,configurationDigest(candidate));
 const previous={desiredWorkflowConfigDigest,desiredWorkflowModuleDigest:workflowModulesDigest(modules)};
 assert.equal(verifyWorkflowCandidate(previous,candidate,nextId,sha),true);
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
