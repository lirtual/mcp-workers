/**
 * Temporary #1340 Portal context optimization comparison from
 * the trusted GitHub Repository Secret source. Never log credentials, headers or tool data.
 */
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { scopedPublicMcpFetch, PRODUCTION_PORTAL_ENDPOINT } from '../src/mcp-public-fetch.ts';
import { toolSchemaDigest } from '../src/plan.ts';

// #1340 diagnostic: reuse the manual, trusted read-only probe. Remove this
// comparison after native context optimization is accepted or ruled out.
const probeName='raindrop_collection_list';
const approvedDigest='18bf8732bcbe6461f5e60cf73555b867f515e1e57693b23cda40d54282d34969';
const readonly=t=>t?.annotations?.readOnlyHint===true&&t.annotations?.destructiveHint!==true;
const cpuMs=mark=>{const d=process.cpuUsage(mark);return Math.round((d.user+d.system)/10)/100;};
const bytes=value=>Buffer.byteLength(JSON.stringify(value));
function exactDefinitions(value,name,depth=0){
  if(!value||typeof value!=='object'||depth>5)return [];
  if(value.name===name&&value.inputSchema&&typeof value.inputSchema==='object')return [value];
  return Object.values(value).flatMap(v=>exactDefinitions(v,name,depth+1));
}
async function probeMinimizedPortal(baseline, direct=false){
  const endpoint=PRODUCTION_PORTAL_ENDPOINT+'?optimize_context=minimize_tools';
  const client=new Client({name:'workflow-mcp-portal-acceptance',version:'0.1.0'});
  const counts={list:0,query:0,call:0};
  const fetchPinned=async(input,init)=>{
    const r=new Request(input,init);
    if(r.url!==endpoint||r.headers.has('cf-access-client-id')||r.headers.has('cf-access-client-secret'))throw new Error('probe_target_invalid');
    if(r.method==='POST'){
      const m=await r.clone().json();
      if(m.method==='tools/list')counts.list++;
      if(m.method==='tools/call'){
        if(m.params?.name==='portal_query_tools')counts.query++;else if(m.params?.name===probeName)counts.call++;else throw new Error('unexpected_tool');
      }
    }
    const request=new Request(r,{redirect:'manual'});
    request.headers.set('CF-Access-Client-Id',clientId);
    request.headers.set('CF-Access-Client-Secret',clientSecret);
    const response=await fetch(request);
    if(response.status>=300&&response.status<400)throw new Error('probe_redirect_denied');
    return response;
  };
  const transport=new StreamableHTTPClientTransport(new URL(endpoint),{fetch:fetchPinned});
  let phase='connect';
  try{
    await client.connect(transport);
    phase='list';
    let query;
    if(direct){
      // Native Portal metadata operation only, with the known minimal argument
      // contract confirmed by the first authenticated probe. The business tool
      // still requires its exact live definition and the pinned digest.
      query={name:'portal_query_tools',inputSchema:{type:'object',properties:{pattern:{type:'string'}},required:['pattern']}};
    }else{
      const mark=process.cpuUsage();
      const listing=await client.listTools();
      console.log('PORTAL_MINIMIZED_LIST',JSON.stringify({count:listing.tools.length,bytes:bytes(listing),cpu_ms:cpuMs(mark)}));
      const queries=listing.tools.filter(t=>t.name==='portal_query_tools');
      if(queries.length!==1||queries[0].inputSchema?.properties?.pattern?.type!=='string')throw new Error('probe_query_contract_unknown');
      query=queries[0];
    }
    phase='query';
    let mark=process.cpuUsage();
    const result=await client.callTool({name:'portal_query_tools',arguments:{pattern:'^'+probeName+'$'}},{toolDefinition:query});
    const queryCpu=cpuMs(mark);
    if(result.isError)throw new Error('probe_query_failed');
    let definitions=exactDefinitions(result.structuredContent,probeName);
    if(!definitions.length)definitions=result.content.flatMap(c=>{
      if(c.type!=='text')return [];
      try{return exactDefinitions(JSON.parse(c.text),probeName);}catch{return [];}
    });
    console.log(direct?'PORTAL_DIRECT_QUERY':'PORTAL_MINIMIZED_QUERY',JSON.stringify({bytes:bytes(result),cpu_ms:queryCpu,exact_matches:definitions.length,content_types:result.content.map(c=>c.type)}));
    if(definitions.length!==1||!readonly(definitions[0]))throw new Error('probe_readonly_definition_unverified');
    const tool=definitions[0];
    if(await toolSchemaDigest(tool.inputSchema,tool.outputSchema)!==await toolSchemaDigest(baseline.inputSchema,baseline.outputSchema))throw new Error('probe_schema_mismatch');
    phase='call';
    mark=process.cpuUsage();
    const call=await client.callTool({name:probeName,arguments:{}},{toolDefinition:tool});
    if(call.isError)throw new Error('probe_readonly_call_failed');
    if(direct&&(counts.list!==0||counts.query!==1||counts.call!==1))throw new Error('probe_unexpected_requests');
    console.log('PORTAL_PROBE_REQUEST_COUNTS',JSON.stringify(counts));
    console.log(direct?'PORTAL_DIRECT_READONLY_OK':'PORTAL_MINIMIZED_READONLY_OK',JSON.stringify({cpu_ms:cpuMs(mark)}));
  }catch{
    console.log(direct?'PORTAL_DIRECT_UNVERIFIED':'PORTAL_MINIMIZED_UNVERIFIED',phase);
    throw new Error('portal_context_probe_failed');
  }finally{
    await Promise.race([client.close().catch(()=>{}),new Promise(resolve=>setTimeout(resolve,2000))]);
  }
}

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
  const mark=process.cpuUsage();
  const listing=await client.listTools();
  const listCpu=cpuMs(mark);
  console.log('MCP_TOOLS_LIST_OK',listing.tools.length);
  console.log('PORTAL_FULL_LIST',JSON.stringify({count:listing.tools.length,bytes:bytes(listing),cpu_ms:listCpu}));
  const candidates=listing.tools.filter(t=>t.name===probeName&&readonly(t));
  if(candidates.length!==1)throw new Error('probe_baseline_tool_unavailable');
  if(await toolSchemaDigest(candidates[0].inputSchema,candidates[0].outputSchema)!==approvedDigest)throw new Error('probe_baseline_schema_changed');
  await probeMinimizedPortal(candidates[0],true);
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
