import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { runInNewContext } from "node:vm";
import worker from "../src/worker.ts";

test("request_secure_input forwards explicit production classification and rejects invalid values", async () => {
  const requestId = randomUUID();
  const forwarded: unknown[] = [];
  const owner = {
    async fetch(input: RequestInfo | URL, init?: RequestInit) {
      const request = input instanceof Request ? input : new Request(input, init);
      forwarded.push(await request.json());
      return Response.json({ request_id: requestId, expires_at: Date.now() + 1_800_000, state: "pending" });
    },
  };
  const env = {
    MCP_ACCESS_TOKEN: "portal-owner-token",
    CLERK_PUBLISHABLE_KEY: "pk_live_" + Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
    CLERK_OWNER_USER_ID: "user_testowner1",
    DEVICE_COORDINATOR: { idFromName: () => "owner", get: () => owner },
  } as never;
  const call = (isProduction: unknown, presentation?: unknown) => worker.fetch(new Request("https://rca.test/mcp", {
    method: "POST",
    headers: { authorization: "Bearer portal-owner-token", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: {
      name: "request_secure_input",
      arguments: {
        purpose: "One-time test credential", is_production: isProduction,
        ...(presentation ? { presentation } : {}),
        execution: { device_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee" },
        target: { kind: "task_process", session_id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", name: "API_TOKEN" },
      },
    } }),
  }), env);

  const response = await call(false);
  assert.equal(response.status, 200);
  assert.equal((forwarded[0] as { request: { is_production: boolean } }).request.is_production, false);
  assert.deepEqual(Object.keys(forwarded[0] as object), ["request"]);
  assert.match(await response.text(), new RegExp(requestId));

  const bad = await call("false");
  assert.equal(bad.status, 200);
  assert.match(await bad.text(), /Invalid secure input request/);
  assert.equal(forwarded.length, 1);
  const presentation = { label: "Access token", placeholders: { API_TOKEN: "Enter value" } };
  const updated = await call(false, presentation);
  assert.match(await updated.text(), new RegExp(requestId));
  assert.deepEqual((forwarded[1] as { request: { presentation: unknown } }).request.presentation, presentation);
});

test("workspace status and cancellation do not depend on malformed legacy configuration", async () => {
  const requestId=randomUUID(), forwarded: unknown[]=[];
  const owner={async fetch(input:RequestInfo|URL,init?:RequestInit){
    const request=input instanceof Request?input:new Request(input,init);
    forwarded.push(await request.json());
    return Response.json({request_id:requestId,state:"pending"});
  }};
  for(const value of [undefined,"bad legacy id","user_fixture"]){
    const env={MCP_ACCESS_TOKEN:"portal-owner-token",
      CLERK_PUBLISHABLE_KEY:"pk_live_"+Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
      CLERK_OWNER_USER_ID:value,DEVICE_COORDINATOR:{idFromName:()=> "owner",get:()=>owner}} as never;
    for(const tool of ["get_secure_input_status","cancel_secure_input"]){
      const response=await worker.fetch(new Request("https://rca.test/mcp",{method:"POST",
        headers:{authorization:"Bearer portal-owner-token","content-type":"application/json"},
        body:JSON.stringify({jsonrpc:"2.0",id:1,method:"tools/call",params:{name:tool,arguments:{request_id:requestId}}}),
      }),env);
      assert.match(await response.text(),new RegExp(requestId));
      assert.deepEqual(forwarded.at(-1),{request_id:requestId,...(value==="user_fixture"?{owner_user_id:value}:{})});
    }
  }
});

test("request_secure_input schema scopes presentation metadata to task_process targets", async () => {
  const env = {
    MCP_ACCESS_TOKEN: "portal-owner-token",
    CLERK_PUBLISHABLE_KEY: "pk_live_" + Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
    CLERK_OWNER_USER_ID: "user_testowner1",
    DEVICE_COORDINATOR: { idFromName: () => "owner", get: () => ({}) },
  } as never;
  const response = await worker.fetch(new Request("https://rca.test/mcp", {
    method: "POST",
    headers: { authorization: "Bearer portal-owner-token", "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
  }), env);
  const payload = await response.json() as { result?: { tools?: Array<{ name: string; inputSchema?: Record<string, unknown> }> } };
  const tool = payload.result?.tools?.find(candidate => candidate.name === "request_secure_input");
  assert.ok(tool?.inputSchema);
  assert.deepEqual(tool.inputSchema.allOf, [{
    if: {
      required: ["target"],
      properties: { target: { required: ["kind"], properties: { kind: { const: "task_process" } } } },
    },
    then: {},
    else: { not: { required: ["presentation"] } },
  }]);
});

// Execute the served page script with synthetic DOM/Clerk/HTTP boundaries.
// No browser account, live endpoint or secret is involved in this regression.
async function secureInputPageFixture(
  target: Record<string, unknown> = { kind: "task_process", session_id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", name: "API_TOKEN" },
  auth: "signed-in" | "signed-out" | "missing" | "load-failed" | "load-stalled" | "indeterminate" | "rejected" = "signed-in",
  options: { presentation?: Record<string, unknown>; production?: boolean; deviceName?: string; execution?: Record<string, unknown>; principal?: Record<string, unknown>; hiddenInputSupported?: boolean; initialState?: string; expiresIn?: number; submitState?: string; submitExpired?: boolean; submitCancelled?: boolean; submitInterrupted?: boolean; submitStalled?: boolean; submitTargetChanged?: boolean; detailsStalled?: boolean; cancelExpired?: boolean; cancelStalled?: boolean } = {},
) {
  target ??= { kind: "task_process", session_id: "bbbbbbbb-cccc-dddd-eeee-ffffffffffff", name: "API_TOKEN" };
  const id = randomUUID();
  const origin = "https://rca.lirtual.dpdns.org";
  const env = {
    MCP_ACCESS_TOKEN: "owner-test-credential",
    CLERK_PUBLISHABLE_KEY: "pk_live_" + Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
    CLERK_OWNER_USER_ID: "user_fixture",
    DEVICE_COORDINATOR: { idFromName: () => "owner", get: () => ({}) },
  } as never;
  const page = await worker.fetch(new Request(origin + "/secure-input/" + id), env);
  assert.equal(page.status, 200);
  const html = await page.text();
  const source = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(source);
  type Handler = (event: { preventDefault(): void }) => Promise<void>;
  type Element = { hidden: boolean; disabled: boolean; checked: boolean; value: string;
    textContent: string; placeholder?: string; id?: string; type?: string; htmlFor?: string; required?: boolean;
    replaceChildren(): void; append(...children: Element[]): void; addEventListener(type: string, handler: Handler): void };
  const handlers = new Map<string, Handler>(), elements = new Map<string, Element>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, {
      hidden: new RegExp('<[^>]+id="' + id + '"[^>]*\\bhidden\\b').test(html), disabled: id === "submit", checked: false, value: "", textContent: "",
      replaceChildren() {}, append(...children) { for (const child of children) if (child.id) elements.set(child.id, child); },
      addEventListener(type, handler) {
          handlers.set(id + ":" + type, handler);
          if (id === "clerk-sdk" && type === "error" && auth === "missing") queueMicrotask(() => handler({ preventDefault() {} }));
        },
    });
    return elements.get(id)!;
  };
  const event = { preventDefault() {} };
  const invoke = (id: string, type: string) => handlers.get(id + ":" + type)!(event);
  let tokens = 0, submissions = 0, cancelled = false;
  let nextToken: Promise<string> | undefined;
  const issuedTokens = new Set<string>();
  const signals: (AbortSignal | null | undefined)[] = [];
  let resultState: { state: string; error_code?: string } | undefined = options.initialState ? { state: options.initialState } : undefined;
  let now = Date.now();
  const expiresAt = now + (options.expiresIn ?? 1_800_000);
  let nextTimer = 0;
  const timers = new Map<number, { at: number; callback: () => void }>();
  const advance = (ms: number, runTimers = true) => {
    now += ms;
    if (runTimers) for (const [id, timer] of [...timers]) if (timer.at <= now) { timers.delete(id); timer.callback(); }
  };
  const actions: string[] = [];
  const bodies: unknown[] = [];
  const clerk = auth === "missing" ? undefined : {
    load: async () => { if (auth === "load-failed") throw Error("SDK initialization failure"); if (auth === "load-stalled") await new Promise(() => {}); },
    isSignedIn: auth === "indeterminate" ? undefined : auth !== "signed-out",
    session: auth === "signed-out" || auth === "indeterminate" ? null : { getToken: async () => {
      const token = "fixture-token-" + ++tokens;
      const pending = nextToken; nextToken = undefined;
      const resolved = await (pending ?? token);
      issuedTokens.add(resolved);
      return resolved;
    } },
  };
  const execution = options.execution ?? {
    device_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", grant_type: "permanent",
  };
  runInNewContext(source, {
    document: { getElementById: element, createElement: () => ({ value: "", textContent: "", disabled: false }), addEventListener: (type: string, handler: Handler) => handlers.set("document:" + type, handler) },
    Date: class extends Date { static override now() { return now; } },
    setTimeout: (callback: () => void, delay: number) => { const id = ++nextTimer; timers.set(id, { at: now + delay, callback }); return id; },
    clearTimeout: (id: number) => timers.delete(id),
    location: { href: origin + "/secure-input/" + id + "?untrusted=1#fragment" },
    window: { Clerk: clerk }, AbortController, TextEncoder,
    CSS: { supports: (property: string, value: string) =>
      property === "-webkit-text-security" && value === "disc" && options.hiddenInputSupported !== false },
    fetch: async (url: string, init: RequestInit) => {
      const action = url.split("/").at(-1)!;
      actions.push(action);
      assert.equal(init.redirect, "manual");
      assert.equal(init.credentials, "omit");
      const authorization = new Headers(init.headers).get("authorization") ?? "";
      assert.ok(authorization.startsWith("Bearer ") && issuedTokens.delete(authorization.slice(7)), "use a fresh token for each request");
      signals.push(init.signal);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      if (body !== undefined) bodies.push(body);
      if (auth === "rejected") return Response.json({ error: "unauthorized" }, { status: 401 });
      if (action === "submit") {
        submissions++;
        if (options.submitStalled) await new Promise(() => {});
        if (options.submitTargetChanged) return Response.json({ error: "target_changed" }, { status: 409 });
        if (options.submitInterrupted) return Response.json({ request_id: id, state: "unknown", error_code: "execution_interrupted" }, { status: 503 });
        if (options.submitState) return Response.json({ request_id: id, state: options.submitState });
        if (options.submitExpired) return Response.json({ error: "expired" }, { status: 410 });
        if (options.submitCancelled) {
          cancelled = true;
          return Response.json({ error: "already_consumed" }, { status: 409 });
        }
        throw new Error("synthetic lost response");
      }
      if (action === "cancel") {
        assert.equal(init.body, "{}");
        if (options.cancelStalled) await new Promise(() => {});
        if (options.cancelExpired) return Response.json({ error: "expired" }, { status: 410 });
        cancelled = true;
        return Response.json({ request_id: id, state: "cancelled" });
      }
      if (options.detailsStalled && submissions > 0) await new Promise(() => {});
      return Response.json({ ...(resultState ?? { state: cancelled ? "cancelled" : "pending" }), purpose: "Synthetic input",
        target, execution, is_production: options.production === true, expires_at: expiresAt,
        ...(options.presentation ? { presentation: options.presentation } : {}),
        ...(options.deviceName ? { device_name: options.deviceName } : {}),
        ...(options.principal ? { provider_principal: options.principal } : {}),
      });
    },
  });
  await new Promise(resolve => setImmediate(resolve));
  return { html, headers: page.headers, id, element, invoke, actions, bodies, signals, advance, stallToken: (value: Promise<string>) => { nextToken = value; }, setResult: (value: typeof resultState) => { resultState = value; }, counts: () => ({ tokens, submissions }) };
}

test("secure input hides sign-in during initialization and uses a fixed canonical recovery link", async () => {
  const { html, headers, id } = await secureInputPageFixture(undefined, "missing");
  const login = "https://accounts.lirtual.dpdns.org/sign-in?redirect_url=" +
    encodeURIComponent("https://rca.lirtual.dpdns.org/secure-input/" + id);
  assert.ok(html.includes('id="signin" href="' + login + '">'));
  assert.match(html, /<section id="signin-panel" hidden>/);
  assert.ok(html.includes('id="recovery" hidden href="/secure-input/' + id + '">'));
  assert.ok(html.indexOf('id="status"') < html.indexOf('id="details"'));
  assert.match(html, /<script[^>]+clerk-js@6\.46\.3[^>]+data-clerk-publishable-key="pk_live_/);
  assert.match(html, /<button[^>]*id="submit"[^>]*type="submit"[^>]*disabled>Submit<\/button>/);
  assert.match(html, /<button[^>]*id="cancel"[^>]*type="button"[^>]*disabled>Cancel<\/button>/);
  assert.doesNotMatch(html, /target-confirmed/);
  assert.equal(headers.get("cache-control"), "no-store, max-age=0");
  assert.equal(headers.get("referrer-policy"), "no-referrer");
  assert.equal(headers.get("x-content-type-options"), "nosniff");
  assert.match(headers.get("content-security-policy") ?? "", /default-src 'none'/);
  assert.match(headers.get("content-security-policy") ?? "", /frame-ancestors 'none'/);
});

test("secure input distinguishes signed-out, verification failure and authenticated entry", async () => {
  for (const auth of ["signed-out", "missing", "load-failed", "indeterminate", "rejected"] as const) {
    const { element, actions } = await secureInputPageFixture(undefined, auth);
    assert.equal(element("signin-panel").hidden, auth !== "signed-out", auth);
    assert.equal(element("recovery").hidden, auth === "signed-out", auth);
    assert.equal(element("details").hidden, true, auth);
    assert.match(element("status").textContent, /sign in|unable to verify|authorization failed/i, auth);
    assert.deepEqual(actions, auth === "rejected" ? ["details"] : []);
  }
  const signedIn = await secureInputPageFixture();
  assert.equal(signedIn.element("signin-panel").hidden, true);
  assert.equal(signedIn.element("details").hidden, false);
  assert.deepEqual(signedIn.actions, ["details"]);
});

test("secure input refuses web submission when the browser cannot mask the secret field", async () => {
  const marker = "synthetic-unsupported-browser-marker";
  const { element, invoke, actions, counts } = await secureInputPageFixture(undefined, "signed-in", {
    hiddenInputSupported: false,
  });
  assert.equal(element("secret").disabled, true);
  assert.equal(element("submit").disabled, true);
  assert.equal(element("cancel").disabled, false);
  assert.match(element("status").textContent, /cannot hide secure input/i);
  element("secret").value = marker;
  await invoke("secure-form", "submit");
  assert.equal(counts().submissions, 0);
  await invoke("refresh", "click");
  assert.equal(element("submit").disabled, true);
  assert.equal(element("secret").disabled, true);
  await invoke("secure-form", "submit");
  assert.equal(counts().submissions, 0);
  assert.equal(element("refresh").hidden, true);
  assert.deepEqual(actions, ["details"]);
});

test("secure input page obtains a current Owner token per action and never re-enables uncertain submission", async () => {
  const marker = "synthetic-marker";
  const { element, invoke, actions, bodies, counts, advance } = await secureInputPageFixture(undefined, "signed-in", { deviceName: "RAY-WORKSPACE" });
  assert.equal(element("submit").disabled, false);
  assert.equal(element("execution").textContent, "RAY-WORKSPACE");
  assert.equal(element("purpose").textContent, "Synthetic input");
  assert.equal(element("status").textContent, "");
  assert.equal(element("expiry-warning").hidden, true);
  assert.equal(element("refresh").hidden, true);
  assert.equal(element("target").hidden, true);
  assert.equal(element("single-label").textContent, "Value");
  await invoke("refresh", "click");
  element("secret").value = marker;
  await invoke("secure-form", "submit");
  assert.equal(element("secret").value, "");
  assert.doesNotMatch(element("status").textContent, new RegExp(marker));
  assert.match(element("status").textContent, /checking delivery status/i);
  assert.deepEqual(bodies[actions.indexOf("submit")], { secret: marker, target_confirmed: true, production_authorized: false });
  await new Promise(resolve => setImmediate(resolve));
  for (const delay of [1000, 2000, 4000, 4000]) {
    advance(delay);
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.match(element("status").textContent, /uncertain/i);
  await invoke("refresh", "click");
  assert.equal(element("submit").disabled, true);
  await invoke("secure-form", "submit");
  assert.equal(counts().submissions, 1);
  assert.equal(element("cancel").disabled, false);
  await invoke("cancel", "click");
  assert.match(element("status").textContent, /cancelled/i);
  assert.equal(element("secure-form").hidden, true);
  assert.equal(element("refresh").hidden, true);
  assert.deepEqual(actions, ["details", "submit", "details", "details", "details", "details", "details", "details", "cancel"]);
  assert.equal(counts().tokens, actions.length);
});

test("secure input page distinguishes expiry before and during submission", async () => {
  const opened = await secureInputPageFixture(undefined, "signed-in", { initialState: "expired" });
  assert.match(opened.element("status").textContent, /expired/i);
  assert.equal(opened.element("submit").disabled, true);
  assert.equal(opened.element("secure-form").hidden, true);

  const late = await secureInputPageFixture(undefined, "signed-in", { submitExpired: true });
  late.element("secret").value = "synthetic-expired-marker";
  await late.invoke("secure-form", "submit");
  assert.match(late.element("status").textContent, /expired/i);
  assert.equal(late.element("secret").value, "");
  assert.equal(late.element("secure-form").hidden, true);
  await late.invoke("secure-form", "submit");
  assert.equal(late.counts().submissions, 1);
});

test("secure input page reconciles a cancelled request and an expiry during cancellation", async () => {
  const cancelled = await secureInputPageFixture(undefined, "signed-in", { submitCancelled: true });
  cancelled.element("secret").value = "synthetic-cancelled-marker";
  await cancelled.invoke("secure-form", "submit");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(cancelled.element("status").textContent, /cancelled/i);
  assert.equal(cancelled.element("secret").value, "");
  assert.equal(cancelled.element("secure-form").hidden, true);
  assert.deepEqual(cancelled.actions, ["details", "submit", "details"]);
  const expired = await secureInputPageFixture(undefined, "signed-in", { cancelExpired: true });
  await expired.invoke("cancel", "click");
  assert.match(expired.element("status").textContent, /expired/i);
  assert.equal(expired.element("secure-form").hidden, true);
});

test("production input requires the explicit operation button", async () => {
  const marker = "synthetic-production-marker";
  const { html, element, invoke, bodies, counts } = await secureInputPageFixture(undefined, "signed-in", { production: true, deviceName: "WORK" });
  assert.doesNotMatch(html, /production-authorized|production-authorization|type="checkbox"/);
  assert.equal(element("submit").textContent, "Submit");
  assert.equal(element("submit").type, "button");
  assert.equal(element("execution").textContent, "WORK");
  assert.equal(counts().submissions, 0);
  element("secret").value = marker;
  await invoke("secure-form", "submit");
  assert.equal(counts().submissions, 0);
  assert.equal(element("secret").value, marker);
  await invoke("submit", "click");
  assert.equal(counts().submissions, 1);
  assert.equal(element("secret").value, "");
  assert.deepEqual(bodies.find(b => typeof b === "object" && b !== null && "secret" in b), { secret: marker, target_confirmed: true, production_authorized: true });
  await invoke("submit", "click");
  assert.equal(counts().submissions, 1);
});

test("secure input page shows the safe status classification and clears it after recovery", async () => {
  const { element, invoke, setResult } = await secureInputPageFixture(undefined, "signed-in", { initialState: "unknown" });
  setResult({ state: "unknown", error_code: "timed_out" });
  await invoke("refresh", "click");
  assert.equal(element("submit").disabled, true);
  assert.equal(element("secure-form").hidden, true);
  assert.match(element("status").textContent, /Do not submit again/);
  assert.doesNotMatch(element("status").textContent, /timed_out/);
  setResult({ state: "succeeded" });
  await invoke("refresh", "click");
  assert.equal(element("submit").disabled, true);
  assert.equal(element("purpose").textContent, "Input received");
  assert.equal(element("status").textContent, "You can close this page.");
});

test("secure input page distinguishes GitHub Variable and Secret recovery", async () => {
  for (const scope of ["repository", "environment"] as const) {
    const target = scope === "repository"
      ? { repository: "lirtual/mcp-workers", name: "DEPLOY_TOKEN" }
      : { repository: "lirtual/mcp-workers", environment: "preview", name: "DEPLOY_TOKEN" };
    const variable = await secureInputPageFixture({ kind: "github_" + scope + "_variable", ...target });
    assert.match(variable.element("target").textContent, new RegExp("GitHub " + scope + " Variable · lirtual/mcp-workers"));
    assert.match(variable.element("target").textContent, /DEPLOY_TOKEN/);
    assert.equal(variable.element("submit").textContent, "Set variable");
    if (scope === "environment") assert.match(variable.element("target").textContent, /preview/);
    else assert.doesNotMatch(variable.element("target").textContent, /preview/);
    assert.match(variable.element("effect").textContent, /Replaces the current value/);
    assert.doesNotMatch(variable.element("effect").textContent, /cannot be read back/);
    const secret = await secureInputPageFixture({ kind: "github_" + scope + "_secret", ...target });
    assert.match(secret.element("target").textContent, new RegExp("GitHub " + scope + " Secret · lirtual/mcp-workers"));
    assert.match(secret.element("effect").textContent, /cannot be read back/);
    assert.match(secret.element("target").textContent, /DEPLOY_TOKEN/);
    assert.equal(secret.element("submit").textContent, "Set secret");
  }
});

test("secure input page distinguishes Cloudflare deploy and inactive version", async () => {
  const account = "a".repeat(32);
  const base = { kind: "cloudflare_worker_secret", account_id: account, worker_name: "remote-control-mcp-worker", environment: "production", name: "API_TOKEN" };
  const deploy = await secureInputPageFixture(
    { ...base, mode: "deploy" }, "signed-in",
    { principal: { provider: "cloudflare", identity: "ray@example.com", account_id: account, account_name: "lirtual" } },
  );
  assert.equal(deploy.element("target").textContent, "Cloudflare Secret · remote-control-mcp-worker · production · API_TOKEN");
  assert.equal(deploy.element("effect").textContent, "The prior secret cannot be read back.");
  assert.equal(deploy.element("submit").textContent, "Set secret & deploy");
  assert.equal(deploy.element("principal").textContent, "lirtual");
  assert.equal(deploy.element("principal-row").hidden, false);
  const version = await secureInputPageFixture({ ...base, mode: "version" });
  assert.equal(version.element("target").textContent, deploy.element("target").textContent);
  assert.doesNotMatch(version.element("target").textContent, /deploy now/);
  assert.match(version.element("effect").textContent, /without deploying/);
  assert.doesNotMatch(version.element("effect").textContent, /Deploys immediately/);
  assert.equal(version.element("submit").textContent, "Set secret");
  assert.equal(version.element("principal").textContent, account);
  const unsupported = await secureInputPageFixture({ ...base, mode: "surprise" });
  assert.equal(unsupported.element("target").textContent, "Unsupported target");
  assert.equal(unsupported.element("effect").textContent, "Unsupported target.");
  assert.equal(unsupported.element("submit").disabled, true);
});

test("ordinary hosted task input omits execution diagnostics and redundant target details", async () => {
  const attempt = "cccccccc-dddd-eeee-ffff-000000000001";
  const { html, element } = await secureInputPageFixture(undefined, "signed-in", {
    deviceName: "session-ubuntu",
    execution: {
      device_id: "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee", grant_type: "session",
      session_workflow_name: "ubuntu", session_run_id: 123, session_run_attempt: 2,
      session_attempt_id: attempt,
    },
  });
  assert.equal(element("target-summary").hidden, true);
  assert.equal(element("effect").hidden, true);
  assert.equal(element("refresh").hidden, true);
  assert.doesNotMatch(html, /exact-target|Target details|Workflow attempt ID|Marked non-production|permanently hidden|production-authorized/);
});

test("secure input clears and disables an expired pending value without sending it", async () => {
  for (const resume of [false, true]) {
    const f = await secureInputPageFixture(undefined, "signed-in", { expiresIn: 1000 });
    f.element("secret").value = "synthetic-expiry-marker";
    f.advance(1000, !resume);
    if (resume) await f.invoke("document", "visibilitychange");
    assert.equal(f.element("secret").value, "");
    assert.equal(f.element("submit").disabled, true);
    assert.equal(f.element("secure-form").hidden, true);
    assert.match(f.element("status").textContent, /Request expired/);
    await f.invoke("secure-form", "submit");
    await f.invoke("refresh", "click");
    assert.equal(f.element("submit").disabled, true);
    assert.equal(f.counts().submissions, 0);
  }
});

test("secure input rejects overdue submit even if the browser suspended its timer", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { expiresIn: 1000 });
  f.element("secret").value = "synthetic-expiry-marker";
  f.advance(1000, false);
  await f.invoke("secure-form", "submit");
  assert.equal(f.counts().submissions, 0);
  assert.equal(f.element("secret").value, "");
});

test("secure input terminal states hide input and pending-only details, preserving distinct outcomes", async () => {
  for (const state of ["succeeded", "failed", "cancelled", "expired", "unknown", "running"]) {
    const f = await secureInputPageFixture(undefined, "signed-in", { initialState: state });
    assert.equal(f.element("secure-form").hidden, true, state);
    assert.equal(f.element("pending-info").hidden, true, state);
    assert.equal(f.element("target-summary").hidden, true, state);
    assert.equal(f.element("refresh").hidden, !["unknown", "running"].includes(state), state);
  }
  const f = await secureInputPageFixture(undefined, "signed-in", { submitState: "succeeded" });
  f.element("secret").value = "synthetic-success-marker";
  await f.invoke("secure-form", "submit");
  assert.equal(f.element("purpose").textContent, "Input received");
  assert.equal(f.element("status").textContent, "You can close this page.");
  assert.equal(f.element("secure-form").hidden, true);
  assert.equal(f.counts().submissions, 1);
});

test("secure input gives bounded recovery without pretending a stalled Clerk check is signed out", async () => {
  const f = await secureInputPageFixture(undefined, "load-stalled");
  assert.equal(f.element("signin-panel").hidden, true);
  assert.equal(f.element("recovery").hidden, true);
  assert.equal(f.element("details").hidden, true);
  f.advance(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element("signin-panel").hidden, true);
  assert.equal(f.element("recovery").hidden, false);
  assert.equal(f.element("details").hidden, true);
  assert.deepEqual(f.actions, []);
});

test("submission automatically resolves the original status without resending input", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { submitState: "unknown" });
  f.setResult({ state: "running" });
  f.element("secret").value = "synthetic-auto-status";
  await f.invoke("secure-form", "submit");
  await new Promise(resolve => setImmediate(resolve));
  assert.match(f.element("status").textContent, /waiting|checking/i);
  assert.equal(f.element("refresh").hidden, true);
  f.setResult({ state: "succeeded" });
  f.advance(1000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element("purpose").textContent, "Input received");
  assert.equal(f.element("status").textContent, "You can close this page.");
  assert.equal(f.element("secure-form").hidden, true);
  assert.equal(f.element("refresh").hidden, true);
  f.advance(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details", "submit", "details", "details"]);
  assert.deepEqual(f.bodies.slice(2), [{}, {}]);
  assert.equal(f.counts().submissions, 1);
});

