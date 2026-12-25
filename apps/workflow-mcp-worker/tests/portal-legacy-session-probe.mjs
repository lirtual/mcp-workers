/**
 * One-shot #1476 legacy Session contract probe. No tool invocation or configuration write.
 * Retire with the temporary Acceptance input after the authorized run.
 */
import { scopedPublicMcpFetch, PRODUCTION_PORTAL_ENDPOINT } from '../src/mcp-public-fetch.ts';

const protocol = '2025-11-25';
const clientId = process.env.WORKFLOW_MCP_PORTAL_CLIENT_ID;
const clientSecret = process.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET;

async function responseMessage(response) {
  const type = response.headers.get('content-type') ?? '';
  if (type.startsWith('application/json')) return response.json();
  if (!type.startsWith('text/event-stream') || !response.body) throw new Error('unexpected_format');
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  try {
    while (true) {
      const { done, value } = await reader.read();
      buffer += decoder.decode(value, { stream: !done });
      if (buffer.length > 65536) throw new Error('initialize_too_large');
      const parts = buffer.split(/\r?\n\r?\n/);
      buffer = parts.pop();
      for (const event of parts) {
        const data = event.split(/\r?\n/).filter(line => line.startsWith('data:'))
          .map(line => line.slice(5).trimStart()).join('\n');
        if (!data) continue;
        const message = JSON.parse(data);
        if (message.id === 1) return message;
      }
      if (done) throw new Error('initialize_message_missing');
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
}

async function probe(fetcher) {
  let session;
  const request = (method, body, id) => fetcher(PRODUCTION_PORTAL_ENDPOINT, {
    method,
    headers: {
      accept: 'application/json, text/event-stream',
      'mcp-protocol-version': protocol,
      ...(body ? {'content-type': 'application/json'} : {}),
      ...(id ? {'mcp-session-id': id} : {}),
    },
    ...(body ? {body: JSON.stringify(body)} : {}),
    signal: AbortSignal.timeout(10000),
  });
  try {
    const initialized = await request('POST', {
      jsonrpc: '2.0', id: 1, method: 'initialize',
      params: {protocolVersion: protocol, capabilities: {}, clientInfo: {name: 'legacy-session-probe-1476', version: '1.0.0'}},
    });
    session = initialized.headers.get('mcp-session-id');
    console.log('INITIALIZE_HTTP', initialized.status, 'SESSION_ID_PRESENT', Boolean(session));
    if (!initialized.ok) {
      await initialized.body?.cancel();
      return false;
    }
    const message = await responseMessage(initialized);
    const legacy = message?.jsonrpc === '2.0' && message?.id === 1 && !('error' in message) &&
      message?.result?.protocolVersion === protocol;
    console.log('NEGOTIATED_2025_11_25', legacy);
    if (!legacy || !session) return false;
    const notification = {jsonrpc: '2.0', method: 'notifications/initialized'};
    const missing = await request('POST', notification);
    console.log('INITIALIZED_WITHOUT_ID_HTTP', missing.status);
    await missing.body?.cancel();
    if (![400,404].includes(missing.status)) return false;
    const present = await request('POST', notification, session);
    console.log('INITIALIZED_WITH_ID_HTTP', present.status);
    await present.body?.cancel();
    return present.status === 202;
  } finally {
    if (session) {
      try {
        const response = await request('DELETE', undefined, session);
        console.log('OWN_SESSION_CLOSE_HTTP', response.status);
        await response.body?.cancel();
      } catch { console.log('OWN_SESSION_CLOSE_UNKNOWN'); }
    }
  }
}

try {
  if (!clientId || !clientSecret) throw new Error('credential_missing');
  const result = await probe(scopedPublicMcpFetch(PRODUCTION_PORTAL_ENDPOINT, fetch, {clientId,clientSecret}));
  console.log('LEGACY_SESSION_CONTRACT_PROVED', result);
  if (!result) process.exitCode = 1;
} catch {
  // Never print an exception, URL, header value or response body.
  console.error('LEGACY_SESSION_PROBE_UNKNOWN');
  process.exitCode = 1;
}
