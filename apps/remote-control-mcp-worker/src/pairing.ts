import { protocolLimits } from "./protocol-limits.ts";
/** Pending enrollment only. No connection or remote-command permission exists here. */
const PAIRING_DOMAIN = "remote-control:v2:pending:";
const MAX_BOOTSTRAP_BODY = 4096;
const MAX_PENDING = 24;
const TTL_MS = 600_000;
const BUDGET_WINDOW_MS = 60_000;
const MAX_REGISTRATIONS_PER_MINUTE = 12;
const MAX_LOOKUPS_PER_MINUTE = 30;
const MAX_APPROVALS_PER_MINUTE = 8;
const te = new TextEncoder();
import { issueSessionChallenge, authorizeSession, acceptAuthenticatedSocket, handleIdleSocketMessage, handleDeviceInfoMessage, listApprovedDevices, deviceIsAuthorized, deviceStillGranted, listLiveGrants, TEMPORARY_GRANT_MS, PERMANENT_IDLE_MS, recordVerifiedSocketClose, grantCurrent, revokedSessionAttemptKey, type DeviceRecord, type SessionCheck } from "./session.ts";
import { sessionAllowedByWorkflow, type WorkflowSessionAuthorization } from "./session-workflow-authorization.ts";
import {issueOwnerIntentChallenge,commitOwnerIntent} from './owner-intent.ts';
import { SecureInputCoordinator } from "./secure-input-coordinator.ts";
import { issueWebSessionCode, redeemWebSessionCode } from "./web-session-code.ts";
import {registerSessionDevice} from "./session-device-registration.ts";
import { parseLocalRead, parseReadMultiple, parseListDirectory, parseFileInfo, parseSearchStart, parseSearchSessionId, parseLocalWriteFile, parseLocalCreateDirectory, parseLocalEditBlock, parseLocalMoveFile, parseLocalDeleteFile, parseStartProcess, parseLocalProcessOutput, parseListSessions, parseLocalProcessInteraction, parseLocalProcessTermination, parseOperationId } from "./local-read.ts";

import { parseBuiltinStart, parseBuiltinCall, parseBuiltinResult } from "./builtin-mcp.ts";

export interface PendingDevice {
  name: string;
  public_key: string;
  grant_type?: "temporary";
  pairing_id: string;
  fingerprint: string;
  expires_at: number;
  created_at: number;
  confirmation_hash?: string;
  confirmation_expires_at?: number;
  pairing_protocol?: "single-code-v1"; // absent on old pending rows
}

export interface ApprovedDevice {
  device_id: string;
  name: string;
  public_key: string;
  fingerprint: string;
  approved_at: number;
  grant_type?: "permanent" | "temporary";
  expires_at?: number;
  revoked: false;
}

type PendingStorage = Pick<DurableObjectStorage, "get" | "put" | "list" | "delete" | "transaction">;
type Registration = { name: string; public_key: string; code_verifier: string; proof: string; issued_at: number; grant_type?: "temporary"; pairing_protocol?: "single-code-v1" };
type AttemptBudget = { reset_at: number; count: number };

/**
 * Limits preapproval abuse using one tiny durable counter per operation, without
 * adding a KV/R2 service, an always-on alarm, or IP-based device tracking.
 * A sustained hostile flood can still deny service; this gate bounds DO work.
 */
async function consumeBudget(storage: PendingStorage, action: "register" | "lookup" | "approve", max: number): Promise<boolean> {
  const key = "budget:" + action;
  return storage.transaction(async (txn) => {
    const now = Date.now();
    const current = await txn.get<AttemptBudget>(key);
    if (current && current.reset_at > now && current.count >= max) return false;
    const next = current && current.reset_at > now
      ? { reset_at: current.reset_at, count: current.count + 1 }
      : { reset_at: now + BUDGET_WINDOW_MS, count: 1 };
    await txn.put(key, next);
    return true;
  });
}

function asBytes(base64: string): Uint8Array {
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(base64)) {
    throw new Error("Invalid key encoding.");
  }
  const bytes = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
  if (btoa(String.fromCharCode(...bytes)) !== base64) throw new Error("Non-canonical key encoding.");
  return bytes;
}

export async function verifyRegistration(payload: unknown): Promise<{ record: PendingDevice; verifier: string } | null> {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) return null;
  const p = payload as Partial<Registration>;
  if (typeof p.name !== "string" || p.name.length < 1 || p.name.length > 64 ||
      /[\x00-\x1f]/.test(p.name) || typeof p.code_verifier !== "string" ||
      !/^[a-f0-9]{64}$/.test(p.code_verifier) || typeof p.public_key !== "string" ||
      p.public_key.length > 96 || typeof p.proof !== "string" || p.proof.length > 128 ||
      (p.grant_type !== undefined && p.grant_type !== "temporary") ||
      p.pairing_protocol !== "single-code-v1" ||
      typeof p.issued_at !== "number" || !Number.isSafeInteger(p.issued_at) ||
      Date.now() - p.issued_at > 60_000 || p.issued_at - Date.now() > 30_000) return null;
  try {
    const keyBytes = asBytes(p.public_key);
    if (keyBytes.byteLength !== 44) return null; // DER SPKI wrapper of Ed25519 key.
    const signature = asBytes(p.proof);
    if (signature.length !== 64) return null;
    const key = await crypto.subtle.importKey("spki", Uint8Array.from(keyBytes).buffer as ArrayBuffer, { name: "Ed25519" }, false, ["verify"]);
    const challenge = te.encode(PAIRING_DOMAIN + p.code_verifier + ":" + p.public_key + ":" + p.name + ":" + p.issued_at + (p.grant_type === "temporary" ? ":temporary" : "") + ":single-code-v1");
    const ok = await crypto.subtle.verify("Ed25519", key, Uint8Array.from(signature).buffer as ArrayBuffer, Uint8Array.from(challenge).buffer as ArrayBuffer);
    if (!ok) return null;
    const digest = await crypto.subtle.digest("SHA-256", Uint8Array.from(keyBytes).buffer as ArrayBuffer);
    const fingerprint = [...new Uint8Array(digest)].slice(0, 12).map((c) => c.toString(16).padStart(2, "0")).join("");
    const time = Date.now();
    return {
      verifier: p.code_verifier,
      record: { name: p.name, public_key: p.public_key, pairing_id: crypto.randomUUID(), fingerprint, expires_at: time + TTL_MS, created_at: time,
        ...(p.grant_type === "temporary" ? {grant_type: "temporary" as const} : {}),
        pairing_protocol: "single-code-v1" as const },
    };
  } catch {
    return null;
  }
}