test("an interrupted submission is checked once per bounded interval, never resent", async () => {
  for (const submitInterrupted of [true, false]) {
    const f = await secureInputPageFixture(undefined, "signed-in", { submitInterrupted });
    f.setResult({ state: "unknown", error_code: "execution_interrupted" });
    f.element("secret").value = "synthetic-interrupted";
    await f.invoke("secure-form", "submit");
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.element("refresh").hidden, true);
    assert.equal(f.element("submit").disabled, true);
    for (const delay of [1000, 2000, 4000, 4000]) {
      f.advance(delay);
      await new Promise(resolve => setImmediate(resolve));
    }
    assert.match(f.element("status").textContent, /uncertain|unknown/i);
    assert.equal(f.element("refresh").hidden, false);
    assert.equal(f.element("submit").disabled, true);
    assert.equal(f.counts().submissions, 1);
    const calls = f.actions.length;
    assert.equal(calls, 7);
    f.advance(60_000);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(f.actions.length, calls);
    f.setResult({ state: "succeeded" });
    await f.invoke("refresh", "click");
    assert.equal(f.element("purpose").textContent, "Input received");
    assert.equal(f.element("status").textContent, "You can close this page.");
    assert.equal(f.counts().submissions, 1);
  }
});

test("stalled status check stops within the bounded window with a manual recovery entry", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { submitState: "unknown", detailsStalled: true });
  f.element("secret").value = "synthetic-stalled";
  await f.invoke("secure-form", "submit");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element("refresh").hidden, true);
  f.advance(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element("refresh").hidden, false);
  assert.equal(f.element("submit").disabled, true);
  assert.match(f.element("status").textContent, /uncertain/i);
  assert.equal(f.counts().submissions, 1);
  f.advance(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details", "submit", "details"]);
});

