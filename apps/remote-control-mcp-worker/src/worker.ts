import { isLegacyOwnerUserId } from "./secure-input.ts";
import { protocolLimits } from "./protocol-limits.ts";
import { authenticatePortalRequest } from "@mcp-workers/portal-auth";
import { handleAgentInstallerRequest, renderLinuxLatestInstallShell } from "./install-bootstrap.ts";
import { handleLatestMacInstallRequest, rejectLatestInstallRequest } from "./install-macos-latest.ts";
import { handleBrowserPairing, isBrowserPairingPath } from "./browser-pairing.ts";
import { handleSecureInput, isSecureInputPath } from "./secure-input-web.ts";
import { handleWebSessionBrowser, isWebSessionPath } from "./web-session-browser.ts";
import { clerkOwnerConfigured, clerkOwnerOrigin } from "./clerk-owner-session.ts";
import type { ClerkOwnerConfig } from "./clerk-owner-session.ts";
import { OwnerCoordinator } from "./pairing.ts";
import { BUILTIN_TOOLS, BUILTIN_NAMES, callBuiltinTool } from "./builtin-mcp.ts";
import { WorkerEntrypoint } from 'cloudflare:workers';
export class DeviceCoordinator extends OwnerCoordinator {}

type WorkerEnv = Env & ClerkOwnerConfig & {
  DEVICE_COORDINATOR?: DurableObjectNamespace;
  REMOTE_CONTROL_INSTALL_ORIGIN?: string;
  SESSION_DOMAIN?:string;
};

/** Narrow private adapter used only by the Workflow Owner page. It exposes
 * fixed Ubuntu normal Stop, never browser controls or arbitrary Shell/MCP forwarding. */
export class WorkflowOwnerControl extends WorkerEntrypoint<WorkerEnv> {
  private coordinator() {
    const ns=this.env.DEVICE_COORDINATOR;
    return ns?ns.get(ns.idFromName('single-owner-v2')):null;
  }
  async listDevices():Promise<unknown>{
    const owner=this.coordinator();
    if(!owner)return null;
    const response=await owner.fetch('https://device.internal/devices',{method:'POST',
      headers:{'content-type':'application/json'},body:'{}'});
    if(!response.ok)return null;
    return response.json();
  }
  private async target(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number}){
    if(!/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.device_id)||
       !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.attempt_id)||
       !Number.isSafeInteger(input.run_id)||input.run_id<1||
       !Number.isSafeInteger(input.run_attempt)||input.run_attempt<1)return null;
    const devices=await this.listDevices();
    if(!Array.isArray(devices))return null;
    const found=devices.filter((device:any)=>device?.device_id===input.device_id&&
      device.grant_type==='session'&&device.status==='online'&&
      device.session_attempt_id===input.attempt_id&&device.session_run_id===input.run_id&&
      device.session_run_attempt===input.run_attempt&&device.capability_hints?.shell==='reported_enabled');
    return found.length===1?input.device_id:null;
  }
  async startSessionCommand(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
    action:string;request_id:string;operation_id:string}):Promise<unknown>{
    const actions=new Set(['request-stop','stop-status']);
    if(!input||!actions.has(input.action)||!/^[-A-Za-z0-9_]{1,64}$/.test(input.request_id)||
       !/^[-A-Za-z0-9_]{1,128}$/.test(input.operation_id))return {status:'bad_request'};
    const device_id=await this.target(input);
    if(!device_id)return {status:'offline_or_unverified'};
    // Resolve the helper before invoking it once. Existing physical Ubuntu
    // jobs can still have the old installed location during the #1460 rollout.
    // Remove the fallback when no effective executor/rollback ref or live job uses it.
    const command='helper="$RUNNER_TEMP/session-rca/normal-stop/session_idle.py"; '+
      'if [ ! -f "$helper" ]; then helper="$RUNNER_TEMP/session-rca/browser-gui-tools/session_idle.py"; fi; '+
      'exec python3 "$helper" '+input.action+' '+input.request_id;
    const owner=this.coordinator();
    if(!owner)return {status:'unavailable'};
    const response=await owner.fetch('https://device.internal/operation',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({device_id,tool:'start_process',
        operation_id:input.operation_id,arguments:{command,timeout_ms:1000}})});
    if(!response.ok)return {status:'timeout_unknown',operation_id:input.operation_id};
    return response.json();
  }
  async sessionOperationStatus(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
    operation_id:string}):Promise<unknown>{
    if(!input||!/^[-A-Za-z0-9_]{1,64}$/.test(input.operation_id))return {status:'bad_request'};
    const device_id=await this.target(input);
    if(!device_id)return {status:'offline_or_unverified'};
    const owner=this.coordinator();
    if(!owner)return {status:'unavailable'};
    const response=await owner.fetch('https://device.internal/operation',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({device_id,tool:'get_operation_status',
        operation_id:input.operation_id,arguments:{operation_id:input.operation_id}})});
    if(!response.ok)return {operation_id:input.operation_id,status:'unavailable'};
    const result=await response.json() as {operation_id?:unknown;status?:unknown;session_id?:unknown;receipt?:unknown};
    if(result.operation_id!==input.operation_id||typeof result.status!=='string')
      return {operation_id:input.operation_id,status:'unavailable'};
    const receipt=result.receipt&&typeof result.receipt==='object'&&!Array.isArray(result.receipt)
      ?result.receipt as Record<string,unknown>:{};
    const sessionId=typeof result.session_id==='string'?result.session_id:
      typeof receipt.session_id==='string'?receipt.session_id:undefined;
    return {operation_id:input.operation_id,status:result.status,
      ...(sessionId&&/^[a-f0-9]{8}-[a-f0-9]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/i.test(sessionId)?{session_id:sessionId}:{})};
  }
  async readSessionCommand(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
    session_id:string}):Promise<unknown>{
    if(!/^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i.test(input?.session_id??''))return {status:'bad_request'};
    const device_id=await this.target(input);
    if(!device_id)return {status:'offline_or_unverified'};
    const owner=this.coordinator();
    if(!owner)return {status:'unavailable'};
    const response=await owner.fetch('https://device.internal/read',{method:'POST',
      headers:{'content-type':'application/json'},body:JSON.stringify({device_id,tool:'read_process_output',
        arguments:{session_id:input.session_id,offset:0,length:4096}})});
    if(!response.ok)return {status:'unavailable'};
    const result=await response.json() as {status?:unknown;text?:unknown};
    if(result.status!=='completed'||typeof result.text!=='string')return {status:'unknown'};
    try {
      const page=JSON.parse(result.text) as {state?:unknown;exit_code?:unknown;output?:unknown;eof?:unknown};
      if(!page||typeof page!=='object'||typeof page.state!=='string'||
         typeof page.output!=='string'||typeof page.eof!=='boolean')return {status:'unknown'};
      const exitCode=Number.isSafeInteger(page.exit_code)?page.exit_code:null;
      if(page.state==='running'||!page.eof)return {status:'incomplete',state:page.state,
        exit_code:exitCode,eof:page.eof,text:page.output.slice(0,4096)};
      if(!['completed','failed'].includes(page.state)||exitCode===null)return {status:'unknown'};
      return {status:page.state==='completed'&&exitCode===0?'completed':'failed',
        state:page.state,exit_code:exitCode,eof:true,text:page.output.slice(0,4096)};
    } catch { return {status:'unknown'}; }
  }
}
function pairedDeviceWorkerConfigured(env: Env): boolean {
  return Boolean((env as WorkerEnv).DEVICE_COORDINATOR);
}
// Paired-device operations use the existing authenticated per-device WSS routing.
// The paired Agent, not a temporary Worker secret, opts into write/Shell.
const SECURE_INPUT_TOOL_NAMES = ["request_secure_input", "get_secure_input_status", "cancel_secure_input"] as const;
const OWNER_TOOLS = new Set(["list_devices", "device_rename", "revoke_device", ...SECURE_INPUT_TOOL_NAMES]);
function deviceCoordinator(env: Env): DurableObjectStub | null {
  const ns = (env as WorkerEnv).DEVICE_COORDINATOR;
  return ns ? ns.get(ns.idFromName("single-owner-v2")) : null;
}

