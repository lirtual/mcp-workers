import assert from "node:assert/strict";
import { randomUUID, createHash } from "node:crypto";
import test from "node:test";
import { DeviceCoordinator } from "../src/worker.ts";

test("secure input request requires the current authenticated target socket and provider preflight", async () => {
  const id = randomUUID(), epoch = "target-epoch-1", rows = new Map<string, unknown>();
  rows.set("device:" + id, { device_id: id, name: "session-ubuntu", revoked: false,
    grant_type: "permanent", approved_at: Date.now(), public_key: "key",
    fingerprint: "a".repeat(24), last_verified_online_at: Date.now(), idle_window_ms: 14 * 86_400_000 });
  rows.set("session:epoch:" + id, epoch);
  const socket = {
    readyState: WebSocket.OPEN,
    sent: [] as string[],
    deserializeAttachment: () => ({ device_id: id, epoch }),
    send(value: string) { this.sent.push(value); },
  };
  const base = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { rows.set(key, value); },
    delete: async (key: string) => rows.delete(key),
    list: async <T>({ prefix, limit }: { prefix: string; limit: number }) =>
      new Map([...rows].filter(([key]) => key.startsWith(prefix)).slice(0, limit)) as Map<string, T>,
  };
  const storage = {
    ...base,
    transaction: async <T>(fn: (tx: typeof base) => Promise<T>) => fn(base),
  };
  const owner = new DeviceCoordinator({
    storage, getWebSockets: (tag: string) => tag === "device:" + id ? [socket as unknown as WebSocket] : [],
  } as unknown as DurableObjectState);
  const creation = owner.fetch(new Request("https://do.internal/secure-input/request", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ request: {
      purpose: "Check deployment credential access", execution: { device_id: id },
      target: { kind: "github_repository_secret", repository: "lirtual/mcp-workers", name: "DEPLOY_TOKEN" },
    } }),
  }));
  await new Promise(resolve => setImmediate(resolve));
  const frame = JSON.parse(socket.sent[0]!) as { kind: string; preflight_id: string };
  assert.equal(frame.kind, "secure_input_prepare");
  await owner.webSocketMessage(socket as unknown as WebSocket, JSON.stringify({
    kind: "secure_input_prepare_result", preflight_id: frame.preflight_id, status: "ready",
    provider_principal: { provider: "github", identity: "lirtual", repository: "lirtual/mcp-workers", permission: "admin" },
  }));
  const response = await creation;
  assert.equal(response.status, 200);
  const record = await response.json() as { request_id: string; state: string; execution: Record<string, unknown>; device_name?: string };
  assert.equal(record.state, "pending");
  assert.equal("epoch" in record.execution, false);
  assert.equal(record.device_name, undefined);
  rows.set("device:" + id, { ...(rows.get("device:" + id) as object), name: "RAY-WORKSPACE" });
  const status = await owner.fetch(new Request("https://do.internal/secure-input/status", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ request_id: record.request_id }),
  }));
  assert.equal(status.status, 200);
  const viewed = await status.json() as { device_name?: string; execution: { device_id: string }; target: { repository: string; name: string } };
  assert.equal(viewed.device_name, "RAY-WORKSPACE");
  assert.equal(viewed.execution.device_id, id);
  assert.equal(viewed.target.repository, "lirtual/mcp-workers");
  assert.equal(viewed.target.name, "DEPLOY_TOKEN");
  // Legacy internal create format fails before provider preflight, rather than creating
  // records with a substituted person. Existing stored personal records are different.
  const before = socket.sent.length;
  assert.equal((await owner.fetch(new Request("https://do.internal/secure-input/request",{
    method:"POST",body:JSON.stringify({owner_user_id:"user_owner",request:{
      purpose:"Synthetic legacy create",execution:{device_id:id},
      target:{kind:"github_repository_secret",repository:"lirtual/mcp-workers",name:"DEPLOY_TOKEN"}
    }})
  }))).status,400);
  assert.equal(socket.sent.length,before);
  const current=rows.get("secure-input:"+record.request_id) as import("../src/secure-input.ts").SecureInputRecord;
  const legacyId=randomUUID();
  const canonical={request_id:legacyId,task_id:legacyId,owner_user_id:"user_owner",
    purpose:current.purpose,target:current.target,execution:current.execution,is_production:current.is_production,
    provider_principal:current.provider_principal};
  const legacy={...canonical,target_binding:createHash("sha256").update(JSON.stringify(canonical)).digest("hex"),
    state:"pending",created_at:Date.now(),updated_at:Date.now(),expires_at:Date.now()+60_000};
  rows.set("secure-input:"+legacyId,legacy);
  const submit=(legacyOwner?:string)=>owner.fetch(new Request("https://do.internal/secure-input/submit",{
    method:"POST",body:JSON.stringify({request_id:legacyId,...(legacyOwner?{owner_user_id:legacyOwner}:{}),
      secret:"synthetic-marker",target_confirmed:true,production_authorized:true})
  }));
  assert.equal((await submit()).status,404);
  assert.equal((await submit("user_other")).status,400);
  assert.equal((await submit("user_owner")).status,400);
  for (const action of ["status", "cancel"]) {
    const post = (oldPayload: boolean) => owner.fetch(new Request("https://do.internal/secure-input/"+action, {
      method:"POST",body:JSON.stringify({request_id:legacyId,...(oldPayload?{owner_user_id:"user_owner"}:{})})
    }));
    assert.equal((await post(false)).status,404);
    assert.equal((await post(true)).status,400);
  }
  assert.equal(socket.sent.length,before);
  assert.deepEqual(rows.get("secure-input:"+legacyId),legacy);

});

