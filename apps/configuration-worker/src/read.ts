import {configuredStore,ConfigurationError,configurationScopeName,configurationEntryName,selectConfiguration,type ConfigurationEnv} from './configuration.ts';
import {z} from 'zod';

// HTTP Steps may reference more keys than GitHub Task's independent 32-key declaration limit.
const requestSchema=z.strictObject({project:configurationScopeName,environment:configurationScopeName,
 keys:z.array(z.strictObject({kind:z.enum(['variable','secret']),name:configurationEntryName}))
}).refine(x=>new Set(x.keys.map(k=>k.kind+':'+k.name)).size===x.keys.length);
export type ConfigurationReadRequest=z.infer<typeof requestSchema>;
export type ConfigurationReadResult={ok:true;values:Record<string,string>}|{ok:false;code:ConfigurationError['code']};

/** Only trusted bound consumers call this. Execution authorization belongs to the consumer. */
export async function readConfiguration(env:ConfigurationEnv,input:unknown):Promise<ConfigurationReadResult>{
 const parsed=requestSchema.safeParse(input);
 if(!parsed.success)return {ok:false,code:'configuration_invalid'};
 try{
  const {document}=await configuredStore(env).read();
  // Preserve a scope-only HTTP Step's existing storage-availability check.
  return {ok:true,values:parsed.data.keys.length?selectConfiguration(document,parsed.data,parsed.data.keys):{}};
 }catch(error){
  return {ok:false,code:error instanceof ConfigurationError?error.code:'configuration_storage_unavailable'};
 }
}
