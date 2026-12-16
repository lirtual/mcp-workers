import {createRemoteJWKSet,jwtVerify,type JWTVerifyGetKey} from 'jose';

// The public Access app audience and existing Gateway service Client ID are
// deployment settings, not new credentials. Access must protect /mcp with a
// Service Auth policy allowing ONLY that exact Gateway service identity.
// A normal Workflow service token or upstream MCP bearer cannot authenticate.
export type ConfigurationAccessEnv={
 CONFIGURATION_ACCESS_ISSUER?:string;
 CONFIGURATION_ACCESS_AUD?:string;
 CONFIGURATION_GATEWAY_CLIENT_ID?:string;
};
const keySets=new Map<string,JWTVerifyGetKey>();
function signingKeys(issuer:string):JWTVerifyGetKey{
 let keys=keySets.get(issuer);
 if(!keys){keys=createRemoteJWKSet(new URL(issuer+'/cdn-cgi/access/certs'));keySets.set(issuer,keys);}
 return keys;
}
export function accessConfigured(env:ConfigurationAccessEnv):boolean{
 return !!(env.CONFIGURATION_ACCESS_ISSUER&&
  /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.CONFIGURATION_ACCESS_ISSUER)&&
  env.CONFIGURATION_ACCESS_AUD?.trim()&&env.CONFIGURATION_GATEWAY_CLIENT_ID?.trim());
}
export async function verifyConfigurationAccess(request:Request,env:ConfigurationAccessEnv,keys?:JWTVerifyGetKey):Promise<boolean>{
 if(!accessConfigured(env))return false;
 const token=request.headers.get('cf-access-jwt-assertion');
 if(!token||token.length>8192)return false;
 try{
  const {payload}=await jwtVerify(token,keys??signingKeys(env.CONFIGURATION_ACCESS_ISSUER!),{
   issuer:env.CONFIGURATION_ACCESS_ISSUER!,audience:env.CONFIGURATION_ACCESS_AUD!,
   algorithms:['RS256'],requiredClaims:['exp','iat','iss','aud'],
  });
  return payload.type==='app'&&payload.sub===''&&
   payload.common_name===env.CONFIGURATION_GATEWAY_CLIENT_ID;
 }catch{return false;}
}