test("secure task input requires the same live Workflow physical Attempt at creation and dispatch", async () => {
  const id = randomUUID(), attempt = randomUUID(), epoch = "session-epoch", rows = new Map<string, unknown>();
  const expires = Date.now() + 60_000;
  rows.set("device:" + id, { device_id: id, name: "session-ubuntu", revoked: false,
    grant_type: "session", approved_at: Date.now(), public_key: "key",
    fingerprint: "a".repeat(24), session_attempt_id: attempt, session_run_id: 123,
    session_run_attempt: 1, session_workflow_name: "ubuntu", expires_at: expires });
  rows.set("session:epoch:" + id, epoch);
  const decision = { allowed: true, attempt_id: attempt, github_run_id: 123,
    github_run_attempt: 1, workflow_name: "ubuntu", expires_at: expires };
  let currentDecision: unknown = decision;
  let authorizationCalls = 0;
  const sent: string[] = [];
  const connectedAt = Date.now();
  let metadataReported = false;
  const socket = {
    readyState: WebSocket.OPEN,
    deserializeAttachment: () => ({ device_id: id, epoch, connected_at: connectedAt,
      device_info_reported: metadataReported }),
    send(value: string) { sent.push(value); },
  } as unknown as WebSocket;
  const base = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { rows.set(key, value); },
    delete: async (key: string) => rows.delete(key),
    list: async <T>({ prefix, limit }: { prefix: string; limit: number }) =>
      new Map([...rows].filter(([key]) => key.startsWith(prefix)).slice(0, limit)) as Map<string, T>,
  };
  const storage = { ...base, transaction: async <T>(fn: (tx: typeof base) => Promise<T>) => fn(base) };
  const owner = new DeviceCoordinator({
    storage, getWebSockets: (tag: string) => tag === "device:" + id ? [socket] : [],
  } as unknown as DurableObjectState, { WORKFLOW_SESSION_AUTHORIZATION: {
    async authorizeSessionAttempt(input) {
      authorizationCalls++;
      assert.deepEqual(input, { attempt_id: attempt });
      return currentDecision;
    },
  } });
  const post = (route: string, data: object) => owner.fetch(new Request("https://do.internal/secure-input/" + route, {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify(data),
  }));
  const request = { purpose: "Synthetic task input", execution: { device_id: id }, is_production: false,
    target: { kind: "task_process", session_id: randomUUID(), name: "SYNTHETIC_MARKER" } as Record<string, unknown> };
  const create = async (presentation?: object) => {
    const pending = post("request", { request: { ...request, ...(presentation ? { presentation } : {}) } });
    await new Promise(resolve => setImmediate(resolve));
    const frame = JSON.parse(sent.at(-1)!);
    assert.equal(frame.kind, "secure_input_prepare");
    assert.deepEqual(frame.target, request.target);
    assert.equal(Object.hasOwn(frame, "presentation"), false);
    await owner.webSocketMessage(socket, JSON.stringify({
      kind: "secure_input_prepare_result", preflight_id: frame.preflight_id, status: "ready",
    }));
    const response = await pending;
    assert.equal(response.status, 200);
    const record = await response.json() as { request_id: string; execution: Record<string, unknown> };
    assert.equal(record.execution.session_attempt_id, attempt);
    assert.equal(record.execution.session_run_id, 123);
    assert.equal(record.execution.session_run_attempt, 1);
    assert.deepEqual((record as { presentation?: object }).presentation, presentation);
    return record.request_id;
  };
  const dispatchCount = () => sent.filter(frame => JSON.parse(frame).kind === "secure_input").length;
  const submit = (request_id: string) => post("submit", {
    request_id, secret: "synthetic-test-marker", target_confirmed: true, production_authorized: false,
  });
  for (const change of [{ allowed: false }, { github_run_id: 124 }, { github_run_attempt: 2 },
      { attempt_id: randomUUID() }, { expires_at: expires + 1000 }]) {
    currentDecision = decision;
    const requestId = await create();
    const priorCalls = authorizationCalls;
    currentDecision = { ...decision, ...change };
    assert.equal((await submit(requestId)).status, 503);
    assert.ok(authorizationCalls > priorCalls, "dispatch must ask Workflow again");
    assert.equal(dispatchCount(), 0, "invalid physical Attempt must not receive any input");
  }
  currentDecision = { ...decision, allowed: false };
  const priorFrames = sent.length;
  assert.equal((await post("request", { request })).status, 503);
  assert.equal(sent.length, priorFrames);
  currentDecision = decision;
  const requestId = await create({ label: "Input value" });
  assert.equal((await submit(requestId)).status, 200);
  assert.equal(dispatchCount(), 1);
  const dispatched = JSON.parse(sent.at(-1)!);
  assert.deepEqual(dispatched.target, request.target);
  assert.equal(Object.hasOwn(dispatched, "presentation"), false);
  assert.equal(dispatched.provider_principal, null, "task submit must include the explicit null principal required by the Agent");
  await owner.webSocketMessage(socket, JSON.stringify({ kind: "secure_input_ack", request_id: requestId, status: "accepted" }));
  await owner.webSocketMessage(socket, JSON.stringify({ kind: "secure_input_progress", request_id: requestId, status: "running" }));
  await owner.webSocketMessage(socket, JSON.stringify({ kind: "secure_input_result", request_id: requestId, status: "succeeded" }));
  const viewed = await (await post("status", {request_id: requestId})).json() as {
    state: string; device_name?: string; execution: { device_id: string; session_workflow_name?: string; session_attempt_id?: string };
  };
  assert.equal(viewed.state, "succeeded");
  assert.equal(viewed.device_name, "session-ubuntu");
  assert.equal(viewed.execution.device_id, id);
  assert.equal(viewed.execution.session_workflow_name, "ubuntu");
  assert.equal(viewed.execution.session_attempt_id, attempt);
  assert.equal((await submit(requestId)).status, 409);
  assert.equal(dispatchCount(), 1, "consumed request cannot send twice");

  const scalarTarget = request.target;
  request.target = { kind: "task_process", session_id: randomUUID(), fields: [
    { id: "USER", label: "账号", type: "text" }, { id: "PASS", label: "密码", type: "password" },
  ] };
  const previousFrames = sent.length;
  const previousRecords = [...rows.keys()].filter(key => key.startsWith("secure-input:")).length;
  const report = (version: string | undefined, reported: boolean, recordedAt: number) => {
    metadataReported = reported;
    rows.set("device:" + id, { ...(rows.get("device:" + id) as object), last_connected_at: recordedAt,
      device_info: { hostname: "fixture", os: "linux", os_version: "fixture", arch: "x64",
        environment: "native", ...(version !== undefined ? { agent_version: version } : {}) } });
  };
  for (const [version, reported, recordedAt] of [
    ["v0.1.80", true, connectedAt],
    ["v0.1.81", false, connectedAt],
    ["v0.1.81", true, connectedAt - 1],
    [undefined, true, connectedAt],
    ["v0.1.81-candidate", true, connectedAt],
  ] as const) {
    report(version, reported, recordedAt);
    const rejected = await post("request", { request });
    assert.equal(rejected.status, 409);
    assert.deepEqual(await rejected.json(), { error: "agent_upgrade_required" });
    assert.equal(sent.length, previousFrames, "unsupported form must never reach the socket");
    assert.equal([...rows.keys()].filter(key => key.startsWith("secure-input:")).length, previousRecords,
      "unsupported form must not create a request");
  }
  report("v0.1.80", true, connectedAt);
  const formTarget = request.target;
  request.target = scalarTarget;
  const display = { label: "Input value", placeholders: { SYNTHETIC_MARKER: "Enter value" } };
  const legacyScalar = await create(display);
  const displayed = await (await post("status", {request_id: legacyScalar})).json() as {presentation?: object};
  assert.deepEqual(displayed.presentation, display);
  assert.equal((await post("cancel", { request_id: legacyScalar })).status, 200);
  request.target = formTarget;
  report("v0.1.81", true, connectedAt);
  const formId = await create({ placeholders: { USER: "Account name" } });
  const formSubmit = (secret: string) => post("submit", { request_id: formId, secret, target_confirmed: true, production_authorized: false });
  assert.equal((await formSubmit("old-scalar")).status, 400);
  assert.equal((await formSubmit('{"USER":"x"}')).status, 400);
  assert.equal(dispatchCount(), 1);
  assert.equal((rows.get("secure-input:" + formId) as {state:string}).state, "pending");
  const formSecret = JSON.stringify({USER:" synthetic-user ",PASS:"synthetic-密码"});
  assert.equal((await formSubmit(formSecret)).status, 200);
  assert.equal(dispatchCount(), 2);
  assert.deepEqual(JSON.parse(sent.at(-1)!).target, request.target);
  assert.equal(Object.hasOwn(JSON.parse(sent.at(-1)!), "presentation"), false);
  assert.equal(JSON.parse(sent.at(-1)!).secret, JSON.stringify({PASS:"synthetic-密码",USER:" synthetic-user "}));
  assert.equal((await formSubmit(formSecret)).status, 409);
  assert.equal(dispatchCount(), 2);
  assert.ok(!JSON.stringify([...rows]).includes("synthetic-密码"));
  request.target = scalarTarget;

  const viewedStale = await create();
  const submittedStale = await create();
  rows.set("session:epoch:" + id, "replacement-epoch");
  const stale = await (await post("status", {request_id: viewedStale})).json() as {state: string; error_code?: string; consumed_at?: number};
  assert.equal(stale.state, "failed");
  assert.equal(stale.error_code, "target_changed");
  assert.equal(stale.consumed_at, undefined);
  const rejected = await submit(submittedStale);
  assert.equal(rejected.status, 409);
  assert.deepEqual(await rejected.json(), {error: "target_changed"});
  const rejectedState = await (await post("status", {request_id: submittedStale})).json() as {state: string; error_code?: string; consumed_at?: number};
  assert.equal(rejectedState.state, "failed");
  assert.equal(rejectedState.error_code, "target_changed");
  assert.equal(rejectedState.consumed_at, undefined);
  assert.equal((await submit(viewedStale)).status, 409);
  assert.equal(dispatchCount(), 2, "a replaced connection cannot consume or dispatch stale requests");
});
