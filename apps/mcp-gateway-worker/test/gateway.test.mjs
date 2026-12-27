import assert from "node:assert/strict";
import { test } from "node:test";
import { gatewayFetch } from "../src/worker.ts";

const origin = "https://gateway.example.test";
const portal = "https://portal.example.test/mcp";
const env = {
  CLERK_SECRET_KEY: "sk_test_example",
  CLERK_PUBLISHABLE_KEY: "pk_test_example",
  CLERK_ISSUER: "https://issuer.example.test",
  GATEWAY_ORIGIN: origin,
  PORTAL_MCP_URL: portal,
  CF_ACCESS_CLIENT_ID: "gateway-machine-id",
  CF_ACCESS_CLIENT_SECRET: "gateway-machine-secret",
};
const message = (method, params = undefined) =>
  JSON.stringify({ jsonrpc: "2.0", id: 1, method, ...(params ? { params } : {}) });
const request = (server, method = "POST", body = message("tools/list"), headers = {}) =>
  new Request(origin + "/mcp/" + server, {
    method,
    headers: { authorization: "Bearer test-oauth", ...(method === "POST" ? { "content-type": "application/json" } : {}), ...headers },
    ...(method === "POST" ? { body } : {}),
  });
const jsonResponse = (payload) => Response.json(payload, { headers: { "content-type": "application/json" } });
const toolList = () => jsonResponse({
  jsonrpc: "2.0", id: 1, result: { tools: [
    { name: "sentry_issue_list" },
    { name: "raindrop_collection_list" },
    { name: "portal_toggle_single_server" },
  ] },
});

test("unauthenticated MCP GET exposes a resource-specific 401 challenge for Clerk discovery", async () => {
  const response = await gatewayFetch(new Request(origin + "/mcp/sentry"), env);
  assert.equal(response.status, 401);
  assert.match(response.headers.get("www-authenticate") ?? "", /oauth-protected-resource\/mcp\/sentry/);
  const challenge = response.headers.get("www-authenticate") ?? "";
  assert.match(challenge, /scope="openid"/);
  assert.doesNotMatch(challenge, /offline_access/);
  const metadata = await gatewayFetch(new Request(origin + "/.well-known/oauth-protected-resource/mcp/sentry"), env);
  assert.equal(metadata.status, 200);
  const body = await metadata.json();
  assert.deepEqual(body.scopes_supported, ["openid"]);
  assert.equal(JSON.stringify(body).includes("public_metadata"), false);
  assert.equal(JSON.stringify(body).includes("private_metadata"), false);
});

test("authenticated tool discovery projects the current server and strips caller credentials", async () => {
  let forwarded = 0;
  const response = await gatewayFetch(request("sentry"), env, {
    verifyOAuth: async (_, resource) => resource === origin + "/mcp/sentry" ? "authorized" : "invalid",
    sendPortal: async (url, init) => {
      forwarded++;
      assert.equal(url, portal);
      assert.equal(init.redirect, "manual");
      assert.equal(init.headers.get("CF-Access-Client-Id"), "gateway-machine-id");
      assert.equal(init.headers.get("CF-Access-Client-Secret"), "gateway-machine-secret");
      assert.equal(init.headers.has("authorization"), false);
      assert.equal(init.headers.has("cookie"), false);
      return toolList();
    },
  });
  assert.equal(forwarded, 1);
  assert.equal(response.status, 200);
  assert.deepEqual((await response.json()).result.tools.map((t) => t.name), ["sentry_issue_list"]);
  assert.equal(response.headers.has("CF-Access-Client-Secret"), false);
});

test("direct cross-server and Portal management calls never reach the shared machine identity", async () => {
  for (const name of ["raindrop_collection_list", "portal_toggle_single_server", "portal_codemode_execute"]) {
    let forwarded = false;
    const response = await gatewayFetch(request("sentry", "POST", message("tools/call", { name })), env, {
      verifyOAuth: async () => "authorized",
      sendPortal: async () => { forwarded = true; return jsonResponse({}); },
    });
    assert.equal(response.status, 403, name);
    assert.equal(forwarded, false, name);
  }
});