export async function registerPending(storage: PendingStorage, payload: unknown, idleMs = PERMANENT_IDLE_MS): Promise<{ status: number; body: object }> {
  // Charge even invalid requests before performing public-key signature work.
  if (!await consumeBudget(storage, "register", MAX_REGISTRATIONS_PER_MINUTE)) {
    return { status: 429, body: { error: "rate_limited" } };
  }
  const verified = await verifyRegistration(payload);
  if (!verified) return { status: 400, body: { error: "invalid_request" } };
  return storage.transaction(async (txn) => {
    // The bootstrap request includes a signed proof of this public key, but
    // never grants permissions. A revoked or previously approved key MUST
    // NOT be allowed to enroll as a new identity, even after reinstall.
    const grants = await listLiveGrants(txn, Date.now(), idleMs);
    if (!grants.complete || grants.active.size >= 64) return { status: 503, body: { error: "capacity" } };
    if ([...grants.active.values()].some(d => d.public_key === verified.record.public_key)) {
      return { status: 409, body: { error: "identity_already_used" } };
    }
    const existing = await txn.list<PendingDevice>({ prefix: "pending:", limit: MAX_PENDING + 1 });
    const key = "pending:" + verified.verifier;
    // A repeated identical active request is rejected, as before.
    if (existing.get(key)?.expires_at && existing.get(key)!.expires_at > Date.now()) {
      return { status: 409, body: { error: "already_pending" } };
    }
    let active = 0;
    for (const [pendingKey, record] of existing) {
      if (record.expires_at <= Date.now() ||
          record.public_key === verified.record.public_key) {
        // Invalidate any prior code/challenge for this same unapproved key
        // atomically; an interrupted install obtains a fresh pairing code.
        await txn.delete(pendingKey);
      } else active++;
    }
    if (active >= MAX_PENDING) return { status: 429, body: { error: "pending_capacity" } };
    await txn.put(key, verified.record);
    return { status: 202, body: { status: "pending", expires_at: verified.record.expires_at } };
  });
}

/**
 * Read-only revocation proof for explicit --re-pair.
 * No approval, device mutation or key reactivation occurs here.
 */
export async function checkRevokedIdentity(
  storage: PendingStorage, payload: unknown,
): Promise<{ status: number; body: object }> {
  if (!await consumeBudget(storage, "lookup", MAX_LOOKUPS_PER_MINUTE)) {
    return { status: 429, body: { error: "rate_limited" } };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { status: 400, body: { error: "invalid_request" } };
  }
  const p = payload as { device_id?: unknown; public_key?: unknown; issued_at?: unknown; proof?: unknown };
  if (typeof p.device_id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(p.device_id) ||
      typeof p.public_key !== "string" || p.public_key.length > 96 ||
      typeof p.proof !== "string" || p.proof.length > 128 ||
      typeof p.issued_at !== "number" || !Number.isSafeInteger(p.issued_at) ||
      Date.now() - p.issued_at > 60_000 || p.issued_at - Date.now() > 30_000) {
    return { status: 400, body: { error: "invalid_request" } };
  }
  try {
    const signature = asBytes(p.proof);
    const keyBytes = asBytes(p.public_key);
    if (signature.length !== 64 || keyBytes.length !== 44) return { status: 400, body: {error: "invalid_request"} };
    const key = await crypto.subtle.importKey("spki", Uint8Array.from(keyBytes).buffer as ArrayBuffer,
      { name: "Ed25519" }, false, ["verify"]);
    const transcript = te.encode("remote-control:v2:re-pair-revoked:" +
      p.device_id + ":" + p.public_key + ":" + p.issued_at);
    if (!await crypto.subtle.verify("Ed25519", key,
      Uint8Array.from(signature).buffer as ArrayBuffer,
      Uint8Array.from(transcript).buffer as ArrayBuffer)) {
      return { status: 403, body: { error: "unauthorized" } };
    }
    const device = await storage.get<DeviceRecord>("device:" + p.device_id);
    // Proof confirms possession of the SUPPLIED key, not historical ownership
    // of a deleted device ID. This negative status never grants authority;
    // fresh owner-reviewed pairing is always required.
    if (deviceIsAuthorized(device)) {
      return { status: device.public_key === p.public_key ? 409 : 403,
        body: { error: device.public_key === p.public_key ? "identity_still_approved" : "unauthorized" } };
    }
    // Tolerate and lazily remove legacy revoked-device tombstones after the new
    // negative-status contract is active. Never retain a new tombstone.
    if (device && !deviceIsAuthorized(device)) {
      await storage.delete("device:" + p.device_id);
      await storage.delete("session:nonce:" + p.device_id);
      await storage.delete("session:epoch:" + p.device_id);
    }
    return { status: 200, body: { status: "not_approved", device_id: p.device_id } };
  } catch {
    return { status: 400, body: { error: "invalid_request" } };
  }
}

