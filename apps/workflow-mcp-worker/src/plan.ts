import type {CronTrigger} from './cron.ts';
import type {ParameterContract} from './workflow-parameters.ts';
import type {DiscoveredAction} from './github-action-contract.ts';

export const SUPPORTED_STEP_USES = ['result.emit','mcp.call','github.run','action.run','http.request'] as const;
/** New Draft definitions advertise only the public syntax; internal Plans retain github.run. */
export const PUBLIC_STEP_USES = SUPPORTED_STEP_USES.filter(use=>use!=='github.run');
export const PLAN_LIMITS = Object.freeze({definitionBytes:32768,maxSteps:32,maxInputs:32,maxParallel:8,maxRepeat:8,maxForeachItems:8,maxForeachTemplateSteps:4,maxWaitSeconds:300,maxEventWaitSeconds:3600});
export function isSupportedStepUse(value:unknown):value is (typeof SUPPORTED_STEP_USES)[number]{
  return typeof value==='string' && (SUPPORTED_STEP_USES as readonly string[]).includes(value);
}

export class PlanError extends Error {
  code: string;
  path: string;
  constructor(message: string, path = '/') {
    super(message);
    this.name = 'PlanError';
    this.path = path;
    // Keep a known compiler code. Do not replace it with the generic label,
    // or Publish hides the reason behind invalid_definition.
    this.code = /^[a-z0-9_]{1,80}$/.test(message) ? message : 'invalid_definition';
  }
}

/** Published historical Plans are read-only, not a second execution mode. */
export function hasRetiredPollTrigger(plan:unknown):boolean{
  if(!plan||typeof plan!=='object')return false;
  const triggers=(plan as {triggers?:unknown}).triggers;
  return Array.isArray(triggers)&&triggers.some(t=>t&&typeof t==='object'&&t.type==='poll');
}


export type Step = {
  id: string; uses: 'result.emit' | 'mcp.call' | 'github.run' | 'action.run' | 'http.request' | 'flow.foreach' | 'flow.child' | 'flow.wait' | 'flow.wait_event' | 'flow.loop'; needs: string[];
  needs_policy?: 'allow_skipped';
  callback_step?: string;
  with: Record<string, unknown>; if?: unknown; approval?: {required:true};
  compensate?: {kind:'github.session.cancel'};
};
/** Only the three new Ready notifications are auxiliary. Existing Chrome,
 * OpenList and download Plans retain their original result semantics. */
