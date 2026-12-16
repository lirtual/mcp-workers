import {z} from 'zod';

export const runtimeConfigName=/^[A-Z][A-Z0-9_]{0,79}$/;
export const taskConfigurationSchema=z.strictObject({
 variables:z.array(z.string().regex(runtimeConfigName)).max(32),
 secrets:z.array(z.string().regex(runtimeConfigName)).max(32),
}).refine(({variables,secrets})=>{
 const names=[...variables,...secrets];
 return names.length>0&&names.length<=32&&new Set(names).size===names.length;
});
export type TaskConfiguration=z.infer<typeof taskConfigurationSchema>;
export type RuntimeConfigSelection={variables:string[];secrets:string[]};
export class RuntimeConfigError extends Error {
 readonly code:'configuration_invalid'|'configuration_key_missing'|'configuration_name_conflict';
 constructor(code:RuntimeConfigError['code']){
  super(code);this.code=code;this.name='RuntimeConfigError';
 }
}

/** The caller authorizes the selection; only dedicated business bindings are readable. */
export function readRuntimeConfig(env:object,selection:RuntimeConfigSelection):Record<string,string>{
 const {variables,secrets}=selection;
 const names=[...variables,...secrets];
 if(!names.every(name=>runtimeConfigName.test(name)))
  throw new RuntimeConfigError('configuration_invalid');
 if(new Set(names).size!==names.length)
  throw new RuntimeConfigError('configuration_name_conflict');
 const bindings=env as Record<string,unknown>;
 const entries:[string,string][]=[];
 for(const [prefix,selected] of [['VAR_',variables],['SECRET_',secrets]] as const){
  for(const name of selected){
   if(Object.hasOwn(bindings,'VAR_'+name)&&Object.hasOwn(bindings,'SECRET_'+name))
    throw new RuntimeConfigError('configuration_name_conflict');
   const binding=prefix+name;
   const value=Object.hasOwn(bindings,binding)?bindings[binding]:undefined;
   if(typeof value!=='string'||(prefix==='SECRET_'&&value.length===0))
    throw new RuntimeConfigError('configuration_key_missing');
   entries.push([name,value]);
  }
 }
 return Object.fromEntries(entries);
}
