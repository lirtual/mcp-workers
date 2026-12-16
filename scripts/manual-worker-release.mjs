import {CONFIGURATION_R2,CONFIGURATION_SECRET,CONFIGURATION_RECIPIENT,legacyWorkflowConfigurationBindingGroup,verifyConfigurationWorkerBindings} from './configuration-worker-binding-contract.mjs';
import {validSessionDomain} from '../apps/workflow-mcp-worker/src/session-entry.ts';
import {workflowBusinessSecretName} from './bootstrap-worker-secrets.mjs';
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
import { releaseClerkIdentity, releaseGatewayClerkIdentity, gatewayOriginFromConfig } from "./worker-release-variables.mjs";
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

const WORKERS = new Set(["configuration-worker", "mcp-gateway-worker", "raindrop-mcp-worker", "database-mcp-worker", "ssh-mcp-worker", "transcript-mcp-worker", "remote-control-mcp-worker", "github-actions-mcp-worker", "workflow-mcp-worker"]);

export const REQUIRED_SECRETS = {
  "configuration-worker": ["CONFIGURATION_AGE_IDENTITY"],
  "mcp-gateway-worker": ["CLERK_SECRET_KEY", "CF_ACCESS_CLIENT_SECRET"],
  "raindrop-mcp-worker": ["MCP_ACCESS_TOKEN", "RAINDROP_ACCESS_TOKEN"],
  "database-mcp-worker": ["MCP_ACCESS_TOKEN"],
  "ssh-mcp-worker": ["MCP_ACCESS_TOKEN", "SSH_ENCRYPTION_KEY"],
  "transcript-mcp-worker": ["MCP_ACCESS_TOKEN"],
  "remote-control-mcp-worker": ["MCP_ACCESS_TOKEN"],
  "github-actions-mcp-worker": ["MCP_ACCESS_TOKEN", "ACTIONS_GITHUB_DISPATCH_TOKENS"],
  "workflow-mcp-worker": ["MCP_ACCESS_TOKEN", "WORKFLOW_MCP_PORTAL_CLIENT_SECRET", "WORKFLOW_GITHUB_DISPATCH_TOKEN", "TUNNEL_API_TOKEN"],
};
// Retired binding names remain only for preflight type checks; values are source-owned.
const DATABASE_LIMIT_BINDINGS = Object.freeze({
  MAX_ROWS: ["DATABASE_MAX_ROWS", 5000],
  MAX_RESULT_BYTES: ["DATABASE_MAX_RESULT_BYTES", 8388608],
  MAX_SCHEMA_BYTES: ["DATABASE_MAX_SCHEMA_BYTES", 4194304],
  QUERY_TIMEOUT_MS: ["DATABASE_QUERY_TIMEOUT_MS", 60000],
  MAX_WRITE_AFFECTED_ROWS: ["DATABASE_MAX_WRITE_AFFECTED_ROWS", 100],
});

function validDatabaseLimit(value, max) {
  return typeof value === "string" && /^[1-9][0-9]*$/.test(value) &&
    Number.isSafeInteger(Number(value)) && Number(value) <= max;
}

// Database limits are source-owned Wrangler values, not Repository overrides.
export function expectedDatabaseLimits(sourceConfig) {
  return Object.fromEntries(Object.values(DATABASE_LIMIT_BINDINGS).map(([name, max]) => {
    const raw = String(sourceConfig?.vars?.[name] ?? "");
    invariant(validDatabaseLimit(raw, max), "Invalid Database limit release input: " + name);
    return [name, raw];
  }));
}

