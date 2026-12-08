import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcriptPortalTarget as target } from './register-transcript-portal.mjs';

test('Transcript uses the same Portal and exactly two public read tools', () => {
  assert.deepEqual([target.id,target.name,target.origin,target.tools],
    ['transcript','Transcript','https://transcript-mcp-worker.aiyaya.workers.dev/mcp',
      ['get_transcript','search_transcript']]);
});
test('Portal checks both tool schemas before modifying any mapping', () => {
  const read={name:'get_transcript',inputSchema:{
    type:'object',properties:{source:{},language:{},cursor:{}},required:['source']}};
  const search={name:'search_transcript',annotations:{readOnlyHint:true},inputSchema:{
    type:'object',properties:{source:{},keywords:{},language:{},cursor:{}},required:['source','keywords']}};
  assert.doesNotThrow(()=>target.verifyTools([read,search]));
  assert.doesNotThrow(()=>target.verifyTools([search,read]));
  for (const tools of [
    [],[read],[search],[read,{...search,annotations:{readOnlyHint:false}}],
    [read,{...search,inputSchema:{...search.inputSchema,required:['source']}}],
    [read,{...search,inputSchema:{...search.inputSchema,properties:{source:{}}}}],
    [read,search,{name:'extra'}]
  ]) assert.throws(()=>target.verifyTools(tools));
});