test("the changed target rejection explains that no input was delivered and ends automatically", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { submitTargetChanged: true });
  f.element("secret").value = "synthetic-stale-connection";
  await f.invoke("secure-form", "submit");
  assert.match(f.element("status").textContent, /connection changed.*No input was delivered/i);
  assert.equal(f.element("secret").value, "");
  assert.equal(f.element("secure-form").hidden, true);
  assert.equal(f.element("refresh").hidden, true);
  f.advance(60_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details", "submit"]);
});

test("a stalled submit response is reconciled by status without another submission", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { submitStalled: true });
  f.setResult({ state: "succeeded" });
  f.element("secret").value = "synthetic-stalled-submit";
  let finished = false;
  const submission = f.invoke("secure-form", "submit").then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details", "submit"]);
  f.advance(15_000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, true, "submission wait must end at the bounded deadline");
  await submission;
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.element("purpose").textContent, "Input received");
  assert.equal(f.element("status").textContent, "You can close this page.");
  assert.deepEqual(f.actions, ["details", "submit", "details"]);
  assert.equal(f.counts().submissions, 1);
});


test("a timed-out token acquisition cannot dispatch a late secret submission", async () => {
  const f = await secureInputPageFixture();
  let release!: (token: string) => void;
  f.stallToken(new Promise(resolve => { release = resolve; }));
  f.element("secret").value = "synthetic-late-token";
  const submission = f.invoke("secure-form", "submit");
  await new Promise(resolve => setImmediate(resolve));
  f.advance(15000);
  await submission;
  release("fixture-token-2");
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(f.counts().submissions, 0);
  assert.match(f.element("status").textContent, /not submitted/i);
  assert.equal(f.element("secret").value, "");
  assert.equal(f.element("submit").disabled, true);
  assert.equal(f.element("refresh").disabled, false);
  assert.deepEqual(f.actions, ["details"]);
});

