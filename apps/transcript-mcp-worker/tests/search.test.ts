import assert from 'node:assert/strict';
import {test} from 'node:test';
import worker from '../src/index.ts';
import {searchTranscript} from '../src/search.ts';
import {languageTag} from '../src/transcript.ts';
import {VidleafClient} from '../src/vidleaf.ts';

const source='https://www.youtube.com/watch?v=UF8uR6Z6KLc';
const keywords=['topic','absent'];
const token='fixture-mcp-token';
const originalFetch=globalThis.fetch;
type Options={total?:number;noTracks?:boolean;changed?:boolean;http?:number;httpPath?:string;httpDetail?:string;network?:boolean;broken?:boolean;responseLang?:string};
function fixture(opts: Options={}) {
  const requests:string[]=[];
  const send:typeof fetch=async (input,init)=>{
    const u=new URL(String(input)), headers=new Headers(init?.headers);
    assert.equal(u.origin,'https://vidleaf.app');
    assert.equal(init?.redirect,'manual');
    assert.equal(headers.has('authorization'),false);
    requests.push(u.pathname);
    if (opts.network) throw Error('network unreachable');
    if (opts.http && (!opts.httpPath || u.pathname===opts.httpPath)) {
      const body=opts.httpDetail===undefined?null:{detail:opts.httpDetail};
      return new Response(body===null?null:JSON.stringify(body),{
        status:opts.http,
        headers:body===null?undefined:{'content-type':'application/json'},
      });
    }
    if (u.pathname==='/api/auth/me')
      return Response.json({}, {headers:{'set-cookie':'vsub_session=anonymous; HttpOnly'}});
    assert.equal(headers.get('cookie'),'vsub_session=anonymous');
    if (u.pathname==='/api/jobs'){
      assert.deepEqual(JSON.parse(String(init?.body)),{url:source,langs:['zh','en'],use_cache:true});
      return Response.json({status:'done',job_id:'job',video_key:'key'});
    }
    if (u.pathname==='/api/videos/key')
      return Response.json({meta:{title:'Video',url:source},tracks:opts.noTracks?[]:[{lang:'en',source:'official',count:100}]});
    assert.equal(u.pathname,'/api/search');
    const b=JSON.parse(String(init?.body));
    assert.equal(b.video_key,'key');
    assert.deepEqual(b.keywords,keywords);
    assert.equal(b.lang,'');
    assert.equal(b.context,1);
    const total=opts.total??58, offset=Number(b.offset),limit=Number(b.limit);
    const all=Array.from({length:total},(_,i)=>({keyword:'topic',start:i*10,end:i*10+1,text:(opts.changed&&i===24?'modified':'topic match '+i),context:'context '+i}));
    return Response.json({total,has_more:opts.broken?true:offset+limit<total,
      lang:opts.responseLang??'en-eEY6OEpapPo',matched:['topic'],missing:['absent'],
      hits:all.slice(offset,offset+limit)});
  };
  return {requests,send,api:new VidleafClient(send)};
}
async function rpc(method:string,params:unknown,bearer=token) {
  const response=await worker.fetch(new Request('https://test.example/mcp',{
    method:'POST',headers:{authorization:'Bearer '+bearer,'content-type':'application/json',
      accept:'application/json, text/event-stream'},
    body:JSON.stringify({jsonrpc:'2.0',id:1,method,params}),
  }),{MCP_ACCESS_TOKEN:token});
  const body=await response.text();
  return {status:response.status,body:JSON.parse(body.startsWith('event:') ?
    body.split('\n').find(l=>l.startsWith('data: '))!.slice(6):body)};
}
test('MCP advertises two read-only tools and rejects invalid search arguments',async()=>{
  const listing=await rpc('tools/list',{});
  assert.equal((await rpc('tools/list',{},'wrong')).status,401);
  assert.deepEqual(listing.body.result.tools.map((t:{name:string})=>t.name),['get_transcript','search_transcript']);
  const search=listing.body.result.tools[1];
  assert.deepEqual(Object.keys(search.inputSchema.properties).sort(),['cursor','keywords','source']);
  assert.deepEqual(search.inputSchema.required.sort(),['keywords','source']);
  assert.equal(search.annotations.readOnlyHint,true);
  for (const args of [{source,keywords:[]},{source,keywords:['']},{source,keywords:Array(11).fill('x')},
    {source,keywords:['x'.repeat(81)]},{source:'https://example.com/video',keywords:['x']}]) {
    const x=await rpc('tools/call',{name:'search_transcript',arguments:args});
    assert.equal(x.body.result.isError,true);
  }
});
test('MCP search result maps hits, missing phrases and no plaintext vendor IDs',async()=>{
  const f=fixture({total:3});
  globalThis.fetch=f.send;
  try {
    const value=await rpc('tools/call',{name:'search_transcript',arguments:{source,keywords}});
    assert.equal(value.status,200); assert.notEqual(value.body.result.isError,true);
    const result=JSON.parse(value.body.result.content[0].text);
    assert.equal(result.status,'ready');assert.equal(result.total_hits,3);
    assert.equal(result.language,'en');
    assert.deepEqual(result.matched_keywords,['topic']);
    assert.deepEqual(result.missing_keywords,['absent']);
    assert.deepEqual(result.hits.map((x:{start:number})=>x.start),[0,10,20]);
    assert.equal(result.hits[0].context,'context 0');
    assert.equal(result.next_cursor,undefined);
    assert.equal('video_key' in result,false);
    assert.deepEqual(f.requests,['/api/auth/me','/api/jobs','/api/videos/key','/api/search']);
  }finally{globalThis.fetch=originalFetch;}
});
test('MCP tools/call preserves upstream diagnostics and maps only the explicit no-caption response',async()=>{
  const forbidden=fixture({
    http:403,
    httpPath:'/api/videos/key',
    httpDetail:'Denied https://private.example/token vsub_session=abc123 Bearer abc123',
  });
  globalThis.fetch=forbidden.send;
  try {
    const response=await rpc('tools/call',{name:'get_transcript',arguments:{source,language:'en'}});
    assert.equal(response.status,200);
    assert.equal(response.body.result.isError,true);
    const message=response.body.result.content[0].text;
    assert.match(message,/HTTP 403/);
    assert.match(message,/GET \/api\/videos\/{video_key}/);
    assert.match(message,/vsub_session=\[redacted\]/);
    assert.match(message,/Bearer \[redacted\]/);
    assert.doesNotMatch(message,/private\.example|abc123/);
  } finally {
    globalThis.fetch=originalFetch;
  }

  const noCaptions=fixture({
    http:404,
    httpPath:'/api/videos/key',
    httpDetail:'该视频还没有可用字幕，请先提交任务',
  });
  globalThis.fetch=noCaptions.send;
  try {
    const response=await rpc('tools/call',{name:'get_transcript',arguments:{source,language:'en'}});
    assert.equal(response.status,200);
    assert.notEqual(response.body.result.isError,true);
    const result=JSON.parse(response.body.result.content[0].text);
    assert.equal(result.status,'action_required');
    assert.match(result.message,/no transcription was started/);
    assert.deepEqual(noCaptions.requests,['/api/auth/me','/api/jobs','/api/videos/key']);
  } finally {
    globalThis.fetch=originalFetch;
  }
});
test('search pagination survives fresh anonymous clients and rejects changed cursor',async()=>{
  let cursor:string|undefined;const starts:number[]=[];
  for(let i=0;i<3;i++){
    const x=await searchTranscript({source,keywords,cursor},fixture().api);
    assert.equal(x.status,'ready');assert.ok(Array.isArray(x.hits));
    starts.push(...x.hits.map(h=>h.start!));
    cursor=x.next_cursor;
  }
  assert.equal(cursor,undefined);
  assert.deepEqual(starts,Array.from({length:58},(_,i)=>i*10));
  const first=await searchTranscript({source,keywords},fixture().api);
  assert.ok(first.next_cursor);
  await assert.rejects(searchTranscript({source,keywords:['different'],cursor:first.next_cursor},fixture().api),/cursor/);
  await assert.rejects(searchTranscript({source,keywords,cursor:'invalid'},fixture().api),/cursor/);
  await assert.rejects(searchTranscript({source,keywords,cursor:first.next_cursor},fixture({changed:true}).api),/cursor/);
  await assert.rejects(searchTranscript({source,keywords,cursor:first.next_cursor},
    fixture({responseLang:'ai-zh'}).api),/cursor/);
});
test('default track language is reported, not user-selected',async()=>{
  const en=await searchTranscript({source,keywords},fixture().api);
  assert.equal(en.language,'en');
  const zh=await searchTranscript({source,keywords},fixture({responseLang:'ai-zh'}).api);
  assert.equal(zh.language,'zh');
});