const WORKER_ENTRIES = {
  "configuration-worker": "src/index.ts",
  "mcp-gateway-worker": "src/worker.ts",
  "raindrop-mcp-worker": "src/worker.ts",
  "database-mcp-worker": "src/index.ts",
  "ssh-mcp-worker": "src/index.ts",
  "transcript-mcp-worker": "src/index.ts",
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
  if(worker==="configuration-worker")
    return verifyConfigurationWorkerBindings(settings,secrets,options);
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
    if (options.mode === "readback") {
      const clerkIdentity = options.expectedGatewayClerkIdentity;
      invariant(clerkIdentity &&
        ["CLERK_PUBLISHABLE_KEY", "CLERK_OWNER_USER_ID", "CLERK_ISSUER"].every(name =>
          typeof clerkIdentity[name] === "string" &&
          find(name, "plain_text")?.text === clerkIdentity[name]),
        "Gateway shared Clerk identity differs from release source");
    }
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
  if (options.mode === "readback" && ["workflow-mcp-worker","remote-control-mcp-worker"].includes(worker)) {
    const domain=find("SESSION_DOMAIN","plain_text")?.text;
    invariant(validSessionDomain(domain) &&
      (options.expectedSessionDomain===undefined || domain===options.expectedSessionDomain),
      "Session domain binding missing or differs from release source");
    if(worker==="workflow-mcp-worker"){
      const account=find("CLOUDFLARE_ACCOUNT_ID","plain_text")?.text;
      invariant(typeof account==="string" && /^[a-f0-9]{32}$/.test(account) &&
        (options.expectedCloudflareAccount===undefined || account===options.expectedCloudflareAccount),
        "Cloudflare account binding missing or differs from release source");
    }
  }
  if (worker === "workflow-mcp-worker") {
    if(options.mode==='readback')
      invariant(!legacyWorkflowConfigurationBindingGroup(bindings),
        'Workflow legacy Configuration storage bindings remain after release');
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
    if (typeof options.expectedWorkflowOwnerId === "string") {
      const owner=find("CLERK_OWNER_USER_ID","plain_text");
      invariant(!bindings.some(b=>b.name==="CLERK_OWNER_USER_ID"&&b.type!=="plain_text") &&
        (options.mode==="preflight" || owner?.text===options.expectedWorkflowOwnerId),
        "Workflow Clerk Owner identity differs from staged GitHub value");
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
      const expectsConfigurationRpc=options.sourceConfig?.services?.some(x=>x.binding==='CONFIGURATION')??false;
      invariant(bindings.filter(x=>x.type==='service').length===(expectsConfigurationRpc?3:2) &&
        bindings.filter(x=>x.name==='ACTIONS'&&x.type==='service'&&
          x.service==='cloudflare-actions'&&x.entrypoint==='ActionsEntrypoint').length===1 &&
        bindings.filter(x=>x.name==='REMOTE_CONTROL_OWNER'&&x.type==='service'&&
          x.service==='remote-control-mcp-worker'&&x.entrypoint==='WorkflowOwnerControl').length===1,
        "Workflow reviewed ACTIONS Service Binding drift");
      if(expectsConfigurationRpc)invariant(bindings.filter(x=>x.name==="CONFIGURATION"&&x.type==="service"&&x.service==="configuration-worker"&&x.entrypoint==="ConfigurationEntrypoint"&&(x.environment===undefined||x.environment==="production")).length===1,
        "Workflow Configuration Service Binding missing or drifted");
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
      for (const name of ['DATABASE_SETUP_HOST','ACCESS_TEAM_DOMAIN','OWNER_EMAIL','DATABASE_ACCESS_AUD','ACCESS_AUD','DATABASE_CONFIG',...Object.keys(DATABASE_LIMIT_BINDINGS)])
        invariant(!find(name,'plain_text'),'Database old unprefixed or retired Variable remains: '+name);
    }
    const limiter = find("RATE_LIMITER", "ratelimit");
    invariant(limiter && String(limiter.namespace_id) === "1001" &&
      Number(limiter.simple?.limit) === 120 && Number(limiter.simple?.period) === 60,
      "Database RATE_LIMITER binding/policy drift");
  }
  if (worker === "database-mcp-worker" && options.expectedDatabaseLimits) {
    for (const [legacy, [currentName, max]] of Object.entries(DATABASE_LIMIT_BINDINGS)) {
      const expected = options.expectedDatabaseLimits[currentName];
      invariant(validDatabaseLimit(expected, max), "Database limit release input missing: " + currentName);
      for (const name of [legacy, currentName]) {
        invariant(!bindings.some(b => b.name === name && b.type !== "plain_text"),
          "Database limit binding type drift: " + name);
      }
      const newBinding = find(currentName, "plain_text");
      const same = binding => validDatabaseLimit(binding.text, max) && Number(binding.text) === Number(expected);
      if (options.mode === "readback") {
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
    ? (options.mode === "preflight" ? ["DB", "WORKFLOW", "WORKFLOW_LEGACY", "WEIXIN_ACTION_PROVIDER", "BARK_ACTION_PROVIDER", "ACTIONS", "REMOTE_CONTROL_OWNER", "CONFIGURATION", CONFIGURATION_R2.name] : ["DB", "WORKFLOW", "ACTIONS", "REMOTE_CONTROL_OWNER", "CONFIGURATION"]) :
    worker === "configuration-worker" ? [CONFIGURATION_R2.name] :
    worker === "database-mcp-worker"
      ? ["RATE_LIMITER", ...(options.mode === "preflight" ? ["SETUP_RATE_LIMITER", "DB"] : []), ...((options.sourceConfig?.hyperdrive ?? []).map(x => x.binding))]
      : worker === "ssh-mcp-worker" ? (options.mode === "preflight" ? ["EDGE_SSH_BROKER", "EDGE_SSH_DB", "SSH_OPERATIONS"] : ["EDGE_SSH_DB", "SSH_OPERATIONS"])
      : worker === "remote-control-mcp-worker"
        ? ["DEVICE_COORDINATOR", "WORKFLOW_SESSION_AUTHORIZATION"] : []);
  if (worker === "workflow-mcp-worker" && options.mode === "readback") {
    invariant(bindings.filter(x=>x.name === "ACTIONS").length === 1 &&
      find("ACTIONS", "service")?.service === "cloudflare-actions" &&
      find("ACTIONS", "service")?.entrypoint === "ActionsEntrypoint",
      "Workflow unified Actions Service Binding missing or drifted after release");
    invariant(bindings.filter(x=>x.name === "REMOTE_CONTROL_OWNER").length === 1 &&
      find("REMOTE_CONTROL_OWNER", "service")?.service === "remote-control-mcp-worker" &&
      find("REMOTE_CONTROL_OWNER", "service")?.entrypoint === "WorkflowOwnerControl",
      "Workflow Owner control Service Binding missing or drifted after release");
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
      ...(worker === "database-mcp-worker" ? references.secrets : [])]);
    const allowedSecret=name=>allowedSecrets.has(name)||
      (worker==='workflow-mcp-worker'&&workflowBusinessSecretName(name));
    invariant(secrets.every(b => allowedSecret(b.name) && !!find(b.name, "secret_text")) &&
      bindings.filter(b => b.type === "secret_text").every(b => allowedSecret(b.name)) &&
      (worker!=='workflow-mcp-worker'||bindings.every(b=>!workflowBusinessSecretName(b.name)||b.type==='secret_text')),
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
  invariant(conf.services?.length === 3 &&
    conf.services.some(x=>x?.binding === "CONFIGURATION" && x?.service === "configuration-worker" &&
      x?.entrypoint === "ConfigurationEntrypoint" && Object.keys(x).sort().join(",")==="binding,entrypoint,service") &&
    conf.services.some(x=>x?.binding === "ACTIONS" && x?.service === "cloudflare-actions" &&
      x?.entrypoint === "ActionsEntrypoint" && Object.keys(x).sort().join(",")==="binding,entrypoint,service") &&
    conf.services.some(x=>x?.binding === "REMOTE_CONTROL_OWNER" && x?.service === "remote-control-mcp-worker" &&
      x?.entrypoint === "WorkflowOwnerControl" && Object.keys(x).sort().join(",")==="binding,entrypoint,service"),
    "Workflow reviewed Cloudflare Service Bindings drift");
  invariant(JSON.stringify(conf.secrets?.required) === JSON.stringify(["MCP_ACCESS_TOKEN", "WORKFLOW_MCP_PORTAL_CLIENT_SECRET", "WORKFLOW_GITHUB_DISPATCH_TOKEN", "TUNNEL_API_TOKEN"]),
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
      require(attempt.capability_id==='github.action'&&
        fact.repository_id===attempt.repository_id&&positive(fact.run_id)&&positive(fact.run_attempt)&&
        fact.run_id===attempt.candidate_run_id&&fact.run_attempt===attempt.candidate_run_attempt&&
        (attempt.state==='claimed'?owned:attempt.state==='confirmed'?unowned&&outcome!=='succeeded':
          attempt.state===outcome&&(owned||outcome!=='succeeded'&&unowned))&&
        typeof fact.workflow_ref==='string'&&fact.workflow_ref===attempt.workflow_ref&&
        fact.workflow_ref.endsWith('@'+attempt.ref)&&/^[0-9a-f]{40}$/.test(fact.head_sha)&&
        (attempt.resolved_sha===null||fact.head_sha===attempt.resolved_sha)&&
        ['success','failure','cancelled','timed_out'].includes(fact.conclusion)&&positive(fact.observed_at)&&
        !evidence.sessions.some(s=>s.step_id===attempt.step_id)&&
        (historicalArtifact||currentAction?.type==='task'&&currentAction.commitSha===fact.head_sha),
        'Task Attempt '+attempt.attempt_id+' physical proof or related identity unresolved');
      usedFacts.add(fact.attempt_id);
      continue;
    }
    require(['succeeded','failed','cancelled'].includes(attempt.state)&&
      positive(attempt.candidate_run_id)&&positive(attempt.candidate_run_attempt)&&
      ((attempt.owner_run_id===attempt.candidate_run_id&&attempt.owner_run_attempt===attempt.candidate_run_attempt)||
        (attempt.state!=='succeeded'&&attempt.owner_run_id===null&&attempt.owner_run_attempt===null)),
      'Attempt '+attempt.attempt_id+' physical termination or identity unresolved');
  }
  require(facts.length===usedFacts.size,'GitHub physical proof has no matching Attempt');
  for(const session of evidence.sessions){
    // The runtime releases rejected dispatches and reservations never dispatched
    // as well as physically terminated Sessions. All existing Attempts were
    // independently checked above; rejected means no physical identity.
    const attempts=evidence.attempts.filter(a=>a.step_id===session.step_id);
    require(session.state==='terminated'&&
      attempts.every(a=>a.capability_id==='github.action')&&
      (attempts.length>0||evidence.steps.some(s=>s.step_id===session.step_id)),
      'Session '+session.step_id+' physical termination unresolved');
  }
  require(evidence.callbacks.every(c=>c.notification_delivered===1&&
    evidence.attempts.some(a=>a.attempt_id===c.attempt_id&&a.step_id===c.step_id&&a.state!=='rejected')),'callback unresolved');
  // Cancellation records are durable one-shot intents, not physical evidence.
  // The matching terminal Attempt (and Session if present) was checked above.
  for(const cancellation of evidence.githubCancellations)
    require(evidence.attempts.some(a=>a.attempt_id===cancellation.attempt_id&&
      a.step_id===cancellation.step_id&&a.capability_id==='github.action'&&
      (['succeeded','failed','cancelled'].includes(a.state)||usedFacts.has(a.attempt_id))),
      'GitHub cancellation '+cancellation.step_id+' physical termination unresolved');
  if(native.retired_invocation){
    const fact=native.retired_invocation, invocation=evidence.invocations[0];
    require(native.historical_source&&evidence.invocations.length===1&&
      typeof fact.invocation_id==='string'&&fact.invocation_id===invocation.invocation_id&&
      typeof fact.deployment_id==='string'&&fact.deployment_id===invocation.deployment_id&&
      positive(fact.retirement_release_id)&&positive(fact.observed_at)&&
      evidence.steps.some(step=>step.step_id===invocation.step_id&&step.status==='indeterminate')&&
      (invocation.source_attempt_id===invocation.invocation_id||
       evidence.attempts.some(a=>a.attempt_id===invocation.source_attempt_id&&
         ['succeeded','failed','cancelled'].includes(a.state))),
      'retired invocation identity or execution proof unresolved');
  }
  const plannedStep=id=>{
    const plan=evidence.plan?.plan;
    require(evidence.plan?.id===run.version_id&&Array.isArray(plan?.steps),'immutable Plan unavailable or mismatched');
    const step=plan.steps.find(s=>s.id===id);
    require(step,'related Plan Step '+id+' missing');
    return step;
  };
  const receipt=id=>evidence.steps.find(s=>s.step_id===id);
  // A completed Bark notification can reference a closed GitHub Session,
  // completed Download Task, or the preceding Provider receipt. Bind that
  // reference to the actual immutable Plan and persisted source identity.
  const sourceMatches=(invocation,step)=>{
    const plan=evidence.plan.plan;
    const input=step.with.input;
    const sessionId=input?.session_step_id,downloadId=input?.download_step_id;
    if(step.with.provider==='bark'&&step.with.action==='bark.send_notification'){
      if(sessionId!==undefined&&downloadId!==undefined)return false;
      const sourceId=sessionId??downloadId;
      if(sourceId!==undefined){
        if(typeof sourceId!=='string'||!step.needs?.includes(sourceId)||receipt(sourceId)?.status!=='succeeded')return false;
        const source=plannedStep(sourceId);
        const download=downloadId!==undefined;
        const actual=download?source.with?.template:source;
        const pinned=actual?.with?.action;
        if(download?(source.uses!=='flow.foreach'||source.with.max_items!==1||actual?.uses!=='github.run'||
          pinned?.type!=='task'||pinned.workflowPath!=='.github/workflows/download.yml'):
          (source.uses!=='github.run'||pinned?.type!=='session'))return false;
        const actualId=download?sourceId+'_0_'+actual.id:sourceId;
        const attempt=evidence.attempts.find(a=>a.attempt_id===invocation.source_attempt_id);
        return attempt?.step_id===actualId&&attempt.capability_id==='github.action'&&
          positive(attempt.owner_run_id)&&positive(attempt.owner_run_attempt)&&
          attempt.owner_run_id===attempt.candidate_run_id&&attempt.owner_run_attempt===attempt.candidate_run_attempt&&
          attempt.repository===pinned.repository&&String(attempt.repository_id)===String(pinned.repositoryId)&&
          attempt.workflow_ref===pinned.repository+'/'+pinned.workflowPath+'@'+pinned.ref&&attempt.ref===pinned.ref&&
          receipt(actualId)?.status==='succeeded'&&
          (download?attempt.state==='succeeded':evidence.sessions.some(s=>s.step_id===actualId&&s.state==='terminated'));
      }
      if(isHistoricalDubEnvshareBarkPair(plan.steps)&&plan.steps[1].id===step.id){
        const source=plan.steps[0];
        return receipt(source.id)?.status==='succeeded'&&evidence.invocations.some(i=>
          i.step_id===source.id&&i.invocation_id===invocation.source_attempt_id&&
          i.contract_digest===source.with.contract_digest);
      }
    }
    return invocation.source_attempt_id===invocation.invocation_id;
  };
  if(!native.retired_invocation)for(const invocation of evidence.invocations){
    const step=plannedStep(invocation.step_id),plan=evidence.plan.plan;
    const result=receipt(invocation.step_id);
    const rejection={bark:'bark_rejected',dub:'dub_rejected',envshare:'envshare_rejected',litterbox:'litterbox_rejected'}[step.with?.provider];
    // Persisted success, or a failed Step written after a matched rejected
    // response, proves that the synchronous call ended. Lost responses do not.
    const rejected=result?.status==='failed'&&
      [rejection,'cloudflare_provider_rejected','selected_file_provider_rejected',
        ].filter(Boolean).includes(result.error_code);
    require(step.uses==='action.run'&&step.with?.executor==='cloudflare'&&
      plan.cloudflare_execution_approved===true&&plan.cloudflare_action_approvals?.some(g=>
        g.executor==='cloudflare'&&g.provider===step.with.provider&&g.action===step.with.action&&g.contract_digest===step.with.contract_digest)&&
      typeof invocation.invocation_id==='string'&&invocation.invocation_id.length>0&&
      typeof invocation.deployment_id==='string'&&invocation.deployment_id.length>0&&
      invocation.binding_generation===0&&/^[a-f0-9]{64}$/.test(invocation.contract_digest)&&
      invocation.contract_digest===step.with.contract_digest&&
      (result?.status==='succeeded'||rejected)&&sourceMatches(invocation,step),
      'invocation '+invocation.step_id+' requires related terminal evidence');
  }
  for(const cancellation of evidence.cloudflareCancellations){
    const step=plannedStep(cancellation.step_id);
    require(step.uses==='action.run'&&step.with?.executor==='cloudflare'&&positive(cancellation.created_at)&&
      (evidence.invocations.some(i=>i.step_id===step.id)||
       (run.outcome==='cancelled'&&run.error_code==='cloudflare_action_cancel_requested'&&
        (!receipt(step.id)||['cancelled','skipped','failed'].includes(receipt(step.id).status)))),
      'Cloudflare cancellation '+step.id+' physical termination unresolved');
  }
  for(const fence of evidence.mcpFences){
    const step=plannedStep(fence.step_id),result=receipt(fence.step_id);
    const plan=evidence.plan.plan;
    // Old HTTP grant generations are historical receipt attribution only.
    // New Owner-published HTTP calls reserve generation 0; no live HTTP Connection.
    const generation=step.uses==='mcp.call'?(plan.mcp_connection_generation??0):
      step.uses==='http.request'?(plan.http_connection_generation??0):null;
    require(Number.isSafeInteger(generation)&&generation>=0&&fence.generation===generation&&
      (result?.status==='succeeded'||(step.uses==='http.request'&&
        ['GET','HEAD'].includes(step.with?.method)&&result?.status==='failed'&&
        ['http_response_error','http_redirect_rejected'].includes(result.error_code))),
      'external call '+fence.step_id+' requires related terminal evidence');
  }
  for(const gate of evidence.gates){
    const step=plannedStep(gate.step_id),result=receipt(gate.step_id);
    const approval=evidence.approvals.find(a=>a.step_id===gate.step_id);
    require(step.uses==='github.run'&&step.approval?.required===true&&
      gate.version_id===run.version_id&&positive(gate.deadline_at)&&
      (approval?.decision==='approved'?positive(approval.consumed_at)&&
        ['succeeded','failed','cancelled'].includes(result?.status):
        result?.status==='failed'&&['approval_denied','approval_timeout'].includes(result.error_code)),
      'runtime approval '+gate.step_id+' unresolved');
  }
  for(const approval of evidence.approvals)
    require(approval.version_id===run.version_id&&
      evidence.gates.some(g=>g.step_id===approval.step_id&&g.version_id===approval.version_id)&&
      ['approved','denied'].includes(approval.decision),'runtime approval identity mismatch');
  for(const wait of evidence.waits)
    require(plannedStep(wait.step_id).uses==='flow.wait_event'&&
      receipt(wait.step_id)?.status==='succeeded','event wait '+wait.step_id+' unresolved');
  for(const step of evidence.steps.filter(s=>s.step_id.startsWith('__saga_'))){
    const source=step.step_id.slice('__saga_'.length);
    const planned=plannedStep(source),plan=evidence.plan.plan;
    require(plan.saga_compensation_approved===true&&
      plan.saga?.on?.includes(run.outcome==='cancelled'?'cancel':'failure')&&
      ['failed','cancelled','indeterminate'].includes(run.outcome)&&
      planned.uses==='github.run'&&planned.with?.action?.type==='session'&&
      planned.compensate?.kind==='github.session.cancel'&&receipt(source)?.status==='succeeded'&&
      evidence.sessions.some(s=>s.step_id===source&&s.state==='terminated')&&
      evidence.attempts.some(a=>a.step_id===source&&a.capability_id==='github.action'&&
        ['succeeded','failed','cancelled'].includes(a.state)),
      'Saga '+source+' physical compensation unresolved');
  }
  // Child Plans cannot recursively create another child. Verify the exact
  // child lineage and its own evidence, not the parent's dispatch ACK.
  for(const child of evidence.children){
    const row=child?.run;
    require(row?.id&&row.id!==run.id&&row.parent_run_id===run.id&&
      row.instance_id===row.id&&row.parent_step_id&&
      Array.isArray(child.evidence?.children)&&child.evidence.children.length===0,
      'child lineage unresolved');
    const step=plannedStep(row.parent_step_id);
    require(step.uses==='flow.child'&&step.with?.workflow_id===row.workflow_id&&
      step.with?.version_id===row.version_id&&receipt(step.id),'child Plan identity mismatch');
    require(evidence.children.filter(c=>c.run?.parent_step_id===step.id).length===1,'duplicate child lineage');
    // These exact D1 states are themselves authoritative: reservation
    // abandoned before the dispatch CAS, or a confirmed native terminate.
    const beforeStart=row.start_state==='cancelled_before_start'&&row.outcome==='cancelled'&&
      row.error_code==='cancelled_before_start'&&step.with?.mode!=='detached';
    const detachedAbandoned=row.start_state==='reserved'&&row.outcome==='failed'&&
      row.error_code==='detached_parent_not_active'&&step.with?.mode==='detached';
    if(beforeStart||detachedAbandoned){
      require(child.native===null&&keys.every(k=>Array.isArray(child.evidence[k])&&child.evidence[k].length===0)&&
        !evidence.childCancellations.some(c=>c.child_run_id===row.id),
        'child pre-dispatch closure conflicts with related evidence');
    }else if(row.start_state==='cancelled'){
      require(row.outcome==='cancelled'&&positive(row.updated_at)&&
        evidence.childCancellations.some(c=>c.child_run_id===row.id&&c.parent_step_id===step.id),
        'child confirmed termination identity unavailable');
      // child-cancel.ts writes this state only after native status=terminated.
      // Keep the actual closure and related receipt checks; no new API read.
      require(!child.native||(child.native.instance_id===row.instance_id&&child.native.status==='terminated'),
        'child native termination conflicts with D1');
      verifyWorkflowTerminalEvidence({...row,start_state:'started'},
        child.native??{instance_id:row.instance_id,status:'terminated',observed_at:row.updated_at},child.evidence);
    }else verifyWorkflowTerminalEvidence(row,child.native,child.evidence);
  }
  for(const cancellation of evidence.childCancellations)
    require(cancellation.parent_run_id===run.id&&evidence.children.some(c=>
      c.run.id===cancellation.child_run_id&&c.run.parent_step_id===cancellation.parent_step_id),
      'child cancellation physical termination unresolved');
  return {instance_id:run.instance_id,status:native.status,observed_at:native.observed_at,
    ...(native.historical_source?{historical_source:native.historical_source}:{}),
    ...(facts.length?{github_attempts:facts}:{}),
    ...(native.no_dispatch_step_id?{no_dispatch_step_id:native.no_dispatch_step_id}:{}),
    ...(native.retired_invocation?{retired_invocation:native.retired_invocation}:{})};
}

// Read the complete related execution from one D1 statement. Only identity,
// lifecycle facts and the immutable Plan are projected; result payloads, Run inputs, signed
// claims and session URLs never enter this release verifier.
const terminalProjectionTables={
 steps:['run_steps','run_id,step_id,status,error_code'],
 attempts:['step_attempts','run_id,step_id,attempt_id,capability_id,state,repository,repository_id,workflow_ref,ref,resolved_sha,candidate_run_id,candidate_run_attempt,owner_run_id,owner_run_attempt'],
 sessions:['session_executions','run_id,step_id,state'],
 invocations:['cloudflare_action_invocations','run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,contract_digest,deployment_id,created_at'],
 mcpFences:['mcp_dispatch_fences','run_id,step_id,generation'],
 githubCancellations:['github_action_cancellations','run_id,step_id,attempt_id'],
 cloudflareCancellations:['cloudflare_action_cancellations','run_id,step_id,created_at'],
 gates:['runtime_approval_gates','run_id,step_id,version_id,deadline_at'],
 approvals:['runtime_approvals','run_id,step_id,version_id,decision,created_at,consumed_at'],
 waits:['wait_event_receipts','run_id,step_id,last_sent_at'],
};
const jsonRows=(sql,columns)=>'(SELECT json_group_array(json_object('+
 columns.split(',').map(c=>"'"+c+"',"+c).join(',')+')) FROM ('+sql+'))';
const runProjection='r.id,r.workflow_id,r.version_id,r.instance_id,r.start_state,r.outcome,r.error_code,r.parent_run_id,r.parent_step_id,r.updated_at';
function workflowTerminalProjectionSql(){
 const fields=Object.entries(terminalProjectionTables).map(([key,[table,columns]])=>
   jsonRows('SELECT '+columns+' FROM '+table+' WHERE run_id=r.id',columns)+' AS '+key);
 fields.push(jsonRows('SELECT a.run_id,a.step_id,c.attempt_id,c.outcome,c.notification_delivered FROM callback_receipts c JOIN step_attempts a ON a.attempt_id=c.attempt_id WHERE a.run_id=r.id','run_id,step_id,attempt_id,outcome,notification_delivered')+' AS callbacks');
 fields.push(jsonRows('SELECT parent_run_id,parent_step_id,child_run_id,termination_attempted_at FROM child_cancellations WHERE parent_run_id=r.id','parent_run_id,parent_step_id,child_run_id,termination_attempted_at')+' AS childCancellations');
 fields.push(jsonRows('SELECT id FROM runs WHERE parent_run_id=r.id','id')+' AS children');
 return 'SELECT '+runProjection+',v.plan AS immutable_plan,r.execution_terminal_proof AS execution_terminal_proof,'+fields.join(',')+
   ' FROM runs r JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id WHERE r.id=?';
}
/** v29 facts are the only supported release contract. A malformed or conflicting
 * persisted fact is never replaced by a guess. */
export async function readWorkflowTerminalEvidence(query,id,{observe,observeRelated,depth=0}){
 invariant(typeof id==='string'&&id.length>0&&depth<=1,'Workflow terminal evidence projection invalid lineage');
 const rows=await query(workflowTerminalProjectionSql(),[id]);
 invariant(Array.isArray(rows)&&rows.length===1&&rows[0]?.id===id,'Workflow terminal evidence projection missing or ambiguous: '+id);
 const row=rows[0],run=Object.fromEntries(runProjection.split(',').map(c=>c.slice(2)).map(c=>[c,row[c]]));
 const parse=(field)=>{
   try{return JSON.parse(row[field]);}catch{throw Error('Workflow terminal evidence projection invalid '+field+' for '+id);}
 };
 const evidence={plan:{id:row.version_id,plan:parse('immutable_plan')}};
 for(const key of [...Object.keys(terminalProjectionTables),'callbacks','childCancellations','children']){
   const value=parse(key);
   invariant(Array.isArray(value),'Workflow terminal evidence projection incomplete '+key+' for '+id);
   evidence[key]=value;
 }
 invariant(depth===0||evidence.children.length===0,'Workflow terminal evidence projection nested child unsupported');
 evidence.children=await Promise.all(evidence.children.map(c=>readWorkflowTerminalEvidence(query,c.id,{observe,observeRelated,depth:depth+1})));
 let native=row.execution_terminal_proof===null?(observe&&run.start_state==='started'?await observe(run,evidence):null):parse('execution_terminal_proof');
 if(native&&observeRelated)native=await observeRelated(run,native,evidence);
 return {run,native,evidence};
}

// The ordinary release inventory is deliberately not a historical business
// proof. Native active instances are checked separately; a Ready Session can
// outlive its successful parent. Unsettled external GitHub Attempts and
// undelivered callbacks still need their exact durable physical proof.
export function currentWorkflowExecutionSql(){
 return `WITH ready AS (
  SELECT a.*,r.instance_id,v.plan AS immutable_plan
  FROM session_executions s
  JOIN runs r ON r.id=s.run_id
  JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
  JOIN run_steps st ON st.run_id=s.run_id AND st.step_id=s.step_id
  JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
  WHERE r.start_state='started' AND r.outcome='succeeded' AND st.status='succeeded'
    AND s.state='ready' AND a.state='claimed' AND a.capability_id='github.action'
    AND a.candidate_run_id>0 AND a.candidate_run_attempt>0
    AND a.owner_run_id=a.candidate_run_id AND a.owner_run_attempt=a.candidate_run_attempt
    AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c WHERE c.attempt_id=a.attempt_id)
    AND NOT EXISTS(SELECT 1 FROM step_attempts x WHERE x.run_id=a.run_id
      AND x.step_id=a.step_id AND x.attempt_id<>a.attempt_id)
 ), pending AS (
  SELECT id AS run_id FROM runs
   WHERE outcome IS NULL OR outcome NOT IN ('succeeded','failed','cancelled','indeterminate')
      OR start_state IS NULL OR start_state NOT IN ('started','cancelled_before_start','cancelled')
  UNION
  SELECT a.run_id FROM step_attempts a
   WHERE (a.state IS NULL OR a.state NOT IN ('rejected','succeeded','failed','cancelled'))
     AND NOT EXISTS(SELECT 1 FROM ready q WHERE q.attempt_id=a.attempt_id)
  UNION
  SELECT s.run_id FROM session_executions s
   WHERE (s.state IS NULL OR s.state<>'terminated')
     AND NOT EXISTS(SELECT 1 FROM ready q WHERE q.run_id=s.run_id AND q.step_id=s.step_id)
  UNION
  SELECT a.run_id FROM callback_receipts c LEFT JOIN step_attempts a ON a.attempt_id=c.attempt_id
   WHERE c.notification_delivered IS NOT 1
 ), candidates AS (
  SELECT DISTINCT coalesce(r.parent_run_id,r.id) AS id
  FROM pending p JOIN runs r ON r.id=p.run_id
 )
 SELECT (SELECT count(*) FROM runs) AS run_count,
   (SELECT count(*) FROM ready) AS ready_sessions,
   (SELECT json_group_array(instance_id) FROM (SELECT DISTINCT instance_id FROM ready ORDER BY instance_id)) AS ready_instances,
   (SELECT json_group_array(json_object('attempt_id',attempt_id,'run_id',run_id,
     'step_id',step_id,'state',state,'capability_id',capability_id,
     'repository',repository,'repository_id',repository_id,'workflow_ref',workflow_ref,
     'ref',ref,'resolved_sha',resolved_sha,'candidate_run_id',candidate_run_id,
     'candidate_run_attempt',candidate_run_attempt,'owner_run_id',owner_run_id,
     'owner_run_attempt',owner_run_attempt,'immutable_plan',immutable_plan)) FROM ready) AS ready_rows,
   (SELECT count(*) FROM pending p LEFT JOIN runs r ON r.id=p.run_id
     WHERE r.id IS NULL OR (r.parent_run_id IS NOT NULL AND NOT EXISTS(
       SELECT 1 FROM runs parent WHERE parent.id=r.parent_run_id AND parent.parent_run_id IS NULL))) AS orphan_count,
   (SELECT count(*) FROM candidates) AS candidate_count,
   (SELECT json_group_array(id) FROM (SELECT id FROM candidates ORDER BY id)) AS candidate_ids`;
}

function strictWorkflowReleaseInventorySql(){
 const ready='SELECT run_id,step_id,attempt_id FROM step_attempts WHERE 0';
 const tables=Object.values(terminalProjectionTables).map(([table])=>table);
 const orphans=tables.map(t=>"SELECT count(*) AS n FROM "+t+" x WHERE NOT EXISTS(SELECT 1 FROM runs r WHERE r.id=x.run_id)")
  .concat([
   "SELECT count(*) AS n FROM callback_receipts c WHERE NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.attempt_id=c.attempt_id)",
   "SELECT count(*) AS n FROM child_cancellations c WHERE NOT EXISTS(SELECT 1 FROM runs r WHERE r.id=c.child_run_id AND r.parent_run_id=c.parent_run_id AND r.parent_step_id=c.parent_step_id)",
   "SELECT count(*) AS n FROM runs r WHERE r.parent_run_id IS NOT NULL AND NOT EXISTS(SELECT 1 FROM runs p WHERE p.id=r.parent_run_id AND p.parent_run_id IS NULL)",
   "SELECT count(*) AS n FROM runs r WHERE NOT EXISTS(SELECT 1 FROM workflow_versions v WHERE v.id=r.version_id AND v.workflow_id=r.workflow_id)"
  ]).map(sql=>'('+sql+')').join(' + ');
 return `WITH ready AS (${ready}), candidates AS (
  SELECT DISTINCT coalesce(r.parent_run_id,r.id) AS id FROM runs r
  WHERE r.outcome IS NULL OR r.outcome NOT IN ('succeeded','failed','cancelled')
    OR r.start_state IS NULL OR r.start_state NOT IN ('started','cancelled_before_start','cancelled')
    OR EXISTS(SELECT 1 FROM run_steps s WHERE s.run_id=r.id AND
      (s.status IS NULL OR s.status NOT IN ('succeeded','failed','skipped','cancelled') OR
       (s.status='cancelled' AND (r.outcome IS NOT 'cancelled' OR r.error_code IS NOT s.error_code
        OR r.error_code IS NULL OR r.error_code NOT IN ('approval_cancel_requested','event_wait_cancel_requested')))))
    OR EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=r.id AND
      (a.state IS NULL OR a.state NOT IN ('rejected','succeeded','failed','cancelled')) AND
      NOT EXISTS(SELECT 1 FROM ready q WHERE q.attempt_id=a.attempt_id))
    OR EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=r.id AND
      (NOT EXISTS(SELECT 1 FROM run_steps st WHERE st.run_id=a.run_id AND st.step_id=a.step_id)
       OR (a.state='rejected' AND (a.candidate_run_id IS NOT NULL OR a.candidate_run_attempt IS NOT NULL
         OR a.owner_run_id IS NOT NULL OR a.owner_run_attempt IS NOT NULL))
       OR (a.state IN ('succeeded','failed','cancelled') AND
         (a.candidate_run_id IS NULL OR a.candidate_run_attempt IS NULL OR a.candidate_run_id<=0 OR a.candidate_run_attempt<=0
          OR NOT ((a.owner_run_id IS a.candidate_run_id AND a.owner_run_attempt IS a.candidate_run_attempt)
            OR (a.state<>'succeeded' AND a.owner_run_id IS NULL AND a.owner_run_attempt IS NULL))))))
    OR EXISTS(SELECT 1 FROM github_action_cancellations c WHERE c.run_id=r.id AND
      NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=c.run_id AND a.step_id=c.step_id
        AND a.attempt_id=c.attempt_id AND a.capability_id='github.action' AND a.state IN ('succeeded','failed','cancelled')))
    OR EXISTS(SELECT 1 FROM session_executions s WHERE s.run_id=r.id AND
      (s.state IS NULL OR s.state<>'terminated') AND
      NOT EXISTS(SELECT 1 FROM ready q WHERE q.run_id=s.run_id AND q.step_id=s.step_id))
    OR EXISTS(SELECT 1 FROM callback_receipts c JOIN step_attempts a ON a.attempt_id=c.attempt_id
      WHERE a.run_id=r.id AND (c.notification_delivered IS NOT 1 OR a.state='rejected'))
    OR EXISTS(SELECT 1 FROM cloudflare_action_invocations i WHERE i.run_id=r.id AND
      (NOT EXISTS(SELECT 1 FROM run_steps st WHERE st.run_id=i.run_id AND st.step_id=i.step_id
        AND (st.status='succeeded' OR (st.status='failed' AND st.error_code IN
          ('bark_rejected','dub_rejected','envshare_rejected','litterbox_rejected','weixin_rejected',
           'cloudflare_provider_rejected','selected_file_provider_rejected')))) OR
       (i.source_attempt_id<>i.invocation_id AND
        NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=i.run_id AND a.attempt_id=i.source_attempt_id) AND
        NOT EXISTS(SELECT 1 FROM cloudflare_action_invocations a WHERE a.run_id=i.run_id AND a.invocation_id=i.source_attempt_id))))
    OR EXISTS(SELECT 1 FROM mcp_dispatch_fences f WHERE f.run_id=r.id AND
      NOT EXISTS(SELECT 1 FROM run_steps st WHERE st.run_id=f.run_id AND st.step_id=f.step_id AND st.status='succeeded'))
    OR EXISTS(SELECT 1 FROM runtime_approval_gates g WHERE g.run_id=r.id AND
      (g.version_id<>r.version_id OR NOT EXISTS(SELECT 1 FROM run_steps st
        WHERE st.run_id=g.run_id AND st.step_id=g.step_id AND st.status IN ('succeeded','failed','cancelled'))))
    OR EXISTS(SELECT 1 FROM runtime_approvals a WHERE a.run_id=r.id AND
      NOT EXISTS(SELECT 1 FROM runtime_approval_gates g WHERE g.run_id=a.run_id AND g.step_id=a.step_id AND g.version_id=a.version_id))
    OR EXISTS(SELECT 1 FROM wait_event_receipts w WHERE w.run_id=r.id AND
      NOT EXISTS(SELECT 1 FROM run_steps st WHERE st.run_id=w.run_id AND st.step_id=w.step_id AND st.status='succeeded'))
    OR EXISTS(SELECT 1 FROM cloudflare_action_cancellations c WHERE c.run_id=r.id AND
      NOT EXISTS(SELECT 1 FROM cloudflare_action_invocations i WHERE i.run_id=c.run_id AND i.step_id=c.step_id)
      AND NOT (r.outcome='cancelled' AND r.error_code='cloudflare_action_cancel_requested'))
 )
 SELECT (SELECT count(*) FROM runs) AS run_count,
   (SELECT count(*) FROM ready) AS ready_sessions,
   (SELECT json_group_array(instance_id) FROM (SELECT DISTINCT r.instance_id FROM ready q JOIN runs r ON r.id=q.run_id ORDER BY r.instance_id)) AS ready_instances,
   (${orphans}) AS orphan_count,
   (SELECT count(*) FROM candidates) AS candidate_count,
   (SELECT json_group_array(id) FROM (SELECT id FROM candidates ORDER BY id)) AS candidate_ids`;
}

// The one-time v22 migration is complete. All release paths require the exact
// current v29 structure; future schema changes need a separately reviewed migration.
async function verifyTerminalReleaseSchema(query){
 const tables=['workflows','workflow_versions','runs','run_steps','callback_receipts','step_attempts',
  'session_executions','github_action_cancellations','child_cancellations','wait_event_receipts',
  'cloudflare_action_invocations','cloudflare_action_cancellations','runtime_approval_gates',
  'runtime_approvals','portal_connection_auth','mcp_dispatch_fences','http_connection_auth',
  'cloudflare_action_gate','drop_claim_receipts','source_poll_state','source_poll_items','source_poll_pending','workflow_failure_notifications'];
 const columns={runs:['native_complete_seen_at','capacity_weight','parent_run_id','parent_step_id','execution_terminal_proof','trigger_context'],
  session_executions:['session_url','fixed_key','rca_duration_minutes','deadline_at'],step_attempts:['resolved_sha'],
  workflows:['deleted_at'],child_cancellations:['termination_attempted_at'],
  source_poll_state:['baseline_complete','lease_token','progress_cursor','pending_progress_cursor','response_etag'],
  workflow_failure_notifications:['id','workflow_id','version_id','run_id','admission_key','outcome','error_code','occurred_at','status','invocation_id','input_digest','deployment_id','contract_digest','receipt_code','updated_at']};
 const checks=[...tables.map(t=>"(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='"+t+"')=1"),
  ...Object.entries(columns).flatMap(([t,cols])=>cols.map(c=>"(SELECT count(*) FROM pragma_table_info('"+t+"') WHERE name='"+c+"')=1")),
  "(SELECT count(*) FROM pragma_table_info('runs') WHERE name='execution_terminal_proof' AND type='TEXT' AND [notnull]=0)=1",
  "(SELECT count(*) FROM pragma_table_info('session_executions') WHERE name='deadline_at' AND type='INTEGER' AND [notnull]=0)=1",
  "(SELECT count(*) FROM sqlite_master WHERE type='table' AND name='session_runtime_data')=0",
  "(SELECT count(*) FROM sqlite_master WHERE type='index' AND name='session_active_fixed_keys')=1",
  "(SELECT count(*) FROM sqlite_master WHERE type='index' AND name='runs_one_awaited_child_per_step')=1",
  "(SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='runs_top_level_capacity_guard')=1",
  "(SELECT count(*) FROM sqlite_master WHERE type='trigger' AND name='enqueue_workflow_failure_notification')=1",
  "(SELECT count(*) FROM sqlite_master WHERE type='index' AND name='failure_notifications_pending')=1"];
 const rows=await query('SELECT ('+checks.join(' AND ')+') AS schema_ok',[]);
 invariant(Array.isArray(rows)&&rows.length===1&&rows[0].schema_ok===1,'Workflow exact v29 schema structure drift');
}

/** D1 half of the release gate. Strict callers additionally prove ingress
 * stopped and native drain; compatible callers retain only exact Ready
 * sessions. This function does not mutate evidence or authorize deployment. */
export async function verifyWorkflowReleaseInventory(query,{mode,sourceFiles,observe,observeRelated}){
 invariant(mode==='strict'||mode==='compatible','Unsupported Workflow release operation');
 const migrations=await query('SELECT name FROM d1_migrations ORDER BY name',[]);
 const selection=selectWorkflowSchemaRelease([{success:true,results:migrations}],sourceFiles);
 invariant(selection.source===29&&selection.applied===29,
   'Workflow release requires exact v29 schema and complete migration inventory');
 const schema=29;
 await verifyTerminalReleaseSchema(query);
 const rows=await query(mode==='strict'?strictWorkflowReleaseInventorySql():currentWorkflowExecutionSql(),[]);
 const row=rows?.[0];
 invariant(Array.isArray(rows)&&rows.length===1&&
   ['run_count','ready_sessions','orphan_count','candidate_count'].every(k=>Number.isSafeInteger(row?.[k])&&row[k]>=0)&&
   row.orphan_count===0,'Workflow terminal evidence inventory incomplete or orphaned');
 let ids;
 try{ids=JSON.parse(row.candidate_ids);}catch{throw Error('Workflow terminal evidence candidate inventory malformed');}
 invariant(Array.isArray(ids)&&ids.length===row.candidate_count&&
   ids.every(id=>typeof id==='string'&&id.length>0)&&new Set(ids).size===ids.length,
   'Workflow terminal evidence candidate inventory incomplete');
 let readyInstances;
 try{readyInstances=JSON.parse(row.ready_instances);}catch{throw Error('Workflow Ready instance inventory malformed');}
 invariant(Array.isArray(readyInstances)&&readyInstances.length<=row.ready_sessions&&
  (row.ready_sessions===0||readyInstances.length>0)&&readyInstances.every(id=>typeof id==='string'&&id.length>0)&&
  new Set(readyInstances).size===readyInstances.length,'Workflow Ready instance inventory incomplete');
 if(mode==='compatible'){
   let rows;
   try{rows=JSON.parse(row.ready_rows);}catch{throw Error('Workflow Ready identity inventory malformed');}
   invariant(Array.isArray(rows)&&rows.length===row.ready_sessions,'Workflow Ready identity inventory incomplete');
   for(const ready of rows){
     let plan;
     try{plan=JSON.parse(ready.immutable_plan);}catch{throw Error('Workflow Ready immutable Plan invalid');}
     invariant(resolvePersistedGitHubAction(plan,ready)?.type==='session',
       'Workflow Ready Session immutable Attempt identity mismatch');
   }
 }
 const proofs=[];
 const collect=(projected,fact)=>{
   if(projected.run.start_state==='started'){
     proofs.push([projected.run.id,fact]);
   }
   for(const child of projected.evidence.children)
     if(child.run.start_state==='started')
       collect(child,verifyWorkflowTerminalEvidence(child.run,child.native,child.evidence));
 };
 for(const id of ids){
   const projected=await readWorkflowTerminalEvidence(query,id,{observe,observeRelated});
   collect(projected,verifyWorkflowTerminalEvidence(projected.run,projected.native,projected.evidence));
 }
 return {schema,run_count:row.run_count,ready_sessions:row.ready_sessions,ready_instances:readyInstances,
   proofs:Object.fromEntries(proofs)};
}



export function parseWranglerVersion(output) {
  const uuid = '([a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12})';
  const patterns = [new RegExp('(?:Current )?Version ID:\\s*' + uuid, 'gi'),
    new RegExp('Success! Created version\\s+' + uuid + '\\s+with\\s+\\d+\\s+secrets?', 'gi')];
  const ids = patterns.flatMap(pattern => [...output.matchAll(pattern)].map(match => match[1].toLowerCase()));
  invariant(ids.length > 0 && ids.every(id => id === ids[0]),
    "Wrangler did not report a unique release Version ID");
  return ids[0];
}

export function activeVersion(deployments) {
  const deployment = deployments?.deployments?.[0];
  const versions = deployment?.versions;
  invariant(Array.isArray(versions) && versions.length === 1 &&
    versions[0]?.percentage === 100 && typeof versions[0]?.version_id === "string",
    "Active Worker version is not an unambiguous 100% release");
  return { deployment_id: deployment.id, version_id: versions[0].version_id };
}

export function verifyPublishedVersion(previous, observed, expected) {
  invariant(typeof expected === "string" &&
    /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(expected),
    "Expected Wrangler version ID missing or malformed");
  invariant(observed.version_id.toLowerCase() === expected.toLowerCase(),
    "Active Worker version does not match the Wrangler-published version");
  if (previous.mode !== "bootstrap") {
    invariant(previous.version_id !== observed.version_id &&
      previous.deployment_id !== observed.deployment_id, "Active Worker version did not change");
  }
  return true;
}

export function readConfiguration(worker, content, reviewedManifest) {
  const conf = JSON.parse(content.replace(/^\s*\/\/.*$/gm, ""));
  if (worker === "configuration-worker") {
    invariant(conf.workers_dev===false && conf.preview_urls===false &&
      JSON.stringify(conf.routes)===JSON.stringify([{pattern:"config.lirtual.dpdns.org",custom_domain:true}]) &&
      JSON.stringify(conf.r2_buckets)===JSON.stringify([{binding:"CONFIGURATION_BUCKET",bucket_name:"mcp-workers-configuration"}]) &&
      JSON.stringify(conf.secrets?.required)===JSON.stringify(["CONFIGURATION_AGE_IDENTITY"]) &&
      !conf.vars && !conf.d1_databases && !conf.services && !conf.workflows && !conf.durable_objects && !conf.triggers,
      "Configuration source ownership boundary drift");
  }
  if (worker === "workflow-mcp-worker") verifyWorkflowReleaseConfig(conf);
  if (worker === "database-mcp-worker") verifyDatabaseCutoverSource(conf, reviewedManifest);
  invariant(conf.name === worker && conf.main === WORKER_ENTRIES[worker],
    "Worker script name or entry differs from selected target");
  invariant(conf.keep_vars === false,
    "GitHub/Wrangler must own all runtime Variables; keep_vars must be false");
  if (worker === "mcp-gateway-worker") {
    invariant(conf.workers_dev === false && conf.preview_urls === false &&
      gatewayOriginFromConfig(conf).startsWith("https://") &&
      JSON.stringify(conf.secrets?.required) === JSON.stringify(["CLERK_SECRET_KEY", "CF_ACCESS_CLIENT_SECRET"]) &&
      !conf.vars && !conf.durable_objects && !conf.d1_databases,
      "Gateway release origin, secrets or resource boundaries drifted");
  }
  if (worker === "ssh-mcp-worker") {
    invariant(conf.observability?.enabled === true &&
      conf.observability?.logs?.invocation_logs === true,
      "SSH observability and invocation logs must stay enabled");
  } else {
    const logs = worker === "remote-control-mcp-worker" ? false : true;
    invariant(conf.observability?.logs?.invocation_logs === logs,
      "Source Invocation Logs setting differs from production");
  }
  invariant(REQUIRED_SECRETS[worker].every((s) => conf.secrets?.required?.includes(s)),
    "Source required Secret names changed unexpectedly");
  if (worker === "database-mcp-worker") {
    invariant(conf.ratelimits?.some((b) => b.name === "RATE_LIMITER" &&
      String(b.namespace_id) === "1001" && Number(b.simple?.limit) === 120 &&
      Number(b.simple?.period) === 60), "Source RATE_LIMITER policy changed");
  }
  if (worker === "ssh-mcp-worker") {
    invariant(conf.workers_dev === true && conf.preview_urls === false, "SSH public route drift");
    invariant(!conf.services?.length, "SSH must not retain EdgeSSH Broker Service Binding");
    invariant(conf.d1_databases?.length === 1 &&
      conf.d1_databases[0]?.binding === "EDGE_SSH_DB" &&
      conf.d1_databases[0]?.database_id === "bd5cfdc5-3db0-4af7-8e95-cbf3d65cfa94",
      "SSH shared EdgeSSH D1 configuration drift");
    invariant(conf.durable_objects?.bindings?.length === 1 &&
      conf.durable_objects.bindings[0].name === "SSH_OPERATIONS" &&
      conf.durable_objects.bindings[0].class_name === "SshOperationsDO" &&
      conf.migrations?.[0]?.tag === "v1" &&
      conf.migrations[0].new_sqlite_classes?.includes("SshOperationsDO"), "SSH SQLite DO migration drift");
    invariant(!conf.vars?.MCP_BROKER_FULL_ACCESS,
      "SSH must be broker-only and read-only by default");
  }
  if (worker === "remote-control-mcp-worker") {
    invariant(JSON.stringify(conf.services)===JSON.stringify([{
      binding:"WORKFLOW_SESSION_AUTHORIZATION",
      service:"workflow-mcp-worker",entrypoint:"SessionAuthorization",
    }]),"Remote Control reviewed Session Service Binding drift");
    invariant(!conf.vars?.REMOTE_CONTROL_V2_ONLY &&
      !conf.vars?.REMOTE_CONTROL_V2_PREVIEW_ONLY &&
      !conf.vpc_services && conf.preview_urls === false,
      "Production must have no runtime mode switch or VPC");
    const bindings = conf.durable_objects?.bindings;
    invariant(Array.isArray(bindings) && bindings.length === 1 &&
      bindings[0]?.name === "DEVICE_COORDINATOR" &&
      bindings[0]?.class_name === "DeviceCoordinator" &&
      !bindings[0]?.script_name &&
      conf.exports?.DeviceCoordinator?.storage === "sqlite",
      "Production must declare a local SQLite DeviceCoordinator");
  }
  return conf;
}

async function cfListRead(path, token) {
  const response = await fetch("https://api.cloudflare.com/client/v4" + path, {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  invariant(response.ok, "Workflow private Fixture route inventory HTTP " + response.status);
  const data = await response.json();
  invariant(data?.success === true && Array.isArray(data.result),
    "Workflow private Fixture route inventory missing");
  invariant((data.result_info?.total_pages ?? 1) <= 1 &&
    (!data.result_info?.total_count || data.result_info.total_count <= data.result.length),
    "Workflow private Fixture route inventory incomplete");
  return data.result;
}

async function cfGet(account, worker, token, endpoint) {
  const url = "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(account) + "/workers/scripts/" + encodeURIComponent(worker) + endpoint;
  const response = await fetch(url, {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  invariant(response.ok, "Cloudflare read-only " + endpoint + " HTTP " + response.status);
  const document = await response.json();
  invariant(document?.success === true && document?.result != null,
    "Cloudflare read-only " + endpoint + " failed");
  return document.result;
}

export async function scriptExists(account, worker, token, transport = fetch) {
  const url = "https://api.cloudflare.com/client/v4/accounts/" +
    encodeURIComponent(account) + "/workers/scripts?per_page=100";
  const response = await transport(url, {
    headers: { Authorization: "Bearer " + token, Accept: "application/json" },
    signal: AbortSignal.timeout(15_000),
  });
  invariant(response.ok, "Cloudflare script inventory HTTP " + response.status);
  const document = await response.json();
  invariant(document?.success === true && Array.isArray(document.result),
    "Cloudflare script inventory unavailable");
  invariant(!document.result_info?.total_count ||
    document.result_info.total_count <= document.result.length, "Cloudflare inventory incomplete");
  return document.result.some((item) => item.id === worker);
}

const EXECUTOR_BINDING_NAMES=new Set([
  "GITHUB_ACTION_APPROVED_REPOSITORIES",
  "WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES",
  "WORKFLOW_GITHUB_ACTION_IDENTITY"
]);
/** Compare the real active Version resources, not mutable Worker Settings
 * (which may reflect a separate undeployed version candidate).
 */
export function verifyWorkflowActiveExecutorBaseline(settingsBindings,activeVersionBindings) {
  const single=rows=>{
    invariant(Array.isArray(rows),"Workflow active executor inventory unavailable");
    const matching=rows.filter(x=>EXECUTOR_BINDING_NAMES.has(x.name));
    invariant(matching.length===1 && matching[0].type==="plain_text" &&
      typeof matching[0].text==="string",
      "Workflow active executor inventory missing or ambiguous");
    return {name:matching[0].name,text:matching[0].text};
  };
  const configured=single(settingsBindings);
  const active=single(activeVersionBindings);
  invariant(configured.name===active.name && configured.text===active.text,
    "Workflow active Version and Settings executor baseline differ");
  return active;
}

// Native Version API: pin resources and code to the exact active version.
const VERSION_METADATA=new Set(['id','number','created_on','startup_time_ms','main_module',
  'annotations','urls','source','author_id','author_email','env','modules','package_dependencies']);
const VERSION_CONFIG=new Set(['bindings','compatibility_date','compatibility_flags','usage_model',
  'limits','placement','cache_options']);
function workflowVersionConfig(version){
  invariant(version?.id&&Array.isArray(version.bindings)&&typeof version.compatibility_date==='string',
    'Workflow native Version configuration unavailable');
  invariant(Object.keys(version).every(k=>VERSION_METADATA.has(k)||VERSION_CONFIG.has(k)),
    'Workflow Version has unsupported resource configuration; independent maintenance required');
  const {bindings}=version;
  invariant(bindings.every(b=>typeof b.name==='string'&&
    (['secret_text','plain_text','d1','service','workflow'].includes(b.type)||(b.type==='r2_bucket'&&b.name===CONFIGURATION_R2.name&&b.bucket_name===CONFIGURATION_R2.bucket_name)))&&
    new Set(bindings.map(b=>b.name)).size===bindings.length,'Workflow binding inventory invalid');
  legacyWorkflowConfigurationBindingGroup(bindings);
  const config=Object.fromEntries(Object.entries(version).filter(([k])=>VERSION_CONFIG.has(k)));
  config.bindings=bindings.map(b=>b.type==='secret_text'?{name:b.name,type:b.type}:b)
    .sort((a,b)=>a.name.localeCompare(b.name));
  return config;
}
function canonical(value){
  if(Array.isArray(value))return value.map(canonical);
  if(value&&typeof value==='object')return Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])]));
  return value;
}
// The one pre-tag production version is linked to its actual release run
// 47055675020. Remove this transition case after the first tagged deployment.
export function workflowDeployedSource(version){
  const sha=version.annotations?.['workers/tag']??
    (version.id==='2b22ecb6-d67a-4ff2-83c6-828d92017ccf'
      ? 'ff4504dbe2fc34f2068167ea498f1536ee988565':undefined);
  invariant(typeof sha==='string'&&/^[a-f0-9]{40}$/.test(sha),
    'Workflow deployed source provenance unavailable; independent maintenance required');
  return sha;
}
// The reviewed #1364 runtime change enables Temporal without changing the
// compatibility date or adopting any other compatibility flags.
function addsWorkflowTemporal(previous=[],requested=[]){
  return Array.isArray(previous)&&previous.length===0&&
    Array.isArray(requested)&&requested.length===1&&requested[0]==='temporal';
}
export function verifyWorkflowUnchangedDeclaration(sourceConfig,version,readSource=sha=>
  execFileSync('git',['show',sha+':apps/workflow-mcp-worker/wrangler.jsonc'],{encoding:'utf8',stdio:['ignore','pipe','ignore']})){
  // A previously published source may predate the reviewed Owner binding.
  // Read its historical declaration without imposing the CURRENT schema on it.
  const deployedConfig=JSON.parse(readSource(workflowDeployedSource(version)).replace(/^\s*\/\/.*$/gm,''));
  const same=(left,right)=>JSON.stringify(canonical(left))===JSON.stringify(canonical(right));
  invariant(same(version.compatibility_flags??[],deployedConfig.compatibility_flags??[]),
    'Workflow active compatibility flags differ from deployed source declaration');
  if(addsWorkflowTemporal(deployedConfig.compatibility_flags,sourceConfig.compatibility_flags))
    deployedConfig.compatibility_flags=sourceConfig.compatibility_flags;
  // The reviewed Named Tunnel credential is staged and read back by the
  // existing release. Allow its exact declaration addition, not resource drift.
  const required=REQUIRED_SECRETS['workflow-mcp-worker'];
  if(same(sourceConfig.secrets?.required,required)&&
    same(deployedConfig.secrets?.required,required.filter(name=>name!=='TUNNEL_API_TOKEN'))){
    deployedConfig.secrets.required=required;
  }
  const reviewedBucket=[{binding:CONFIGURATION_R2.name,bucket_name:CONFIGURATION_R2.bucket_name}];
  const activeLegacyConfiguration=legacyWorkflowConfigurationBindingGroup(version.bindings);
  if(activeLegacyConfiguration){
    invariant(same(deployedConfig.r2_buckets,reviewedBucket)&&!(sourceConfig.r2_buckets?.length),
      'Workflow legacy Configuration storage declaration does not match exact retirement');
    delete deployedConfig.r2_buckets;
  }else{
    invariant(!same(deployedConfig.r2_buckets,reviewedBucket)||same(sourceConfig.r2_buckets,reviewedBucket),
      'Workflow legacy Configuration R2 declaration remains without its binding group');
  }
  const owner={binding:'REMOTE_CONTROL_OWNER',service:'remote-control-mcp-worker',
    entrypoint:'WorkflowOwnerControl'};
  const configuration={binding:'CONFIGURATION',service:'configuration-worker',entrypoint:'ConfigurationEntrypoint'};
  // Only add the two exact reviewed private Service Bindings; all other
  // declarations must match the actually deployed source.
  const expectedAdditions=[owner,configuration];
  const services=sourceConfig.services??[];
  const additions=expectedAdditions.filter(expected=>
    !deployedConfig.services?.some(item=>item.binding===expected.binding)&&
    services.filter(item=>item.binding===expected.binding).length===1&&
    same(services.find(item=>item.binding===expected.binding),expected));
  const reviewedAddition=additions.length>0&&
    same({...sourceConfig,services:services.filter(item=>!additions.some(a=>a.binding===item.binding))},deployedConfig);
  invariant(same(sourceConfig,deployedConfig)||reviewedAddition,
    'Workflow source declaration changed; independent configuration maintenance required');
  return true;
}
export function configurationDigest(version){
  return createHash('sha256').update(JSON.stringify(canonical(workflowVersionConfig(version)))).digest('hex');
}
export function workflowModulesDigest(modules){
  invariant(Array.isArray(modules)&&modules.length>0&&modules.length<=16,
    'Workflow candidate modules unavailable');
  const names=new Set();
  const digests=modules.map(module=>{
    invariant(typeof module?.name==='string'&&module.name.length>0&&
      typeof module.content_type==='string'&&module.content_type.length>0&&
      typeof module.content_base64==='string'&&module.content_base64.length>0&&
      !names.has(module.name),'Workflow candidate module is missing or duplicated');
    names.add(module.name);
    const bytes=Buffer.from(module.content_base64,'base64');
    invariant(bytes.length>0&&bytes.toString('base64')===module.content_base64,
      'Workflow candidate module content is invalid');
    const sourceMap=module.name.endsWith('.map')||module.content_type==='application/source-map';
    if(sourceMap){
      invariant(module.name.endsWith('.map')&&module.content_type==='application/source-map',
        'Workflow candidate Source Map identity is invalid');
      let parsed;
      try{parsed=JSON.parse(bytes.toString('utf8'));}
      catch{throw Error('Workflow candidate Source Map content is invalid');}
      invariant(parsed&&typeof parsed==='object'&&!Array.isArray(parsed)&&
        parsed.version===3&&Array.isArray(parsed.sources)&&
        parsed.sources.every(source=>typeof source==='string')&&
        Array.isArray(parsed.names)&&parsed.names.every(name=>typeof name==='string')&&
        typeof parsed.mappings==='string',
        'Workflow candidate Source Map content is invalid');
      // Native Version readback adds an empty file field and represents missing
      // sourcesContent entries (null) as empty strings. Both carry no source
      // content. Preserve every mapping, path, array position and nonempty text.
      const mapping=canonical(parsed);
      if(mapping.file==='')delete mapping.file;
      if(Array.isArray(mapping.sourcesContent))
        mapping.sourcesContent=mapping.sourcesContent.map(content=>content===null?'':content);
      return {name:module.name,content_type:module.content_type,
        sha256:createHash('sha256').update(JSON.stringify(mapping)).digest('hex')};
    }
    return {name:module.name,content_type:module.content_type,
      sha256:createHash('sha256').update(bytes).digest('hex')};
  }).sort((a,b)=>a.name<b.name?-1:a.name>b.name?1:0);
  return createHash('sha256').update(JSON.stringify(digests)).digest('hex');
}
/** Use the *staged GitHub values* for the candidate; a previous active
 * Version supplies immutable resources, never stale GitHub-managed credentials.
 * Nothing is deployed by constructing this body. */
