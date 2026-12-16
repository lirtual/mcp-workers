import {validSessionDomain} from '../apps/workflow-mcp-worker/src/session-entry.ts';
import { CLERK_ISSUER, CLERK_PUBLISHABLE_KEY } from "../packages/portal-auth/src/clerk-public.ts";
import {databaseCatalogStage} from './database-catalog-stage.mjs';
import {parseVerifiedExecutorIdentity,validateExecutorRepository} from './workflow-github-executor.mjs';
// Only explicitly supported GitHub Variables may override non-secret Worker vars.
// The selected Worker is the sole target. Never forward the whole GitHub vars context.
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

export const WORKER_VARIABLES = Object.freeze({
  "mcp-gateway-worker": [],
  "raindrop-mcp-worker": [],
  "database-mcp-worker": [],
  "ssh-mcp-worker": [],
  "transcript-mcp-worker": [],
  "remote-control-mcp-worker": [],
  "github-actions-mcp-worker": [],
  "configuration-worker": [],
  "workflow-mcp-worker": ["WORKFLOW_MCP_PORTAL_CLIENT_ID", "CLERK_OWNER_USER_ID"],
});

// The Wrangler Custom Domain is the one authoritative installation origin.
// Deriving it removes duplicated hostnames in application code and GitHub vars.
export function remoteControlInstallOrigin(config) {
  const routes = config?.routes;
  if (!Array.isArray(routes) || routes.length !== 1 ||
      routes[0]?.custom_domain !== true ||
      typeof routes[0]?.pattern !== "string") {
    throw new Error("Remote Control requires exactly one Custom Domain");
  }
  const host = routes[0].pattern;
  if (host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw new Error("Invalid Remote Control Custom Domain hostname");
  }
  return "https://" + host;
}

// The Gateway has one reviewed Wrangler Custom Domain; no separate GitHub hostname variable.
export function gatewayOriginFromConfig(config) {
  const routes = config?.routes;
  if (!Array.isArray(routes) || routes.length !== 1 ||
      routes[0]?.custom_domain !== true || typeof routes[0]?.pattern !== "string") {
    throw Error("Gateway requires exactly one Custom Domain");
  }
  const host = routes[0].pattern;
  if (host.length > 253 ||
      !/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(host)) {
    throw Error("Invalid Gateway Custom Domain hostname");
  }
  return "https://" + host;
}

// Owner identity remains a Repository Variable, not part of public configuration.
export function releaseClerkIdentity(env) {
  const owner = env.CLERK_OWNER_USER_ID;
  if (typeof owner !== "string" || !/^user_[A-Za-z0-9]+$/.test(owner))
    throw Error("Shared Clerk Owner User ID missing or invalid");
  return { CLERK_PUBLISHABLE_KEY, CLERK_OWNER_USER_ID: owner };
}

export function releaseGatewayClerkIdentity(env) {
  return { ...releaseClerkIdentity(env), CLERK_ISSUER };
}

