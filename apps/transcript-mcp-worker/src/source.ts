const hosts = new Set('youtube.com youtu.be youtube-nocookie.com music.youtube.com bilibili.com b23.tv bilibili.tv biliintl.com bili.im bili2233.cn tiktok.com vm.tiktok.com vt.tiktok.com vimeo.com player.vimeo.com douyin.com iesdouyin.com v.douyin.com xiaohongshu.com rednote.com xhslink.com xhslink.cn facebook.com fb.watch fb.com web.facebook.com x.com twitter.com t.co mobile.twitter.com mobile.x.com'.split(' '));
export function publicUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    if (!['https:','http:'].includes(u.protocol) || u.username || u.password || u.port || !hosts.has(u.hostname.replace(/^(www|m)\./,'')) || u.pathname === '/') return;
    u.protocol = 'https:'; u.hash = '';
    return u.href;
  } catch { return; }
}
function validPart(value: string | null): number | undefined {
  if (!value || !/^[1-9]\d{0,3}$/.test(value) || Number(value) > 1000) return;
  return Number(value);
}

function awakenedPart(value: string): number | undefined {
  try {
    // Mobile shares wrap open_app_url in Base64 JSON or a query string.
    const raw = value.includes('%') ? decodeURIComponent(value) : value;
    const encoded = raw.trim().replace(/ /g,'+').replace(/-/g,'+').replace(/_/g,'/');
    const decoded = new TextDecoder('utf-8',{fatal:true}).decode(Uint8Array.from(atob(encoded),c=>c.charCodeAt(0))).trim();
    const openUrl: unknown = decoded.startsWith('{')
      ? JSON.parse(decoded)?.open_app_url
      : new URLSearchParams(decoded.replace(/^\?/,'')).get('open_app_url');
    if (typeof openUrl !== 'string') return;
    const url = new URL(/^https?%3a/i.test(openUrl) ? decodeURIComponent(openUrl) : openUrl);
    const parts = url.searchParams.getAll('p');
    return parts.length === 1 ? validPart(parts[0]!) : undefined;
  } catch { return; }
}

function deepSource(id: string, tail: string): string {
  const video = /^bv/i.test(id) ? 'BV'+id.slice(2) : /^av/i.test(id) ? 'av'+id.slice(2) : 'av'+id;
  const params = new URLSearchParams(tail.split('#',1)[0]!.replace(/^[/?]+/,''));
  const direct = params.getAll('p');
  const awaken = params.getAll('h5awaken');
  const part = direct.length === 1 ? validPart(direct[0]!) : awaken.length === 1 ? awakenedPart(awaken[0]!) : undefined;
  if ((direct.length || awaken.length) && part === undefined) throw Error('Invalid Bilibili part in mobile share. Provide the video link with its part number.');
  const query = new URLSearchParams();
  if (part && part > 1) query.set('p',String(part));
  const t = params.get('t') ?? '', progress = params.get('start_progress') ?? '';
  if (/^\d+$/.test(t) && Number.isSafeInteger(Number(t)) && Number(t)>0) query.set('t',t);
  else if (/^\d+$/.test(progress) && Number.isSafeInteger(Number(progress)) && Number(progress)>=1000) query.set('t',String(Math.floor(Number(progress)/1000)));
  return 'https://www.bilibili.com/video/'+video+(query.size ? '?'+query : '');
}

export function normalizeSource(input: string): string {
  if (input.length > 8192) throw Error('Provide one supported public video URL or share text.');
  // URLs in these video share formats use ASCII URL characters (including percent escapes).
  // Do not consume adjacent natural-language text.
  const deep = /bilibili:\/\/video\/(BV[0-9a-z]{10}|av[1-9]\d{0,19}|[1-9]\d{0,19})(?![0-9a-z])(?:[/?#]([A-Za-z0-9\-._~:/?#@!$&'*+,;=%]*))?/i.exec(input);
  if (deep) return deepSource(deep[1]!, (deep[2] ?? '').replace(/[.,;:!?']+$/,''));
  const links = input.match(/https?:\/\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+/gi) ?? [];
  for (const link of links) { const url = publicUrl(link.replace(/[.,;:!?']+$/,'')); if (url) return url; }
  if (!links.length) {
    for (const match of input.matchAll(/(?:^|\s)((?:[\w-]+\.)+[a-z]{2,}\/[A-Za-z0-9\-._~:/?#@!$&'*+,;=%]+)/gi)) {
      const url = publicUrl('https://'+match[1]!.replace(/[.,;:!?']+$/,'')); if (url) return url;
    }
    const id = /(?:^|[^\w])(BV[\da-z]{10}|av[1-9]\d{0,19})(?:[?&]p=([1-9]\d{0,3}))?(?!\w)/i.exec(input);
    if (id) return 'https://www.bilibili.com/video/'+id[1]+(id[2]?'?p='+id[2]:'');
  }
  throw Error('Provide one supported public video URL or share text.');
}
