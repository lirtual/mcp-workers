import type {Plan,Step} from './plan.ts';

const RETIRED_SOURCE_NAMES = /^(?:drop|web-screenshot(?:-file)?|feishu-export(?:-file)?|notion-backup|file-archive)\.ya?ml$/;

/** Closed across discovery, compile and dispatch, even with an older executor checkout. */
export function isRetiredGitHubFileSource(path:unknown):boolean{
 const prefix='.github/workflows/';
 return typeof path==='string'&&path.startsWith(prefix)&&RETIRED_SOURCE_NAMES.test(path.slice(prefix.length));
}

/** Frozen historical Actions remain readable but cannot reserve new effects. */
export function hasRetiredGitHubFileAction(value:unknown):boolean{
 const plan=value as Plan|null;
 if(!Array.isArray(plan?.steps))return false;
 const retired=(step:Step):boolean=>{
  if(step?.uses==='github.run')return (
   isRetiredGitHubFileSource((step.with?.action as {workflowPath?:unknown}|undefined)?.workflowPath)||
   (plan.github_dynamic_input_contracts?.[step.id] as {selectedFile?:{delivery?:unknown}}|undefined)
    ?.selectedFile?.delivery==='github_encrypted_locator_v1');
  if(step?.uses!=='flow.foreach'||!step.with)return false;
  const templates=Array.isArray(step.with.templates)?step.with.templates:[step.with.template];
  return templates.some(template=>{
   if(!template||typeof template!=='object')return false;
   if(Array.isArray(template.steps))return template.steps.some(retired);
   return retired(template as Step);
  });
 };
 return plan.steps.some(retired);
}
