import {configuredStore,ConfigurationError,configurationScopeName,configurationEntryName,selectConfiguration,type ConfigurationEnv} from './configuration.ts';
import {z} from 'zod';

// HTTP Steps may reference more keys than GitHub Task's independent 32-key declaration limit.
const requestSchema=z.strictObject({project:configurationScopeName,environment:configurationScopeName,
 keys:z.array(z.strictObject({kind:z.enum(['variable','secret']),name:configurationEntryName})).min(1)
}).refine(x=>new Set(x.keys.map(k=>k.name)).size===x.keys.length);
export type ConfigurationReadRequest=z.infer<typeof requestSchema>;
export type ConfigurationReadResult={ok:true;values:Record<string,string>}|{ok:false;code:ConfigurationError['code']};

/** Only trusted bound consumers call this. Execution authorization belongs to the consumer. */
export async function readConfiguration(env:ConfigurationEnv,input:unknown):Promise<ConfigurationReadResult>{
 const parsed=requestSchema.safeParse(input);
 if(!parsed.success)return {ok:false,code:'configuration_invalid'};
 try{
  const {document}=await configuredStore(env).read();
  return {ok:true,values:selectConfiguration(document,parsed.data,parsed.data.keys)};
 }catch(error){
  return {ok:false,code:error instanceof ConfigurationError?error.code:'configuration_storage_unavailable'};
 }
}
