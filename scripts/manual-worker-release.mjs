import {resolvePersistedGitHubAction,observeGitHubTaskTerminalFact} from '../apps/workflow-mcp-worker/src/github-action-attempt-inspection.ts';
import {selectWorkflowSchemaRelease} from './workflow-release-schema-selection.mjs';
import {connectionInventory} from '../apps/database-mcp-worker/src/catalog.ts';
import references from '../apps/database-mcp-worker/connection-references.json' with {type:'json'};
function databaseSecretNames(raw) {
  const inventory=Object.values(connectionInventory(raw)).join('\n');
  return references.secrets.filter(name=>inventory.includes('${'+name+'}'));
}
// Narrow, credential-free-to-import Cloudflare release checks for #19.
// Never log API bodies: Workers settings can include runtime plain-text values.
import { appendFile, readFile, writeFile } from "node:fs/promises";
import { readFileSync, readdirSync } from "node:fs";
import {checkNativeWorkflowRelease,requireIngressQuiescence} from "./actions-consumer-cutover-gate.mjs";
import {readOnlyPrepare} from "./actions-cutover-prepare.mjs";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { remoteControlClerkIdentity, gatewayOriginFromConfig } from "./worker-release-variables.mjs";
import { verifyWorkflowGitHubExecutor,parseVerifiedExecutorIdentity } from "./workflow-github-executor.mjs";

// Audit-only recognition of immutable Runs created before Dub/EnvShare retirement.
// This predicate proves persisted historical receipt lineage; it is never used
// by Plan validation, admission, discovery, or execution.
function isHistoricalDubEnvshareBarkPair(steps) {
  if(!Array.isArray(steps)||steps.length!==2)return false;
  const [business,notify]=steps;
  if(business?.uses!=='action.run'||business.with?.executor!=='cloudflare'||
     !['dub','envshare'].includes(String(business.with.provider))||
     business.with.action!==(business.with.provider==='dub'?'dub.shorten_url':'envshare.share_text')||
     (business.needs?.length??0)>0||business.if!==undefined||business.approval!==undefined||
     notify?.uses!=='action.run'||notify.with?.executor!=='cloudflare'||
     notify.with.provider!=='bark'||notify.with.action!=='bark.send_notification'||
     notify.needs?.length!==1||notify.needs[0]!==business.id||
     notify.if!==undefined||notify.approval!==undefined||notify.needs_policy!==undefined)return false;
  const input=notify.with.input;
  if(!input||typeof input!=='object'||Array.isArray(input)||
     Object.keys(input).length!==1||!Object.hasOwn(input,'notification'))return false;
  const note=input.notification;
  return note!==null&&typeof note==='object'&&!Array.isArray(note)&&
    Object.keys(note).length===1&&note.body==='Completed';
}

// Temporary preservation boundary for obsolete bindings still present on the
// active version. Never inherit a managed GitHub credential.
const RETIRED_WORKFLOW_SECRETS = ['WORKFLOW_GITHUB_DROP_PUBLIC_KEY','WORKFLOW_GITHUB_DROP_RECEIPT_PRIVATE_KEY'];
const WORKERS = new Set(["mcp-gateway-worker", "raindrop-mcp-worker", "ima-mcp-worker", "database-mcp-worker", "ssh-mcp-worker", "remote-control-mcp-worker", "github-actions-mcp-worker", "workflow-mcp-worker"]);
export const REQUIRED_SECRETS = {
  "mcp-gateway-worker": ["CLERK_SECRET_KEY", "CF_ACCESS_CLIENT_SECRET"],
  "raindrop-mcp-worker": ["MCP_ACCESS_TOKEN", "RAINDROP_ACCESS_TOKEN"],
  "ima-mcp-worker": ["MCP_ACCESS_TOKEN", "IMA_API_KEY"],
  "database-mcp-worker": ["MCP_ACCESS_TOKEN"],
  "ssh-mcp-worker": ["MCP_ACCESS_TOKEN", "SSH_ENCRYPTION_KEY"],
  "remote-control-mcp-worker": ["MCP_ACCESS_TOKEN"],
  "github-actions-mcp-worker": ["MCP_ACCESS_TOKEN", "ACTIONS_GITHUB_DISPATCH_TOKENS"],
  "workflow-mcp-worker": ["MCP_ACCESS_TOKEN", "WORKFLOW_MCP_PORTAL_CLIENT_SECRET", "WORKFLOW_GITHUB_DISPATCH_TOKEN"],
};
// The pre-migration Database runtime defaults are part of the original-value
// contract. A missing legacy Variable means its deployed value was this default.
const DATABASE_LIMIT_MIGRATION = Object.freeze({
  MAX_ROWS: ["DATABASE_MAX_ROWS", 500, 5000],
  MAX_RESULT_BYTES: ["DATABASE_MAX_RESULT_BYTES", 1048576, 8388608],
  MAX_SCHEMA_BYTES: ["DATABASE_MAX_SCHEMA_BYTES", 524288, 4194304],
  QUERY_TIMEOUT_MS: ["DATABASE_QUERY_TIMEOUT_MS", 15000, 60000],
  MAX_WRITE_AFFECTED_ROWS: ["DATABASE_MAX_WRITE_AFFECTED_ROWS", 20, 100],
});

