import assert from 'node:assert/strict';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { PRODUCTION_PORTAL_ENDPOINT, scopedPublicMcpFetch } from '../apps/workflow-mcp-worker/src/mcp-public-fetch.ts';

const { WORKFLOW_MCP_PORTAL_CLIENT_ID: clientId, WORKFLOW_MCP_PORTAL_CLIENT_SECRET: clientSecret } = process.env;
assert.ok(clientId && clientSecret, 'portal_credentials_unavailable');
const guardedFetch = scopedPublicMcpFetch(PRODUCTION_PORTAL_ENDPOINT, fetch,
  {clientId,clientSecret}, PRODUCTION_PORTAL_ENDPOINT);
const client = new Client({name:'transcript-portal-acceptance',version:'1.0.0'});
const transport = new StreamableHTTPClientTransport(new URL(PRODUCTION_PORTAL_ENDPOINT),
  {fetch:guardedFetch});
async function read(name, args) {
  const result = await client.callTool({name,arguments:args});
  assert.notEqual(result.isError,true,'transcript_tool_failed');
  const text = result.content?.find(x=>x.type==='text')?.text;
  assert.equal(typeof text,'string','transcript_result_missing');
  const data = JSON.parse(text);
  assert.equal(data.status,'ready','transcript_not_ready');
  assert.ok(Array.isArray(data.segments) && data.segments.length>0,'transcript_no_segments');
  return data;
}
try {
  await client.connect(transport);
  const {tools} = await client.listTools();
  const matches=tools.filter(t=>/(^|[._-])get_transcript$/.test(t.name));
  assert.equal(matches.length,1,'transcript_tool_inventory_drift');
  const tool=matches[0];
  assert.equal(tool.annotations?.readOnlyHint,true,'transcript_readonly_annotation_missing');
  const source='https://www.youtube.com/watch?v=UF8uR6Z6KLc';
  const first=await read(tool.name,{source,language:'en'});
  assert.equal(first.segments.length,100,'transcript_first_page_unexpected');
  assert.ok(typeof first.next_cursor==='string','transcript_cursor_missing');
  const second=await read(tool.name,{source,language:'en',cursor:first.next_cursor});
  assert.ok(second.segments[0].text!==first.segments.at(-1).text,'transcript_page_duplicate');
  assert.ok(second.segments.length>0,'transcript_second_page_empty');
  console.log('TRANSCRIPT_PORTAL_YOUTUBE_PAGINATION_PASS');
  const b=await read(tool.name,{source:'https://www.bilibili.com/video/BV1GJ411x7h7',language:'zh'});
  assert.equal(b.source_url?.includes('bilibili.com'),true,'transcript_bilibili_source_mismatch');
  console.log('TRANSCRIPT_PORTAL_BILIBILI_PASS');
  const invalid=await client.callTool({name:tool.name,arguments:{source:'https://example.com/video/1'}});
  assert.equal(invalid.isError,true,'transcript_invalid_input_was_accepted');
  console.log('TRANSCRIPT_PORTAL_INPUT_REJECTION_PASS');
  const searchTools=tools.filter(t=>/(^|[._-])search_transcript$/.test(t.name));
  assert.equal(searchTools.length,1,'transcript_search_tool_inventory_drift');
  assert.equal(searchTools[0].annotations?.readOnlyHint,true,'transcript_search_not_readonly');
  async function find(args) {
    const response=await client.callTool({name:searchTools[0].name,arguments:args});
    assert.notEqual(response.isError,true,'transcript_search_tool_error');
    const text=response.content?.find(x=>x.type==='text')?.text;
    assert.equal(typeof text,'string','transcript_search_missing_response');
    const result=JSON.parse(text);
    assert.equal(result.status,'ready','transcript_search_not_ready');
    return result;
  }
  const query=await find({source,language:'en',keywords:['connect the dots']});
  assert.ok(query.total_hits>0 && query.hits.some(h=>h.start>0),'transcript_search_no_timestamped_hit');
  console.log('TRANSCRIPT_PORTAL_YOUTUBE_SEARCH_PASS');
  const missing=await find({source,language:'en',keywords:['phrase-that-cannot-be-in-the-captions-9487']});
  assert.equal(missing.total_hits,0,'transcript_search_missing_phrase_false_positive');
  assert.deepEqual(missing.hits,[],'transcript_search_missing_phrase_hits');
  console.log('TRANSCRIPT_PORTAL_NO_MATCH_PASS');
  const long=await find({source:'https://www.bilibili.com/video/BV1cQYYzYEDX',
    language:'zh',keywords:['因为我觉得此刻']});
  assert.ok(long.total_hits>0 && long.hits.some(h=>h.start>3000),
    'transcript_search_long_video_timestamp_missing');
  console.log('TRANSCRIPT_PORTAL_BILIBILI_LONG_SEARCH_PASS');
} catch(error) {
  console.error('TRANSCRIPT_PORTAL_E2E_FAILED',error instanceof Error?error.name:'unknown');
  process.exitCode=1;
} finally {
  await Promise.race([client.close().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,2000))]);
  process.exit(process.exitCode??0);
}
