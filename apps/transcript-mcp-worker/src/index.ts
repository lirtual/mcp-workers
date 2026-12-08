import { createMcpHandler, McpServer } from '@modelcontextprotocol/server';
import { authenticatePortalRequest } from '@mcp-workers/portal-auth';
import { z } from 'zod';
import { getTranscript } from './transcript.ts';
export function buildMcpServer() {
  const server = new McpServer({name:'transcript',version:'0.0.0'});
  server.registerTool('get_transcript', {description:'Read existing subtitles of a supported public video. For continuation use the same source and language with next_cursor. No automatic paid transcription.',inputSchema:z.object({source:z.string().min(1).max(8192),language:z.string().trim().min(1).max(64).optional(),cursor:z.string().min(1).max(4096).optional()}),annotations:{readOnlyHint:true,openWorldHint:true}}, async input => {
    try { return {content:[{type:'text',text:JSON.stringify(await getTranscript(input))}]}; }
    catch (error) { return {isError:true,content:[{type:'text',text:error instanceof Error ? error.message : 'Subtitle retrieval failed. Retry later.'}]}; }
  });
  return server;
}
export default {
  async fetch(request: Request, env: {MCP_ACCESS_TOKEN:string}): Promise<Response> {
    const path = new URL(request.url).pathname;
    if (path === '/health') return Response.json({status:'healthy'});
    if (path !== '/mcp') return new Response('Not found',{status:404});
    const auth = await authenticatePortalRequest(request,{expectedToken:env.MCP_ACCESS_TOKEN,allowedOrigins:[]});
    if (!auth.ok) {
      const status = auth.reason === 'misconfigured' ? 503 : auth.reason === 'invalid_origin' ? 403 : 401;
      return Response.json({error:auth.reason},{status,headers:{'cache-control':'no-store',...(status === 401 ? {'www-authenticate':'Bearer'} : {})}});
    }
    return createMcpHandler(buildMcpServer,{legacy:'stateless'}).fetch(auth.request);
  }
};
