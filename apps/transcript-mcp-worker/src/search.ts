import { VidleafClient, isNoCaptionsError, object, string } from './vidleaf.ts';
import { normalizeSource, publicUrl } from './source.ts';
import { languageTag } from './transcript.ts';

const PAGE = 25;
export type SearchInput = { source: string; keywords: string[]; cursor?: string };
type SearchCursor = { query: string; key: string; track: string; offset: number; anchor: string };
type Hit = { keyword: string; text: string; start?: number; end?: number; context?: string };
const invalidCursor = () => Error('Search cursor no longer matches this transcript. Restart without cursor.');

async function hash(value: unknown) {
  const bytes = new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(JSON.stringify(value))));
  return Array.from(bytes,b=>b.toString(16).padStart(2,'0')).join('');
}
function decode(value: string): SearchCursor {
  try {
    if (value.length > 4096) throw invalidCursor();
    const c = object(JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(value),s=>s.charCodeAt(0)))));
    if (!['query','key','track','anchor'].every(k=>typeof c[k]==='string') ||
        !Number.isSafeInteger(c.offset) || Number(c.offset)<1) throw invalidCursor();
    return c as SearchCursor;
  } catch { throw invalidCursor(); }
}
function encode(value: SearchCursor) { return btoa(JSON.stringify(value)); }
function number(v: unknown): number | undefined { return typeof v==='number' && Number.isFinite(v) && v>=0 ? v : undefined; }
function hit(value: unknown): Hit {
  const h = object(value);
  const keyword = string(h.keyword), text = string(h.text);
  if (!keyword || !text) throw Error('Invalid upstream search result. Retry later.');
  const start = number(h.start), end = number(h.end), context = string(h.context);
  return {keyword,text,...(start===undefined?{}:{start}),
    ...(end===undefined || (start!==undefined && end<start)?{}:{end}),
    ...(context?{context}:{})};
}
function words(value: unknown) { return Array.isArray(value) && value.every(v=>typeof v==='string') ? value as string[] : []; }
function anchor(h: Hit) { return [h.keyword,h.text,h.start,h.end]; }

export async function searchTranscript(input: SearchInput, api = new VidleafClient()) {
  const source=normalizeSource(input.source), keywords=input.keywords?.map(k=>k.trim());
  if (!Array.isArray(keywords) || keywords.length<1 || keywords.length>10 ||
      keywords.some(k=>!k || k.length>80)) throw Error('Provide 1 to 10 nonempty keywords or phrases (up to 80 characters each).');
  const query=await hash([source,keywords.map(k=>k.toLowerCase())]);
  const cursor=input.cursor?decode(input.cursor):undefined;
  if (cursor && cursor.query!==query) throw invalidCursor();

  await api.open();
  const job=await api.resolve(source);
  if (['pending','queued','running','processing'].includes(String(job.status)))
    return {status:'processing',source_url:source,hits:[],message:'Captions are being fetched. Retry with the same inputs.'};
  if (job.status!=='done') throw Error('Caption search failed. Verify that the video is public or retry later.');
  const key=string(job.video_key);
  if (!key) throw Error('Invalid upstream video identifier. Retry later.');
  const keyHash=await hash(key);
  if (cursor && cursor.key!==keyHash) throw invalidCursor();

  let video: Awaited<ReturnType<VidleafClient['video']>>;
  try {
    video=await api.video(key);
  } catch (error) {
    if (!isNoCaptionsError(error)) throw error;
    if (cursor) throw invalidCursor();
    return {status:'action_required',source_url:source,hits:[],
      action_url:api.action(source),
      message:'Vidleaf reports that captions are not currently available. Open the link to inspect the video and confirm whether transcription is needed; no transcription was started.'};
  }
  const meta=video.meta==null?{}:object(video.meta);
  if (!Array.isArray(video.tracks)) throw Error('Invalid upstream track response. Retry later.');
  const source_url=(string(meta.url) && publicUrl(String(meta.url)))||source;
  if (!video.tracks.length) {
    if (cursor) throw invalidCursor();
    return {status:'action_required',source_url,title:string(meta.title),hits:[],
      action_url:api.action(source),message:'Vidleaf returned no caption tracks. This does not confirm that the video has no captions; the upstream collection channel may be unavailable. Open Vidleaf to inspect availability before choosing any transcription; no transcription was started.'};
  }

  const offset=cursor?cursor.offset-1:0;
  const response=await api.search(key,keywords,'',offset,PAGE+(cursor?1:0));
  if (!Array.isArray(response.hits) || typeof response.has_more!=='boolean' ||
      !Number.isSafeInteger(response.total) || Number(response.total)<0)
    throw Error('Invalid upstream search response. Retry later.');
  // The upstream chooses the default subtitle track. Bind continuation to the
  // actual track returned, not just to an unchanged list of available tracks.
  const selected=string(response.lang);
  const language=languageTag(selected);
  if (!selected || !language) throw Error('Invalid upstream subtitle language. Retry later.');
  const trackHash=await hash([video.tracks,selected]);
  if (cursor && cursor.track!==trackHash) throw invalidCursor();
  const all=response.hits.map(hit);
  if (cursor && (!all.length || await hash(anchor(all[0]!))!==cursor.anchor)) throw invalidCursor();
  const hits=cursor?all.slice(1):all;
  const end=(cursor?.offset??0)+hits.length, total=Number(response.total);
  if (hits.length>PAGE || end>total || (response.has_more && (!hits.length || end>=total)) ||
      (!response.has_more && end!==total))
    throw Error('Inconsistent upstream search pagination. Restart or retry later.');
  const next_cursor=response.has_more ? encode({query,key:keyHash,track:trackHash,offset:end,anchor:await hash(anchor(hits.at(-1)!))}) : undefined;
  return {status:'ready',source_url,title:string(response.title)??string(meta.title),
    language,total_hits:total,
    matched_keywords:words(response.matched),missing_keywords:words(response.missing),
    hits,next_cursor};
}