export async function lookupPending(storage: PendingStorage, verifier: string): Promise<{ status: number; body: object }> {
  if (!/^[a-f0-9]{64}$/.test(verifier)) return { status: 400, body: { error: "invalid_code" } };
  if (!await consumeBudget(storage, "lookup", MAX_LOOKUPS_PER_MINUTE)) {
    return { status: 429, body: { error: "rate_limited" } };
  }
  const record = await storage.get<PendingDevice>("pending:" + verifier);
  if (!record || record.expires_at <= Date.now()) return { status: 404, body: { error: "not_found" } };
  // Public key only appears as an immutable fingerprint to the authenticated Owner.
  return { status: 200, body: { pairing_id: record.pairing_id, name: record.name, fingerprint: record.fingerprint, expires_at: record.expires_at,
    grant_type: record.grant_type ?? "permanent" } };
}

/**
 * One-code approval, called through an authenticated Owner ingress.
 * Approval never depends on an Agent-supplied public Bearer token or a second
 * human-entered challenge. The waiting Agent uses existing signed session
 * recovery (fresh nonce, same Ed25519 public key) to claim its device ID.
 * 
 * Legacy pending entries that still contain a confirmation_hash must fail
 * closed rather than silently convert into owner-only approvals.
 */
export async function approvePendingKey(
  storage: PendingStorage, pairingId: unknown, fingerprint: unknown, expectedGrantType: unknown, idleMs = PERMANENT_IDLE_MS,
): Promise<{ status: number; body: object }> {
  if (typeof pairingId !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(pairingId) ||
      typeof fingerprint !== "string" || !/^[a-f0-9]{24}$/.test(fingerprint) ||
      (expectedGrantType !== "permanent" && expectedGrantType !== "temporary")) {
    return {status: 400, body: {error: "invalid_request"}};
  }
  // Use the existing enrollment budget; no second rate-counter namespace.
  if (!await consumeBudget(storage, "approve", MAX_APPROVALS_PER_MINUTE)) {
    return {status: 429, body: {error: "rate_limited"}};
  }
  return storage.transaction(async (txn) => {
    const pending = await txn.list<PendingDevice>({prefix: "pending:", limit: MAX_PENDING + 1});
    if (pending.size > MAX_PENDING) return {status: 503, body: {error: "capacity"}};
    const match = [...pending].find(([,row]) =>
      row.pairing_id === pairingId && row.fingerprint === fingerprint && row.expires_at > Date.now());
    if (!match) return {status: 404, body: {error: "not_found"}};
    const [key, row] = match;
    const mode = row.grant_type ?? "permanent";
    if (expectedGrantType !== mode) return {status: 409, body: {error: "grant_type_mismatch"}};
    // Do not repurpose a previously prepared two-code request into a
    // one-code approval while its old terminal challenge remains in flight.
    if (row.pairing_protocol !== "single-code-v1" || row.confirmation_hash) {
      return {status: 409, body: {error: "legacy_pairing_in_progress"}};
    }
    const grants = await listLiveGrants(txn, Date.now(), idleMs);
    if (!grants.complete || grants.active.size >= 64) return {status: 503, body: {error: "capacity"}};
    if ([...grants.active.values()].some(device => device.public_key === row.public_key)) {
      return {status: 409, body: {error: "identity_already_used"}};
    }
    const deviceId = crypto.randomUUID();
    const approvedAt = Date.now();
    await txn.put("device:" + deviceId, {
      device_id: deviceId, name: row.name, public_key: row.public_key,
      fingerprint: row.fingerprint, approved_at: approvedAt, revoked: false,
      grant_type: mode,
      ...(mode === "temporary" ? {expires_at: approvedAt + TEMPORARY_GRANT_MS} :
        {idle_expires_at: approvedAt + idleMs, idle_window_ms: idleMs}),
    } satisfies ApprovedDevice);
    await txn.delete(key);
    // Do not return the pairing code, verifier or public key to the owner page.
    return {status: 200, body: {status: "approved", device_id: deviceId, grant_type: mode}};
  });
}

async function limitedJson(request: Request, maxBytes = MAX_BOOTSTRAP_BODY): Promise<unknown> {
  const length = Number(request.headers.get("content-length"));
  if (Number.isFinite(length) && length > maxBytes) throw new Error("oversize");
  if (!request.body) throw new Error("missing");
  const reader = request.body.getReader();
  let bytes = 0;
  const parts: Uint8Array[] = [];
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) throw new Error("oversize");
      parts.push(value);
    }
  } finally { reader.releaseLock(); }
  const joined = new Uint8Array(bytes);
  let offset = 0;
  for (const part of parts) { joined.set(part, offset); offset += part.byteLength; }
  return JSON.parse(new TextDecoder().decode(joined)) as unknown;
}

export class OwnerCoordinator {
  private readonly state: DurableObjectState;
  private readonly env?: { WORKFLOW_SESSION_AUTHORIZATION?: WorkflowSessionAuthorization; SESSION_DOMAIN?:string };
  private readonly sessionCheck: SessionCheck;
  private readonly idleMs: number;
  // In-flight reads only: bounded by request timeout; never durable/queued.
  private readonly pendingCleanup = new Map<string, {
    socket: WebSocket;
    resolve: (status: "confirmed" | "uncertain") => void;
  }>();
  private readonly pendingReads = new Map<string, {
    socket: WebSocket; deviceId: string; epoch: string;
    resolve: (response: Response) => void;
    kind: "read" | "operation"; operationId?: string; wireBytes: number; directResultId?: string;
  }>();
  private readonly secureInput: SecureInputCoordinator;