test("a stalled cancellation releases controls at the deadline and permits read-only reconciliation", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { cancelStalled: true });
  let finished = false;
  const cancellation = f.invoke("cancel", "click").then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details", "cancel"]);
  f.advance(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, true, "cancellation must stop waiting at the deadline");
  await cancellation;
  assert.equal(f.signals[1]?.aborted, true);
  assert.match(f.element("status").textContent, /cancellation.*unknown/i);
  assert.equal(f.element("refresh").disabled, false);
  assert.equal(f.element("submit").disabled, true);
  f.setResult({ state: "cancelled" });
  await f.invoke("refresh", "click");
  assert.match(f.element("status").textContent, /request cancelled/i);
  assert.deepEqual(f.actions, ["details", "cancel", "details"]);
});

test("a timed-out cancellation token cannot dispatch a late cancellation", async () => {
  const f = await secureInputPageFixture();
  let release!: (token: string) => void;
  f.stallToken(new Promise(resolve => { release = resolve; }));
  let finished = false;
  const cancellation = f.invoke("cancel", "click").then(() => { finished = true; });
  await new Promise(resolve => setImmediate(resolve));
  f.advance(15000);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(finished, true);
  await cancellation;
  assert.match(f.element("status").textContent, /cancellation not submitted/i);
  release("fixture-token-2");
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(f.actions, ["details"]);
  assert.equal(f.element("refresh").disabled, false);
});


