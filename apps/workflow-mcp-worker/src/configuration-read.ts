import type {Env} from './store.ts';
import {ConfigurationError,type ConfigurationScope,type ConfigurationKey} from '../../configuration-worker/src/contract.ts';

/** The consumer has already authorized this fixed scope and key selection. */
export async function readSelectedConfiguration(env:Env,scope:ConfigurationScope,keys:ConfigurationKey[]):Promise<Record<string,string>>{
 if(!env.CONFIGURATION)throw new ConfigurationError('configuration_storage_unavailable');
 let result:Awaited<ReturnType<NonNullable<Env['CONFIGURATION']>['read']>>;
 try{result=await env.CONFIGURATION.read({project:scope.project,environment:scope.environment,keys});}
 catch{throw new ConfigurationError('configuration_storage_unavailable');}
 if(!result||typeof result!=='object'||typeof result.ok!=='boolean')throw new ConfigurationError('configuration_storage_unavailable');
 if(!result.ok)throw new ConfigurationError(result.code);
 const expected=new Set(keys.map(k=>k.name));
 if(!result.values||typeof result.values!=='object'||Array.isArray(result.values)||Object.keys(result.values).length!==expected.size||
    [...expected].some(name=>!Object.hasOwn(result.values,name)||typeof result.values[name]!=='string'))
  throw new ConfigurationError('configuration_storage_unavailable');
 return result.values;
}
