import {allowsSessionProfileBinding} from './github-action-inputs.ts';
import {cloudflareBusinessInput} from './cloudflare-public-inputs.ts';
import YAML from 'yaml';
import {emailSourceError} from './email-address.ts';
import type {Env} from './store.ts';
import {discoverCloudflareActionCatalog} from './action-catalog.ts';
import {listAvailableGitHubActions} from './github-action-catalog.ts';
import {PLAN_LIMITS,PlanError,validateFiniteNumbers} from './plan.ts';
import {publicParameterName,publicInputReference,normalizeParameterContract,reviewedActionParameter,intersectParameterRule} from './workflow-parameters.ts';
import {CLOUDFLARE_ACTION_ID,GITHUB_ACTION_ID} from './action-contract.ts';

const record=(v:unknown):v is Record<string,unknown>=>!!v&&typeof v==='object'&&!Array.isArray(v);
// Keep the existing transformed-definition JSON semantics (including alias
// separation and explicit YAML tag normalization) without parsing YAML twice.
function normalizedDefinition(parsed:Record<string,unknown>){
 const json=JSON.stringify(parsed);
 if(new TextEncoder().encode(json).byteLength>PLAN_LIMITS.definitionBytes)
   throw new PlanError('definition_too_large');
 return JSON.parse(json) as Record<string,unknown>;
}
export async function resolvePublicActionDefinition(definition:string,env:Pick<Env,
 'ACTIONS'|'WORKFLOW_GITHUB_ACTION_IDENTITY'|'GITHUB_DISPATCH_TOKEN'>){
 if(new TextEncoder().encode(definition).byteLength>PLAN_LIMITS.definitionBytes)
   throw new PlanError('definition_too_large');
 let parsed:unknown;
 try{const doc=YAML.parseDocument(definition,{uniqueKeys:true,strict:true});
   if(doc.errors.length)throw emailSourceError(doc)??new PlanError('invalid_yaml_or_json');parsed=doc.toJS({maxAliasCount:16});}
 catch(error){if(error instanceof PlanError)throw error;throw new PlanError('invalid_yaml_or_json');}
 if(!record(parsed)||!Array.isArray(parsed.steps))return {definition,manifests:{},cloudflareContracts:[]};
 // Foreach keeps its existing GitHub Task-only compiler restrictions.
 // Resolve the same public action_id in its child before normal compilation;
 // do not introduce a generic Cloudflare/Session foreach executor.
 const generic:Array<{step:Record<string,unknown>;nested:boolean}>=[];
 const visit=(value:unknown,nested=false)=>{
   if(!record(value))return;
   if(value.uses==='action.run'&&record(value.with)&&
      typeof value.with.action_id==='string')generic.push({step:value,nested});
 };
 for(const raw of parsed.steps){
   if(!record(raw))continue;
   visit(raw);
   if(!record(raw.template))continue;
   visit(raw.template,true);
   if(Array.isArray(raw.template.steps))
     for(const child of raw.template.steps)visit(child,true);
 }
 // JSON normalization would silently turn nonfinite values into null.
 if(generic.length||parsed.parameters!==undefined)validateFiniteNumbers(parsed);
 // A direct binding is authoring syntax only: the compiler emits the
 // existing inputs.<name> ref and freezes the reviewed field's effective rule.
 let parameters:Record<string,unknown>|undefined;
 const inherited=new Set<string>();
 const bound=new Set<string>();
 if(parsed.parameters!==undefined){
   if(!record(parsed.parameters)||Object.keys(parsed.parameters).length>32)
     throw new PlanError('invalid_parameters','/parameters');
   parameters=Object.fromEntries(Object.entries(parsed.parameters));
   for(const [name,entry] of Object.entries(parameters)){
     const path='/parameters/'+name;
     if(!publicParameterName(name))throw new PlanError('invalid_parameter_name','/parameters');
     if(!record(entry))throw new PlanError('invalid_parameter_declaration',path);
     if(!Object.hasOwn(entry,'bind'))continue;
     const {bind,...rule}=entry;
     if(!record(bind)||Object.keys(bind).length!==2||typeof bind.step!=='string'||typeof bind.input!=='string')
       throw new PlanError('invalid_parameter_binding',path);
     const targets=generic.filter(item=>!item.nested&&item.step.id===bind.step);
     const target=targets.length===1?targets[0]:undefined;
     const data=target?.step.with as Record<string,unknown>|undefined;
     if(!data||!record(data.input))throw new PlanError('invalid_parameter_binding',path);
     const key=bind.input;
     if(!publicParameterName(key))throw new PlanError('invalid_parameter_binding',path);
     if(Object.hasOwn(data.input,key))throw new PlanError('parameter_binding_conflict',path);
     data.input[key]={ref:'inputs.'+name};
     parameters[name]=rule;
     inherited.add(name);
   }
 }
 const applyRules=(withData:Record<string,unknown>,schema:unknown,nested:boolean,allow:(key:string)=>boolean)=>{
   if(!parameters)return;
   for(const [key,value] of Object.entries(withData.input as Record<string,unknown>)){
     const name=publicInputReference(value);
     if(!name)continue;
     const path='/parameters/'+name;
     if(!Object.hasOwn(parameters,name))throw new PlanError('unknown_public_parameter',path);
     if(nested||!allow(key))throw new PlanError('unsupported_parameter_binding',path);
     const rule=reviewedActionParameter(schema,key,name);
     const current=parameters[name] as Record<string,unknown>;
     if(inherited.has(name)&&!bound.has(name)){
       parameters[name]=intersectParameterRule(name,rule,current);
       bound.add(name);
     }else{
       if(inherited.has(name))throw new PlanError('parameter_binding_conflict',path);
       if(current.type===undefined)throw new PlanError('invalid_parameter_declaration',path);
       const {default:_,...constraint}=rule;
       parameters[name]=intersectParameterRule(name,constraint,current);
     }
   }
 };
 if(!generic.length){
   if(parameters){
     parsed.parameters=normalizeParameterContract(parameters);
     return {definition:normalizedDefinition(parsed),manifests:{},cloudflareContracts:[]};
   }
   return {definition:parsed,manifests:{},cloudflareContracts:[]};
 }
 if(generic.length>128)throw new PlanError('too_many_action_steps','/steps');
 const manifests:Record<string,Record<string,unknown>>={};
 const requestedCloudflareActions=new Set(generic.map(({step})=>
   (step.with as Record<string,unknown>).action_id as string).filter(id=>!id.startsWith('github.')));
 let cloudflare:Awaited<ReturnType<typeof discoverCloudflareActionCatalog>>|undefined;
 let github:Awaited<ReturnType<typeof listAvailableGitHubActions>>|undefined;
 for(const {step,nested} of generic){
   const withData=step.with as Record<string,unknown>;
   const actionId=withData.action_id as string;
   if(!GITHUB_ACTION_ID.test(actionId)&&!CLOUDFLARE_ACTION_ID.test(actionId))
     throw new PlanError('action_id_invalid','/steps');
   if(Object.keys(withData).some(k=>!['action_id','input'].includes(k))||!record(withData.input))
     throw new PlanError('invalid_action_input','/steps');
   if(actionId==='bark.send_notification')throw new PlanError('bark_action_retired','/steps');
   if(actionId.startsWith('github.')){
     github??=await listAvailableGitHubActions(env);
     const action=github.actions.find(a=>'github.'+a.workflowPath.split('/').at(-1)!.replace(/\.ya?ml$/,'')===actionId);
     if(!action)throw new PlanError('action_not_discovered','/steps');
     applyRules(withData,action.input_schema,nested,key=>action.type==='task'||key==='duration_minutes'||
       allowsSessionProfileBinding(action.workflowPath,withData.input as Record<string,unknown>,key));
     step.with={executor:'github',capability:'github.action',action:{
       repository:action.repository,repositoryId:action.repositoryId,
       workflowId:action.workflowId,workflowPath:action.workflowPath,
       commitSha:action.commitSha,type:action.type,contractDigest:action.contractDigest,
       ref:action.ref,inputs:withData.input,
     }};
   }else{
     if(nested)throw new PlanError('unsupported_foreach_action','/steps');
     cloudflare??=await discoverCloudflareActionCatalog(env,requestedCloudflareActions);
     const action=cloudflare.actions.find(a=>a.action_id===actionId);
     if(!action)throw new PlanError('action_not_discovered','/steps');
     applyRules(withData,action.input_schema,nested,key=>cloudflareBusinessInput(action.action_id,action.side_effect,key));
     step.with={executor:'cloudflare',provider:action.provider,action:actionId,
       contract_digest:action.contract_digest,input:withData.input};
     manifests[String(step.id)]={...action.manifest,contract_digest:action.contract_digest};
   }
 }
 if(parameters){
   if([...inherited].some(name=>!bound.has(name)))throw new PlanError('invalid_parameter_binding','/parameters');
   parsed.parameters=normalizeParameterContract(parameters);
 }
 return {definition:normalizedDefinition(parsed),manifests,cloudflareContracts:cloudflare?.actions??[]};
}
