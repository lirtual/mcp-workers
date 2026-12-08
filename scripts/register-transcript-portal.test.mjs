import { test } from 'node:test';
import assert from 'node:assert/strict';
import { transcriptPortalTarget as target } from './register-transcript-portal.mjs';

test('Transcript registration has one immutable target and one public read tool', () => {
  assert.deepEqual([target.id,target.name,target.origin,target.tools],
    ['transcript','Transcript','https://transcript-mcp-worker.aiyaya.workers.dev/mcp',['get_transcript']]);
});
test('Transcript Portal schema check allows only source, language, cursor', () => {
  const properties={source:{type:'string'},language:{type:'string'},cursor:{type:'string'}};
  assert.doesNotThrow(() => target.verifyTools([{name:'get_transcript',
    inputSchema:{type:'object',properties,required:['source']}}]));
  for (const tools of [
    [],
    [{name:'wrong',inputSchema:{properties,required:['source']}}],
    [{name:'get_transcript',inputSchema:{properties:{source:{}},required:['source']}}],
    [{name:'get_transcript',inputSchema:{properties,required:[]}}],
    [{name:'get_transcript',inputSchema:{properties,required:['source']}},{name:'extra'}],
  ]) assert.throws(() => target.verifyTools(tools));
});
