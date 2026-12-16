import {accessConfigured,type ConfigurationAccessEnv} from './access-config.ts';
import type {ClerkOwnerConfig} from '@mcp-workers/portal-auth/clerk-owner';
import type {ConfigurationEnv} from './configuration.ts';

export const CONFIGURATION_ORIGIN='https://config.lirtual.dpdns.org';
export type Env=ConfigurationEnv&ClerkOwnerConfig&ConfigurationAccessEnv;
const headers={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff','x-frame-options':'DENY'};
const failure=(status:number,error:string)=>Response.json({error},{status,headers});
async function boundedBody(request:Request):Promise<unknown>{
 if(request.headers.get('content-type')?.split(';',1)[0]?.trim().toLowerCase()!=='application/json')return null;
 try{
  const reader=request.body?.getReader();
  if(!reader)return null;
  const chunks:Uint8Array[]=[];let size=0;
  for(;;){
   const {done,value}=await reader.read();
   if(done)break;
   size+=value.byteLength;
   if(size>256*1024){await reader.cancel();return null;}
   chunks.push(value);
  }
  const bytes=new Uint8Array(size);let offset=0;
  for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
  return JSON.parse(new TextDecoder().decode(bytes));
 }catch{return null;}
}
export async function handleConfigurationRequest(request:Request,env:Env):Promise<Response>{
 const url=new URL(request.url);
 if(url.origin!==CONFIGURATION_ORIGIN)return failure(404,'not_found');
 if(request.method==='GET'&&url.pathname==='/health')return Response.json({status:'healthy'},{headers});
 if(request.method==='GET'&&url.pathname==='/'){
  const [{CLERK_ACCOUNT_PORTAL,CLERK_CONNECT_SOURCES,CLERK_FRAME_SOURCES,CLERK_SCRIPT_SOURCES,CLERK_WORKER_SOURCES},{configurationPage}]=await Promise.all([
   import('@mcp-workers/portal-auth/clerk-public'),
   import('./configuration-page.ts'),
  ]);
  const nonce=crypto.randomUUID().replaceAll('-','');
  const signIn=CLERK_ACCOUNT_PORTAL+'/sign-in?redirect_url='+encodeURIComponent(CONFIGURATION_ORIGIN+'/');
  const csp=["default-src 'none'","base-uri 'none'","object-src 'none'","frame-ancestors 'none'","form-action 'self'",
    "script-src 'self' 'nonce-"+nonce+"' "+CLERK_SCRIPT_SOURCES,"connect-src 'self' "+CLERK_CONNECT_SOURCES,
    "style-src 'self' 'nonce-"+nonce+"'","img-src 'self' data:","font-src 'self'",
    "frame-src "+CLERK_FRAME_SOURCES,"worker-src "+CLERK_WORKER_SOURCES].join('; ');
  return new Response(configurationPage(nonce,signIn),{headers:{...headers,'content-type':'text/html; charset=utf-8','content-security-policy':csp}});
 }
 if(url.pathname==='/mcp'){
  // Disabled or unauthenticated MCP requests must not load Clerk, jose or the MCP server.
  if(!accessConfigured(env))return failure(503,'configuration_auth_unavailable');
  const {verifyConfigurationAccess}=await import('./access.ts');
  if(!await verifyConfigurationAccess(request,env))return failure(403,'unauthorized');
  const {configurationMcpFetchAfterVerifiedAccess}=await import('./mcp.ts');
  return configurationMcpFetchAfterVerifiedAccess(request,env);
 }
 if(!url.pathname.startsWith('/owner-api/configuration/'))return failure(404,'not_found');
 if(request.method!=='POST')return failure(405,'method_not_allowed');
 if(request.headers.get('origin')!==CONFIGURATION_ORIGIN)return failure(403,'invalid_origin');
 const {verifyClerkOwner}=await import('@mcp-workers/portal-auth/clerk-owner');
 if(!await verifyClerkOwner(request,env,CONFIGURATION_ORIGIN))return failure(401,'unauthorized');
 const body=await boundedBody(request);
 if(!body||typeof body!=='object'||Array.isArray(body))return failure(400,'bad_request');
 const {handleConfigurationAdmin}=await import('./configuration-admin.ts');
 return handleConfigurationAdmin(url.pathname,body,env);
}