function pairedReadErrorMessage(tool: string, code: unknown): string {
  if (code === "offline") {
    return "The requested device is unavailable: it is offline or has no current authenticated session.";
  }
  if (code === "busy") {
    return "The device is busy handling other reads; retry later.";
  }
  if (code === "timeout") {
    return "The remote read timed out; no result was confirmed.";
  }
  if (code === "unauthorized") {
    return "The device session changed or is no longer authorized.";
  }
  if (code === "bad_request") {
    return "The requested read was rejected.";
  }
  if (code === "result_too_large") {
    return "The remote read exceeds the response budget; request fewer lines or files.";
  }
  if (code === "read_failed") {
    if (tool === "list_directory") {
      return "The remote directory listing failed; check the path and the Agent account's read permissions.";
    }
    if (tool === "stat_file") {
      return "The remote file information request failed; check the path and the Agent account's read permissions.";
    }
    if (tool === "search_files" || tool === "search_next" || tool === "stop_search") {
      return "The remote search request failed or its search session is no longer available.";
    }
    if (tool === "list_sessions" || tool === "read_session_output") {
      return "The managed-session request failed; this Agent may not have Shell/session access enabled.";
    }
    return "The remote file read failed; check the path and the Agent account's read permissions.";
  }
  return "The requested device is unavailable.";
}

const DEVICE_READ_TOOLS = new Set(["read_file", "read_files", "list_directory", "stat_file", "search_files", "search_next", "stop_search", "list_sessions", "read_session_output"]);
const AGENT_READ_TOOLS = new Set(["read_file", "read_multiple_files", "list_directory", "get_file_info", "start_search", "get_more_search_results", "stop_search", "list_sessions", "read_process_output"]);

async function callPairedDeviceRead(env: Env, id: unknown, name: string, args: unknown): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return toolError(id, "The requested tool call was rejected.");
  }
  const { device_id, ...readArgs } = args as Record<string, unknown>;
  if (typeof device_id !== "string" || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(device_id)) {
    return toolError(id, "An explicit valid device_id is required.");
  }
  const parsed = parseLocalCall(name, readArgs);
  if (!parsed || !AGENT_READ_TOOLS.has(parsed.tool)) {
    return toolError(id, "The requested tool call was rejected.");
  }
  const owner = deviceCoordinator(env);
  if (!owner) return toolError(id, "The requested device is unavailable.");
  try {
    const response = await owner.fetch("https://device.internal/read", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id, tool: parsed.tool, arguments: upstreamArguments(parsed) }),
    });
    if (!response.ok) {
      if (response.status === 400) {
        return toolError(id, pairedReadErrorMessage(name, "bad_request"));
      }
      if (response.status === 503) {
        let code: unknown;
        try {
          const failure = await response.json() as { error?: unknown };
          code = failure.error;
        } catch { /* Unknown response bodies never cross the public boundary. */ }
        return toolError(id, pairedReadErrorMessage(name, code));
      }
      return toolError(id, "The requested device is unavailable.");
    }
    const result = await response.json() as { status?: unknown; text?: unknown };
    if (result.status !== "completed" || typeof result.text !== "string" || new TextEncoder().encode(result.text).byteLength > protocolLimits.messageBytes) {
      return toolError(id, "The remote file read failed.");
    }
    return toolText(id, result.text);
  } catch { return toolError(id, "The requested device is unavailable."); }
}

const REVOKE_DEVICE_TOOL = {
  name: "revoke_device",
  title: "Revoke a paired device",
  description: "Permanently reject a paired identity and attempt to close its WSS. Agent-owned processes are not confirmed stopped.",
  inputSchema: {
    type: "object",
    properties: { device_id: { type: "string", description: "Exact paired device ID" } },
    required: ["device_id"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

async function revokePairedDevice(env: Env, id: unknown, args: unknown): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args) ||
      Object.keys(args).length !== 1 || typeof (args as { device_id?: unknown }).device_id !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test((args as { device_id: string }).device_id)) {
    return toolError(id, "Invalid device revocation request.");
  }
  const owner = deviceCoordinator(env);
  if (!owner) return toolError(id, "Device revocation is disabled.");
  try {
    const response = await owner.fetch("https://device.internal/revoke", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(args),
    });
    if (!response.ok) return toolError(id, "Device revocation was not confirmed.");
    return toolText(id, JSON.stringify(await response.json()));
  } catch { return toolError(id, "Device revocation was not confirmed."); }
}


const DEVICE_RENAME_TOOL = {
  name: "device_rename",
  title: "Rename a paired device",
  description: "Change only the display label of an approved device. Use the exact full device_id from list_devices; duplicate names are allowed and do not identify a unique device.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Exact full device UUID, never a label or shortened ID" },
      name: { type: "string", minLength: 1, maxLength: 64, description: "New display label" },
    },
    required: ["device_id", "name"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
} as const;

async function renamePairedDevice(env: Env, id: unknown, args: unknown): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args)) return toolError(id, "Invalid device rename request.");
  const record = args as Record<string, unknown>;
  if (Object.keys(record).length !== 2 || typeof record.device_id !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(record.device_id) ||
      typeof record.name !== "string" || record.name.length < 1 || record.name.length > 64 ||
      record.name.trim() !== record.name || /[\x00-\x1f]/.test(record.name)) {
    return toolError(id, "Invalid device rename request.");
  }
  const owner = deviceCoordinator(env);
  if (!owner) return toolError(id, "Device renaming is disabled.");
  try {
    const response = await owner.fetch("https://device.internal/rename", {
      method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(record),
    });
    if (!response.ok) return toolError(id, "Device rename was rejected or the device is no longer approved.");
    return toolText(id, JSON.stringify(await response.json()));
  } catch { return toolError(id, "Device renaming is unavailable."); }
}

