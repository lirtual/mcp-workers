import {createMcpHandler,McpServer} from '@modelcontextprotocol/server';
import {z} from 'zod';
import {configurationEntryName,configurationScopeName,configuredStore,configurationInventory,ConfigurationError,MAX_DOCUMENT_BYTES,type ConfigurationEnv} from './configuration.ts';
import {mutateConfiguration} from './configuration-admin.ts';
import {encryptedImportInput,importEncryptedEntries} from './import-encrypted.ts';
import {accessConfigured,verifyConfigurationAccess,type ConfigurationAccessEnv} from './access.ts';

type Env=ConfigurationEnv&ConfigurationAccessEnv;
const scope={project:configurationScopeName,environment:configurationScopeName};
const inventoryInput=z.strictObject({
 scope:z.strictObject(scope).optional(),
 view:z.enum(['revision','names']).optional(),
 variable:configurationEntryName.optional(),
}).refine(input=>input.variable===undefined||!!input.scope&&input.view===undefined);
const entryKind=z.enum(['variable','secret']);
const agentChanges=z.discriminatedUnion('operation',[
 z.strictObject({operation:z.literal('create_project'),project:configurationScopeName}),
 z.strictObject({operation:z.literal('rename_project'),project:configurationScopeName,name:configurationScopeName}),
 z.strictObject({operation:z.literal('remove_project'),project:configurationScopeName}),
 z.strictObject({operation:z.literal('create_environment'),...scope}),
 z.strictObject({operation:z.literal('rename_environment'),...scope,name:configurationScopeName}),
 z.strictObject({operation:z.literal('remove_environment'),...scope}),
 z.strictObject({operation:z.literal('set_entry'),...scope,
  entry:z.strictObject({kind:z.literal('variable'),name:configurationEntryName,value:z.string()}),
  mode:z.enum(['create','replace'])}),
 z.strictObject({operation:z.literal('remove_entry'),...scope,kind:entryKind,name:configurationEntryName}),
]);
const mutation=z.discriminatedUnion('operation',[
 z.strictObject({operation:z.literal('initialize')}),
 z.strictObject({operation:z.literal('change'),etag:z.string().min(1).max(128),change:agentChanges}),
]);
const readOnly={readOnlyHint:true,idempotentHint:true,openWorldHint:false};
const effect={readOnlyHint:false,idempotentHint:false,openWorldHint:false};
function result(value:unknown,maxBytes=96*1024){
 const text=JSON.stringify(value);
 if(new TextEncoder().encode(text).length>maxBytes)return failure('result_too_large');
 return {content:[{type:'text' as const,text}]};
}
function failure(code:string){
 return {isError:true,content:[{type:'text' as const,text:JSON.stringify({error:code})}]};
}
async function safe(action:()=>Promise<unknown>,maxBytes?:number){
 try{return result(await action(),maxBytes);}
 catch(error){return failure(error instanceof ConfigurationError?error.code:'configuration_storage_unavailable');}
}