test("a token resolving after the request expires cannot send the secret even before timers fire", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { expiresIn: 1000 });
  let release!: (token: string) => void;
  f.stallToken(new Promise(resolve => { release = resolve; }));
  f.element("secret").value = "synthetic-expired-token";
  const submission = f.invoke("secure-form", "submit");
  await new Promise(resolve => setImmediate(resolve));
  f.advance(1000, false);
  release("fixture-token-2");
  await submission;
  assert.deepEqual(f.actions, ["details"]);
  assert.equal(f.element("secret").value, "");
  assert.equal(f.element("submit").disabled, true);
});

test("dynamic form renders native input types and submits complete values once", async () => {
  const f = await secureInputPageFixture({ kind: "task_process", session_id: randomUUID(), fields: [
    { id: "USER", label: "账号", type: "text" },
    { id: "PASS", label: "密码", type: "password" },
  ] }, "signed-in", { hiddenInputSupported: false, submitState: "succeeded" });
  assert.equal(f.element("single-value").hidden, true);
  assert.equal(f.element("field-USER").type, "text");
  assert.equal(f.element("field-PASS").type, "password");
  // The dynamically inserted labels/inputs must not use the browser's inline
  // defaults: each field has its own row and a full-width, touch-sized control.
  assert.match(f.html, /#form-fields label\{display:block;/);
  assert.match(f.html, /\.field\{display:block;width:100%;min-width:0;max-width:100%;min-height:44px;[^}]*font-size:16px/);
  assert.match(f.html, /input.className = "field"/);

  f.element("field-USER").value = " 中文 ";
  await f.invoke("secure-form", "submit");
  assert.equal(f.counts().submissions, 0);
  f.element("field-PASS").value = "p".repeat(8192);
  await f.invoke("secure-form", "submit");
  assert.equal(f.counts().submissions, 0);
  const pass = ' x"中 ' + String.fromCharCode(92);
  f.element("field-PASS").value = pass;
  await f.invoke("secure-form", "submit");
  assert.equal(f.counts().submissions, 1);
  assert.deepEqual(JSON.parse((f.bodies.find(b => typeof b === "object" && b !== null && "secret" in b) as {secret:string}).secret),
    { USER: " 中文 ", PASS: pass });
  assert.equal(f.element("field-USER").value, "");
  assert.equal(f.element("field-PASS").value, "");
  await f.invoke("secure-form", "submit");
  assert.equal(f.counts().submissions, 1);
});

test("secure input shows deadline only when actionable and preserves the exact expiry", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { expiresIn: 180000 });
  assert.equal(f.element("expiry-warning").hidden, true);
  assert.equal(f.element("refresh").hidden, true);
  f.advance(60000);
  assert.equal(f.element("expiry-warning").hidden, false);
  assert.equal(f.element("submit").disabled, false);
  f.advance(120000);
  assert.equal(f.element("expiry-warning").hidden, true);
  assert.equal(f.element("submit").disabled, true);
  assert.equal(f.element("refresh").hidden, true);
  assert.match(f.element("status").textContent, /Request expired/);
});

