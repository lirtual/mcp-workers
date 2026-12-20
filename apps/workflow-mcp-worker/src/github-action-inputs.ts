import {githubActionInputSchema,githubActionDefault, type DiscoveredAction} from './github-action-contract.ts';
import {validateActionInputValues} from './action-input-schema.ts';
import {publicInputReference,reviewedActionParameter,intersectParameterRule,sameParameterRule,type ParameterContract} from './workflow-parameters.ts';

// Only explicitly reviewed runtime GitHub Session overrides. An immutable Plan opts
// in explicitly; arbitrary run inputs never become GitHub dispatch parameters.
export function isSessionDurationInputRef(value: unknown): value is {ref:'inputs.duration_minutes'} {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === 1 &&
    (value as {ref?:unknown}).ref === 'inputs.duration_minutes';
}

export function allowsSessionProfileBinding(path:unknown,inputs:Record<string,unknown>,name:string):boolean{
 return path==='.github/workflows/ubuntu.yml'&&
   (inputs.session_mode==='fixed'||inputs.session_mode==='temporary')&&name==='profile_directory';
}

export const CHROME_ACTION_PATH = ".github/workflows/chrome.yml";
export function resolveSessionActionInputs(
  pinned: Record<string,unknown>,
  defaults: Record<string,unknown> | undefined,
  supplied: Record<string,unknown>,
): Record<string,string> {
  if(Object.hasOwn(pinned,'profile_mode')||Object.hasOwn(supplied,'profile_mode'))
    throw Error('session_profile_mode_retired');
  const result:Record<string,string> = {};
  for(const [key,value] of Object.entries(pinned)){
    if(key==='duration_minutes' && isSessionDurationInputRef(value)){
      if(pinned.duration_mode !== 'explicit' || defaults?.duration_minutes !== 300)
        throw Error('github_session_duration_binding_invalid');
      const duration=Object.hasOwn(supplied,'duration_minutes')
        ? supplied.duration_minutes : defaults.duration_minutes;
      if(!Number.isSafeInteger(duration) || Number(duration)<1 || Number(duration)>300)
        throw Error('github_action_invalid_duration');
      result[key]=String(duration);
    }else{
      if(typeof value!=='string' && typeof value!=='boolean' &&
         (typeof value!=='number'||!Number.isFinite(value)))
        throw Error('github_action_invalid_publication');
      result[key]=String(value);
    }
  }
  return result;
}

/** Legacy literal Task dispatch sends the pinned scalar fields, not newly inferred defaults. */
export function encodeLiteralTaskInputs(raw:Record<string,unknown>):Record<string,string>{
 const inputs:Record<string,string>={};
 for(const [key,value] of Object.entries(raw)){
  if(typeof value!=='string'&&typeof value!=='boolean'&&
    (typeof value!=='number'||!Number.isFinite(value)))throw Error('github_action_invalid_publication');
  inputs[key]=String(value);
 }
 return inputs;
}

const RESERVED = new Set(['attempt_id', 'dispatch_id', 'capability_id']);
const forbidden = (key: string): boolean =>
  RESERVED.has(key.toLowerCase()) || key.toLowerCase().startsWith('workflow_');

/**
 * Strictly validate MCP-provided inputs before dispatch.
 * Never accept internal execution identity, arbitrary command or secret inputs.
 */
export class GitHubActionInputError extends Error{
 readonly field?:string;
 constructor(code:string,field?:string){super(code);this.field=field;}
}
export function validateGitHubActionInputs(
  action: DiscoveredAction,
  supplied: Record<string, unknown>,
  deferred?: (value:unknown)=>boolean,
): Record<string, string> {
  return validateAndEncodeGitHubActionInputs(action,supplied,deferred);
}

function validateAndEncodeGitHubActionInputs(
  action:DiscoveredAction,supplied:Record<string,unknown>,
  isDynamicRef?: (value:unknown)=>boolean,
):Record<string,string>{
  if (!supplied || typeof supplied !== 'object' || Array.isArray(supplied))
    throw Error('github_action_invalid_inputs');
  for (const key of Object.keys(supplied)) {
    if (forbidden(key) || !Object.hasOwn(action.inputs,key))
      throw Error('github_action_unknown_input');
  }
  for(const name of Object.keys(action.inputs))
    if(forbidden(name))throw Error('github_action_reserved_input');
  const values:Record<string,unknown>={};
  for(const [name,field] of Object.entries(action.inputs)){
    const value=Object.hasOwn(supplied,name)?supplied[name]:githubActionDefault(field);
    if(value!==undefined)values[name]=value;
  }
  const issue=validateActionInputValues(githubActionInputSchema(action),values,isDynamicRef);
  if(issue?.kind==='schema')throw Error('github_action_invalid_inputs');
  if(issue?.kind==='unknown')throw new GitHubActionInputError('github_action_unknown_input',issue.field);
  if(issue?.kind==='required')throw new GitHubActionInputError('github_action_required_input',issue?.field);
  if(issue?.kind==='invalid_choice')throw new GitHubActionInputError('github_action_invalid_choice',issue?.field);
  if(issue?.field==='duration_minutes'&&action.type==='session'&&!action.inputs.duration_minutes?.rules&&
     (issue.kind==='constraint'||issue.kind==='wrong_type'))
    throw new GitHubActionInputError('github_action_invalid_duration',issue.field);
  if(issue?.kind==='constraint')throw new GitHubActionInputError('github_action_invalid_constraint',issue?.field);
  if(issue)throw new GitHubActionInputError('github_action_wrong_type',issue?.field);
  const result:Record<string,string>=Object.create(null) as Record<string,string>;
  for(const [name,value] of Object.entries(values)){
    if(isDynamicRef?.(value))continue;
    const encoded=Array.isArray(value)?JSON.stringify(value):String(value);
    if(new TextEncoder().encode(encoded).byteLength>4096)
      throw new GitHubActionInputError('github_action_input_too_large',name);
    result[name]=encoded;
  }
  if (Object.keys(values).length > 10) throw Error('github_action_too_many_inputs');
  return result;
}