function validDatabaseLimit(value, max) {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) &&
    Number.isSafeInteger(Number(value)) && Number(value) <= max;
}

// Only the effective selected-Worker variable inputs, never secret bytes.
export function expectedDatabaseLimits(sourceConfig, env) {
  return Object.fromEntries(Object.values(DATABASE_LIMIT_MIGRATION).map(([name, , max]) => {
    const override = env[name];
    const raw = override == null || override === "" ? String(sourceConfig?.vars?.[name] ?? "") : override;
    invariant(validDatabaseLimit(raw, max), "Invalid Database limit release input: " + name);
    return [name, raw];
  }));
}

const WORKER_ENTRIES = {
  "mcp-gateway-worker": "src/worker.ts",
  "raindrop-mcp-worker": "src/worker.ts",
  "ima-mcp-worker": "src/index.ts",
  "database-mcp-worker": "src/index.ts",
  "ssh-mcp-worker": "src/index.ts",
  "remote-control-mcp-worker": "src/worker.ts",
  "github-actions-mcp-worker": "src/index.ts",
  "workflow-mcp-worker": "src/index.ts",
};

function invariant(value, message) {
  if (!value) throw new Error(message);
}

/** Wrangler and runtime's immutable nonsecret mapping must be identical. */
export function verifyDatabaseHyperdriveSource(conf, manifest) {
  const bindings = conf?.hyperdrive ?? [];
  invariant(Array.isArray(bindings) && bindings.length <= 10 && Array.isArray(manifest) && manifest.length === bindings.length,
    "Database Hyperdrive manifest/source mismatch");
  const names = new Set();
  const ids = new Set();
  for (const binding of bindings) {
    invariant(typeof binding.binding === "string" && /^HYPERDRIVE_[A-Z0-9_]{1,54}$/.test(binding.binding) &&
      typeof binding.id === "string" && /^[A-Za-z0-9-]{8,64}$/.test(binding.id) &&
      !names.has(binding.binding) && !ids.has(binding.id) &&
      manifest.filter(row => row?.binding === binding.binding && row?.id === binding.id).length === 1,
      "Database Hyperdrive binding not uniquely represented in protected release manifest");
    names.add(binding.binding); ids.add(binding.id);
  }
  return true;
}

/** #760: verify the D1-free source and reviewed native bindings before publication. */
export function verifyDatabaseCutoverSource(conf, reviewedManifest) {
  invariant(conf?.name === "database-mcp-worker" &&
    conf.main === "src/index.ts", "Database source identity drift");
  invariant(JSON.stringify(conf.secrets?.required) === JSON.stringify(['MCP_ACCESS_TOKEN']),
    'Database requires only MCP ingress Secret in static source');
  invariant(!conf.d1_databases?.length && !conf.vars?.DATABASE_SETUP_HOST,
    'Database registry and Setup are retired');
  const manifest = reviewedManifest ?? JSON.parse(readFileSync(new URL("../apps/database-mcp-worker/hyperdrive-bindings.json", import.meta.url), "utf8"));
  verifyDatabaseHyperdriveSource(conf, manifest);
  const limit = (name, namespaceId, max) => conf.ratelimits?.some(b =>
    b.name === name && String(b.namespace_id) === namespaceId &&
    Number(b.simple?.limit) === max && Number(b.simple?.period) === 60);
  invariant(conf.ratelimits?.length === 1 &&
    limit("RATE_LIMITER", "1001", 120),
    "Database MCP rate-limit policy must be declared");
  return true;
}

