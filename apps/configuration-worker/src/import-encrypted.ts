import {Decrypter} from 'age-encryption';
import {z} from 'zod';
import {applyChange} from './configuration-admin.ts';
import {configuredStore,ConfigurationError,configurationEntryName,configurationScopeName,type ConfigurationEnv} from './configuration.ts';

// Standard age binary file, encoded as RFC 4648 Base64 for JSON/MCP transport.
// The caller must encrypt locally with the public runtime recipient: neither
// the plaintext import command nor its entries go through MCP parameters.
const MAX_IMPORT_BYTES=256*1024;
const MAX_CIPHERTEXT_BYTES=MAX_IMPORT_BYTES+64*1024;
export const encryptedImportInput=z.strictObject({
 project:configurationScopeName,environment:configurationScopeName,
 ciphertext:z.string().min(1).max(Math.ceil(MAX_CIPHERTEXT_BYTES/3)*4),
});
const entry=z.strictObject({
 kind:z.enum(['variable','secret']),name:configurationEntryName,value:z.string(),
}).refine(e=>e.kind==='variable'||e.value.length>0);
const command=z.strictObject({
 project:configurationScopeName,environment:configurationScopeName,
 etag:z.string().min(1).max(128),
 mode:z.enum(['create','replace']),
 entries:z.array(entry).min(1).max(128),
});
const invalid=():never=>{throw new ConfigurationError('configuration_invalid');};

function decodeBase64(value:string):Uint8Array{
 if(value.length%4!==0||!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(value))
  return invalid();
 try{
  const binary=atob(value);
  if(binary.length>MAX_CIPHERTEXT_BYTES)return invalid();
  return Uint8Array.from(binary,c=>c.charCodeAt(0));
 }catch{return invalid();}
}

export async function importEncryptedEntries(env:ConfigurationEnv,input:unknown){
 const parsed=encryptedImportInput.safeParse(input);
 if(!parsed.success)return invalid();
 const {project,environment,ciphertext}=parsed.data;
 // No R2 reads or writes happen on failed decrypt, scope or schema checks.
 const encrypted=decodeBase64(ciphertext);
 let plaintext:string;
 try{
  if(!env.CONFIGURATION_AGE_IDENTITY)return invalid();
  const decrypt=new Decrypter();
  decrypt.addIdentity(env.CONFIGURATION_AGE_IDENTITY);
  plaintext=await decrypt.decrypt(encrypted,'text');
 }catch{return invalid();}
 if(new TextEncoder().encode(plaintext).length>MAX_IMPORT_BYTES)return invalid();
 let decoded:unknown;
 try{decoded=JSON.parse(plaintext);}catch{return invalid();}
 const validated=command.safeParse(decoded);
 if(!validated.success)return invalid();
 const spec=validated.data;
 if(spec.project!==project||spec.environment!==environment)return invalid();
 if(new Set(spec.entries.map(e=>e.name)).size!==spec.entries.length)
  throw new ConfigurationError('configuration_name_conflict');
 const store=configuredStore(env);
 const saved=await store.modify(spec.etag,doc=>applyChange(doc,{
  operation:'import_entries',project,environment,entries:spec.entries,
 },spec.mode));
 return {project,environment,etag:saved.etag,entries:spec.entries.map(({kind,name})=>({kind,name}))};
}