/** Dynamic Task inputs deliberately accept only one exact current-item ref.
 * The compile gate checks syntax; the pinned reviewed provider contract is
 * enforced at Publish and again on the COMPLETE frozen array before dispatch.
 */
export function isForeachTaskInputRef(value:unknown):value is {ref:string}{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const obj=value as Record<string,unknown>;
  return Object.keys(obj).length===1&&typeof obj.ref==='string'&&
    /^(?:item\.index|item\.value(?:\.[A-Za-z][A-Za-z0-9_-]{0,63})*)$/.test(obj.ref)&&
    obj.ref.length<=256;
}
export function requiresFrozenForeachTaskInputs(inputs:Record<string,unknown>):boolean{
  return Object.values(inputs).some(value=>isForeachTaskInputRef(value)||Array.isArray(value));
}
/** Validate literal fields and declared keys without predicting runtime item
 * values. Runtime must call validateGitHubActionInputs on the frozen concrete
 * values, including choice membership, required fields and byte budgets.
 */
export function validateForeachTaskInputTemplate(
 action:DiscoveredAction,inputs:Record<string,unknown>,
):void{
  if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))
    throw Error('github_action_invalid_inputs');
  if(action.type!=='task')throw Error('github_action_invalid_dynamic_input');
  const schema=githubActionInputSchema(action).properties as Record<string,{type?:unknown}>;
  for(const [key,value] of Object.entries(inputs)){
    if(isForeachTaskInputRef(value)&&value.ref==='item.index'&&
       Object.hasOwn(schema,key)&&!['integer','number'].includes(String(schema[key]?.type)))
      throw Error('github_action_wrong_type');
    if(value!==null&&typeof value==='object'&&!Array.isArray(value)&&!isForeachTaskInputRef(value))
      throw Error('github_action_invalid_dynamic_input');
  }
  validateAndEncodeGitHubActionInputs(action,inputs,isForeachTaskInputRef);
}


/** Direct business output of a declared dependency, never execution identity. */
export function taskStepOutputReference(value:unknown):string|null{
 if(!value||typeof value!=='object'||Array.isArray(value))return null;
 const ref=(value as {ref?:unknown}).ref;
 if(Object.keys(value).length!==1||typeof ref!=='string'||
    !/^steps\.[A-Za-z][A-Za-z0-9_-]{0,63}\.output(?:\.[A-Za-z][A-Za-z0-9_-]{0,63}){0,4}$/.test(ref)||
    ref.split('.').some(p=>['constructor','prototype','__proto__'].includes(p)))return null;
 return ref;
}

/** Only exact public parameters and direct dependency outputs may vary a Task's arguments. */
export function validatePublicGitHubInputTemplate(action:DiscoveredAction,inputs:Record<string,unknown>,parameters:ParameterContract,needs:readonly string[]=[],workflowPath?:string):void{
 if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))
   throw Error('github_action_invalid_publication');
 if(action.type==='session'&&Object.hasOwn(inputs,'profile_directory')&&
    !allowsSessionProfileBinding(workflowPath,inputs,'profile_directory'))
   throw Error('github_session_profile_binding_invalid');
 const schema=githubActionInputSchema(action);
 for(const [key,value] of Object.entries(inputs)){
   const name=publicInputReference(value);
   if(name){
     if(action.type==='session'&&!allowsSessionProfileBinding(workflowPath,inputs,key)&&
        (key!=='duration_minutes'||inputs.duration_mode!=='explicit'))
       throw Error('github_session_duration_binding_invalid');
     if(!Object.hasOwn(parameters,name))throw Error('github_action_unknown_input');
     const {default:_,...constraint}=reviewedActionParameter(schema,key,name);
     const field=parameters[name]!;
     const merged=intersectParameterRule(name,constraint,field);
     if(!sameParameterRule(field,merged))throw Error('github_action_parameter_constraint_mismatch');
   }else if(value!==null&&typeof value==='object'&&!Array.isArray(value)){
     const ref=taskStepOutputReference(value);
     if(action.type!=='task'||!ref||!needs.includes(ref.split('.')[1]!))
       throw Error('github_action_invalid_dynamic_input');
   }
 }
 validateAndEncodeGitHubActionInputs(action,inputs,value=>publicInputReference(value)!==null||
   (action.type==='task'&&taskStepOutputReference(value)!==null));
}