export function verifyBindings(worker, settings, secrets, options = {}) {
  invariant(WORKERS.has(worker), "Release target not enabled");
  const bindings = settings?.bindings;
  invariant(Array.isArray(bindings), "Cloudflare bindings unavailable");
  const find = (name, type) => bindings.find((x) => x.name === name && x.type === type);
  invariant(Array.isArray(secrets), "Cloudflare secret inventory unavailable");
  const secretNames = new Set(secrets.map(x => x.name));
  invariant(secretNames.size === secrets.length &&
    new Set(bindings.map(b => b.name)).size === bindings.length,
    "Duplicate runtime binding or Secret name");
  for (const name of REQUIRED_SECRETS[worker]) {
    // Existing runtime values are not a prerequisite for restoring from GitHub.
    // Readback must still prove the candidate has each required Secret name.
    if (options.mode !== "preflight") {
      invariant(secretNames.has(name), "Required runtime Secret missing: " + name);
      invariant(!!find(name, "secret_text"), "Required Secret binding missing: " + name);
    }
  }
  if (worker === "mcp-gateway-worker" && options.mode !== "preflight") {
    const expected = new Set([
      "CLERK_SECRET_KEY", "CF_ACCESS_CLIENT_SECRET", "CLERK_PUBLISHABLE_KEY",
      "CLERK_OWNER_USER_ID", "CLERK_ISSUER", "GATEWAY_ORIGIN",
      "PORTAL_MCP_URL", "CF_ACCESS_CLIENT_ID",
    ]);
    invariant(bindings.length === expected.size &&
      bindings.every(b => expected.has(b.name) &&
        b.type === (REQUIRED_SECRETS[worker].includes(b.name) ? "secret_text" : "plain_text")) &&
      secrets.length === REQUIRED_SECRETS[worker].length,
      "Gateway live bindings not equal to reviewed Clerk and Access identities");
  }
  if (worker === "ssh-mcp-worker") {
    invariant(settings.observability?.enabled === true &&
      settings.observability?.logs?.invocation_logs === true,
      "SSH observability and invocation logs must remain enabled");
    const catalog = find("EDGE_SSH_DB", "d1");
    invariant(options.mode === "preflight" || (catalog?.id || catalog?.database_id) === "bd5cfdc5-3db0-4af7-8e95-cbf3d65cfa94",
      "SSH shared EdgeSSH D1 binding missing or changed");
    invariant(find("SSH_OPERATIONS", "durable_object_namespace")?.class_name === "SshOperationsDO",
      "SSH Durable Object binding missing");
    if (options.mode !== "preflight") {
      invariant(!bindings.some((x) => ["EDGE_SSH_BROKER", "SSH_BROKER_TOKEN", "MCP_BROKER_FULL_ACCESS"].includes(x.name)),
        "SSH legacy broker binding or token remains");
    }
  } else {
    const logs = worker === "remote-control-mcp-worker" ? false : true;
    invariant(settings.observability?.enabled === true &&
      settings.observability?.logs?.invocation_logs === logs,
      "Unexpected Invocation Logs configuration");
  }
  if (worker === "workflow-mcp-worker") {
    // These two nonsecret identities must not change across a pure rename.
    // The GitHub source is read inside the approved selected-Worker release.
    if (typeof options.expectedWorkflowPortalClientId === "string") {
      const names = options.mode === "preflight"
        ? ["MCP_PORTAL_CLIENT_ID", "WORKFLOW_MCP_PORTAL_CLIENT_ID"]
        : ["WORKFLOW_MCP_PORTAL_CLIENT_ID"];
      invariant(!bindings.some(b => names.includes(b.name) && b.type !== "plain_text"),
        "Workflow Portal client identity binding type changed");
      const present = names.map(name => find(name, "plain_text")).filter(Boolean);
      invariant(options.expectedWorkflowPortalClientId.length > 0 && present.length > 0 &&
        (options.mode === "preflight" ||
          present.every(binding => binding.text === options.expectedWorkflowPortalClientId)),
        "Workflow Portal client identity differs from staged GitHub value");
    }
    const legacyNames=["GITHUB_ACTION_APPROVED_REPOSITORIES",
      "WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES"];
    const identityName="WORKFLOW_GITHUB_ACTION_IDENTITY";
    const executorBindings=bindings.filter(x=>[...legacyNames,identityName].includes(x.name));
    invariant(executorBindings.length===1 && executorBindings[0].type==="plain_text",
      "Workflow executor deployed baseline missing or ambiguous");
    const deployed=executorBindings[0];
    if (options.mode==="preflight") {
      if(deployed.name===identityName)
        parseVerifiedExecutorIdentity(deployed.text);
      else {
        let history;
        try{history=JSON.parse(deployed.text);}
        catch{throw Error("Workflow historical executor baseline invalid");}
        invariant(Array.isArray(history)&&history.length<=16&&
          history.every(x=>x&&typeof x==="object"&&!Array.isArray(x)&&
            typeof x.repository==="string"&&
            Number.isSafeInteger(x.repositoryId)&&x.repositoryId>0),
          "Workflow historical executor baseline invalid");
      }
      if(options.workflowExecutorBaseline) invariant(
        deployed.name===options.workflowExecutorBaseline.name &&
        deployed.text===options.workflowExecutorBaseline.text,
        "Workflow deployed executor baseline changed before publication");
    } else if (options.mode==="readback") {
      const expected=parseVerifiedExecutorIdentity(options.expectedWorkflowIdentity);
      const actual=parseVerifiedExecutorIdentity(deployed.text);
      invariant(deployed.name===identityName &&
        JSON.stringify(actual)===JSON.stringify(expected),
        "Workflow new executor identity differs from reviewed candidate");
    }
    const d1 = find("DB", "d1");
    const liveD1=d1?.id || d1?.database_id;
    invariant(liveD1==="a4a477cd-6339-478c-ab7c-f7d87bb0d772",
      "Workflow production D1 runtime binding drift");
    const flow = find("WORKFLOW", "workflow");
    if(options.mode==="readback") {
      invariant(flow?.workflow_name==="workflow-mcp-orchestrator" &&
        flow?.class_name==="WorkflowOrchestrator", "Workflow native Workflow binding drift");
    }
    if (options.mode === "readback") {
      invariant(find("WORKFLOW_MCP_PORTAL_ENDPOINT", "plain_text")?.text ===
        "https://mcp-portal.lirtual.dpdns.org/mcp", "Pinned Workflow MCP Portal drift");
      invariant(!bindings.some(x => ["GITHUB_EXECUTOR_REPOSITORY",
        "GITHUB_EXECUTOR_REPOSITORY_ID","GITHUB_EXECUTOR_REF",
        "GITHUB_EXECUTOR_AUDIENCE","GITHUB_TEST_WORKER_NAME",
        "GITHUB_TEST_DEDICATED_EXECUTOR"].includes(x.name)),
        "Retired fixed GitHub executor variables must be removed");
      invariant(find("WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE","plain_text")?.text ===
        "workflow-github-action", "Workflow Action OIDC audience drift");
      for (const name of ["WORKFLOW_MCP_PORTAL_CLIENT_SECRET","WORKFLOW_GITHUB_DISPATCH_TOKEN"]) {
        invariant(secretNames.has(name) && !!find(name,"secret_text"),
          "Workflow runtime credential binding missing: " + name);
      }
      invariant(bindings.filter(x => x.name === "WORKFLOW_MCP_PORTAL_CLIENT_ID").length === 1 &&
        typeof find("WORKFLOW_MCP_PORTAL_CLIENT_ID", "plain_text")?.text === "string" &&
        find("WORKFLOW_MCP_PORTAL_CLIENT_ID", "plain_text").text.trim().length > 0 &&
        !secretNames.has("WORKFLOW_MCP_PORTAL_CLIENT_ID"),
        "Workflow Portal Client ID must be exactly one plaintext Variable");
      invariant(bindings.filter(x=>x.type==='service').length===1 &&
        bindings.filter(x=>x.name==='ACTIONS'&&x.type==='service'&&
          x.service==='cloudflare-actions'&&x.entrypoint==='ActionsEntrypoint').length===1,
        "Workflow reviewed ACTIONS Service Binding drift");
      // The old deployed Consumer can still carry its historic pin during
      // first-cutover preflight. The *new* release readback must remove it.
      invariant(!bindings.some(x => [
        'ACTIONS_DEPLOYMENT_ID', 'WEIXIN_ACTION_DEPLOYMENT_ID',
        'BARK_ACTION_DEPLOYMENT_ID'].includes(x.name)) &&
        !secretNames.has('ACTIONS_DEPLOYMENT_ID'),
        "Workflow legacy Provider deployment pin still present");
      invariant(!bindings.some(x => ["MCP_PORTAL_CLIENT_ID", "MCP_PORTAL_ENDPOINT",
        "GITHUB_ACTION_OIDC_AUDIENCE", "GITHUB_ACTION_APPROVED_REPOSITORIES"].includes(x.name)),
        "Workflow unprefixed runtime Variable remains after publication");
      invariant(!bindings.some(x => ["MCP_CALL_ENABLED","GITHUB_EXECUTION_ENABLED",
        "MCP_DIRECT_TARGETS_ENABLED"].includes(x.name)),
        "Obsolete stage flag present after release");
    }
  }
  if (worker === "github-actions-mcp-worker" && options.mode === "readback") {
    // GitHub PATs alone authorize repositories. No repository lists should
    // survive from the old Worker configuration.
    invariant(!find("GITHUB_REPOS", "plain_text") &&
      !find("GITHUB_REPOS_SECONDARY", "plain_text"),
      "Legacy GitHub Actions repository allowlists must be removed");
    invariant(secretNames.has("ACTIONS_GITHUB_DISPATCH_TOKENS") && !!find("ACTIONS_GITHUB_DISPATCH_TOKENS", "secret_text"),
      "GitHub Actions ACTIONS_GITHUB_DISPATCH_TOKENS Secret binding missing");
  }
  if (worker === "ima-mcp-worker") {
    // During preflight, existing CLIENT_ID Variable may still be present.
    // The selected Worker release stages Repository IMA_CLIENT_ID on publish.
    // Readback MUST confirm the new name and type, with no old binding.
    if (options.mode !== "preflight") {
      const clientId = find("IMA_CLIENT_ID", "plain_text");
      invariant(bindings.filter(x => x.name === "IMA_CLIENT_ID").length === 1 &&
        !bindings.some(x => x.name === "CLIENT_ID") && !secretNames.has("CLIENT_ID"),
        "IMA legacy CLIENT_ID binding must be absent after release");
      invariant(typeof clientId?.text === "string" && clientId.text.trim().length > 0,
        "IMA_CLIENT_ID must be a nonempty plain-text Variable after release");
      invariant(!find("IMA_CLIENT_ID", "secret_text") && !secretNames.has("IMA_CLIENT_ID"),
        "IMA legacy IMA_CLIENT_ID Secret still present after release");
    }
    const durable = find("IMA_IMAGE_REFRESH_SHARD", "durable_object_namespace");
    invariant(durable?.class_name === "ImaImageRefreshShard", "IMA Durable Object missing or class drift");
    invariant(settings.observability?.traces?.enabled === true, "IMA tracing drift");
    invariant(!bindings.some((x) => x.name === "R2_BUCKET"), "Legacy IMA R2 Worker binding remains");
  }
  if (worker === "database-mcp-worker") {
    if (options.mode === 'preflight' && find('DB','d1'))
      invariant((find('DB','d1').id || find('DB','d1').database_id)==='cbfe6a05-4979-4e6a-9cc2-4f6468586e4a',
        'Unexpected legacy Database D1 identity');
    if (options.mode !== 'preflight') {
      invariant(!find('DB','d1') && !find('SETUP_RATE_LIMITER','ratelimit'), 'Retired Database resource binding remains');
      const raw=find('DATABASE_CONNECTIONS','plain_text')?.text;
      invariant(typeof raw==='string' && raw===options.databaseConnections, 'Database logical catalog differs from staged release');
      for (const name of databaseSecretNames(raw))
        invariant(secretNames.has(name) && !!find(name,'secret_text'), 'Database named Secret is missing');
      for (const name of references.variables) {
        if (Object.values(connectionInventory(raw)).some(value=>value.includes('#{'+name+'}')))
          invariant(find(name,'plain_text')?.text===options.databaseVariables?.[name] && typeof options.databaseVariables?.[name]==='string',
            'Database reference Variable differs from staged release');
      }
      const source=options.sourceConfig;
      const expectedHD=source?.hyperdrive??[];
      const actualHD=bindings.filter(b=>b.type==='hyperdrive');
      invariant(actualHD.length===expectedHD.length && expectedHD.every(cfg=>actualHD.some(b=>b.name===cfg.binding && b.id===cfg.id)),
        'Database Hyperdrive binding identity mismatch');
      for (const name of ['DATABASE_SETUP_HOST','ACCESS_TEAM_DOMAIN','OWNER_EMAIL','DATABASE_ACCESS_AUD','ACCESS_AUD','DATABASE_CONFIG','MAX_ROWS','MAX_RESULT_BYTES','MAX_SCHEMA_BYTES','QUERY_TIMEOUT_MS','MAX_WRITE_AFFECTED_ROWS'])
        invariant(!find(name,'plain_text'),'Database old unprefixed or retired Variable remains: '+name);
    }
    const limiter = find("RATE_LIMITER", "ratelimit");
    invariant(limiter && String(limiter.namespace_id) === "1001" &&
      Number(limiter.simple?.limit) === 120 && Number(limiter.simple?.period) === 60,
      "Database RATE_LIMITER binding/policy drift");
  }
  if (worker === "database-mcp-worker" && options.expectedDatabaseLimits) {
    for (const [legacy, [currentName, originalDefault, max]] of Object.entries(DATABASE_LIMIT_MIGRATION)) {
      const expected = options.expectedDatabaseLimits[currentName];
      invariant(validDatabaseLimit(expected, max), "Database limit release input missing: " + currentName);
      for (const name of [legacy, currentName]) {
        invariant(!bindings.some(b => b.name === name && b.type !== "plain_text"),
          "Database limit binding type drift: " + name);
      }
      const oldBinding = find(legacy, "plain_text");
      const newBinding = find(currentName, "plain_text");
      const same = binding => validDatabaseLimit(binding.text, max) && Number(binding.text) === Number(expected);
      if (options.mode === "preflight") {
        invariant((!oldBinding || same(oldBinding)) && (!newBinding || same(newBinding)) &&
          (oldBinding || newBinding || Number(expected) === originalDefault),
          "Database limit migration changes original value: " + currentName);
      } else if (options.mode === "readback") {
        invariant(!!newBinding && same(newBinding),
          "Database limit readback differs from reviewed input: " + currentName);
      }
    }
  }
  if (worker === "remote-control-mcp-worker") {
    // Production is already on its local DeviceCoordinator; no legacy Preview/VPC preflight path remains.
    const coordinator = find("DEVICE_COORDINATOR", "durable_object_namespace");
    invariant(coordinator?.class_name === "DeviceCoordinator" &&
      typeof coordinator.namespace_id === "string" && coordinator.namespace_id.length > 0 &&
      !coordinator.script_name,
      "Production must use its own local DeviceCoordinator namespace");
    // These exact retired names remain negative guards, not supported bindings or modes.
    invariant(!bindings.some(x => x.name === "V2_OWNER" ||
      x.name === "REMOTE_CONTROL_V2_ONLY" || x.name === "REMOTE_CONTROL_V2_PREVIEW_ONLY"),
      "Production must not retain a legacy coordinator binding or retired runtime switches");
    invariant(!bindings.some(x => x.type === "vpc_service" ||
      x.name === "REMOTE_CONTROL_DEVICE"), "Production VPC binding must be absent");
    // Existing production has no Session RPC binding. Permit that only
    // during preflight; the post-deploy inventory must prove the exact private
    // Workflow WorkerEntrypoint and reject wrong or duplicate destinations.
    const sessionRpc=bindings.filter(x=>x.name==="WORKFLOW_SESSION_AUTHORIZATION");
    invariant((options.mode==="preflight" && sessionRpc.length===0) ||
      (sessionRpc.length===1 && sessionRpc[0].type==="service" &&
       sessionRpc[0].service==="workflow-mcp-worker" &&
       sessionRpc[0].entrypoint==="SessionAuthorization"),
      "Remote Control Session Authorization Service Binding missing or drifted");
    // Readback must prove Wrangler deployed the origin derived from the
    // reviewed Custom Domain, not a stale or attacker-controlled Host value.
    if (options.mode === "readback") {
      const route = options.sourceConfig?.routes;
      invariant(Array.isArray(route) && route.length === 1 &&
        route[0]?.custom_domain === true &&
        find("REMOTE_CONTROL_INSTALL_ORIGIN", "plain_text")?.text ===
          "https://" + route[0].pattern,
        "Remote Control installer origin binding differs from Custom Domain");
      const clerkIdentity=options.expectedRcaClerkIdentity;
      invariant(clerkIdentity && ["CLERK_PUBLISHABLE_KEY","CLERK_OWNER_USER_ID"].every(name=>
        typeof clerkIdentity[name]==="string" && find(name,"plain_text")?.text===clerkIdentity[name]),
        "Remote Control shared Clerk public identity binding differs from release source");
      invariant(!bindings.some(x => x.name?.startsWith("BROWSER_APPROVAL_")),
        "Retired Remote Control approval bindings must be removed");
    }
  }
  const allowed = new Set(worker === "workflow-mcp-worker"
    ? (options.mode === "preflight" ? ["DB", "WORKFLOW", "WORKFLOW_LEGACY", "WEIXIN_ACTION_PROVIDER", "BARK_ACTION_PROVIDER", "ACTIONS"] : ["DB", "WORKFLOW", "ACTIONS"]) :
    worker === "ima-mcp-worker"
    ? ["IMA_IMAGE_REFRESH_SHARD"]
    : worker === "database-mcp-worker"
      ? ["RATE_LIMITER", ...(options.mode === "preflight" ? ["SETUP_RATE_LIMITER", "DB"] : []), ...((options.sourceConfig?.hyperdrive ?? []).map(x => x.binding))]
      : worker === "ssh-mcp-worker" ? (options.mode === "preflight" ? ["EDGE_SSH_BROKER", "EDGE_SSH_DB", "SSH_OPERATIONS"] : ["EDGE_SSH_DB", "SSH_OPERATIONS"])
      : worker === "remote-control-mcp-worker"
        ? ["DEVICE_COORDINATOR", "WORKFLOW_SESSION_AUTHORIZATION"] : []);
  if (worker === "workflow-mcp-worker" && options.mode === "readback") {
    invariant(bindings.filter(x=>x.name === "ACTIONS").length === 1 &&
      find("ACTIONS", "service")?.service === "cloudflare-actions" &&
      find("ACTIONS", "service")?.entrypoint === "ActionsEntrypoint",
      "Workflow unified Actions Service Binding missing or drifted after release");
  }
  for (const item of bindings) {
    if (!["plain_text", "secret_text"].includes(item.type)) {
      // Source manifest controls the new bindings; a production preflight may
      // still observe bindings that this release is about to remove.
      // Readback strictly verifies that no extra resource binding survives.
      if (!(worker === "workflow-mcp-worker" && options.mode === "preflight" && item.type === "service") &&
          !(worker === "database-mcp-worker" && options.mode === "preflight" && item.type === "hyperdrive"))
        invariant(allowed.has(item.name), "Unexpected production resource binding: " + item.name);
    }
  }
  if (options.mode === "readback" && ["database-mcp-worker", "ssh-mcp-worker", "workflow-mcp-worker"].includes(worker)) {
    const allowedSecrets = new Set([...REQUIRED_SECRETS[worker],
      ...(worker === "database-mcp-worker" ? references.secrets : []),
      ...(worker === "workflow-mcp-worker" ? (options.preservedRetiredSecrets??[])
        .filter(name=>RETIRED_WORKFLOW_SECRETS.includes(name)) : [])]);
    invariant(secrets.every(b => allowedSecrets.has(b.name) && !!find(b.name, "secret_text")) &&
      bindings.filter(b => b.type === "secret_text").every(b => allowedSecrets.has(b.name)),
      "Unexpected runtime Secret name or type after publication");

  }
  return true;
}

