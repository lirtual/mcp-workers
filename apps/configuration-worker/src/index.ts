import {WorkerEntrypoint} from 'cloudflare:workers';
import {handleConfigurationRequest,type Env} from './owner.ts';
import {readConfiguration,type ConfigurationReadRequest} from './read.ts';

export class ConfigurationEntrypoint extends WorkerEntrypoint<Env>{
 read(input:ConfigurationReadRequest){return readConfiguration(this.env,input);}
}
export default {fetch:handleConfigurationRequest} satisfies ExportedHandler<Env>;
