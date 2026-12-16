import {WorkerEntrypoint} from 'cloudflare:workers';
import type {Env} from './owner.ts';
import {readConfiguration,type ConfigurationReadRequest} from './read.ts';

export class ConfigurationEntrypoint extends WorkerEntrypoint<Env>{
 read(input:ConfigurationReadRequest){return readConfiguration(this.env,input);}
}

// Keep the Owner HTTP dependency graph out of internal RPC startup.
export default {
 async fetch(request:Request,env:Env){
  const {handleConfigurationRequest}=await import('./owner.ts');
  return handleConfigurationRequest(request,env);
 },
} satisfies ExportedHandler<Env>;
