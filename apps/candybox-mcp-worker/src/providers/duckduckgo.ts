import { TemporaryEmailError } from '../types.ts';
import type { Fetcher, TemporaryEmailReadiness } from '../types.ts';

const DASHBOARD_URL = 'https://quack.duckduckgo.com/api/email/dashboard';
const ADDRESSES_URL = 'https://quack.duckduckgo.com/api/email/addresses';
const MAX_RESPONSE_BYTES = 4096;

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

async function boundedText(response: Response): Promise<string> {
  if (!response.body) throw new Error('response_body_missing');
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > MAX_RESPONSE_BYTES) {
        await reader.cancel();
        throw new Error('response_too_large');
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: true }).decode(bytes);
}

async function boundedJson(response: Response): Promise<Record<string, unknown> | undefined> {
  try { return record(JSON.parse(await boundedText(response))); }
  catch { return undefined; }
}

function authHeader(credential: string): HeadersInit {
  return { authorization: `Bearer ${credential}`, accept: 'application/json' };
}

function validAddress(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.length > 80) return undefined;
  const candidate = raw.includes('@') ? raw : `${raw}@duck.com`;
  const match = /^([a-z0-9][a-z0-9._-]{0,63})@duck\.com$/i.exec(candidate);
  const local = match?.[1];
  if (!local || local.endsWith('.') || local.includes('..')) return undefined;
  return `${local}@duck.com`;
}

export class DuckDuckGoTemporaryEmailProvider {
  private readonly credential: string | undefined;
  private readonly send: Fetcher;
  constructor(credential: string | undefined, send: Fetcher = fetch) {
    this.credential = credential;
    this.send = send;
  }

  async checkReadiness(): Promise<TemporaryEmailReadiness> {
    const credential = this.credential?.trim();
    if (!credential) return 'not_configured';
    let response: Response;
    try {
      response = await this.send(DASHBOARD_URL, {
        method: 'GET', headers: authHeader(credential), redirect: 'manual',
        signal: AbortSignal.timeout(8000),
      });
    } catch { return 'upstream_unavailable'; }
    if (response.status === 401 || response.status === 403) return 'auth_failed';
    if (response.status === 429) return 'rate_limited';
    if (!response.ok || (response.status >= 300 && response.status < 400)) {
      return 'upstream_unavailable';
    }
    const payload = await boundedJson(response);
    // HTTP 200 alone is not readiness. Do not return or log this token value.
    return typeof payload?.access_token === 'string' && payload.access_token.trim()
      ? 'ready' : 'configured_unverified';
  }

  async createTemporaryEmail(): Promise<string> {
    const credential = this.credential?.trim();
    if (!credential) throw new TemporaryEmailError('not_configured');
    let response: Response;
    try {
      response = await this.send(ADDRESSES_URL, {
        method: 'POST', headers: authHeader(credential), redirect: 'manual',
        signal: AbortSignal.timeout(15000),
      });
    } catch {
      // The provider may have processed the request. Never retry an unknown write.
      throw new TemporaryEmailError('indeterminate');
    }
    if (response.status === 401 || response.status === 403) throw new TemporaryEmailError('auth_failed');
    if (response.status === 429) throw new TemporaryEmailError('rate_limited');
    if (response.status >= 300 && response.status < 400) throw new TemporaryEmailError('indeterminate');
    if (response.status >= 500) throw new TemporaryEmailError('indeterminate');
    if (!response.ok) throw new TemporaryEmailError('upstream_unavailable');
    const payload = await boundedJson(response);
    const address = validAddress(payload?.address);
    // A malformed 2xx response may follow a successful provider-side creation.
    if (!address) throw new TemporaryEmailError('indeterminate');
    return address;
  }
}

export { ADDRESSES_URL, DASHBOARD_URL };
