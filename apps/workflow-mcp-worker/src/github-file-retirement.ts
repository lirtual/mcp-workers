import type {Plan} from './plan.ts';

/** The retired Drop source remains closed across discovery, compile and dispatch. */
export function isRetiredGitHubFileSource(path:unknown):boolean{
 return path==='.github/workflows/drop.yml';
}

/** Frozen historical GitHub file transports are readable, never executable. */
export function hasRetiredGitHubFileAction(plan:Plan):boolean{
 return !!plan.steps?.some(step=>
   step.uses==='github.run'&&(
     isRetiredGitHubFileSource((step.with.action as {workflowPath?:unknown}|undefined)?.workflowPath)||
     (plan.github_dynamic_input_contracts?.[step.id] as {selectedFile?:{delivery?:unknown}}|undefined)
       ?.selectedFile?.delivery==='github_encrypted_locator_v1'
   ));
}
