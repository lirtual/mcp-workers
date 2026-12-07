import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { createTemporaryEmailProvider } from './temporary-email.ts';
import type { TemporaryEmailProvider } from './temporary-email.ts';
import { TemporaryEmailError } from './types.ts';
import type { Env, Fetcher } from './types.ts';

const readiness = z.enum([
  'not_configured', 'configured_unverified', 'ready',
  'auth_failed', 'rate_limited', 'upstream_unavailable',
]);

function success<T extends Record<string, unknown>>(value: T) {
  return {
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

function failure(error: unknown) {
  const code = error instanceof TemporaryEmailError ? error.code : 'upstream_unavailable';
  const value = { error: code };
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(value) }],
    structuredContent: value,
  };
}

async function safe<T extends Record<string, unknown>>(work: () => Promise<T>) {
  try { return success(await work()); }
  catch (error) { return failure(error); }
}

function registerCapabilities(server: McpServer, provider: TemporaryEmailProvider): void {
  server.registerTool('candybox_capabilities', {
    description: 'Read temporary-email availability without creating an address. The readiness check is read-only. Alias creation is not currently exposed as an executable tool.',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({
      temporary_email: readiness,
      writes_available: z.literal(false),
    }).strict(),
    annotations: {
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    },
  }, async () => safe(async () => ({
    temporary_email: await provider.checkReadiness(),
    writes_available: false as const,
  })));
}

export function buildMcpServer(env: Env, outbound: Fetcher = fetch): McpServer {
  const server = new McpServer({ name: 'candybox-mcp-worker', version: '0.1.0' }, {
    capabilities: { tools: {} },
    instructions: 'This server currently exposes only the read-only candybox_capabilities tool. The temporary-email create contract is intentionally not registered until a real ChatGPT test proves a fresh human approval for every invocation. A private email alias is a persistent forwarding address, not a separate mailbox and not automatically expiring. Never claim it can read or send mail. The readiness probe does not create an alias and is not proof of successful alias creation or forwarding. Never retry an indeterminate external write.',
  });
  registerCapabilities(server, createTemporaryEmailProvider(env, outbound));
  return server;
}

// Private contract fixture: deliberately not called by buildMcpServer. This
// write tool remains absent from production tools/list until the approval gate
// is independently accepted. No model-supplied approval boolean is supported.
export function registerUnreleasedTemporaryEmailWriteTool(
  server: McpServer,
  provider: TemporaryEmailProvider,
): void {
  server.registerTool('candybox_create_temporary_email', {
    description: 'Create exactly one new private forwarding email alias for temporary use. It forwards to the account inbox and remains active until disabled with the provider; it is not a disposable inbox and does not expire automatically. This is a non-idempotent external write. Call only when the user explicitly asks for a new alias, and never retry after an indeterminate result.',
    inputSchema: z.object({}).strict(),
    outputSchema: z.object({ address: z.string().email() }).strict(),
    annotations: {
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    },
  }, async () => safe(async () => ({ address: await provider.createTemporaryEmail() })));
}
