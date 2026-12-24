import { createClerkClient } from "@clerk/backend";
import {
  parseGatewayResource,
  authorizeGatewayMessage,
  filterGatewayToolList,
} from "@mcp-workers/portal-auth";

export interface Env {
  CLERK_SECRET_KEY: string;
  CLERK_PUBLISHABLE_KEY: string;
  CLERK_OWNER_USER_ID: string;
  CLERK_ISSUER: string;
  GATEWAY_ORIGIN: string;
  PORTAL_MCP_URL: string;
  CF_ACCESS_CLIENT_ID: string;
  CF_ACCESS_CLIENT_SECRET: string;
}

interface Dependencies {
  verifyOAuth?: (request: Request, resource: string, env: Env) => Promise<OAuthVerification>;
  /** Override Clerk's API endpoint for isolated SDK contract tests. */
  clerkApiUrl?: string;
  sendPortal?: typeof fetch;
  fetchAuthorizationServerMetadata?: typeof fetch;
}

type OAuthVerification = "authorized" | "invalid" | "forbidden" | "insufficient_scope" | "unavailable";

const MAX_REQUEST_BYTES = 1_048_576;
const MAX_DISCOVERY_BYTES = 2_097_152;
const JSON_MCP = "application/json";
const SSE_MCP = "text/event-stream";
// Resource metadata and the 401 challenge describe scopes required by this resource.
const RESOURCE_SCOPES = ["openid"];
const MODERN_MCP_VERSION = "2026-07-28";

function error(status: number, code: string, challenge?: string): Response {
  return Response.json(
    { error: code },
    {
      status,
      headers: {
        "cache-control": "no-store",
        ...(challenge ? { "www-authenticate": challenge } : {}),
      },
    },
  );
}

function configured(env: Env): boolean {
  const values = [
    env.CLERK_SECRET_KEY, env.CLERK_PUBLISHABLE_KEY, env.CLERK_OWNER_USER_ID,
    env.CLERK_ISSUER, env.GATEWAY_ORIGIN, env.PORTAL_MCP_URL,
    env.CF_ACCESS_CLIENT_ID, env.CF_ACCESS_CLIENT_SECRET,
  ];
  if (values.some((v) => typeof v !== "string" || !v.trim())) return false;
  if (!/^user_[a-zA-Z0-9]+$/.test(env.CLERK_OWNER_USER_ID)) return false;
  try {
    const gateway = new URL(env.GATEWAY_ORIGIN);
    const issuer = new URL(env.CLERK_ISSUER);
    const portal = new URL(env.PORTAL_MCP_URL);
    return gateway.protocol === "https:" && issuer.protocol === "https:" &&
      portal.protocol === "https:" &&
      gateway.origin === env.GATEWAY_ORIGIN &&
      issuer.origin === env.CLERK_ISSUER &&
      portal.pathname === "/mcp" && !portal.search && !portal.hash &&
      !portal.username && !portal.password;
  } catch {
    return false;
  }
}

function resourceFromMetadataPath(pathname: string): string | null {
  const prefix = "/.well-known/oauth-protected-resource";
  if (!pathname.startsWith(prefix + "/")) return null;
  return pathname.slice(prefix.length);
}

async function verifyOAuth(request: Request, resource: string, env: Env, apiUrl?: string): Promise<OAuthVerification> {
  const token = request.headers.get("authorization")?.slice("Bearer ".length) ?? "";
  // The pinned Clerk SDK verifies OAuth JWT signatures and audiences but drops
  // its issuer option on that path. Keep supporting opaque OAuth tokens through
  // the SDK and fail closed on JWTs until Clerk exposes equivalent issuer checks.
  if (/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(token)) return "unavailable";
  const client = createClerkClient({
    secretKey: env.CLERK_SECRET_KEY,
    publishableKey: env.CLERK_PUBLISHABLE_KEY,
    ...(apiUrl ? { apiUrl } : {}),
  });
  const state = await client.authenticateRequest(request, {
    acceptsToken: "oauth_token",
    audience: resource,
  });
  if (state.reason === "unexpected-error" || state.reason === "secret-key-invalid") {
    return "unavailable";
  }
  if (!state.isAuthenticated || state.tokenType !== "oauth_token") return "invalid";
  const auth = state.toAuth();
  if (auth?.userId !== env.CLERK_OWNER_USER_ID) return "forbidden";
  return RESOURCE_SCOPES.every((scope) => auth.scopes.includes(scope)) ? "authorized" : "insufficient_scope";
}

