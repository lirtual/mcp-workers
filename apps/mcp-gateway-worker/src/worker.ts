import { createClerkClient } from "@clerk/backend";
import {
  parseGatewayResource,
  authorizeGatewayMessage,
  filterGatewayToolList,
  gatewayResourceReadToolName,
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
  verifyOAuth?: (request: Request, resource: string, env: Env) => Promise<boolean>;
  sendPortal?: typeof fetch;
}

const MAX_REQUEST_BYTES = 1_048_576;
const MAX_DISCOVERY_BYTES = 2_097_152;
const MAX_RESOURCE_BYTES = 2_097_152;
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

function issuerMatches(token: unknown, issuer: string): boolean {
  if (typeof token !== "string" || !token.includes(".")) return true;
  const sections = token.split(".");
  if (sections.length !== 3 || !sections[1] || sections[1].length > 8192) return false;
  try {
    const parsed = JSON.parse(atob(sections[1].replace(/-/g, "+").replace(/_/g, "/")));
    return parsed?.iss === issuer;
  } catch {
    return false;
  }
}

async function verifyOAuth(request: Request, resource: string, env: Env): Promise<boolean> {
  const client = createClerkClient({
    secretKey: env.CLERK_SECRET_KEY,
    publishableKey: env.CLERK_PUBLISHABLE_KEY,
  });
  const state = await client.authenticateRequest(request, {
    acceptsToken: "oauth_token",
    audience: resource,
  });
  return state.isAuthenticated &&
    state.tokenType === "oauth_token" &&
    state.toAuth()?.userId === env.CLERK_OWNER_USER_ID &&
    issuerMatches(state.token, env.CLERK_ISSUER);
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
        await reader.cancel();
        return null;
      }
      chunks.push(value);
    }
  } catch {
    return null;
  } finally {
    reader.releaseLock();
  }
  const body = new Uint8Array(bytes);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.length;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(body);
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? value as Record<string, unknown> : null;
}

function validResourceUri(value: unknown, serverId: string): value is string {
  if (typeof value !== "string" || value.trim().length === 0 || value.length > 4096) return false;
  try { return new URL(value).protocol === `${serverId}:`; } catch { return false; }
}

function parseJsonRpcResponse(body: string, mediaType: string, id: string | number): Record<string, unknown> | null {
  const messages: unknown[] = [];
  if (mediaType.includes(JSON_MCP)) {
    try { messages.push(JSON.parse(body)); } catch { return null; }
  } else if (mediaType.includes(SSE_MCP)) {
    for (const raw of body.replace(/\r\n/g, "\n").split("\n\n")) {
      if (!raw.trim()) continue;
      const data = raw.split("\n")
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).trimStart()).join("\n");
      if (!data || data === "[DONE]") continue;
      try { messages.push(JSON.parse(data)); } catch { return null; }
    }
  } else {
    return null;
  }
  return messages.map(asRecord).find((message) =>
    message?.jsonrpc === "2.0" && message.id === id) ?? null;
}

function resourceToolError(id: string | number, message: string): Response {
  return Response.json({
    jsonrpc: "2.0", id,
    result: { content: [{ type: "text", text: message }], isError: true },
  }, { headers: { "cache-control": "no-store" } });
}

function resourceToolResult(id: string | number, contents: unknown[]): Response {
  const safeContents: Record<string, unknown>[] = [];
  const content: Record<string, unknown>[] = [];
  for (const value of contents) {
    const resource = asRecord(value);
    if (!resource || typeof resource.uri !== "string") {
      return resourceToolError(id, "The upstream resources/read response contained an invalid resource.");
    }
    const hasText = typeof resource.text === "string";
    const hasBlob = typeof resource.blob === "string";
    if (hasText === hasBlob) {
      return resourceToolError(id, "The upstream resources/read response must contain exactly one text or blob value per resource.");
    }
    const mimeType = typeof resource.mimeType === "string" ? resource.mimeType : undefined;
    const safe: Record<string, unknown> = {
      uri: resource.uri,
      ...(mimeType ? { mimeType } : {}),
      ...(hasText ? { text: resource.text } : { blob: resource.blob }),
    };
    if (asRecord(resource.annotations)) safe.annotations = resource.annotations;
    safeContents.push(safe);
    if (hasText) {
      content.push({
        type: "text",
        text: `Resource URI: ${resource.uri}${mimeType ? `\nMIME type: ${mimeType}` : ""}\n\n${resource.text as string}`,
      });
    } else if (mimeType?.startsWith("image/")) {
      content.push({ type: "image", data: resource.blob, mimeType });
    } else {
      content.push({ type: "resource", resource: safe });
    }
  }
  return Response.json({
    jsonrpc: "2.0", id,
    result: { content, structuredContent: { contents: safeContents } },
  }, { headers: { "cache-control": "no-store" } });
}

