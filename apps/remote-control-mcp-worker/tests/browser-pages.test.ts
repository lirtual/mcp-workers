import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import worker from "../src/worker.ts";

const origin = "https://rca.lirtual.dpdns.org";
const env = {
  MCP_ACCESS_TOKEN: "synthetic-owner",
  CLERK_PUBLISHABLE_KEY: "pk_live_" + Buffer.from("clerk.lirtual.dpdns.org$").toString("base64"),
  CLERK_OWNER_USER_ID: "user_fixture",
  DEVICE_COORDINATOR: { idFromName: () => "owner", get: () => ({}) },
} as never;
const inputPath = "/secure-input/aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";

async function page(path: string) {
  const response = await worker.fetch(new Request(origin + path), env);
  assert.equal(response.status, 200);
  return { html: await response.text(), headers: response.headers };
}

test("all four served pages use a shared shell and retain response security contracts", async () => {
  const pages = await Promise.all(["/", "/pair", inputPath, "/web-session"].map(page));
  for (const { html } of pages) {
    assert.equal((html.match(/<!doctype html>/g) ?? []).length, 1);
    assert.match(html, /<main><header><span class="page-label">Remote Control Agent<\/span><h1>/);
    assert.match(html, /prefers-color-scheme:dark/);
    assert.doesNotMatch(html, /<link[^>]*rel="stylesheet"/);
  }
  const common = pages.map(({ html }) => /<style[^>]*>([\s\S]*?@media\(max-width:520px\)\{[\s\S]*?\n\})/.exec(html)?.[1]);
  assert.ok(common[0]);
  assert.deepEqual(common, [common[0], common[0], common[0], common[0]]);
  for (const { html, headers } of pages.slice(1)) {
    const nonce = /<script nonce="([^"]+)">/.exec(html)?.[1];
    assert.ok(nonce);
    assert.ok(html.includes('<style nonce="' + nonce + '">'));
    assert.ok(headers.get("content-security-policy")?.includes("'nonce-" + nonce + "'"));
    assert.match(headers.get("content-security-policy") ?? "", /default-src 'none'/);
    assert.match(headers.get("cache-control") ?? "", /no-store/);
    assert.equal(headers.get("referrer-policy"), "no-referrer");
  }
});

test("Clerk Owner pages allow only the documented Protect and challenge sources", async () => {
  const install = await page("/");
  const installPolicy = install.headers.get("content-security-policy")!;
  assert.doesNotMatch(installPolicy, /protect\.clerk\.com|challenges\.cloudflare\.com|blob:|static\.cloudflareinsights\.com/);
  for (const path of ["/pair", inputPath]) {
    const { headers, html } = await page(path);
    const policy = headers.get("content-security-policy")!;
    const directives = new Map(policy.split(";").map(d => {
      const [name, ...sources] = d.trim().split(/\s+/);
      return [name!, sources];
    }));
    const nonce = /<script nonce="([^"]+)">/.exec(html)?.[1];
    assert.ok(nonce);
    assert.deepEqual(directives.get("script-src"), [
      ...(path === inputPath ? ["'self'"] : []),
      "'nonce-" + nonce + "'",
      "https://clerk.lirtual.dpdns.org", "https://*.protect.clerk.com", "https://challenges.cloudflare.com",
    ]);
    assert.deepEqual(directives.get("connect-src"), [
      "'self'",
      "https://clerk.lirtual.dpdns.org", "https://*.protect.clerk.com:*",
    ]);
    assert.deepEqual(directives.get("frame-src"), [
      "https://clerk.lirtual.dpdns.org", "https://*.protect.clerk.com", "https://challenges.cloudflare.com",
    ]);
    assert.deepEqual(directives.get("worker-src"), ["'self'", "blob:"]);
    assert.deepEqual(directives.get("default-src"), ["'none'"]);
    assert.deepEqual(directives.get("frame-ancestors"), ["'none'"]);
    assert.deepEqual(directives.get("form-action"), [path === inputPath ? "'self'" : "'none'"]);
    assert.doesNotMatch(policy, /static\.cloudflareinsights\.com|unsafe-eval/);
  }
});

test("retired browser handoff page and subroutes are not served", async () => {
  for (const path of ["/browser-handoff", "/browser-handoff/start", "/browser-handoff/ws"]) {
    const response = await worker.fetch(new Request(origin + path), env);
    assert.equal(response.status, 404);
  }
});

type PairingElement = {
  hidden: boolean; disabled: boolean; textContent: string; checked: boolean;
  onclick?: () => Promise<void> | void; onchange?: () => void;
};
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>(done => { resolve = done; });
  return { promise, resolve };
}
const flush = () => new Promise<void>(resolve => setImmediate(resolve));

