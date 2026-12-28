import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import {
  cancelSecureInputRecord, consumeSecureInputRecord, createSecureInputRecord,
  getSecureInputRecord, markSecureInputUnknownForSocket, parseSecureInputRequest,
  pruneSecureInputRecords, publicSecureInputRecord, secureInputTargetBinding,
  startSecureInputDispatch, updateSecureInputStatus, validateSecureInputSecret, normalizeSecureInputValue, type SecureInputRecord,
} from "../src/secure-input.ts";

const MINUTE = 60_000;
const confirmed = { target_confirmed: true, production_authorized: true } as const;
function makeStore() {
  const rows = new Map<string, unknown>();
  let tail = Promise.resolve();
  const base = {
    get: async <T>(key: string) => rows.get(key) as T | undefined,
    put: async (key: string, value: unknown) => { rows.set(key, structuredClone(value)); },
    delete: async (key: string) => rows.delete(key),
    list: async <T>({ prefix, limit }: { prefix: string; limit: number }) =>
      new Map([...rows].filter(([key]) => key.startsWith(prefix)).slice(0, limit)) as Map<string, T>,
  };
  return {
    ...base, rows,
    transaction: async <T>(fn: (tx: typeof base) => Promise<T>) => {
      let release!: () => void;
      const previous = tail;
      tail = new Promise<void>(resolve => { release = resolve; });
      await previous;
      try { return await fn(base); } finally { release(); }
    },
  };
}
const deviceId = randomUUID();
const execution = { device_id: deviceId, epoch: "current-epoch", grant_type: "permanent" as const };
function githubInput(overrides: Record<string, unknown> = {}) {
  return {
    purpose: "Configure the test deployment credential",
    execution: { device_id: deviceId },
    target: { kind: "github_environment_secret", repository: "lirtual/mcp-workers",
      environment: "staging", name: "DEPLOY_TOKEN" },
    ...overrides,
  };
}
async function createPending(store: ReturnType<typeof makeStore>, now = 1_800_000_000_000) {
  const parsed = parseSecureInputRequest(githubInput());
  assert.ok(parsed);
  store.rows.set("session:epoch:" + deviceId, execution.epoch);
  return createSecureInputRecord(store as never, parsed, execution, {
    provider: "github", identity: "lirtual", repository: "lirtual/mcp-workers", permission: "admin",
  }, now);
}

async function historicalRecord(store: ReturnType<typeof makeStore>, now = 1_800_000_000_000) {
  const current = await createPending(store, now);
  const { owner_scope: _scope, target_binding: _binding, ...base } = current;
  const canonical = JSON.stringify({
    request_id: base.request_id, task_id: base.task_id, owner_user_id: "owner_user_1",
    purpose: base.purpose, target: base.target, execution: base.execution,
    is_production: base.is_production, provider_principal: base.provider_principal,
  });
  const record = { ...base, owner_user_id: "owner_user_1",
    target_binding: Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))).toString("hex") };
  await store.put("secure-input:" + record.request_id, record);
  return record;
}

test("request parser accepts only exact supported targets and bounded metadata", () => {
  const parsed = parseSecureInputRequest(githubInput());
  assert.ok(parsed);
  assert.equal(parsed.target.kind, "github_environment_secret");
  assert.equal(parsed.target.name, "DEPLOY_TOKEN");
  assert.equal(parsed.execution.device_id, deviceId);
  assert.equal(parseSecureInputRequest(githubInput({ unexpected: "field" })), null);
  assert.equal(parseSecureInputRequest(githubInput({ purpose: "\nsecret" })), null);
  assert.equal(parseSecureInputRequest(githubInput({ execution: { device_id: "not-a-uuid" } })), null);
  assert.equal(parseSecureInputRequest(githubInput({ target: { ...githubInput().target, repository: "owner/../repo" } })), null);
  assert.equal(parseSecureInputRequest(githubInput({ target: { ...githubInput().target, name: "bad-name" } })), null);
  assert.equal(parseSecureInputRequest(githubInput({ target: { ...githubInput().target, extra: true } })), null);
});

test("request metadata binds target and execution epoch without storing credential material", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  assert.equal(record.state, "pending");
  assert.equal(record.owner_scope, "workspace");
  assert.equal(Object.hasOwn(record, "owner_user_id"), false);
  assert.equal(record.execution.epoch, "current-epoch");
  assert.equal(record.provider_principal?.identity, "lirtual");
  assert.equal(record.is_production, true);
  assert.equal(record.expires_at, now + 30 * MINUTE);
  assert.match(record.target_binding, /^[a-f0-9]{64}$/);
  assert.equal(await secureInputTargetBinding(record), record.target_binding);
  const stored = store.rows.get("secure-input:" + record.request_id) as Record<string, unknown>;
  assert.ok(stored);
  for (const key of ["secret", "secret_digest", "ciphertext"]) assert.equal(Object.hasOwn(stored, key), false);
  assert.equal(JSON.stringify(stored).includes("DEPLOY_TOKEN_VALUE"), false);
});

