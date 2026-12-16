// Local-only caller. The production provider is used unchanged.
import {ConfigurationStore,type ConfigurationEnv} from '../../src/configuration.ts';
import type {ConfigurationReadRequest,ConfigurationReadResult} from '../../src/read.ts';
type Env=ConfigurationEnv&{CONFIGURATION:{read(input:ConfigurationReadRequest):Promise<ConfigurationReadResult>}};
export default {async fetch(request:Request,env:Env){
 const path=new URL(request.url).pathname;
 if(path==='/seed'){
  const store=new ConfigurationStore(env.CONFIGURATION_BUCKET!,env.CONFIGURATION_AGE_IDENTITY!,env.CONFIGURATION_RECOVERY_RECIPIENT!);
  const {etag}=await store.initialize();
  await store.save({schema:1,projects:[{name:'fixture',environments:[{name:'local',variables:{REGION:'test'},secrets:{KEY:'synthetic',OTHER:'unselected'}}]}]},etag);
  return Response.json({ok:true});
 }
 return Response.json(await env.CONFIGURATION.read(await request.json() as ConfigurationReadRequest));
}} satisfies ExportedHandler<Env>;