async function readLimited(response: Response, maxBytes: number): Promise<string | null> {
  if (!response.body) return null;
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return null;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  try {
    return new TextDecoder("utf-8", { fatal: true }).decode(body);
  } catch {
    return null;
  }
}

function filterDiscovery(body: string, mediaType: string, serverId: string, modern = false): { body: string; contentType: string } | null {
  if (mediaType.includes(JSON_MCP)) {
    try {
      const safe = filterGatewayToolList(JSON.parse(body), serverId, modern);
      return safe ? { body: JSON.stringify(safe), contentType: JSON_MCP } : null;
    } catch {
      return null;
    }
  }
  if (!mediaType.includes(SSE_MCP)) return null;
  const events: string[] = [];
  let found = false;
  for (const raw of body.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!raw.trim()) continue;
    const lines = raw.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return null; }
    const filtered = filterGatewayToolList(parsed, serverId, modern);
    if (filtered === null) return null;
    found = true;
    // Recreate a minimal event: discard untrusted metadata and annotations.
    events.push("event: message\ndata: " + JSON.stringify(filtered) + "\n\n");
  }
  return found ? { body: events.join(""), contentType: SSE_MCP } : null;
}

function upstreamHeaders(request: Request, env: Env, method: string, toolName: string | null, modern: boolean): Headers | null {
  const headers = new Headers({
    "content-type": "application/json",
    accept: "application/json, text/event-stream",
    "CF-Access-Client-Id": env.CF_ACCESS_CLIENT_ID,
    "CF-Access-Client-Secret": env.CF_ACCESS_CLIENT_SECRET,
  });
  const version = request.headers.get("Mcp-Protocol-Version");
  if (version !== null) {
    if (!/^20[0-9]{2}-[0-9]{2}-[0-9]{2}$/.test(version)) return null;
    headers.set("Mcp-Protocol-Version", version);
  }
  if (modern) {
    headers.set("Mcp-Method", method);
    if (toolName !== null) headers.set("Mcp-Name", toolName);
  }
  // Do not accept a client-provided Portal session or forwarding credentials.
  if (request.headers.has("Mcp-Session-Id") || request.headers.has("cookie")) return null;
  return headers;
}

/** Resolve each execution against Portal's current tool catalog, not a copied allowlist. */
type PortalToolState =
  | "enabled"
  | "disabled"
  | "access_denied"
  | "service_unavailable"
  | "transport_failure"
  | "invalid_response"
  | "pagination_failure";