// Fail closed before any production Worker deployment.
export function verifyWorkflowReleaseConfig(conf) {
  invariant(conf?.name === "workflow-mcp-worker" && conf.main === "src/index.ts",
    "Workflow source identity drift");
  invariant(conf.keep_vars === false && conf.workers_dev === false &&
    conf.preview_urls === false && conf.routes?.length === 1 &&
    conf.routes[0]?.pattern === "workflow.lirtual.dpdns.org" &&
    conf.routes[0]?.custom_domain === true, "Workflow reviewed public route drift");
  invariant(conf.observability?.enabled === true &&
    conf.observability?.logs?.invocation_logs === true, "Workflow Invocation Logs drift");
  invariant(conf.d1_databases?.length === 1 &&
    conf.d1_databases[0]?.binding === "DB" &&
    conf.d1_databases[0]?.database_name === "workflow-mcp-db" &&
    conf.d1_databases[0]?.database_id === "a4a477cd-6339-478c-ab7c-f7d87bb0d772" &&
    conf.d1_databases[0]?.migrations_dir === "migrations", "Workflow approved production D1 drift");
  invariant(conf.workflows?.length === 1 &&
    conf.workflows[0]?.binding === "WORKFLOW" &&
    conf.workflows[0]?.name === "workflow-mcp-orchestrator" &&
    conf.workflows[0]?.class_name === "WorkflowOrchestrator",
    "Workflow binding drift");
  invariant(conf.services?.length === 1 &&
    conf.services[0]?.binding === "ACTIONS" &&
    conf.services[0]?.service === "cloudflare-actions" &&
    conf.services[0]?.entrypoint === "ActionsEntrypoint" &&
    Object.keys(conf.services[0]).sort().join(",")==="binding,entrypoint,service",
    "Workflow reviewed Cloudflare Service Bindings drift");
  invariant(JSON.stringify(conf.secrets?.required) === JSON.stringify(["MCP_ACCESS_TOKEN", "WORKFLOW_MCP_PORTAL_CLIENT_SECRET", "WORKFLOW_GITHUB_DISPATCH_TOKEN"]),
    "Workflow Portal Secret declaration drift");
  invariant(!conf.vars || Object.keys(conf.vars).length===0,
    "Workflow MCP source cannot declare runtime feature flags");
  invariant(!(conf.compatibility_flags || []).includes("global_fetch_strictly_public"),
    "Workflow must never enable or import MCP dynamic-target behavior");
  return true;
}

