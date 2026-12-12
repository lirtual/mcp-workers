import assert from "node:assert/strict";
import test from "node:test";
import {readFileSync, mkdtempSync, rmSync, statSync, existsSync} from "node:fs";
import {spawnSync} from "node:child_process";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {fileURLToPath} from "node:url";
import { BOOTSTRAP_SECRETS, collectBootstrapSecrets as collect } from "./bootstrap-worker-secrets.mjs";

const fixtures = {
  "transcript-mcp-worker": { MCP_ACCESS_TOKEN: "portal" },
  "raindrop-mcp-worker": { MCP_ACCESS_TOKEN: "portal", RAINDROP_ACCESS_TOKEN: "raindrop" },
  "mcp-gateway-worker": { CLERK_SECRET_KEY: "clerk-test", MCP_GATEWAY_PORTAL_CLIENT_SECRET: "gateway-test" },
  "database-mcp-worker": { MCP_ACCESS_TOKEN: "portal", DATABASE_CONNECTIONS: "{}" },
  "ssh-mcp-worker": { MCP_ACCESS_TOKEN: "portal", SSH_ENCRYPTION_KEY: Buffer.alloc(32, 7).toString("base64") },
  "remote-control-mcp-worker": { MCP_ACCESS_TOKEN: "portal" },
  "github-actions-mcp-worker": { MCP_ACCESS_TOKEN: "portal", ACTIONS_GITHUB_DISPATCH_TOKENS: "github-test-token" },
  "workflow-mcp-worker": { MCP_ACCESS_TOKEN: "portal", WORKFLOW_MCP_PORTAL_CLIENT_SECRET: "test-secret", WORKFLOW_GITHUB_DISPATCH_TOKEN: "x".repeat(24) },
};

// Existing platform-credential cases use a valid context with no business keys.
function collectBootstrapSecrets(worker, env) {
  return collect(worker, worker === "workflow-mcp-worker"
    ? {...env, WORKFLOW_REPOSITORY_SECRETS: JSON.stringify(env)} : env);
}

test("Workflow stages dynamic Repository business credentials only from a valid context", () => {
  const worker = "workflow-mcp-worker";
  const required = fixtures[worker];
  const first = {...required, WORKFLOW_SECRET_ALPHA: "new-value", WORKFLOW_SECRET_B2: "another-value",
    OTHER_CREDENTIAL: "ignored", GITHUB_TOKEN: "ignored", WORKFLOW_SECRET_123: "ignored"};
  const stage = context => collect(worker, {...required, WORKFLOW_REPOSITORY_SECRETS: context});
  assert.deepEqual(stage(JSON.stringify(first)), {...required,
    WORKFLOW_SECRET_ALPHA: "new-value", WORKFLOW_SECRET_B2: "another-value"});
  assert.deepEqual(stage(JSON.stringify({...required, WORKFLOW_SECRET_ALPHA: "rotated"})),
    {...required, WORKFLOW_SECRET_ALPHA: "rotated"});
  assert.deepEqual(stage(JSON.stringify(required)), required);
  for (const invalid of [undefined, "", "{", "null", "[]", "{}", JSON.stringify({...required, WORKFLOW_SECRET_ALPHA: 3}),
    JSON.stringify({...required, WORKFLOW_SECRET_ALPHA: " "}),
    JSON.stringify({...required, WORKFLOW_GITHUB_DISPATCH_TOKEN: "different"})]) {
    assert.throws(() => stage(invalid), /Workflow .*Secret/);
  }
  for (const [other,env] of Object.entries(fixtures).filter(([name]) => name !== worker)) {
    assert.deepEqual(collect(other, {...env, WORKFLOW_REPOSITORY_SECRETS: JSON.stringify(first)}), collect(other, env));
  }
  const release = readFileSync(new URL("../.github/workflows/release.yml",import.meta.url),"utf8");
  assert.equal((release.match(/toJSON\(secrets\)/g) || []).length, 1);
  assert.match(release, /WORKFLOW_REPOSITORY_SECRETS: .*inputs\.worker == 'workflow-mcp-worker' && toJSON\(secrets\)/);
});

test("Workflow stage CLI writes only selected credentials without logging values", () => {
  const worker = "workflow-mcp-worker";
  const required = fixtures[worker];
  const dir = mkdtempSync(join(tmpdir(), "workflow-secret-stage-"));
  const path = join(dir, "selected.json");
  const value = 'synthetic-quote-"\nsecond-line';
  const unrelated = "synthetic-unrelated-secret";
  const source = {...required, WORKFLOW_SECRET_SAMPLE: value, OTHER_SECRET: unrelated};
  const run = raw => spawnSync(process.execPath, [
    fileURLToPath(new URL("./bootstrap-worker-secrets.mjs", import.meta.url)), worker, path
  ], {encoding: "utf8", env: {...required, RUNNER_TEMP: dir, WORKFLOW_REPOSITORY_SECRETS: raw}});
  try {
    const failed = run("malformed-" + unrelated);
    assert.equal(failed.status, 1);
    assert.equal(existsSync(path), false);
    assert.ok(!failed.stderr.includes(unrelated));
    const ok = run(JSON.stringify(source));
    assert.equal(ok.status, 0, ok.stderr);
    assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), {...required, WORKFLOW_SECRET_SAMPLE: value});
    assert.equal(statSync(path).mode & 0o777, 0o600);
    for (const secret of [value, unrelated, ...Object.values(required)]) {
      assert.ok(!(ok.stdout + ok.stderr).includes(secret));
    }
  } finally { rmSync(dir, {recursive:true, force:true}); }
});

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
  assert.doesNotMatch(release, /CLERK_PILOT_[A-Z_]+:/);
  for (const name of ["CLERK_SECRET_KEY", "CLERK_OWNER_USER_ID"]) {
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