async function toolEnabledNow(
  send: typeof fetch,
  portalUrl: string,
  headers: Headers,
  serverId: string,
  toolName: string,
  modern: boolean,
): Promise<PortalToolState> {
  let cursor: string | undefined;
  const seen = new Set<string>();
  for (let page = 0; page < 16; page++) {
    const request = JSON.stringify({
      jsonrpc: "2.0", id: 1, method: "tools/list",
      ...(modern ? { params: {
        ...(cursor ? { cursor } : {}),
        _meta: {
          "io.modelcontextprotocol/protocolVersion": MODERN_MCP_VERSION,
          "io.modelcontextprotocol/clientCapabilities": {},
        },
      } } : (cursor ? { params: { cursor } } : {})),
    });
    const discoveryHeaders = new Headers(headers);
    if (modern) {
      discoveryHeaders.set("Mcp-Method", "tools/list");
      discoveryHeaders.delete("Mcp-Name");
    }
    let response: Response;
    try {
      response = await send(portalUrl, { method: "POST", redirect: "manual", headers: discoveryHeaders, body: request });
    } catch { return "transport_failure"; }
    if (response.status === 401 || response.status === 403) return "access_denied";
    if (response.status >= 500) return "service_unavailable";
    if (!response.ok) return "invalid_response";
    let raw: string | null;
    try {
      raw = await readLimited(response, MAX_DISCOVERY_BYTES);
    } catch {
      return "transport_failure";
    }
    if (raw === null) return "invalid_response";
    const filtered = filterDiscovery(raw, response.headers.get("content-type") ?? "", serverId, modern);
    if (!filtered) return "invalid_response";
    let results: unknown[];
    try {
      results = filtered.contentType === JSON_MCP
        ? [JSON.parse(filtered.body)]
        : filtered.body.split("\n\n").filter(Boolean).map((event) =>
            JSON.parse(event.split("\n").find((line) => line.startsWith("data: "))!.slice(6)));
    } catch { return "invalid_response"; }
    let nextCursor: string | undefined;
    for (const data of results) {
      const item = data as { result?: { tools?: { name?: string }[]; nextCursor?: string } };
      if (!Array.isArray(item.result?.tools)) return "invalid_response";
      if (item.result.tools.some((tool) => tool.name === toolName)) return "enabled";
      if (typeof item.result.nextCursor === "string") nextCursor = item.result.nextCursor;
    }
    if (!nextCursor) return "disabled";
    if (seen.has(nextCursor)) return "pagination_failure";
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return "pagination_failure";
}

export async function gatewayFetch(
  request: Request,
  env: Env,
  dependencies: Dependencies = {},
): Promise<Response> {
  if (!configured(env)) return error(503, "gateway_not_configured");
  const url = new URL(request.url);
  if (url.origin !== env.GATEWAY_ORIGIN || url.search || url.hash) return error(404, "not_found");
  if (url.pathname === "/health" && request.method === "GET") {
    return Response.json({ status: "healthy", service: "mcp-gateway-worker" }, { headers: { "cache-control": "no-store" } });
  }
  if (url.pathname === "/.well-known/oauth-authorization-server") {
    const cors = {
      "access-control-allow-origin": "*",
      "access-control-allow-methods": "GET, HEAD, OPTIONS",
      "access-control-allow-headers": "*",
      "access-control-max-age": "86400",
      "cache-control": "no-store",
    };
    if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: cors });
    if (request.method === "GET" || request.method === "HEAD") {
      const endpoint = new URL("/.well-known/oauth-authorization-server", env.CLERK_ISSUER).toString();
      let upstream: Response;
      try {
        upstream = await (dependencies.fetchAuthorizationServerMetadata ?? fetch)(endpoint, {
          method: "GET",
          redirect: "manual",
          headers: { accept: "application/json" },
        });
      } catch {
        return error(502, "authorization_server_metadata_unavailable");
      }
      if (upstream.status !== 200) return error(502, "authorization_server_metadata_unavailable");
      let raw: string | null;
      try { raw = await readLimited(upstream, MAX_DISCOVERY_BYTES); } catch {
        return error(502, "authorization_server_metadata_unavailable");
      }
      if (raw === null) return error(502, "authorization_server_metadata_invalid");
      let metadata: unknown;
      try { metadata = JSON.parse(raw); } catch { return error(502, "authorization_server_metadata_invalid"); }
      if (!metadata || typeof metadata !== "object" || Array.isArray(metadata)) {
        return error(502, "authorization_server_metadata_invalid");
      }
      const document = metadata as Record<string, unknown>;
      const secureEndpoint = (value: unknown): boolean => {
        if (typeof value !== "string") return false;
        try {
          const parsed = new URL(value);
          return parsed.protocol === "https:" && !parsed.username && !parsed.password;
        } catch { return false; }
      };
      if (document.issuer !== env.CLERK_ISSUER ||
          !secureEndpoint(document.authorization_endpoint) ||
          !secureEndpoint(document.token_endpoint)) {
        return error(502, "authorization_server_metadata_invalid");
      }
      return new Response(request.method === "HEAD" ? null : JSON.stringify(document), {
        status: 200,
        headers: { ...cors, "content-type": "application/json; charset=utf-8" },
      });
    }
    return error(405, "method_not_allowed");
  }
  const metadataPath = resourceFromMetadataPath(url.pathname);
  if (metadataPath !== null && request.method === "GET") {
    const id = parseGatewayResource(env.GATEWAY_ORIGIN + metadataPath, env.GATEWAY_ORIGIN);
    if (!id) return error(404, "not_found");
    return Response.json({
      resource: env.GATEWAY_ORIGIN + "/mcp/" + id,
      authorization_servers: [env.CLERK_ISSUER],
      bearer_methods_supported: ["header"],
      scopes_supported: RESOURCE_SCOPES,
    }, { headers: { "cache-control": "no-store" } });
  }
  const serverId = parseGatewayResource(request.url, env.GATEWAY_ORIGIN);
  if (!serverId) return error(404, "not_found");
  const metadataUrl = env.GATEWAY_ORIGIN + "/.well-known/oauth-protected-resource/mcp/" + serverId;
  const challenge = 'Bearer resource_metadata="' + metadataUrl + '", scope="' + RESOURCE_SCOPES.join(" ") + '"';
  if (request.headers.has("origin")) return error(403, "invalid_origin");
  const bearer = request.headers.get("authorization");
  if (!bearer || !/^Bearer [^\s]+$/.test(bearer)) return error(401, "unauthorized", challenge);
  const resource = env.GATEWAY_ORIGIN + "/mcp/" + serverId;
  try {
    const verified = dependencies.verifyOAuth
      ? await dependencies.verifyOAuth(request, resource, env)
      : await verifyOAuth(request, resource, env, dependencies.clerkApiUrl);
    if (verified === "unavailable") return error(503, "clerk_verification_unavailable");
    if (verified === "forbidden") return error(403, "forbidden");
    if (verified === "insufficient_scope") return error(403, "insufficient_scope", challenge + ', error="insufficient_scope"');
    if (verified === "invalid") return error(401, "unauthorized", challenge);
  } catch {
    return error(503, "clerk_verification_unavailable");
  }
  if (request.method !== "POST") return error(405, "method_not_allowed");
  const length = request.headers.get("content-length");
  if (length !== null && (!/^\d+$/.test(length) || Number(length) > MAX_REQUEST_BYTES)) {
    return error(413, "request_too_large");
  }
  let raw: string;
  try {
    raw = await request.text();
    if (new TextEncoder().encode(raw).length > MAX_REQUEST_BYTES) {
      return error(413, "request_too_large");
    }
  } catch {
    return error(400, "invalid_json");
  }
  let message: unknown;
  try { message = JSON.parse(raw); } catch { return error(400, "invalid_json"); }
  const decision = authorizeGatewayMessage(message, serverId, request.headers);
  if (!decision.ok) return error(decision.reason === "invalid_request" ? 400 : 403, decision.reason);
  const bodyParams = (message as { params?: { _meta?: Record<string, unknown>; name?: string } }).params;
  const modern = bodyParams?._meta?.["io.modelcontextprotocol/protocolVersion"] === MODERN_MCP_VERSION;
  if (decision.method === "server/discover") {
    return Response.json({
      jsonrpc: "2.0", id: (message as { id: string | number }).id,
      result: {
        resultType: "complete", supportedVersions: [MODERN_MCP_VERSION],
        capabilities: { tools: {} }, ttlMs: 0, cacheScope: "private",
        _meta: { "io.modelcontextprotocol/serverInfo": { name: "mcp-gateway-worker", version: "0.1.0" } },
      },
    }, { headers: { "cache-control": "no-store" } });
  }
  const headers = upstreamHeaders(request, env, decision.method,
    decision.method === "tools/call" ? bodyParams?.name ?? null : null, modern);
  if (!headers) return error(400, "invalid_mcp_headers");
  if (decision.method === "tools/call") {
    const toolName = (message as { params: { name: string } }).params.name;
    const state = await toolEnabledNow(dependencies.sendPortal ?? fetch, env.PORTAL_MCP_URL, headers, serverId, toolName, modern);
    if (state === "disabled") return error(403, "tool_not_available");
    if (state !== "enabled") {
      console.warn("mcp_gateway_portal_tool_check_failed", { reason: state });
      if (state === "access_denied") return error(502, "portal_access_denied");
      if (state === "service_unavailable") return error(503, "portal_unavailable");
      if (state === "transport_failure") return error(502, "portal_unavailable");
      if (state === "pagination_failure") return error(502, "portal_tools_pagination_failed");
      return error(502, "portal_invalid_tools");
    }
  }
  let upstream: Response;
  try {
    upstream = await (dependencies.sendPortal ?? fetch)(env.PORTAL_MCP_URL, {
      method: "POST",
      redirect: "manual",
      headers,
      body: raw,
    });
  } catch {
    return error(502, "portal_unavailable");
  }
  if (upstream.status >= 300 && upstream.status < 400) return error(502, "portal_redirect_rejected");
  // Portal's service-token failures describe Gateway-to-Portal authorization,
  // not the caller's Clerk credentials. Never pass them through as client 401/403.
  if (upstream.status === 401 || upstream.status === 403) {
    return error(502, "portal_access_denied");
  }
  if (upstream.status >= 500) return error(503, "portal_unavailable");
  if (decision.method !== "tools/list") {
    // No Portal authorization headers or cookies are ever returned to the client.
    return new Response(upstream.body, {
      status: upstream.status,
      headers: {
        "content-type": upstream.headers.get("content-type") ?? JSON_MCP,
        "cache-control": "no-store",
      },
    });
  }
  if (!upstream.ok) return error(502, "portal_tools_unavailable");
  let text: string | null;
  try { text = await readLimited(upstream, MAX_DISCOVERY_BYTES); } catch { return error(502, "portal_unavailable"); }
  if (text === null) return error(502, "portal_invalid_tools");
  const safe = filterDiscovery(text, upstream.headers.get("content-type") ?? "", serverId, modern);
  if (!safe) return error(502, "portal_invalid_tools");
  return new Response(safe.body, {
    status: 200,
    headers: { "content-type": safe.contentType, "cache-control": "no-store" },
  });
}

export default { fetch: (request: Request, env: Env) => gatewayFetch(request, env) };
