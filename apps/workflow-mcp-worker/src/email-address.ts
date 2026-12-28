import YAML from 'yaml';
import {PlanError,PLAN_LIMITS,emailAddressPattern,type EmailTrigger} from './plan.ts';

/** Configuration belongs to the Workflow receiver. Legacy grants come only
 * from an existing Workflow's persisted source/Plan, not caller arguments. */
export type EmailDefinitionOptions = {
  receivingDomain?:string;
  legacyTriggers?:readonly EmailTrigger[];
};

const emailAliasPattern=/^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const domainLabelPattern=/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
function validEmailDomain(value:unknown):string|undefined{
  if(typeof value!=='string'||value.length>253||/[^a-zA-Z0-9.-]/.test(value))return undefined;
  const domain=value.toLowerCase(),labels=domain.split('.');
  return labels.length>=2&&labels.every(label=>domainLabelPattern.test(label))?domain:undefined;
}

export function emailDefinitionSuggestion(code:string):string|undefined{
  if(['email_alias_required','invalid_email_alias_type','invalid_email_alias_length',
    'invalid_email_alias_format','email_address_retired','email_alias_address_exclusive',
    'duplicate_email_alias','duplicate_email_route','invalid_email_address',
    'invalid_email_definition','invalid_email_trigger_field'].includes(code))
    return 'Use {type: email, alias: daily-report}; choose a unique alias with 1–55 lowercase ASCII letters, digits, or single internal hyphens. An old address may only be retained on its existing source during migration.';
  if(code==='email_receiving_domain_not_configured'||code==='invalid_email_receiving_domain')
    return 'Configure the Workflow receiving domain through its reviewed deployment configuration, then validate again. Do not enter a complete recipient as the alias.';
  return undefined;
}

/** Inspect the parsed structure, not converted values: conversion can silently
 * choose one duplicate key. Only an explicit Email mapping at top-level
 * triggers changes the existing permissive malformed-Draft behavior. */
export function emailSourceError(doc:ReturnType<typeof YAML.parseDocument>):PlanError|undefined{
  if(!YAML.isMap(doc.contents))return undefined;
  for(const entry of doc.contents.items){
    if(!YAML.isScalar(entry.key)||entry.key.value!=='triggers'||!YAML.isSeq(entry.value))continue;
    for(const [index,item] of entry.value.items.entries()){
      if(YAML.isMap(item)&&item.items.some(pair=>YAML.isScalar(pair.key)&&pair.key.value==='type'&&
        YAML.isScalar(pair.value)&&pair.value.value==='email'))
        return new PlanError('invalid_email_definition','/triggers/'+index);
    }
  }
  return undefined;
}

function emailDraftRoot(source:string|unknown,reportMalformed=false):unknown{
  if(typeof source!=='string')return source;
  if(new TextEncoder().encode(source).byteLength>PLAN_LIMITS.definitionBytes)return undefined;
  try {
    const parsed=YAML.parseDocument(source,{uniqueKeys:true,strict:true});
    if(parsed.errors.length){
      if(reportMalformed){
        const error=emailSourceError(parsed);
        if(error)throw error;
      }
      return undefined;
    }
    return parsed.toJS({maxAliasCount:16});
  } catch(error) {if(error instanceof PlanError)throw error;return undefined;}
}
function emailDraftItems(raw:unknown):[number,Record<string,unknown>][]{
  if(!raw||typeof raw!=='object'||!Array.isArray((raw as {triggers?:unknown}).triggers))return [];
  return ((raw as {triggers:unknown[]}).triggers).flatMap((item,index)=>
    item&&typeof item==='object'&&!Array.isArray(item)&&(item as {type?:unknown}).type==='email'?
      [[index,item as Record<string,unknown>] as [number,Record<string,unknown>]]:[]);
}
function legacyEmailTrigger(item:Record<string,unknown>):EmailTrigger|undefined{
  if(Object.hasOwn(item,'alias')||typeof item.address!=='string'||item.address.length>254||
     !emailAddressPattern.test(item.address)||
     (item.id!==undefined&&typeof item.id!=='string'))return undefined;
  return {type:'email',address:item.address.toLowerCase(),...(item.id===undefined?{}:{id:item.id as string})};
}
/** Recover only literal legacy source identities from stored pre-existing
 * Drafts. The generated address of a new alias is not a legacy grant. */
