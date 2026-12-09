import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from '../src/index.ts';
import {normalizeSource} from '../src/source.ts';
import {getTranscript} from '../src/transcript.ts';
import {VidleafClient} from '../src/vidleaf.ts';
const source = 'https://www.youtube.com/watch?v=UF8uR6Z6KLc';
const token = 'test-portal-token';
const originalFetch = globalThis.fetch;
function fixture(options: {http?:number;httpPath?:string;httpDetail?:string;httpCode?:string;cookieName?:string;missingJobId?:boolean;state?:string;noTracks?:boolean;empty?:boolean;changed?:boolean;origin?:string;requested?:string;badNext?:boolean;network?:boolean;metadataMissing?:boolean;lang?:string;staysProcessing?:boolean} = {}) {
  const requests: string[] = [];
  const send: typeof fetch = async (input, init) => {
    const u = new URL(String(input));
    assert.equal(u.origin,'https://vidleaf.app');
    assert.equal(init?.redirect,'manual');
    const h = new Headers(init?.headers);
    assert.equal(h.has('authorization'),false);
    requests.push(u.pathname);
    if (options.network) throw new DOMException('timed out','TimeoutError');
    if (options.http && (!options.httpPath || u.pathname===options.httpPath)) {
      const body = options.httpCode
        ? {detail:{code:options.httpCode,message:options.httpDetail}}
        : options.httpDetail === undefined ? null : {detail:options.httpDetail};
      return new Response(body===null?null:JSON.stringify(body),{
        status:options.http,
        headers:body===null?undefined:{'content-type':'application/json'},
      });
    }
    const cookieName=options.cookieName??'vsub_session';
    if (u.pathname === '/api/auth/me') return Response.json({}, {headers:{'Set-Cookie':`${cookieName}=anonymous; Secure; HttpOnly`}});
    assert.equal(h.get('cookie'),`${cookieName}=anonymous`);
    if (u.pathname === '/api/jobs') {
      assert.deepEqual(JSON.parse(String(init?.body)),{url:source,langs:[options.requested??'en'],use_cache:true});
      return Response.json({status:options.state ?? 'done',...(options.missingJobId?{}:{job_id:'job'}),video_key:'video'});
    }
    if (u.pathname === '/api/jobs/job') return Response.json({status:options.staysProcessing?'running':'done',video_key:'video'});
    if (u.pathname === '/api/videos/video') return Response.json({meta:options.metadataMissing ? {} : {title:'title',duration:300,url:source},tracks:options.noTracks ? [] : [{lang:options.lang??'en',source:options.origin??'official',count:205}]});
    assert.equal(u.pathname,'/api/videos/video/cues');
    assert.equal(u.searchParams.get('lang'),options.lang??'en');
    const offset = Number(u.searchParams.get('offset')), limit = Number(u.searchParams.get('limit'));
    const end = Math.min(205,offset+limit);
    const cues = Array.from({length:end-offset},(_,i)=>({text:options.changed && offset+i===99 ? 'changed' : 'cue '+(offset+i),...(options.metadataMissing ? {} : {start:offset+i,end:offset+i+1})}));
    return Response.json({lang:options.lang??'en',source:options.origin??'official',total:205,next_offset:options.badNext?7:end<205?end:null,cues:options.empty?[]:cues});
  };
  return {requests,send,api:new VidleafClient(send)};
}
async function rpc(method:string,params:unknown, bearer=token) {
  const res = await worker.fetch(new Request('https://test.example/mcp',{method:'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json',accept:'application/json, text/event-stream'},body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})}),{MCP_ACCESS_TOKEN:token});
  const body = await res.text();
  return {status:res.status,body:JSON.parse(body.startsWith('event:')?body.split('\n').find(l=>l.startsWith('data: '))!.slice(6):body)};
}
test('MCP exposes two read tools, rejects wrong bearer and reports tool errors',async()=>{
  assert.equal((await rpc('tools/list',{},'wrong')).status,401);
  const list=await rpc('tools/list',{});
  assert.deepEqual(list.body.result.tools.map((t:any)=>t.name),['get_transcript','search_transcript']);
  assert.deepEqual(Object.keys(list.body.result.tools[0].inputSchema.properties).sort(),['cursor','language','source']);
  assert.equal((await rpc('tools/call',{name:'get_transcript',arguments:{source:'https://example.com'}})).body.result.isError,true);
  globalThis.fetch=fixture().send;
  try {
    const r=await rpc('tools/call',{name:'get_transcript',arguments:{source,language:'en'}});
    assert.notEqual(r.body.result.isError,true);
    const value=JSON.parse(r.body.result.content[0].text);
    assert.equal(value.status,'ready'); assert.equal(value.segments.length,100); assert.ok(value.next_cursor);
    assert.equal('origin' in value,false); assert.equal('formatted_transcript' in value,false);
    assert.equal('video_key' in value,false);
    const more=await rpc('tools/call',{name:'get_transcript',arguments:{source,language:'en',cursor:value.next_cursor}});
    assert.equal(JSON.parse(more.body.result.content[0].text).segments[0].text,'cue 100');
  } finally {globalThis.fetch=originalFetch;}
});
test('forwards Vidleaf current vsub_anon cookie across upstream requests',async()=>{
  const f=fixture({cookieName:'vsub_anon'});
  const result=await getTranscript({source,language:'en'},f.api);
  assert.equal(result.status,'ready');
  assert.equal(result.segments.length,100);
  assert.deepEqual(f.requests,['/api/auth/me','/api/jobs','/api/videos/video','/api/videos/video/cues']);
});
test('stable track paginates across independent anonymous sessions',async()=>{
  let cursor: string|undefined;const texts:string[]=[];
  for(let i=0;i<3;i++) {
    const result=await getTranscript({source,language:'en',cursor},fixture().api);
    assert.equal(result.status,'ready'); texts.push(...result.segments.map(s=>s.text));
    cursor=result.next_cursor;
  }
  assert.equal(cursor,undefined);assert.deepEqual(texts,Array.from({length:205},(_,i)=>'cue '+i));
});
test('invalid and changed cursor, empty content and inconsistent pagination fail',async()=>{
  const first=await getTranscript({source,language:'en'},fixture().api);
  await assert.rejects(getTranscript({source,language:'en',cursor:'invalid'},fixture().api),/Cursor/);
  await assert.rejects(getTranscript({source,language:'zh',cursor:first.next_cursor},fixture().api),/Cursor/);
  await assert.rejects(getTranscript({source,language:'en',cursor:first.next_cursor},fixture({changed:true}).api),/Cursor/);
  await assert.rejects(getTranscript({source,language:'en',cursor:first.next_cursor},fixture({origin:'auto'}).api),/Cursor/);
  await assert.rejects(getTranscript({source,language:'en'},fixture({empty:true}).api),/empty/);
  await assert.rejects(getTranscript({source,language:'en'},fixture({badNext:true}).api),/pagination/);
});
test('manual confirmation occurs only on explicit empty tracks; no ASR request',async()=>{
  const f=fixture({noTracks:true});const r=await getTranscript({source,language:'en'},f.api);
  assert.equal(r.status,'action_required');assert.match(r.action_url!,/^https:\/\/vidleaf.app\/open\?/);
  assert.match(r.message,/does not confirm that the video has no captions/);
  assert.match(r.message,/before choosing any transcription/);
  assert.deepEqual(f.requests,['/api/auth/me','/api/jobs','/api/videos/video']);
});
test('invalid job response identifies the POST jobs stage',async()=>{
  const f=fixture({state:'pending',missingJobId:true});
  await assert.rejects(getTranscript({source,language:'en'},f.api),(error:any)=>{
    assert.equal(error.method,'POST');
    assert.equal(error.endpoint,'/api/jobs');
    assert.match(error.message,/Invalid upstream job identifier/);
    return true;
  });
});
test('explicit Vidleaf no-caption metadata 404 requires manual action without starting transcription',async()=>{
  const f=fixture({http:404,httpPath:'/api/videos/video',httpDetail:'该视频还没有可用字幕，请先提交任务'});
  const result=await getTranscript({source,language:'en'},f.api);
  assert.equal(result.status,'action_required');
  assert.match(result.action_url!,/^https:\/\/vidleaf\.app\/open\?/);
  assert.match(result.message,/not currently available/);
  assert.match(result.message,/no transcription was started/);
  assert.deepEqual(f.requests,['/api/auth/me','/api/jobs','/api/videos/video']);
});
test('only the explicit no-caption metadata 404 is mapped; other failures retain safe stage diagnostics',async()=>{
  const forbidden=fixture({
    http:403,
    httpPath:'/api/videos/video',
    httpCode:'access_denied',
    httpDetail:'Denied https://private.example/token vsub_session=abc123 vsub_anon=shortcookie123 Bearer abc123',
  });
  await assert.rejects(getTranscript({source,language:'en'},forbidden.api),(error:any)=>{
    assert.equal(error.statusCode,403);
    assert.equal(error.method,'GET');
    assert.equal(error.endpoint,'/api/videos/{video_key}');
    assert.match(error.message,/HTTP 403/);
    assert.match(error.message,/access_denied/);
    assert.match(error.message,/vsub_session=\[redacted\]/);
    assert.match(error.message,/vsub_anon=\[redacted\]/);
    assert.match(error.message,/Bearer \[redacted\]/);
    assert.doesNotMatch(error.message,/private\.example|abc123|shortcookie123/);
    return true;
  });
  const cases=[
    {http:404,httpPath:'/api/videos/video',httpDetail:'Not found'},
    {http:403,httpPath:'/api/videos/video',httpDetail:'该视频还没有可用字幕，请先提交任务'},
    {http:429,httpPath:'/api/videos/video',httpDetail:'该视频还没有可用字幕，请先提交任务'},
    {http:404,httpPath:'/api/videos/video/cues',httpDetail:'该视频还没有可用字幕，请先提交任务'},
  ];
  for(const options of cases) {
    await assert.rejects(getTranscript({source,language:'en'},fixture(options).api),(error:any)=>{
      assert.equal(error.statusCode,options.http);
      return true;
    });
  }
});
test('HTTP and network failures, including redirect and cancellation, are not no-captions',async()=>{
  for(const http of [302,400,403,404,429,500,503]) await assert.rejects(getTranscript({source,language:'en'},fixture({http}).api),/Upstream/);
  await assert.rejects(getTranscript({source,language:'en'},fixture({network:true}).api),/Upstream/);
  for(const state of ['error','canceled','unknown']) await assert.rejects(getTranscript({source,language:'en'},fixture({state}).api),/failed/);
});
test('polling and explicit origin; missing metadata and time are omitted',async()=>{
  const r=await getTranscript({source,language:'en'},fixture({state:'running',origin:'auto',metadataMissing:true}).api);
  assert.equal(r.status,'ready');assert.equal(r.origin,'automatic');assert.equal(r.title,undefined);assert.equal(r.duration_seconds,undefined);assert.deepEqual(r.segments[0],{text:'cue 0'});
});
test('supported source families and share forms, rejects unknown hosts or credentials',()=>{
  for(const u of [source,'https://b23.tv/example','https://vm.tiktok.com/example','https://player.vimeo.com/video/1','https://fb.watch/example','https://v.douyin.com/example','https://xhslink.com/a/example','https://x.com/a/status/1']) assert.equal(normalizeSource('share '+u),u);
  assert.equal(normalizeSource('BV1xx411c7mD?p=2'),'https://www.bilibili.com/video/BV1xx411c7mD?p=2');
  assert.equal(normalizeSource('bilibili://video/BV1xx411c7mD?p=2'),'https://www.bilibili.com/video/BV1xx411c7mD?p=2');
  for(const u of ['https://youtube.com.evil.example/watch?v=1','https://user:pass@youtube.com/watch?v=1','http://127.0.0.1/test','']) assert.throws(()=>normalizeSource(u));
});

