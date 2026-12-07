import assert from "node:assert/strict";
import test from "node:test";
import {generateKeyPairSync} from "node:crypto";
import {readFileSync} from "node:fs";
import { BOOTSTRAP_SECRETS, collectBootstrapSecrets } from "./bootstrap-worker-secrets.mjs";

const fixtures = {
  "candybox-mcp-worker": { MCP_ACCESS_TOKEN: "portal", TEMPORARY_EMAIL_PROVIDER_CREDENTIAL: "provider-credential" },
  "raindrop-mcp-worker": { MCP_ACCESS_TOKEN: "portal", RAINDROP_ACCESS_TOKEN: "raindrop" },
  "mcp-gateway-worker": { CLERK_SECRET_KEY: "clerk-test", MCP_GATEWAY_PORTAL_CLIENT_SECRET: "gateway-test" },
  "ima-mcp-worker": { MCP_ACCESS_TOKEN: "portal", IMA_API_KEY: "ima-key" },
  "database-mcp-worker": { MCP_ACCESS_TOKEN: "portal", DATABASE_CONNECTIONS: "{}" },
  "ssh-mcp-worker": { MCP_ACCESS_TOKEN: "portal", SSH_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") },
  "remote-control-mcp-worker": { MCP_ACCESS_TOKEN: "portal" },
  "github-actions-mcp-worker": { MCP_ACCESS_TOKEN: "portal", ACTIONS_GITHUB_DISPATCH_TOKENS: "github-test-token" },
  "workflow-mcp-worker": { MCP_ACCESS_TOKEN: "portal", WORKFLOW_MCP_PORTAL_CLIENT_SECRET: "test-secret", WORKFLOW_GITHUB_DISPATCH_TOKEN: "x".repeat(24) },
};

test("bootstrap supports all selected Workers, including isolated Remote Control", () => {
  assert.deepEqual(Object.keys(BOOTSTRAP_SECRETS).sort(), Object.keys(fixtures).sort());
  assert.deepEqual(collectBootstrapSecrets("remote-control-mcp-worker", { ...fixtures["remote-control-mcp-worker"], REMOTE_CONTROL_DEVICE_TOKEN: "legacy" }), fixtures["remote-control-mcp-worker"]);
  assert.throws(() => collectBootstrapSecrets("unlisted-worker", {}), /not enabled/);
});

test("selected Worker receives only required named secrets (no JSON wrappers)", () => {
  for (const [worker, selected] of Object.entries(fixtures)) {
    const env = { ...selected, OTHER_WORKER_KEY: "do-not-copy", RAINDROP_MCP_SECRETS_JSON: "obsolete" };
    const parsed = collectBootstrapSecrets(worker, env);
    assert.deepEqual(parsed, worker === "database-mcp-worker" ? {MCP_ACCESS_TOKEN:"portal"} : worker === "mcp-gateway-worker" ? {CLERK_SECRET_KEY:"clerk-test",CF_ACCESS_CLIENT_SECRET:"gateway-test"} : selected);
    assert.equal(Object.hasOwn(parsed, "OTHER_WORKER_KEY"), false);
  }
});

test("missing or empty Secrets fail before any deploy, including shared portal bearer", () => {
  for (const [worker, values] of Object.entries(fixtures)) {
    for (const name of Object.keys(values).filter(name=>name!=="DATABASE_CONNECTIONS")) {
      const missing = { ...values };
      delete missing[name];
      assert.throws(() => collectBootstrapSecrets(worker, missing), new RegExp(name));
      assert.throws(() => collectBootstrapSecrets(worker, { ...values, [name]: " " }), new RegExp(name));
    }
  }
});

test("SSH catalog key must be a canonical 32-byte Base64 key", () => {
  const input = fixtures["ssh-mcp-worker"];
  assert.throws(() => collectBootstrapSecrets("ssh-mcp-worker", { ...input, SSH_ENCRYPTION_KEY: "short" }), /32-byte key/);
  assert.deepEqual(collectBootstrapSecrets("ssh-mcp-worker",
    { ...input, SSH_BROKER_TOKEN: "retired", EDGE_SSH_DB: "binding-is-not-secret" }), input);
});

test("one ACTIONS_GITHUB_DISPATCH_TOKENS Secret stages multiple PATs without additional secret names", () => {
  const primary = fixtures["github-actions-mcp-worker"];
  const mixed = { ...primary, ACTIONS_GITHUB_DISPATCH_TOKENS: "pat1\npat2\npat3",
    GH_TOKEN_SECONDARY: "do-not-forward", GITHUB_REPOS: "ignored" };
  assert.deepEqual(collectBootstrapSecrets("github-actions-mcp-worker", mixed),
    { ...primary, ACTIONS_GITHUB_DISPATCH_TOKENS: "pat1\npat2\npat3" });
  assert.throws(() => collectBootstrapSecrets("github-actions-mcp-worker",
    { ...primary, ACTIONS_GITHUB_DISPATCH_TOKENS: "same\nsame" }), /Invalid or duplicate/);
  assert.throws(() => collectBootstrapSecrets("github-actions-mcp-worker",
    { ...primary, ACTIONS_GITHUB_DISPATCH_TOKENS: Array(9).fill("different").map((x,i) => x + i).join("\n") }),
    /Invalid or duplicate/);
});

test("Workflow release always stages the dedicated Portal and GitHub credentials",()=>{
  const expected=fixtures["workflow-mcp-worker"];
  assert.deepEqual(collectBootstrapSecrets("workflow-mcp-worker",expected),expected);
  for(const name of Object.keys(expected)){
    assert.throws(()=>collectBootstrapSecrets("workflow-mcp-worker",{...expected,[name]:""}),new RegExp(name));
  }
  assert.deepEqual(collectBootstrapSecrets("raindrop-mcp-worker",{
    ...fixtures["raindrop-mcp-worker"],...expected
  }),fixtures["raindrop-mcp-worker"]);
});


test("Workflow Drop PEM inputs are optional as a pair and scoped to Workflow only", () => {
  const makeRSA = () => generateKeyPairSync("rsa", {modulusLength:2048,
    publicKeyEncoding:{type:"spki",format:"pem"},
    privateKeyEncoding:{type:"pkcs8",format:"pem"}});
  // These are deliberately *different* pairs; each counterpart belongs on
  // the reviewed GitHub Task, not in this Worker's runtime.
  const filePair=makeRSA(), receiptPair=makeRSA();
  const base=fixtures["workflow-mcp-worker"];
  const publicName="WORKFLOW_GITHUB_DROP_PUBLIC_KEY";
  const privateName="WORKFLOW_GITHUB_DROP_RECEIPT_PRIVATE_KEY";
  const withKeys={...base,[publicName]:filePair.publicKey,
    [privateName]:receiptPair.privateKey};
  assert.deepEqual(collectBootstrapSecrets("workflow-mcp-worker",base),base);
  assert.deepEqual(collectBootstrapSecrets("workflow-mcp-worker",withKeys),withKeys);
  for(const name of [publicName,privateName]){
    const missing={...withKeys};delete missing[name];
    assert.throws(()=>collectBootstrapSecrets("workflow-mcp-worker",missing),/Incomplete Workflow Drop/);
    assert.throws(()=>collectBootstrapSecrets("workflow-mcp-worker",
      {...withKeys,[name]:"malformed"}),/Invalid Workflow Drop RSA PEM/);
  }
  assert.deepEqual(collectBootstrapSecrets("remote-control-mcp-worker",{
    ...fixtures["remote-control-mcp-worker"],...withKeys
  }),fixtures["remote-control-mcp-worker"]);
  const release=readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
  // GitHub stores the public encryption key as a Variable, while the
  // receipt decryption private key remains a Secret.
  for(const [name,source] of [[publicName,"vars"],[privateName,"secrets"]])
    assert.ok(release.includes(name+": ${{ inputs.worker == 'workflow-mcp-worker' && "+source+"."+name+" || '' }}"));
  assert.ok(!release.includes("secrets."+publicName));
});

test("Workflow bootstrap stages only canonical runtime keys; missing mapped inputs fail closed", () => {
  const worker = "workflow-mcp-worker";
  const canonical = fixtures[worker];
  const legacyOnly = {
    MCP_ACCESS_TOKEN: canonical.MCP_ACCESS_TOKEN,
    MCP_PORTAL_CLIENT_SECRET: canonical.WORKFLOW_MCP_PORTAL_CLIENT_SECRET,
    SESSION_RUNTIME_DATA_KEY: "retired-github-source",
    WORKFLOW_GITHUB_DISPATCH_TOKEN: canonical.WORKFLOW_GITHUB_DISPATCH_TOKEN,
  };
  // Legacy GitHub names are translated at the release.yml env boundary;
  // the staging helper never silently falls back to another GitHub source.
  assert.throws(() => collectBootstrapSecrets(worker, legacyOnly), /WORKFLOW_MCP_PORTAL_CLIENT_SECRET/);
  for (const runtimeName of ["WORKFLOW_MCP_PORTAL_CLIENT_SECRET"]) {
    const missing = {...canonical};
    delete missing[runtimeName];
    assert.throws(() => collectBootstrapSecrets(worker, missing), new RegExp(runtimeName));
    assert.throws(() => collectBootstrapSecrets(worker, {...canonical,[runtimeName]:""}), new RegExp(runtimeName));
  }
  assert.deepEqual(collectBootstrapSecrets(worker, {
    ...canonical, MCP_PORTAL_CLIENT_SECRET:"ignored-secondary-value",
    SESSION_RUNTIME_DATA_KEY:"ignored-secondary-value",
  }),canonical);
});

test("Workflow registered GitHub token must be nonblank, bounded and not multiline",()=>{
  const valid=fixtures["workflow-mcp-worker"];
  for(const invalid of ["short","x".repeat(513),"foo\nbar"]){
    assert.throws(()=>collectBootstrapSecrets("workflow-mcp-worker",
      {...valid,WORKFLOW_GITHUB_DISPATCH_TOKEN:invalid}),/WORKFLOW_GITHUB_DISPATCH_TOKEN/);
  }
  assert.deepEqual(collectBootstrapSecrets("workflow-mcp-worker",{...valid,ACTIONS_GITHUB_DISPATCH_TOKENS:"ignored"}),valid);
});

test("Workflow Repository secrets never use reserved GITHUB_ names",()=>{
  const actual=collectBootstrapSecrets("workflow-mcp-worker",{
    ...fixtures["workflow-mcp-worker"],WORKFLOW_SESSION_RUNTIME_DATA_KEY:"retired-ignore",
    SESSION_RUNTIME_DATA_KEY:"old-source-ignore",
  });
  assert.deepEqual(actual,fixtures["workflow-mcp-worker"]);
  const names=BOOTSTRAP_SECRETS["workflow-mcp-worker"];
  assert.ok(names.includes("WORKFLOW_GITHUB_DISPATCH_TOKEN"));
  for(const name of names)assert.doesNotMatch(name,/^GITHUB_/);
});

test("Raindrop bootstrap excludes obsolete Clerk pilot Secret", () => {
  const normal = fixtures["raindrop-mcp-worker"];
  assert.deepEqual(collectBootstrapSecrets("raindrop-mcp-worker", normal), normal);
  assert.deepEqual(collectBootstrapSecrets("raindrop-mcp-worker", {
    ...normal,
    CLERK_PILOT_RESOURCE: "https://raindrop-mcp-worker.aiyaya.workers.dev/clerk/mcp",
    CLERK_SECRET_KEY: "obsolete-pilot-secret",
  }), normal);

  const release = readFileSync(new URL("../.github/workflows/release.yml", import.meta.url), "utf8");
  assert.doesNotMatch(release, /CLERK_PILOT_RESOURCE:/);
  for (const name of ["CLERK_SECRET_KEY", "CLERK_PILOT_PUBLISHABLE_KEY",
    "CLERK_PILOT_OWNER_USER_ID", "CLERK_PILOT_ISSUER"]) {
    assert.match(release, new RegExp(name + ": .*inputs\\.worker == 'mcp-gateway-worker'"));
    assert.doesNotMatch(release, new RegExp(name + ": .*raindrop-mcp-worker"));
  }
});

test('Gateway release stages only its Clerk and dedicated Portal service credential', () => {
  const env = { CLERK_SECRET_KEY: 'clerk-test', MCP_GATEWAY_PORTAL_CLIENT_SECRET: 'gateway-test', MCP_ACCESS_TOKEN: 'unrelated-old' };
  assert.deepEqual(collectBootstrapSecrets('mcp-gateway-worker', env), {
    CLERK_SECRET_KEY: 'clerk-test', CF_ACCESS_CLIENT_SECRET: 'gateway-test',
  });
  for (const key of ['CLERK_SECRET_KEY', 'MCP_GATEWAY_PORTAL_CLIENT_SECRET']) {
    assert.throws(() => collectBootstrapSecrets('mcp-gateway-worker', { ...env, [key]: '' }), /Secret/);
  }
});