async function readResourceThroughPortal(
  send: typeof fetch,
  portalUrl: string,
  headers: Headers,
  serverId: string,
  requestMessage: Record<string, unknown>,
  modern: boolean,
): Promise<Response> {
  const params = asRecord(requestMessage.params);
  const args = asRecord(params?.arguments);
  const uri = args?.uri;
  const id = requestMessage.id as string | number;
  if (!args || Object.keys(args).length !== 1 || !validResourceUri(uri, serverId)) {
    return resourceToolError(id, "Provide the exact resource URI returned by this MCP server; its URI scheme must match the selected server.");
  }
  const resourceHeaders = new Headers(headers);
  if (modern) {
    resourceHeaders.set("Mcp-Method", "resources/read");
    resourceHeaders.set("Mcp-Name", uri);
  } else {
    resourceHeaders.delete("Mcp-Method");
    resourceHeaders.delete("Mcp-Name");
  }
  const resourceParams: Record<string, unknown> = { uri };
  if (params?._meta !== undefined) resourceParams._meta = params._meta;
  const body = JSON.stringify({ jsonrpc: "2.0", id, method: "resources/read", params: resourceParams });
  let upstream: Response;
  try {
    upstream = await send(portalUrl, {
      method: "POST", redirect: "manual", headers: resourceHeaders, body,
    });
  } catch {
    return error(502, "portal_resource_unavailable");
  }
  if (upstream.status >= 300 && upstream.status < 400) return error(502, "portal_redirect_rejected");
  if (!upstream.ok) return error(502, "portal_resource_unavailable");
  let raw: string | null;
  try { raw = await readLimited(upstream, MAX_RESOURCE_BYTES); } catch { return error(502, "portal_invalid_resource"); }
  if (raw === null) return error(502, "portal_invalid_resource");
  const response = parseJsonRpcResponse(raw, upstream.headers.get("content-type") ?? "", id);
  if (!response) return error(502, "portal_invalid_resource");
  const upstreamError = asRecord(response.error);
  if (upstreamError) {
    const message = typeof upstreamError.message === "string"
      ? upstreamError.message.slice(0, 2000) : "The upstream resources/read request failed.";
    return resourceToolError(id, `Resource read failed: ${message}`);
  }
  const result = asRecord(response.result);
  if (!result || !Array.isArray(result.contents)) {
    return resourceToolError(id, "The upstream resources/read response did not contain a contents array.");
  }
  return resourceToolResult(id, result.contents);
}

function filterDiscovery(
  body: string,
  mediaType: string,
  serverId: string,
  modern = false,
  includeResourceRead = false,
): { body: string; contentType: string } | null {
  if (mediaType.includes(JSON_MCP)) {
    try {
      const safe = filterGatewayToolList(JSON.parse(body), serverId, modern, includeResourceRead);
      return safe ? { body: JSON.stringify(safe), contentType: JSON_MCP } : null;
    } catch {
      return null;
    }
  }
  if (!mediaType.includes(SSE_MCP)) return null;
  const events: string[] = [];
  let found = false;
  let resourceReadIncluded = false;
  for (const raw of body.replace(/\r\n/g, "\n").split("\n\n")) {
    if (!raw.trim()) continue;
    const lines = raw.split("\n");
    const data = lines.filter((line) => line.startsWith("data:")).map((line) => line.slice(5).trimStart()).join("\n");
    if (!data || data === "[DONE]") continue;
    let parsed: unknown;
    try { parsed = JSON.parse(data); } catch { return null; }
    const filtered = filterGatewayToolList(parsed, serverId, modern, includeResourceRead && !resourceReadIncluded);
    if (filtered === null) return null;
    const filteredResult = asRecord(asRecord(filtered)?.result);
    if (Array.isArray(filteredResult?.tools) &&
        filteredResult.tools.some((tool: unknown) => asRecord(tool)?.name === gatewayResourceReadToolName(serverId))) {
      resourceReadIncluded = true;
    }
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
async function toolEnabledNow(
  send: typeof fetch,
  portalUrl: string,
  headers: Headers,
  serverId: string,
  toolName: string,
  modern: boolean,
): Promise<"enabled" | "resource_read" | "disabled" | "unavailable"> {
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
    } catch { return "unavailable"; }
    if (!response.ok) return "unavailable";
    const raw = await readLimited(response, MAX_DISCOVERY_BYTES);
    if (raw === null) return "unavailable";
    const filtered = filterDiscovery(raw, response.headers.get("content-type") ?? "", serverId, modern);
    if (!filtered) return "unavailable";
    let results: unknown[];
    try {
      results = filtered.contentType === JSON_MCP
        ? [JSON.parse(filtered.body)]
        : filtered.body.split("\n\n").filter(Boolean).map((event) =>
            JSON.parse(event.split("\n").find((line) => line.startsWith("data: "))!.slice(6)));
    } catch { return "unavailable"; }
    let nextCursor: string | undefined;
    for (const data of results) {
      const item = data as { result?: { tools?: { name?: string }[]; nextCursor?: string } };
      if (!Array.isArray(item.result?.tools)) return "unavailable";
      if (item.result.tools.some((tool) => tool.name === toolName)) return "enabled";
      if (typeof item.result.nextCursor === "string") nextCursor = item.result.nextCursor;
    }
    if (!nextCursor) {
      return toolName === gatewayResourceReadToolName(serverId) ? "resource_read" : "disabled";
    }
    if (seen.has(nextCursor)) return "unavailable";
    seen.add(nextCursor);
    cursor = nextCursor;
  }
  return "unavailable";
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
    if (!(await (dependencies.verifyOAuth ?? verifyOAuth)(request, resource, env))) {
      return error(401, "unauthorized", challenge);
    }
  } catch {
    return error(401, "unauthorized", challenge);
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
    if (state === "unavailable") return error(502, "portal_tools_unavailable");
    if (state === "resource_read") {
      return readResourceThroughPortal(
        dependencies.sendPortal ?? fetch,
        env.PORTAL_MCP_URL,
        headers,
        serverId,
        message as Record<string, unknown>,
        modern,
      );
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
  try { text = await readLimited(upstream, MAX_DISCOVERY_BYTES); } catch { return error(502, "portal_invalid_tools"); }
  if (text === null) return error(502, "portal_invalid_tools");
  const safe = filterDiscovery(text, upstream.headers.get("content-type") ?? "", serverId, modern, true);
  if (!safe) return error(502, "portal_invalid_tools");
  return new Response(safe.body, {
    status: 200,
    headers: { "content-type": safe.contentType, "cache-control": "no-store" },
  });
}

export default { fetch: (request: Request, env: Env) => gatewayFetch(request, env) };