test("invalid authorization, non-person credentials and insufficient scope never forward a tools/call", async () => {
  for (const [verification, status] of [["invalid",401],["forbidden",403],["insufficient_scope",403]]) {
    let forwarded = false;
    const response = await gatewayFetch(request("sentry","POST",message("tools/call",{name:"sentry_issue_list"})), env, {
      verifyOAuth: async () => verification,
      sendPortal: async () => { forwarded = true; return toolList(); },
    });
    assert.equal(response.status, status);
    assert.equal(forwarded, false);
  }
});

test("non-person credentials receive 403 without a login challenge", async () => {
  let forwarded = false;
  const response = await gatewayFetch(request("sentry"), env, {
    verifyOAuth: async () => "forbidden",
    sendPortal: async () => { forwarded = true; return toolList(); },
  });
  assert.equal(response.status, 403);
  assert.equal(response.headers.has("www-authenticate"), false);
  assert.equal(forwarded, false);
});

test("Gateway uses the pinned Clerk SDK for opaque token identity and Resource checks", async () => {
  const originalFetch = globalThis.fetch;
  const originalNodeEnv = process.env.NODE_ENV;
  const api = "https://clerk-test.invalid";
  const sdkEnv = {
    ...env,
    CLERK_SECRET_KEY: "sk_test_Synthetic",
    CLERK_PUBLISHABLE_KEY: "pk_test_Y2xlcmsuZXhhbXBsZS5jb20k",
  };
  let audience = origin + "/mcp/sentry";
  let subject = "user_Test123";
  let scopes = "openid offline_access";
  let backendStatus = 200;
  let clerkRequests = 0;
  let portalRequests = 0;
  process.env.NODE_ENV = "test";
  globalThis.fetch = async (url, init) => {
    assert.equal(String(url), api + "/oauth_applications/access_tokens/verify");
    assert.equal(init.method, "POST");
    assert.equal(JSON.parse(init.body).access_token, "oat_synthetic_test_only");
    clerkRequests++;
    return Response.json({ object: "clerk_idp_oauth_access_token", aud: audience, subject, scopes }, { status: backendStatus });
  };
  const call = (sessionHeaders = {}) => gatewayFetch(
    request("sentry", "POST", message("tools/list"), { authorization: "Bearer oat_synthetic_test_only", ...sessionHeaders }),
    sdkEnv,
    {
      clerkApiUrl: api,
      sendPortal: async () => {
        portalRequests++;
        return toolList();
      },
    },
  );
  try {
    const owner = await call();
    assert.equal(owner.status, 200);
    assert.equal(portalRequests, 1);

    audience = origin + "/mcp/raindrop";
    const wrongAudience = await call({"Mcp-Session-Id":"synthetic-other-session"});
    assert.equal(wrongAudience.status, 401);
    assert.equal(wrongAudience.headers.has("www-authenticate"), true);
    assert.equal(portalRequests, 1);

    audience = origin + "/mcp/sentry";
    subject = "user_Other";
    // The synthetic Clerk verification service models a second account formally
    // admitted to the dedicated instance, with its own valid Resource grant.
    const otherOwner = await call();
    assert.equal(otherOwner.status, 200);
    assert.equal(portalRequests, 2);

    for (const invalidSubject of ["org_NotHuman", "machine_example", "", undefined]) {
      subject = invalidSubject;
      const nonPerson = await call({"Mcp-Session-Id":"synthetic-other-session"});
      assert.equal(nonPerson.status, 403, String(invalidSubject));
      assert.equal(portalRequests, 2);
    }

    subject = "user_Test123";
    scopes = "email offline_access";
    const insufficientScope = await call({"Mcp-Session-Id":"synthetic-other-session"});
    assert.equal(insufficientScope.status, 403);
    assert.deepEqual(await insufficientScope.json(), { error: "insufficient_scope" });
    assert.match(insufficientScope.headers.get("www-authenticate"), /error="insufficient_scope"/);
    assert.match(insufficientScope.headers.get("www-authenticate"), /scope="openid"/);
    assert.match(insufficientScope.headers.get("www-authenticate"), /resource_metadata=/);
    assert.equal(portalRequests, 2);

    // A token denied by the native verifier (for example revoked or unknown to
    // this instance) cannot use an old transport session to regain access.
    scopes = "openid offline_access";
    backendStatus = 404;
    const deniedToken = await call({"Mcp-Session-Id":"synthetic-other-session"});
    assert.equal(deniedToken.status, 401);
    assert.equal(portalRequests, 2);

    backendStatus = 503;
    const clerkUnavailable = await call();
    assert.equal(clerkUnavailable.status, 503);
    assert.equal(clerkUnavailable.headers.has("www-authenticate"), false);
    assert.equal(portalRequests, 2);

    backendStatus = 401;
    const clerkCredentialsRejected = await call();
    assert.equal(clerkCredentialsRejected.status, 503);
    assert.equal(clerkCredentialsRejected.headers.has("www-authenticate"), false);
    assert.equal(portalRequests, 2);
    assert.equal(clerkRequests, 11);
  } finally {
    globalThis.fetch = originalFetch;
    if (originalNodeEnv === undefined) delete process.env.NODE_ENV;
    else process.env.NODE_ENV = originalNodeEnv;
  }
});

