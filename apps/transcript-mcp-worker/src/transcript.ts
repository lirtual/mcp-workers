import { VidleafClient, isNoCaptionsError, object, string } from './vidleaf.ts';
import { normalizeSource, publicUrl } from './source.ts';
const PAGE = 100;
type Segment = { text: string; start?: number; end?: number };
export type Input = { source: string; language?: string; cursor?: string };
type Cursor = { source: string; requested: string; key: string; track: string; offset: number; anchor: string };
const invalidCursor = () => Error('Cursor no longer matches this transcript. Restart without cursor.');
async function hash(value: unknown) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(bytes, b => b.toString(16).padStart(2,'0')).join('');
}
function decode(value: string): Cursor {
  try {
    if (value.length > 4096) throw invalidCursor();
    const c = object(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value), s => s.charCodeAt(0)))));
    if (!['source','requested','key','track','anchor'].every(k => typeof c[k] === 'string') || !Number.isSafeInteger(c.offset) || Number(c.offset) < 1) throw invalidCursor();
    return c as Cursor;
  } catch { throw invalidCursor(); }
}
function encode(c: Cursor) { return btoa(String.fromCharCode(...new TextEncoder().encode(JSON.stringify(c)))); }
function number(value: unknown): number | undefined { return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined; }
function segment(value: unknown): Segment {
  const c = object(value);
  if (typeof c.text !== 'string' || !c.text.trim()) throw Error('Invalid upstream subtitle content. Retry later.');
  const start = number(c.start), end = number(c.end);
  return { text: c.text, ...(start === undefined ? {} : {start}), ...(end === undefined || (start !== undefined && end < start) ? {} : {end}) };
}
// Vidleaf sometimes appends an opaque track suffix to a language tag.
// Expose only a valid language tag, not the upstream track selector.
export function languageTag(value: unknown): string | undefined {
  const vendorTrack = string(value);
  if (!vendorTrack) return;
  // Vidleaf's "ai-zh" names an automatic Chinese track, not language "ai-ZH".
  const raw = vendorTrack.replace(/^ai-(?=[a-z]{2,3}(?:-|$))/i,'');
  const parts = raw.split('-');
  if (!/^[a-z]{2,3}$/i.test(parts[0] ?? '')) return;
  const language = parts[0]!;
  const script = parts[1] && /^[a-z]{4}$/i.test(parts[1]) ? parts[1] : undefined;
  const region = parts[script ? 2 : 1];
  const tag = [language, script, region && /^(?:[a-z]{2}|[0-9]{3})$/i.test(region) ? region : undefined].filter(Boolean).join('-');
  try { return Intl.getCanonicalLocales(tag)[0]; } catch { return; }
}
function origin(value: unknown) {
  // "official" only identifies a platform track, not its authoring method.
  if (value === 'manual') return 'human';
  if (value === 'auto' || value === 'automatic') return 'automatic';
  if (value === 'asr') return 'speech_to_text';
}
export async function getTranscript(input: Input, api = new VidleafClient()) {
  const source = normalizeSource(input.source), requested = input.language?.trim().toLowerCase() ?? '';
  const cursor = input.cursor ? decode(input.cursor) : undefined;
  const sourceHash = await hash(source);
  if (cursor && (cursor.source !== sourceHash || cursor.requested !== requested)) throw invalidCursor();
  await api.open();
  const job = await api.resolve(source, requested || undefined);
  if (['pending','queued','running','processing'].includes(String(job.status))) return {status:'processing',source_url:source,segments:[],message:'Captions are being fetched. Retry with the same inputs.'};
  if (job.status !== 'done') throw Error('Caption retrieval failed. Verify that the video is public or retry later.');
  const key = string(job.video_key);
  if (!key) throw Error('Invalid upstream video identifier. Retry later.');
  const keyHash = await hash(key);
  if (cursor && cursor.key !== keyHash) throw invalidCursor();
  let video: Awaited<ReturnType<VidleafClient['video']>>;
  try {
    video = await api.video(key);
  } catch (error) {
    if (!isNoCaptionsError(error)) throw error;
    if (cursor) throw invalidCursor();
    return {
      status:'action_required',
      source_url:source,
      segments:[],
      action_url:api.action(source),
      message:'Vidleaf reports that captions are not currently available. Open the link to inspect the video and confirm whether transcription is needed; no transcription was started.',
    };
  }
  const meta = video.meta == null ? {} : object(video.meta);
  if (!Array.isArray(video.tracks)) throw Error('Invalid upstream track response. Retry later.');
  const tracks = video.tracks.map(object);
  const source_url = (string(meta.url) && publicUrl(String(meta.url))) || source;
  const base = {source_url,title:string(meta.title),duration_seconds:number(meta.duration)};
  if (!tracks.length) {
    if (cursor) throw invalidCursor();
    return {status:'action_required',...base,segments:[],action_url:api.action(source),message:'Vidleaf returned no caption tracks. This does not confirm that the video has no captions; the upstream collection channel may be unavailable. Open Vidleaf to inspect availability before choosing any transcription; no transcription was started.'};
  }
  const track = requested ? tracks.find(t => languageTag(t.lang)?.toLowerCase() === requested) ?? tracks.find(t => languageTag(t.lang)?.toLowerCase().startsWith(requested+'-')) : tracks.find(t => string(t.lang));
  if (!track || !string(track.lang)) throw Error('Requested subtitle language is unavailable. Try another language.');
  const lang = String(track.lang);
  const trackHash = await hash([lang, track.source, track.count]);
  if (cursor && cursor.track !== trackHash) throw invalidCursor();
  const offset = cursor?.offset ?? 0, start = cursor ? offset-1 : 0;
  const response = await api.cues(key,lang,start,PAGE+(cursor?1:0));
  if (!Array.isArray(response.cues) || response.lang !== lang || (response.source != null && track.source != null && response.source !== track.source)) {
    if (cursor) throw invalidCursor();
    throw Error('Upstream returned a different or invalid subtitle track. Retry later.');
  }
  const all = response.cues.map(segment);
  if (cursor && (!all.length || await hash(all[0]) !== cursor.anchor)) throw invalidCursor();
  const segments = cursor ? all.slice(1) : all;
  if (!segments.length || segments.length > PAGE) throw Error('Unexpected empty or oversized subtitle page. Restart or retry later.');
  const total = number(response.total);
  const next = response.next_offset;
  const end = offset + segments.length;
  if (total !== undefined && (total < end || (next == null && total !== end))) throw Error('Inconsistent upstream pagination. Restart or retry later.');
  if (next != null && (!Number.isSafeInteger(next) || next !== end || (total !== undefined && next >= total))) throw Error('Invalid upstream pagination. Restart or retry later.');
  return {status:'ready',...base,source_url:(string(response.url) && publicUrl(String(response.url))) || source_url,title:string(response.title) ?? base.title,duration_seconds:number(response.duration_seconds) ?? base.duration_seconds,language:languageTag(lang),origin:origin(response.source ?? track.source),segments,
    next_cursor:next == null ? undefined : encode({source:sourceHash,requested,key:keyHash,track:trackHash,offset:end,anchor:await hash(segments.at(-1))})};
}
