import { CLERK_ACCOUNT_PORTAL, CLERK_BROWSER_SDK, CLERK_CONNECT_SOURCES,
  CLERK_FRAME_SOURCES, CLERK_PUBLISHABLE_KEY, CLERK_SCRIPT_SOURCES,
  CLERK_WORKER_SOURCES } from '@mcp-workers/portal-auth/clerk-public';
import {portalHtml,portalAssets} from '../.build/portal-assets.ts';

export const WORKFLOW_OWNER_ORIGIN='https://workflow.lirtual.dpdns.org';
const headers={
  'cache-control':'no-store','referrer-policy':'no-referrer',
  'x-content-type-options':'nosniff','x-frame-options':'DENY',
};
export const isPortalAssetPath=(path:string)=>path.startsWith('/assets/')||path==='/favicon.ico';

export function ownerPortalResponse(request:Request):Response{
  const url=new URL(request.url);
  if(url.origin!==WORKFLOW_OWNER_ORIGIN)return new Response(null,{status:404,headers});
  if(request.method!=='GET'&&request.method!=='HEAD')return new Response(null,{status:405,headers});
  if(url.pathname==='/favicon.ico')return new Response(null,{status:204,headers});
  if(url.pathname==='/'){
    const nonce=crypto.randomUUID().replaceAll('-','');
    const config=JSON.stringify({sdk:CLERK_BROWSER_SDK,key:CLERK_PUBLISHABLE_KEY,
      signIn:CLERK_ACCOUNT_PORTAL+'/sign-in?redirect_url='+encodeURIComponent(WORKFLOW_OWNER_ORIGIN+'/'),
      api:'/owner-api',nonce}).replace(/</g,'\\u003c');
    const csp=["default-src 'none'","base-uri 'none'","object-src 'none'","frame-ancestors 'none'","form-action 'self'",
      "script-src 'self' 'nonce-"+nonce+"' "+CLERK_SCRIPT_SOURCES,
      "connect-src 'self' "+CLERK_CONNECT_SOURCES,"style-src 'self' 'nonce-"+nonce+"'",
      "img-src 'self' data:","font-src 'self'","frame-src "+CLERK_FRAME_SOURCES,"worker-src "+CLERK_WORKER_SOURCES].join('; ');
    // Bootstrap is inserted before the module/link tags. Failed versioned assets leave an
    // explicit reload link, never an automatic refresh or business request replay.
    const bootstrap='<script type="application/json" id="owner-config" nonce="'+nonce+'">'+config+'</script>'+
      '<script nonce="'+nonce+'">window.addEventListener("error",e=>{const t=e.target;if(t instanceof HTMLElement&&(t.tagName==="LINK"||t.tagName==="SCRIPT")&&(t.getAttribute("href")||t.getAttribute("src")||"").startsWith("/assets/")){document.documentElement.dataset.portalAssetsFailed="true";const show=()=>{document.getElementById("root").hidden=true;document.getElementById("portal-assets-error").hidden=false;};if(document.readyState==="loading")document.addEventListener("DOMContentLoaded",show,{once:true});else show();}},true);</script>';
    const html=portalHtml.replace('<head>','<head>'+bootstrap);
    return new Response(request.method==='HEAD'?null:html,{headers:{...headers,'content-type':'text/html; charset=utf-8','content-security-policy':csp}});
  }
  const asset=Object.hasOwn(portalAssets,url.pathname)?portalAssets[url.pathname]:undefined;
  if(!asset)return new Response('Portal resource not found. Reload the page.',{status:404,headers});
  const body=request.method==='HEAD'?null:asset.binary?Uint8Array.from(atob(asset.body),c=>c.charCodeAt(0)):asset.body;
  return new Response(body,{headers:{...headers,'content-type':asset.type,'cache-control':'public, max-age=31536000, immutable'}});
}
