const BASE = 'https://vidleaf.app';
export type Obj = Record<string, unknown>;
export function object(value: unknown): Obj {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('Invalid upstream response. Retry later.');
  return value as Obj;
}
export function string(value: unknown): string | undefined { return typeof value === 'string' && value.trim() ? value : undefined; }
export class VidleafClient {
  private cookie = '';
  private readonly deadline = Date.now() + 25000;
  private readonly send: typeof fetch;
  constructor(send: typeof fetch = fetch) { this.send = send; }
  private async request(path: string, payload?: Obj): Promise<Obj> {
    const remaining = this.deadline - Date.now();
    if (remaining <= 0) throw Error('Upstream timed out. Retry later.');
    const headers = new Headers({ Accept: 'application/json' });
    if (this.cookie) headers.set('Cookie', this.cookie);
    if (payload) { headers.set('Origin', BASE); headers.set('Content-Type', 'application/json'); }
    try {
      const response = await this.send.call(globalThis, BASE + path, { method: payload ? 'POST' : 'GET', headers, body: payload ? JSON.stringify(payload) : undefined, redirect: 'manual', signal: AbortSignal.timeout(Math.min(remaining, 12000)) });
      if (!response.ok) throw Error(response.status === 429 ? 'Upstream rate limited. Retry later.' : `Upstream HTTP ${response.status}. Check access or retry later.`);
      // Only the documented anonymous session cookie, never the Portal credential.
      for (const header of response.headers.getSetCookie()) {
        const match = /^vsub_session=([^;\s,]*)/.exec(header);
        if (match) this.cookie = match[1] ? 'vsub_session=' + match[1] : '';
      }
      return object(await response.json());
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('Upstream ')) throw error;
      throw Error('Upstream network or response failure. Retry later.');
    }
  }
  async open() { await this.request('/api/auth/me'); }
  async resolve(source: string, language?: string) {
    let job = await this.request('/api/jobs', { url: source, langs: language ? [language] : ['zh','en'], use_cache: true });
    const id = string(job.job_id);
    const until = Date.now() + 6000;
    while (['pending','queued','running','processing'].includes(String(job.status)) && Date.now() < until) {
      if (!id) throw Error('Invalid upstream job. Retry later.');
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
