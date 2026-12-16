// Local-only caller. The production provider is used unchanged.
import {ConfigurationStore,type ConfigurationEnv} from '../../src/configuration.ts';
import type {ConfigurationReadRequest} from '../../src/read.ts';
type Env=ConfigurationEnv&{
 CONFIGURATION:{read(input:ConfigurationReadRequest):Promise<unknown>};
 CONFIGURATION_HTTP:{fetch(input:Request):Promise<Response>};
};
export default {async fetch(request:Request,env:Env){
 const path=new URL(request.url).pathname;
 if(path==='/seed'){
  const store=new ConfigurationStore(env.CONFIGURATION_BUCKET!,env.CONFIGURATION_AGE_IDENTITY!,env.CONFIGURATION_RECOVERY_RECIPIENT!);
  const {etag}=await store.initialize();
  await store.save({schema:1,projects:[{name:'fixture',environments:[{name:'local',variables:{REGION:'test',region:'lower',['__proto__']:'literal'},secrets:{KEY:'synthetic',apiKey:'lower-secret',OTHER:'unselected'}}]}]},etag);
  return Response.json({ok:true});
 }
 if(path==='/health'){
  const response=await env.CONFIGURATION_HTTP.fetch(new Request('https://config.lirtual.dpdns.org/health'));
  return Response.json({ok:response.ok,status:response.status,body:await response.json()});
 }
 return Response.json(await env.CONFIGURATION.read(await request.json() as ConfigurationReadRequest));
}} satisfies ExportedHandler<Env>;
