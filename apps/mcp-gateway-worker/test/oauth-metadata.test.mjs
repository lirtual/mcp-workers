import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayFetch } from "../src/worker.ts";

const origin = "https://mcp.example.test";
const issuer = "https://clerk.example.test";
const env = {
  CLERK_SECRET_KEY: "sk_test_example",
  CLERK_PUBLISHABLE_KEY: "pk_test_example",
  CLERK_OWNER_USER_ID: "user_Test123",
  CLERK_ISSUER: issuer,
  GATEWAY_ORIGIN: origin,
  PORTAL_MCP_URL: "https://portal.example.test/mcp",
  CF_ACCESS_CLIENT_ID: "gateway-machine-id",
  CF_ACCESS_CLIENT_SECRET: "gateway-machine-secret",
};
const metadataUrl = issuer + "/.well-known/oauth-authorization-server";
const metadata = {
  issuer,
  authorization_endpoint: issuer + "/oauth/authorize",
  token_endpoint: issuer + "/oauth/token",
  jwks_uri: issuer + "/.well-known/jwks.json",
  code_challenge_methods_supported: ["S256"],
  client_id_metadata_document_supported: true,
};
const request = (method = "GET") => new Request(origin + "/.well-known/oauth-authorization-server", { method });

test("authorization-server metadata relays Clerk's current document without credentials", async () => {
  let requested;
  const response = await gatewayFetch(request(), env, {
    fetchAuthorizationServerMetadata: async (url, init) => {
      requested = { url, init };
      return Response.json(metadata);
    },
  });
  assert.equal(response.status, 200);
  assert.equal(requested.url, metadataUrl);
  assert.equal(requested.init.method, "GET");
  assert.equal(requested.init.redirect, "manual");
  assert.deepEqual(Object.keys(requested.init.headers).sort(), ["accept"]);
  assert.deepEqual(await response.json(), metadata);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal(response.headers.get("access-control-allow-origin"), "*");
});

test("authorization-server metadata supports HEAD and CORS preflight", async () => {
  let calls = 0;
  const dependencies = { fetchAuthorizationServerMetadata: async () => { calls++; return Response.json(metadata); } };
  const head = await gatewayFetch(request("HEAD"), env, dependencies);
  assert.equal(head.status, 200);
  assert.equal(await head.text(), "");
  const options = await gatewayFetch(request("OPTIONS"), env, dependencies);
  assert.equal(options.status, 204);
  assert.equal(options.headers.get("access-control-allow-methods"), "GET, HEAD, OPTIONS");
  assert.equal(calls, 1);
});

test("authorization-server metadata rejects issuer substitution and insecure endpoints", async (t) => {
  for (const [name, value] of [
    ["wrong issuer", { ...metadata, issuer: "https://attacker.example.test" }],
    ["insecure authorization endpoint", { ...metadata, authorization_endpoint: "http://clerk.example.test/oauth/authorize" }],
    ["missing token endpoint", { ...metadata, token_endpoint: undefined }],
  ]) {
    await t.test(name, async () => {
      const response = await gatewayFetch(request(), env, {
        fetchAuthorizationServerMetadata: async () => Response.json(value),
      });
      assert.equal(response.status, 502);
      assert.deepEqual(await response.json(), { error: "authorization_server_metadata_invalid" });
    });
  }
});

test("authorization-server metadata fails closed on redirects, upstream errors and invalid JSON", async (t) => {
  const cases = [
    ["redirect", () => new Response(null, { status: 302, headers: { location: "https://attacker.example.test" } })],
    ["upstream error", () => new Response(null, { status: 503 })],
    ["invalid JSON", () => new Response("{", { status: 200, headers: { "content-type": "application/json" } })],
  ];
  for (const [name, makeResponse] of cases) {
    await t.test(name, async () => {
      const response = await gatewayFetch(request(), env, {
        fetchAuthorizationServerMetadata: async () => makeResponse(),
      });
      assert.equal(response.status, 502);
    });
  }
});

test("authorization-server metadata route does not accept POST", async () => {
  const response = await gatewayFetch(request("POST"), env, {
    fetchAuthorizationServerMetadata: async () => { throw new Error("must not fetch"); },
  });
  assert.equal(response.status, 405);
});


test("authorization-server metadata rejects invalid UTF-8", async () => {
  const response = await gatewayFetch(request(), env, {
    fetchAuthorizationServerMetadata: async () => new Response(new Uint8Array([0xff, 0xfe]), {
      status: 200,
      headers: { "content-type": "application/json" },
    }),
  });
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "authorization_server_metadata_invalid" });
});