test("pending input remains usable beyond five minutes until its 30-minute deadline", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  const later = now + 30 * MINUTE - 1;
  const observed = await getSecureInputRecord(store as never, record.request_id, later);
  assert.equal((observed.body as SecureInputRecord).state, "pending");
  assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, later)).status, 200);
  assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, later)).status, 409);
});

test("a new request cannot outlive the target's earlier grant deadline", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const parsed = parseSecureInputRequest(githubInput());
  assert.ok(parsed);
  const expiresAt = now + 12 * MINUTE;
  const record = await createSecureInputRecord(store as never, parsed,
    { ...execution, grant_type: "temporary", expires_at: expiresAt }, undefined, now);
  assert.equal(record.expires_at, expiresAt);
  assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, expiresAt)).status, 410);
});

test("secret validation rejects empty, NUL and oversized values", () => {
  assert.equal(validateSecureInputSecret("value"), true);
  assert.equal(validateSecureInputSecret("line one\nline two"), true);
  assert.equal(validateSecureInputSecret(""), false);
  assert.equal(validateSecureInputSecret("   \n  "), false);
  assert.equal(validateSecureInputSecret("a\0b"), false);
  assert.equal(validateSecureInputSecret("x".repeat(8193)), false);
});

test("consumption is atomic and a request can be submitted only once", async () => {
  const store = makeStore(), record = await createPending(store);
  const results = await Promise.all([
    consumeSecureInputRecord(store as never, record.request_id, confirmed),
    consumeSecureInputRecord(store as never, record.request_id, confirmed),
  ]);
  assert.equal(results.filter(result => result.status === 200).length, 1);
  assert.equal(results.filter(result => result.status === 409).length, 1);
  const stored = store.rows.get("secure-input:" + record.request_id) as SecureInputRecord;
  assert.equal(stored.state, "unknown");
  assert.equal(typeof stored.consumed_at, "number");
  assert.equal(Object.hasOwn(stored, "secret"), false);
  const firstDispatch = await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch");
  assert.equal(firstDispatch.status, 200);
  assert.equal((await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch")).status, 409);
});

test("retired personal and mixed-ownership records are inaccessible and prune only at the original retention deadline", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await historicalRecord(store, now);
  const key = "secure-input:" + record.request_id;
  for (const old of [record, { ...record, owner_scope: "workspace" }]) {
    await store.put(key, old);
    assert.equal((await getSecureInputRecord(store as never, record.request_id, now)).status, 404);
    assert.equal((await cancelSecureInputRecord(store as never, record.request_id, now)).status, 404);
    assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, now)).status, 404);
    await assert.rejects(secureInputTargetBinding(old as unknown as SecureInputRecord), /invalid_secure_input_ownership/);
    assert.deepEqual(store.rows.get(key), old);
  }
  await store.put(key, record);
  const deadline = record.expires_at + 24 * 60 * MINUTE;
  await pruneSecureInputRecords(store as never, record.expires_at);
  assert.deepEqual(store.rows.get(key), { ...record, state: "expired", updated_at: record.expires_at });
  await pruneSecureInputRecords(store as never, deadline - 1);
  assert.equal(store.rows.has(key), true);
  await pruneSecureInputRecords(store as never, deadline);
  assert.equal(store.rows.has(key), false);
});

test("workspace cancellation and expiry never consume a request", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  assert.equal((await cancelSecureInputRecord(store as never, record.request_id, now)).status, 200);
  assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, now)).status, 409);
  const expired = await createPending(store, now);
  assert.equal((await consumeSecureInputRecord(store as never, expired.request_id, confirmed, expired.expires_at)).status, 410);
  assert.equal((await getSecureInputRecord(store as never, expired.request_id, expired.expires_at)).status, 200);
  assert.equal((store.rows.get("secure-input:" + expired.request_id) as SecureInputRecord).state, "expired");
});

test("Agent status updates are bound to the exact device epoch and monotonic state", async () => {
  const store = makeStore(), record = await createPending(store);
  await consumeSecureInputRecord(store as never, record.request_id, confirmed);
  await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch");
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, randomUUID(), "current-epoch", "accepted")).status, 404);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, "old-epoch", "accepted")).status, 404);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "accepted")).status, 200);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "running")).status, 200);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "succeeded")).status, 200);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "failed", "provider_write_failed")).status, 409);
  const stored = store.rows.get("secure-input:" + record.request_id) as SecureInputRecord;
  assert.equal(stored.state, "succeeded");
  assert.equal(stored.error_code, undefined);
});

