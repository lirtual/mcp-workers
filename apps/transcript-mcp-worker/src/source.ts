const hosts = new Set('youtube.com youtu.be youtube-nocookie.com music.youtube.com bilibili.com b23.tv bilibili.tv biliintl.com bili.im bili2233.cn tiktok.com vm.tiktok.com vt.tiktok.com vimeo.com player.vimeo.com douyin.com iesdouyin.com v.douyin.com xiaohongshu.com rednote.com xhslink.com xhslink.cn facebook.com fb.watch fb.com web.facebook.com x.com twitter.com t.co mobile.twitter.com mobile.x.com'.split(' '));
export function publicUrl(value: string): string | undefined {
  try {
    const u = new URL(value);
    if (!['https:','http:'].includes(u.protocol) || u.username || u.password || u.port || !hosts.has(u.hostname.replace(/^(www|m)\./,'')) || u.pathname === '/') return;
    u.protocol = 'https:'; u.hash = '';
    return u.href;
  } catch { return; }
}
export function normalizeSource(input: string): string {
  if (input.length > 8192) throw Error('Provide one supported public video URL or share text.');
  const deep = /bilibili:\/\/video\/(BV[\da-z]{10}|av\d+|\d+)(?:\/?\?([^\s]*))?/i.exec(input);
  if (deep) {
    const id = /^\d+$/.test(deep[1]!) ? 'av'+deep[1] : deep[1]!;
    const p = new URLSearchParams(deep[2]).get('p');
    return 'https://www.bilibili.com/video/'+id+(p && /^[1-9]\d{0,3}$/.test(p) ? '?p='+p : '');
  }
  const links = input.match(/https?:\/\/[^\s<>"\u3000-\u303f\uff00-\uffef]+/gi) ?? [];
  for (const link of links) { const url = publicUrl(link.replace(/[.,;!?)]+$/,'')); if (url) return url; }
  if (!links.length) {
    for (const match of input.matchAll(/(?:^|\s)((?:[\w-]+\.)+[a-z]{2,}\/[^\s<>"\u3000-\u303f\uff00-\uffef]+)/gi)) {
      const url = publicUrl('https://'+match[1]!.replace(/[.,;!?)]+$/,'')); if (url) return url;
    }
    const id = /(?:^|[^\w])(BV[\da-z]{10}|av[1-9]\d{0,19})(?:[?&]p=([1-9]\d{0,3}))?(?!\w)/i.exec(input);
    if (id) return 'https://www.bilibili.com/video/'+id[1]+(id[2]?'?p='+id[2]:'');
  }
  throw Error('Provide one supported public video URL or share text.');
}
