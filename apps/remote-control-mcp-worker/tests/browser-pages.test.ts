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

test("all three served pages use a shared shell and retain response security contracts", async () => {
  const pages = await Promise.all(["/", "/pair", inputPath].map(page));
  for (const { html } of pages) {
    assert.equal((html.match(/<!doctype html>/g) ?? []).length, 1);
    assert.match(html, /<main><header><span class="page-label">Remote Control Agent<\/span><h1>/);
    assert.match(html, /prefers-color-scheme:dark/);
    assert.doesNotMatch(html, /<link[^>]*rel="stylesheet"/);
  }
  const common = pages.map(({ html }) => /<style[^>]*>([\s\S]*?@media\(max-width:520px\)\{[\s\S]*?\n\})/.exec(html)?.[1]);
  assert.ok(common[0]);
  assert.deepEqual(common, [common[0], common[0], common[0]]);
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

test("pairing only displays sign-in for a confirmed signed-out Owner", async () => {
  const { html } = await page("/pair");
  const source = /<script nonce="[^"]+">([\s\S]*?)<\/script>/.exec(html)?.[1];
  assert.ok(source);
  for (const state of ["signed-out", "unknown", "signed-in", "load-failed"] as const) {
    const elements = new Map<string, { hidden: boolean; disabled: boolean; textContent: string; checked: boolean }>();
    const element = (id: string) => {
      if (!elements.has(id)) elements.set(id, { hidden: ["details", "login"].includes(id), disabled: id === "approve", textContent: "", checked: false });
      return elements.get(id)!;
    };
    let appended: { onload?: () => Promise<void> } | undefined;
    let requests = 0;
    const pending = new Map<string, string>();
    runInNewContext(source, {
      document: { getElementById: element, createElement: () => ({ setAttribute() {} }), head: { appendChild(value: typeof appended) { appended = value; } } },
      location: { hash: "#AAAAAAAAAA", search: "", pathname: "/pair" }, history: { replaceState() {} },
      sessionStorage: { getItem: (key: string) => pending.get(key), setItem: (key: string, value: string) => pending.set(key, value), removeItem: (key: string) => pending.delete(key) },
      setTimeout: () => 1, clearTimeout() {}, Date,
      Clerk: { isSignedIn: state === "signed-out" ? false : state === "unknown" ? undefined : true,
        session: state === "signed-in" ? { getToken: async () => "synthetic" } : null,
        load: async () => { if (state === "load-failed") throw Error("Unavailable"); } },
      fetch: async () => { requests++; return Response.json({ name: "<synthetic>", fingerprint: "abc", grant_type: "permanent", expires_at: Date.now() + 10000 }); },
    });
    assert.ok(appended?.onload);
    await appended.onload();
    assert.equal(element("login").hidden, state !== "signed-out", state);
    assert.equal(element("details").hidden, state !== "signed-in", state);
    assert.equal(requests, state === "signed-in" ? 1 : 0, state);
    if (state === "signed-in") assert.equal(element("name").textContent, "<synthetic>");
    if (state === "unknown" || state === "load-failed") assert.match(element("status").textContent, /Unable to verify/);
  }
});