export function buildConfigurationMcp(env:ConfigurationEnv):McpServer{
 const server=new McpServer({name:'configuration-worker',version:'0.1.0'},{
  capabilities:{tools:{}},
  instructions:'Configuration management is Owner-only and requires the specifically approved Configuration MCP resource and upstream Access identity. A tool being available is not authorization for a production write, credential creation, deletion or rotation. Inventory never reveals Secret values. To import a batch containing Secrets, encrypt the exact JSON command locally using standard age with the advertised public recipient, then Base64-encode the binary age ciphertext. Do not place any Secret plaintext in chat, shell arguments, command output, tool arguments or logs. Inspect the current ETag before a write; a failed or unknown write requires a fresh read and consumer verification, never blind replay.',
 });
 server.registerTool('configuration_inventory',{
  description:'Read revision (ETag), public age recipient and configuration inventory. For large inventories use view=revision (revision only) or view=names (project/environment and key names, no values). To read one exact ordinary variable, provide scope and variable, without view. Default returns ordinary variable values and Secret names. Never reveals Secret values; requires approved Configuration Owner access.',
  inputSchema:inventoryInput,annotations:readOnly,
 },async ({scope,view,variable})=>safe(async()=>{
  const store=configuredStore(env);const recipient=await store.publicRecipient();
  try{
   const {etag,document}=await store.read();
   const revision={state:'ready',etag,recipient};
   const project=scope?document.projects.find(p=>p.name===scope.project):undefined;
   const environment=scope?project?.environments.find(e=>e.name===scope.environment):undefined;
   if(scope&&!environment)throw new ConfigurationError('configuration_scope_missing');
   if(view==='revision')return revision;
   if(variable!==undefined){
    if(!environment||!Object.hasOwn(environment.variables,variable))
     throw new ConfigurationError('configuration_key_missing');
    return {...revision,...scope,name:variable,value:environment.variables[variable]};
   }
   const inventory=configurationInventory(scope?{...document,projects:[{...project!,environments:[environment!]}]}:document);
   if(view==='names')return {...revision,projects:inventory.projects.map(p=>({
    name:p.name,environments:p.environments.map(e=>({
     name:e.name,variables:Object.keys(e.variables),secrets:e.secrets,
    })),
   }))};
   return {...revision,...inventory};
  }catch(error){
   if(error instanceof ConfigurationError&&error.code==='configuration_missing'&&!scope){
    const revision={state:'uninitialized',etag:null,recipient};
    return view==='revision'?revision:{...revision,projects:[]};
   }
   throw error;
  }
 // The explicitly selected projection cannot exceed the existing document
 // budget plus the small receipt envelope. Keep the bulk default bounded.
 },view==='names'||variable!==undefined?MAX_DOCUMENT_BYTES+4096:undefined));
 server.registerTool('configuration_mutate',{
  description:'Owner-only configuration initialization, project/environment CRUD, ordinary variable create/replace, and specifically authorized rename/delete by exact ETag. Secret plaintext is prohibited; use configuration_import for values. This may change production; obtain target-specific authorization before calling. A conflict never means retry blindly.',
  inputSchema:mutation,annotations:effect,
 },async (input)=>safe(async()=>{
  const store=configuredStore(env);
  if(input.operation==='initialize')return store.initialize();
  const saved=await mutateConfiguration({etag:input.etag,change:input.change},env);
  return {etag:saved.etag,operation:input.change.operation};
 }));
 server.registerTool('configuration_import',{
  description:'Owner-only atomic import of a standard age-encrypted JSON command, sent as Base64 binary ciphertext. Outer project/environment must match the encrypted command; inside the ciphertext only: {project,environment,etag,mode:"create"|"replace",entries:[{kind,name,value}]}. All entries must satisfy the selected mode and kind, or none are written. Encrypt values in a trusted session without leaking plaintext to tools or logs. Obtain explicit authorization for real target and credentials; inspect revision after an unknown result.',
  inputSchema:encryptedImportInput,annotations:effect,
 },async input=>safe(()=>importEncryptedEntries(env,input)));
 return server;
}
const headers={'cache-control':'no-store','x-content-type-options':'nosniff'};
async function handleConfigurationMcpRequest(request:Request,env:Env):Promise<Response>{
 const handler=createMcpHandler(()=>buildConfigurationMcp(env),{legacy:'stateless'});
 return handler.fetch(request);
}
export async function configurationMcpFetch(request:Request,env:Env,
 verify:typeof verifyConfigurationAccess=verifyConfigurationAccess):Promise<Response>{
 // Cloudflare Access protects /mcp independently of Clerk Owner's Web route.
 // A configured Gateway identity does not grant permission to other MCP users;
 // the Gateway must also validate Clerk Owner and exact MCP Resource audience.
 if(!accessConfigured(env))return Response.json({error:'configuration_auth_unavailable'},{status:503,headers});
 if(!await verify(request,env))
  return Response.json({error:'unauthorized'},{status:403,headers});
 return handleConfigurationMcpRequest(request,env);
}
// The Owner router calls this only after its lightweight Access check succeeds.
export async function configurationMcpFetchAfterVerifiedAccess(request:Request,env:Env):Promise<Response>{
 return handleConfigurationMcpRequest(request,env);
}