test("unknown preserves the Agent's safe failure classification until a confirmed result", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  await consumeSecureInputRecord(store as never, record.request_id, confirmed, now);
  await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch", now);
  await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "accepted", undefined, now + 1);
  const result = await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "unknown", "timed_out", now + 2);
  assert.deepEqual(result.body, { request_id: record.request_id, state: "unknown", error_code: "timed_out" });
  const observed = await getSecureInputRecord(store as never, record.request_id, now + 3);
  assert.equal((observed.body as SecureInputRecord).error_code, "timed_out");
  assert.equal(Reflect.get(publicSecureInputRecord(observed.body as SecureInputRecord), "error_code"), "timed_out");
  await markSecureInputUnknownForSocket(store as never, deviceId, "current-epoch", now + 4);
  assert.equal((store.rows.get("secure-input:" + record.request_id) as SecureInputRecord).error_code, "timed_out");
  assert.equal((await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch", now + 4)).status, 409);
  const resolved = await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "succeeded", undefined, now + 5);
  assert.deepEqual(resolved.body, { request_id: record.request_id, state: "succeeded" });
  assert.equal((store.rows.get("secure-input:" + record.request_id) as SecureInputRecord).error_code, undefined);
});

test("stale accepted/running requests become unknown, never replayed", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  await consumeSecureInputRecord(store as never, record.request_id, confirmed, now);
  await startSecureInputDispatch(store as never, record.request_id, deviceId, "current-epoch", now);
  await updateSecureInputStatus(store as never, record.request_id, deviceId, "current-epoch", "accepted", undefined, now + 1);
  const result = await getSecureInputRecord(store as never, record.request_id, now + 3 * MINUTE);
  assert.equal(result.status, 200);
  assert.equal((result.body as SecureInputRecord).state, "unknown");
});


test("production delivery requires a separate explicit authorization before one-time consume", async () => {
  const store = makeStore(), record = await createPending(store);
  const denied = await consumeSecureInputRecord(store as never, record.request_id,
    { target_confirmed: true, production_authorized: false });
  assert.equal(denied.status, 403);
  assert.equal((store.rows.get("secure-input:" + record.request_id) as SecureInputRecord).state, "pending");
  const accepted = await consumeSecureInputRecord(store as never, record.request_id, confirmed);
  assert.equal(accepted.status, 200);
  assert.equal(typeof accepted.record?.production_authorized_at, "number");
});


test("the retained-record limit admits exactly 64 even under concurrent creation", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  for (let i = 0; i < 63; i++) {
    const record = await createPending(store, now);
    assert.equal((await cancelSecureInputRecord(store as never, record.request_id, now)).status, 200);
  }
  const results = await Promise.allSettled([createPending(store, now), createPending(store, now)]);
  assert.equal(results.filter(result => result.status === "fulfilled").length, 1);
  assert.equal(results.filter(result => result.status === "rejected").length, 1);
  assert.equal([...store.rows.keys()].filter(key => key.startsWith("secure-input:")).length, 64);
  await assert.rejects(createPending(store, now), /secure_input_capacity/);
});

test("bounded pruning recovers a previously over-capacity store without deleting retained evidence", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  store.rows.clear();
  for (let i = 0; i < 65; i++) {
    const id = randomUUID();
    store.rows.set("secure-input:" + id, { ...record, request_id: id, task_id: id, state: "cancelled",
      expires_at: i === 0 ? now - 24 * 60 * MINUTE : now + 5 * MINUTE });
  }
  assert.equal(await pruneSecureInputRecords(store as never, now - 1), false);
  assert.equal(store.rows.size, 65);
  assert.equal(await pruneSecureInputRecords(store as never, now), true);
  assert.equal(store.rows.size, 64);
  await assert.rejects(createPending(store, now), /secure_input_capacity/);
});