test("Clerk JWTs fail closed until the SDK verifies their issuer", async () => {
  const req = request("sentry", "POST", message("tools/list"), {
    authorization: "Bearer eyJhbGciOiJSUzI1NiIsInR5cCI6ImF0K2p3dCJ9.eyJpc3MiOiJodHRwczovL2F0dGFja2VyLmV4YW1wbGUudGVzdCIsImF1ZCI6WyJodHRwczovL2dhdGV3YXkuZXhhbXBsZS50ZXN0L21jcC9zZW50cnkiXSwic3ViIjoidXNlcl9UZXN0MTIzIn0.signature",
  });
  let fetched = false;
  let forwarded = false;
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () => { fetched = true; throw new Error("unexpected fetch"); };
  try {
    const response = await gatewayFetch(req, env, {
      sendPortal: async () => { forwarded = true; return toolList(); },
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "clerk_verification_unavailable");
    assert.equal(response.headers.has("www-authenticate"), false);
    assert.equal(fetched, false);
    assert.equal(forwarded, false);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test("Clerk verification outages are reported as dependency failures", async () => {
  for (const verifyOAuth of [async () => "unavailable", async () => { throw new Error("Clerk unavailable"); }]) {
    let forwarded = false;
    const response = await gatewayFetch(request("sentry"), env, {
      verifyOAuth,
      sendPortal: async () => { forwarded = true; return toolList(); },
    });
    assert.equal(response.status, 503);
    assert.equal((await response.json()).error, "clerk_verification_unavailable");
    assert.equal(forwarded, false);
  }
});

test("Portal machine authentication failures are not returned as caller 401/403", async () => {
  for (const status of [401, 403]) {
    const response = await gatewayFetch(request("sentry"), env, {
      verifyOAuth: async () => "authorized",
      sendPortal: async () => new Response("upstream auth detail", { status }),
    });
    assert.equal(response.status, 502);
    assert.deepEqual(await response.json(), { error: "portal_access_denied" });
    assert.equal(response.headers.has("www-authenticate"), false);
  }
});

test("Portal server failures return 503 without leaking upstream details", async () => {
  const response = await gatewayFetch(request("sentry"), env, {
    verifyOAuth: async () => "authorized",
    sendPortal: async () => new Response("private upstream detail", { status: 503 }),
  });
  assert.equal(response.status, 503);
  assert.deepEqual(await response.json(), { error: "portal_unavailable" });
});

test("Portal tools/list classifies auth, server, transport and malformed response failures", async () => {
  const invalidUtf8 = new Response(new Uint8Array([0xff, 0xfe]), {
    headers: { "content-type": "application/json" },
  });
  const cases = [
    { name: "Access denied", response: new Response(null, { status: 403 }), status: 502, error: "portal_access_denied" },
    { name: "Portal server error", response: new Response(null, { status: 503 }), status: 503, error: "portal_unavailable" },
    { name: "invalid UTF-8", response: invalidUtf8, status: 502, error: "portal_invalid_tools" },
  ];
  for (const item of cases) {
    let executions = 0;
    const response = await gatewayFetch(
      request("sentry", "POST", message("tools/list")),
      env,
      {
        verifyOAuth: async () => "authorized",
        sendPortal: async () => {
          executions++;
          return item.response.clone();
        },
      },
    );
    assert.equal(response.status, item.status, item.name);
    assert.equal((await response.json()).error, item.error, item.name);
    assert.equal(executions, 1, item.name);
  }

  let executions = 0;
  const transportFailure = await gatewayFetch(
    request("sentry", "POST", message("tools/list")),
    env,
    {
      verifyOAuth: async () => "authorized",
      sendPortal: async () => { executions++; throw new Error("offline"); },
    },
  );
  assert.equal(transportFailure.status, 502);
  assert.deepEqual(await transportFailure.json(), { error: "portal_unavailable" });
  assert.equal(executions, 1);
});

test("Portal tools/list classifies an interrupted response body as a transport failure", async () => {
  let calls = 0;
  const response = await gatewayFetch(
    request("sentry", "POST", message("tools/list")),
    env,
    {
      verifyOAuth: async () => "authorized",
      sendPortal: async () => {
        calls++;
        let chunks = 0;
        const body = new ReadableStream({
          pull(controller) {
            if (chunks++ === 0) {
              controller.enqueue(new TextEncoder().encode('{"jsonrpc":"2.0",'));
            } else {
              controller.error(new Error("response body interrupted"));
            }
          },
        });
        return new Response(body, { headers: { "content-type": "application/json" } });
      },
    },
  );
  assert.equal(response.status, 502);
  assert.deepEqual(await response.json(), { error: "portal_unavailable" });
  assert.equal(calls, 1);
});

test("Portal 3xx is rejected without following a machine credential redirect", async () => {
  const response = await gatewayFetch(request("sentry"), env, {
    verifyOAuth: async () => "authorized",
    sendPortal: async (_url, init) => {
      assert.equal(init.redirect, "manual");
      return new Response(null, { status: 302, headers: { location: "https://evil.example.test" } });
    },
  });
  assert.equal(response.status, 502);
  assert.equal(response.headers.has("location"), false);
});

test("invalid or unknown MCP methods fail closed before upstream requests", async () => {
  let forwarded = false;
  const response = await gatewayFetch(request("sentry", "POST", message("resources/read", { uri: "file://sentry" })), env, {
    verifyOAuth: async () => "authorized",
    sendPortal: async () => { forwarded = true; return toolList(); },
  });
  assert.equal(response.status, 403);
  assert.equal(forwarded, false);
});

test("missing runtime configuration blocks upstream calls", async () => {
  const response = await gatewayFetch(request("sentry"), { ...env, CF_ACCESS_CLIENT_SECRET: "" });
  assert.equal(response.status, 503);
});

test("authorized tools/call forwards exactly one unchanged request", async () => {
  const calls = [];
  const raw = message("tools/call", { name: "sentry_issue_list", arguments: {} });
  const expected = { jsonrpc: "2.0", id: 1, result: { content: [] } };
  const response = await gatewayFetch(request("sentry", "POST", raw), env, {
    verifyOAuth: async () => "authorized",
    sendPortal: async (url, init) => {
      calls.push(JSON.parse(init.body).method);
      assert.equal(url, portal);
      assert.equal(init.redirect, "manual");
      assert.equal(init.body, raw);
      assert.equal(init.headers.get("CF-Access-Client-Id"), "gateway-machine-id");
      assert.equal(init.headers.has("authorization"), false);
      return jsonResponse(expected);
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(await response.json(), expected);
  assert.deepEqual(calls, ["tools/call"]);
});

test("Portal owns disabled-tool refusal and recovery; sibling remains callable", async () => {
  const target = "sentry_issue_list";
  const sibling = "sentry_issue_get";
  const success = { jsonrpc: "2.0", id: 1, result: { content: [] } };
  const refusals = [
    { jsonrpc: "2.0", id: 1, error: { code: -32602, message: "Unknown tool" } },
    { jsonrpc: "2.0", id: 1, result: { isError: true, content: [{type: "text", text: "Tool disabled"}] } },
  ];
  let refusal = null;
  const calls = [];
  const sendPortal = async (_url, init) => {
    const req = JSON.parse(init.body);
    calls.push(req.method);
    assert.equal(req.method, "tools/call");
    return jsonResponse(req.params.name === target && refusal ? refusal : success);
  };
  const call = async (name, expected) => {
    const response = await gatewayFetch(request("sentry", "POST", message("tools/call", { name, arguments: {} })), env, {
      verifyOAuth: async () => "authorized", sendPortal,
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), expected);
    assert.equal(response.headers.has("www-authenticate"), false);
  };
  await call(target, success);
  for (const disabled of refusals) {
    refusal = disabled;
    await call(target, disabled);
    await call(sibling, success);
  }
  refusal = null;
  await call(target, success);
  assert.deepEqual(calls, Array(6).fill("tools/call"));
});

test("tools/call retains Portal transport and HTTP error classifications without preflight", async () => {
  const cases = [
    { response: () => new Response(null, { status: 302, headers: { location: "https://evil.example.test" } }), status: 502, error: "portal_redirect_rejected" },
    { response: () => new Response("access detail", { status: 403 }), status: 502, error: "portal_access_denied" },
    { response: () => new Response("service detail", { status: 503 }), status: 503, error: "portal_unavailable" },
    { response: () => { throw new Error("offline"); }, status: 502, error: "portal_unavailable" },
  ];
  for (const item of cases) {
    const calls = [];
    const response = await gatewayFetch(request("sentry", "POST", message("tools/call", { name: "sentry_issue_list" })), env, {
      verifyOAuth: async () => "authorized",
      sendPortal: async (_url, init) => {
        calls.push(JSON.parse(init.body).method);
        assert.equal(init.redirect, "manual");
        return item.response();
      },
    });
    assert.equal(response.status, item.status);
    assert.deepEqual(await response.json(), { error: item.error });
    assert.equal(response.headers.has("www-authenticate"), false);
    assert.equal(response.headers.has("location"), false);
    assert.deepEqual(calls, ["tools/call"]);
  }
});

test("tools/list still projects Resource tools and passes the Portal pagination cursor", async () => {
  const calls = [];
  const sendPortal = async (_url, init) => {
    const req = JSON.parse(init.body);
    calls.push(req.method);
    if (!req.params?.cursor) return jsonResponse({ jsonrpc: "2.0", id: 1, result: { tools: [{ name: "raindrop_collection_list" }], nextCursor: "next" } });
    assert.equal(req.params.cursor, "next");
    return toolList();
  };
  const first = await gatewayFetch(request("sentry"), env, { verifyOAuth: async () => "authorized", sendPortal });
  assert.deepEqual((await first.json()).result, { tools: [], nextCursor: "next" });
  const second = await gatewayFetch(request("sentry","POST",message("tools/list",{cursor:"next"})), env, { verifyOAuth: async () => "authorized", sendPortal });
  assert.deepEqual((await second.json()).result.tools.map(t=>t.name), ["sentry_issue_list"]);
  assert.deepEqual(calls, ["tools/list", "tools/list"]);
});

test("Portal SSE tool call refusal is streamed unchanged, without catalog lookup", async () => {
  const calls = [];
  const data = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { isError: true, content: [{type: "text", text: "Tool disabled"}]} });
  const body = `event: message\ndata: ${data}\n\n`;
  const response = await gatewayFetch(request("sentry", "POST", message("tools/call", { name: "sentry_issue_list" })), env, {
    verifyOAuth: async () => "authorized",
    sendPortal: async (_url, init) => {
      calls.push(JSON.parse(init.body).method);
      return new Response(body, { headers: { "content-type": "text/event-stream", "set-cookie": "not-forwarded" } });
    },
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("content-type"), "text/event-stream");
  assert.equal(response.headers.has("set-cookie"), false);
  assert.equal(await response.text(), body);
  assert.deepEqual(calls, ["tools/call"]);
});

const modernMeta = {
  'io.modelcontextprotocol/protocolVersion': '2026-07-28',
  'io.modelcontextprotocol/clientCapabilities': {},
  'io.modelcontextprotocol/clientInfo': {name:'ChatGPT',version:'1'},
};
const modernRequest = (server, method, params = {}, name) =>
  request(server,'POST',message(method,{...params,_meta:modernMeta}),{
    'Mcp-Protocol-Version':'2026-07-28','Mcp-Method':method,
    ...(name ? {'Mcp-Name':name}:{}),
  });
test('modern server/discover returns tools-only capabilities without Portal forwarding',async()=>{
  let sent=false;
  const response=await gatewayFetch(modernRequest('raindrop','server/discover'),env,{
    verifyOAuth:async()=>"authorized",sendPortal:async()=>{sent=true;return toolList()}
  });
  assert.equal(response.status,200);
  assert.equal(sent,false);
  const json=await response.json();
  assert.deepEqual(json.result.supportedVersions,['2026-07-28']);
  assert.deepEqual(json.result.capabilities,{tools:{}});
  assert.equal(json.result.resultType,'complete');
  assert.equal(json.result.cacheScope,'private');
  assert.equal(json.result.ttlMs,0);
});
test('modern tools/list sends matching headers and retains required list result fields',async()=>{
  let forwarded=false;
  const response=await gatewayFetch(modernRequest('raindrop','tools/list'),env,{
    verifyOAuth:async()=>"authorized",
    sendPortal:async(_,init)=>{
      forwarded=true;
      assert.equal(init.headers.get('Mcp-Protocol-Version'),'2026-07-28');
      assert.equal(init.headers.get('Mcp-Method'),'tools/list');
      assert.equal(init.headers.has('Mcp-Name'),false);
      const msg=JSON.parse(init.body);
      assert.equal(msg.params._meta['io.modelcontextprotocol/protocolVersion'],'2026-07-28');
      return jsonResponse({jsonrpc:'2.0',id:1,result:{resultType:'complete',
        tools:[{name:'raindrop_collection_list',inputSchema:{type:'object',properties:{}}},
          {name:'sentry_issue_list'},{name:'portal_toggle_single_server'}],
        ttlMs:300000,cacheScope:'public'}});
    },
  });
  assert.equal(response.status,200);
  assert.equal(forwarded,true);
  const parsed=await response.json();
  assert.deepEqual(parsed.result.tools.map(t=>t.name),['raindrop_collection_list']);
  assert.equal(parsed.result.resultType,'complete');
  assert.equal(parsed.result.ttlMs,0);
  assert.equal(parsed.result.cacheScope,'private');
});
test('modern tool call forwards once with correct per-request headers and metadata',async()=>{
  const calls=[];
  const name='raindrop_collection_list';
  const response=await gatewayFetch(modernRequest('raindrop','tools/call',{name,arguments:{}},name),env,{
    verifyOAuth:async()=>"authorized",
    sendPortal:async(_,init)=>{
      const msg=JSON.parse(init.body);
      calls.push(msg.method);
      assert.equal(init.headers.get('Mcp-Protocol-Version'),'2026-07-28');
      assert.equal(init.headers.get('Mcp-Method'),msg.method);
      assert.equal(init.headers.get('Mcp-Name'),name);
      assert.equal(msg.params._meta['io.modelcontextprotocol/protocolVersion'],'2026-07-28');
      assert.deepEqual(msg.params._meta['io.modelcontextprotocol/clientCapabilities'],{});
      return jsonResponse({jsonrpc:'2.0',id:1,result:{resultType:'complete',content:[]}});
    }
  });
  assert.equal(response.status,200);
  assert.deepEqual(calls,['tools/call']);
});
test('modern header/body mismatches fail closed before Portal requests',async()=>{
  let forwarded=false;
  const req=modernRequest('raindrop','tools/list');
  req.headers.delete('Mcp-Method');
  const response=await gatewayFetch(req,env,{verifyOAuth:async()=>"authorized",sendPortal:async()=>{forwarded=true;return toolList()}});
  assert.equal(response.status,400);
  assert.equal(forwarded,false);
});

test('modern SSE tool-list response remains usable and scoped', async () => {
  const response = await gatewayFetch(modernRequest('raindrop','tools/list'),env,{
    verifyOAuth: async () => "authorized",
    sendPortal: async () => {
      const result = JSON.stringify({jsonrpc:'2.0',id:1,result:{resultType:'complete',tools:[
        {name:'raindrop_collection_list'},{name:'sentry_issue_list'}],ttlMs:120000,cacheScope:'public'}});
      return new Response('event: message\ndata: '+result+'\n\n',
        {headers:{'content-type':'text/event-stream'}});
    },
  });
  assert.equal(response.status,200);
  assert.match(response.headers.get('content-type')??'',/text\/event-stream/);
  const text=await response.text();
  const result=JSON.parse(text.slice(text.indexOf('data: ')+6).trim());
  assert.deepEqual(result.result.tools.map(t=>t.name),['raindrop_collection_list']);
  assert.equal(result.result.resultType,'complete');
  assert.equal(result.result.cacheScope,'private');
});
test('modern discovery rejects invalid OAuth before revealing capabilities',async()=>{
  let forwarded=false;
  const response=await gatewayFetch(modernRequest('raindrop','server/discover'),env,{
    verifyOAuth:async()=>"invalid",sendPortal:async()=>{forwarded=true;return toolList();}
  });
  assert.equal(response.status,401);
  assert.equal(forwarded,false);
});

// This temporary-state adapter mirrors the actual 2025 Portal handshake result.
// The session is a transport identifier, not OAuth or Resource authorization.
test("legacy Portal session completes initialize, notification and projected discovery", async () => {
  const id = "synthetic-legacy-session";
  const headers = {"Mcp-Protocol-Version":"2025-11-25"};
  const expectedResource = origin + "/mcp/sentry";
  const verified = [];
  const methods = [];
  const dependencies = {
    verifyOAuth: async (_request, resource) => { verified.push(resource); return "authorized"; },
    sendPortal: async (url, init) => {
      assert.equal(url, portal);
      assert.equal(init.headers.get("CF-Access-Client-Id"), "gateway-machine-id");
      assert.equal(init.headers.has("authorization"), false);
      const payload = JSON.parse(init.body);
      methods.push(payload.method);
      if(payload.method === "initialize") {
        assert.equal(init.headers.has("Mcp-Session-Id"),false);
        return Response.json({jsonrpc:"2.0",id:1,result:{protocolVersion:"2025-11-25",capabilities:{tools:{}},serverInfo:{name:"Portal",version:"1"}}},
          {headers:{"Mcp-Session-Id":id,"set-cookie":"upstream-cookie"}});
      }
      if(init.headers.get("Mcp-Session-Id") !== id) return new Response(null,{status:404});
      if(payload.method === "notifications/initialized") return new Response(null,{status:202});
      return toolList();
    },
  };
  const initialize = await gatewayFetch(request("sentry","POST",message("initialize",{protocolVersion:"2025-11-25",capabilities:{},clientInfo:{name:"test",version:"1"}}),headers),env,dependencies);
  assert.equal(initialize.status,200);
  assert.equal(initialize.headers.get("Mcp-Session-Id"),id);
  assert.equal(initialize.headers.has("set-cookie"),false);
  const notification = JSON.stringify({jsonrpc:"2.0",method:"notifications/initialized"});
  const missing = await gatewayFetch(request("sentry","POST",notification,headers),env,dependencies);
  assert.equal(missing.status,404);
  const establishedHeaders = {...headers,"Mcp-Session-Id":initialize.headers.get("Mcp-Session-Id")};
  const continued = await gatewayFetch(request("sentry","POST",notification,establishedHeaders),env,dependencies);
  assert.equal(continued.status,202);
  const list = await gatewayFetch(request("sentry","POST",message("tools/list"),establishedHeaders),env,dependencies);
  assert.equal(list.status,200);
  assert.deepEqual((await list.json()).result.tools.map(tool=>tool.name),["sentry_issue_list"]);
  assert.equal(list.headers.has("Mcp-Session-Id"),false);
  assert.deepEqual(methods,["initialize","notifications/initialized","notifications/initialized","tools/list"]);
  assert.deepEqual(verified,Array(4).fill(expectedResource));
});


test("expired legacy Session returns 404 without unprojected Portal data; other list failures stay 502", async () => {
  const deps = {
    verifyOAuth: async () => "authorized",
    sendPortal: async () => Response.json({error:"unprojected Portal data"}, {status:404}),
  };
  const expired = await gatewayFetch(request("sentry","POST",message("tools/list"),{"Mcp-Session-Id":"expired-session"}),env,deps);
  assert.equal(expired.status,404);
  assert.deepEqual(await expired.json(),{error:"portal_session_not_found"});
  for (const req of [request("sentry"), modernRequest("sentry","tools/list")]) {
    const response = await gatewayFetch(req,env,deps);
    assert.equal(response.status,502);
    assert.deepEqual(await response.json(),{error:"portal_tools_unavailable"});
  }
});


test("legacy Session cannot alter authorization, namespace or transport capabilities", async () => {
  let forwards = 0;
  const deps = {verifyOAuth:async()=>"authorized",sendPortal:async()=>{forwards++;return toolList()}};
  const session = {"Mcp-Session-Id":"synthetic-session"};
  for (const name of ["raindrop_collection_list","portal_toggle_single_server","portal_codemode_execute"]) {
    const response = await gatewayFetch(request("sentry","POST",message("tools/call",{name}),session),env,deps);
    assert.equal(response.status,403);
  }
  for (const method of ["GET","DELETE"]) {
    const response = await gatewayFetch(request("sentry",method,undefined,{...session,"Last-Event-ID":"opaque-event"}),env,deps);
    assert.equal(response.status,405);
  }
  const anonymous = new Request(origin+"/mcp/sentry",{method:"POST",body:message("tools/list"),headers:session});
  assert.equal((await gatewayFetch(anonymous,env,deps)).status,401);
  const oldInitialize = request("sentry","POST",message("initialize",{protocolVersion:"2025-11-25"}),session);
  assert.equal((await gatewayFetch(oldInitialize,env,deps)).status,400);
  const modern = modernRequest("sentry","tools/list");
  modern.headers.set("Mcp-Session-Id","synthetic-session");
  assert.equal((await gatewayFetch(modern,env,deps)).status,400);
  const discover = modernRequest("sentry","server/discover");
  discover.headers.set("Mcp-Session-Id","synthetic-session");
  assert.equal((await gatewayFetch(discover,env,deps)).status,400);
  const cookie = request("sentry","POST",message("tools/list"),{...session,cookie:"untrusted"});
  assert.equal((await gatewayFetch(cookie,env,deps)).status,400);
  assert.equal(forwards,0);
});


test("reused legacy ID cannot broaden Resource list projection or SSE call stream", async () => {
  const id = "synthetic-other-session";
  const requestHeaders = {"Mcp-Session-Id":id,"Last-Event-ID":"untrusted-resume"};
  const methods = [];
  const result = {jsonrpc:"2.0",id:1,result:{content:[{type:"text",text:"Raindrop result"}]}};
  const sse = value => "event: message\ndata: "+JSON.stringify(value)+"\n\n";
  const deps = {
    verifyOAuth:async (request, resource) =>
      request.headers.get("authorization") === "Bearer "+resource.split("/").at(-1)
        ? "authorized" : "invalid",
    sendPortal:async (_url,init)=>{
      assert.equal(init.headers.get("Mcp-Session-Id"),id);
      assert.equal(init.headers.has("Last-Event-ID"),false);
      assert.equal(init.headers.has("authorization"),false);
      const payload=JSON.parse(init.body);
      methods.push(payload.method);
      const headers={"content-type":"text/event-stream","Mcp-Session-Id":id,"set-cookie":"not-forwarded"};
      if(payload.method==="tools/list") {
        return new Response(sse(await toolList().json()),{headers});
      }
      assert.equal(payload.params.name,"raindrop_collection_list");
      return new Response(sse(result),{headers});
    }
  };
  for(const [server,tool] of [["sentry","sentry_issue_list"],["raindrop","raindrop_collection_list"]]) {
    const response=await gatewayFetch(request(server,"POST",message("tools/list"),{...requestHeaders,authorization:"Bearer "+server}),env,deps);
    assert.equal(response.status,200);
    assert.equal(response.headers.has("Mcp-Session-Id"),false);
    assert.deepEqual(JSON.parse((await response.text()).split("data: ")[1]).result.tools,[{name:tool}]);
  }
  const denied=await gatewayFetch(request("raindrop","POST",message("tools/list"),{...requestHeaders,authorization:"Bearer sentry"}),env,deps);
  assert.equal(denied.status,401);
  const call=await gatewayFetch(request("raindrop","POST",message("tools/call",{name:"raindrop_collection_list"}),{...requestHeaders,authorization:"Bearer raindrop"}),env,deps);
  assert.equal(call.status,200);
  assert.equal(call.headers.has("Mcp-Session-Id"),false);
  assert.equal(call.headers.has("set-cookie"),false);
  assert.equal(await call.text(),sse(result));
  assert.deepEqual(methods,["tools/list","tools/list","tools/call"]);
});

test("legacy SSE initialize preserves session header and forwards no other Portal headers", async () => {
  const id = "synthetic-sse-session";
  const payload = {jsonrpc:"2.0",id:1,result:{protocolVersion:"2025-11-25",capabilities:{tools:{}}}};
  const body = "event: message\ndata: "+JSON.stringify(payload)+"\n\n";
  const req = request("sentry","POST",message("initialize",{protocolVersion:"2025-11-25"}));
  const response = await gatewayFetch(req,env,{
    verifyOAuth:async()=>"authorized",
    sendPortal:async()=>new Response(body,{headers:{"content-type":"text/event-stream","Mcp-Session-Id":id,"set-cookie":"not-forwarded"}})
  });
  assert.equal(response.status,200);
  assert.equal(response.headers.get("Mcp-Session-Id"),id);
  assert.equal(response.headers.has("set-cookie"),false);
  assert.equal(await response.text(),body);
});