test('no matches are ready/empty, no tracks request manual action but never ASR',async()=>{
  const empty=await searchTranscript({source,keywords},fixture({total:0}).api);
  assert.equal(empty.status,'ready');assert.equal(empty.total_hits,0);assert.deepEqual(empty.hits,[]);
  const f=fixture({noTracks:true});
  const noTracks=await searchTranscript({source,keywords},f.api);
  assert.equal(noTracks.status,'action_required');
  assert.match(noTracks.action_url!,/^https:\/\/vidleaf\.app\/open\?/);
  assert.match(noTracks.message,/does not confirm that the video has no captions/);
  assert.match(noTracks.message,/before choosing any transcription/);
  assert.equal(f.requests.includes('/api/search'),false);
});
test('explicit no-caption metadata 404 requires manual action and skips caption search',async()=>{
  const f=fixture({http:404,httpPath:'/api/videos/key',httpDetail:'该视频还没有可用字幕，请先提交任务'});
  const result=await searchTranscript({source,keywords},f.api);
  assert.equal(result.status,'action_required');
  assert.match(result.action_url!,/^https:\/\/vidleaf\.app\/open\?/);
  assert.equal(f.requests.includes('/api/search'),false);
});
test('HTTP errors, network faults and inconsistent pagination are tool errors',async()=>{
  for(const http of [302,400,403,404,429,500])
    await assert.rejects(searchTranscript({source,keywords},fixture({http}).api),/Upstream/);
  await assert.rejects(searchTranscript({source,keywords},fixture({network:true}).api),/Upstream/);
  await assert.rejects(searchTranscript({source,keywords},fixture({total:0,broken:true}).api),/pagination/);
});
test('processing does not silently claim no captions',async()=>{
  const f=fixture(),api=f.api;
  api.resolve=async()=>({status:'processing'});
  const r=await searchTranscript({source,keywords},api);
  assert.equal(r.status,'processing');assert.deepEqual(r.hits,[]);
});

test('vendor automatic-track language prefix is not exposed as a false language',()=>{
  assert.equal(languageTag('ai-zh'),'zh');
  assert.equal(languageTag('ai-en'),'en');
  assert.equal(languageTag('en-eEY6OEpapPo'),'en');
  assert.equal(languageTag('zh-Hant'),'zh-Hant');
});