  private async readFile(request: Request, isOperation = false, internalGui = false): Promise<Response> {
    let body: unknown;
    try { body = await limitedJson(request, protocolLimits.messageBytes); }
    catch { return Response.json({ error: "bad_request" }, { status: 400 }); }
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const arg = body as Record<string, unknown>;
    const deviceId = arg.device_id;
    const parsers: Record<string, (args: unknown) => unknown> = {
      read_file: parseLocalRead, read_multiple_files: parseReadMultiple,
      list_directory: parseListDirectory, get_file_info: parseFileInfo,
      start_search: parseSearchStart, get_more_search_results: parseSearchSessionId,
      stop_search: parseSearchSessionId,
      list_sessions: parseListSessions, read_process_output: parseLocalProcessOutput,
      mcp_result: parseBuiltinResult,
    };
    const mutationParsers: Record<string, (input: unknown) => unknown> = {
      write_file: parseLocalWriteFile, create_directory: parseLocalCreateDirectory,
      edit_block: parseLocalEditBlock, move_file: parseLocalMoveFile,
      delete_file: parseLocalDeleteFile, start_process: parseStartProcess,
      interact_with_process: parseLocalProcessInteraction, force_terminate: parseLocalProcessTermination,
    };
    const operationId = isOperation ? arg.operation_id : undefined;
    const validOperation = typeof operationId === "string" &&
      Boolean(parseOperationId({ operation_id: operationId })) &&
      ((arg.tool === "mcp_start" && parseBuiltinStart(arg.arguments)) ||
      (arg.tool === "mcp_call" && parseBuiltinCall(arg.arguments)) ||
      (arg.tool === "get_operation_status" &&
        Boolean(parseOperationId(arg.arguments)) &&
        (arg.arguments as { operation_id: string }).operation_id === operationId) ||
      (typeof arg.tool === "string" && Object.hasOwn(mutationParsers, arg.tool) &&
        Boolean(mutationParsers[arg.tool]?.({ ...(arg.arguments as object), operation_id: operationId }))));
    if ((isOperation ? Object.keys(arg).length !== 4 : Object.keys(arg).length !== 3) ||
        typeof arg.tool !== "string" ||
        (isOperation ? !validOperation : (!(internalGui && arg.tool === "web_session_gui_status" && JSON.stringify(arg.arguments) === "{}") && (!Object.hasOwn(parsers, arg.tool) || !parsers[arg.tool]?.(arg.arguments)))) ||
        typeof deviceId !== "string" || !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(deviceId)) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    if (this.pendingReads.size >= 4) return Response.json({ error: "busy" }, { status: 503 });
    const [device, epoch] = await Promise.all([
      this.state.storage.get<DeviceRecord>("device:" + deviceId),
      this.state.storage.get<string>("session:epoch:" + deviceId),
    ]);
    if (!(internalGui ? deviceIsAuthorized(device) && device.grant_type === "session" && device.session_workflow_name === "ubuntu" && device.device_info?.web_session_gui === true : await grantCurrent(device, this.sessionCheck)) || !epoch) {
      return Response.json({ error: "offline" }, { status: 503 });
    }
    let active: WebSocket | undefined;
    for (const socket of this.state.getWebSockets("device:" + deviceId)) {
      try {
        const a = socket.deserializeAttachment() as { device_id?: unknown; epoch?: unknown } | null;
        if (a?.device_id === deviceId && a.epoch === epoch && socket.readyState === 1) {
          active = socket; break;
        }
      } catch { /* Ignore malformed detached sessions. */ }
    }
    if (!active) return Response.json({ error: "offline" }, { status: 503 });
    if (internalGui) {
      const metadata = active.deserializeAttachment() as {device_info_reported?:boolean;connected_at?:number};
      if (metadata.device_info_reported !== true || metadata.connected_at !== device?.last_connected_at)
        return Response.json({error:"unsupported_agent"}, {status:503});
    }
    if (["mcp_start","mcp_call","mcp_result"].includes(arg.tool)) {
      const metadata = active.deserializeAttachment() as { device_info_reported?: boolean; connected_at?: number };
      const protocol = device?.device_info?.builtin_mcp_protocol;
      // Only the negotiated managed contract may start/call an instance.
      // Retain legacy result reads: they never dispatch a browser effect.
      const compatible = protocol === "curated-managed" ||
        (arg.tool === "mcp_result" && (protocol === "curated" || protocol === "curated-unattended"));
      if (metadata.device_info_reported !== true || !Number.isSafeInteger(metadata.connected_at) ||
          metadata.connected_at !== device?.last_connected_at || !compatible) {
        return Response.json({error:"unsupported_agent"}, {status:503});
      }
    }
    // Concurrent requests may all have passed the earlier cap before awaiting
    // SQLite. Enforce the limit again immediately before reserving a slot.
    if (this.pendingReads.size >= 4) return Response.json({ error: "busy" }, { status: 503 });
    const metadata = active.deserializeAttachment() as { device_info_reported?: boolean; wire_protocol?: string };
    const extended = metadata.device_info_reported === true && metadata.wire_protocol === "bounded";
    const wireBytes = extended ? protocolLimits.messageBytes : protocolLimits.legacyWireBytes;
    const resultArgs = arg.tool === "mcp_result" ? arg.arguments as {operation_id: string; offset: number} : undefined;
    const directResultId = extended && resultArgs?.offset === 0 ? resultArgs.operation_id : undefined;
    const requestId = crypto.randomUUID();
    const frame = JSON.stringify({
      kind: isOperation ? "operation" : "read", request_id: requestId,
      tool: arg.tool, arguments: directResultId ? {operation_id: directResultId} : arg.arguments,
      ...(isOperation ? { operation_id: operationId } : {}),
    });
    if (te.encode(frame).byteLength > wireBytes) {
      return Response.json({ error: "bad_request" }, { status: 400 });
    }
    const selected = active;
    return new Promise<Response>(resolve => {
      const timer = setTimeout(() => {
        this.pendingReads.delete(requestId);
        resolve(Response.json(isOperation
          ? { operation_id: operationId, status: "timeout_unknown" }
          : { error: "timeout" }, { status: 503 }));
      }, 5_000);
      this.pendingReads.set(requestId, {
        socket: selected, deviceId, epoch, wireBytes, directResultId,
        kind: isOperation ? "operation" : "read",
        ...(isOperation ? { operationId: operationId as string } : {}),
        resolve: response => {
          clearTimeout(timer);
          this.pendingReads.delete(requestId);
          resolve(response);
        },
      });
      try {
        selected.send(frame);
      } catch {
        // A transport throw does not prove the operation frame was never sent.
        this.pendingReads.get(requestId)?.resolve(Response.json(isOperation
          ? { error: "timeout_unknown" }
          : { error: "offline" }, { status: 503 }));
      }
    });
  }