export function pinnedWorkflowVersionBody(version,modules,sourceSha,staged,sourceConfig,{configurationSync=false}={}){
  invariant(/^[a-f0-9-]{36}$/i.test(version?.id??'')&&/^[a-f0-9]{40}$/.test(sourceSha),
    'Workflow exact active Version and reviewed source required');
  invariant(Array.isArray(modules)&&modules.some(m=>m.name==='index.js'&&
    m.content_type==='application/javascript+module'&&typeof m.content_base64==='string'),
    'Workflow built main module missing');
  const config=workflowVersionConfig(version);
  // Only a reviewed code release may introduce the source-declared Temporal
  // flag. Config sync copies active code and must retain its runtime flags.
  if(sourceConfig&&!configurationSync){
    const active=config.compatibility_flags??[];
    const requested=sourceConfig.compatibility_flags??[];
    invariant(JSON.stringify(active)===JSON.stringify(requested)||addsWorkflowTemporal(active,requested),
      'Workflow compatibility flags changed; independent configuration maintenance required');
    if(addsWorkflowTemporal(active,requested))config.compatibility_flags=requested;
  }
  invariant(staged&&typeof staged==='object'&&
    staged.secrets&&typeof staged.secrets==='object'&&!Array.isArray(staged.secrets)&&
    staged.variables&&typeof staged.variables==='object'&&!Array.isArray(staged.variables),
    'Workflow GitHub configuration stage required');
  const activeLegacyConfiguration=legacyWorkflowConfigurationBindingGroup(version.bindings);
  invariant(!Object.hasOwn(staged.secrets,CONFIGURATION_SECRET)&&
    !Object.hasOwn(staged.variables,CONFIGURATION_RECIPIENT),
    'Workflow must not stage Configuration storage credentials');
  invariant(!(sourceConfig?.r2_buckets?.length),
    'Workflow source still declares legacy Configuration R2 storage');
  invariant(!configurationSync||!activeLegacyConfiguration,
    'Workflow legacy Configuration storage must be retired by a code release before configuration sync');
  const secretNames=Object.keys(staged.secrets).sort();
  const required=REQUIRED_SECRETS['workflow-mcp-worker'];
  invariant(required.every(name=>secretNames.includes(name))&&
    secretNames.every(name=>required.includes(name)||workflowBusinessSecretName(name))&&
    secretNames.every(k=>typeof staged.secrets[k]==='string'&&staged.secrets[k].trim().length>0),
    'Workflow GitHub Secrets missing, unexpected or empty');
  const variableNames=Object.keys(staged.variables).sort();
  const expectedNames=['CLERK_OWNER_USER_ID','WORKFLOW_MCP_PORTAL_CLIENT_ID','WORKFLOW_MCP_PORTAL_ENDPOINT',
    'WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE','WORKFLOW_GITHUB_ACTION_IDENTITY','SESSION_DOMAIN','CLOUDFLARE_ACCOUNT_ID'];
  invariant(JSON.stringify(variableNames)===JSON.stringify(expectedNames.sort())&&
    variableNames.every(k=>typeof staged.variables[k]==='string'&&
      staged.variables[k].trim().length>0),
    'Workflow GitHub Variables missing, unexpected or empty');
  invariant(validSessionDomain(staged.variables.SESSION_DOMAIN)&&/^[a-f0-9]{32}$/.test(staged.variables.CLOUDFLARE_ACCOUNT_ID), 'Invalid Session domain or Cloudflare account');
  const previously=version.bindings.filter(b=>b.type==='secret_text').map(b=>b.name);
  invariant(previously.every(k=>required.includes(k)||k===CONFIGURATION_SECRET||workflowBusinessSecretName(k))&&
    version.bindings.every(b=>!workflowBusinessSecretName(b.name)||b.type==='secret_text'),
    'Workflow unexpected active Secret requires independent maintenance');
  const resourceBindings=version.bindings.filter(b=>!['secret_text','plain_text'].includes(b.type)&&
    !(activeLegacyConfiguration&&b.name===CONFIGURATION_R2.name));
  if(sourceConfig){
    invariant(Array.isArray(sourceConfig.services),'Workflow source Service Bindings unavailable');
    const known=new Set(resourceBindings.filter(b=>b.type==='service').map(b=>b.name));
    for(const service of sourceConfig.services){
      invariant(service&&typeof service.binding==='string'&&typeof service.service==='string'&&
        typeof service.entrypoint==='string'&&Object.keys(service).sort().join(',')==='binding,entrypoint,service',
        'Workflow source Service Binding invalid');
      const index=resourceBindings.findIndex(b=>b.name===service.binding);
      const expected={name:service.binding,type:'service',service:service.service,entrypoint:service.entrypoint};
      invariant(service.binding!=='CONFIGURATION'||!configurationSync||index>=0,
        'Configuration RPC introduction requires reviewed code release');
      if(index>=0){
        const existing={...resourceBindings[index]};
        // Cloudflare's native Version describes the implicit production environment explicitly.
        const environment=existing.environment;
        delete existing.environment;
        invariant((environment===undefined||environment==='production')&&
          JSON.stringify(canonical(existing))===JSON.stringify(canonical(expected)),
          'Workflow active Service Binding differs from source declaration');
      }
      resourceBindings[index>=0?index:resourceBindings.length]={...expected,environment:'production'};
    }
    invariant(resourceBindings.filter(b=>b.type==='service').every(b=>known.has(b.name)||
      sourceConfig.services.some(service=>service.binding===b.name)),
      'Workflow active Service Binding is outside source declaration');
  }
  const bindings=[
    ...resourceBindings,
    ...secretNames.map(name=>({name,type:'secret_text',text:staged.secrets[name]})),
    ...variableNames.map(name=>({name,type:'plain_text',text:staged.variables[name]})),
  ];
  invariant(new Set(bindings.map(b=>b.name)).size===bindings.length,
    'Workflow GitHub configuration conflicts with native resources');
  return {...config,bindings,main_module:'index.js',modules,
    annotations:{'workers/tag':sourceSha}};
}
/** Construct a new-code candidate from the exact active Version and the
 * reviewed source declaration. Inherit runtime values natively; the expected
 * readback contains only Secret identities, never Secret contents.
 * The migration of binding names is a separate, one-time native operation.
 */
