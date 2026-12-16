import {PRODUCTION_PORTAL_ENDPOINT,scopedPublicMcpFetch} from './mcp-public-fetch.ts';
import {isWorkflowPortalToolAllowed} from './portal-tool-policy.ts';
import {Client,StreamableHTTPClientTransport} from '@modelcontextprotocol/client';
import {toolSchemaDigest} from './plan.ts';
import {REVIEWED_DISPATCH_TOOL,REVIEWED_WRITE_TOOLS,reviewedWriteTool} from './mcp-write-contract.ts';
import type {Env} from './store.ts';

type PortalConfig=Pick<Env,'WORKFLOW_MCP_PORTAL_ENDPOINT'|'WORKFLOW_MCP_PORTAL_CLIENT_ID'|'WORKFLOW_MCP_PORTAL_CLIENT_SECRET'>;
type PortalTool={
 name:string;inputSchema:unknown;outputSchema?:unknown;
 annotations?:{readOnlyHint?:boolean;destructiveHint?:boolean;idempotentHint?:boolean};
};
type PortalToolContract={
 tool:string;endpoint:string;scope:'read'|'write';input_schema:unknown;
 output_schema?:unknown;schema_digest:string;arguments:Record<string,unknown>;
 availability:'discovered_not_executed';
};
type PortalDiscovery={availability:'verified_contract'|'unavailable'|'not_authorized';
 tools:PortalToolContract[];write_tools?:PortalToolContract[];reason?:string};

/** Read the actual restricted Portal catalog with the same credential/URL
 * boundary as runtime. Never call a tool during discovery, never leak errors.
 */
export async function reviewedPortalReadTools(tools:PortalTool[]):Promise<PortalToolContract[]>{
 const found:PortalToolContract[]=[];
 for(const tool of tools){
  if(tools.filter(x=>x.name===tool.name).length!==1||
     !/^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,127}$/.test(tool.name)||
     !isWorkflowPortalToolAllowed(PRODUCTION_PORTAL_ENDPOINT,tool.name)||
     tool.annotations?.readOnlyHint!==true||tool.annotations?.destructiveHint===true)continue;
  try{found.push({tool:tool.name,endpoint:PRODUCTION_PORTAL_ENDPOINT,scope:'read',
   input_schema:tool.inputSchema,...(tool.outputSchema?{output_schema:tool.outputSchema}:{}),
   schema_digest:await toolSchemaDigest(tool.inputSchema,tool.outputSchema),arguments:{},
   availability:'discovered_not_executed'});}catch{}
 }
 return found;
}

export async function reviewedPortalWriteTools(tools:PortalTool[]):Promise<PortalToolContract[]>{
  const found:PortalToolContract[]=[];
  for(const name of REVIEWED_WRITE_TOOLS){
    if(!isWorkflowPortalToolAllowed(PRODUCTION_PORTAL_ENDPOINT,name)||
       tools.filter(x=>x.name===name).length!==1)continue;
    const tool=tools.find(x=>x.name===name)!;
    if(!reviewedWriteTool(tool))continue;
    try{
      found.push({tool:name,endpoint:PRODUCTION_PORTAL_ENDPOINT,scope:'write',
        input_schema:tool.inputSchema,
        ...(tool.outputSchema?{output_schema:tool.outputSchema}:{}),
        schema_digest:await toolSchemaDigest(tool.inputSchema,tool.outputSchema),
        arguments:{repo:'owner/repo',workflow:'example.yml',ref:'main',inputs:{}},
        availability:'discovered_not_executed'});
    }catch{ /* Fail closed for this exact reviewed tool's schema. */ }
  }
  return found;
}

export async function discoverPortalTools(env:PortalConfig):Promise<PortalDiscovery>{
 if(env.WORKFLOW_MCP_PORTAL_ENDPOINT!==PRODUCTION_PORTAL_ENDPOINT ||
    !env.WORKFLOW_MCP_PORTAL_CLIENT_ID||!env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET)
   return {availability:'unavailable',tools:[],reason:'portal_not_configured'};
 const client=new Client({name:'workflow-mcp-action-discovery',version:'0.1.0'});
 let authDenied=false;
 const trackedFetch:typeof fetch=async(input,init)=>{
   const result=await fetch(input,init);
   if([401,403].includes(result.status)||result.status>=300&&result.status<400)
     authDenied=true;
   return result;
 };
 const transport=new StreamableHTTPClientTransport(new URL(PRODUCTION_PORTAL_ENDPOINT),{
   fetch:scopedPublicMcpFetch(PRODUCTION_PORTAL_ENDPOINT,trackedFetch,{
     clientId:env.WORKFLOW_MCP_PORTAL_CLIENT_ID,clientSecret:env.WORKFLOW_MCP_PORTAL_CLIENT_SECRET,
   },PRODUCTION_PORTAL_ENDPOINT),
 });
 try{
   await client.connect(transport);
   const result=await client.listTools();
   const [tools,write_tools]=await Promise.all([reviewedPortalReadTools(result.tools),reviewedPortalWriteTools(result.tools)]);
   return {availability:tools.length||write_tools.length?'verified_contract':'not_authorized',
     tools,write_tools,
     ...(!tools.length&&!write_tools.length?{reason:'portal_tool_not_present_or_schema_changed'}:{})};
 }catch{
   return {availability:authDenied?'not_authorized':'unavailable',
     tools:[],reason:authDenied?'portal_access_denied':'portal_unreachable'};
 }finally{
   await client.close().catch(()=>{});
 }
}