test("task form declaration and canonical input reject ambiguous or oversized values before consumption", async () => {
  const store = makeStore();
  const target = { kind: "task_process", session_id: randomUUID(), fields: [
    { id: "USER", label: "账号", type: "text" }, { id: "PASS", label: "密码", type: "password" },
  ] };
  const parsed = parseSecureInputRequest(githubInput({ target, is_production: false }));
  assert.ok(parsed);
  for (const bad of [{ ...target, name: "TOKEN" }, { ...target, fields: [] },
    { ...target, fields: [target.fields[0], target.fields[0]] },
    { ...target, fields: [{ ...target.fields[0], type: "email" }] },
    { ...target, fields: [{ ...target.fields[0], label: "\ud800" }] }]) {
    assert.equal(parseSecureInputRequest(githubInput({ target: bad })), null);
  }
  const value = JSON.stringify({ USER: " 中文 ", PASS: " synthetic-form-marker-1133 " });
  assert.equal(normalizeSecureInputValue(parsed.target, value), JSON.stringify({ PASS: " synthetic-form-marker-1133 ", USER: " 中文 " }));
  const record = await createSecureInputRecord(store as never, parsed, execution, undefined);
  store.rows.set("session:epoch:" + deviceId, execution.epoch);
  for (const bad of ["old-scalar", '{"USER":"x"}', '{"USER":"x","PASS":12}', '{"USER":"x","PASS":" "}',
    '{"USER":"x","USER":"y","PASS":"z"}', '{"USER":"x","PASS":"y","OTHER":"z"}',
    JSON.stringify({USER:"x".repeat(8192), PASS:"y"}), JSON.stringify({USER:"\ud800", PASS:"y"})]) {
    assert.equal(normalizeSecureInputValue(parsed.target, bad), null);
    const refused = await consumeSecureInputRecord(store as never, record.request_id, confirmed, Date.now(),
      r => normalizeSecureInputValue(r.target, bad) !== null);
    assert.equal(refused.status, 400);
    assert.equal((store.rows.get("secure-input:" + record.request_id) as SecureInputRecord).state, "pending");
  }
  assert.equal((await consumeSecureInputRecord(store as never, record.request_id, confirmed, Date.now(),
    r => normalizeSecureInputValue(r.target, value) !== null)).status, 200);
  assert.ok(!JSON.stringify([...store.rows]).includes(" synthetic-form-marker-1133 "));
});

test("presentation metadata is optional, target-scoped, and preserves the old target representation", async () => {
  const target = { kind: "task_process", session_id: randomUUID(), name: "TOKEN" };
  const input = githubInput({ target });
  const presentation = { label: "Access token", placeholders: { TOKEN: "Enter access token" } };
  const parsed = parseSecureInputRequest({ ...input, presentation });
  assert.ok(parsed);
  assert.deepEqual(parsed.target, target);
  assert.deepEqual(parsed.presentation, presentation);
  for (const invalid of [
    {}, { label: " " }, { label: "x".repeat(257) }, { placeholders: {} },
    { placeholders: { OTHER: "Enter value" } }, { placeholders: { TOKEN: 12 } },
    { unexpected: "text" },
  ]) assert.equal(parseSecureInputRequest({ ...input, presentation: invalid }), null);
  assert.equal(parseSecureInputRequest(githubInput({ presentation })), null);
  const form = { kind: "task_process", session_id: randomUUID(), fields: [
    { id: "USER", label: "Account", type: "text" }, { id: "PASS", label: "Password", type: "password" },
  ] };
  assert.equal(parseSecureInputRequest(githubInput({ target: form, presentation: { label: "Duplicate" } })), null);
  const declared = parseSecureInputRequest(githubInput({ target: form, presentation: { placeholders: { USER: "Email address" } } }));
  assert.ok(declared);
  assert.deepEqual(declared.target, form);
  const record = await createSecureInputRecord(makeStore() as never, parsed, execution);
  assert.deepEqual((publicSecureInputRecord(record) as { presentation: unknown }).presentation, presentation);
  assert.equal(await secureInputTargetBinding(record), record.target_binding);
  assert.notEqual(await secureInputTargetBinding({ ...record, presentation: { label: "Different" } }), record.target_binding);
});

test("workspace records preserve the exact V119 signed digest and accept a retained unknown receipt", async () => {
  const store = makeStore(), now = 1_800_000_000_000;
  const record = await createPending(store, now);
  // Independent V119 canonical shape, including property order.
  const canonical = JSON.stringify({
    request_id: record.request_id, task_id: record.task_id, owner_scope: "workspace",
    purpose: record.purpose, target: record.target, execution: record.execution,
    is_production: record.is_production, provider_principal: record.provider_principal,
  });
  const original = Buffer.from(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical))).toString("hex");
  assert.equal(await secureInputTargetBinding(record), original);
  assert.equal(record.target_binding, original);
  const prior = { ...record, target_binding: original, state: "unknown", consumed_at: now, dispatch_started_at: now };
  await store.put("secure-input:" + record.request_id, prior);
  assert.equal((await updateSecureInputStatus(store as never, record.request_id, deviceId, execution.epoch, "succeeded", undefined, now + 1)).status, 200);
  const result = await getSecureInputRecord(store as never, record.request_id, now + 1);
  assert.equal((result.body as SecureInputRecord).state, "succeeded");
  assert.equal((result.body as SecureInputRecord).target_binding, original);
  assert.equal(Object.hasOwn(publicSecureInputRecord(record), "presentation"), false);
});
