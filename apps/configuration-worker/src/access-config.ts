// Keep this predicate dependency-free so disabled /mcp requests do not load jose or the MCP server.
export type ConfigurationAccessEnv={
 CONFIGURATION_ACCESS_ISSUER?:string;
 CONFIGURATION_ACCESS_AUD?:string;
 CONFIGURATION_GATEWAY_CLIENT_ID?:string;
};
export function accessConfigured(env:ConfigurationAccessEnv):boolean{
 return !!(env.CONFIGURATION_ACCESS_ISSUER&&
  /^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/.test(env.CONFIGURATION_ACCESS_ISSUER)&&
  env.CONFIGURATION_ACCESS_AUD?.trim()&&env.CONFIGURATION_GATEWAY_CLIENT_ID?.trim());
}
