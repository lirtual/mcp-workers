import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attachFixedPortalServer } from './register-mcp-portal-server.mjs';

export const transcriptPortalTarget = {
  id: 'transcript',
  name: 'Transcript',
  origin: 'https://transcript-mcp-worker.aiyaya.workers.dev/mcp',
  description: 'Read existing public video subtitles with source citations and stateless continuation; no automatic transcription.',
  tools: ['get_transcript','search_transcript'],
  verifyTools(tools) {
    assert.deepEqual(tools?.map(t => t.name).sort(),
      ['get_transcript','search_transcript'], 'transcript_portal_tool_inventory');
    const read = tools.find(t => t.name === 'get_transcript');
    const search = tools.find(t => t.name === 'search_transcript');
    assert.deepEqual(Object.keys(read?.inputSchema?.properties ?? {}).sort(),
      ['cursor','language','source'], 'transcript_portal_read_input_drift');
    assert.deepEqual(read?.inputSchema?.required, ['source'], 'transcript_portal_read_required_drift');
    assert.deepEqual(Object.keys(search?.inputSchema?.properties ?? {}).sort(),
      ['cursor','keywords','language','source'], 'transcript_portal_search_input_drift');
    assert.deepEqual(search?.inputSchema?.required?.slice().sort(),
      ['keywords','source'], 'transcript_portal_search_required_drift');
    assert.equal(search?.annotations?.readOnlyHint,true,'transcript_portal_search_readonly_drift');
  },
};

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  attachFixedPortalServer(process.env, transcriptPortalTarget).catch(error => {
    const code = String(error?.message ?? '');
    const safe = /^(?:portal_[a-z0-9_]+|transcript_portal_[a-z0-9_]+)$/.test(code);
    console.error('TRANSCRIPT_PORTAL_REGISTRATION_FAILED', safe ? code : 'portal_unavailable');
    process.exitCode = 1;
  });
}