async function pairingFixture(state: "signed-out" | "unknown" | "signed-in" | "load-failed" = "signed-in", validFor = 60000) {
  const { html } = await page("/pair");
  const source = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(source);
  const elements = new Map<string, PairingElement>();
  const element = (id: string) => {
    if (!elements.has(id)) elements.set(id, { hidden: ["details", "login"].includes(id), disabled: id === "approve", textContent: "", checked: false });
    return elements.get(id)!;
  };
  let appended: { onload?: () => Promise<void>; onerror?: () => void } | undefined;
  const requests: { path: string; options: RequestInit }[] = [];
  const pending = new Map<string, string>();
  const timers = new Map<number, { fn: () => void; delay: number }>();
  let timerId = 0;
  let now = Date.now();
  class Clock extends Date { static override now() { return now; } }
  const behavior = {
    getToken: async () => "synthetic",
    load: async () => { if (state === "load-failed") throw Error("Unavailable"); },
    fetch: async (path: string, _options: RequestInit): Promise<Response> => path === "/pair/lookup"
      ? Response.json({ pairing_id: "synthetic-id", name: "<synthetic>", fingerprint: "abc", grant_type: "permanent", expires_at: now + validFor })
      : Response.json({ status: "approved", grant_type: "permanent" }),
  };
  runInNewContext(source, {
    document: { getElementById: element, createElement: () => ({ setAttribute() {} }), head: { appendChild(value: typeof appended) { appended = value; } } },
    location: { hash: "#AAAAAAAAAA", search: "", pathname: "/pair" }, history: { replaceState() {} },
    sessionStorage: { getItem: (key: string) => pending.get(key), setItem: (key: string, value: string) => pending.set(key, value), removeItem: (key: string) => pending.delete(key) },
    setTimeout: (fn: () => void, delay: number) => { const id = ++timerId; timers.set(id, {fn, delay}); return id; },
    clearTimeout: (id: number) => timers.delete(id), Date: Clock, AbortController,
    Clerk: { isSignedIn: state === "signed-out" ? false : state === "unknown" ? undefined : true,
      session: state === "signed-in" ? { getToken: () => behavior.getToken() } : null,
      load: () => behavior.load() },
    fetch: (path: string, options: RequestInit) => { requests.push({path, options}); return behavior.fetch(path, options); },
  });
  assert.ok(appended?.onload);
  const sdk = appended;
  function fireDeadline() {
    const entry = [...timers].find(([, timer]) => timer.delay === 15000);
    assert.ok(entry, "expected an active 15-second deadline");
    timers.delete(entry[0]);
    entry[1].fn();
  }
  function approve() {
    element("match").checked = true;
    element("match").onchange!();
    return element("approve").onclick!();
  }
  return { element, sdk, requests, behavior, fireDeadline, approve, timers, advanceClock: (ms: number) => { now += ms; } };
}

test("pairing only displays sign-in for a confirmed signed-out Owner", async () => {
  for (const state of ["signed-out", "unknown", "signed-in", "load-failed"] as const) {
    const { element, sdk, requests } = await pairingFixture(state);
    await sdk.onload!();
    assert.equal(element("login").hidden, state !== "signed-out", state);
    assert.equal(element("details").hidden, state !== "signed-in", state);
    assert.equal(requests.length, state === "signed-in" ? 1 : 0, state);
    if (state === "signed-in") assert.equal(element("name").textContent, "<synthetic>");
    if (state === "unknown" || state === "load-failed") assert.match(element("status").textContent, /Unable to verify/);
  }
});

test("pairing review presents concise access details and keeps the exact approval contract", async () => {
  const { html } = await page("/pair");
  assert.match(html, /<dt>Access<\/dt>/);
  assert.match(html, /<dt>Request expires<\/dt>/);
  assert.doesNotMatch(html, /Review this device before approving|<dt>Grant<\/dt>|<dt>Expires<\/dt>/);
  assert.match(html, /The fingerprint matches my terminal/);
  for (const grant of ["permanent", "temporary"] as const) {
    const f = await pairingFixture();
    const expires = Date.now() + 60000;
    const fingerprint = "0123456789abcdef01234567";
    f.behavior.fetch = async (path) => path === "/pair/lookup"
      ? Response.json({ pairing_id: "synthetic-id", name: "Device", fingerprint, grant_type: grant, expires_at: expires })
      : Response.json({ status: "approved", grant_type: grant });
    await f.sdk.onload!();
    assert.equal(f.element("details").hidden, false);
    assert.equal(f.element("status").textContent, "");
    assert.equal(f.element("mode").textContent, grant === "permanent" ? "Permanent" : "Temporary");
    assert.equal(f.element("expiry").textContent, new Date(expires).toLocaleTimeString());
    assert.equal(f.element("fingerprint").textContent, fingerprint);
    assert.equal(f.element("approve").disabled, true);
    await f.element("approve").onclick!();
    assert.equal(f.requests.length, 1);
    await f.approve();
    assert.deepEqual(JSON.parse(String(f.requests[1]!.options.body)), { pairing_id: "synthetic-id", expected_fingerprint: fingerprint, expected_grant_type: grant });
    assert.match(f.element("status").textContent, /Device approved/);
  }
});

