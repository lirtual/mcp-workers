import {z} from 'zod';
import {configuredStore,ConfigurationError,configurationInventory,configurationScopeName as scopeName,configurationEntryName as entryName,type ConfigurationDocument} from './configuration.ts';
import type {ConfigurationEnv} from './configuration.ts';

const entryKind=z.enum(['variable','secret']);
const scope={project:scopeName,environment:scopeName};
const entry=z.strictObject({kind:entryKind,name:entryName,value:z.string()}).refine(e=>e.kind==='variable'||e.value.length>0);
const change=z.discriminatedUnion('operation',[
 z.strictObject({operation:z.literal('create_project'),project:scopeName}),
 z.strictObject({operation:z.literal('rename_project'),project:scopeName,name:scopeName}),
 z.strictObject({operation:z.literal('remove_project'),project:scopeName}),
 z.strictObject({operation:z.literal('create_environment'),...scope}),
 z.strictObject({operation:z.literal('rename_environment'),...scope,name:scopeName}),
 z.strictObject({operation:z.literal('remove_environment'),...scope}),
 z.strictObject({operation:z.literal('set_entry'),...scope,entry,mode:z.enum(['create','replace'])}),
 z.strictObject({operation:z.literal('remove_entry'),...scope,kind:entryKind,name:entryName}),
 z.strictObject({operation:z.literal('import_entries'),...scope,entries:z.array(entry).min(1)}),
]);
type Change=z.infer<typeof change>;
const mutation=z.strictObject({etag:z.string().min(1).max(128).nullable(),change});
const empty=z.strictObject({});
const err=(code:ConstructorParameters<typeof ConfigurationError>[0]):never=>{throw new ConfigurationError(code);};

export function applyChange(document:ConfigurationDocument,operation:Change,strictImportMode?:'create'|'replace'):ConfigurationDocument{
 const projects=document.projects;
 if(operation.operation==='create_project'){
  if(projects.some(p=>p.name===operation.project))return err('configuration_name_conflict');
  projects.push({name:operation.project,environments:[]});return document;
 }
 const project=projects.find(p=>p.name===operation.project);
 if(!project)return err('configuration_scope_missing');
 if(operation.operation==='remove_project'){
  document.projects=projects.filter(p=>p!==project);return document;
 }
 if(operation.operation==='rename_project'){
  if(projects.some(p=>p!==project&&p.name===operation.name))return err('configuration_name_conflict');
  project.name=operation.name;return document;
 }
 if(operation.operation==='create_environment'){
  if(project.environments.some(e=>e.name===operation.environment))return err('configuration_name_conflict');
  project.environments.push({name:operation.environment,variables:{},secrets:{}});return document;
 }
 const environment=project.environments.find(e=>e.name===operation.environment);
 if(!environment)return err('configuration_scope_missing');
 if(operation.operation==='remove_environment'){
  project.environments=project.environments.filter(e=>e!==environment);return document;
 }
 if(operation.operation==='rename_environment'){
  if(project.environments.some(e=>e!==environment&&e.name===operation.name))return err('configuration_name_conflict');
  environment.name=operation.name;return document;
 }
 const values=(kind:'variable'|'secret')=>kind==='secret'?environment.secrets:environment.variables;
 if(operation.operation==='remove_entry'){
  if(!Object.hasOwn(values(operation.kind),operation.name))return err('configuration_key_missing');
  delete values(operation.kind)[operation.name];return document;
 }
 if(operation.operation==='set_entry'){
  const exists=Object.hasOwn(values(operation.entry.kind),operation.entry.name);
  if(operation.mode==='create'&&exists)return err('configuration_name_conflict');
  if(operation.mode==='replace'&&!exists)return err('configuration_key_missing');
 }
 const updates=operation.operation==='set_entry'?[operation.entry]:operation.entries;
 if(new Set(updates.map(e=>e.name)).size!==updates.length)return err('configuration_name_conflict');
 // Validate the entire batch before applying any changes. Web import keeps
 // its existing upsert behavior; MCP import explicitly selects one mode.
 for(const item of updates){
  if(Object.hasOwn(values(item.kind==='secret'?'variable':'secret'),item.name))
   return err('configuration_name_conflict');
  if(strictImportMode){
   const exists=Object.hasOwn(values(item.kind),item.name);
   if(strictImportMode==='create'&&exists)return err('configuration_name_conflict');
   if(strictImportMode==='replace'&&!exists)return err('configuration_key_missing');
  }
 }
 for(const item of updates)Object.defineProperty(values(item.kind),item.name,{value:item.value,writable:true,enumerable:true,configurable:true});
 return document;
}
export async function mutateConfiguration(input:unknown,env:ConfigurationEnv){
 const parsed=mutation.safeParse(input);
 if(!parsed.success)return err('configuration_invalid');
 return configuredStore(env).modify(parsed.data.etag,doc=>applyChange(doc,parsed.data.change));
}
const headers={'cache-control':'no-store','referrer-policy':'no-referrer','x-content-type-options':'nosniff'};
function failure(status:number,error:string){return Response.json({error},{status,headers});}

/** Called only after the existing same-origin Clerk Owner authorization. */
export async function handleConfigurationAdmin(path:string,input:unknown,env:ConfigurationEnv):Promise<Response>{
 try{
  const store=configuredStore(env);
  if(path==='/owner-api/configuration/inventory'){
   if(!empty.safeParse(input).success)return failure(400,'configuration_invalid');
   try{
    const snapshot=await store.read();
    return Response.json({state:'ready',etag:snapshot.etag,...configurationInventory(snapshot.document)},{headers});
   }catch(error){
    if(error instanceof ConfigurationError&&error.code==='configuration_missing')
     return Response.json({state:'uninitialized',etag:null,projects:[]},{headers});
    throw error;
   }
  }
  if(path==='/owner-api/configuration/initialize'){
   if(!empty.safeParse(input).success)return failure(400,'configuration_invalid');
   return Response.json(await store.initialize(),{headers});
  }
  if(path==='/owner-api/configuration/mutate'){
   return Response.json(await mutateConfiguration(input,env),{headers});
  }
  if(path==='/owner-api/configuration/export'){
   if(!empty.safeParse(input).success)return failure(400,'configuration_invalid');
   const ciphertext=await store.exportEncrypted();
   return new Response(ciphertext as Uint8Array<ArrayBuffer>,{headers:{...headers,'content-type':'application/octet-stream',
    'content-disposition':'attachment; filename="configuration.age"'}});
  }
  return failure(404,'not_found');
 }catch(error){
  if(error instanceof ConfigurationError){
   const status=error.code==='configuration_conflict'||error.code==='configuration_name_conflict'||error.code==='configuration_lost'||error.code==='configuration_not_initialized'?409:
    ['configuration_missing','configuration_key_missing','configuration_scope_missing'].includes(error.code)?404:
    error.code==='configuration_invalid'?400:503;
   return failure(status,error.code);
  }
  return failure(503,'configuration_storage_unavailable');
 }
}