  /** Query the currently authenticated Agent executor, not a persisted URL or
   * an arbitrary browser-provided redirect. No public read tool is added. */
  private async authorizeWebTarget(target:{attempt_id:string;session_url:string},binding:WorkflowSessionAuthorization):Promise<unknown> {
    if (!binding.authorizeUbuntuBrowserParent) return binding.authorizeWebSession?.(target);
    const rows=await this.state.storage.list<DeviceRecord>({prefix:"device:",limit:65});
    if(rows.size>=65)return {allowed:false};
    const candidates=[...rows.values()].filter(d=>deviceIsAuthorized(d)&&d.grant_type==="session"&&
      d.session_workflow_name==="ubuntu"&&d.session_attempt_id===target.attempt_id&&d.device_info?.web_session_gui===true);
    if(candidates.length===0)return binding.authorizeWebSession?.(target);
    if(candidates.length!==1)return {allowed:false};
    const device=candidates[0];
    if(!device)return {allowed:false};
    const key="device:"+device.device_id,epochKey="session:epoch:"+device.device_id;
    const epoch=await this.state.storage.get<string>(epochKey);
    if(!epoch)return {allowed:false};
    const parent=await binding.authorizeUbuntuBrowserParent({attempt_id:target.attempt_id});
    const matches=(d:DeviceRecord|undefined)=> {
      if(!parent||typeof parent!=="object"||!deviceIsAuthorized(d)||d.grant_type!=="session"||
        d.session_workflow_name!=="ubuntu"||d.device_info?.web_session_gui!==true||d.public_key!==device.public_key)return false;
      const a=parent as Record<string,unknown>;
      return a.allowed===true&&a.workflow_name==="ubuntu"&&a.attempt_id===d.session_attempt_id&&
        a.github_run_id===d.session_run_id&&a.github_run_attempt===d.session_run_attempt&&
        a.expires_at===d.expires_at&&d.session_attempt_id===target.attempt_id;
    };
    if(!matches(device))return {allowed:false};
    // This private read uses the exact fixed parent already checked above.
    const reply=await this.readFile(new Request("https://device.internal/read",{method:"POST",body:JSON.stringify({
      device_id:device.device_id,tool:"web_session_gui_status",arguments:{}
    })}),false,true);
    if(!reply.ok)return {allowed:false};
    const response=await reply.json() as {text?:unknown};
    if(typeof response.text!=="string"||response.text.length>256)return {allowed:false};
    const gui=JSON.parse(response.text) as {session_url?:unknown;gui_generation?:unknown}|null;
    if(!gui||gui.session_url!==target.session_url||typeof gui.gui_generation!=="string"||
      !/^[a-f0-9]{32}$/.test(gui.gui_generation))return {allowed:false};
    const [current,currentEpoch]=await Promise.all([this.state.storage.get<DeviceRecord>(key),this.state.storage.get<string>(epochKey)]);
    if(currentEpoch!==epoch||!matches(current)||!this.state.getWebSockets(key).some(socket=>{
      try{const a=socket.deserializeAttachment() as {device_id?:unknown;epoch?:unknown;connected_at?:unknown;device_info_reported?:unknown};return socket.readyState===1&&a?.device_id===device.device_id&&a.epoch===epoch&&a.device_info_reported===true&&a.connected_at===current?.last_connected_at;}catch{return false;}
    }))return {allowed:false};
    return {...parent as object,session_url:target.session_url,gui_generation:gui.gui_generation};
  }

