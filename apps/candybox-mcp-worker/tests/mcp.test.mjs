import assert from 'node:assert/strict';
import test from 'node:test';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { createMcpHandler } from '@modelcontextprotocol/server';
import worker from '../src/index.ts';
import { buildMcpServer, registerUnreleasedTemporaryEmailWriteTool } from '../src/tools.ts';
import { createTemporaryEmailProvider } from '../src/temporary-email.ts';
import { ADDRESSES_URL } from '../src/providers/duckduckgo.ts';

const token = 'synthetic-portal-token';
const endpoint = 'https://candybox.test/mcp';
const env = { MCP_ACCESS_TOKEN: token, TEMPORARY_EMAIL_PROVIDER_CREDENTIAL: 'synthetic-provider-credential' };
const mock = (fn) => async (input, init = {}) => fn(String(input), init);

function rpc(authorization) {
  return new Request(endpoint, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      accept: 'application/json, text/event-stream',
      ...(authorization ? { authorization } : {}),
    },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }),
  });
}

async function clientFor(settings, send, includeWrite = false) {
  const handler = createMcpHandler(() => {
    const server = buildMcpServer(settings, send);
    if (includeWrite) {
      registerUnreleasedTemporaryEmailWriteTool(server, createTemporaryEmailProvider(settings, send));
    }
    return server;
  }, { legacy: 'stateless' });
  const transport = new StreamableHTTPClientTransport(new URL(endpoint), {
    fetch: async (input, init) => handler.fetch(input instanceof Request ? input : new Request(input, init)),
  });
  const client = new Client({ name: 'candybox-contract-test', version: '1.0.0' });
  await client.connect(transport);
  return { client, close: () => client.close() };
}

test('Worker health and Portal ingress fail closed', async () => {
  const health = await worker.fetch(new Request('https://candybox.test/health'), env);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: 'healthy', service: 'candybox-mcp-worker' });
  assert.equal((await worker.fetch(rpc(), env)).status, 401);
  assert.equal((await worker.fetch(rpc('Bearer wrong'), env)).status, 401);
  assert.equal((await worker.fetch(rpc(`Bearer ${token}`), {})).status, 503);
  assert.equal((await worker.fetch(rpc(`Bearer ${token}`), env)).status, 200);
});

test('production MCP surface exposes only the read-only capability tool', async () => {
  let outboundCalls = 0;
  const session = await clientFor({ MCP_ACCESS_TOKEN: token }, mock(() => {
    outboundCalls++;
    throw Error('no provider call expected');
  }));
  try {
    const { tools } = await session.client.listTools();
    assert.deepEqual(tools.map((tool) => tool.name), ['candybox_capabilities']);
    assert.equal(tools[0].annotations?.readOnlyHint, true);
    const result = await session.client.callTool({ name: 'candybox_capabilities', arguments: {} });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent?.temporary_email, 'not_configured');
    assert.equal(result.structuredContent?.writes_available, false);
    await assert.rejects(
      session.client.callTool({ name: 'candybox_create_temporary_email', arguments: {} }),
      /not found|unknown tool/i,
    );
    assert.equal(outboundCalls, 0);
  } finally { await session.close(); }
});

test('capability tool reports readiness only and never returns credential or account data', async () => {
  const session = await clientFor(env, mock((url, init) => {
    assert.equal(url, 'https://quack.duckduckgo.com/api/email/dashboard');
    assert.equal(init.method, 'GET');
    assert.equal(new Headers(init.headers).get('authorization'), 'Bearer synthetic-provider-credential');
    return Response.json({ access_token: 'private-response-token', profile: { email: 'private@example.com' } });
  }));
  try {
    const result = await session.client.callTool({ name: 'candybox_capabilities', arguments: {} });
    assert.equal(result.structuredContent?.temporary_email, 'ready');
    assert.equal(result.structuredContent?.writes_available, false);
    const serialized = JSON.stringify(result);
    assert.equal(serialized.includes('synthetic-provider-credential'), false);
    assert.equal(serialized.includes('private-response-token'), false);
    assert.equal(serialized.includes('private@example.com'), false);
  } finally { await session.close(); }
});

test('private write contract is non-idempotent and one invocation creates at most one alias', async () => {
  const addresses = ['quiet-river@duck.com', 'silver-forest@duck.com'];
  let calls = 0;
  const send = mock((url, init) => {
    calls++;
    assert.equal(url, ADDRESSES_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.body, undefined);
    return Response.json({ address: addresses[calls - 1] }, { status: 201 });
  });
  const session = await clientFor(env, send, true);
  try {
    const { tools } = await session.client.listTools();
    const write = tools.find((tool) => tool.name === 'candybox_create_temporary_email');
    assert.ok(write);
    assert.equal(write.annotations?.readOnlyHint, false);
    assert.equal(write.annotations?.idempotentHint, false);
    assert.equal(write.annotations?.openWorldHint, true);
    assert.equal(write.annotations?.destructiveHint, false);
    assert.deepEqual(write.inputSchema.properties, {});
    const first = await session.client.callTool({ name: 'candybox_create_temporary_email', arguments: {} });
    const second = await session.client.callTool({ name: 'candybox_create_temporary_email', arguments: {} });
    assert.equal(first.structuredContent?.address, addresses[0]);
    assert.equal(second.structuredContent?.address, addresses[1]);
    assert.equal(calls, 2);
  } finally { await session.close(); }
});
