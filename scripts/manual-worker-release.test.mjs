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

test("IMA accepts old CLIENT_ID Variable in preflight and requires new Variable after release", () => {
  const worker = "ima-mcp-worker";
  const names = ["MCP_ACCESS_TOKEN", "IMA_API_KEY"];
  const secrets = names.map(name => ({ name }));
  const durable = { name: "IMA_IMAGE_REFRESH_SHARD", type: "durable_object_namespace", class_name: "ImaImageRefreshShard" };
  const observability = { enabled: true, logs: { invocation_logs: true }, traces: { enabled: true } };
  const old = { bindings: [...names.map(name => ({ name, type: "secret_text" })),
    { name: "CLIENT_ID", type: "plain_text", text: "existing-client-id" }, durable], observability };
  assert.equal(verifyBindings(worker, old, secrets, { mode: "preflight" }), true);
  assert.throws(() => verifyBindings(worker, old, secrets, { mode: "readback" }), /IMA legacy CLIENT_ID|IMA_CLIENT_ID.*Variable/);
  const settings = { bindings: [...names.map(name => ({ name, type: "secret_text" })),
    { name: "IMA_CLIENT_ID", type: "plain_text", text: "ima-client-id" }, durable], observability };
  assert.equal(verifyBindings(worker, settings, secrets, { mode: "readback" }), true);
  assert.throws(() => verifyBindings(worker, { ...settings,
    bindings: settings.bindings.filter(x => x.name !== "IMA_CLIENT_ID") }, secrets, { mode: "readback" }), /IMA_CLIENT_ID.*Variable|IMA legacy CLIENT_ID/);
  assert.throws(() => verifyBindings(worker, { ...settings,
    bindings: settings.bindings.map(x => x.name === "IMA_CLIENT_ID" ? { ...x, text: " " } : x) },
    secrets, { mode: "readback" }), /IMA_CLIENT_ID.*Variable|IMA legacy CLIENT_ID/);
  assert.throws(() => verifyBindings(worker, settings,
    [...secrets, { name: "IMA_CLIENT_ID" }], { mode: "readback" }), /legacy IMA_CLIENT_ID Secret|Unexpected runtime Secret/);
  assert.throws(() => verifyBindings(worker, { ...settings, bindings: [
    ...settings.bindings, { name: "CLIENT_ID", type: "plain_text", text: "legacy" },
  ] }, secrets, { mode: "readback" }), /legacy CLIENT_ID/);

  assert.throws(() => verifyBindings(worker, { ...settings, bindings: [
    ...settings.bindings, { name: "R2_BUCKET", type: "r2_bucket" },
  ] }, secrets, { mode: "preflight" }), /Legacy IMA R2/);
  assert.throws(() => verifyBindings(worker, { ...settings, bindings:
    settings.bindings.filter(x => x.name !== "IMA_IMAGE_REFRESH_SHARD") }, secrets), /Durable Object/);
  assert.throws(() => verifyBindings(worker, { ...settings, observability: {
    enabled: true, logs: { invocation_logs: true },
  } }, secrets), /tracing drift/);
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
    "ima-mcp-worker", "raindrop-mcp-worker", "ssh-mcp-worker", "github-actions-mcp-worker"]) {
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

test("Workflow release stages GitHub credentials, while config sync copies active modules",async()=>{
 const {configurationDigest,reviewedWorkflowConfigDigest,workflowModulesDigest,
  verifyWorkflowCandidate,pinnedWorkflowVersionBody,readWorkflowStagedVariables}=
  await import('./manual-worker-release.mjs');
 const workflow=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
 const releaseSource=readFileSync(new URL('./manual-worker-release.mjs',import.meta.url),'utf8');
 assert.match(releaseSource,/readNativeVersion\(account,token,id,candidate,true\)/);
 assert.match(workflow,/inputs.operation == 'sync'/);
 assert.match(workflow,/always\(\) && !cancelled\(\)/);
 assert.match(workflow,/\?include=modules|RELEASE_OPERATION/);
 const publish=workflow.slice(workflow.indexOf('      - name: Publish exactly selected Worker'));
 assert.ok(publish.includes('versions upload --dry-run --outdir "$bundle"'));
 assert.ok(publish.indexOf('candidate-upload workflow-mcp-worker')<
   publish.indexOf('candidate-activate workflow-mcp-worker'));
 const activeId='2b22ecb6-d67a-4ff2-83c6-828d92017ccf';
 const candidateId='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',sha='a'.repeat(40);
 const modules=[{name:'index.js',content_type:'application/javascript+module',content_base64:'YQ=='}];
 const secrets={MCP_ACCESS_TOKEN:'new-portal',WORKFLOW_MCP_PORTAL_CLIENT_SECRET:'new-client',
   WORKFLOW_GITHUB_DISPATCH_TOKEN:'new-verified-credential'};
 const variables={WORKFLOW_MCP_PORTAL_CLIENT_ID:'client-id',
   WORKFLOW_MCP_PORTAL_ENDPOINT:'https://mcp-portal.lirtual.dpdns.org/mcp',
   WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:'workflow-github-action',
   WORKFLOW_GITHUB_ACTION_IDENTITY:'{"repository":"autoactions/github-actions","repositoryId":3,"ciWorkflowId":5}'};
 const version={id:activeId,annotations:{'workers/tag':sha},bindings:[
   {name:'MCP_ACCESS_TOKEN',type:'secret_text'},
   {name:'WORKFLOW_GITHUB_DISPATCH_TOKEN',type:'secret_text'},
   {name:'WORKFLOW_MCP_PORTAL_CLIENT_SECRET',type:'secret_text'},
   {name:'WORKFLOW_MCP_PORTAL_CLIENT_ID',type:'plain_text',text:'old-client'},
   {name:'DB',type:'d1',database_id:'db'},
   {name:'ACTIONS',type:'service',service:'actions',entrypoint:'Entrypoint'},
   {name:'WORKFLOW',type:'workflow',workflow_name:'orchestrator',class_name:'Runner'}],
   compatibility_date:'2026-09-10',compatibility_flags:[],usage_model:'standard',
   limits:{cpu_ms:50},placement:{mode:'smart'},cache_options:{enabled:false}};
 const body=pinnedWorkflowVersionBody(version,modules,sha,{secrets,variables});
 assert.equal(body.bindings.find(b=>b.name==='WORKFLOW_GITHUB_DISPATCH_TOKEN').text,
   secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 assert.deepEqual(body.bindings.find(b=>b.name==='DB'),version.bindings.find(b=>b.name==='DB'));
 assert.equal(body.bindings.find(b=>b.name==='WORKFLOW_MCP_PORTAL_CLIENT_ID').text,'client-id');
 assert.equal(body.modules,modules);
 assert.equal(body.usage_model,'standard');
 assert.ok(!('id' in body)&&!('env' in body));
 assert.notEqual(reviewedWorkflowConfigDigest(body),configurationDigest(version));
 const candidate={...version,id:candidateId,modules:structuredClone(modules),
   bindings:body.bindings.map(b=>b.type==='secret_text'?{name:b.name,type:'secret_text'}:b)};
 const previous={desiredWorkflowConfigDigest:reviewedWorkflowConfigDigest(body),
   desiredWorkflowModuleDigest:workflowModulesDigest(modules)};
 assert.equal(verifyWorkflowCandidate(previous,candidate,candidateId,sha),true);
 for(const mutate of [
   v=>v.bindings.find(b=>b.name==='WORKFLOW_MCP_PORTAL_CLIENT_ID').text='old-client',
   v=>v.bindings.splice(1,1),
   v=>v.bindings.find(b=>b.name==='DB').database_id='wrong-db',
   v=>v.compatibility_flags.push('nodejs_compat'),
   v=>v.modules[0].content_base64='Yg==',
   v=>v.modules[0].content_type='application/source-map',
   v=>v.modules[0].name='renamed.js',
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
 const retired={...version,bindings:[...version.bindings,
   {name:'WORKFLOW_GITHUB_DROP_PUBLIC_KEY',type:'secret_text'},
   {name:'WORKFLOW_GITHUB_DROP_RECEIPT_PRIVATE_KEY',type:'secret_text'}]};
 const preserved=pinnedWorkflowVersionBody(retired,modules,sha,{secrets,variables});
 assert.deepEqual(preserved.bindings.filter(b=>b.type==='inherit'),[
   {name:'WORKFLOW_GITHUB_DROP_PUBLIC_KEY',type:'inherit',version_id:activeId},
   {name:'WORKFLOW_GITHUB_DROP_RECEIPT_PRIVATE_KEY',type:'inherit',version_id:activeId}]);
 assert.equal(preserved.bindings.find(b=>b.name==='WORKFLOW_GITHUB_DISPATCH_TOKEN').text,
   secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN);
 const preservedCandidate={...candidate,bindings:preserved.bindings.map(b=>
   ['secret_text','inherit'].includes(b.type)?{name:b.name,type:'secret_text'}:b)};
 const preservedPrevious={desiredWorkflowConfigDigest:reviewedWorkflowConfigDigest(preserved),
   desiredWorkflowModuleDigest:workflowModulesDigest(modules)};
 assert.equal(verifyWorkflowCandidate(preservedPrevious,preservedCandidate,candidateId,sha),true);
 assert.throws(()=>verifyWorkflowCandidate(preservedPrevious,candidate,candidateId,sha),/candidate/);
 assert.throws(()=>pinnedWorkflowVersionBody({...retired,bindings:[...retired.bindings,
   {name:'UNREVIEWED_SECRET',type:'secret_text'}]},modules,sha,{secrets,variables}),/unexpected active Secret/);
 assert.equal(pinnedWorkflowVersionBody(retired,modules,sha,{secrets,variables},
   {retireDropSecrets:true}).bindings.some(b=>b.name.includes('DROP_')),false);
});

test("Workflow ordinary release refuses any unmaintained source declaration change",async()=>{
 const {verifyWorkflowUnchangedDeclaration,workflowDeployedSource}=await import('./manual-worker-release.mjs');
 const raw=readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8');
 const config=readConfiguration('workflow-mcp-worker',raw);
 const legacy={id:'2b22ecb6-d67a-4ff2-83c6-828d92017ccf',annotations:{}};
 const sha='b'.repeat(40),tagged={id:'candidate',annotations:{'workers/tag':sha}};
 assert.equal(workflowDeployedSource(legacy),'ff4504dbe2fc34f2068167ea498f1536ee988565');
 assert.throws(()=>workflowDeployedSource({id:'unknown'}),/provenance unavailable/);
 assert.equal(verifyWorkflowUnchangedDeclaration(config,tagged,observed=>{assert.equal(observed,sha);return raw;}),true);
 for(const mutate of [c=>c.limits={cpu_ms:50},c=>c.triggers.crons=['*/5 * * * *'],
   c=>c.kv_namespaces=[{binding:'KV',id:'other'}],c=>c.compatibility_date='2026-12-01']){
   const changed=structuredClone(config);mutate(changed);
   assert.throws(()=>verifyWorkflowUnchangedDeclaration(changed,tagged,()=>raw),/declaration changed/);
 }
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
  for (const name of ["release", "acceptance", "agent-release", "spec775-business-acceptance"]) {
    const source = readFileSync(new URL(`../.github/workflows/${name}.yml`, import.meta.url), "utf8");
    assert.doesNotMatch(source, /^ {4}environment:/gm, `${name} must not bind a GitHub Environment`);
  }
  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  const secretStep = release.split("      - name: Stage selected Worker Secrets for every release")[1]
    ?.split("      - name: Stage approved Worker variables")[0];
  assert.ok(secretStep);
  for (const [name,worker] of [
    ["RAINDROP_ACCESS_TOKEN","raindrop-mcp-worker"],
    ["IMA_API_KEY","ima-mcp-worker"],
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
  for (const name of ["MCP_ACCESS_TOKEN", "RAINDROP_ACCESS_TOKEN", "IMA_API_KEY",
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
  assert.equal(secretStep.includes("secrets.IMA_CLIENT_ID"), false,
    "IMA_CLIENT_ID must not be staged as a Secret");
  const variableStep = workflow.slice(variableStart,
    workflow.indexOf("      - name: Recheck current main inside acquired release lock", variableStart));
  assert.ok(variableStep.includes("vars.IMA_CLIENT_ID"),
    "IMA_CLIENT_ID must be provided by the GitHub Repository Variable");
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