  private async handleReadResult(socket: WebSocket, message: string): Promise<boolean> {
    if (!message.startsWith("{")) return false;
    let attachment: { device_info_reported?: boolean; wire_protocol?: string } | null;
    try { attachment = socket.deserializeAttachment() as typeof attachment; }
    catch { return false; }
    const extended = attachment?.device_info_reported === true && attachment.wire_protocol === "bounded";
    if (message.length > (extended ? protocolLimits.messageBytes : protocolLimits.legacyResponseChars)) {
      try { socket.close(1009, "message exceeds wire budget"); } catch { /* disconnected */ }
      return true;
    }
    const messageBytes = extended ? te.encode(message).byteLength : 0;
    if (extended && messageBytes > protocolLimits.messageBytes) {
      try { socket.close(1009, "message exceeds wire budget"); } catch { /* disconnected */ }
      return true;
    }
    let reply: Record<string, unknown>;
    try { reply = JSON.parse(message) as Record<string, unknown>; }
    catch { return false; }
    if (!["read_result", "operation_result"].includes(String(reply.kind)) ||
        typeof reply.request_id !== "string") return false;
    const pending = this.pendingReads.get(reply.request_id);
    // A timed-out response has no active waiter. Never queue it for a reconnect.
    if (!pending) return true;
    if (pending.socket !== socket ||
        reply.kind !== (pending.kind === "operation" ? "operation_result" : "read_result")) {
      try { socket.close(1008, "wrong device response"); } catch { /* disconnected */ }
      return true;
    }
    try {
      const [device, epoch] = await Promise.all([
        this.state.storage.get<DeviceRecord>("device:" + pending.deviceId),
        this.state.storage.get<string>("session:epoch:" + pending.deviceId),
      ]);
      // A reply to work admitted BEFORE expiry may still settle its existing
      // receipt; expiry only forbids NEW dispatch. Revocation still rejects.
      if (!device || device.revoked !== false || epoch !== pending.epoch) {
        pending.resolve(Response.json({ error: "unauthorized" }, { status: 503 }));
      } else if (extended && messageBytes > pending.wireBytes) {
        pending.resolve(Response.json(pending.kind === "operation"
          ? { error: "timeout_unknown" } : { error: "result_too_large" }, { status: 503 }));
      } else if (pending.kind === "operation") {
        const result = reply.result;
        if (!result || typeof result !== "object" || Array.isArray(result)) {
          pending.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
        } else {
          const answer = result as Record<string, unknown>;
          const status = answer.status;
          if (answer.operation_id !== pending.operationId || typeof status !== "string" ||
              !["completed", "failed", "admitted", "running", "unknown", "not_found", "conflict", "bad_request", "unavailable"].includes(status)) {
            pending.resolve(Response.json({ error: "unavailable" }, { status: 503 }));
          } else {
            // Never echo private file contents, raw exceptions, or arbitrary
            // Agent-owned properties over the public MCP endpoint.
            const receipt = answer.receipt;
            const publicReceipt: Record<string, unknown> = {};
            if (receipt && typeof receipt === "object" && !Array.isArray(receipt)) {
              const r = receipt as Record<string, unknown>;
              for (const key of ["operation_id", "tool_name", "state", "created_at",
                "updated_at", "safe_result_summary", "session_id"]) {
                if (typeof r[key] === "string") publicReceipt[key] = r[key];
              }
            }
            const sessionId = answer.session_id;
            pending.resolve(Response.json({
              operation_id: pending.operationId, status,
              ...(typeof sessionId === "string" &&
                /^[a-f0-9]{8}-[a-f0-9]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[a-f0-9]{12}$/.test(sessionId)
                ? { session_id: sessionId } : {}),
              ...(Object.keys(publicReceipt).length ? { receipt: publicReceipt } : {}),
            }));
          }
        }
      } else if (pending.directResultId) {
        const value = reply.result;
        if (reply.status === "completed" && value && typeof value === "object" && !Array.isArray(value) &&
            (value as Record<string, unknown>).operation_id === pending.directResultId) {
          pending.resolve(Response.json({ status: "completed", result: value }));
        } else {
          pending.resolve(Response.json({ error: "read_failed" }, { status: 503 }));
        }
      } else if (reply.status === "completed" && typeof reply.text === "string" &&
          (pending.wireBytes > protocolLimits.legacyWireBytes || reply.text.length <= protocolLimits.legacyWireBytes)) {
        pending.resolve(Response.json({ status: "completed", text: reply.text }));
      } else if (reply.status === "failed" && reply.error === "result_too_large") {
        pending.resolve(Response.json({ error: "result_too_large" }, { status: 503 }));
      } else {
        pending.resolve(Response.json({ error: "read_failed" }, { status: 503 }));
      }
    } catch { pending.resolve(Response.json({ error: "unavailable" }, { status: 503 })); }
    return true;
  }
  /** Cleanup ACKs are accepted only from the exact pre-revocation socket. */
  private handleCleanupAck(socket: WebSocket, message: string): boolean {
    if (message.length > 256 || !message.startsWith("{")) return false;
    let response: Record<string, unknown>;
    try { response = JSON.parse(message) as Record<string, unknown>; }
    catch { return false; }
    if (response.kind !== "revoke_cleanup_result") return false;
    if (typeof response.request_id !== "string") return true;
    const pending = this.pendingCleanup.get(response.request_id);
    if (!pending) return true; // timed-out / already acknowledged; never queue
    if (pending.socket !== socket) {
      try { socket.close(1008, "wrong device cleanup ack"); } catch { /* closed */ }
      return true;
    }
    pending.resolve(response.status === "confirmed" ? "confirmed" : "uncertain");
    return true;
  }


