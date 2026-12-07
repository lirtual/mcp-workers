import assert from 'node:assert/strict';
import test from 'node:test';
import { DuckDuckGoTemporaryEmailProvider, ADDRESSES_URL, DASHBOARD_URL } from '../src/providers/duckduckgo.ts';
import { TemporaryEmailError } from '../src/types.ts';

const credential = 'synthetic-provider-credential';
const mock = (fn) => async (input, init = {}) => fn(String(input), init);
const envProvider = (send, token = credential) => new DuckDuckGoTemporaryEmailProvider(token, send);

 test('readiness is read-only and only accepts the expected dashboard shape', async () => {
  let calls = 0;
  const missing = new DuckDuckGoTemporaryEmailProvider(undefined, mock(() => { calls++; throw Error('unexpected'); }));
  assert.equal(await missing.checkReadiness(), 'not_configured');
  assert.equal(calls, 0);

  const ready = envProvider(mock((url, init) => {
    calls++;
    assert.equal(url, DASHBOARD_URL);
    assert.equal(init.method, 'GET');
    assert.equal(init.redirect, 'manual');
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${credential}`);
    return Response.json({ access_token: 'private-response-token', profile: { email: 'private@example.com' } });
  }));
  assert.equal(await ready.checkReadiness(), 'ready');
  assert.equal(calls, 1);

  const malformed = envProvider(mock(() => Response.json({ message: 'not a dashboard' })));
  assert.equal(await malformed.checkReadiness(), 'configured_unverified');
  assert.equal(JSON.stringify(await malformed.checkReadiness()).includes('private-response-token'), false);
});

test('readiness distinguishes auth, throttling and unavailable upstream', async () => {
  for (const [status, expected] of [[401, 'auth_failed'], [403, 'auth_failed'], [429, 'rate_limited'], [503, 'upstream_unavailable'], [302, 'upstream_unavailable']]) {
    const provider = envProvider(mock(() => new Response('', { status })));
    assert.equal(await provider.checkReadiness(), expected, `HTTP ${status}`);
  }
  const offline = envProvider(mock(() => { throw Error('network detail must not escape'); }));
  assert.equal(await offline.checkReadiness(), 'upstream_unavailable');
});

test('create makes exactly one fixed POST and normalizes only duck.com addresses', async () => {
  let calls = 0;
  const provider = envProvider(mock((url, init) => {
    calls++;
    assert.equal(url, ADDRESSES_URL);
    assert.equal(init.method, 'POST');
    assert.equal(init.redirect, 'manual');
    assert.equal(init.body, undefined);
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${credential}`);
    return Response.json({ address: 'quiet-river-42' }, { status: 201 });
  }));
  assert.equal(await provider.createTemporaryEmail(), 'quiet-river-42@duck.com');
  assert.equal(calls, 1);

  const full = envProvider(mock(() => Response.json({ address: 'private.alias@duck.com' })));
  assert.equal(await full.createTemporaryEmail(), 'private.alias@duck.com');
  const wrongDomain = envProvider(mock(() => Response.json({ address: 'alias@example.com' })));
  await assert.rejects(wrongDomain.createTemporaryEmail(), (error) => error instanceof TemporaryEmailError && error.code === 'indeterminate');
});

test('create never retries ambiguous results and sanitizes all provider failures', async () => {
  for (const [response, expected] of [
    [new Response('', { status: 401 }), 'auth_failed'],
    [new Response('', { status: 429 }), 'rate_limited'],
    [new Response('', { status: 500 }), 'indeterminate'],
    [new Response('', { status: 302, headers: { location: 'https://elsewhere.example/' } }), 'indeterminate'],
    [new Response('{bad json', { status: 201 }), 'indeterminate'],
    [new Response('x'.repeat(5000), { status: 201 }), 'indeterminate'],
    [new Response('', { status: 400 }), 'upstream_unavailable'],
  ]) {
    let calls = 0;
    const provider = envProvider(mock(() => { calls++; return response; }));
    await assert.rejects(provider.createTemporaryEmail(), (error) => error instanceof TemporaryEmailError && error.code === expected);
    assert.equal(calls, 1, `HTTP ${response.status} must not retry`);
  }
  let calls = 0;
  const offline = envProvider(mock(() => { calls++; throw Error('sensitive network detail'); }));
  await assert.rejects(offline.createTemporaryEmail(), (error) => error instanceof TemporaryEmailError && error.code === 'indeterminate');
  assert.equal(calls, 1);
});

test('missing credential fails before any external write', async () => {
  let calls = 0;
  const provider = new DuckDuckGoTemporaryEmailProvider(undefined, mock(() => { calls++; throw Error('unexpected'); }));
  await assert.rejects(provider.createTemporaryEmail(), (error) => error instanceof TemporaryEmailError && error.code === 'not_configured');
  assert.equal(calls, 0);
});

test('invalid dot placement cannot be reported as successful creation', async () => {
  for (const address of ['a..b@duck.com', 'a.@duck.com', 'a..b', 'a.']) {
    let calls = 0;
    const provider = envProvider(mock(() => { calls++; return Response.json({ address }); }));
    await assert.rejects(provider.createTemporaryEmail(), (error) => error instanceof TemporaryEmailError && error.code === 'indeterminate');
    assert.equal(calls, 1);
  }
});