test("secure input success replaces the task purpose and hides all pending controls", async () => {
  const f = await secureInputPageFixture(undefined, "signed-in", { submitState: "succeeded" });
  f.element("secret").value = "synthetic";
  await f.invoke("secure-form", "submit");
  assert.equal(f.element("purpose").textContent, "Input received");
  assert.equal(f.element("purpose").hidden, false);
  assert.equal(f.element("secure-form").hidden, true);
  assert.equal(f.element("target-summary").hidden, true);
  assert.equal(f.element("pending-info").hidden, true);
  assert.equal(f.element("refresh").hidden, true);
  assert.equal(f.element("secret").value, "");
});

test("production provider actions require deliberate activation with the actual effect visible", async () => {
  const cases = [
    [{kind:"github_repository_secret",repository:"owner/repo",name:"TOKEN"}, "Set secret"],
    [{kind:"github_environment_variable",repository:"owner/repo",environment:"production",name:"NAME"}, "Set variable"],
    [{kind:"cloudflare_worker_secret",account_id:"a".repeat(32),worker_name:"worker",environment:"production",name:"TOKEN",mode:"deploy"}, "Set secret & deploy"],
    [{kind:"cloudflare_worker_secret",account_id:"a".repeat(32),worker_name:"worker",environment:"production",name:"TOKEN",mode:"version"}, "Set secret"],
  ] as const;
  for (const [target, label] of cases) {
    const f = await secureInputPageFixture({...target}, "signed-in", {production:true,submitState:"succeeded"});
    assert.equal(f.element("submit").textContent,label);
    assert.equal(f.element("submit").type,"button");
    assert.equal(f.element("target-summary").hidden,false);
    assert.equal(f.element("execution").hidden,true);
    assert.equal(f.counts().submissions,0);
    f.element("secret").value="synthetic";
    await f.invoke("secure-form","submit");
    assert.equal(f.counts().submissions,0);
    await f.invoke("submit","click");
    assert.equal(f.counts().submissions,1);
    assert.deepEqual(f.bodies.find(b => typeof b === "object" && b !== null && "secret" in b), {secret:"synthetic",target_confirmed:true,production_authorized:true});
    assert.equal(f.element("purpose").textContent,"Operation completed");
    assert.equal(f.element("refresh").hidden,true);
  }
});

