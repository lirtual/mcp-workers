import test from 'node:test';
import assert from 'node:assert/strict';
import { handleOwnerUi, isOwnerUiPath } from '../src/owner-ui.ts';
import type { Env } from '../src/store.ts';

const emptyEnv = {} as unknown as Env;

test('Owner page is same-origin, no-store, and does not expose Worker credentials', async () => {
  const response = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'), emptyEnv);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(html, /Sign in with Clerk/);
  assert.match(html, /Start or reuse Ubuntu/);
  assert.match(html, /Normal stop/);
  assert.doesNotMatch(html, /MCP_ACCESS_TOKEN|WORKFLOW_GITHUB_DISPATCH_TOKEN|CLOUDFLARE_API_TOKEN/);
});

test('Owner API rejects cross-origin and unauthenticated requests before touching services', async () => {
  const crossOrigin = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state', {
    method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(crossOrigin.status, 403);
  const unauthenticated = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state', {
    method: 'POST', headers: { origin: 'https://workflow.lirtual.dpdns.org', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state'), emptyEnv);
  assert.equal(wrongMethod.status, 405);
});

test('Owner UI routing does not capture the existing MCP endpoint', () => {
  assert.equal(isOwnerUiPath('/'), true);
  assert.equal(isOwnerUiPath('/owner-api/state'), true);
  assert.equal(isOwnerUiPath('/mcp'), false);
});
