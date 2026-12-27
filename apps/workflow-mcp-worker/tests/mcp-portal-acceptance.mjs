/**
 * Manual Workflow-only Portal authentication and read-only Validate probe from
 * the trusted GitHub Repository Secret source. Never log credentials, headers or tool data.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { scopedPublicMcpFetch, PRODUCTION_PORTAL_ENDPOINT } from '../src/mcp-public-fetch.ts';

const endpoint=PRODUCTION_PORTAL_ENDPOINT;
console.log('PORTAL_PROBE_TARGET production');
const clientId=process.env.WORKFLOW_MCP_PORTAL_CLIENT_ID;
const clientSecret=process.env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET;
if(!clientId||!clientSecret) {
  console.error('PORTAL_ACCEPTANCE_FAIL: secret_missing');
  process.exit(1);
}
let lastHttpStatus=0;
const guardedFetch=scopedPublicMcpFetch(endpoint, async request => {
  const response=await fetch(request);
  lastHttpStatus=response.status;
  return response;
}, {clientId,clientSecret}, endpoint);
const client=new Client({name:'workflow-mcp-portal-acceptance',version:'0.1.0'});
const transport=new StreamableHTTPClientTransport(new URL(endpoint),{fetch:guardedFetch});
try {
  await client.connect(transport);
  console.log('MCP_INITIALIZE_OK');
  const listing=await client.listTools();
  console.log('MCP_TOOLS_LIST_OK',listing.tools.length);
  // Workflow-only: do not access unrelated Portal tools or business data.
  // Verify client → production Portal → Workflow read-only path; no D1 writes.
  const workflow=listing.tools.find(t=>
    /(^|[._-])workflow_validate$/.test(t.name)&&
    t.annotations?.readOnlyHint===true&&
    t.annotations?.destructiveHint!==true);
  if(!workflow) throw new Error('workflow_validate_readonly_tool_unavailable');
  console.log('WORKFLOW_VALIDATE_READONLY_TOOL_DISCOVERED',workflow.name);
  const definition={version:1,triggers:[{type:'manual'}],name:'Spec 1468 configuration diagnostic probe',steps:[{
    id:'probe',uses:'http.request',with:{url:'https://example.com',method:'POST',body:{
      configured:{secret:'FEISHU_WEBHOOK'},
      deliberately_missing:{secret:'SPEC_1468_MISSING_ACCEPTANCE'},
    }},
  }]};
  const result=await client.callTool({name:workflow.name,arguments:{definition:JSON.stringify(definition)}});
  if(result.isError) throw new Error('workflow_validate_readonly_tool_error');
  const text=result.content?.find(item=>item.type==='text')?.text;
  if(!text) throw new Error('workflow_validate_response_missing');
  const validated=JSON.parse(text);
  if(validated.valid!==true||!Array.isArray(validated.issues)||validated.issues.length!==0||
    !Array.isArray(validated.configuration_issues)||validated.configuration_issues.length!==1||
    validated.configuration_issues[0]?.step_id!=='probe'||
    validated.configuration_issues[0]?.configuration_name!=='SPEC_1468_MISSING_ACCEPTANCE'||
    validated.configuration_issues[0]?.configuration_type!=='secret'||
    validated.configuration_issues[0]?.expected_binding_name!=='SECRET_SPEC_1468_MISSING_ACCEPTANCE'||
    validated.configuration_issues[0]?.code!=='configuration_key_missing')
    throw new Error('workflow_validate_configuration_diagnostic_mismatch');
  console.log('WORKFLOW_VALIDATE_CONFIGURATION_DIAGNOSTICS_OK');
} catch(error) {
  // Intentionally do not print exception strings, HTTP bodies or headers.
  console.error('PORTAL_ACCEPTANCE_FAIL',error instanceof Error?error.name:'unknown','HTTP',lastHttpStatus);
  process.exitCode=1;
} finally {
  // Portal HTTP sessions can remain open after every read-only assertion passes.
  // Bound cleanup and terminate this one-shot CLI; no writes or remote jobs exist.
  const closed = await Promise.race([
    client.close().then(() => true, () => true),
    new Promise(resolve => setTimeout(() => resolve(false), 2000)),
  ]);
  if (!closed) console.warn('PORTAL_ACCEPTANCE_CLOSE_TIMEOUT');
  process.exit(process.exitCode ?? 0);
}