export function nativeWorkflowVersionCandidate(version,modules,sourceSha,sourceConfig){
  invariant(/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(version?.id??'')&&
    /^[a-f0-9]{40}$/.test(sourceSha),'Workflow exact active Version and reviewed source required');
  invariant(Array.isArray(modules)&&modules.some(m=>m.name==='index.js'&&
    m.content_type==='application/javascript+module'),'Workflow built main module missing');
  const config=workflowVersionConfig(version);
  const sourceBindings=[
    ...Object.entries(sourceConfig.vars??{}).map(([name,text])=>{
      invariant(typeof text==='string','Workflow source Variable must be text: '+name);
      return {name,type:'plain_text',text};
    }),
    ...sourceConfig.d1_databases.map(({binding,database_id})=>({name:binding,type:'d1',database_id})),
    ...sourceConfig.services.map(({binding,service,entrypoint})=>({
      name:binding,type:'service',service,entrypoint,environment:'production'
    })),
    ...sourceConfig.workflows.map(({binding,name,class_name})=>({
      name:binding,type:'workflow',workflow_name:name,class_name
    })),
  ];
  const sourceNames=new Set(sourceBindings.map(b=>b.name));
  invariant(sourceNames.size===sourceBindings.length,'Duplicate Workflow source binding');
  const runtime=version.bindings.filter(b=>b.type==='plain_text'||b.type==='secret_text');
  const runtimeByName=new Map(runtime.map(b=>[b.name,b]));
  for(const binding of sourceBindings){
    const active=runtimeByName.get(binding.name);
    invariant(!active||(active.type==='plain_text'&&binding.type==='plain_text'),
      'Workflow source binding conflicts with runtime binding: '+binding.name);
  }
  for(const name of sourceConfig.secrets.required){
    invariant(runtimeByName.get(name)?.type==='secret_text',
      'Required runtime Secret missing: '+name);
  }
  // Source variables and resource declarations win only within their own type.
  // All other live runtime bindings, including newly added business names,
  // come from the active Version, not from latest or GitHub Repository settings.
  const retained=runtime.filter(b=>!sourceNames.has(b.name));
  const expectedBindings=[...sourceBindings,...retained.map(b=>
    b.type==='secret_text'?{name:b.name,type:b.type}:b)];
  const body={...config,
    compatibility_date:sourceConfig.compatibility_date,
    compatibility_flags:sourceConfig.compatibility_flags??[],
    bindings:[...sourceBindings,...retained.map(({name})=>({name,type:'inherit',version_id:version.id}))],
    main_module:'index.js',modules,annotations:{'workers/tag':sourceSha}};
  const desiredWorkflowConfigDigest=reviewedWorkflowConfigDigest({...body,bindings:expectedBindings});
  return {body,desiredWorkflowConfigDigest};
}
export function reviewedWorkflowConfigDigest(body){
  return configurationDigest({id:'candidate',compatibility_date:body.compatibility_date,
    ...Object.fromEntries(Object.entries(body).filter(([k])=>VERSION_CONFIG.has(k))),
    bindings:body.bindings});
}
export function readWorkflowStagedVariables(content){
  const result={};
  invariant(typeof content==='string'&&content.length<=65536,
    'Workflow Repository Variable stage unavailable');
  for(const line of content.trimEnd().split('\n')){
    const index=line.indexOf(':');
    invariant(index>0&&index<line.length-1,'Workflow staged Variable invalid');
    const name=line.slice(0,index);
    invariant(!Object.hasOwn(result,name),'Workflow duplicate Variable');
    result[name]=line.slice(index+1);
  }
  return result;
}
export function verifyWorkflowCandidate(previous,version,expectedId,sourceSha){
  invariant(version?.id===expectedId&&version.annotations?.['workers/tag']===sourceSha,
    'Workflow candidate version or source SHA mismatch');
  invariant(configurationDigest(version)===previous.desiredWorkflowConfigDigest,
    'Workflow candidate differs from staged GitHub configuration');
  invariant(workflowModulesDigest(version?.modules)===previous.desiredWorkflowModuleDigest,
    'Workflow candidate code modules differ from staged source');
  return true;
}
async function workflowVersionAPI(account,token,path,body,timeoutMs=body?120_000:15_000){
  const response=await fetch('https://api.cloudflare.com/client/v4/accounts/'+encodeURIComponent(account)+
    '/workers/'+path,{method:body?'POST':'GET',redirect:'error',
    headers:{Authorization:'Bearer '+token,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{body:JSON.stringify(body)}:{}),signal:AbortSignal.timeout(timeoutMs)});
  if(!response.ok){
    const error=new Error('Workflow version API '+(body?'POST':'GET')+' '+path+' HTTP '+response.status+'; check actual state before retry');
    error.status=response.status;
    throw error;
  }
  const doc=await response.json();
  invariant(doc?.success===true&&doc.result!=null,'Workflow version API failed; check actual state before retry');
  return doc.result;
}
async function workflowWorkerId(account,token){
  const worker=await workflowVersionAPI(account,token,'workers/workflow-mcp-worker');
  invariant(worker.name==='workflow-mcp-worker'&&/^[a-f0-9]{32}$/i.test(worker.id),
    'Workflow native Worker identity unavailable');
  return worker.id;
}
async function readNativeVersion(account,token,id,versionId,includeModules=false,timeoutMs=15_000){
  const v=await workflowVersionAPI(account,token,'workers/'+id+'/versions/'+versionId+
    (includeModules?'?include=modules,sourcemaps':''),undefined,timeoutMs);
  invariant(v.id===versionId,'Workflow native Version identity mismatch');
  return v;
}
// A newly uploaded or activated exact Version may not be immediately readable.
// Only retry its GET on 404; uploads, activation and validation are not retried.
export async function readNewWorkflowVersion(account,token,id,versionId,includeModules,pause=ms=>new Promise(resolve=>setTimeout(resolve,ms))){
  const deadline=Date.now()+30_000;
  for(let attempt=0;attempt<8;attempt++){
    const remaining=deadline-Date.now();
    if(remaining<=0)break;
    try{
      return await readNativeVersion(account,token,id,versionId,includeModules,Math.min(15_000,remaining));
    }catch(error){
      if(error.status!==404)throw error;
      if(attempt===7||Date.now()>=deadline)break;
      console.warn('Workflow new version readback HTTP 404; retrying exact GET for '+versionId+' (attempt '+(attempt+2)+'/8)');
      await pause(Math.min(4000,Math.max(0,deadline-Date.now())));
    }
  }
  throw Error('Workflow new version readback HTTP 404 after bounded wait; version '+versionId+'; check actual deployment state before retry');
}
async function verifyActiveBaseline(account,worker,token,previous){
  const active=activeVersion(await cfGet(account,worker,token,'/deployments?per_page=1'));
  invariant(active.version_id===previous.version_id&&active.deployment_id===previous.deployment_id,
    'Workflow active production baseline changed');
}
export async function current(account, worker, token, options) {
  const [settings, secrets, deployments, scriptSettings] = await Promise.all([
    cfGet(account, worker, token, "/settings"),
    cfGet(account, worker, token, "/secrets"),
    cfGet(account, worker, token, "/deployments?per_page=1"),
    cfGet(account, worker, token, "/script-settings"),
  ]);
  let workflowExecutorBaseline,workflowConfigDigest,workflowSourceTag,workflowNativeWorkerId;
  if(worker==="workflow-mcp-worker") {
    const active=activeVersion(deployments);
    workflowNativeWorkerId=await workflowWorkerId(account,token);
    // First establish the exact intended deployment. Do not apply the new-version
    // exception to a different active version or to preflight.
    if(options.mode==='readback')
      invariant(active.version_id===options.expectedVersionId,
        "Active Worker version does not match the Wrangler-published version");
    const version=options.mode==='readback'
      ? await readNewWorkflowVersion(account,token,workflowNativeWorkerId,active.version_id,false)
      : await readNativeVersion(account,token,workflowNativeWorkerId,active.version_id);
    invariant(Array.isArray(version.bindings),'Workflow active Version bindings unavailable');
    // Script Settings can belong to a staged but undeployed candidate. Verify
    // the actual 100% active Version, never the latest uploaded candidate.
    if(worker==='workflow-mcp-worker'&&options.configurationSync)
      invariant(!legacyWorkflowConfigurationBindingGroup(version.bindings),
        'Workflow legacy Configuration storage must be retired by a code release before configuration sync');
    verifyBindings(worker,{
      ...settings,bindings:version.bindings,
      compatibility_date:version.compatibility_date,
      compatibility_flags:version.compatibility_flags,
      usage_model:version.usage_model,
    },version.bindings.filter(b=>b.type==='secret_text').map(b=>({name:b.name})),options);
    workflowExecutorBaseline=verifyWorkflowActiveExecutorBaseline(version.bindings,version.bindings);
    // A non-active upload may change Script Settings without changing the live
    // deployment. Always use the exact 100% active Version for baseline/code.
    if(!options.configurationSync)
      verifyWorkflowUnchangedDeclaration(options.sourceConfig,version,options.readSource);
    workflowConfigDigest=configurationDigest(version);
    workflowSourceTag=version.annotations?.['workers/tag'];
  }else verifyBindings(worker,settings,secrets,options);
  if(worker==='configuration-worker'&&options.mode==='readback'){
    const active=activeVersion(deployments);
    invariant(active.version_id===options.expectedVersionId,
      'Active Configuration Worker version differs from the published version');
    const version=await cfGet(account,worker,token,'/versions/'+active.version_id);
    invariant(version.annotations?.['workers/tag']===options.expectedSourceSha,
      'Configuration Worker published source tag differs from the reviewed release');
  }
  if (options.sourceConfig && worker!=="workflow-mcp-worker") {
    invariant(settings.compatibility_date === options.sourceConfig.compatibility_date,
      "Compatibility date drift");
    const actualFlags = [...(settings.compatibility_flags || [])].sort();
    const expectedFlags = [...(options.sourceConfig.compatibility_flags || [])].sort();
    invariant(JSON.stringify(actualFlags) === JSON.stringify(expectedFlags),
      "Compatibility flag drift");
  }
  if (worker !== "ssh-mcp-worker") {
    invariant(scriptSettings?.observability?.logs?.invocation_logs ===
      (worker === "remote-control-mcp-worker" ? false : true),
      "Script-level Invocation Logs drift");
  }
  return {
    ...activeVersion(deployments),
    ...(worker==="workflow-mcp-worker" ? {
      workflowExecutorBaseline,workflowConfigDigest,workflowSourceTag,workflowNativeWorkerId
    } : {}),
  };
}