export function isAuxiliarySessionBark(plan:Pick<Plan,'name'|'steps'|'triggers'|'saga'>):boolean{
 if(plan.steps.length!==2||hasAutomaticTriggers(plan)||plan.saga)return false;
 const allowed:Record<string,string>={
  ubuntu:'.github/workflows/ubuntu.yml',
  windows:'.github/workflows/windows.yml',
  'code-server':'.github/workflows/code-server.yml',
 };
 const [business,notify]=plan.steps;
 if(business?.uses!=='github.run'||business.needs?.length||business.if!==undefined||
    business.approval!==undefined||business.needs_policy!==undefined||
    business.with.capability!=='github.action'||
    (business.with.action as {type?:unknown;workflowPath?:unknown}|undefined)?.type!=='session'||
    (business.with.action as {workflowPath?:unknown}|undefined)?.workflowPath!==allowed[plan.name]||
    notify?.uses!=='action.run'||notify.with.executor!=='cloudflare'||
    notify.with.provider!=='bark'||(notify.with.action!=='bark.send'&&notify.with.action!=='bark.send_notification')||
    notify.needs?.length!==1||notify.needs[0]!==business.id||notify.if!==undefined||
    notify.approval!==undefined||notify.needs_policy!==undefined)return false;
 const input=notify.with.input;
 if(!input||typeof input!=='object'||Array.isArray(input)||
    Object.keys(input).sort().join(',')!=='notification,session_step_id'||
    (input as {session_step_id?:unknown}).session_step_id!==business.id)return false;
 const notification=(input as {notification?:unknown}).notification;
 return notification!==null&&typeof notification==='object'&&!Array.isArray(notification)&&
    Object.keys(notification).length===1&&
    (notification as {body?:unknown}).body==='Completed';
}
export function auxiliaryBarkStepId(plan:Plan):string|null{
 return isAuxiliarySessionBark(plan)?
  plan.steps[1]!.id:null;
}
export type ReadonlyOperation = { endpoint:string; tool:string; scope:'read'|'write'; schema_digest:string };
export type WebhookTrigger = {type:'webhook';id?:string;token_sha256:string;request?:{headers?:string[]}};
export type GithubEventName='push'|'release'|'issues'|'pull_request'|'workflow_run'|'repository_dispatch';
export type GithubEventTrigger = {type:'github_event';id?:string;repository:string;repository_id:number;event:GithubEventName;ref:string;workflow_ref?:string;workflow_path:string};
export const GITHUB_EVENT_PATTERNS=Object.freeze({
  repository:/^(?!.*\.\.)[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/,
  ref:/^(?:(?:refs\/(?:heads|tags)\/(?:\*|(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}))|refs\/pull\/(?:\*|[1-9][0-9]{0,8})\/merge)$/,
  workflow_ref:/^refs\/(?:heads|tags)\/(?!.*(?:\.\.|\/\/|\/$))[A-Za-z0-9][A-Za-z0-9._\/-]{0,119}$/,
  workflow_path:/^\.github\/workflows\/(?!.*\.\.)[A-Za-z0-9][A-Za-z0-9_.-]{0,100}\.ya?ml$/,
});
export type EmailTrigger = {type:'email';id?:string;address:string};
export const emailAddressPattern=/^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
export type ManualTrigger = {type:'manual';id?:never};
export type WorkflowTrigger = CronTrigger | WebhookTrigger | GithubEventTrigger | EmailTrigger | ManualTrigger;
export function hasManualTrigger(plan:Pick<Plan,'triggers'>):boolean{
  return plan.triggers?.some(trigger=>trigger.type==='manual')??false;
}
export function hasAutomaticTriggers(plan:Pick<Plan,'triggers'>):boolean{
  return plan.triggers?.some(trigger=>trigger.type!=='manual')??false;
}
/** Transition only: pre-cutover Published Plans allowed implicit manual starts.
 * New public compilations explicitly record the admission contract, including
 * automatic-only Plans. Remove this legacy fallback after migration. */
export function allowsManualStart(plan:Pick<Plan,'triggers'|'manual_admission'>):boolean{
  return plan.manual_admission===undefined||hasManualTrigger(plan);
}
export type PublicWorkflowOutput={step:string;schema?:Record<string,unknown>}|null;
export type Plan = { version: 1; manual_admission?:'explicit'; failure_notification?:true; expressions?:'extended'; output?:PublicWorkflowOutput; name: string; steps: Step[]; saga?:{on:('failure'|'cancel')[]}; saga_compensation_approved?:true; inputs?: Record<string, unknown>; parameters?:ParameterContract; triggers?: WorkflowTrigger[]; mcp_approvals?: ReadonlyOperation[]; mcp_target_risks_accepted?: true; mcp_write_execution_approved?:true; mcp_connection_generation?: number; github_execution_approved?: true; cloudflare_execution_approved?: true; cloudflare_action_approvals?:Array<{executor:'cloudflare';provider:string;action:string;contract_digest:string;deployment_id:string}>;  github_action_approvals?: Array<{repository:string;repositoryId:number;workflowId:number;workflowPath:string;commitSha:string;type:'task'|'session';contractDigest:string}>; github_dynamic_input_contracts?:Record<string,DiscoveredAction>; child_approvals?:Array<{workflow_id:string;version_id:string;digest:string}>; cloudflare_action_contracts?:Record<string,Record<string,unknown>> };

// YAML accepts .nan/.inf, but JSON persistence silently changes them to null.
// Reject these before computing an immutable Published Plan digest.
export function validateFiniteNumbers(v: unknown, depth=0): void {
  if(depth>32)throw new PlanError('definition_too_deep');
  if(typeof v==='number' && !Number.isFinite(v))throw new PlanError('non_finite_number');
  if(Array.isArray(v)) {for(const child of v)validateFiniteNumbers(child,depth+1);}
  else if(v && typeof v==='object') {
    for(const child of Object.values(v))validateFiniteNumbers(child,depth+1);
  }
}
function canonical(v: unknown): unknown {
  if(Array.isArray(v)) return v.map(canonical);
  if(v && typeof v==='object') return Object.fromEntries(Object.entries(v as Record<string,unknown>).sort(([a],[b])=>a<b?-1:a>b?1:0).map(([k,x])=>[k,canonical(x)]));
  return v;
}
export function canonicalJsonString(value: unknown): string {
  return JSON.stringify(canonical(value));
}

// Bind an owner's reviewed MCP tool contract to a Published Plan. Key order
// is irrelevant; changes in either schema fail closed before tools/call.
export async function toolSchemaDigest(inputSchema:unknown, outputSchema?:unknown):Promise<string>{
  if(!inputSchema||typeof inputSchema!=='object'||Array.isArray(inputSchema)||
     (inputSchema as Record<string,unknown>).type!=='object'||
     (outputSchema!==undefined&&(!outputSchema||typeof outputSchema!=='object'||Array.isArray(outputSchema)||
       (outputSchema as Record<string,unknown>).type!=='object')))
    throw new PlanError('invalid_tool_schema');
  validateFiniteNumbers(inputSchema);
  if(outputSchema!==undefined)validateFiniteNumbers(outputSchema);
  const serial=canonicalJsonString({inputSchema,outputSchema:outputSchema??null});
  if(new TextEncoder().encode(serial).byteLength>8192)throw new PlanError('tool_schema_too_large');
  const hash=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(serial));
  return [...new Uint8Array(hash)].map(v=>v.toString(16).padStart(2,'0')).join('');
}
/** Resolve exactly one reviewer-pinned Task child, never an arbitrary caller ID.
 * The compiler already reserves all possible identities and prevents collisions.
 * Session Action lifecycle is deliberately not supported here.
 */
