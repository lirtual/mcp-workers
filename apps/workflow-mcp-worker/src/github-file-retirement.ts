import type {Plan} from './plan.ts';

/** Frozen historical GitHub file transports are readable, never executable. */
export function hasRetiredGitHubFileAction(plan:Plan):boolean{
 return !!plan.steps?.some(step=>
   step.uses==='github.run'&&(
     (step.with.action as {workflowPath?:unknown}|undefined)?.workflowPath==='.github/workflows/drop.yml'||
     (plan.github_dynamic_input_contracts?.[step.id] as {selectedFile?:{delivery?:unknown}}|undefined)
       ?.selectedFile?.delivery==='github_encrypted_locator_v1'
   ));
}