/** Cloudflare deployment and Secret inventory may propagate independently.
 * Only bounded read-only 5xx responses and known propagation races retry;
 * permission, source identity, configuration and schema drift remain fatal. */
export async function retryReleaseReadback(read, pause = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  for (let attempt = 0; attempt < 6; attempt++) {
    try { return await read(); }
    catch (error) {
      const message = error instanceof Error ? error.message : "";
      const transient = /^Required (Secret binding|runtime Secret) missing: /.test(message) ||
        message === "Active Worker version does not match the Wrangler-published version" ||
        /^Cloudflare read-only \/(?:settings|secrets|script-settings|deployments\?per_page=1) HTTP 5\d\d$/.test(message);
      if (attempt === 5 || !transient) throw error;
      await pause(2000);
    }
  }
}


// Read only the missing exact Task observations. The runtime collects the
// same facts while native evidence is still available; ordinary release can
// obtain a live positive fact without changing Attempt or business state.
export async function observeRelatedTaskFacts(run,native,evidence,inspect){
 if(native?.instance_id!==run.instance_id||!['complete','errored','terminated'].includes(native.status)||
    !Number.isSafeInteger(native.observed_at)||native.observed_at<=0)return native;
 const facts=native.github_attempts??[];
 if(!Array.isArray(facts)||evidence.plan?.id!==run.version_id)return native;
 const added=[];
 for(const a of evidence.attempts){
   if(!['confirmed','claimed'].includes(a.state)||facts.some(f=>f.attempt_id===a.attempt_id)||
      evidence.sessions.some(s=>s.step_id===a.step_id))continue;
   const fact=await inspect(evidence.plan.plan,a);
   if(fact)added.push(fact);
 }
 if(!added.length)return native;
 const combined={...native,github_attempts:[...facts,...added].sort((a,b)=>a.attempt_id.localeCompare(b.attempt_id))};
 invariant(Buffer.byteLength(JSON.stringify(combined),'utf8')<=4096,'Workflow Task terminal evidence exceeds bounded proof');
 return combined;
}

