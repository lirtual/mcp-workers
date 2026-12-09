const BASE = 'https://vidleaf.app';
export type Obj = Record<string, unknown>;
export function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid upstream response. Retry later.');
  return value as Obj;
}
export function string(value: unknown): string | undefined { return typeof value === 'string' && value.trim() ? value : undefined; }

function endpoint(path: string): string {
  const pathname = path.split('?', 1)[0] || '/';
  return pathname
    .replace(/^\/api\/videos\/[^/]+(?=\/|$)/, '/api/videos/{video_key}')
    .replace(/^\/api\/jobs\/[^/]+$/, '/api/jobs/{job_id}');
}
function safeMessage(value: unknown): string | undefined {
  if (typeof value !== 'string') return;
  const message = value
    .replace(/[\u0000-\u001f\u007f]/g, ' ')
    .replace(/\b(set-cookie|vsub_session|vsub_anon|authorization|cookie|token|secret|password)\s*[:=]\s*\S+/gi, '$1=[redacted]')
    .replace(/\bBearer\s+\S+/gi, 'Bearer [redacted]')
    .replace(/https?:\/\/\S+/gi, '[url]')
    .replace(/\b[A-Za-z0-9_-]{32,}\b/g, '[redacted]')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 160);
  return message || undefined;
}
function safeCode(value: unknown): string | undefined {
  return typeof value === 'string' && /^[A-Za-z0-9_.-]{1,31}$/.test(value) ? value : undefined;
}
function errorDetails(body: string): { code?: string; message?: string } {
  try {
    const payload = object(JSON.parse(body));
    const detail = payload.detail && typeof payload.detail === 'object' && !Array.isArray(payload.detail)
      ? payload.detail as Obj
      : {};
    const rawMessage = typeof payload.detail === 'string'
      ? payload.detail
      : detail.message ?? payload.message ?? payload.error;
    return {
      code: safeCode(detail.code) ?? safeCode(payload.code),
      message: safeMessage(rawMessage),
    };
  } catch {
    return {};
  }
}

export class VidleafError extends Error {
  readonly statusCode: number | undefined;
  readonly method: 'GET' | 'POST';
  readonly endpoint: string;
  readonly code?: string;
  readonly upstreamMessage?: string;
  constructor(
    statusCode: number | undefined,
    method: 'GET' | 'POST',
    endpoint: string,
    code?: string,
    upstreamMessage?: string,
  ) {
    const status = statusCode === undefined
      ? 'failed'
      : 'returned HTTP ' + statusCode;
    const detail = [code ? 'code ' + code : undefined, upstreamMessage].filter(Boolean).join(': ');
    super('Upstream ' + method + ' ' + endpoint + ' ' + status + (detail ? ' (' + detail + ')' : '') + '.');
    this.name = 'VidleafError';
    this.statusCode = statusCode;
    this.method = method;
    this.endpoint = endpoint;
    this.code = code;
    this.upstreamMessage = upstreamMessage;
  }
}

// Only this observed, explicit metadata response means Vidleaf has no captions
// available for this video. Other 404s and other API stages remain errors.
export function isNoCaptionsError(error: unknown): error is VidleafError {
  return error instanceof VidleafError
    && error.statusCode === 404
    && error.method === 'GET'
    && error.endpoint === '/api/videos/{video_key}'
    && error.upstreamMessage === '该视频还没有可用字幕，请先提交任务';
}

export class VidleafClient {
  private cookie = '';
  private readonly deadline = Date.now() + 25000;
  private readonly send: typeof fetch;
  constructor(send: typeof fetch = fetch) { this.send = send; }
  private async request(path: string, payload?: Obj): Promise<Obj> {
    const remaining = this.deadline - Date.now();
    const method = payload ? 'POST' : 'GET';
    const target = endpoint(path);
    if (remaining <= 0) throw new VidleafError(undefined, method, target, undefined, 'Request deadline exceeded');
    const headers = new Headers({ Accept: 'application/json' });
    if (this.cookie) headers.set('Cookie', this.cookie);
    if (payload) { headers.set('Origin', BASE); headers.set('Content-Type', 'application/json'); }
    try {
      const response = await this.send.call(globalThis, BASE + path, { method, headers, body: payload ? JSON.stringify(payload) : undefined, redirect: 'manual', signal: AbortSignal.timeout(Math.min(remaining, 12000)) });
      if (!response.ok) {
        const details = errorDetails(await response.text());
        throw new VidleafError(response.status, method, target, details.code, details.message);
      }
      // Only Vidleaf's anonymous-session cookies are forwarded, never the Portal credential.
      for (const header of response.headers.getSetCookie()) {
        const match = /^(vsub_session|vsub_anon)=([^;\s,]*)/.exec(header);
        if (match) this.cookie = match[2] ? match[1] + '=' + match[2] : '';
      }
      let value: unknown;
      try { value = await response.json(); }
      catch { throw new VidleafError(undefined, method, target, undefined, 'Invalid JSON response'); }
      try { return object(value); }
      catch { throw new VidleafError(undefined, method, target, undefined, 'Invalid response body'); }
    } catch (error) {
      if (error instanceof VidleafError) throw error;
      throw new VidleafError(undefined, method, target, undefined, 'Network or timeout failure');
    }
  }
  async open() { await this.request('/api/auth/me'); }
  async resolve(source: string, language?: string) {
    let job = await this.request('/api/jobs', { url: source, langs: language ? [language] : ['zh','en'], use_cache: true });
    const id = string(job.job_id);
    const until = Date.now() + 6000;
    while (['pending','queued','running','processing'].includes(String(job.status)) && Date.now() < until) {
      if (!id) throw new VidleafError(undefined, 'POST', '/api/jobs', undefined, 'Invalid upstream job identifier');
      await new Promise(resolve => setTimeout(resolve, 700));
      job = await this.request('/api/jobs/' + encodeURIComponent(id));
    }
    return job;
  }
  video(key: string) { return this.request('/api/videos/' + encodeURIComponent(key)); }
  cues(key: string, lang: string, offset: number, limit: number) {
    return this.request('/api/videos/' + encodeURIComponent(key) + '/cues?' + new URLSearchParams({lang,offset:String(offset),limit:String(limit)}));
  }
  search(key: string, keywords: string[], lang: string, offset: number, limit: number) {
    return this.request('/api/search',{video_key:key,keywords,lang,context:1,limit,offset});
  }
  action(source: string) { return BASE + '/open?' + new URLSearchParams({url:source}); }
}