test("pairing SDK and Clerk initialization timeouts stop with recovery and no late lookup", async () => {
  for (const phase of ["sdk", "clerk"] as const) {
    const f = await pairingFixture();
    const late = deferred<void>();
    f.behavior.load = () => late.promise;
    const loading = phase === "clerk" ? f.sdk.onload!() : undefined;
    await flush();
    f.fireDeadline();
    await loading;
    assert.match(f.element("status").textContent, /reopen|installer/i);
    assert.equal(f.element("login").hidden, true);
    assert.equal(f.element("details").hidden, true);
    late.resolve();
    if (phase === "sdk") await f.sdk.onload!();
    await flush();
    assert.equal(f.requests.length, 0);
    assert.equal(f.timers.size, 0);
  }
});

test("pairing lookup timeout ignores a late response and never displays an unconfirmed device", async () => {
  const f = await pairingFixture();
  const late = deferred<Response>();
  f.behavior.fetch = () => late.promise;
  const loading = f.sdk.onload!();
  await flush();
  assert.equal(f.requests.length, 1);
  f.fireDeadline();
  await loading;
  assert.match(f.element("status").textContent, /reopen|installer/i);
  assert.equal(f.requests[0]!.options.signal?.aborted, true);
  late.resolve(Response.json({ pairing_id: "late", name: "late", fingerprint: "abc", grant_type: "permanent", expires_at: Date.now() + 60000 }));
  await flush();
  assert.equal(f.element("details").hidden, true);
  assert.equal(f.timers.size, 0);
});

test("pairing approval deadline includes token acquisition and prevents a late approval dispatch", async () => {
  const f = await pairingFixture();
  await f.sdk.onload!();
  const late = deferred<string>();
  f.behavior.getToken = () => late.promise;
  const approval = f.approve();
  f.fireDeadline();
  await approval;
  assert.match(f.element("status").textContent, /Approval not submitted.*reopen/i);
  late.resolve("synthetic");
  await flush();
  assert.equal(f.requests.length, 1, "only lookup may have been sent");
  assert.equal(f.element("details").hidden, true);
  assert.equal(f.timers.size, 0);
});

test("pairing lookup does not dispatch a late token when the timeout callback is delayed", async () => {
  const f = await pairingFixture();
  const late = deferred<string>();
  f.behavior.getToken = () => late.promise;
  const loading = f.sdk.onload!();
  await flush();
  f.advanceClock(15001);
  late.resolve("synthetic");
  await loading;
  assert.equal(f.requests.length, 0, "lookup must not start beyond the absolute deadline");
  assert.equal(f.element("details").hidden, true);
  assert.match(f.element("status").textContent, /reopen|installer/i);
  assert.equal(f.timers.size, 0);
});

test("pairing approval does not dispatch a token after its absolute wait deadline", async () => {
  const f = await pairingFixture();
  await f.sdk.onload!();
  const late = deferred<string>();
  f.behavior.getToken = () => late.promise;
  const approval = f.approve();
  f.advanceClock(15001);
  late.resolve("synthetic");
  await approval;
  assert.equal(f.requests.length, 1, "only lookup may have been sent");
  assert.match(f.element("status").textContent, /Approval not submitted/i);
  assert.equal(f.timers.size, 0);
});

test("pairing approval does not dispatch when the reviewed pairing expires during token acquisition", async () => {
  const f = await pairingFixture("signed-in", 1000);
  await f.sdk.onload!();
  const late = deferred<string>();
  f.behavior.getToken = () => late.promise;
  const approval = f.approve();
  f.advanceClock(1001);
  late.resolve("synthetic");
  await approval;
  assert.equal(f.requests.length, 1, "only lookup may have been sent");
  assert.match(f.element("status").textContent, /Approval not submitted|expired/i);
  assert.equal(f.timers.size, 0);
});

test("pairing approval timeout is Unknown, aborts the wait, and ignores late success without retry", async () => {
  for (const phase of ["response", "body"] as const) {
    const f = await pairingFixture();
    await f.sdk.onload!();
    const late = deferred<Response>();
    const body = deferred<object>();
    f.behavior.fetch = () => phase === "response" ? late.promise : Promise.resolve({
      ok: true, status: 200, json: () => body.promise,
    } as Response);
    const approval = f.approve();
    await flush();
    assert.equal(f.requests.length, 2);
    f.fireDeadline();
    await approval;
    const message = f.element("status").textContent;
    assert.match(message, /unknown.*do not repeat/i);
    assert.equal(f.requests[1]!.options.signal?.aborted, true);
    late.resolve(Response.json({ status: "approved", grant_type: "permanent" }));
    body.resolve({ status: "approved", grant_type: "permanent" });
    await flush();
    await f.approve();
    assert.equal(f.element("status").textContent, message);
    assert.equal(f.requests.length, 2);
    assert.equal(f.timers.size, 0);
  }
});

test("pairing successful approval sends the exact reviewed fingerprint and Grant once", async () => {
  const f = await pairingFixture();
  await f.sdk.onload!();
  await f.approve();
  await f.approve();
  assert.match(f.element("status").textContent, /Device approved.*connection status/i);
  assert.equal(f.requests.length, 2);
  assert.deepEqual(JSON.parse(String(f.requests[1]!.options.body)), {
    pairing_id: "synthetic-id", expected_fingerprint: "abc", expected_grant_type: "permanent",
  });
  assert.equal(f.timers.size, 0);
});
