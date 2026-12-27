import {hasRetiredBarkAction} from './cloudflare-action-contract.ts';
import {workflowOutputInterface} from './workflow-output.ts';
import {allowsManualStart,type Plan} from './plan.ts';
import {hasRetiredGitHubFileAction} from './github-file-retirement.ts';
import {cloudflareSelectedFilePlan} from './cloudflare-selected-file.ts';
import {isSessionDurationInputRef} from './github-action-inputs.ts';

type UnknownField={type:'not_declared';required:'not_declared';default:'not_declared'};
const UNKNOWN:UnknownField={type:'not_declared',required:'not_declared',default:'not_declared'};

/**
 * Expose only runtime behavior proven by the immutable Published Plan and
 * existing reviewed admission adapters. Never serialize Plan literals here.
 * In particular, Plan.inputs is NOT a declarative input schema.
 */
export function publishedRunInterface(plan:Plan,published_version_id:string){
 const declared=plan.inputs&&typeof plan.inputs==='object'&&!Array.isArray(plan.inputs)
   ?Object.keys(plan.inputs):[];
 const inputs:Record<string,unknown>=Object.create(null) as Record<string,unknown>;
 const session=plan.steps.some(s=>s.uses==='github.run'&&(s.with.action as {type?:unknown})?.type==='session');
 for(const key of declared)if(!session||key!=='profile_mode')inputs[key]=UNKNOWN;
 if(plan.parameters!==undefined)Object.assign(inputs,plan.parameters);
 const base={
   published_version_id,
   manual_admission_allowed:allowsManualStart(plan),
   ...workflowOutputInterface(plan),
   inputs,
   undeclared_input_policy:plan.parameters===undefined?'not_declared':'reject',
   idempotency_key:'optional',
   execution:'published_plan_only',
 };
 const selectedCloudflare=cloudflareSelectedFilePlan(plan);
 if(selectedCloudflare){
   return {...base,kind:'manual_selected_file',
     inputs:{public_file_upload_accepted:{type:'boolean',required:true,const:true,
       note:'Fresh authorization to send this file to the reviewed public Cloudflare Action'}},
     top_level_file:{required:true,source:'ChatGPT file descriptor',
       extensions:selectedCloudflare.policy.extensions,
       max_bytes:selectedCloudflare.policy.max_bytes},
     idempotency_key:'required',approval:'fresh_owner_public_upload_authorization_required',
     unknown_result:'never_retry'};
 }
 if(hasRetiredBarkAction(plan))
   return {...base,kind:'retired_action',available:false,reason:'bark_action_retired'};
 if(hasRetiredGitHubFileAction(plan))
   return {...base,kind:'retired_action',available:false,reason:'github_file_action_retired'};
 if(plan.steps.some(s=>s.uses==='action.run'&&s.with.provider==='litterbox'))
   return {...base,kind:'retired_action',available:false,reason:'litterbox_action_retired'};
 const sessions=plan.steps.filter(s=>s.uses==='github.run'&&
   (s.with.action as {type?:unknown}|undefined)?.type==='session');
 if(sessions.length&&sessions.every(s=>{
   const action=s.with.action as {inputs?:Record<string,unknown>}|undefined;
   return isSessionDurationInputRef(action?.inputs?.duration_minutes)&&
     action?.inputs?.duration_mode==='explicit';
 })&&plan.inputs?.duration_minutes===300){
   inputs.duration_minutes={type:'integer',required:false,default:300,
     minimum:1,maximum:300};
 }
 if(plan.parameters!==undefined)return {...base,kind:'generic'};
 return {...base,kind:'generic',note:'Unproven field types, required flags and defaults are not declared.'};
}