export function collectWorkerVars(worker, env, options = {}) {
  const allowed = WORKER_VARIABLES[worker];
  if (!allowed) throw new Error("Unsupported Worker release target");
  const variables = [];
  if (worker === "mcp-gateway-worker") {
    const { CLERK_OWNER_USER_ID } = releaseClerkIdentity(env);
    const clientId = env.MCP_GATEWAY_PORTAL_CLIENT_ID;
    const origin = gatewayOriginFromConfig(options.config);
    if (typeof clientId !== "string" || !clientId.trim() || clientId.trim() !== clientId || /[\r\n]/.test(clientId))
      throw Error("Gateway Portal Access client ID missing or invalid");
    variables.push(
      "CLERK_PUBLISHABLE_KEY:" + CLERK_PUBLISHABLE_KEY,
      "CLERK_OWNER_USER_ID:" + CLERK_OWNER_USER_ID,
      "CLERK_ISSUER:" + CLERK_ISSUER,
      "GATEWAY_ORIGIN:" + origin,
      "PORTAL_MCP_URL:https://mcp-portal.lirtual.dpdns.org/mcp",
      "CF_ACCESS_CLIENT_ID:" + clientId,
    );
  }
  if (worker === "workflow-mcp-worker" || worker === "remote-control-mcp-worker") {
    if (!validSessionDomain(env.SESSION_DOMAIN)) throw Error("Missing or invalid SESSION_DOMAIN");
    variables.push("SESSION_DOMAIN:" + env.SESSION_DOMAIN);
  }
  if (worker === "workflow-mcp-worker") {
    if (!/^[a-f0-9]{32}$/.test(env.CLOUDFLARE_ACCOUNT_ID ?? "")) throw Error("Missing or invalid CLOUDFLARE_ACCOUNT_ID");
    variables.push("CLOUDFLARE_ACCOUNT_ID:" + env.CLOUDFLARE_ACCOUNT_ID);
  }
  if (worker === "workflow-mcp-worker") {
    releaseClerkIdentity(env);
    variables.push(
      "WORKFLOW_MCP_PORTAL_ENDPOINT:https://mcp-portal.lirtual.dpdns.org/mcp",
      "WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE:workflow-github-action"
    );
    // Exactly one GitHub Repository Variable controls the selected executor.
    // The immutable ID and CI ID below were independently verified by the
    // protected release through the dedicated token; they are not settings.
    const name = validateExecutorRepository(env.WORKFLOW_GITHUB_ACTION_REPOSITORY);
    const identity = options.workflowExecutorIdentity;
    if (!identity || identity.repository !== name ||
        !Number.isSafeInteger(identity.repositoryId) || identity.repositoryId <= 0 ||
        !Number.isSafeInteger(identity.ciWorkflowId) || identity.ciWorkflowId <= 0)
      throw Error("Workflow executor GitHub identity not verified by release");
    if (env.WORKFLOW_GITHUB_ACTION_APPROVED_REPOSITORIES)
      throw Error("Obsolete Workflow approved-repositories source is forbidden");
    variables.push("WORKFLOW_GITHUB_ACTION_IDENTITY:" +
      JSON.stringify({repository:name, repositoryId:identity.repositoryId,
        ciWorkflowId:identity.ciWorkflowId}));
  }
  if (worker === "configuration-worker") {
    const {CLERK_OWNER_USER_ID}=releaseClerkIdentity(env);
    if(!/^age1[a-z0-9]+$/.test(env.CONFIGURATION_RECOVERY_RECIPIENT??""))
      throw Error("Invalid Configuration recovery recipient");
    variables.push("CLERK_OWNER_USER_ID:"+CLERK_OWNER_USER_ID,"CONFIGURATION_RECOVERY_RECIPIENT:"+env.CONFIGURATION_RECOVERY_RECIPIENT);
    // MCP remains disabled if both Access settings are absent. When approved,
    // use the existing Gateway machine ID; never copy the Workflow token or
    // introduce a second long-lived Configuration credential.
    const issuer=env.CONFIGURATION_ACCESS_ISSUER??"";
    const aud=env.CONFIGURATION_ACCESS_AUD??"";
    if(issuer||aud){
      if(!/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(issuer)||
         !/^[a-f0-9]{64}$/.test(aud)||
         !/^[A-Za-z0-9._-]+\.access$/.test(env.MCP_GATEWAY_PORTAL_CLIENT_ID??""))
        throw Error("Configuration Access issuer, audience and Gateway Client ID must be complete and valid");
      variables.push("CONFIGURATION_ACCESS_ISSUER:"+issuer,
        "CONFIGURATION_ACCESS_AUD:"+aud,
        "CONFIGURATION_GATEWAY_CLIENT_ID:"+env.MCP_GATEWAY_PORTAL_CLIENT_ID);
    }
  }
  if (worker === "remote-control-mcp-worker") {
    const origin=remoteControlInstallOrigin(options.config);
    variables.push("REMOTE_CONTROL_INSTALL_ORIGIN:" + origin);
    for(const [name,value] of Object.entries(releaseClerkIdentity(env))) variables.push(name+":"+value);
  }
  if (worker === 'database-mcp-worker') {
    // Validate with only reviewed named inputs; output retains unresolved Secret tokens.
    const staged=databaseCatalogStage(env);
    for (const [name,value] of Object.entries(staged.variables)) {
      if (/[\r\n]/.test(value)) throw Error('Database Variable contains line breaks');
      variables.push(name+':'+value);
    }
  }
  for (const name of allowed) {
    const value = env[name];
    if (name === "WORKFLOW_MCP_PORTAL_CLIENT_ID" &&
        (typeof value !== "string" || value.trim().length === 0)) {
      throw new Error("Missing or empty required Worker Variable: " + name);
    }
    if (value == null || value === "") continue;
    if (typeof value !== "string") throw new Error("Invalid Worker Variable: " + name);
    if (name === "WORKFLOW_MCP_PORTAL_CLIENT_ID" &&
        (value.length > 512 || value.trim() !== value ||
          /[\u0000-\u001f\u007f\s]/.test(value))) {
      throw new Error("Invalid Worker Variable: " + name);
    }
    variables.push(name + ":" + value);
  }
  return variables;
}

async function main() {
  const [worker, outputPath] = process.argv.slice(2);
  const root = process.env.RUNNER_TEMP;
  if (!outputPath || !root || !resolve(outputPath).startsWith(resolve(root) + sep)) {
    throw new Error("Worker vars must be staged inside runner temporary directory");
  }
  // Source config drives the single trusted origin; no extra GitHub Variable is required.
  const config = ["remote-control-mcp-worker", "mcp-gateway-worker"].includes(worker)
    ? JSON.parse((await readFile(join(process.cwd(), "apps", worker, "wrangler.jsonc"), "utf8"))
      .replace(/^\s*\/\/.*$/gm, "")) : undefined;
  // The Provider is verified at runtime and release; no persistent
  // deployment-UUID pin is staged for the Workflow Consumer.
  const effective=process.env;
  let workflowExecutorIdentity;
  if(worker==="workflow-mcp-worker"){
    if(!process.env.RELEASE_STATE_FILE)throw Error("Workflow release state required");
    const state=JSON.parse(await readFile(process.env.RELEASE_STATE_FILE,"utf8"));
    if(state.worker!==worker || state.sourceSha!==process.env.GITHUB_SHA ||
       !/^[a-f0-9]{40}$/.test(state.sourceSha??""))
      throw Error("Workflow release source identity changed");
    workflowExecutorIdentity=parseVerifiedExecutorIdentity(state.workflowExecutorIdentity);
    if(workflowExecutorIdentity.repository!==process.env.WORKFLOW_GITHUB_ACTION_REPOSITORY)
      throw Error("Workflow release source repository changed");
  }
  const flags = collectWorkerVars(worker, effective, { config, workflowExecutorIdentity });
  await writeFile(outputPath, flags.length ? flags.join("\n") + "\n" : "",
    { flag: "wx", mode: 0o600 });
  console.log("Selected Worker Variables validated: " + flags.length + " override(s)");
}
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch(error => {
    console.error("Worker Variable preparation failed: " + error.message);
    process.exitCode = 1;
  });
}