// T07 staged file/command capability; managed-session actions remain disabled.
const DEVICE_OPERATION_TOOLS = new Set(["write_file", "create_directory", "replace_text", "move_file", "delete_file", "run_command", "send_input", "stop_session", "get_operation_status"]);
const AGENT_OPERATION_TOOLS = new Set(["write_file", "create_directory", "edit_block", "move_file", "delete_file", "start_process", "interact_with_process", "force_terminate", "get_operation_status"]);
async function callPairedDeviceOperation(env: Env, id: unknown, name: string, args: unknown): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return toolError(id, "The requested operation was rejected.");
  }
  const { device_id, ...localArgs } = args as Record<string, unknown>;
  if (typeof device_id !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(device_id)) {
    return toolError(id, "An explicit valid device_id is required.");
  }
  const parsed = parseLocalCall(name, localArgs);
  if (!parsed || !AGENT_OPERATION_TOOLS.has(parsed.tool)) {
    return toolError(id, "The requested operation was rejected.");
  }
  const operationId = callOperationId(parsed);
  if (!operationId) return toolError(id, "A valid operation_id is required.");
  const owner = deviceCoordinator(env);
  if (!owner) return toolError(id, "The requested device is unavailable.");
  try {
    const response = await owner.fetch("https://device.internal/operation", {
      method: "POST", headers: { "content-type": "application/json" },
      body: JSON.stringify({ device_id, tool: parsed.tool,
        operation_id: operationId,
        arguments: upstreamArguments(parsed) }),
    });
    if (!response.ok) {
      if (response.status === 503 && parsed.tool !== "get_operation_status") {
        let reason: unknown;
        try {
          reason = (await response.json() as { error?: unknown }).error;
        } catch { /* Unrecognized DO failures never imply safe retry. */ }
        // Only the trusted DO's preflight busy/offline failures are known
        // to precede socket dispatch. Every other failure remains Unknown.
        if (reason === "busy" || reason === "offline") {
          return toolText(id, JSON.stringify({
            operation_id: operationId, status: reason, not_dispatched: true,
          }));
        }
      }
      return toolText(id, JSON.stringify({ operation_id: operationId,
        status: parsed.tool === "get_operation_status" ? "unavailable" : "timeout_unknown" }));
    }
    const result = await response.json() as Record<string, unknown>;
    if (result.operation_id !== operationId || typeof result.status !== "string") {
      return toolText(id, JSON.stringify({ operation_id: operationId, status: "timeout_unknown" }));
    }
    // A mutating Agent call may already have committed before losing its
    // response. Never expose "unavailable"/"unknown" as a safe-to-retry
    // outcome; recover only by querying this same operation_id.
    if (parsed.tool !== "get_operation_status" &&
        (result.status === "unavailable" || result.status === "unknown")) {
      return toolText(id, JSON.stringify({ operation_id: operationId, status: "timeout_unknown" }));
    }
    return toolText(id, JSON.stringify(result));
  } catch {
    return toolText(id, JSON.stringify({ operation_id: operationId,
      status: parsed.tool === "get_operation_status" ? "unavailable" : "timeout_unknown" }));
  }
}