test("hosted input hides session metadata and uses the same visible actions in both classifications", async () => {
  for (const production of [false, true]) {
    const f = await secureInputPageFixture(undefined, "signed-in", {
      production, deviceName: "session-ubuntu-123",
      execution: { device_id: randomUUID(), grant_type: "session", session_run_id: 123 },
      presentation: { label: "Access token", placeholders: { API_TOKEN: "Enter access token" } },
    });
    assert.equal(f.element("target-summary").hidden, true);
    assert.equal(f.element("execution").hidden, true);
    assert.equal(f.element("execution").textContent, "");
    assert.equal(f.element("single-label").textContent, "Access token");
    assert.equal(f.element("secret").placeholder, "Enter access token");
    assert.equal(f.element("secret").value, "");
    assert.equal(f.element("submit").textContent, "Submit");
    assert.equal(f.element("refresh").hidden, true);
    assert.equal(f.counts().submissions, 0);
  }
});

test("declared form hints use existing field IDs and do not supply values", async () => {
  const f = await secureInputPageFixture({ kind: "task_process", session_id: randomUUID(), fields: [
    { id: "USER", label: "Account", type: "text" },
    { id: "PASS", label: "Password", type: "password" },
  ] }, "signed-in", { presentation: { placeholders: { USER: "Email address" } } });
  assert.equal(f.element("single-value").hidden, true);
  assert.equal(f.element("field-USER").placeholder, "Email address");
  assert.equal(f.element("field-PASS").placeholder, "");
  assert.equal(f.element("field-USER").value, "");
  assert.equal(f.element("field-PASS").value, "");
  assert.equal(f.element("field-PASS").type, "password");
});

test("Cloudflare target account remains distinguishable when no friendly account name is returned", async () => {
  for (const account_id of ["a".repeat(32), "b".repeat(32)]) {
    const f = await secureInputPageFixture({
      kind: "cloudflare_worker_secret", account_id, worker_name: "example-worker",
      environment: "default", name: "EXAMPLE_VALUE", mode: "deploy",
    }, "signed-in", { principal: { provider: "cloudflare", identity: "owner@example.test", account_id } });
    assert.equal(f.element("principal").textContent, account_id);
    assert.equal(f.element("principal-row").hidden, false);
  }
});