export function draftEmailTriggers(source:string|unknown):EmailTrigger[]{
  return emailDraftItems(emailDraftRoot(source)).flatMap(([,item])=>{
    const trigger=legacyEmailTrigger(item);
    return trigger?[trigger]:[];
  });
}

export function validateEmailDefinitions(raw:unknown,options:EmailDefinitionOptions,requireDomain:boolean,publicDefinition:boolean){
  const aliases=new Set<string>(),addresses=new Set<string>(),result=new Map<number,EmailTrigger>();
  const domain=validEmailDomain(options.receivingDomain);
  for(const [index,item] of emailDraftItems(raw)){
    const path='/triggers/'+index;
    // Keep arbitrary user-supplied keys out of paths.
    if(Object.keys(item).some(key=>!['type','id','alias','address'].includes(key)))
      throw new PlanError('invalid_email_trigger_field',path);
    const hasAlias=Object.hasOwn(item,'alias'),hasAddress=Object.hasOwn(item,'address');
    const id=typeof item.id==='string'?{id:item.id}:{};
    let address:string|undefined,alias:string|undefined;
    if(hasAlias&&hasAddress)throw new PlanError('email_alias_address_exclusive',path+'/address');
    if(hasAddress){
      const legacy=legacyEmailTrigger(item);
      if(!legacy)throw new PlanError('invalid_email_address',path+'/address');
      if(publicDefinition&&!options.legacyTriggers?.some(old=>old.alias===undefined&&
        old.id===legacy.id&&old.address.toLowerCase()===legacy.address))
        throw new PlanError('email_address_retired',path+'/address');
      address=legacy.address;
    }else{
      if(!hasAlias)throw new PlanError('email_alias_required',path+'/alias');
      if(typeof item.alias!=='string')throw new PlanError('invalid_email_alias_type',path+'/alias');
      alias=item.alias;
      if(alias.length<1||alias.length>55)throw new PlanError('invalid_email_alias_length',path+'/alias');
      if(/[^a-z0-9-]/.test(alias)||!emailAliasPattern.test(alias))
        throw new PlanError('invalid_email_alias_format',path+'/alias');
      if(domain)address='workflow+'+alias+'@'+domain;
    }
    // Historical native subaddresses occupy the same logical namespace as
    // alias-based routes, even if the old receiving domain has changed.
    const legacyAlias=address?.match(/^workflow\+([a-z0-9-]+)@/)?.[1];
    const occupiedAlias=alias??(legacyAlias&&legacyAlias.length<=55&&emailAliasPattern.test(legacyAlias)?legacyAlias:undefined);
    if(occupiedAlias&&aliases.has(occupiedAlias))
      throw new PlanError('duplicate_email_alias',path+(hasAlias?'/alias':'/address'));
    if(occupiedAlias)aliases.add(occupiedAlias);
    if(address!==undefined&&addresses.has(address))throw new PlanError('duplicate_email_route',path+(hasAlias?'/alias':'/address'));
    if(address!==undefined)addresses.add(address);
    // Draft saves validate syntax without depending on current deployment
    // configuration; Validate/Publish must establish the actual address.
    if(requireDomain){
      if(!domain&&(publicDefinition||hasAlias))throw new PlanError(options.receivingDomain===undefined||options.receivingDomain===''?
        'email_receiving_domain_not_configured':'invalid_email_receiving_domain',path+(hasAlias?'/alias':'/address'));
      if(address===undefined||address.length>254)throw new PlanError('invalid_email_receiving_domain',path+'/alias');
    }
    if(address!==undefined)result.set(index,{type:'email',...id,...(alias===undefined?{}:{alias}),address});
  }
  return result;
}

/** Preview the declared recipients without resolving external Actions or
 * requiring a complete Plan. Invalid email declarations fail consistently. */
export function previewEmailTriggers(source:string|unknown,options:EmailDefinitionOptions={}):EmailTrigger[]{
  return [...validateEmailDefinitions(emailDraftRoot(source,true),options,true,true).values()];
}
