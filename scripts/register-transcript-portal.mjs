import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { attachFixedPortalServer } from './register-mcp-portal-server.mjs';

export const transcriptPortalTarget = {
  id: 'transcript',
  name: 'Transcript',
  origin: 'https://transcript-mcp-worker.aiyaya.workers.dev/mcp',
  description: 'Read existing public video subtitles with source citations and stateless continuation; no automatic transcription.',
  tools: ['get_transcript'],
  verifyTools(tools) {
    assert.equal(tools?.length, 1, 'transcript_portal_tool_count');
    const tool = tools[0];
    assert.equal(tool?.name, 'get_transcript', 'transcript_portal_tool_name');
    assert.deepEqual(Object.keys(tool?.inputSchema?.properties ?? {}).sort(),
      ['cursor','language','source'], 'transcript_portal_input_drift');
    assert.deepEqual(tool?.inputSchema?.required, ['source'], 'transcript_portal_required_drift');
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