  /** Owner-only rename: update a display label without touching keys, grants or live sockets. */
  private async renameDevice(request: Request): Promise<Response> {
    const body = await limitedJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const args = body as Record<string, unknown>;
    if (Object.keys(args).length !== 2 ||
        typeof args.device_id !== "string" ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args.device_id) ||
        typeof args.name !== "string" || args.name.length < 1 || args.name.length > 64 ||
        args.name.trim() !== args.name || /[\x00-\x1f]/.test(args.name)) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const deviceId = args.device_id, name = args.name;
    const result = await this.state.storage.transaction(async txn => {
      const device = await txn.get<DeviceRecord>("device:" + deviceId);
      if (!deviceStillGranted(device)) return null;
      await txn.put("device:" + deviceId, { ...device, name });
      return { device_id: deviceId, name };
    });
    return result
      ? Response.json(result, { headers: { "cache-control": "no-store" } })
      : Response.json({ error: "not_found" }, { status: 404 });
  }

  /** Delete durable grant/epoch before touching any live sockets or in-flight requests. */
  private async revokeDevice(request: Request): Promise<Response> {
    const body = await limitedJson(request);
    if (!body || typeof body !== "object" || Array.isArray(body)) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const args = body as Record<string, unknown>;
    if (Object.keys(args).length !== 1 || typeof args.device_id !== "string" ||
        !/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(args.device_id)) {
      return Response.json({ error: "invalid_request" }, { status: 400 });
    }
    const id = args.device_id;
    const outcome = await this.state.storage.transaction(async txn => {
      const record = await txn.get<DeviceRecord>("device:" + id);
      if (!record) return { status: "not_found" as const };
      if (record.revoked === true) {
        await txn.delete("device:" + id); // Legacy revoked-device tombstone only.
        return { status: "not_found" as const };
      }
      const previousEpoch = await txn.get<string>("session:epoch:" + id);
      // Commit the Attempt-level deny fence together with grant deletion.
      // This forbids a new Ed25519 key for the same still-running Session.
      if (record.grant_type === "session" && record.session_attempt_id &&
          Number.isSafeInteger(record.expires_at) && record.expires_at! > Date.now()) {
        await txn.put(revokedSessionAttemptKey(record.session_attempt_id), {
          expires_at: record.expires_at,
        });
      }
      await txn.delete("device:" + id);
      await txn.delete("session:nonce:" + id);
      await txn.delete("session:epoch:" + id);
      return { status: "revoked" as const, previousEpoch };
    });
    if (outcome.status === "not_found") return Response.json({ error: "not_found" }, { status: 404 });
    // Cancel all ordinary requests AFTER authorization deletion commits; cleanup is a
    // one-shot internal frame to the pre-revocation authenticated socket only.
    for (const pending of this.pendingReads.values()) {
      if (pending.deviceId === id) {
        pending.resolve(Response.json({ error: "revoked" }, { status: 503 }));
      }
    }
    let cleanup: "offline" | "confirmed" | "unconfirmed" = "offline";
    try {
      const sockets = this.state.getWebSockets("device:" + id);
      const target = sockets.find(socket => {
        if (!outcome.previousEpoch || socket.readyState !== WebSocket.OPEN) return false;
        try {
          const attachment = socket.deserializeAttachment() as { device_id?: unknown; epoch?: unknown } | null;
          return attachment?.device_id === id && attachment.epoch === outcome.previousEpoch;
        } catch { return false; }
      });
      if (target) {
        cleanup = "unconfirmed";
        if (this.pendingCleanup.size < 4) {
          const requestId = crypto.randomUUID();
          cleanup = await new Promise<"confirmed" | "unconfirmed">(resolve => {
            const timer = setTimeout(() => finish("unconfirmed"), 2_500);
            const finish = (status: "confirmed" | "unconfirmed") => {
              clearTimeout(timer);
              this.pendingCleanup.delete(requestId);
              resolve(status);
            };
            this.pendingCleanup.set(requestId, {
              socket: target,
              resolve: status => finish(status === "confirmed" ? "confirmed" : "unconfirmed"),
            });
            try { target.send(JSON.stringify({ kind: "revoke_cleanup", request_id: requestId })); }
            catch { finish("unconfirmed"); }
          });
        }
      } else if (sockets.some(socket => socket.readyState === WebSocket.OPEN)) cleanup = "unconfirmed";
      for (const socket of sockets) {
        try { socket.close(1008, "revoked"); }
        catch { cleanup = "unconfirmed"; }
      }
    } catch { cleanup = "unconfirmed"; }
    return Response.json({ device_id: id, status: "revoked", process_cleanup: cleanup }, {
      headers: { "cache-control": "no-store" },
    });
  }

  /** Hibernation callbacks run after close/error without relying on JS Map state. */
  private rejectSocketReads(socket: WebSocket): void {
    for (const pending of this.pendingCleanup.values()) {
      if (pending.socket === socket) pending.resolve("uncertain");
    }
    // Iterating in-flight callbacks is bounded to four; no storage I/O or
    // persistent offline flag that could erase a newer signed epoch.
    for (const pending of this.pendingReads.values()) {
      if (pending.socket === socket) {
        // The operation frame may already have executed before WSS disconnect.
        // Only read-only requests can safely report offline here.
        pending.resolve(Response.json({ error: pending.kind === "operation"
          ? "timeout_unknown" : "offline" }, { status: 503 }));
      }
    }
  }

  async webSocketClose(socket: WebSocket, code: number, reason: string, _wasClean: boolean): Promise<void> {
    this.rejectSocketReads(socket);
    const attached = (() => { try { return socket.deserializeAttachment() as { role?: unknown } | null; } catch { return null; } })();
    if (attached?.role !== "browser_owner") {
      await this.secureInput.socketClosed(socket);
      try { await recordVerifiedSocketClose(this.state, socket, this.idleMs); }
      catch { /* Silent-partition checkpoint bounds expiry when close persistence fails. */ }
    }
    try { socket.close(code, reason); } catch { /* Already disconnected. */ }
  }

  async webSocketError(socket: WebSocket, _error: unknown): Promise<void> {
    this.rejectSocketReads(socket);
    const attached = (() => { try { return socket.deserializeAttachment() as { role?: unknown } | null; } catch { return null; } })();
    if (attached?.role !== "browser_owner") {
      await this.secureInput.socketClosed(socket);
      try { await recordVerifiedSocketClose(this.state, socket, this.idleMs); }
      catch { /* Keep the original socket teardown despite a storage outage. */ }
    }
    try { socket.close(1011, "connection unavailable"); } catch { /* Already disconnected. */ }
  }

  constructor(state: DurableObjectState, env?: { WORKFLOW_SESSION_AUTHORIZATION?: WorkflowSessionAuthorization; SESSION_DOMAIN?:string }) {
    this.idleMs = PERMANENT_IDLE_MS;
    this.state = state;
    this.env = env;
    this.sessionCheck = sessionAllowedByWorkflow(env?.WORKFLOW_SESSION_AUTHORIZATION);
    this.secureInput = new SecureInputCoordinator(state, this.sessionCheck);
    // Cloudflare replies to these liveness frames without waking a hibernating
    // DO. The response is NOT proof of current authorization; every future
    // application command must independently check the durable device/epoch.
    if (typeof state.setWebSocketAutoResponse === "function") {
      state.setWebSocketAutoResponse(
        new WebSocketRequestResponsePair("rc-v2:ping", "rc-v2:pong"),
      );
    }
  }
  async webSocketMessage(socket: WebSocket, message: string | ArrayBuffer): Promise<void> {
    // A hibernated Owner socket from the retired page is never an Agent.
    const attached = (() => { try { return socket.deserializeAttachment() as { role?: unknown } | null; } catch { return null; } })();
    if (attached?.role === "browser_owner") {
      try { socket.close(1008, "retired"); } catch { /* Already disconnected. */ }
      return;
    }
    if (await this.secureInput.handleSocketMessage(socket, message)) return;
    if (typeof message === "string" && this.handleCleanupAck(socket, message)) return;
    if (typeof message === "string" && await this.handleReadResult(socket, message)) return;
    if (await handleDeviceInfoMessage(this.state, socket, message, this.sessionCheck)) return;
    await handleIdleSocketMessage(this.state, socket, message, this.sessionCheck, this.idleMs);
  }
  async fetch(request: Request): Promise<Response> {
    if (new URL(request.url).pathname.startsWith("/ws/")) {
      return acceptAuthenticatedSocket(this.state.storage, this.state, request, this.sessionCheck, this.idleMs);
    }
    const path = new URL(request.url).pathname;
    if (request.method !== "POST") return new Response(null, { status: 405 });
    if (path.startsWith("/secure-input/")) return this.secureInput.fetch(request);
    if (path === "/web-session/issue" || path === "/web-session/redeem") {
      const binding=this.env?.WORKFLOW_SESSION_AUTHORIZATION;
      if(!binding?.authorizeWebSession)return Response.json({error:"authorization_unavailable"},{status:503});
      try {
        const input=await limitedJson(request,MAX_BOOTSTRAP_BODY);
        const authorize=(target:{attempt_id:string;session_url:string})=>this.authorizeWebTarget(target,binding);
        const result=await (path.endsWith("/issue")?issueWebSessionCode:redeemWebSessionCode)(this.state.storage,authorize,input,this.env?.SESSION_DOMAIN);
        return Response.json(result.body,{status:result.status,headers:{"cache-control":"no-store"}});
      } catch { return Response.json({error:"authorization_denied"},{status:403}); }
    }
    if (path === "/rename") {
      try { return await this.renameDevice(request); }
      catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (path === "/owner/intent/challenge" || path === "/owner/intent") {
      try {
        const payload = await limitedJson(request, path === "/owner/intent" ? 65_536 : MAX_BOOTSTRAP_BODY);
        const input = payload && typeof payload === "object" ? payload as Record<string, unknown> : {};
        if (input.action === "secure_input" &&
            (typeof input.request_id !== "string" || !await this.secureInput.validateTarget(input.request_id))) {
          return Response.json({ error: "target_changed" }, { status: 409 });
        }
        if (path === "/owner/intent/challenge") {
          const challenge = await issueOwnerIntentChallenge(this.state.storage, payload, this.idleMs);
          return Response.json(challenge.body, { status: challenge.status, headers: { "cache-control": "no-store" } });
        }
        const output = await commitOwnerIntent(this.state.storage, payload, this.idleMs);
        if (output.secureInput) {
          const secret = output.secureInput.secret;
          output.secureInput.secret = "";
          return this.secureInput.dispatchConsumed(output.secureInput.record, secret);
        }
        return Response.json(output.body, { status: output.status, headers: { "cache-control": "no-store" } });
      } catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (path === "/revoke") {
      try { return await this.revokeDevice(request); }
      catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (path === "/operation") {
      try { return await this.readFile(request, true); }
      catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (path === "/read") {
      try { return await this.readFile(request); }
      catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (path === "/devices") {
      try {
        if (request.headers.get("content-type") !== "application/json" ||
            await request.text() !== "{}") return new Response(null, { status: 400 });
        const output = await listApprovedDevices(this.state, this.sessionCheck, this.idleMs);
        return Response.json(output.body, { status: output.status, headers: { "cache-control": "no-store" } });
      } catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
    }
    if (!["/register", "/lookup", "/approve", "/session/challenge", "/session/recover", "/re-pair/status"].includes(path)) return new Response(null, { status: 404 });
    let payload: unknown;
    try { payload = await limitedJson(request, path === "/register" ? 10_000 : MAX_BOOTSTRAP_BODY); } catch { return Response.json({ error: "invalid_request" }, { status: 400 }); }
    try {
      let output: { status: number; body: object };
      if (path === "/re-pair/status") output = await checkRevokedIdentity(this.state.storage, payload);
      else if (path === "/session/challenge") output = await issueSessionChallenge(this.state.storage, payload, this.sessionCheck, this.idleMs);
      else if (path === "/session/recover") output = await authorizeSession(this.state.storage, payload, this.sessionCheck, this.idleMs);
      else if (path === "/register") {
        if ((payload as {kind?:unknown})?.kind === "github_session") {
          if (!await consumeBudget(this.state.storage,"register",MAX_REGISTRATIONS_PER_MINUTE))
            output = {status:429,body:{error:"rate_limited"}};
          else output = await registerSessionDevice(this.state.storage,payload,
            this.env?.WORKFLOW_SESSION_AUTHORIZATION,this.idleMs);
        } else output = await registerPending(this.state.storage,payload,this.idleMs);
      }
      else if (path === "/lookup") output = await lookupPending(
        this.state.storage, (payload as { verifier?: unknown })?.verifier as string,
      );
      else if (path === "/approve") {
        const pending = payload as {pairing_id?:unknown; expected_fingerprint?:unknown; expected_grant_type?:unknown};
        output = await approvePendingKey(this.state.storage, pending?.pairing_id,
          pending?.expected_fingerprint, pending?.expected_grant_type, this.idleMs);
      } else return new Response(null, {status:404});
      return Response.json(output.body, { status: output.status, headers: { "cache-control": "no-store" } });
    } catch { return Response.json({ error: "unavailable" }, { status: 503 }); }
  }
}