test('opaque vendor language selector does not leak as public language',async()=>{
  const r=await getTranscript({source,language:'en'},fixture({lang:'en-eEY6OEpapPo'}).api);
  assert.equal(r.language,'en');
  assert.ok(r.next_cursor);
  assert.equal(atob(r.next_cursor!).includes('en-eEY6OEpapPo'),false);
});
test('Bilibili auto-generated Chinese caption tracks match requested zh without exposing upstream selector',async()=>{
  const result=await getTranscript({source,language:'zh'},fixture({lang:'ai-zh',requested:'zh'}).api);
  assert.equal(result.status,'ready');
  assert.equal(result.language,'zh');
  assert.equal(result.segments.length,100);
});

test('pending result is not an error or action_required after the poll budget',async()=>{
  const r=await getTranscript({source,language:'en'},fixture({state:'running',staysProcessing:true}).api);
  assert.equal(r.status,'processing');assert.deepEqual(r.segments,[]);assert.equal(r.action_url,undefined);
});

test('Bilibili mobile h5awaken shares preserve the selected part and timestamp',()=>{
  const expected='https://www.bilibili.com/video/BV1GJ411x7h7?p=4&t=65';
  const target='https://www.bilibili.com/video/BV1GJ411x7h7?p=4';
  const defaultPart=btoa(JSON.stringify({open_app_url:'https://www.bilibili.com/video/BV1GJ411x7h7'}));
  assert.equal(normalizeSource('bilibili://video/BV1GJ411x7h7?h5awaken='+encodeURIComponent(defaultPart)),'https://www.bilibili.com/video/BV1GJ411x7h7');
  const encoded=btoa(new URLSearchParams({open_app_url:target}).toString());
  const jsonEncoded=btoa(JSON.stringify({open_app_url:target})).replace(/\+/g,'-').replace(/\//g,'_').replace(/=+$/,'');
  for(const awaken of [encoded,jsonEncoded]) assert.equal(normalizeSource('bilibili://video/BV1GJ411x7h7?h5awaken='+encodeURIComponent(awaken)+'&start_progress=65000'),expected);
  assert.equal(normalizeSource('bilibili://video/BV1GJ411x7h7?p=2&h5awaken='+encodeURIComponent(encoded)+'&t=10&start_progress=65000'),'https://www.bilibili.com/video/BV1GJ411x7h7?p=2&t=10');
});
test('share text adjacent to a URL does not become part of the video address',()=>{
  const url='https://www.bilibili.com/video/BV1GJ411x7h7';
  assert.equal(normalizeSource(url+'视频'),url);
  assert.equal(normalizeSource('分享：'+url+'?p=4视频'),url+'?p=4');
  assert.equal(normalizeSource('分享 www.bilibili.com/video/BV1GJ411x7h7视频'),url);
});

test('bare video domains adjacent to Chinese share text retain the URL boundary',()=>{
  for (const url of ['b23.tv/example','vm.tiktok.com/example','v.douyin.com/example','xhslink.com/a/example']) {
    assert.equal(normalizeSource('看看'+url+'视频'),'https://'+url);
    assert.equal(normalizeSource(url),'https://'+url);
  }
  for (const text of ['看看notb23.tv/example','看看evil.b23.tv/example','看看example.com/b23.tv/example','看看user@b23.tv/example']) {
    assert.throws(()=>normalizeSource(text));
  }
});
