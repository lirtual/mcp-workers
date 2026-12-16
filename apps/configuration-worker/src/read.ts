import {configuredStore,selectConfiguration,type ConfigurationEnv} from './configuration.ts';
import {ConfigurationError,requestSchema,type ConfigurationReadResult} from './contract.ts';
export type {ConfigurationReadRequest,ConfigurationReadResult} from './contract.ts';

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