export function publishedForeachTaskController(plan:Plan,stepId:string):Step|undefined{
  if(!Array.isArray(plan.steps))return undefined;
  for(const controller of plan.steps){
    if(controller.uses!=='flow.foreach')continue;
    const config=controller.with,child=(Array.isArray(config.templates)?
      (config.templates as Array<{id?:unknown;uses?:unknown;with?:unknown}>).find(c=>c.uses==='github.run'):
      config.template) as {id?:unknown;uses?:unknown;with?:unknown}|undefined;
    if(child?.uses!=='github.run'||typeof child.id!=='string'||
       !Number.isSafeInteger(config.max_items)||Number(config.max_items)<1||
       Number(config.max_items)>PLAN_LIMITS.maxForeachItems)continue;
    for(let i=0;i<Number(config.max_items);i++)
      if(stepId===controller.id+'_'+i+'_'+child.id)return controller;
  }
  return undefined;
}
export function publishedGitHubActionStep(plan:Plan,stepId:string):Step|undefined{
  if(!Array.isArray(plan.steps))return undefined;
  const ordinary=plan.steps.find(s=>s.id===stepId);
  if(ordinary)return ordinary.uses==='github.run'?ordinary:undefined;
  for(const controller of plan.steps){
    if(controller.uses!=='flow.foreach')continue;
    const config=controller.with;
    const child=(Array.isArray(config.templates)?
      (config.templates as Array<{id?:unknown;uses?:unknown;with?:unknown}>)
        .find(c=>c.uses==='github.run'):config.template) as
      {id?:unknown;uses?:unknown;with?:unknown}|undefined;
    if(child?.uses!=='github.run'||typeof child.id!=='string'||
       !Number.isSafeInteger(config.max_items)||Number(config.max_items)<1||
       Number(config.max_items)>PLAN_LIMITS.maxForeachItems)continue;
    const withData=child.with as Record<string,unknown>|undefined;
    if(withData?.capability!=='github.action'||!withData.action||
       (withData.action as {type?:unknown}).type!=='task')continue;
    for(let i=0;i<Number(config.max_items);i++){
      if(stepId===controller.id+'_'+i+'_'+child.id)
        return {id:stepId,uses:'github.run',needs:controller.needs,with:withData};
    }
  }
  return undefined;
}