/** Verify the first #1046 terminal-evidence slice independently of schema or
 * business result. The caller supplies a complete, identity-scoped D1
 * projection and a trusted native observation; this is not a release permit.
 * Additional dependency-specific evidence must be checked before integration
 * into the protected release entry point.
 */
export function verifyWorkflowTerminalEvidence(run,native,evidence) {
  const require=(condition,reason)=>invariant(condition,
    'Workflow terminal evidence blocked for '+String(run?.id??'unknown')+': '+reason);
  require(run?.id && run.instance_id && run.start_state==='started' &&
    ['succeeded','failed','cancelled','indeterminate'].includes(run.outcome),'Run execution unresolved');
  require(native?.instance_id===run.instance_id &&
    ['complete','errored','terminated'].includes(native?.status) &&
    Number.isSafeInteger(native.observed_at) && native.observed_at>0,'native terminal observation unavailable or mismatched');
  const keys=['steps','attempts','sessions','callbacks','children','invocations','mcpFences',
    'githubCancellations','cloudflareCancellations','childCancellations','gates','approvals','waits'];
  require(keys.every(key=>Array.isArray(evidence?.[key])),'incomplete D1 projection');
  for(const key of keys.filter(k=>k!=='children'&&k!=='childCancellations'))
    require(evidence[key].every(row=>row.run_id===run.id),key+' identity mismatch');
  if(native.no_dispatch_step_id){
    // The historical failed MCP invocation was independently proven never
    // dispatched. Its stale running Step is not physical activity.
    require(native.status==='errored'&&run.outcome==='indeterminate'&&
      run.error_code==='execution_interrupted'&&native.historical_source&&
      evidence.steps.length===1&&evidence.steps[0].step_id===native.no_dispatch_step_id&&
      evidence.steps[0].status==='running'&&evidence.steps[0].error_code===null&&
      keys.filter(key=>key!=='steps').every(key=>evidence[key].length===0),
      'no-dispatch Step identity or related execution unresolved');
  }else{
    require(evidence.steps.every(step=>['succeeded','failed','skipped','cancelled','indeterminate'].includes(step.status)||
      (step.step_id.startsWith('__saga_')&&step.status==='requested')),
      'Step execution unresolved');
  }
  for(const step of evidence.steps.filter(s=>s.status==='cancelled'))
    require(run.outcome==='cancelled'&&run.error_code===step.error_code&&
      ['approval_cancel_requested','event_wait_cancel_requested'].includes(step.error_code),
      'cancelled Step '+step.step_id+' lacks its authoritative cancellation result');
  const positive=n=>Number.isSafeInteger(n)&&n>0;
  const facts=native.github_attempts??[];
  require(Array.isArray(facts)&&facts.every(f=>f&&typeof f.attempt_id==='string')&&
    new Set(facts.map(f=>f.attempt_id)).size===facts.length,'GitHub physical facts malformed');
  const usedFacts=new Set();
  for(const attempt of evidence.attempts){
    require(evidence.steps.some(step=>step.step_id===attempt.step_id),'Attempt Step identity mismatch');
    if(attempt.state==='rejected'){
      require(attempt.candidate_run_id===null&&attempt.candidate_run_attempt===null&&
        attempt.owner_run_id===null&&attempt.owner_run_attempt===null,'rejected Attempt has a physical identity');
      continue;
    }
    const fact=facts.find(f=>f.attempt_id===attempt.attempt_id);
    if(fact){
      const owned=attempt.owner_run_id===attempt.candidate_run_id&&attempt.owner_run_attempt===attempt.candidate_run_attempt;
      const unowned=attempt.owner_run_id===null&&attempt.owner_run_attempt===null;
      const outcome=fact.conclusion==='success'?'succeeded':fact.conclusion==='cancelled'?'cancelled':'failed';
      const currentAction=evidence.plan?.id===run.version_id?
        resolvePersistedGitHubAction(evidence.plan.plan,attempt):null;
      const historicalArtifact=native.historical_source&&attempt.state==='claimed'&&
        fact.conclusion==='success'&&evidence.callbacks.some(c=>c.attempt_id===attempt.attempt_id&&
          c.step_id===attempt.step_id&&c.outcome==='succeeded'&&c.notification_delivered===1);
      require(at