// Read-only I/O for the single release proof path; never log API bodies.
export function workflowReleaseIO(env=process.env,request=fetch){
 const account=env.CLOUDFLARE_ACCOUNT_ID,token=env.CLOUDFLARE_API_TOKEN;
 invariant(/^[a-f0-9]{32}$/i.test(account??'')&&token,'Workflow release credentials unavailable');
 const config=JSON.parse(readFileSync(new URL('../apps/workflow-mcp-worker/wrangler.jsonc',import.meta.url),'utf8'));
 const db=config.d1_databases?.filter(d=>d.binding==='DB');
 invariant(db?.length===1&&db[0].database_name==='workflow-mcp-db'&&
   /^[a-f0-9-]{36}$/.test(db[0].database_id),'Workflow D1 target unavailable');
 const base='https://api.cloudflare.com/client/v4/accounts/'+account;
 const headers={Authorization:'Bearer '+token,Accept:'application/json'};
 const requestEvidence=async(url,init,label)=>{
   try{return await request(url,{...init,signal:AbortSignal.timeout(30000)});}
   catch(error){
     if(error?.name==='TimeoutError'||error?.name==='AbortError')
       throw Error(label+' timed out at '+new URL(url).pathname);
     throw error;
   }
 };
 const api=async(url,auth,body)=>{
   const response=await requestEvidence(url,{redirect:'manual',headers:{...auth,...(body?{'Content-Type':'application/json'}:{})},
    ...(body?{method:'POST',body:JSON.stringify(body)}:{})},'Workflow release evidence request');
   const target=new URL(url);
   invariant(response.ok,'Workflow release evidence API unavailable (HTTP '+response.status+' '+target.host+target.pathname+')');
   return response.json();
 };
 const d1=async(sql,params)=>{
   const data=await api(base+'/d1/database/'+db[0].database_id+'/query',headers,{sql,params});
   invariant(data?.success===true&&Array.isArray(data.result)&&data.result.length===1&&
     data.result[0]?.success===true&&Array.isArray(data.result[0].results),'Workflow D1 evidence response incomplete');
   return data.result[0];
 };
 const query=async(sql,params=[])=>{
   invariant(/^ *(SELECT|WITH) /i.test(sql),'Workflow evidence read must be SELECT');
   const result=await d1(sql,params);
   invariant(result.meta?.changed_db!==true&&!(result.meta?.changes>0),'Workflow evidence query unexpectedly changed D1');
   return result.results;
 };
 const observe=async run=>{
   invariant(/^[a-f0-9-]{36}$/i.test(run.instance_id),'Workflow instance identity malformed');
   const url=base+'/workflows/workflow-mcp-orchestrator/instances/'+run.instance_id;
   const response=await requestEvidence(url,{redirect:'manual',headers},'Workflow native observation');
   if(response.status===404)return null;
   invariant(response.ok,'Workflow native observation unavailable (HTTP '+response.status+')');
   const data=await response.json(),native=data?.result;
   invariant(data?.success===true&&native&&(!native.id||native.id===run.instance_id),'Workflow native observation identity mismatch');
   return ['complete','errored','terminated'].includes(native.status)&&native.end?
     {instance_id:run.instance_id,status:native.status,observed_at:Date.now()}:null;
 };
 return {query,observe,observeRelated:(run,native,evidence)=>observeRelatedTaskFacts(run,native,evidence,
  (plan,a)=>{
   invariant(env.WORKFLOW_GITHUB_DISPATCH_TOKEN,'Current Task physical read credential unavailable');
   return observeGitHubTaskTerminalFact(plan,a,env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
  }),sourceFiles:readdirSync(new URL('../apps/workflow-mcp-worker/migrations/',import.meta.url)),
  nativeDrain:ids=>checkNativeWorkflowRelease(account,headers,ids,request),
  maintenance:phase=>readOnlyPrepare(env,request,phase)};
}
export async function workflowReleaseProof(mode,io,env=process.env){
 const freezing=mode==='workflow-freeze-check';
 const strict=freezing||mode==='workflow-maintenance-check';
 invariant(['workflow-freeze-check','workflow-maintenance-check','workflow-check'].includes(mode),'Unknown Workflow proof operation');
 if(strict){
   requireIngressQuiescence(env.ACTIONS_INGRESS_QUIESCED);
   await io.maintenance(freezing?'maintenance':'frozen');
 }
 const schemaRows=await io.query('SELECT name FROM d1_migrations ORDER BY name',[]);
 const selected=selectWorkflowSchemaRelease([{success:true,results:schemaRows}],io.sourceFiles);
 invariant(selected.source===29&&selected.applied===29,
   'Workflow release requires exact v29 schema and complete migration inventory');
 const result=await verifyWorkflowReleaseInventory(io.query,{mode:strict?'strict':'compatible',
   sourceFiles:io.sourceFiles,observe:io.observe,observeRelated:io.observeRelated});
 invariant(result.schema===29,'Workflow schema changed during proof');
 if(strict)await io.maintenance(freezing?'maintenance':'frozen');
 else await io.nativeDrain(result.ready_instances);
 return result;
}
async function workflowProofCLI(mode,env){
 const io=workflowReleaseIO(env);
 const result=await workflowReleaseProof(mode,io,env);
 console.log('Workflow execution readiness verified: schema '+result.schema+', '+result.run_count+
   ' Runs, '+result.ready_sessions+' Ready Sessions, '+Object.keys(result.proofs).length+' terminal proofs');
}

async function main() {
  const [mode, worker] = process.argv.slice(2);
  if(["workflow-check","workflow-freeze-check","workflow-maintenance-check"].includes(mode)){
    invariant(worker==="workflow-mcp-worker","Workflow proof restricted to Workflow");
    return workflowProofCLI(mode,process.env);
  }
  invariant(["preflight", "readback", "identity-recheck", "candidate-upload", "candidate-activate", "version", "diagnostic"].includes(mode), "Unknown release validation mode");
  if (mode === "diagnostic") {
    invariant(worker, "Wrangler log path missing");
    const log = await readFile(worker, "utf8");
    const codes = [...log.matchAll(/\b(?:error\s+code|code)\s*[:=]?\s*(\d{4,6})\b/gi)]
      .map((match) => match[1]).slice(0, 3);
    const stage = process.argv[4] === "prepare" ? "prepare" : "deploy";
    console.error("Wrangler diagnostic: stage=" + stage + "; code=" +
      (codes.length ? [...new Set(codes)].join(",") : "unavailable") +
      "; summary=Wrangler CLI exited unsuccessfully (details withheld)");
    return;
  }
  if (mode === "version") {
    const file = worker;
    invariant(file, "Wrangler log path missing");
    console.log(parseWranglerVersion(await readFile(file, "utf8")));
    return;
  }
  invariant(WORKERS.has(worker), "Unsupported Worker target");
  const account = process.env.CLOUDFLARE_ACCOUNT_ID;
  const token = process.env.CLOUDFLARE_API_TOKEN;
  const statePath = process.env.RELEASE_STATE_FILE;
  const sourceSha = process.env.GITHUB_SHA;
  const operation=process.env.RELEASE_OPERATION??'release';
  const configurationSync=operation==='sync';
  invariant(['release','sync'].includes(operation),'Unknown Worker release operation');
  const configPath = join(process.cwd(), "apps", worker, "wrangler.jsonc");
  const rawConfig = await readFile(configPath, "utf8");
  const sourceConfig = readConfiguration(worker, rawConfig);
  invariant(account && token && statePath && sourceSha, "Required release environment missing");
  if(mode==="identity-recheck")
    invariant(worker === "workflow-mcp-worker" &&
      process.env.GITHUB_REPOSITORY==="lirtual/mcp-workers" &&
      process.env.GITHUB_REF==="refs/heads/main" &&
      process.env.GITHUB_ACTOR==="lirtual",
      "Protected prepublication recheck requires main context");
  const previous = ["readback","identity-recheck","candidate-upload","candidate-activate"].includes(mode)
    ? JSON.parse(await readFile(statePath, "utf8")) : null;
  if (previous) invariant(previous.worker === worker && previous.sourceSha === sourceSha,
    "Release source changed");
  if(['candidate-upload','candidate-activate'].includes(mode)){
    invariant(worker==='workflow-mcp-worker'&&process.env.GITHUB_REPOSITORY==='lirtual/mcp-workers'&&
      process.env.GITHUB_REF==='refs/heads/main'&&process.env.GITHUB_ACTOR==='lirtual'&&
      process.env.EXPECTED_RELEASE_SHA===sourceSha,'Protected Workflow candidate operation required');
    await verifyActiveBaseline(account,worker,token,previous);
    const id=await workflowWorkerId(account,token);
    invariant(id===previous.workflowNativeWorkerId,'Workflow native Worker changed');
    if(mode==='candidate-upload'){
      const version=await readNativeVersion(account,token,id,previous.version_id,configurationSync);
      if(!configurationSync)verifyWorkflowUnchangedDeclaration(sourceConfig,version);
      invariant(configurationDigest(version)===previous.workflowConfigDigest,
        'Workflow active configuration changed before upload');
      let modules;
      if(configurationSync){
        invariant(Array.isArray(version.modules)&&version.modules.length>0&&
          version.modules.length<=16,'Workflow active modules unavailable');
        modules=version.modules.map(module=>({
          name:module.name,content_type:module.content_type,
          content_base64:module.content_base64
        }));
        invariant(modules.every(m=>typeof m.name==='string'&&
          typeof m.content_type==='string'&&typeof m.content_base64==='string'&&
          m.content_base64.length>0),'Workflow active code cannot be copied exactly');
      }else{
        const dir=process.env.WORKFLOW_BUNDLE_DIR;
        invariant(dir,'Workflow build directory missing');
        const files=readdirSync(dir).sort();
        invariant(files.every(f=>['README.md','index.js','index.js.map'].includes(f))&&files.includes('index.js'),
          'Workflow unexpected build modules require review');
        modules=await Promise.all(files.filter(f=>f!=='README.md').map(async name=>({
          name,content_type:name.endsWith('.map')?'application/source-map':'application/javascript+module',
          content_base64:(await readFile(join(dir,name))).toString('base64')
        })));
      }
      const secretPath=process.env.WORKER_SECRETS_FILE;
      const variablePath=process.env.WORKER_VARIABLES_FILE;
      invariant(secretPath&&variablePath,'Workflow GitHub configuration stage paths missing');
      const secrets=JSON.parse(await readFile(secretPath,'utf8'));
      const variables=readWorkflowStagedVariables(await readFile(variablePath,'utf8'));
      const activeSource=workflowDeployedSource(version);
      const candidateSource=configurationSync?activeSource:sourceSha;
      const body=pinnedWorkflowVersionBody(version,modules,candidateSource,{secrets,variables},sourceConfig,{configurationSync});
      const desiredWorkflowConfigDigest=reviewedWorkflowConfigDigest(body);
      const desiredWorkflowModuleDigest=workflowModulesDigest(modules);
      // No live config or source activation until an exact candidate readback.
      const created=await workflowVersionAPI(account,token,'workers/'+id+'/versions?deploy=false',body);
      invariant(/^[a-f0-9-]{36}$/i.test(created?.id??'')&&created.id!==previous.version_id,
        'Workflow candidate upload outcome Unknown');
      await writeFile(statePath,JSON.stringify({...previous,
        desiredWorkflowConfigDigest,desiredWorkflowModuleDigest,candidateSource,
        configurationSync,candidateId:created.id}),{mode:0o600});
      console.log(created.id);
      return;
    }
    const candidate=process.env.EXPECTED_VERSION_ID;
    invariant(/^[a-f0-9-]{36}$/i.test(candidate??'')&&candidate!==previous.version_id&&
      candidate===previous.candidateId&&configurationSync===previous.configurationSync,
      'Invalid Workflow candidate version or operation');
    const version=await readNewWorkflowVersion(account,token,id,candidate,true);
    verifyWorkflowCandidate(previous,version,candidate,previous.candidateSource);
    if(!configurationSync)verifyWorkflowUnchangedDeclaration(sourceConfig,version);
    await verifyActiveBaseline(account,worker,token,previous);
    // Deploy the exact candidate without Wrangler's script-settings patch.
    await workflowVersionAPI(account,token,'scripts/'+worker+'/deployments',
      {strategy:'percentage',versions:[{version_id:candidate,percentage:100}]});
    console.log('Workflow candidate activation requested; independent readback required');
    return;
  }
  const exists = mode === "preflight" ? await scriptExists(account, worker, token) : true;
  if(worker==="workflow-mcp-worker" && mode==="preflight") invariant(
    process.env.CANONICAL_WORKFLOW_EXECUTOR_REPOSITORY &&
    process.env.CANONICAL_WORKFLOW_EXECUTOR_REPOSITORY ===
      process.env.WORKFLOW_GITHUB_ACTION_REPOSITORY,
    "Workflow repository source differs from Repository-level CI baseline");
  const workflowExecutorIdentity=worker==="workflow-mcp-worker"
    ? ["preflight","identity-recheck"].includes(mode)
      ? await verifyWorkflowGitHubExecutor(process.env.WORKFLOW_GITHUB_ACTION_REPOSITORY,
          process.env.WORKFLOW_GITHUB_DISPATCH_TOKEN)
      : previous?.workflowExecutorIdentity
    : undefined;
  if(worker==="workflow-mcp-worker") {
    const identity=parseVerifiedExecutorIdentity(workflowExecutorIdentity);
    invariant(identity.repository===process.env.WORKFLOW_GITHUB_ACTION_REPOSITORY,
      "Workflow release repository source changed");
    if(previous && mode==="identity-recheck") invariant(
      JSON.stringify(identity)===JSON.stringify(previous.workflowExecutorIdentity),
      "Workflow executor identity changed after preflight");
  }
  if (mode === "preflight" && worker==="workflow-mcp-worker")
    invariant(exists,"Ordinary release requires an existing configured Workflow Worker");
  const read = async () => {
    const observed = await current(account, worker, token, {
      mode: mode==="identity-recheck" ? "preflight" : mode,
      sourceConfig,configurationSync,
      expectedVersionId: mode==="readback" ? process.env.EXPECTED_VERSION_ID : undefined,
      expectedSourceSha: sourceSha,
      requireExistingSecrets: worker==="workflow-mcp-worker",
      databaseConnections: worker === "database-mcp-worker" ? process.env.DATABASE_CONNECTIONS : undefined,
      databaseVariables: {DB_HOST:process.env.DB_HOST},
      expectedDatabaseLimits: worker === "database-mcp-worker"
        ? expectedDatabaseLimits(sourceConfig) : undefined,
      expectedWorkflowPortalClientId: worker === "workflow-mcp-worker"
        ? process.env.WORKFLOW_MCP_PORTAL_CLIENT_ID : undefined,
      expectedConfigurationOwner: worker==="configuration-worker" && mode==="readback" ? releaseClerkIdentity(process.env).CLERK_OWNER_USER_ID : undefined,
      expectedConfigurationRecipient: worker==="configuration-worker" && mode==="readback" ? process.env.CONFIGURATION_RECOVERY_RECIPIENT : undefined,
      expectedConfigurationAccess: worker==="configuration-worker" && mode==="readback" &&
        process.env.CONFIGURATION_ACCESS_ISSUER && process.env.CONFIGURATION_ACCESS_AUD ? {
          CONFIGURATION_ACCESS_ISSUER:process.env.CONFIGURATION_ACCESS_ISSUER,
          CONFIGURATION_ACCESS_AUD:process.env.CONFIGURATION_ACCESS_AUD,
          CONFIGURATION_GATEWAY_CLIENT_ID:process.env.MCP_GATEWAY_PORTAL_CLIENT_ID,
        } : undefined,
      expectedWorkflowOwnerId: worker === "workflow-mcp-worker"
        ? releaseClerkIdentity(process.env).CLERK_OWNER_USER_ID : undefined,
      expectedSessionDomain: process.env.SESSION_DOMAIN,
      expectedCloudflareAccount: account,
      expectedWorkflowIdentity: workflowExecutorIdentity,
      workflowExecutorBaseline: previous?.workflowExecutorBaseline,
      expectedRcaClerkIdentity: worker==="remote-control-mcp-worker" && mode==="readback"
        ? releaseClerkIdentity(process.env) : undefined,
      expectedGatewayClerkIdentity: worker==="mcp-gateway-worker" && mode==="readback"
        ? releaseGatewayClerkIdentity(process.env) : undefined,
    });
    // Compare active deployments inside the existing bounded retry loop.
    // Keep identity and binding drift failures fatal.
    if (mode === 'readback' && worker === 'workflow-mcp-worker') {
      verifyPublishedVersion(previous, observed, process.env.EXPECTED_VERSION_ID);
      invariant(observed.workflowSourceTag===previous.candidateSource&&
        observed.workflowConfigDigest===previous.desiredWorkflowConfigDigest,
        "Workflow published source/configuration differs from GitHub staged candidate");
    }
    return observed;
  };
  const observed = !exists ? { mode: "bootstrap" }
    : mode === "readback" && worker === "workflow-mcp-worker"
      ? await retryReleaseReadback(read) : await read();
  if (mode === "identity-recheck") {
      invariant(previous.version_id===observed.version_id &&
        previous.deployment_id===observed.deployment_id &&
        previous.workflowConfigDigest===observed.workflowConfigDigest &&
        JSON.stringify(previous.workflowExecutorBaseline)===
          JSON.stringify(observed.workflowExecutorBaseline),
        "Workflow active production baseline changed before cutover");
      console.log("Workflow executor and active baseline prepublication recheck: PASS");
    return;
  }
  if (mode === "preflight") {
    await writeFile(statePath, JSON.stringify({ worker, sourceSha, ...observed,
      ...(workflowExecutorIdentity ? {workflowExecutorIdentity} : {}) }), { mode: 0o600 });
    if (process.env.GITHUB_OUTPUT) {
      await appendFile(process.env.GITHUB_OUTPUT, "bootstrap=" + (!exists) + "\n");
    }
    console.log("Preflight OK: " + worker + " (" + (exists ? "update" : "bootstrap") +
      "; source " + sourceSha.slice(0, 12) + ")");
  } else {
    verifyPublishedVersion(previous, observed, process.env.EXPECTED_VERSION_ID);
    console.log("Release verified: " + worker + " version " + observed.version_id +
      " source " + sourceSha.slice(0, 12) +
      (previous.mode === "bootstrap" ? " (first deployment)" : ""));
  }
}

if (process.argv[1]?.endsWith("/manual-worker-release.mjs")) {
  main().catch((error) => {
    console.error("Release validation failed: " + error.message);
    process.exitCode = 1;
  });
}
