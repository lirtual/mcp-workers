// Configuration owns the encrypted document, not Workflow execution authority.
// One bucket/identity represents one actual trust boundary. Project and
// environment names select values within that document, not cryptographic grants.
import {Decrypter,Encrypter,identityToRecipient} from 'age-encryption';
import {z} from 'zod';

const MAX_DOCUMENT_BYTES=256*1024;
const CURRENT='configuration/current.age';
const INITIALIZED='configuration/initialized';
const PREVIOUS='configuration/previous/';
export const configurationScopeName=z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/);
export const configurationEntryName=z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/);
const entries=z.record(configurationEntryName,z.string());
const secrets=z.record(configurationEntryName,z.string().min(1));
const environment=z.strictObject({name:configurationScopeName,variables:entries,secrets});
const project=z.strictObject({name:configurationScopeName,environments:z.array(environment)});
const documentSchema=z.strictObject({schema:z.literal(1),projects:z.array(project)});
export type ConfigurationDocument=z.infer<typeof documentSchema>;
export type ConfigurationScope={project:string;environment:string};
export type ConfigurationKey={kind:'variable'|'secret';name:string};
export const taskConfigurationSchema=z.strictObject({
 project:configurationScopeName,environment:configurationScopeName,
 keys:z.array(z.strictObject({kind:z.enum(['variable','secret']),name:configurationEntryName})).min(1).max(32),
}).refine(value=>new Set(value.keys.map(key=>key.name)).size===value.keys.length);
export type TaskConfiguration=z.infer<typeof taskConfigurationSchema>;

type ErrorCode='configuration_invalid'|'configuration_missing'|'configuration_scope_missing'|
 'configuration_key_missing'|'configuration_conflict'|'configuration_storage_unavailable'|
 'configuration_decrypt_failed'|'configuration_encrypt_failed'|'configuration_backup_failed'|
 'configuration_identity_invalid'|'configuration_name_conflict'|'configuration_lost'|'configuration_not_initialized';
export class ConfigurationError extends Error {
 readonly code:ErrorCode;
 constructor(code:ErrorCode){super(code);this.code=code;this.name='ConfigurationError';}
}
const fail=(code:ErrorCode):never=>{throw new ConfigurationError(code);};
const unique=(names:string[])=>new Set(names).size===names.length;
function parseDocument(value:unknown):ConfigurationDocument{
 const result=documentSchema.safeParse(value);
 if(!result.success)return fail('configuration_invalid');
 const doc=result.data;
 if(!unique(doc.projects.map(p=>p.name)))return fail('configuration_invalid');
 for(const p of doc.projects){
  if(!unique(p.environments.map(e=>e.name)))return fail('configuration_invalid');
  for(const e of p.environments)
   if(!unique([...Object.keys(e.variables),...Object.keys(e.secrets)]))return fail('configuration_invalid');
 }
 if(new TextEncoder().encode(JSON.stringify(doc)).length>MAX_DOCUMENT_BYTES)return fail('configuration_invalid');
 return doc;
}
export function configurationInventory(document:ConfigurationDocument){
 return {projects:document.projects.map(p=>({name:p.name,environments:p.environments.map(e=>({
  name:e.name,variables:e.variables,secrets:Object.keys(e.secrets),
 }))}))};
}
/** Callers must authorize the fixed scope and declared keys before invoking this function. */
export function selectConfiguration(document:ConfigurationDocument,scope:ConfigurationScope,keys:readonly ConfigurationKey[]){
 const selected=document.projects.find(p=>p.name===scope.project)?.environments.find(e=>e.name===scope.environment);
 if(!selected)return fail('configuration_scope_missing');
 return Object.fromEntries(keys.map(({kind,name})=>{
  const values=kind==='secret'?selected.secrets:kind==='variable'?selected.variables:undefined;
  if(!values||!Object.hasOwn(values,name))return fail('configuration_key_missing');
  return [name,values[name]];
 }));
}

