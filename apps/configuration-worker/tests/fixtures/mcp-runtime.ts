import {configurationMcpFetch} from '../../src/mcp.ts';
import {configuredStore} from '../../src/configuration.ts';

// Local-only Workerd fixture: authentication signature is separately tested
// with synthetic JWTs. Never wire this verifier into production.
const ACCESS={
 CONFIGURATION_ACCESS_ISSUER:'https://synthetic.cloudflareaccess.com',
 CONFIGURATION_ACCESS_AUD:'a'.repeat(64),
 CONFIGURATION_GATEWAY_CLIENT_ID:'synthetic-gateway.access',
};
export default {
 async fetch(request:Request,env:Record<string,unknown>){
  const path=new URL(request.url).pathname;
  if(path==='/mcp')return configurationMcpFetch(request,{...env,...ACCESS} as any,async()=>true);
  if(path==='/mcp-unauthorized')return configurationMcpFetch(request,{...env,...ACCESS} as any);
  if(path==='/probe'){
   try{
    const {etag,document}=await configuredStore(env as any).read();
    const scoped=document.projects.find(p=>p.name==='workflow-files')?.environments.find(e=>e.name==='Production');
    const secret=scoped?.secrets.SYNTHETIC_KEY;
    let secretDigest:string|null=null;
    if(secret!==undefined){
     const hash=new Uint8Array(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(secret)));
     secretDigest=Array.from(hash,x=>x.toString(16).padStart(2,'0')).join('');
    }
    return Response.json({etag,variable:scoped?.variables.R2_ENDPOINT??null,secretDigest});
   }catch{return Response.json({error:'uninitialized'},{status:404});}
  }
  return new Response(null,{status:404});
 },
};