const LIST_DEVICES_TOOL = {
  name: "list_devices",
  title: "List paired devices",
  description: "List approved paired devices and full UUIDs with online status, OS/runtime and grant metadata. capability_hints are advisory Agent-reported file read/write/Shell support, or unknown when old/offline/stale; they never grant permissions. Duplicate names require an explicit full device_id. Does not execute commands.",
  inputSchema: { type: "object", properties: {}, additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

async function listPairedDevices(env: Env, id: unknown, args: unknown): Promise<Response> {
  if (!args || typeof args !== "object" || Array.isArray(args) || Object.keys(args).length !== 0) {
    return toolError(id, "The device list request was rejected.");
  }
  const owner = deviceCoordinator(env);
  if (!owner) return toolError(id, "Device listing is disabled.");
  try {
    const response = await owner.fetch("https://device.internal/devices", {
      method: "POST", headers: { "content-type": "application/json" }, body: "{}",
    });
    if (!response.ok) return toolError(id, "Device listing is unavailable.");
    return toolText(id, JSON.stringify(await response.json()));
  } catch { return toolError(id, "Device listing is unavailable."); }
}

const SECURE_INPUT_TARGET_SCHEMAS = [
  { type: "object", properties: { kind: { const: "task_process" }, session_id: { type: "string", format: "uuid" }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "session_id", "name"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "task_process" }, session_id: { type: "string", format: "uuid" }, fields: { type: "array", minItems: 1, items: { type: "object", properties: { id: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" }, label: { type: "string", minLength: 1, maxLength: 256 }, type: { type: "string", enum: ["text", "password"] } }, required: ["id", "label", "type"], additionalProperties: false } } }, required: ["kind", "session_id", "fields"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "github_repository_secret" }, repository: { type: "string" }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "repository", "name"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "github_environment_secret" }, repository: { type: "string" }, environment: { type: "string" }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "repository", "environment", "name"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "github_repository_variable" }, repository: { type: "string" }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "repository", "name"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "github_environment_variable" }, repository: { type: "string" }, environment: { type: "string" }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "repository", "environment", "name"], additionalProperties: false },
  { type: "object", properties: { kind: { const: "cloudflare_worker_secret" }, account_id: { type: "string", pattern: "^[a-f0-9]{32}$" }, worker_name: { type: "string" }, environment: { type: "string" }, mode: { type: "string", enum: ["deploy", "version"] }, name: { type: "string", pattern: "^[A-Z_][A-Z0-9_]{0,99}$" } }, required: ["kind", "account_id", "worker_name", "environment", "mode", "name"], additionalProperties: false },
] as const;

const REQUEST_SECURE_INPUT_TOOL = {
  name: "request_secure_input",
  title: "Request one-time secure input",
  description: "Create a short-lived, one-time credential input request. Pass only non-sensitive purpose, target and execution metadata; NEVER include the secret value. The returned RCA link requires the configured Clerk Owner session. The target Agent preflights the provider identity and exact resource before the request is created.",
  inputSchema: {
    type: "object",
    properties: {
      purpose: { type: "string", minLength: 1, maxLength: 256 },
      is_production: { type: "boolean", default: true, description: "Defaults to production. Set false only when the exact target is verified to be non-production; the Owner must still confirm the target in the secure input page." },
      execution: { type: "object", properties: { device_id: { type: "string", format: "uuid" } }, required: ["device_id"], additionalProperties: false },
      target: { oneOf: SECURE_INPUT_TARGET_SCHEMAS },
      presentation: { type: "object", description: "Optional non-sensitive task input display text. Never include actual credentials or secret examples.", properties: {
        label: { type: "string", minLength: 1, maxLength: 256, description: "Friendly label for a scalar task input only; forms already declare each label." },
        placeholders: { type: "object", minProperties: 1, additionalProperties: { type: "string", minLength: 1, maxLength: 256 }, description: "Empty-field hints keyed by the existing task name or field ID; hints are not validation rules." },
      }, minProperties: 1, additionalProperties: false },
    },
    required: ["purpose", "execution", "target"],
    additionalProperties: false,
    // The server parser intentionally accepts presentation metadata only for
    // task_process targets. Keep the published MCP schema aligned so provider
    // requests cannot be formed with an argument the server will reject.
    allOf: [{
      if: {
        required: ["target"],
        properties: { target: { required: ["kind"], properties: { kind: { const: "task_process" } } } },
      },
      then: {},
      else: { not: { required: ["presentation"] } },
    }],
  },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
} as const;

const GET_SECURE_INPUT_STATUS_TOOL = {
  name: "get_secure_input_status",
  title: "Get secure input status",
  description: "Read metadata-only status for a one-time secure input request. Never returns the submitted value.",
  inputSchema: { type: "object", properties: { request_id: { type: "string", format: "uuid" } }, required: ["request_id"], additionalProperties: false },
  annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

const CANCEL_SECURE_INPUT_TOOL = {
  name: "cancel_secure_input",
  title: "Cancel pending secure input",
  description: "Cancel a request only while it is pending. Once consumed/dispatched, it cannot be cancelled or replayed; query the same request_id and treat uncertain outcomes as unknown.",
  inputSchema: { type: "object", properties: { request_id: { type: "string", format: "uuid" } }, required: ["request_id"], additionalProperties: false },
  annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
} as const;

async function callSecureInputTool(
  request: Request, env: Env, id: unknown, name: string, args: unknown,
): Promise<Response> {
  const owner = deviceCoordinator(env);
  const config = env as WorkerEnv;
  if (!owner || !clerkOwnerConfigured(config)) {
    return toolError(id, "Clerk Owner secure input is not configured.");
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) return toolError(id, "Invalid secure input request.");
  const record = args as Record<string, unknown>;
  const requestId = record.request_id;
  if (name === "request_secure_input") {
    if (Object.keys(record).some(key => !["execution", "purpose", "target", "is_production", "presentation"].includes(key)) ||
        !["execution", "purpose", "target"].every(key => Object.hasOwn(record, key)) ||
        (Object.hasOwn(record, "is_production") && typeof record.is_production !== "boolean")) {
      return toolError(id, "Invalid secure input request.");
    }
  } else if (Object.keys(record).length !== 1 || typeof requestId !== "string" ||
      !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(requestId)) {
    return toolError(id, "Invalid secure input request.");
  }
  const route = name === "request_secure_input" ? "request" : name === "get_secure_input_status" ? "status" : "cancel";
  const payload = name === "request_secure_input"
    ? { request: record }
    : { ...(isLegacyOwnerUserId(config.CLERK_OWNER_USER_ID) ? { owner_user_id: config.CLERK_OWNER_USER_ID } : {}), request_id: requestId };
  try {
    const response = await owner.fetch("https://device.internal/secure-input/" + route, {
      method: "POST", headers: { "content-type": "application/json", "cache-control": "no-store" },
      body: JSON.stringify(payload),
    });
    const result = await response.json() as Record<string, unknown>;
    if (!response.ok) return toolError(id, "Secure input request failed: " + String(result.error ?? "unavailable"));
    if (name === "request_secure_input") {
      if (typeof result.request_id !== "string") return toolError(id, "Secure input request was not confirmed.");
      result.input_url = new URL("/secure-input/" + result.request_id, clerkOwnerOrigin).toString();
    }
    return toolText(id, JSON.stringify(result));
  } catch { return toolError(id, "Secure input service is unavailable."); }
}


import {
  parseFileInfo,
  parseListDirectory,
  parseLocalRead,
  parseReadMultiple,
  parseSearchSessionId,
  parseSearchStart,
  parseLocalWriteFile,
  parseLocalCreateDirectory,
  parseLocalEditBlock,
  parseLocalMoveFile,
  parseLocalDeleteFile,
  parseOperationId,
  parseStartProcess,
  parseLocalProcessOutput,
  parseListSessions,
  parseLocalProcessInteraction,
  parseLocalProcessTermination,
  type LocalFileInfo,
  type LocalListDirectory,
  type LocalRead,
  type LocalReadMultiple,
  type LocalSearch,
  type LocalWriteFile,
  type LocalCreateDirectory,
  type LocalEditBlock,
  type LocalMoveFile,
  type LocalDeleteFile,
  type OperationId,
  type SearchSessionId,
  type LocalStartProcess,
  type LocalProcessOutput,
  type LocalProcessInteraction,
  type LocalProcessTermination,
} from "./local-read.ts";

const MAX_MCP_BODY_BYTES = protocolLimits.messageBytes;
const SERVER_NAME = "remote-control-mcp-worker";
const SERVER_VERSION = "0.0.0";
const PROTOCOL_VERSION = "2025-11-25";
const SUPPORTED_PROTOCOL_VERSIONS = new Set([
  "2024-11-05",
  "2025-03-26",
  "2025-06-18",
  "2025-11-25",
]);

const READ_FILE_TOOL = {
  name: "read_file",
  title: "Read local file",
  description:
    "Read a local file on the explicitly authorized paired device under its Agent account's OS permissions. Provide a native local path. Default: UTF-8 lines. For binary or large files, set encoding to base64; continue with next_offset and file_stamp from the previous page until eof. URL fetches are not supported.",
  inputSchema: {
    type: "object",
    properties: {
      path: {
        type: "string",
        description: "Local filesystem path. URL schemes are rejected.",
      },
      device_id: { type: "string", description: "Explicit authorized device ID; required for every device operation." },
      offset: {
        type: "integer",
        minimum: -100_000,
        maximum: Number.MAX_SAFE_INTEGER,
        description: "0-based line offset (-100000 to 1000000), or byte offset (nonnegative) with base64. Negative line offsets read from the end.",
      },
      length: {
        type: "integer",
        minimum: 1,
        maximum: protocolLimits.fileReadPageBytes,
        description: `Maximum lines (1–1000, default 1000), or bytes (1–${protocolLimits.fileReadPageBytes}, default ${protocolLimits.fileReadPageBytes}) with base64.`,
      },
      encoding: { type: "string", enum: ["base64"], description: "Optional byte-range mode returning exact bytes as base64 in a JSON page." },
      file_stamp: { type: "string", pattern: "^[a-f0-9]{64}$", description: "In base64 mode, copy the first page's stamp into subsequent calls; changed files are rejected." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: {
    title: "Read local file",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const READ_MULTIPLE_TOOL = {
  name: "read_files",
  title: "Read local files",
  description:
    "Read up to 8 local files. Combined output is capped. URL fetches are not supported.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      paths: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: { type: "string" },
        description: "Local filesystem paths. URL schemes are rejected.",
      },
    },
    required: ["paths"],
    additionalProperties: false,
  },
  annotations: {
    title: "Read local files",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const LIST_DIRECTORY_TOOL = {
  name: "list_directory",
  title: "List local directory",
  description:
    "List a local directory. Depth 1 returns immediate entries. Depth may be at most 3. Symbolic links are not followed. Output is capped.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      path: { type: "string", description: "Local directory path. URL schemes are rejected." },
      depth: { type: "integer", minimum: 1, maximum: 3, description: "Optional directory depth, from 1 to 3." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: {
    title: "List local directory",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const FILE_INFO_TOOL = {
  name: "stat_file",
  title: "Read local file info",
  description: "Return type, size, mode, and modification time for a local path. File contents are not returned.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      path: { type: "string", description: "Local filesystem path. URL schemes are rejected." },
    },
    required: ["path"],
    additionalProperties: false,
  },
  annotations: {
    title: "Read local file info",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const START_SEARCH_TOOL = {
  name: "search_files",
  title: "Search local files",
  description:
    "Search local file and directory names or literal, case-sensitive text in files. Results are paged. The Agent bounds depth, files, bytes, results, active searches, and lifetime; symbolic links are not followed.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      path: { type: "string", description: "Local directory path to search. URL schemes are rejected." },
      pattern: { type: "string", minLength: 1, maxLength: 256, description: "Literal case-sensitive substring." },
      search_type: { type: "string", enum: ["filename", "content"] },
    },
    required: ["path", "pattern", "search_type"],
    additionalProperties: false,
  },
  annotations: {
    title: "Search local files",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const GET_MORE_SEARCH_RESULTS_TOOL = {
  name: "search_next",
  title: "Get more search results",
  description: "Fetch the next fixed-size page from an active local search session.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      session_id: { type: "string", format: "uuid" },
    },
    required: ["session_id"],
    additionalProperties: false,
  },
  annotations: {
    title: "Get more search results",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const STOP_SEARCH_TOOL = {
  name: "stop_search",
  title: "Stop local search",
  description: "Stop an active local search and release its traversal resources.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      session_id: { type: "string", format: "uuid" },
    },
    required: ["session_id"],
    additionalProperties: false,
  },
  annotations: {
    title: "Stop local search",
    readOnlyHint: true,
    destructiveHint: false,
    openWorldHint: false,
  },
} as const;

const WRITE_FILE_TOOL = {
  name: "write_file",
  title: "Write local file",
  description:
    "Rewrite or append a local file. Supply a stable operation_id and reuse it only for the same intent after a lost response; use a new ID for a new intent. Query get_operation_status with the same ID before considering a retry.",
  inputSchema: {
    type: "object",
    properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." },
      operation_id: { type: "string", minLength: 1, maxLength: 128, description: "Stable ID for this exact write intent." },
      path: { type: "string" },
      content: { type: "string", maxLength: protocolLimits.fileWriteBytes, description: "UTF-8 text up to the bounded internal request size." },
      mode: { type: "string", enum: ["rewrite", "append"] },
    },
    required: ["operation_id", "path", "content", "mode"],
    additionalProperties: false,
  },
  annotations: { title: "Write local file", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

const CREATE_DIRECTORY_TOOL = {
  name: "create_directory", title: "Create local directory",
  description: "Create one local directory. Use a stable operation_id for this exact intent and query get_operation_status after an uncertain response.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, path: { type: "string" } }, required: ["operation_id", "path"], additionalProperties: false },
  annotations: { title: "Create local directory", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

const EDIT_BLOCK_TOOL = {
  name: "replace_text", title: "Replace text in local file",
  description: "Replace exact text occurrences in a local UTF-8 file. expected_replacements defaults to 1; the file is unchanged if the count differs. Use a stable operation_id and query status after an uncertain response.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, file_path: { type: "string" }, old_string: { type: "string", minLength: 1, maxLength: protocolLimits.fileWriteBytes }, new_string: { type: "string", maxLength: protocolLimits.fileWriteBytes }, expected_replacements: { type: "integer", minimum: 1, maximum: 1000 } }, required: ["operation_id", "file_path", "old_string", "new_string"], additionalProperties: false },
  annotations: { title: "Replace text in local file", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

const MOVE_FILE_TOOL = {
  name: "move_file", title: "Move or rename local file",
  description: "Move or rename a local regular file on the same filesystem to a destination that does not already exist. Use a stable operation_id and query status after an uncertain response.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, source: { type: "string" }, destination: { type: "string" } }, required: ["operation_id", "source", "destination"], additionalProperties: false },
  annotations: { title: "Move or rename local file", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

const DELETE_FILE_TOOL = {
  name: "delete_file",
  title: "Delete local file",
  description: "Delete a regular file only (not a directory or symlink). Requires operation_id; query get_operation_status if the response is uncertain.",
  inputSchema: {
    type: "object",
    properties: {
      device_id: { type: "string", description: "Explicit authorized device ID; required." },
      operation_id: { type: "string", minLength: 1, maxLength: 128 },
      path: { type: "string" },
    },
    required: ["operation_id", "path"],
    additionalProperties: false,
  },
  annotations: { title: "Delete local file", readOnlyHint: false, destructiveHint: true, openWorldHint: false },
} as const;

const GET_OPERATION_STATUS_TOOL = {
  name: "get_operation_status",
  title: "Get operation status",
  description: "Query a previously submitted operation by its stable operation_id. This only reads the local receipt and never dispatches work.",
  inputSchema: {
    type: "object",
    properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 } },
    required: ["operation_id"],
    additionalProperties: false,
  },
  annotations: { title: "Get operation status", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

const START_PROCESS_TOOL = {
  name: "run_command", title: "Start development command",
  description: "Start a development command under the authorized Agent account using its configured shell on Linux/macOS or Windows PowerShell on native Windows. Commands have that OS account's permissions; the current working directory is not a security sandbox. Every start requires a stable operation_id; after an uncertain response, query that ID before a new intent. A running command returns an Agent-owned session_id.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, command: { type: "string", minLength: 1, maxLength: 8192 }, timeout_ms: { type: "integer", minimum: 0, maximum: 30000, description: "Maximum time to wait before returning a running session; defaults to 1000 ms." } }, required: ["operation_id", "command"], additionalProperties: false },
  annotations: { title: "Start development command", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const;

const LIST_SESSIONS_TOOL = {
  name: "list_sessions", title: "List managed sessions",
  description: "List only development command sessions started and tracked by this Agent. Completed sessions are retained for a bounded period.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." } }, additionalProperties: false },
  annotations: { title: "List managed sessions", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

const READ_PROCESS_OUTPUT_TOOL = {
  name: "read_session_output", title: "Read managed session output",
  description: "Read a bounded byte page from a session started by this Agent. Includes session state, next offset, truncation, and EOF. Stale or unknown session IDs are rejected.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, session_id: { type: "string", format: "uuid" }, offset: { type: "integer", minimum: 0, maximum: 262144 }, length: { type: "integer", minimum: 1, maximum: 65536 } }, required: ["session_id"], additionalProperties: false },
  annotations: { title: "Read managed session output", readOnlyHint: true, destructiveHint: false, openWorldHint: false },
} as const;

const INTERACT_WITH_PROCESS_TOOL = {
  name: "send_input", title: "Send input to managed session",
  description: "Send a bounded UTF-8 input page to a session started by this Agent. Each input requires a stable operation_id; uncertain input is never replayed. Only a currently tracked session can receive input.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, session_id: { type: "string", format: "uuid" }, input: { type: "string", minLength: 1, maxLength: 8192 } }, required: ["operation_id", "session_id", "input"], additionalProperties: false },
  annotations: { title: "Send input to managed session", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const;

const FORCE_TERMINATE_TOOL = {
  name: "stop_session", title: "Stop managed session",
  description: "Stop only a session started and still owned by this Agent. For daily-browser sharing, use the exact MCP connection session ID returned by discovery to disconnect without closing the user-owned browser. Uses a graceful signal followed by bounded escalation after rechecking the same process identity. A stale or unverified session is rejected.",
  inputSchema: { type: "object", properties: { device_id: { type: "string", description: "Explicit authorized device ID; required." }, operation_id: { type: "string", minLength: 1, maxLength: 128 }, session_id: { type: "string", format: "uuid" } }, required: ["operation_id", "session_id"], additionalProperties: false },
  annotations: { title: "Stop managed session", readOnlyHint: false, destructiveHint: true, openWorldHint: true },
} as const;

const LOCAL_TOOLS = [
  READ_FILE_TOOL,
  READ_MULTIPLE_TOOL,
  LIST_DIRECTORY_TOOL,
  FILE_INFO_TOOL,
  START_SEARCH_TOOL,
  GET_MORE_SEARCH_RESULTS_TOOL,
  STOP_SEARCH_TOOL,
  WRITE_FILE_TOOL,
  CREATE_DIRECTORY_TOOL,
  EDIT_BLOCK_TOOL,
  MOVE_FILE_TOOL,
  DELETE_FILE_TOOL,
  GET_OPERATION_STATUS_TOOL,
  START_PROCESS_TOOL,
  LIST_SESSIONS_TOOL,
  READ_PROCESS_OUTPUT_TOOL,
  INTERACT_WITH_PROCESS_TOOL,
  FORCE_TERMINATE_TOOL,
];

function isKnownTool(name: unknown): boolean {
  // Only the curated public names are reachable. Private Agent method names
  // cannot be supplied directly to bypass argument validation or authorization.
  return typeof name === "string" && LOCAL_TOOLS.some((tool) => tool.name === name);
}

const SAFE_EVENTS = new Set([
  "portal_auth_not_configured",
  "invalid_origin",
  "unauthorized",
  "rejected",
  "device_not_configured",
  "device_unavailable",
  "read_completed",
  "read_failed",
  "list_completed",
  "list_failed",
  "info_completed",
  "info_failed",
  "search_completed",
  "search_failed",
  "search_stopped",
  "write_completed",
  "write_failed",
  "directory_completed",
  "directory_failed",
  "edit_completed",
  "edit_failed",
  "move_completed",
  "move_failed",
  "delete_completed",
  "delete_failed",
  "operation_conflict",
  "not_found",
  "process_started",
  "process_failed",
  "process_listed",
  "process_output_read",
  "process_input_sent",
  "process_terminated",
  "process_action_failed",
]);

function log(event: string): void {
  if (!SAFE_EVENTS.has(event)) return;
  console.log(JSON.stringify({ service: SERVER_NAME, event }));
}

function jsonError(status: number, code: string, message: string): Response {
  return Response.json(
    { error: code, message },
    {
      status,
      headers: {
        "cache-control": "no-store",
        ...(status === 401 ? { "www-authenticate": "Bearer" } : {}),
      },
    },
  );
}

function rpc(id: unknown, result: unknown, status = 200): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, result },
    { status, headers: { "cache-control": "no-store" } },
  );
}

function rpcError(id: unknown, code: number, message: string): Response {
  return Response.json(
    { jsonrpc: "2.0", id: id ?? null, error: { code, message } },
    { headers: { "cache-control": "no-store" } },
  );
}

function toolError(id: unknown, message: string): Response {
  return rpc(id, {
    content: [{ type: "text", text: message }],
    isError: true,
  });
}

function toolText(id: unknown, text: string): Response {
  return rpc(id, {
    content: [{ type: "text", text }],
    isError: false,
  });
}

async function readBounded(
  source: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  maxBytes: number,
): Promise<string | null> {
  const declared = source.headers.get("content-length");
  if (declared !== null && Number(declared) > maxBytes) return null;
  if (!source.body) return "";

  const reader = source.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!value) continue;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel();
      return null;
    }
    chunks.push(value);
  }

  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder().decode(merged);
}

type LocalCall =
  | { tool: "read_file"; arguments: LocalRead }
  | { tool: "read_multiple_files"; arguments: LocalReadMultiple }
  | { tool: "list_directory"; arguments: LocalListDirectory }
  | { tool: "get_file_info"; arguments: LocalFileInfo }
  | { tool: "start_search"; arguments: LocalSearch }
  | { tool: "get_more_search_results" | "stop_search"; arguments: SearchSessionId }
  | { tool: "write_file"; arguments: LocalWriteFile }
  | { tool: "create_directory"; arguments: LocalCreateDirectory }
  | { tool: "edit_block"; arguments: LocalEditBlock }
  | { tool: "move_file"; arguments: LocalMoveFile }
  | { tool: "delete_file"; arguments: LocalDeleteFile }
  | { tool: "get_operation_status"; arguments: OperationId }
  | { tool: "start_process"; arguments: LocalStartProcess }
  | { tool: "list_sessions"; arguments: Record<string, never> }
  | { tool: "read_process_output"; arguments: LocalProcessOutput }
  | { tool: "interact_with_process"; arguments: LocalProcessInteraction }
  | { tool: "force_terminate"; arguments: LocalProcessTermination };

function callOperationId(call: LocalCall): string | undefined {
  if (call.tool === "get_operation_status") return call.arguments.operationId;
  if (call.tool === "write_file" || call.tool === "create_directory" || call.tool === "edit_block" || call.tool === "move_file" || call.tool === "delete_file") return call.arguments.operationId;
  if (call.tool === "start_process") return call.arguments.operationId;
  if (call.tool === "interact_with_process" || call.tool === "force_terminate") return call.arguments.operationId;
  return undefined;
}

function upstreamArguments(call: LocalCall): Record<string, unknown> {
  if (call.tool === "read_file") {
    const args: Record<string, string | number> = { path: call.arguments.path };
    if (call.arguments.offset !== undefined) args.offset = call.arguments.offset;
    if (call.arguments.length !== undefined) args.length = call.arguments.length;
    if (call.arguments.encoding !== undefined) args.encoding = call.arguments.encoding;
    if (call.arguments.file_stamp !== undefined) args.file_stamp = call.arguments.file_stamp;
    return args;
  }
  if (call.tool === "read_multiple_files") return { paths: call.arguments.paths };
  if (call.tool === "list_directory") return { path: call.arguments.path, depth: call.arguments.depth };
  if (call.tool === "get_file_info") return { path: call.arguments.path };
  if (call.tool === "start_search") {
    return { path: call.arguments.path, pattern: call.arguments.pattern, search_type: call.arguments.searchType };
  }
  if (call.tool === "write_file") {
    return {
      path: call.arguments.path,
      content: call.arguments.content,
      mode: call.arguments.mode,
    };
  }
  if (call.tool === "create_directory") return { path: call.arguments.path };
  if (call.tool === "edit_block") return { file_path: call.arguments.filePath, old_string: call.arguments.oldString, new_string: call.arguments.newString, expected_replacements: call.arguments.expectedReplacements };
  if (call.tool === "move_file") return { source: call.arguments.source, destination: call.arguments.destination };
  if (call.tool === "delete_file") return { path: call.arguments.path };
  if (call.tool === "get_operation_status") return { operation_id: call.arguments.operationId };
  if (call.tool === "start_process") return { command: call.arguments.command, timeout_ms: call.arguments.timeoutMs };
  if (call.tool === "list_sessions") return {};
  if (call.tool === "read_process_output") return { session_id: call.arguments.sessionId, offset: call.arguments.offset, length: call.arguments.length };
  if (call.tool === "interact_with_process") return { session_id: call.arguments.sessionId, input: call.arguments.input };
  if (call.tool === "force_terminate") return { session_id: call.arguments.sessionId };
  return { session_id: call.arguments.sessionId };
}

const PUBLIC_TO_AGENT_TOOL: Record<string, string> = {
  "read_files": "read_multiple_files",
  "stat_file": "get_file_info",
  "search_files": "start_search",
  "search_next": "get_more_search_results",
  "replace_text": "edit_block",
  "run_command": "start_process",
  "read_session_output": "read_process_output",
  "send_input": "interact_with_process",
  "stop_session": "force_terminate",
};
// The Agent protocol and persisted tool_name stay stable across public MCP renames.
const AGENT_TO_PUBLIC_TOOL: Record<string, string> = Object.fromEntries(
  Object.entries(PUBLIC_TO_AGENT_TOOL).map(([publicName, agentName]) => [agentName, publicName]),
);

function parseLocalCall(name: unknown, args: unknown): LocalCall | null {
  // Keep the private Agent protocol and existing receipt names stable.
  if (typeof name === "string") name = PUBLIC_TO_AGENT_TOOL[name] ?? name;
  if (name === "read_file") {
    const read = parseLocalRead(args);
    return read ? { tool: "read_file", arguments: read } : null;
  }
  if (name === "read_multiple_files") {
    const read = parseReadMultiple(args);
    return read ? { tool: "read_multiple_files", arguments: read } : null;
  }
  if (name === "list_directory") {
    const list = parseListDirectory(args);
    return list ? { tool: "list_directory", arguments: list } : null;
  }
  if (name === "get_file_info") {
    const info = parseFileInfo(args);
    return info ? { tool: "get_file_info", arguments: info } : null;
  }
  if (name === "start_search") {
    const search = parseSearchStart(args);
    return search ? { tool: "start_search", arguments: search } : null;
  }
  if (name === "get_more_search_results" || name === "stop_search") {
    const session = parseSearchSessionId(args);
    return session ? { tool: name, arguments: session } : null;
  }
  if (name === "write_file") {
    const write = parseLocalWriteFile(args);
    return write ? { tool: "write_file", arguments: write } : null;
  }
  if (name === "create_directory") {
    const operation = parseLocalCreateDirectory(args);
    return operation ? { tool: "create_directory", arguments: operation } : null;
  }
  if (name === "edit_block") {
    const operation = parseLocalEditBlock(args);
    return operation ? { tool: "edit_block", arguments: operation } : null;
  }
  if (name === "move_file") {
    const operation = parseLocalMoveFile(args);
    return operation ? { tool: "move_file", arguments: operation } : null;
  }
  if (name === "delete_file") {
    const operation = parseLocalDeleteFile(args);
    return operation ? { tool: "delete_file", arguments: operation } : null;
  }
  if (name === "get_operation_status") {
    const operation = parseOperationId(args);
    return operation ? { tool: "get_operation_status", arguments: operation } : null;
  }
  if (name === "start_process") {
    const process = parseStartProcess(args);
    return process ? { tool: "start_process", arguments: process } : null;
  }
  if (name === "list_sessions") {
    return parseListSessions(args) ? { tool: "list_sessions", arguments: {} } : null;
  }
  if (name === "read_process_output") {
    const output = parseLocalProcessOutput(args);
    return output ? { tool: "read_process_output", arguments: output } : null;
  }
  if (name === "interact_with_process") {
    const interaction = parseLocalProcessInteraction(args);
    return interaction ? { tool: "interact_with_process", arguments: interaction } : null;
  }
  if (name === "force_terminate") {
    const termination = parseLocalProcessTermination(args);
    return termination ? { tool: "force_terminate", arguments: termination } : null;
  }
  return null;
}

function failureMessage(tool: LocalCall["tool"]): string {
  if (tool === "list_directory") return "The directory list failed.";
  if (tool === "get_file_info") return "The file info request failed.";
  if (tool === "start_search") return "The search could not be completed.";
  if (tool === "get_more_search_results" || tool === "stop_search") return "The search session is unavailable.";
  if (tool === "read_process_output") return "The managed session is unavailable.";
  if (tool === "interact_with_process" || tool === "force_terminate") return "The managed session action failed.";
  return "The file read failed.";
}

async function handleMcp(request: Request, env: Env): Promise<Response> {
  const raw = await readBounded(request, MAX_MCP_BODY_BYTES);
  if (raw === null) return rpcError(null, -32600, "Invalid request.");

  let message: unknown;
  try {
    message = JSON.parse(raw) as unknown;
  } catch {
    return rpcError(null, -32700, "Parse error.");
  }

  if (message === null || typeof message !== "object" || Array.isArray(message)) {
    return rpcError(null, -32600, "Invalid request.");
  }

  const rpcMessage = message as { id?: unknown; method?: unknown; params?: unknown };
  if (rpcMessage.id === undefined) {
    return new Response(null, { status: 202, headers: { "cache-control": "no-store" } });
  }
  if (typeof rpcMessage.method !== "string") return rpcError(rpcMessage.id, -32600, "Invalid request.");

  if (rpcMessage.method === "initialize") {
    const params = rpcMessage.params;
    const requested =
      params !== null && typeof params === "object"
        ? (params as { protocolVersion?: unknown }).protocolVersion
        : undefined;
    const protocolVersion =
      typeof requested === "string" && SUPPORTED_PROTOCOL_VERSIONS.has(requested)
        ? requested
        : PROTOCOL_VERSION;
    return rpc(rpcMessage.id, {
      protocolVersion,
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
      instructions:
        "File and Shell tools execute with the authorized Agent account's OS permissions. When a user identifies a device by name, list devices first; if names are duplicated, ask for an exact device choice rather than guessing. Always use a full device_id for calls. Each mutation requires a stable operation ID; query the original ID after an uncertain response, and use a new ID only for a new intent. Managed sessions accept bounded stdin and stop requests only while the Agent can verify ownership; after restart, stale session actions are rejected and uncertain operations are never replayed. Never ask the user to paste a secret into chat. Use request_secure_input with only non-sensitive target/purpose metadata, deliver the returned one-time RCA link, and poll get_secure_input_status. The secret is not returned to MCP; never log it or retry an unknown/consumed request.",
    });
  }

  if (rpcMessage.method === "tools/list") {
    if (pairedDeviceWorkerConfigured(env)) {
      return rpc(rpcMessage.id, { tools: [
        ...LOCAL_TOOLS.map(tool => ({
          ...tool,
          inputSchema: { ...tool.inputSchema,
            required: [...("required" in tool.inputSchema ? tool.inputSchema.required : []), "device_id"],
          },
        })),
        ...BUILTIN_TOOLS,
        LIST_DEVICES_TOOL, DEVICE_RENAME_TOOL, REVOKE_DEVICE_TOOL,
        REQUEST_SECURE_INPUT_TOOL, GET_SECURE_INPUT_STATUS_TOOL, CANCEL_SECURE_INPUT_TOOL,
      ] });
    }
    return rpc(rpcMessage.id, { tools: deviceCoordinator(env) ? [
      ...LOCAL_TOOLS, LIST_DEVICES_TOOL, DEVICE_RENAME_TOOL, REVOKE_DEVICE_TOOL,
      REQUEST_SECURE_INPUT_TOOL, GET_SECURE_INPUT_STATUS_TOOL, CANCEL_SECURE_INPUT_TOOL,
    ] : LOCAL_TOOLS });
  }

  if (rpcMessage.method === "tools/call") {
    const params = rpcMessage.params;
    if (params === null || typeof params !== "object" || Array.isArray(params)) {
      log("rejected");
      return toolError(rpcMessage.id, "The requested tool call was rejected.");
    }
    const call = params as { name?: unknown; arguments?: unknown };
    if (pairedDeviceWorkerConfigured(env)) {
      const name = typeof call.name === "string" ? call.name : "";
      const requiresDevice = DEVICE_READ_TOOLS.has(name) || DEVICE_OPERATION_TOOLS.has(name) || BUILTIN_NAMES.has(name);
      const target = call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments)
        ? (call.arguments as Record<string, unknown>).device_id : undefined;
      // Never fall back to the legacy VPC. A caller must choose a paired device.
      if ((!requiresDevice && !OWNER_TOOLS.has(name)) ||
          (requiresDevice && (typeof target !== "string" ||
            !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(target)))) {
        return toolError(rpcMessage.id, "The requested tool call was rejected: a valid device_id is required.");
      }
    }
    if (typeof call.name === "string" && BUILTIN_NAMES.has(call.name) && deviceCoordinator(env)) {
      return rpc(rpcMessage.id, await callBuiltinTool(deviceCoordinator(env)!,call.name,call.arguments));
    }
    if (typeof call.name === "string" && DEVICE_OPERATION_TOOLS.has(call.name) &&
        call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) &&
        Object.hasOwn(call.arguments, "device_id")) {
      return callPairedDeviceOperation(env, rpcMessage.id, call.name, call.arguments);
    }
    if (typeof call.name === "string" && DEVICE_READ_TOOLS.has(call.name) &&
        call.arguments && typeof call.arguments === "object" && !Array.isArray(call.arguments) &&
        Object.hasOwn(call.arguments, "device_id")) {
      return callPairedDeviceRead(env, rpcMessage.id, call.name, call.arguments);
    }
    if (call.name === "device_rename" && deviceCoordinator(env)) {
      return renamePairedDevice(env, rpcMessage.id, call.arguments);
    }
    if (call.name === "revoke_device" && deviceCoordinator(env)) {
      return revokePairedDevice(env, rpcMessage.id, call.arguments);
    }
    if (call.name === "list_devices" && deviceCoordinator(env)) {
      return listPairedDevices(env, rpcMessage.id, call.arguments ?? {});
    }
    if (typeof call.name === "string" && SECURE_INPUT_TOOL_NAMES.includes(call.name as typeof SECURE_INPUT_TOOL_NAMES[number]) &&
        deviceCoordinator(env)) {
      return callSecureInputTool(request, env, rpcMessage.id, call.name, call.arguments);
    }
    // A configured paired-device Worker never falls back to the legacy VPC.
    if (pairedDeviceWorkerConfigured(env)) return toolError(rpcMessage.id, "The requested paired-device tool is unavailable.");
    if (!isKnownTool(call.name)) {
      log("rejected");
      return toolError(rpcMessage.id, "The requested tool call was rejected.");
    }
    if (["write_file", "create_directory", "replace_text", "move_file", "delete_file", "run_command", "send_input", "stop_session"].includes(String(call.name))) {
      const candidate = call.arguments !== null && typeof call.arguments === "object"
        ? (call.arguments as Record<string, unknown>).operation_id
        : undefined;
      const validId = parseOperationId({ operation_id: candidate });
      if (!validId) {
        log("rejected");
        return toolError(rpcMessage.id, "The mutation requires a valid operation_id.");
      }
      if (!parseLocalCall(call.name, call.arguments)) {
        log("rejected");
        return toolError(rpcMessage.id, JSON.stringify({ operation_id: validId.operationId, status: "bad_request" }));
      }
    }
    const localCall = parseLocalCall(call.name, call.arguments);
    if (!localCall) {
      log("rejected");
      return toolError(rpcMessage.id, "The requested tool call was rejected.");
    }
    return toolError(rpcMessage.id, "The requested tool call was rejected: a valid device_id is required.");
  }

  return rpcError(rpcMessage.id, -32601, "Method not found.");
}

const LINUX_INSTALL_HEADERS = {
  "cache-control": "no-store",
  "x-content-type-options": "nosniff",
  "content-type": "text/plain; charset=utf-8",
};

function linuxInstallFailure(message: string): Response {
  return new Response(message.endsWith("\n") ? message : message + "\n", {
    status: 503,
    headers: LINUX_INSTALL_HEADERS,
  });
}

/** Static installer does not contact GitHub until executed by the owner device. */
function linuxLatestInstall(request: Request, origin: string): Response {
  const rejected = rejectLatestInstallRequest(request, origin);
  if (rejected) return rejected;
  try {
    return new Response(renderLinuxLatestInstallShell(origin), {
      status: 200,
      headers: { ...LINUX_INSTALL_HEADERS, "content-type": "text/x-shellscript; charset=utf-8" },
    });
  } catch {
    return linuxInstallFailure("Agent installer origin is unavailable.");
  }
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    // An unconfigured public Worker must not expose even the bounded
    // unauthenticated Agent bootstrap until its distinct owner key is set.
    if (pairedDeviceWorkerConfigured(env) && !env.MCP_ACCESS_TOKEN) {
      return jsonError(503, "owner_worker_unconfigured", "The owner Worker is not configured.");
    }
    const url = new URL(request.url);
    if (isWebSessionPath(url.pathname)) return handleWebSessionBrowser(request,env as WorkerEnv,()=>deviceCoordinator(env),readBounded);
    if (isSecureInputPath(url.pathname)) {
      const owner = deviceCoordinator(env);
      if (!owner) return jsonError(404, "not_found", "The route was not found.");
      return handleSecureInput(request, env as WorkerEnv, owner);
    }
    if (isBrowserPairingPath(url.pathname)) {
      return handleBrowserPairing(request, env as WorkerEnv, ()=>deviceCoordinator(env), readBounded);
    }

    if (url.pathname === "/" || url.pathname === "/install.sh" || url.pathname === "/install.ps1" || url.pathname === "/install-macos.sh") {
      // Serve public installers only from the existing, configured
      // production owner Worker; other environments remain fail-closed.
      if (!pairedDeviceWorkerConfigured(env) || !env.MCP_ACCESS_TOKEN || !deviceCoordinator(env)) {
        return new Response("Agent installer is not configured.\n", {
          status: 503, headers: { "cache-control": "no-store", "x-content-type-options": "nosniff" },
        });
      }
      const origin = (env as WorkerEnv).REMOTE_CONTROL_INSTALL_ORIGIN ?? "https://rca.lirtual.dpdns.org";
      if (url.pathname === "/install-macos.sh") {
        return handleLatestMacInstallRequest(request, origin);
      }
      if (url.pathname === "/install.sh") return linuxLatestInstall(request, origin);
      return handleAgentInstallerRequest(request, origin);
    }
    if (url.pathname.startsWith("/agent/connect/") && deviceCoordinator(env)) {
      const deviceId = url.pathname.slice("/agent/connect/".length);
      if (request.method !== "GET" || !/^[a-f0-9-]{36}$/.test(deviceId) ||
          url.search || request.headers.has("origin") ||
          request.headers.get("upgrade")?.toLowerCase() !== "websocket") {
        return jsonError(400, "bad_request", "The request was rejected.");
      }
      const protocols = request.headers.get("sec-websocket-protocol");
      if (!protocols || protocols.length > 256) return jsonError(401, "unauthorized", "Invalid session proof.");
      try {
        return await deviceCoordinator(env)!.fetch("https://device.internal/ws/" + deviceId, {
          headers: { upgrade: "websocket", "sec-websocket-protocol": protocols },
        });
      } catch { return jsonError(503, "unavailable", "Device session is unavailable."); }
    }
    if ((url.pathname === "/agent/pair/start" ||
         url.pathname === "/agent/session/challenge" || url.pathname === "/agent/session/recover" ||
         url.pathname === "/agent/owner/intent/challenge" || url.pathname === "/agent/owner/intent" ||
         url.pathname === "/agent/re-pair/status") && deviceCoordinator(env)) {
      if (request.method !== "POST" || request.headers.has("origin")) {
        return jsonError(405, "method_not_allowed", "The request was rejected.");
      }
      try {
        const bodyLimit = url.pathname === "/agent/pair/start" ? 10_000 :
          url.pathname === "/agent/owner/intent" ? 65_536 : 4096;
        const raw = await readBounded(request, bodyLimit);
        if (raw === null) return jsonError(400, "bad_request", "The request was rejected.");
        return await deviceCoordinator(env)!.fetch(url.pathname === "/agent/session/challenge" ? "https://device.internal/session/challenge" :
          url.pathname === "/agent/session/recover" ? "https://device.internal/session/recover" :
          url.pathname === "/agent/owner/intent/challenge" ? "https://device.internal/owner/intent/challenge" :
          url.pathname === "/agent/owner/intent" ? "https://device.internal/owner/intent" :
          url.pathname === "/agent/re-pair/status" ? "https://device.internal/re-pair/status" : "https://device.internal/register", {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: raw,
        });
      } catch {
        return jsonError(503, "unavailable", "Pending enrollment is unavailable.");
      }
    }
    if (url.pathname !== "/mcp") {
      return jsonError(404, "not_found", "The route was not found.");
    }

    const portalAuth = await authenticatePortalRequest(request, {
      expectedToken: env.MCP_ACCESS_TOKEN,
      // No verified browser Origin is configured. A present Origin is rejected.
      allowedOrigins: [],
    });
    if (!portalAuth.ok) {
      if (portalAuth.reason === "misconfigured") {
        log("portal_auth_not_configured");
        return jsonError(
          503,
          "portal_auth_not_configured",
          "MCP Portal authentication is not configured.",
        );
      }
      if (portalAuth.reason === "invalid_origin") {
        log("invalid_origin");
        return jsonError(403, "invalid_origin", "Request Origin is not allowed.");
      }
      log("unauthorized");
      return jsonError(401, "unauthorized", "Valid MCP Portal authentication is required.");
    }

    if (request.method !== "POST") {
      return jsonError(405, "method_not_allowed", "Method is not allowed.");
    }

    return handleMcp(portalAuth.request, env);
  },
};