type Stored={etag:string;ciphertext:Uint8Array;document:ConfigurationDocument};
export class ConfigurationStore{
 private readonly bucket:R2Bucket;
 private readonly identity:string;
 private readonly recoveryRecipient:string;
 constructor(bucket:R2Bucket,identity:string,recoveryRecipient:string){
  this.bucket=bucket;this.identity=identity;this.recoveryRecipient=recoveryRecipient;
 }
 private async readCurrent():Promise<Stored|null>{
  let object:R2ObjectBody|null;let ciphertext:Uint8Array;
  try{
   object=await this.bucket.get(CURRENT);
   if(!object){
    if(!await this.bucket.head(INITIALIZED)&&!(await this.bucket.list({prefix:PREVIOUS,limit:1})).objects.length)
     return null;
    // A concurrent initializer may have committed current before its marker
    // became visible. Recheck only on the exceptional missing-current path.
    object=await this.bucket.get(CURRENT);
    if(!object)return fail('configuration_lost');
   }
   if(object.size>MAX_DOCUMENT_BYTES+65536)return fail('configuration_invalid');
   ciphertext=new Uint8Array(await object.arrayBuffer());
  }catch(error){
   if(error instanceof ConfigurationError)throw error;
   return fail('configuration_storage_unavailable');
  }
  let plaintext:string;
  try{
   const decrypter=new Decrypter();decrypter.addIdentity(this.identity);
   plaintext=await decrypter.decrypt(ciphertext,'text');
  }catch{return fail('configuration_decrypt_failed');}
  let decoded:unknown;
  try{decoded=JSON.parse(plaintext);}catch{return fail('configuration_invalid');}
  return {etag:object.etag,ciphertext,document:parseDocument(decoded)};
 }
 async read(){
  const current=await this.readCurrent();
  if(!current)return fail('configuration_missing');
  return {etag:current.etag,document:current.document};
 }
 async exportEncrypted(){
  const current=await this.readCurrent();
  if(!current)return fail('configuration_missing');
  return current.ciphertext;
 }
 async initialize(){
  const document:ConfigurationDocument={schema:1,projects:[]};
  const current=await this.readCurrent();
  if(current){
   // The Owner initializes only an empty document. A lost acknowledgement
   // can be retried without overwriting any existing configuration.
   if(current.document.projects.length)return fail('configuration_conflict');
   await this.markInitialized();
   return {etag:current.etag};
  }
  const saved=await this.write(document,null);
  await this.markInitialized();
  return saved;
 }
 async save(value:unknown,expectedEtag:string|null){
  const document=parseDocument(value);
  return this.modify(expectedEtag,()=>document);
 }
 async modify(expectedEtag:string|null,update:(document:ConfigurationDocument)=>ConfigurationDocument){
  const current=await this.readCurrent();
  if((current?.etag??null)!==expectedEtag)return fail('configuration_conflict');
  if(!current)return fail('configuration_not_initialized');
  const document=parseDocument(update(current.document));
  // An interrupted initial acknowledgement may have left valid current
  // ciphertext but no marker. Never admit a business edit in that state.
  await this.markInitialized();
  return this.write(document,current);
 }
 private async markInitialized(){
  try{
   // Read the marker on edits; avoid issuing a redundant Class A write.
   if(await this.bucket.head(INITIALIZED))return;
   // A concurrent conditional miss means another initializer created it.
   await this.bucket.put(INITIALIZED,new Uint8Array([1]),{onlyIf:{etagDoesNotMatch:'*'}});
  }catch{return fail('configuration_storage_unavailable');}
 }
 private async write(document:ConfigurationDocument,current:Stored|null){
  let recipient:string;
  try{recipient=await identityToRecipient(this.identity);}catch{return fail('configuration_identity_invalid');}
  if(!this.recoveryRecipient||recipient===this.recoveryRecipient)return fail('configuration_identity_invalid');
  let ciphertext:Uint8Array;
  try{
   const encrypter=new Encrypter();
   encrypter.addRecipient(recipient);encrypter.addRecipient(this.recoveryRecipient);
   ciphertext=await encrypter.encrypt(JSON.stringify(document));
  }catch{return fail('configuration_encrypt_failed');}
  // Preserve the exact last valid ciphertext before the compare-and-swap.
  // A key per source ETag prevents a delayed writer overwriting a newer backup.
  // Retention is an R2 lifecycle concern, not a second application database.
  if(current){
   try{
    const backup=await this.bucket.put(PREVIOUS+current.etag+'.age',current.ciphertext);
    if(!backup)return fail('configuration_backup_failed');
   }catch{return fail('configuration_backup_failed');}
  }
  let saved:R2Object|null;
  try{
   saved=await this.bucket.put(CURRENT,ciphertext,{onlyIf:current
    ?{etagMatches:current.etag}:{etagDoesNotMatch:'*'}});
  }catch{return fail('configuration_storage_unavailable');}
  if(!saved)return fail('configuration_conflict');
  return {etag:saved.etag};
 }
}

export interface ConfigurationEnv {CONFIGURATION_BUCKET?:R2Bucket;CONFIGURATION_AGE_IDENTITY?:string;CONFIGURATION_RECOVERY_RECIPIENT?:string}
export function configuredStore(env:ConfigurationEnv){
 if(!env.CONFIGURATION_BUCKET||!env.CONFIGURATION_AGE_IDENTITY||!env.CONFIGURATION_RECOVERY_RECIPIENT)
  return fail('configuration_storage_unavailable');
 return new ConfigurationStore(env.CONFIGURATION_BUCKET,env.CONFIGURATION_AGE_IDENTITY,env.CONFIGURATION_RECOVERY_RECIPIENT);
}
