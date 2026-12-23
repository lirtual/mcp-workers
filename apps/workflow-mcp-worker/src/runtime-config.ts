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

type RuntimeConfigProblem={code:RuntimeConfigError['code'];name?:string;kind?:'variable'|'secret'};
function inspectRuntimeConfig(env:object,selection:RuntimeConfigSelection):{
 values:Record<string,string>;problems:RuntimeConfigProblem[];
}{
 const {variables,secrets}=selection;
 const names=[...variables,...secrets];
 if(!names.every(name=>runtimeConfigName.test(name)))
  return {values:{},problems:[{code:'configuration_invalid'}]};
 const duplicated=new Set(names.filter((name,index)=>names.indexOf(name)!==index));
 const bindings=env as Record<string,unknown>;
 const entries:[string,string][]=[];
 const problems:RuntimeConfigProblem[]=[];
 for(const [prefix,selected] of [['VAR_',variables],['SECRET_',secrets]] as const){
  for(const name of selected){
   if(duplicated.has(name)||Object.hasOwn(bindings,'VAR_'+name)&&Object.hasOwn(bindings,'SECRET_'+name)){
    if(!problems.some(problem=>problem.code==='configuration_name_conflict'&&problem.name===name))
     problems.push({code:'configuration_name_conflict',name});
    continue;
   }
   const binding=prefix+name;
   const value=Object.hasOwn(bindings,binding)?bindings[binding]:undefined;
   if(typeof value!=='string'||(prefix==='SECRET_'&&value.length===0))
    problems.push({code:'configuration_key_missing',name,kind:prefix==='VAR_'?'variable':'secret'});
   else entries.push([name,value]);
  }
 }
 return {values:Object.fromEntries(entries),problems};
}

/** Safe, value-free diagnostics for every invalid selected binding. */
export function runtimeConfigProblems(env:object,selection:RuntimeConfigSelection):RuntimeConfigProblem[]{
 return inspectRuntimeConfig(env,selection).problems;
}

/** The caller authorizes the selection; only dedicated business bindings are readable. */
export function readRuntimeConfig(env:object,selection:RuntimeConfigSelection):Record<string,string>{
 const inspected=inspectRuntimeConfig(env,selection);
 const problem=inspected.problems[0];
 if(problem)throw new RuntimeConfigError(problem.code);
 return inspected.values;
}
