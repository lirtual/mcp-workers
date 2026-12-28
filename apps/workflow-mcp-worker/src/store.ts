import {readFailureNotification,recentFailureNotifications,recordUnconfirmedRunStart} from './failure-notification.ts';
import {validateActionInputValues} from './action-input-schema.ts';
import {resolvePersistedGitHubAction,type PersistedGitHubAttemptIdentity} from './github-action-attempt-inspection.ts';
import {evaluateStepSample,type StepSample} from './step-sample.ts';
import {selectedTaskReport} from './github-action-task-output.ts';
import {resolveWorkflowOutput,workflowOutputInterface} from './workflow-output.ts';
import {checkCloudflarePublicAdmission} from './cloudflare-public-inputs.ts';
import {resolveWorkflowParameters,WorkflowInputError} from './workflow-parameters.ts';
import {hasPublicGitHubInputs,resolvePublicGitHubInputs} from './github-action-public-inputs.ts';
import {REVIEWED_DISPATCH_TOOL,reviewedDispatchReceipt,reviewedWriteArguments} from './mcp-write-contract.ts';
import {asciiLower} from './discovery-query.ts';
import {admittedTriggerType,cronScheduledAt,nextUtcCronAt} from './cron.ts';
import {resolvePublicActionDefinition} from './public-action-definition.ts';
import {needsExplicitCloudflareEffectGrant} from './action-catalog.ts';
import {requestGitHubActionCancellation} from './github-action-cancel.ts';
import {workflowGitHubArtifactReferences} from './github-action-artifacts.ts';
import {compensateCancelledSessions,sagaFailureRequired} from './saga.ts';
import {cancelAwaitedChild} from './child-cancel.ts';
import {ACTIVE_CAPACITY_UNITS_SQL,capacityAdmissionPredicate} from './child-capacity.ts';
import { PRODUCTION_PORTAL_ENDPOINT } from './mcp-public-fetch.ts';
import {reconcilePersistedGitHubActionAttempt} from './github-action-attempt-reconcile.ts';
import {releaseVerifiedSessionSlot,releaseNeverDispatchedSessionSlot,isSingletonSessionPlan} from './github-action-session.ts';
import { discoverGitHubActions } from './github-action-discovery.ts';
import { verifyActionDispatchRef } from './github-action-dispatch-ref.ts';
import {requiresFrozenForeachTaskInputs,validateForeachTaskInputTemplate,isSessionDurationInputRef,validatePublicGitHubInputTemplate,taskStepOutputReference} from './github-action-inputs.ts';
import { reviewedGitHubAction, assertReviewedGitHubAction, assertReviewedGitHubActionIdentity, type ReviewedGitHubAction } from './github-action-review.ts';
import { currentExecutorRepository } from './github-action-catalog.ts';
import {hasHistoricalTaggedGitHubAction,isDynamicMainAction} from './github-action-main.ts';
import {allowsManualStart, hasRetiredPollTrigger, PlanError, canonicalJsonString} from './plan.ts';
import {compilePublicPlan, assertPublicActionSyntax, draftEmailTriggers, previewEmailTriggers, emailDefinitionSuggestion, validateStaticOutputReferences} from './plan-compiler.ts';
import {inspectPlanConfiguration} from './plan-configuration.ts';
import {settleVerifiedAuxiliaryBusiness} from './auxiliary-bark-recovery.ts';
import {observeInstance, recordNativeTerminalObservation, type InstanceObservation, shouldExpireUnconfirmedOutcome, unresolvedNativeTerminalError, OUTCOME_SETTLE_WINDOW_MS} from './instance-observation.ts';
import YAML from 'yaml';
import {reviewedActionDeployment,cloudflareActionManifest,hasRetiredWeixinAction,hasRetiredBarkAction} from './cloudflare-action-contract.ts';
import {publishedRunInterface} from './published-run-interface.ts';
import {isFixedUbuntuPlan} from './owner-ui-contract.ts';
import {cloudflareSelectedFilePlan} from './cloudflare-selected-file.ts';
import {hasRetiredGitHubFileAction} from './github-file-retirement.ts';
import {recordRuntimeApproval} from './runtime-approval.ts';
import {portalAuthorization,changePortalAuthorization} from './portal-authorization.ts';
import type {ActionApproval,CloudflareActionApproval,GitHubActionApproval} from './action-contract.ts';
function draftName(definition:string):string {
  if(!definition || new TextEncoder().encode(definition).byteLength>32768)throw new StateError('definition_too_large');
  try {
    const parsed=YAML.parse(definition,{uniqueKeys:true});
    if(parsed && typeof parsed==='object' && typeof parsed.name==='string' && parsed.name.trim())
      return parsed.name.slice(0,120);
  }catch{}
  return 'Untitled Draft';
}
import type { Plan, Step, ReadonlyOperation, EmailTrigger } from './plan.ts';

export type Env = {
  DB: D1Database;
  MCP_ACCESS_TOKEN: string;
  WORKFLOW_EMAIL_DOMAIN?:string;
  WORKFLOW: {
    create(options:{id:string;params:{run_id:string}}):Promise<unknown>;
    get(id:string):Promise<{status():Promise<{status:string}>;terminate?(options?:{rollback?:boolean}):Promise<void>;sendEvent?(event:{type:string;payload:unknown}):Promise<void>}>;
  };
  REMOTE_CONTROL_OWNER?: {
    listDevices(): Promise<unknown>;
    startSessionCommand(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
      action:string;request_id:string;operation_id:string}):Promise<unknown>;
    sessionOperationStatus(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
      operation_id:string}):Promise<unknown>;
    readSessionCommand(input:{device_id:string;attempt_id:string;run_id:number;run_attempt:number;
      session_id:string}):Promise<unknown>;
  };
  // Enabled only through the explicit selected-Worker production release.
  // Optional, MCP-only machine identity for the pinned Cloudflare MCP Portal.
  MCP_PORTAL_CLIENT_ID?: string;
  MCP_PORTAL_CLIENT_SECRET?: string;
  // The sole approved Portal is fixed by release configuration.
  WORKFLOW_MCP_PORTAL_ENDPOINT?: string;
  // Production GitHub requires explicit opt-in and fixed OIDC/executor pins.
  GITHUB_DISPATCH_TOKEN?: string;
  // Server-owned, read-only Action discovery scopes; no publication or execution grant.
  WORKFLOW_GITHUB_ACTION_IDENTITY?: string;
  // Separate GitHub-issued OIDC audience for immutable Action claims.
  // This is an identity binding, not an execution feature switch.
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE?: string;
  TUNNEL_API_TOKEN?: string;
  SESSION_DOMAIN?: string;
  CLOUDFLARE_ACCOUNT_ID?: string;
  // Optional and inactive until independently authorized configuration.
  // Dedicated reverse-direction key: only the Owner MCP result can decrypt
  // a Runner-sealed Cloudflare claim. Never reuse a generic access token.
  // Current unified Actions service binding.
  ACTIONS?: {
    listActions():Promise<Array<{action_id:string}>>;
    getContract(action_id:string,contract_digest?:string):Promise<{deployment_id:string;contract_digest:string;manifest?:unknown}>;
    execute(action_id:string,input:unknown):Promise<{status:string;input_digest:string}>;
    getReceipt(action_id:string,query:unknown):Promise<{status:string}>;
    getBinding(action_id:string):Promise<{generation:number;ready:boolean}>;
  };
  // Legacy personal direct-target mode requires a separate explicit opt-in.
  // Without it, MCP must have a pinned Portal endpoint at Publish and Run.
};
export type TriggerContext={type:string;source_id:string;source_type:string;event_id?:string;event?:unknown};

export class StateError extends Error {
  code:string;
  constructor(code: string) { super(code); this.code=code; this.name='StateError'; }
}
const now=()=>Date.now();
// 32 Steps with <=64-byte IDs plus Run IDs/status/error metadata fit well
// within the remaining 16 KiB of the 64 KiB MCP response budget.
const MAX_RESULT=48*1024;
// A reserved start older than this window is no longer safe to retry.
// Preserve its identity and report uncertainty instead of holding quota forever.
const START_RECONCILE_WINDOW_MS=10*60*1000;
const safeId=(v:string)=>/^[a-zA-Z0-9_-]{1,128}$/.test(v);
function assertId(v:string){if(!safeId(v))throw new StateError('invalid_id');}
function json(value:unknown):string {
  const string=JSON.stringify(value);
  if(!string||new TextEncoder().encode(string).byteLength>64*1024)throw new StateError('payload_too_large');
  return string;
}
async function digest(s:string):Promise<string>{
  const result=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(s));
  return [...new Uint8Array(result)].map(x=>x.toString(16).padStart(2,'0')).join('');
}
export function cleanError(e:unknown):string {
  if(e instanceof StateError||e instanceof PlanError||e instanceof WorkflowInputError)return e.code;
  // Only our narrowly named discovery failures are safe to expose. Never
  // reflect GitHub response bodies, transport exceptions or request secrets.
  if(e instanceof Error&&/^github_(?:discovery|action_catalog|action_tag_discovery)_[a-z_]{1,40}$/.test(e.message))
    return e.message;
  return 'internal_error';
}
export function limitResult<T>(value:T,maxBytes=MAX_RESULT):T {if(new TextEncoder().encode(JSON.stringify(value)).byteLength>maxBytes)throw new StateError('result_too_large');return value;}
/** Bound optional configuration diagnostics while preserving the full result.
 * Only configuration_issues may be abbreviated; the returned total and marker
 * make an incomplete diagnostic list explicit to the caller. */
export function limitConfigurationIssuesResult<T extends {configuration_issues:unknown[]}>(value:T):
 T|Omit<T,'configuration_issues'>&{configuration_issues:unknown[];configuration_issues_truncated:true;configuration_issues_total:number}{
 if(value.configuration_issues.length===0)return value;
 if(new TextEncoder().encode(JSON.stringify(value)).byteLength<=MAX_RESULT)return value;
 const {configuration_issues,...receipt}=value,total=configuration_issues.length;
 type Truncated=Omit<T,'configuration_issues'>&{
  configuration_issues:unknown[];configuration_issues_truncated:true;configuration_issues_total:number;
 };
 const base={...receipt,configuration_issues_truncated:true as const,configuration_issues_total:total};
 let low=0,high=total;
 let best:Truncated={...base,configuration_issues:[]};
 while(low<=high){
  const count=Math.floor((low+high)/2);
  const candidate:Truncated={...base,configuration_issues:configuration_issues.slice(0,count)};
  if(new TextEncoder().encode(JSON.stringify(candidate)).byteLength<=MAX_RESULT){
   best=candidate;low=count+1;
  }else high=count-1;
 }
 return best;
}
// Run admission enforces the serialized payload limits.
export function serializeRunPayload(inputs:Record<string,unknown>,triggerContext?:TriggerContext){
  const inputJson=json(inputs);
  const triggerContextJson=triggerContext===undefined?null:json(triggerContext);
  if(triggerContextJson!==null)limitResult({trigger_context:triggerContext});
  return {inputJson,triggerContextJson};
}

export function applyStatus(native:string, outcome:string):string {
  if(['succeeded','failed','indeterminate','cancelled'].includes(outcome))return outcome;
  if(native==='waiting')return 'waiting';
  // Native failure alone is not a durable business failure. Reconcile D1 first.
  // Workflows may report platform completion before D1's business outcome is
  // visible to this request. Do not prematurely freeze a still-settling Run.
  if(native==='complete')return outcome;
  return outcome;
}
type WorkflowRow={id:string;name:string;draft:string;draft_revision:number;active_version_id:string|null;state:string;deleted_at:number|null};
type VersionRow={id:string;plan:string;digest:string};
type RunRow={id:string;parent_run_id:string|null;workflow_id:string;version_id:string;instance_id:string;request_digest:string;start_state:string;outcome:string;result:string|null;error_code:string|null;inputs:string;trigger_context:string|null;created_at:number;updated_at:number;native_complete_seen_at:number|null;execution_terminal_proof:string|null};
const SAFE_TRIGGER_ID=/^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
/** Occupancy comes from the immutable current version, not from Drafts.
 * Historical full-address routes reserve an alias only when they already use
 * the native workflow+alias local part; ordinary addresses use exact matching.
 * The same relation is used by preview and the atomic Publish admission. */
function routeAlias(trigger:string):string {
  const address=`json_extract(${trigger}.value,'$.address')`;
  const suffix=`substr(${address},10,instr(${address},'@')-10)`;
  return `COALESCE(json_extract(${trigger}.value,'$.alias'), CASE
    WHEN substr(${address},1,9)='workflow+'
      AND length(${suffix}) BETWEEN 1 AND 55
      AND ${suffix} NOT GLOB '*[^a-z0-9-]*'
      AND ${suffix} NOT LIKE '%--%'
      AND substr(${suffix},1,1)!='-' AND substr(${suffix},-1)!='-'
    THEN ${suffix} END)`;
}
const EMAIL_ROUTE_CONFLICTS_SQL=`FROM workflows ew
  JOIN workflow_versions ev ON ev.id=ew.active_version_id AND ev.workflow_id=ew.id
  JOIN json_each(ev.plan,'$.triggers') et
  JOIN json_each(?) candidate
  WHERE ew.deleted_at IS NULL AND ew.id IS NOT ?
    AND json_extract(et.value,'$.type')='email'
    AND (json_extract(et.value,'$.address')=json_extract(candidate.value,'$.address')
      OR ${routeAlias('et')}=${routeAlias('candidate')})`;
type EmailRouteConflict={
  source_id:string|null;address:string;alias:string|null;workflow_id:string;published_version_id:string;state:string;
};

const workflowView=(row:WorkflowRow)=>({workflow_id:row.id,name:row.name,draft_revision:row.draft_revision,definition:row.draft,published_version_id:row.active_version_id,state:row.state});
type RecentRunSnapshot={run_id:string;published_version_id:string;created_at:number;
  updated_at:number;start_state:string;recorded_outcome:string;error_code:string|null;
  cron_scheduled_at:number|null};
function routeViews(triggers:readonly EmailTrigger[]){
  return triggers.map(t=>({source_id:t.id??null,alias:t.alias??null,address:t.address}));
}
const planEmailTriggers=(plan:Plan)=>(plan.triggers??[]).filter((t):t is EmailTrigger=>t.type==='email');
type WorkflowGetResponse=ReturnType<typeof workflowView>&{
  draft_email_routes?:ReturnType<typeof routeViews>;
  draft_email_issues?:Array<{code:string;path:string;suggestion?:string}>;
  published_email_routes?:ReturnType<typeof routeViews>;
  published_run_interface:ReturnType<typeof publishedRunInterface>|null;
  recent_runs?:RecentRunSnapshot[];
  recent_failure_notifications?:Awaited<ReturnType<typeof recentFailureNotifications>>;
  failure_notification?:true;
  source_checks?:Array<{trigger_id:string;source_type:'http'|'mcp'|'feed';interval_minutes:number;last_checked_at:number|null;status:string;error_code:string|null}>;
};
// A bounded dynamic MCP child requires the same explicit Publish grant as an
// ordinary Step; the compiler has already pinned its exact tool schema.
function approvedMcpSteps(plan:Plan):Array<{with:Record<string,unknown>}>{
  return plan.steps.flatMap(s=>{
    if(s.uses==='mcp.call')return [s];
    if(s.uses!=='flow.foreach'&&s.uses!=='flow.loop')return [];
    const templates=(Array.isArray(s.with.templates)?s.with.templates:[s.with.template]) as
      Array<{uses?:unknown;with?:Record<string,unknown>}|undefined>;
    return templates.filter(t=>t?.uses==='mcp.call'&&!!t.with)
      .map(t=>({with:t!.with!}));
  });
}

/** Include validated dynamic Task templates in the existing exact-source
 * discovery, schema review and explicit owner Publish approval. */
function reviewedGitHubSteps(plan:Plan):Array<{step:Step;path:string}>{
  return plan.steps.flatMap<{step:Step;path:string}>((step,index)=>{
    if(step.uses==='github.run'&&step.with.capability==='github.action')
      return [{step,path:'/steps/'+index+'/with/action'}];
    if(step.uses!=='flow.foreach')return [];
    const children=(Array.isArray(step.with.templates)?step.with.templates:[step.with.template]) as
      Array<{id:string;uses:string;with:Record<string,unknown>}|undefined>;
    return children.flatMap((child,stage)=>
      child?.uses==='github.run'&&child.with?.capability==='github.action'
        ?[{step:{id:child.id,uses:'github.run' as const,needs:step.needs,with:child.with},
           path:'/steps/'+index+'/template/steps/'+stage+'/with/action'}]:[]);
  });
}
export class WorkflowService {
  private env:Env;
  constructor(env:Env){this.env=env;}
  private get db(){return this.env.DB;}
  async list(query?:string){
    const columns='id,name,draft_revision,active_version_id,state';
    const base='SELECT '+columns+' FROM workflows WHERE deleted_at IS NULL';
    const needle=query===undefined?undefined:asciiLower(query);
    const statement=needle===undefined
      ?this.db.prepare(base+' ORDER BY updated_at DESC LIMIT 100')
      :this.db.prepare(base+' AND (instr(lower(id),?)>0 OR instr(lower(name),?)>0)'+
        ' ORDER BY CASE WHEN lower(id)=? THEN 0 WHEN lower(name)=? THEN 1 ELSE 2 END,id COLLATE BINARY LIMIT 101')
        .bind(needle,needle,needle,needle);
    const out=await statement.all<Pick<WorkflowRow,'id'|'name'|'draft_revision'|'active_version_id'|'state'>>();
    if(out.results.length>100)throw new StateError('result_too_large');
    // Four global physical Session slots are independent of the parent
    // Workflow's business outcome. The existing read-only workflow_list is
    // enough to discover a held/uncertain slot and its server-pinned run_id;
    // no separate public Session enumeration capability is necessary.
    const held=await this.db.prepare(`SELECT s.slot,s.run_id,s.step_id,s.state,s.fixed_key,
      s.updated_at,a.state AS attempt_state
      FROM session_executions s
      LEFT JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
      WHERE s.state!='terminated' ORDER BY s.slot LIMIT 4`)
      .all<{slot:number;run_id:string;step_id:string;state:string;fixed_key:string|null;updated_at:number;attempt_state:string|null}>();
    return {workflows:out.results.map(r=>({workflow_id:r.id,name:r.name,draft_revision:r.draft_revision,published_version_id:r.active_version_id,state:r.state})),
      active_sessions:held.results.map(x=>({slot:x.slot,run_id:x.run_id,
        step_id:x.step_id,session_mode:x.fixed_key?'fixed':'temporary',
        recorded_state:x.state,recorded_at:x.updated_at,
        attempt_state:x.attempt_state}))};
  }
  async get(workflow_id:string,recent_runs_limit?:number):Promise<WorkflowGetResponse>{
    assertId(workflow_id);
    if(recent_runs_limit!==undefined&&
      (!Number.isSafeInteger(recent_runs_limit)||recent_runs_limit<1||recent_runs_limit>20))
      throw new StateError('invalid_recent_runs_limit');
    const row=await this.row(workflow_id);
    let response:WorkflowGetResponse;
    if(!row.active_version_id)response={...workflowView(row),published_run_interface:null};
    else{
      const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?')
        .bind(row.active_version_id,workflow_id).first<{plan:string}>();
      if(!version)throw new StateError('published_version_missing');
      let plan:Plan;
      try{plan=JSON.parse(version.plan) as Plan;}catch{throw new StateError('published_plan_invalid');}
      response={...workflowView(row),
        published_run_interface:publishedRunInterface(plan,row.active_version_id),
        ...(planEmailTriggers(plan).length?{published_email_routes:routeViews(planEmailTriggers(plan))}:{}),
        ...(plan.failure_notification===true?{failure_notification:true as const}:{})};
      // Historical snapshots only; no source checks are scheduled or admitted.
      const polls=hasRetiredPollTrigger(plan)?(plan.triggers as unknown as Array<{type:string;id:string;source:{type:string};interval_minutes:number}>).filter(trigger=>trigger.type==='poll'):[];
      if(polls.length){
        const states=await this.db.prepare('SELECT trigger_id,last_checked_at,last_status,last_error FROM source_poll_state WHERE workflow_id=?')
          .bind(workflow_id).all<{trigger_id:string;last_checked_at:number|null;last_status:string;last_error:string|null}>();
        const byId=new Map((states.results??[]).map(state=>[state.trigger_id,state]));
        response.source_checks=polls.map(trigger=>{const state=byId.get(trigger.id);return {
          trigger_id:trigger.id,source_type:trigger.source.type==='http'?'http':trigger.source.type==='mcp'?'mcp':'feed',
          interval_minutes:trigger.interval_minutes,last_checked_at:state?.last_checked_at??null,
          status:state?.last_status??'never_checked',error_code:state?.last_error??null,
        };});
      }
    }
    // Preview only routes, not Steps or external Actions. A configuration error
    // must not hide the immutable published route or break historical inspection.
    try{
      const routes=previewEmailTriggers(row.draft,{receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN,legacyTriggers:draftEmailTriggers(row.draft)});
      if(routes.length)response.draft_email_routes=routeViews(routes);
    }catch(e){
      if(!(e instanceof PlanError))throw e;
      response.draft_email_issues=[{code:e.code,path:e.path,suggestion:emailDefinitionSuggestion(e.code)}];
    }
    if(recent_runs_limit===undefined)return response;
    const recentRuns=await this.db.prepare(`SELECT r.id,r.version_id,r.created_at,r.updated_at,
      r.start_state,r.outcome,r.error_code,r.admission_key,r.parent_run_id,
      CASE WHEN json_valid(v.plan) THEN json_extract(v.plan,'$.triggers') ELSE NULL END AS triggers_json
      FROM runs r LEFT JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
      WHERE r.workflow_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT ?`)
      .bind(workflow_id,recent_runs_limit)
      .all<{id:string;version_id:string;created_at:number;updated_at:number;
        start_state:string;outcome:string;error_code:string|null;admission_key:string|null;parent_run_id:string|null;triggers_json:string|null}>();
    const notifications=await recentFailureNotifications(this.db,workflow_id,recent_runs_limit);
    return {...response,...(notifications.length?{recent_failure_notifications:notifications}:{}),recent_runs:recentRuns.results.map(run=>{
      let triggerType:ReturnType<typeof admittedTriggerType>='other';
      try{
        const triggers=run.triggers_json?JSON.parse(run.triggers_json):undefined;
        if(triggers===undefined||Array.isArray(triggers))triggerType=admittedTriggerType(triggers,run.admission_key,run.created_at,run.parent_run_id);
      }catch{/* Malformed historical Plans cannot establish trigger provenance. */}
      return {
      run_id:run.id,published_version_id:run.version_id,created_at:run.created_at,
      updated_at:run.updated_at,start_state:run.start_state,
      recorded_outcome:run.outcome,error_code:run.error_code,
      ...(triggerType==='email'?{trigger_type:'email'}:{}),
      cron_scheduled_at:triggerType==='cron'?cronScheduledAt(run.admission_key,run.created_at):null,
    };})};
  }
  /** Bounded Owner UI read. Recent history and unsettled work are separate so
   * an old still-running Run or held Session cannot disappear below history. */
  async ownerUiWorkflow(workflow_id:string){
    assertId(workflow_id);
    const workflow=await this.get(workflow_id,5);
    const activeRuns=(await this.db.prepare(`SELECT id AS run_id,version_id AS published_version_id,
      start_state,outcome AS recorded_outcome,error_code,created_at,updated_at
      FROM runs WHERE workflow_id=? AND
        (outcome IN ('queued','running') OR start_state IN ('reserved','start_unknown'))
      ORDER BY updated_at DESC,id DESC LIMIT 16`)
      .bind(workflow_id).all()).results;
    const activeRows=(await this.db.prepare(`SELECT s.run_id,s.step_id,s.slot,s.state AS recorded_state,
      s.fixed_key,r.workflow_id
      FROM session_executions s JOIN runs r ON r.id=s.run_id
      WHERE r.workflow_id=? AND s.state!='terminated'
      ORDER BY s.updated_at DESC,s.run_id,s.step_id LIMIT 5`)
      .bind(workflow_id).all<{run_id:string;step_id:string;slot:number;recorded_state:string;fixed_key:string|null;workflow_id:string}>()).results;
    const runIds=[...new Set(activeRows.map(row=>row.run_id))];
    const sessionRuns=[];
    for(const run_id of runIds){
      try{
        const snapshot=await this.status(run_id) as Record<string,unknown>;
        const sessions=Array.isArray(snapshot.sessions)?snapshot.sessions:[];
        sessionRuns.push({run_id,sessions:sessions.map((session:any)=>({
          ...session,
          slot:activeRows.find(row=>row.run_id===run_id&&row.step_id===session.step_id)?.slot,
        }))});
      }catch{
        // A failure to inspect one physical Session does not hide the selected
        // Workflow, its Run history, or the last durable Session facts.
        sessionRuns.push({run_id,status:'unavailable',sessions:activeRows.filter(row=>row.run_id===run_id)
          .map(row=>({step_id:row.step_id,recorded_state:row.recorded_state,
            session_mode:row.fixed_key?'fixed':'temporary',slot:row.slot,status:'unavailable'}))});
      }
    }
    let is_fixed_ubuntu=false,is_singleton_session=false;
    // Read the same immutable version as get(), not a potentially republished version.
    const row=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?')
      .bind(workflow.published_version_id,workflow_id).first<{plan:string}>();
    if(row){try{const plan=JSON.parse(row.plan);is_fixed_ubuntu=isFixedUbuntuPlan(plan);is_singleton_session=isSingletonSessionPlan(plan);}catch{}}
    return {...workflow,
      active_runs:activeRuns,
      active_sessions:activeRows.map(({workflow_id:_workflow_id,...session})=>session),
      session_runs:sessionRuns,
      is_fixed_ubuntu,is_singleton_session,
      manual_admission_allowed:workflow.published_run_interface?.manual_admission_allowed===true,
    };
  }
  /** Existing fixed Ubuntu holders are reused by the Owner page and may only
   * leave through the normal Session Stop lifecycle. */
  async ownerExistingFixedUbuntuSessionRun(workflow_id:string,expected_published_version_id?:string):Promise<string|null>{
    assertId(workflow_id);
    const row=await this.db.prepare(`SELECT v.plan,w.active_version_id FROM workflows w
      JOIN workflow_versions v ON v.workflow_id=w.id AND v.id=w.active_version_id
      WHERE w.id=? AND w.deleted_at IS NULL`).bind(workflow_id).first<{plan:string;active_version_id:string}>();
    if(!row)return null;
    if(expected_published_version_id&&row.active_version_id!==expected_published_version_id)
      throw new StateError('published_version_changed');
    let fixed=false;try{const plan=JSON.parse(row.plan);fixed=isFixedUbuntuPlan(plan)&&allowsManualStart(plan);}catch{}
    if(!fixed)return null;
    const sessions=await this.db.prepare(`SELECT s.run_id FROM session_executions s
      JOIN runs r ON r.id=s.run_id WHERE r.workflow_id=? AND s.state!='terminated'
      ORDER BY s.updated_at DESC,s.run_id LIMIT 2`).bind(workflow_id).all<{run_id:string}>();
    if(sessions.results.length>1)throw new StateError('fixed_ubuntu_session_ambiguous');
    return sessions.results[0]?.run_id??null;
  }
  /** Prevent the Owner UI's generic cancellation control from bypassing the
   * normal Stop path for a still-held fixed Ubuntu Session. */
  async ownerIsActiveFixedUbuntuSessionStep(run_id:string,step_id:string):Promise<boolean>{
    assertId(run_id);assertId(step_id);
    const row=await this.db.prepare(`SELECT s.state,v.plan FROM session_executions s
      JOIN runs r ON r.id=s.run_id JOIN workflow_versions v ON v.id=r.version_id
      WHERE s.run_id=? AND s.step_id=?`).bind(run_id,step_id).first<{state:string;plan:string}>();
    if(!row||row.state==='terminated')return false;
    try{return isFixedUbuntuPlan(JSON.parse(row.plan));}catch{return false;}
  }
  /** Owner UI inventory; unlike workflow_get, this carries list-limit evidence. */
  async ownerUiInventory(query?:string){
    if(query!==undefined&&(typeof query!=='string'||!query.trim()||query.length>128))
      throw new StateError('invalid_query');
    const columns='w.id,w.name,w.draft_revision,w.active_version_id,w.state,v.plan';
    const needle=query===undefined?undefined:asciiLower(query);
    const base='SELECT '+columns+' FROM workflows w LEFT JOIN workflow_versions v ON v.id=w.active_version_id AND v.workflow_id=w.id WHERE w.deleted_at IS NULL';
    const statement=needle===undefined
      ?this.db.prepare(base+' ORDER BY w.updated_at DESC LIMIT 101')
      :this.db.prepare(base+' AND (instr(lower(w.id),?)>0 OR instr(lower(w.name),?)>0)'+
        ' ORDER BY CASE WHEN lower(w.id)=? THEN 0 WHEN lower(w.name)=? THEN 1 ELSE 2 END,w.id COLLATE BINARY LIMIT 101')
        .bind(needle,needle,needle,needle);
    const rows=await statement.all<Pick<WorkflowRow,'id'|'name'|'draft_revision'|'active_version_id'|'state'>&{plan:string|null}>();
    if(needle!==undefined&&rows.results.length>100)throw new StateError('result_too_large');
    const truncated=needle===undefined&&rows.results.length>100;
    const activeRuns=(await this.db.prepare(`SELECT r.id AS run_id,r.workflow_id,w.name,
      r.version_id AS published_version_id,r.start_state,r.outcome AS recorded_outcome,
      r.error_code,r.created_at,r.updated_at
      FROM runs r JOIN workflows w ON w.id=r.workflow_id
      WHERE w.deleted_at IS NULL AND
        (r.outcome IN ('queued','running') OR r.start_state IN ('reserved','start_unknown'))
      ORDER BY r.updated_at DESC,r.id DESC LIMIT 16`).all()).results;
    const activeSessions=(await this.db.prepare(`SELECT s.slot,s.run_id,r.workflow_id,w.name,
      s.step_id,s.state AS recorded_state,s.fixed_key,s.updated_at,s.deadline_at,a.state AS attempt_state,a.attempt_id,a.owner_run_id AS github_run_id,a.owner_run_attempt AS github_run_attempt
      FROM session_executions s JOIN runs r ON r.id=s.run_id
      JOIN workflows w ON w.id=r.workflow_id
      LEFT JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
      WHERE w.deleted_at IS NULL AND s.state!='terminated'
      ORDER BY s.slot LIMIT 4`).all<{slot:number;run_id:string;workflow_id:string;name:string;
        step_id:string;recorded_state:string;fixed_key:string|null;updated_at:number;deadline_at:number|null;attempt_state:string|null;attempt_id:string|null;github_run_id:number|null;github_run_attempt:number|null}>()).results;
    // Active work remains visible outside the search window, with the same
    // Published Plan projection as matching workflows. At most 20 extra IDs.
    const visibleRows=rows.results.slice(0,100);
    const ids=new Set(visibleRows.map(row=>row.id));
    const extra=[...new Set([...activeRuns,...activeSessions].map(row=>String(row.workflow_id)))].filter(id=>!ids.has(id));
    if(extra.length){
      const additional=await this.db.prepare(base+' AND w.id IN ('+extra.map(()=>'?').join(',')+')')
        .bind(...extra).all<Pick<WorkflowRow,'id'|'name'|'draft_revision'|'active_version_id'|'state'>&{plan:string|null}>();
      visibleRows.push(...additional.results);
    }
    const inventoryNow=Date.now();
    const workflows=visibleRows.map(row=>{
      let is_singleton_session=false,manual_admission_allowed=false,trigger_types:string[]=[],next_cron_at:number|null=null;
      if(row.plan)try{
        const plan=JSON.parse(row.plan) as Plan;
        is_singleton_session=isSingletonSessionPlan(plan);
        manual_admission_allowed=allowsManualStart(plan);
        const triggers=Array.isArray(plan.triggers)?plan.triggers:[];
        const types=new Set(triggers.map(trigger=>trigger.type));
        const triggerOrder=['manual','cron','webhook','github_event','email'] as const;
        trigger_types=triggerOrder.filter(type=>types.has(type));
        if(row.state==='active'){
          const nextTimes=triggers.flatMap(trigger=>{
            if(trigger.type!=='cron')return [];
            try{const next=nextUtcCronAt(trigger.schedule,inventoryNow);return next===null?[]:[next];}
            catch{return [];}
          });
          if(nextTimes.length)next_cron_at=Math.min(...nextTimes);
        }
      }catch{/* An invalid historical Published Plan cannot establish trigger metadata. */}
      return {workflow_id:row.id,name:row.name,draft_revision:row.draft_revision,
        published_version_id:row.active_version_id,state:row.state,is_singleton_session,
        manual_admission_allowed,trigger_types,next_cron_at};
    });
    return {workflows,active_runs:activeRuns,
      active_sessions:activeSessions.map(({fixed_key,...session})=>({...session,
        session_mode:fixed_key?'fixed':'temporary'})),truncated};
  }
  /** Owner UI view over the existing Published Plan, Run and Session records. */
  async ownerUbuntuSnapshot(){
    const rows=await this.db.prepare(`SELECT w.id,w.name,w.state,w.active_version_id,v.plan
      FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.id=w.active_version_id
      WHERE w.deleted_at IS NULL`).all<{
        id:string;name:string;state:string;active_version_id:string;plan:string;
      }>();
    const plans=rows.results.filter(row=>{
      try{return isFixedUbuntuPlan(JSON.parse(row.plan));}catch{return false;}
    });
    if(plans.length!==1)throw new StateError(plans.length?'fixed_ubuntu_plan_ambiguous':'fixed_ubuntu_plan_unavailable');
    const selected=plans[0]!;
    const meta=await this.get(selected.id,5);
    const active=(await this.db.prepare(`SELECT s.run_id,s.step_id,s.state,s.fixed_key,
        a.attempt_id,a.candidate_run_id,a.candidate_run_attempt
      FROM session_executions s JOIN runs r ON r.id=s.run_id
      LEFT JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
      WHERE r.workflow_id=? AND s.state!='terminated' ORDER BY s.updated_at DESC LIMIT 2`)
      .bind(selected.id).all<{run_id:string;step_id:string;state:string;fixed_key:string|null;
        attempt_id:string|null;candidate_run_id:number|null;candidate_run_attempt:number|null}>()).results;
    if(active.length>1)throw new StateError('fixed_ubuntu_session_ambiguous');
    let session:Record<string,unknown>|null=null;
    if(active[0]){
      const record=active[0];
      const result=await this.status(record.run_id) as {sessions?:Array<Record<string,unknown>>};
      const current=result.sessions?.find(item=>item.step_id===record.step_id);
      // status() performs the authoritative terminal reconciliation. Keep its
      // state and Attempt instead of overwriting them with this older row.
      if(current)session={...current,run_id:record.run_id,step_id:record.step_id};
    }
    const all=await this.list();
    return {
      workflow:{workflow_id:selected.id,name:selected.name,state:selected.state,
        published_version_id:selected.active_version_id},
      recent_runs:meta.recent_runs??[],session,
      slots:all.active_sessions,
    };
  }
  /** Resolve an Owner page's lost start acknowledgment without replaying or
   * reconciling the Workflow. The private adapter returns no admission key or
   * submitted inputs; the D1 Run row remains the only lookup authority. */
  async ownerRunByAdmissionKey(workflow_id:string,admission_key:string){
    assertId(workflow_id);
    if(!safeId(admission_key))throw new StateError('invalid_idempotency_key');
    const row=await this.db.prepare(`SELECT id,version_id,start_state,outcome,error_code,result
      FROM runs WHERE workflow_id=? AND parent_run_id IS NULL AND admission_key=?`)
      .bind(workflow_id,admission_key).first<{id:string;version_id:string;start_state:string;
        outcome:string;error_code:string|null;result:string|null}>();
    if(!row)return null;
    let result:unknown=null;
    if(row.result!==null){
      try{result=JSON.parse(row.result);}catch{throw new StateError('run_result_invalid');}
    }
    return limitResult({run_id:row.id,published_version_id:row.version_id,
      start_state:row.start_state,recorded_outcome:row.outcome,
      error_code:row.error_code,result},MAX_RESULT);
  }
  async ownerRunStartByAdmissionKey(workflow_id:string,admission_key:string){
    assertId(workflow_id);
    if(!safeId(admission_key))throw new StateError('invalid_idempotency_key');
    const row=await this.db.prepare('SELECT id,version_id,start_state,outcome,error_code FROM runs WHERE workflow_id=? AND parent_run_id IS NULL AND admission_key=?')
      .bind(workflow_id,admission_key).first<{id:string;version_id:string;start_state:string;outcome:string;error_code:string|null}>();
    return row?{run_id:row.id,published_version_id:row.version_id,start_state:row.start_state,
      recorded_outcome:row.outcome,error_code:row.error_code}:null;
  }
  private async row(id:string){const row=await this.db.prepare('SELECT * FROM workflows WHERE id=? AND deleted_at IS NULL').bind(id).first<WorkflowRow>();if(!row)throw new StateError('workflow_not_found');return row;}
  async create(definition:string){
    assertPublicActionSyntax(definition,{receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN});
    const name=draftName(definition);
    const id=crypto.randomUUID(),time=now();
    await this.db.prepare('INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at) VALUES(?,?,?,1,\'draft\',?,?)').bind(id,name,definition,time,time).run();
    return {workflow_id:id,draft_revision:1,state:'draft'};
  }
  async update(workflow_id:string,expected_revision:number,definition:string){
    assertId(workflow_id);if(!Number.isSafeInteger(expected_revision)||expected_revision<1)throw new StateError('invalid_revision');
    // Only an existing legacy source/address pair can survive cutover. A new
    // workflow or an inline definition cannot claim this migration exception.
    const requested=draftEmailTriggers(definition);
    if(requested.length){
      const base=await this.row(workflow_id);
      if(base.draft_revision!==expected_revision)throw new StateError('revision_conflict');
      const prior=draftEmailTriggers(base.draft);
      if(base.active_version_id&&requested.some(t=>!prior.some(p=>p.id===t.id&&p.address===t.address))){
        const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?')
          .bind(base.active_version_id,workflow_id).first<{plan:string}>();
        if(version)prior.push(...planEmailTriggers(JSON.parse(version.plan) as Plan).filter(t=>t.alias===undefined));
      }
      assertPublicActionSyntax(definition,{receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN,legacyTriggers:prior});
    }else assertPublicActionSyntax(definition,{receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN});
    const name=draftName(definition);
    const x=await this.db.prepare('UPDATE workflows SET draft=?,name=?,draft_revision=draft_revision+1,updated_at=? WHERE id=? AND draft_revision=? AND deleted_at IS NULL').bind(definition,name,now(),workflow_id,expected_revision).run();
    if(!x.meta.changes) {await this.row(workflow_id);throw new StateError('revision_conflict');}
    return {workflow_id,draft_revision:expected_revision+1};
  }
  private async checkedGitHubActions(plan:Plan):Promise<ReviewedGitHubAction[]> {
    const actions=reviewedGitHubSteps(plan);
    if(!actions.length)return [];
    const token=this.env.GITHUB_DISPATCH_TOKEN;
    if(!token)throw new PlanError('github_action_token_missing','/steps');
    const grant=currentExecutorRepository(this.env.WORKFLOW_GITHUB_ACTION_IDENTITY);
    const approved:ReviewedGitHubAction[]=[];
    for(const {step,path} of actions){
      const raw=step.with.action as Record<string,unknown>;
      const expected:ReviewedGitHubAction={
        repository:raw.repository as string,repositoryId:raw.repositoryId as number,
        workflowId:raw.workflowId as number,workflowPath:raw.workflowPath as string,
        commitSha:raw.commitSha as string,type:raw.type as 'task'|'session',
        contractDigest:raw.contractDigest as string,
      };
      if(!grant||grant.repository!==expected.repository||
        grant.repositoryId!==expected.repositoryId)
        throw new PlanError('github_action_repository_not_approved',path+'/repository');
      // Discovery follows the current default branch, but validation and
      // Publish must re-read the exact SHA approved in this Draft. A newer
      // default-branch commit must not invalidate an immutable old review.
      let discovered:Awaited<ReturnType<typeof discoverGitHubActions>>;
      try{discovered=await discoverGitHubActions({...grant,token,commitSha:expected.commitSha,
        workflowId:expected.workflowId,workflowPath:expected.workflowPath});}
      catch{throw new PlanError('github_action_discovery_unavailable',path+'/commitSha');}
      const candidate=discovered.find(d=>d.workflowId===expected.workflowId&&d.workflowPath===expected.workflowPath);
      if(!candidate)throw new PlanError('github_action_not_found',path+'/workflowPath');
      try{
        const given=raw.inputs as Record<string,unknown>;
        const isDynamic=path.includes('/template/steps/0/')&&requiresFrozenForeachTaskInputs(given);
        if(isDynamic){
          await assertReviewedGitHubActionIdentity(expected,candidate,this.env.WORKFLOW_GITHUB_ACTION_IDENTITY);
          validateForeachTaskInputTemplate(candidate.contract,given);
        }else if(!path.includes('/template/')&&(plan.parameters!==undefined||
          Object.values(given).some(value=>taskStepOutputReference(value)!==null))){
          await assertReviewedGitHubActionIdentity(expected,candidate,this.env.WORKFLOW_GITHUB_ACTION_IDENTITY);
          validatePublicGitHubInputTemplate(candidate.contract,given,plan.parameters??{},step.needs,expected.workflowPath);
        }else{
          const validated=expected.type==='session'?{
            ...given,
            ...(isSessionDurationInputRef(given.duration_minutes)?{duration_minutes:plan.inputs?.duration_minutes}:{}),
          }:given;
          await assertReviewedGitHubAction(expected,candidate,this.env.WORKFLOW_GITHUB_ACTION_IDENTITY,validated);
        }
        if(!path.includes('/template/')){
          // Only a source re-fetched at the reviewed GitHub SHA supplies output fields.
          plan.github_dynamic_input_contracts??={};
          plan.github_dynamic_input_contracts[step.id]=candidate.contract;
        }
        if(path.includes('/template/')){
          const controller=plan.steps[Number(path.split('/')[2])];
          if(!controller||controller.uses!=='flow.foreach'||candidate.contract.type!=='task')
            throw Error('unexpected_controller');
          plan.github_dynamic_input_contracts??={};
          plan.github_dynamic_input_contracts[controller.id]=candidate.contract;
        }
      }catch{throw new PlanError('github_action_contract_or_inputs_changed',path+'/inputs');}
      // A live branch is allowed only for the five named business Plans.
      // Publish still verifies the exact reviewed initial commit and contract.
      if(raw.ref!=='refs/heads/main')
        throw new PlanError('github_action_requires_current_main',path+'/ref');
      if(candidate.contract.publicMain!==true||
         !isDynamicMainAction(expected,raw.ref,plan.name))
        throw new PlanError('github_action_main_not_allowed',path+'/ref');
      try{await verifyActionDispatchRef(expected,raw.ref as string,token);}
      catch(error){
        const mismatch=error instanceof Error&&error.message==='github_action_ref_mismatch';
        throw new PlanError(mismatch?'github_action_ref_mismatch':'github_action_ref_unconfirmed',path+'/ref');
      }
      approved.push(await reviewedGitHubAction(candidate));
    }
    await validateStaticOutputReferences(plan.steps,plan.cloudflare_action_contracts,
      plan.github_dynamic_input_contracts,plan.expressions==='extended');
    return approved;
  }
  private async checkedChildWorkflows(plan:Plan,parentId?:string){
    const child=plan.steps.find(s=>s.uses==='flow.child');
    if(!child)return [];
    const id=child.with.workflow_id as string,version=child.with.version_id as string;
    if(parentId===id)throw new PlanError('child_self_invocation','/steps');
    const row=await this.db.prepare(`SELECT w.state,w.active_version_id,v.digest,v.plan
      FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.id=?
      WHERE w.id=? AND w.deleted_at IS NULL`).bind(version,id).first<{state:string;active_version_id:string|null;digest:string;plan:string}>();
    if(!row||row.state!=='active'||row.active_version_id!==version)
      throw new PlanError('child_version_not_active','/steps');
    let childPlan:Plan;
    try{childPlan=JSON.parse(row.plan) as Plan;}catch{throw new PlanError('invalid_child_publication','/steps');}
    if(!Array.isArray(childPlan.steps)||childPlan.steps.some(s=>s.uses==='flow.child'))
      throw new PlanError('child_nesting_unsupported','/steps');
    if(hasRetiredPollTrigger(childPlan))throw new PlanError('poll_trigger_retired','/steps');
    if(hasRetiredGitHubFileAction(childPlan))throw new PlanError('github_file_action_retired','/steps');
    if(hasRetiredBarkAction(childPlan))throw new PlanError('bark_action_retired','/steps');
    if(hasRetiredWeixinAction(childPlan))
      throw new PlanError('weixin_action_retired','/steps');
    // Until child cancellation/physical terminal propagation has independent
    // evidence, a child must not launch a GitHub Task or Session whose
    // physical lifecycle might outlast the child Workflow.
    if(childPlan.steps.some(s=>s.uses==='github.run'||s.uses==='http.request'||
      (s.uses==='flow.foreach'&&
        (Array.isArray(s.with.templates)?s.with.templates:[s.with.template])
          .some((x:unknown)=>x!==null&&typeof x==='object'&&
            (x as {uses?:unknown}).uses==='github.run'))))
      throw new PlanError('child_external_action_unsupported','/steps');
    return [{workflow_id:id,version_id:version,digest:row.digest}];
  }
  /** Review the actual Provider effects, including the opt-in lifecycle effect.
   * Failure notification is not a DAG Step and never expands the ordinary
   * Cloudflare Step combinations. A previously auto-granted Bark Step cannot
   * implicitly authorize the additional lifecycle effect. */
  private async reviewCloudflareEffects(plan:Plan,requireLive:boolean,
    inspected:ReadonlyArray<{action_id:string;contract_digest:string;deployment_id:string}>=[]){
    const provider=this.env.ACTIONS;
    if(requireLive&&!provider)throw new StateError('cloudflare_provider_not_configured');
    const manifests=await Promise.all(plan.steps.filter(s=>s.uses==='action.run').map(async s=>
      (plan.cloudflare_action_contracts?.[s.id]??await cloudflareActionManifest(
        s.with.action==='weixin.notify_download'?'download':s.with.provider==='bark'?'bark':
        s.with.action==='litterbox.upload_file'?'litterbox':'unified-generic')) as Record<string,any>));
    const failure=plan.failure_notification===true?await cloudflareActionManifest('bark'):null;
    if(failure)manifests.push(failure);
    // Each Step retains its sealed contract and independent invocation. Review
    // an exact effect once per request; the live deployment is resolved below.
    const uniqueManifests=[...new Map(manifests.map(manifest=>[
      JSON.stringify([manifest.provider,manifest.action,manifest.contract_digest]),manifest,
    ])).values()];
    return Promise.all(uniqueManifests.map(async manifest=>{
      // Validate may reuse only the exact contract inspected by this request.
      // Publish always retains its independent live pinned lookup.
      const evidence=!requireLive?inspected.find(x=>x.action_id===manifest.action&&
        x.contract_digest===manifest.contract_digest):undefined;
      let deployment=reviewedActionDeployment(evidence,manifest.contract_digest);
      if(!deployment){
        let live=null;
        try{live=provider?await provider.getContract(manifest.action,manifest.contract_digest):null;}
        catch{if(requireLive)throw new StateError('cloudflare_provider_identity_unconfirmed');}
        deployment=reviewedActionDeployment(live,manifest.contract_digest);
      }
      if(requireLive&&!deployment)throw new StateError('cloudflare_provider_identity_mismatch');
      return {explicit:Boolean(failure&&manifest.action===failure.action&&
        manifest.contract_digest===failure.contract_digest)||needsExplicitCloudflareEffectGrant(manifest),
        grant:{executor:'cloudflare' as const,provider:manifest.provider as string,action:manifest.action as string,
          contract_digest:manifest.contract_digest as string,deployment_id:deployment}};
    }));
  }
  async validate(workflow_id:string,revision:number,sample?:StepSample){
    assertId(workflow_id);const row=await this.row(workflow_id);
    if(row.draft_revision!==revision)throw new StateError('revision_conflict');
    return this.checkDefinition(row.draft,sample,row);
  }
  /** Validate without creating a Draft or writing D1. Both entrypoints share
   * the exact compiler and reviewed GitHub Action contract. */
  async validateDefinition(definition:string,sample?:StepSample){
    return this.checkDefinition(definition,sample);
  }
  private async checkDefinition(definition:string,sample?:StepSample,owner?:WorkflowRow){
    try {
      const resolved=await resolvePublicActionDefinition(definition,this.env);
      const {digest,plan}=await compilePublicPlan(resolved.definition,resolved.manifests,{
        receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN,legacyTriggers:owner?draftEmailTriggers(owner.draft):[],
      });
      const emailRoutes=routeViews(planEmailTriggers(plan));
      if(emailRoutes.length){
        const conflicts=await this.emailRouteConflicts(plan,owner?.id);
        if(conflicts.length)return {valid:false as const,digest,email_routes:emailRoutes,email_conflicts:conflicts,
          issues:conflicts.map(c=>{
            const index=plan.triggers!.findIndex(t=>t.type==='email'&&t.address===c.address);
            return {code:'email_route_conflict',path:'/triggers/'+index+'/'+(c.alias?'alias':'address'),
              message:'This email route is already held by another Published Workflow.',
              suggestion:'Choose an unused alias (for example: daily-report) and validate again.'};
          })};
      }
      const reviewedGitHubActions=await this.checkedGitHubActions(plan);
      const configuration=inspectPlanConfiguration(plan,this.env);
      resolveWorkflowOutput(plan);
      const reviewedCloudflare=await this.reviewCloudflareEffects(plan,false,resolved.cloudflareContracts);
      const githubApprovals:GitHubActionApproval[]=reviewedGitHubActions.map(action=>({
        executor:'github',repository:action.repository,repository_id:action.repositoryId,
        workflow_id:action.workflowId,workflow_path:action.workflowPath,
        commit_sha:action.commitSha,type:action.type,contract_digest:action.contractDigest}));
      const cloudflareApprovals:CloudflareActionApproval[]=reviewedCloudflare.map(({grant})=>({
        executor:'cloudflare',action_id:grant.action,provider:grant.provider,
        contract_digest:grant.contract_digest,deployment_id:grant.deployment_id}));
      const reviewed_actions:ActionApproval[]=[...githubApprovals,...cloudflareApprovals];
      const required_action_approvals:ActionApproval[]=[...githubApprovals,
        ...reviewedCloudflare.filter(x=>x.explicit).map(({grant})=>({
          executor:'cloudflare' as const,action_id:grant.action,provider:grant.provider,
          contract_digest:grant.contract_digest,deployment_id:grant.deployment_id}))];
      const required_children=await this.checkedChildWorkflows(plan);
      const required_approvals=[...new Map(approvedMcpSteps(plan).map(s=>{
        const grant:ReadonlyOperation={endpoint:s.with.endpoint as string,tool:s.with.tool as string,
          scope:s.with.scope as 'read'|'write',schema_digest:s.with.schema_digest as string};
        return [JSON.stringify(grant),grant] as const;
      })).values()];
      const hasHttp=plan.steps.some(s=>s.uses==='http.request');
      return limitConfigurationIssuesResult({valid:true,digest,steps:plan.steps.length,issues:[],
        ...(emailRoutes.length?{email_routes:emailRoutes}:{}),
        configuration_issues:configuration.configuration_issues,...workflowOutputInterface(plan),
        ...(sample===undefined?{}:{sample:await evaluateStepSample(plan,sample,limitResult)}),
        ...(plan.failure_notification===true?{failure_notification:{provider:'bark',effect:'send_to_configured_owner_only'}}:{}),
        ...(required_children.length?{required_children}:{}),
        ...(plan.steps.some(s=>s.approval?.required)?{approval_gates:plan.steps.filter(s=>s.approval?.required).map(s=>({step_id:s.id,when:'before_dispatch',binding:['run_id','step_id','published_version_id'],timeout_seconds:600}))}:{}),
        contract_validation:hasHttp?'http_runtime_request_unverified':reviewedCloudflare.length?
          'cloudflare_contract_pinned_provider_unverified':required_approvals.length?
          'mcp_schema_pinned_live_call_unverified':'compiler_and_github_revision_verified',
        ...(reviewed_actions.length?{reviewed_actions}:{}),
        ...(configuration.required_configuration?{required_configuration:configuration.required_configuration}:{}),
        ...(required_action_approvals.length?{required_action_approvals}:{}),
        ...(required_approvals.length?{required_approvals,
          ...(required_approvals.some(x=>x.scope==='write')?{requires_mcp_write_execution_approval:true}:{})}:{}),
        ...(plan.saga?{saga:{on:plan.saga.on,compensations:plan.steps.filter(s=>s.compensate).map(s=>({step_id:s.id,kind:s.compensate!.kind,source:'approved_github_session'})),acid_rollback:false},requires_saga_compensation_approval:true}:{})});
    }catch(error){
      if(!(error instanceof PlanError))throw error;
      // Never reflect raw YAML, user keys, credentials or upstream errors.
      // Compiler-supplied paths are only for known, safe schema locations.
      const code=error.message.split(':',1)[0];
      const path=error.path!=='/'?error.path:
        code==='invalid_version'?'/version':
        code==='invalid_name'?'/name':
        code==='invalid_inputs'||code==='too_many_inputs'?'/inputs':
        ['invalid_step_count','invalid_step','invalid_step_id','unsupported_capability',
         'approval_not_applicable','multiple_approval_gates_unsupported','invalid_runtime_approval',
         'invalid_step_arguments','invalid_dependencies','cyclic_dependencies',
         'excessive_parallelism','invalid_reference','invalid_step_reference'].includes(code)?'/steps':'/';
      const suggestion=emailDefinitionSuggestion(code)??(['invalid_foreach_limit','invalid_foreach_items','invalid_foreach_template',
        'unsupported_foreach_template','unsupported_foreach_action','unsupported_foreach_inputs'].includes(code)?
        'Use flow: foreach with max_items 1 to 8 and one result.emit, approved read-only mcp.call or reviewed github.run Task template. GitHub Task inputs may use exact current-item refs only when the reviewed provider contract is pinned and every value is type-checked before dispatch; Sessions and nesting remain unsupported.':
        ['invalid_repeat_count','invalid_repeat_template','unsupported_flow'].includes(code)?
        'Use flow: repeat with a literal times integer from 1 to 8 and one template Action; nested/dynamic loops are not supported. All expanded Steps must fit the maxSteps limit.':
        code.startsWith('invalid_github_event_')||code==='unsupported_github_event'?
        'Use one push event with an exact repository name/id, branch ref and trusted .github/workflows/*.yml relay; declare inputs.github and consult the Workflow Skill and validate the Draft.':
        ['unsupported_trigger','invalid_triggers','manual_trigger_required','duplicate_manual_trigger','missing_triggers'].includes(code)?
        'Declare at least one supported manual, Cron, Webhook, Email or GitHub event trigger in /triggers. A manual trigger may appear once.':
        code==='invalid_cron_schedule'?
        'Use one supported five-field UTC Cron schedule in the Workflow Skill; no timezone or Quartz extensions.':
        code==='invalid_webhook_token_hash'?
        'Use only the lowercase SHA-256 hex digest of a securely random 32-byte Webhook bearer token; never include the raw token in a Draft.':
        code==='unsupported_capability'?
        'Use the Workflow Skill and workflow_action_list for external Actions.':
        code==='unsupported_field'?
        'Remove the unsupported field; consult the Workflow Skill and workflow_validate.':
        ['unknown_output_field','incompatible_output_type'].includes(code)?
        'Use a field and type declared by the source Step; inspect a literal result.emit output or the trusted Action output schema. Unknown dynamic outputs cannot be statically confirmed.':
        ['invalid_reference','invalid_step_reference'].includes(code)?
        'Reference inputs or a declared dependency Step output/status.':
        code==='invalid_yaml_or_json'?
        'Submit valid YAML or JSON without duplicate keys.':
        ['invalid_step_count','excessive_parallelism','too_many_inputs'].includes(code)?
        'Reduce the definition to the limits enforced by workflow_validate.':
        ['github_action_ref_mismatch','github_action_ref_unconfirmed'].includes(code)?
        'Use the currently reviewed GitHub executor ref (refs/heads/main); dispatch independently verifies the exact main SHA and successful CI.':
        ['github_action_contract_or_inputs_changed','github_action_not_found'].includes(code)?
        'Rediscover the released Action contract and inputs with workflow_action_list.':
        code==='github_action_repository_not_approved'?
        'Select a repository already authorized by the Workflow server.':
        undefined);
      return {valid:false,issues:[{code,path,
        message:'Workflow definition rejected: '+code,
        ...(suggestion?{suggestion}:{})}]};
    }
  }
  async portalConnectionStatus(){return portalAuthorization(this.db);}
  async portalConnectionRevoke(){return changePortalAuthorization(this.db,'revoke');}
  async portalConnectionEnable(){return changePortalAuthorization(this.db,'enable');}
  async emailRouteConflicts(plan:Plan,workflow_id?:string):Promise<EmailRouteConflict[]>{
    const triggers=plan.triggers?.filter(trigger=>trigger.type==='email')??[];
    if(!triggers.length)return [];
    const {results}=await this.db.prepare(`SELECT DISTINCT
      json_extract(candidate.value,'$.id') AS source_id,
      json_extract(candidate.value,'$.address') AS address,
      ${routeAlias('candidate')} AS alias,
      ew.id AS workflow_id,ev.id AS published_version_id,ew.state
      ${EMAIL_ROUTE_CONFLICTS_SQL}`).bind(JSON.stringify(triggers),workflow_id??null).all<EmailRouteConflict>();
    return results;
  }
  /** Owner Publish authorizes HTTP. MCP and other reviewed Actions retain
   * their existing independent grants and contract checks. */
  async publishReviewed(workflow_id:string,expected_revision:number,options:{
    expected_digest?:string;approved_operations?:ReadonlyOperation[];accept_target_risks?:boolean;
    approved_actions?:ActionApproval[];
    approve_mcp_write_execution?:boolean;approve_saga_compensation?:boolean;
  }={}){
    assertId(workflow_id);
    const row=await this.row(workflow_id);
    if(row.draft_revision!==expected_revision)throw new StateError('revision_conflict');
    // One catalog read. Do not validate() first: that scans GitHub, and
    // publish() would scan it again in the same request.
    const approved=options.approved_actions??[];
    const approvedGithub:ReviewedGitHubAction[]=approved.filter((x):x is GitHubActionApproval=>x.executor==='github').map(x=>({
      repository:x.repository,repositoryId:x.repository_id,workflowId:x.workflow_id,
      workflowPath:x.workflow_path,commitSha:x.commit_sha,type:x.type,contractDigest:x.contract_digest}));
    const approvedCloudflare:NonNullable<Plan['cloudflare_action_approvals']>=approved
      .filter((x):x is CloudflareActionApproval=>x.executor==='cloudflare').map(x=>({
        executor:'cloudflare',provider:x.provider,action:x.action_id,
        contract_digest:x.contract_digest,deployment_id:x.deployment_id??''}));
    return this.publish(workflow_id,expected_revision,
      options.approved_operations??[],options.accept_target_risks===true,
      false,approvedGithub,[],approvedCloudflare,false,options.approve_mcp_write_execution===true,
      options.approve_saga_compensation===true,true,options.expected_digest);
  }
  async publish(workflow_id:string,expected_revision:number,approved_operations:ReadonlyOperation[]=[],accept_target_risks=false,approve_heavy_execution=false,approved_actions:ReviewedGitHubAction[]=[],approved_children:Array<{workflow_id:string;version_id:string;digest:string}>=[],
    approved_cloudflare_actions:Array<{executor:'cloudflare';provider:string;action:string;contract_digest:string;deployment_id:string}>=[],
    approve_cloudflare_execution=false,
    approve_mcp_write_execution=false,approve_saga_compensation=false,selfApproved=false,expected_digest?:string){
    assertId(workflow_id);const row=await this.row(workflow_id);
    if(row.draft_revision!==expected_revision)throw new StateError('revision_conflict');
    const resolved=await resolvePublicActionDefinition(row.draft,this.env);
    const {plan,digest:plan_digest}=await compilePublicPlan(resolved.definition,resolved.manifests,{
      receivingDomain:this.env.WORKFLOW_EMAIL_DOMAIN,legacyTriggers:draftEmailTriggers(row.draft),
    });
    const emailRoutes=routeViews(planEmailTriggers(plan));
    if(emailRoutes.length&&!expected_digest)throw new PlanError('expected_email_digest_required','/expected_digest');
    if(expected_digest!==undefined&&expected_digest!==plan_digest)throw new PlanError('expected_digest_changed','/expected_digest');
    const emailReceipt=emailRoutes.length?{email_routes:emailRoutes}:{};
    if(hasRetiredGitHubFileAction(plan))throw new StateError('github_file_action_retired');
    const reviewedActions=await this.checkedGitHubActions(plan);
    const configuration=inspectPlanConfiguration(plan,this.env);
    resolveWorkflowOutput(plan);
    const children=await this.checkedChildWorkflows(plan,workflow_id);
    if(selfApproved){
      // The public Action approval list must remain caller-supplied so the
      // exact comparison below rejects missing, duplicate, extra or stale grants.
      approved_children=children;
      approve_heavy_execution=reviewedActions.length>0;
    }
    if(JSON.stringify(children)!==JSON.stringify(approved_children))
      throw new StateError('child_approval_required');
    const ordering=(items:ReviewedGitHubAction[])=>items.map(x=>JSON.stringify(x)).sort();
    if(JSON.stringify(ordering(reviewedActions))!==JSON.stringify(ordering(approved_actions)))
      throw new StateError('github_action_approval_required');
    // The owner must explicitly approve the exact immutable URL + tool + scope.
    // Publishing an arbitrary Draft is not itself an external-operation grant.
    const required=[...new Map(approvedMcpSteps(plan).map(s=>{
      const grant:ReadonlyOperation={endpoint:s.with.endpoint as string,tool:s.with.tool as string,
scope:s.with.scope as 'read'|'write',schema_digest:s.with.schema_digest as string};
      return [JSON.stringify(grant),grant] as const;
    })).values()].sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
    const provided=approved_operations.slice().sort((a,b)=>JSON.stringify(a)<JSON.stringify(b)?-1:JSON.stringify(a)>JSON.stringify(b)?1:0);
    if(JSON.stringify(required)!==JSON.stringify(provided))throw new StateError('external_approval_required');
    const hasMcpWrite=required.some(g=>g.scope==='write');
    if(hasMcpWrite!==approve_mcp_write_execution)
      throw new StateError('mcp_write_approval_required');
if(required.length){
      const portal=this.env.WORKFLOW_MCP_PORTAL_ENDPOINT;
      if(portal===undefined)throw new StateError('portal_target_not_configured');
      if(portal!==PRODUCTION_PORTAL_ENDPOINT ||
         required.some(grant=>grant.endpoint!==portal))throw new StateError('portal_target_not_authorized');
    }
    // Personal trusted-target mode: a separate explicit risk acknowledgement
    // is required at each Publish in addition to exact per-operation grants.
    // This is an authenticated API assertion, not proof of human interaction.
    if(required.length && accept_target_risks!==true)throw new StateError('target_risk_acknowledgment_required');
    const portalConnection=required.length?await portalAuthorization(this.db):null;
    if(portalConnection&&portalConnection.state!=='enabled')
      throw new StateError('portal_connection_revoked');
    const hasCloudflare=plan.failure_notification===true||plan.steps.some(s=>s.uses==='action.run');
    let cloudflareGrants:typeof approved_cloudflare_actions=[];
    if(hasCloudflare){
      const reviewedCloudflare=await this.reviewCloudflareEffects(plan,true);
      cloudflareGrants=reviewedCloudflare.map(x=>({...x.grant,deployment_id:x.grant.deployment_id!}));
      if(selfApproved){
        // The caller supplies only independently approved new effects. Existing
        // reviewed effects still derive their grants from the live catalog.
        const required=reviewedCloudflare.filter(x=>x.explicit).map(x=>({...x.grant,deployment_id:x.grant.deployment_id!}));
        const exact=(grants:typeof cloudflareGrants)=>grants.map(canonicalJsonString).sort();
        if(JSON.stringify(exact(required))!==JSON.stringify(exact(approved_cloudflare_actions)))
          throw new StateError('cloudflare_action_explicit_authorization_required');
        approve_cloudflare_execution=true;
        approved_cloudflare_actions=cloudflareGrants;
      }
      if(approve_cloudflare_execution!==true||
         JSON.stringify(approved_cloudflare_actions)!==JSON.stringify(cloudflareGrants))
        throw new StateError('cloudflare_action_approval_required');
    }else if(approved_cloudflare_actions.length || approve_cloudflare_execution)
      throw new StateError('unexpected_cloudflare_approval');
    if(Boolean(plan.saga)!==approve_saga_compensation)
      throw new StateError('saga_compensation_approval_required');
    const hasGithub=reviewedGitHubSteps(plan).length>0;
    if(hasGithub && approve_heavy_execution!==true)throw new StateError('github_execution_approval_required');
    const scopedPlan:Plan=required.length?{...plan,mcp_approvals:required,mcp_target_risks_accepted:true,
      ...(hasMcpWrite?{mcp_write_execution_approved:true as const}:{}),
      mcp_connection_generation:portalConnection!.generation}:plan;
    const grantedPlan:Plan=reviewedActions.length?{...scopedPlan,github_action_approvals:reviewedActions}:scopedPlan;
    const actionPlan:Plan=hasGithub?{...grantedPlan,github_execution_approved:true}:grantedPlan;
    const withCloudflare:Plan=hasCloudflare?{
      ...actionPlan,cloudflare_execution_approved:true,
      cloudflare_action_approvals:cloudflareGrants}:actionPlan;
    const publishedPlan:Plan={...(children.length?{...withCloudflare,child_approvals:children}:withCloudflare),
      ...(plan.saga?{saga_compensation_approved:true as const}:{})};
    // Repeated Publish of an unchanged Draft resolves to its existing Version.
    if(row.active_version_id){
      const current=await this.db.prepare('SELECT digest FROM workflow_versions WHERE id=? AND workflow_id=?').bind(row.active_version_id,workflow_id).first<{digest:string}>();
      // A revoked generation must never be revived by a same-Draft Publish.
      const previous=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
        .bind(row.active_version_id).first<{plan:string}>();
      const oldPlan=previous?JSON.parse(previous.plan) as Plan:null;
      if(current?.digest===plan_digest && oldPlan &&
        canonicalJsonString(oldPlan)===canonicalJsonString(publishedPlan)){
        if((await this.emailRouteConflicts(publishedPlan,workflow_id)).length)
          throw new StateError('email_route_conflict');
        return limitConfigurationIssuesResult({workflow_id,published_version_id:row.active_version_id,digest:plan_digest,state:row.state,...emailReceipt,
          configuration_issues:configuration.configuration_issues});
      }
    }
    const version=crypto.randomUUID(),t=now();
    const emailTriggers=publishedPlan.triggers?.filter(trigger=>trigger.type==='email')??[];
    // A concurrent pause/resume must not make the response report the
    // stale pre-Publish state. Reject that CAS without replacing the version.
    const noConflicts=emailTriggers.length?` AND state=? AND NOT EXISTS (SELECT 1 ${EMAIL_ROUTE_CONFLICTS_SQL})`:'';
    const batch=await this.db.batch([
      this.db.prepare("UPDATE workflows SET active_version_id=?,state=CASE WHEN state='paused' THEN 'paused' ELSE 'active' END,updated_at=? WHERE id=? AND draft_revision=? AND active_version_id IS ? AND deleted_at IS NULL"+noConflicts)
        .bind(version,t,workflow_id,expected_revision,row.active_version_id,
          ...(emailTriggers.length?[row.state,JSON.stringify(emailTriggers),workflow_id]:[])),
      this.db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) SELECT ?,id,?,?,? FROM workflows WHERE id=? AND active_version_id=? AND deleted_at IS NULL').bind(version,plan_digest,json(publishedPlan),t,workflow_id,version),
    ]);
    if(!batch[0].meta.changes||!batch[1].meta.changes){
      // A concurrent identical Publish can win the CAS; never report a second version.
      const latest=await this.row(workflow_id);
      if(latest.draft_revision===expected_revision&&latest.active_version_id){
        const current=await this.db.prepare('SELECT digest FROM workflow_versions WHERE id=? AND workflow_id=?').bind(latest.active_version_id,workflow_id).first<{digest:string}>();
        const prior=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
          .bind(latest.active_version_id).first<{plan:string}>();
        const priorPlan=prior?JSON.parse(prior.plan) as Plan:null;
        if(current?.digest===plan_digest && priorPlan &&
            canonicalJsonString(priorPlan)===canonicalJsonString(publishedPlan)){
          if((await this.emailRouteConflicts(publishedPlan,workflow_id)).length)
            throw new StateError('email_route_conflict');
          return limitConfigurationIssuesResult({workflow_id,published_version_id:latest.active_version_id,digest:plan_digest,state:latest.state,...emailReceipt,
            configuration_issues:configuration.configuration_issues});
        }
      }
      if(latest.draft_revision===expected_revision&&(await this.emailRouteConflicts(publishedPlan,workflow_id)).length)
        throw new StateError('email_route_conflict');
      throw new StateError('revision_conflict');
    }
    return limitConfigurationIssuesResult({workflow_id,published_version_id:version,digest:plan_digest,state:row.state==='paused'?'paused':'active',...emailReceipt,
      configuration_issues:configuration.configuration_issues});
  }
  /** The caller must explicitly record one decision; Publish cannot create it.
   * This is an authenticated owner API assertion, not independent human proof.
   * Durable D1 decides; native wake is best effort and never a dispatch grant.
   */
  async approve(run_id:string,step_id:string,published_version_id:string,decision:'approve'|'deny'){
    assertId(run_id);assertId(step_id);assertId(published_version_id);
    if(decision!=='approve'&&decision!=='deny')throw new StateError('invalid_approval_decision');
    const run=await this.db.prepare('SELECT version_id,instance_id,outcome,error_code FROM runs WHERE id=?')
      .bind(run_id).first<{version_id:string;instance_id:string;outcome:string;error_code:string|null}>();
    if(!run)throw new StateError('run_not_found');
    if(run.version_id!==published_version_id)throw new StateError('approval_binding_mismatch');
    if(run.outcome!=='running'||run.error_code==='cloudflare_action_cancel_requested')throw new StateError('approval_run_not_active');
    const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .bind(published_version_id).first<{plan:string}>();
    if(!version)throw new StateError('version_missing');
    const plan=JSON.parse(version.plan) as Plan;
    if(!plan.steps.some(s=>s.id===step_id&&s.uses==='github.run'&&s.approval?.required===true))
      throw new StateError('approval_not_required');
    const gate=await this.db.prepare('SELECT version_id,deadline_at FROM runtime_approval_gates WHERE run_id=? AND step_id=?')
      .bind(run_id,step_id).first<{version_id:string;deadline_at:number}>();
    if(!gate||gate.deadline_at<=now())throw new StateError('approval_not_open');
    if(gate.version_id!==published_version_id)throw new StateError('approval_binding_mismatch');
    const status=await this.db.prepare('SELECT status FROM run_steps WHERE run_id=? AND step_id=?')
      .bind(run_id,step_id).first<{status:string}>();
    if(status?.status!=='waiting_approval')throw new StateError('approval_not_open');
    const recorded=await recordRuntimeApproval(this.db,run_id,step_id,published_version_id,
      decision==='approve'?'approved':'denied',now());
    if(recorded.conflict)throw new StateError('approval_conflict');
    if(recorded.repeated)throw new StateError('approval_already_recorded');
    if(recorded.consumed)throw new StateError('approval_already_used');
    // The 30-second durable wait polls D1 if sendEvent loses its ACK.
    let wake:'sent'|'unknown'='sent';
    try{
      const native=await this.env.WORKFLOW.get(run.instance_id);
      if(!native.sendEvent)throw Error('send_event_unavailable');
      await native.sendEvent({type:'approval-'+step_id,payload:{run_id}});
    }catch{wake='unknown';}
    return {run_id,step_id,published_version_id,decision:recorded.decision,
      recorded:true,wake,dispatch_confirmed:false};
  }
  /** Cancel one approved physical Task/Session Step by server-pinned Run identity.
   * Parent business results and physical Session slots remain independent:
   * a 202 GitHub cancellation ACK is not evidence of terminal completion.
   */
  async cancel(run_id:string,step_id:string,force=false){
    assertId(run_id);assertId(step_id);
    // A reviewed child uses the same public cancel entrypoint, but it never
    // inherits the GitHub executor token or permits force cancellation.
    const planRow=await this.db.prepare(`SELECT v.plan FROM runs r
      JOIN workflow_versions v ON v.id=r.version_id WHERE r.id=?`)
      .bind(run_id).first<{plan:string}>();
    if(planRow){
      let published:Plan|null=null;
      try{published=JSON.parse(planRow.plan) as Plan;}catch{}
      // A waiting runtime approval has no physical GitHub Attempt yet.
      // Cancellation competes with the first approval decision through D1;
      // after the first Attempt, use physical GitHub cancellation/reconciliation.
      const approval=published?.steps.find(s=>s.id===step_id&&
        s.uses==='github.run'&&s.approval?.required===true);
      if(approval){
        // Repeated cancellation of an already-fenced approval is read-only.
        // A dispatched-but-unclaimed physical Job may still exist, so never
        // claim its termination or issue a second GitHub cancel POST.
        const prior=await this.db.prepare(`SELECT outcome,error_code FROM runs
          WHERE id=?`).bind(run_id)
          .first<{outcome:string;error_code:string|null}>();
        if(!force&&prior?.outcome==='cancelled'&&
           prior.error_code==='approval_cancel_requested'){
          const pending=await this.db.prepare(`SELECT 1 AS present FROM step_attempts
            WHERE run_id=? AND step_id=? LIMIT 1`)
            .bind(run_id,step_id).first<{present:number}>();
          return {run_id,step_id,cancellation:pending?'requested_unverified':'requested',
            physical_terminated:false};
        }
        const step=await this.db.prepare('SELECT status FROM run_steps WHERE run_id=? AND step_id=?')
          .bind(run_id,step_id).first<{status:string}>();
        if(step && (step.status==='waiting_approval'||step.status==='running')){
          if(force){
            // Force cancellation is only meaningful once a physical Attempt
            // exists; hand that case to the existing guarded GitHub path.
            const prior=await this.db.prepare(`SELECT 1 AS present FROM step_attempts
              WHERE run_id=? AND step_id=? LIMIT 1`)
              .bind(run_id,step_id).first<{present:number}>();
            if(!prior)throw new StateError('approval_force_not_supported');
          }else{
          // A recorded (even consumed) approval is not an external effect.
          // Race the FIRST GitHub Attempt using the same durable Run row:
          // cancellation wins before Attempt INSERT, or Attempt wins and
          // ordinary physical GitHub cancellation owns the request.
          const updates=await this.db.batch([
            this.db.prepare(`UPDATE runs SET outcome='cancelled',
              error_code='approval_cancel_requested',updated_at=?
              WHERE id=? AND outcome='running'
              AND EXISTS(SELECT 1 FROM run_steps s WHERE s.run_id=runs.id
                AND s.step_id=? AND s.status IN ('waiting_approval','running'))
              AND NOT EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=runs.id
                AND a.step_id=?)
              AND NOT EXISTS(SELECT 1 FROM run_steps s WHERE s.run_id=runs.id
                AND s.step_id<>? AND s.status IN ('running','waiting','waiting_approval'))`)
              .bind(now(),run_id,step_id,step_id,step_id),
            this.db.prepare(`UPDATE run_steps SET status='cancelled',
              error_code='approval_cancel_requested',updated_at=?
              WHERE run_id=? AND step_id=? AND status IN ('waiting_approval','running')
                AND EXISTS(SELECT 1 FROM runs WHERE id=?
                  AND outcome='cancelled' AND error_code='approval_cancel_requested')`)
              .bind(now(),run_id,step_id,run_id),
          ]);
          if(updates[0].meta.changes===1&&updates[1].meta.changes===1){
            // Session quota can be reserved immediately before Attempt INSERT.
            // Its never-dispatched slot is safe to release after the Run CAS.
            if((approval.with.action as {type?:unknown}|undefined)?.type==='session'){
              try{await releaseNeverDispatchedSessionSlot(this.db,run_id,step_id,now());}
              catch{/* Cancellation is already durable; do not claim slot release. */}
            }
            let wake:'sent'|'unknown'='sent';
            try{
              const row=await this.db.prepare('SELECT instance_id FROM runs WHERE id=?')
                .bind(run_id).first<{instance_id:string}>();
              if(!row)throw Error('run_missing');
              const native=await this.env.WORKFLOW.get(row.instance_id);
              if(!native.sendEvent)throw Error('send_event_unavailable');
              await native.sendEvent({type:'approval-'+step_id,payload:{run_id}});
            }catch{wake='unknown';}
            return {run_id,step_id,cancellation:'requested',wake,physical_terminated:false};
          }
          // If physical dispatch already reserved an Attempt, do not silently
          // give up cancellation: fall through to GitHub terminal reconciliation.
          const attempt=await this.db.prepare(`SELECT 1 AS present FROM step_attempts
            WHERE run_id=? AND step_id=? LIMIT 1`)
            .bind(run_id,step_id).first<{present:number}>();
          if(!attempt)throw new StateError('approval_cancel_conflict');
          // The Attempt INSERT can win while its outbound GitHub dispatch
          // has not yet returned a physical Run ID. Refusing cancellation
          // here leaves an approved Task able to claim and execute.
          // Fence the business Run before the signed physical Claim instead;
          // an in-flight dispatch is NOT proof of physical termination.
          const preclaim=await this.db.batch([
            this.db.prepare(`UPDATE runs SET outcome='cancelled',
              error_code='approval_cancel_requested',updated_at=?
              WHERE id=? AND outcome='running'
              AND EXISTS(SELECT 1 FROM step_attempts a
                WHERE a.run_id=runs.id AND a.step_id=?
                  AND a.capability_id='github.action'
                  AND a.state IN ('created','dispatch_unknown')
                  AND a.candidate_run_id IS NULL AND a.candidate_run_attempt IS NULL
                  AND a.owner_run_id IS NULL AND a.owner_run_attempt IS NULL)
              AND NOT EXISTS(SELECT 1 FROM run_steps s WHERE s.run_id=runs.id
                AND s.step_id<>? AND s.status IN ('running','waiting','waiting_approval'))`)
              .bind(now(),run_id,step_id,step_id),
            this.db.prepare(`UPDATE run_steps SET status='cancelled',
              error_code='approval_cancel_requested',updated_at=?
              WHERE run_id=? AND step_id=? AND status IN ('waiting_approval','running')
                AND EXISTS(SELECT 1 FROM runs r WHERE r.id=?
                  AND r.outcome='cancelled' AND r.error_code='approval_cancel_requested')`)
              .bind(now(),run_id,step_id,run_id),
          ]);
          if(preclaim[0].meta.changes===1){
            if(preclaim[1].meta.changes!==1)
              throw new StateError('approval_cancel_state_unconfirmed');
            return {run_id,step_id,cancellation:'requested_unverified',
              physical_terminated:false};
          }
          // A signed Claim or confirmed candidate may have won instead;
          // use the existing immutable physical Job cancellation path.
          }
        }
      }
      const cloudflare=published?.steps.find(s=>s.id===step_id&&s.uses==='action.run');
      if(cloudflare){
        if(force)throw new StateError('cloudflare_force_not_supported');
        // The per-Step cancellation and the Run admission fence commit together.
        // Once a reservation exists, its receipt remains authoritative. For a
        // running multi-Step Plan defer terminal settlement until the runner
        // has recorded the in-flight batch, including other executors.
        const immediate=published!.steps.length===1||hasRetiredWeixinAction(published);
        await this.db.batch([
          this.db.prepare(`INSERT OR IGNORE INTO cloudflare_action_cancellations
            (run_id,step_id,created_at) SELECT ?,?,? FROM runs
            WHERE id=? AND outcome IN ('queued','running')
            AND NOT EXISTS(SELECT 1 FROM run_steps s WHERE s.run_id=runs.id
              AND s.step_id=? AND s.status IN ('succeeded','failed','skipped','indeterminate','cancelled'))`)
            .bind(run_id,step_id,now(),run_id,step_id),
          this.db.prepare(`UPDATE runs SET
            outcome=CASE WHEN outcome='queued' OR ? THEN 'cancelled' ELSE outcome END,
            error_code='cloudflare_action_cancel_requested',updated_at=?
            WHERE id=? AND outcome IN ('queued','running')
            AND EXISTS(SELECT 1 FROM cloudflare_action_cancellations c
              WHERE c.run_id=runs.id AND c.step_id=?)
            AND NOT EXISTS(SELECT 1 FROM cloudflare_action_invocations i
              WHERE i.run_id=runs.id AND i.step_id=?)`)
            .bind(immediate?1:0,now(),run_id,step_id,step_id),
          // A queued Run or a single, unreserved Action can settle at once.
          // Record the unstarted Steps, without touching terminal history.
          ...(!hasRetiredWeixinAction(published)?[this.db.prepare(`INSERT INTO run_steps
            (run_id,step_id,status,error_code,updated_at)
            SELECT ?,j.value,'skipped','run_cancelled',? FROM json_each(?) j
            WHERE EXISTS(SELECT 1 FROM runs WHERE id=? AND outcome='cancelled'
              AND error_code='cloudflare_action_cancel_requested')
            ON CONFLICT(run_id,step_id) DO UPDATE SET status='skipped',output=NULL,
              error_code=excluded.error_code,updated_at=excluded.updated_at
              WHERE run_steps.status IN ('waiting','running','waiting_approval')`)
            .bind(run_id,now(),JSON.stringify(published!.steps.map(s=>s.id)),run_id)]:[]),
        ]);
        const reserved=await this.db.prepare(`SELECT 1 AS present FROM cloudflare_action_invocations
          WHERE run_id=? AND step_id=?`).bind(run_id,step_id).first<{present:number}>();
        if(!reserved&&!await this.db.prepare(`SELECT 1 AS present FROM cloudflare_action_cancellations
          WHERE run_id=? AND step_id=?`).bind(run_id,step_id).first())
          throw new StateError('cloudflare_action_not_cancellable');
        return {run_id,step_id,cancellation:reserved?'dispatched_may_complete':'requested',
          physical_terminated:false};
      }
      const child=published?.steps.find(s=>s.id===step_id&&s.uses==='flow.child');
      const waiting=published?.steps.find(s=>s.id===step_id&&s.uses==='flow.wait_event');
      if(waiting){
        if(force)throw new StateError('wait_event_force_not_supported');
        const row=await this.db.prepare('SELECT instance_id,outcome,error_code FROM runs WHERE id=?')
          .bind(run_id).first<{instance_id:string;outcome:string;error_code:string|null}>();
        if(!row)throw new StateError('run_not_found');
        // This entrypoint cancels *an actively waiting event Step*, not any
        // Run which happens to contain one. Never terminate a Run after the
        // event resumed or while another independent Step is still active.
        if(row.outcome==='cancelled'){
          if(row.error_code!=='event_wait_cancel_requested')
            throw new StateError('wait_event_not_cancellable');
        }else{
          const updated=await this.db.prepare(`UPDATE runs SET outcome='cancelled',
            error_code='event_wait_cancel_requested',updated_at=?
            WHERE id=? AND outcome='running'
            AND EXISTS (SELECT 1 FROM run_steps s
              WHERE s.run_id=runs.id AND s.step_id=? AND s.status='waiting')
            AND NOT EXISTS (SELECT 1 FROM run_steps s
              WHERE s.run_id=runs.id AND s.step_id<>?
                AND s.status IN ('running','waiting'))`)
            .bind(now(),run_id,step_id,step_id).run();
          if(!updated.meta.changes)
            throw new StateError('wait_event_not_cancellable');
        }
        await this.db.prepare(`UPDATE run_steps SET status='cancelled',
          error_code='event_wait_cancel_requested',updated_at=?
          WHERE run_id=? AND step_id=? AND status='waiting'`)
          .bind(now(),run_id,step_id).run();
        // D1 cancellation is the durable business-effect fence. Native
        // terminate is best effort and must be independently observed.
        let nativeTerminated=false;
        try{
          const instance=await this.env.WORKFLOW.get(row.instance_id);
          if(instance.terminate)await instance.terminate(published?.saga?.on.includes('cancel')?{rollback:true}:undefined);
          nativeTerminated=(await instance.status()).status==='terminated';
        }catch{}
        // Native terminate({rollback:true}) can settle with RollbackMissing:
        // registered handlers are then not executed. Do not infer success
        // from the native termination ACK. Reuse the exact D1-fenced,
        // independently authorized GitHub compensation path; native and
        // fallback requests share the same receipt and cannot double POST.
        if(published?.saga?.on.includes('cancel'))
          await compensateCancelledSessions(this.env,published,run_id);
        return {run_id,step_id,cancellation:nativeTerminated?'terminal_confirmed':'requested',
          native_workflow_terminated:nativeTerminated,
          // A Cloudflare termination never proves external GitHub resources
          // or other concurrently executing side effects have stopped.
          physical_terminated:false};
      }
      if(child){
        if(force)throw new StateError('child_force_not_supported');
        const state=await cancelAwaitedChild(this.env,run_id,step_id);
        if(state==='not_found')throw new StateError('child_not_cancellable');
        return {run_id,step_id,cancellation:state,
          native_workflow_terminated:state==='terminal_confirmed',
          // Cloudflare termination is NOT proof that a GitHub Session or
          // other external resource has physically stopped.
          physical_terminated:false};
      }
    }
    if(!this.env.GITHUB_DISPATCH_TOKEN)
      throw new StateError('github_action_executor_not_configured');
    const cancellation=await requestGitHubActionCancellation(
      this.db,run_id,step_id,this.env.GITHUB_DISPATCH_TOKEN,force);
    if(cancellation==='not_found')throw new StateError('github_action_not_cancellable');
    return {run_id,step_id,cancellation,
      physical_terminated:cancellation==='terminal_confirmed'};
  }
  async pause(workflow_id:string){assertId(workflow_id);const x=await this.db.prepare("UPDATE workflows SET state='paused',updated_at=? WHERE id=? AND state='active' AND deleted_at IS NULL").bind(now(),workflow_id).run();if(!x.meta.changes)throw new StateError('not_active');return {workflow_id,state:'paused'};}
  async resume(workflow_id:string){
    assertId(workflow_id);
    const current=await this.db.prepare(
      'SELECT state,active_version_id FROM workflows WHERE id=? AND deleted_at IS NULL')
      .bind(workflow_id).first<{state:string;active_version_id:string|null}>();
    if(!current||current.state!=='paused'||!current.active_version_id)throw new StateError('not_paused');
    const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?')
      .bind(current.active_version_id,workflow_id).first<{plan:string}>();
    let plan:unknown;
    try{plan=JSON.parse(version?.plan??'');}catch{throw new StateError('published_plan_invalid');}
    if(hasRetiredPollTrigger(plan))throw new StateError('poll_trigger_retired');
    if(hasRetiredGitHubFileAction(plan))throw new StateError('github_file_action_retired');
    if(hasRetiredBarkAction(plan))throw new StateError('bark_action_retired');
    if(hasRetiredWeixinAction(plan))throw new StateError('weixin_action_retired');
    if(plan&&typeof plan==='object'&&Object.hasOwn(plan,'http_approvals'))throw new StateError('http_plan_requires_republish');
    if(hasHistoricalTaggedGitHubAction(plan))throw new StateError('tagged_plan_admission_retired');
    const x=await this.db.prepare("UPDATE workflows SET state='active',updated_at=? WHERE id=? AND state='paused' AND active_version_id=? AND deleted_at IS NULL")
      .bind(now(),workflow_id,current.active_version_id).run();
    if(!x.meta.changes)throw new StateError('not_paused');
    return {workflow_id,state:'active'};
  }

  /** Non-destructive tombstone: retain published Versions, Runs and receipts.
   * Atomic predicate fences admission/Session/parent references at commit. */
  async delete(workflow_id:string,expected_revision:number){
    assertId(workflow_id);
    if(!Number.isSafeInteger(expected_revision)||expected_revision<1)
      throw new StateError('invalid_revision');
    const time=now();
    const result=await this.db.prepare(`UPDATE workflows
      SET deleted_at=?,state='paused',updated_at=?
      WHERE id=? AND draft_revision=? AND deleted_at IS NULL
        AND state IN ('draft','paused')
        AND NOT EXISTS (
          SELECT 1 FROM runs r WHERE r.workflow_id=workflows.id
            AND (r.outcome IN ('queued','running') OR r.start_state IN ('reserved','start_unknown'))
        )
        AND NOT EXISTS (
          SELECT 1 FROM session_executions s
          JOIN runs r ON r.id=s.run_id
          WHERE r.workflow_id=workflows.id AND s.state!='terminated'
        )
        AND NOT EXISTS (
          SELECT 1 FROM workflows parent
          JOIN workflow_versions v ON v.id=parent.active_version_id
          JOIN json_each(v.plan,'$.child_approvals') child
          WHERE parent.id!=workflows.id AND parent.deleted_at IS NULL
            AND parent.state IN ('active','paused')
            AND json_extract(child.value,'$.workflow_id')=workflows.id
        )`).bind(time,time,workflow_id,expected_revision).run();
    if(result.meta.changes)
      return {workflow_id,state:'deleted' as const,history_preserved:true};
    const row=await this.db.prepare('SELECT state,draft_revision,deleted_at FROM workflows WHERE id=?')
      .bind(workflow_id).first<Pick<WorkflowRow,'state'|'draft_revision'|'deleted_at'>>();
    if(!row)throw new StateError('workflow_not_found');
    if(row.deleted_at!==null)
      return {workflow_id,state:'deleted' as const,already_deleted:true,history_preserved:true};
    if(row.draft_revision!==expected_revision)throw new StateError('revision_conflict');
    if(!['draft','paused'].includes(row.state))throw new StateError('workflow_not_paused');
    const busy=await this.db.prepare(`SELECT 1 AS present FROM runs
      WHERE workflow_id=? AND (outcome IN ('queued','running')
        OR start_state IN ('reserved','start_unknown')) LIMIT 1`)
      .bind(workflow_id).first<{present:number}>();
    if(busy)throw new StateError('workflow_has_unsettled_runs');
    const session=await this.db.prepare(`SELECT 1 AS present FROM session_executions s
      JOIN runs r ON r.id=s.run_id WHERE r.workflow_id=? AND s.state!='terminated' LIMIT 1`)
      .bind(workflow_id).first<{present:number}>();
    if(session)throw new StateError('workflow_has_active_sessions');
    const parent=await this.db.prepare(`SELECT 1 AS present FROM workflows parent
      JOIN workflow_versions v ON v.id=parent.active_version_id
      JOIN json_each(v.plan,'$.child_approvals') child
      WHERE parent.id!=? AND parent.deleted_at IS NULL
        AND parent.state IN ('active','paused')
        AND json_extract(child.value,'$.workflow_id')=? LIMIT 1`)
      .bind(workflow_id,workflow_id).first<{present:number}>();
    if(parent)throw new StateError('workflow_referenced_by_parent');
    throw new StateError('workflow_delete_conflict');
  }
  async start(workflow_id:string,inputs:Record<string,unknown>={},idempotency_key?:string,expected_version_id?:string,allowTransientFile:false|'cloudflare_selected_file'=false,expected_published_version_id?:string,triggerContext?:TriggerContext){
    assertId(workflow_id);
    // Caller assertion is not an internal trigger identity. Check it before
    // replay, ephemeral secret generation or any Run reservation.
    if(expected_published_version_id){
assertId(expected_published_version_id);
      const current=await this.row(workflow_id);
      if(current.active_version_id!==expected_published_version_id)
        throw new StateError('published_version_changed');
    }
    if(idempotency_key!==undefined&&(idempotency_key.length>128||!safeId(idempotency_key)))throw new StateError('invalid_idempotency_key');
    // The platform's minute identity cannot be impersonated by manual callers.
    if((idempotency_key?.startsWith('cron-')||idempotency_key?.startsWith('webhook-')||idempotency_key?.startsWith('github-event-')||idempotency_key?.startsWith('email-')||idempotency_key?.startsWith('source-event-'))&&!expected_version_id)
throw new StateError('reserved_idempotency_key');
    if(triggerContext&&(!expected_version_id||!idempotency_key||!SAFE_TRIGGER_ID.test(triggerContext.source_id)||
       !['cron','webhook','email','github_event'].includes(triggerContext.source_type)))
      throw new StateError('invalid_trigger_context');
    const emailInput=inputs.email&&typeof inputs.email==='object'&&!Array.isArray(inputs.email)?inputs.email as Record<string,unknown>:null;
    const emailAddress=typeof emailInput?.to==='string'?emailInput.to.toLowerCase():null;
    const trustedEmail=!!expected_version_id&&/^email-[a-f0-9]{64}$/.test(idempotency_key??'')&&!!emailAddress&&
      (!triggerContext||triggerContext.source_type==='email');
    let {inputJson,triggerContextJson}=serializeRunPayload(inputs,triggerContext);
    let request_digest=await digest(canonicalJsonString(triggerContext===undefined?inputs:{inputs,trigger_context:triggerContext}));
    // An accepted admission keeps its pinned version across republish/pause.
    if(idempotency_key){
      const original=await this.db.prepare('SELECT * FROM runs WHERE workflow_id=? AND admission_key=?').bind(workflow_id,idempotency_key).first<RunRow>();
      if(original){
        if(expected_published_version_id&&original.version_id!==expected_published_version_id)
          throw new StateError('published_version_changed');
        if(allowTransientFile)throw new StateError('selected_file_duplicate_admission');
        // A file-less workflow_run cannot use a prior file-backed Run key
        // to bypass the selected-file admission gate, even on replay.
        const oldPlan=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
          .bind(original.version_id).first<{plan:string}>();
        if(!oldPlan)throw new StateError('published_version_missing');
        let parsed:Plan;
        try{parsed=JSON.parse(oldPlan.plan) as Plan;}catch{throw new StateError('published_plan_invalid');}
        const retired=hasRetiredPollTrigger(parsed)?'poll_trigger_retired':hasRetiredWeixinAction(parsed)?'weixin_action_retired':hasRetiredBarkAction(parsed)?'bark_action_retired':hasRetiredGitHubFileAction(parsed)?'github_file_action_retired':null;
        if(retired){
          if(!['succeeded','failed','indeterminate','cancelled'].includes(original.outcome))
            throw new StateError(retired);
          // Terminal retired history is read-only, including its original ACK
          // ambiguity. Neither native status reads nor receipt reads can amend it.
          if(original.request_digest!==request_digest)throw new StateError('idempotency_conflict');
          if(expected_version_id&&original.version_id!==expected_version_id&&!trustedEmail)throw new StateError('published_version_changed');
          return {run_id:original.id,published_version_id:original.version_id,
            status:original.outcome,start_state:original.start_state,idempotent_replay:true};
        }
        if(parsed.steps?.some(s=>s.uses==='action.run'&&s.with.provider==='litterbox'))
          throw new StateError('litterbox_action_retired');
        if(cloudflareSelectedFilePlan(parsed))
          throw new StateError('selected_file_tool_required');
        // Legacy one-time-key inputs cannot be reconstructed; never replay them.
        if((JSON.parse(original.inputs) as Record<string,unknown>).key_digest)
          throw new StateError('historical_run_cannot_be_replayed');
        if(original.request_digest!==request_digest)
          throw new StateError('idempotency_conflict');
        if(expected_version_id&&original.version_id!==expected_version_id&&!trustedEmail)
          throw new StateError('published_version_changed');
        return this.reconcileStart(original);
      }
    }
    const wf=await this.row(workflow_id);
    if(wf.state!=='active'||!wf.active_version_id)throw new StateError('workflow_not_active');
    const version=wf.active_version_id;
    if((expected_version_id&&expected_version_id!==version)||
       (expected_published_version_id&&expected_published_version_id!==version))
      throw new StateError('published_version_changed');
    // Reject unsupported Action execution before reserving any durable Run
    // slot. Publication permits owner review, not dispatch authorization.
    const published=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?')
      .bind(version,workflow_id).first<{plan:string}>();
    if(!published)throw new StateError('published_version_missing');
    let activePlan:Plan;
    try{activePlan=JSON.parse(published.plan) as Plan;}
    catch{throw new StateError('published_plan_invalid');}
    if(!Array.isArray(activePlan.steps))throw new StateError('published_plan_invalid');
    if(activePlan.triggers?.some(trigger=>trigger.type==='email')&&Object.hasOwn(inputs,'email')&&!trustedEmail)
      throw new StateError('reserved_email_input');
    if(trustedEmail&&!activePlan.triggers?.some(trigger=>trigger.type==='email'&&trigger.address===emailAddress&&(!triggerContext?.source_id||trigger.id===triggerContext.source_id)))throw new StateError('invalid_email_admission');
    if(Object.hasOwn(activePlan,'http_approvals'))throw new StateError('http_plan_requires_republish');
    if(hasRetiredPollTrigger(activePlan))throw new StateError('poll_trigger_retired');
    if(hasRetiredBarkAction(activePlan))throw new StateError('bark_action_retired');
    if(hasRetiredWeixinAction(activePlan))throw new StateError('weixin_action_retired');
    if(hasHistoricalTaggedGitHubAction(activePlan))throw new StateError('tagged_plan_admission_retired');
    if(activePlan.steps.some(s=>s.approval?.required))
      throw new StateError('runtime_approval_retired');
    // No new or replayed Litterbox invocation is authorized after retirement.
    if(activePlan.steps.some(s=>s.uses==='action.run'&&s.with.provider==='litterbox'))
      throw new StateError('litterbox_action_retired');
    if(hasRetiredGitHubFileAction(activePlan))throw new StateError('github_file_action_retired');
    // Only external trigger handlers supply the server-owned expected version.
    // Caller-supplied version assertions never establish automatic provenance.
    if(!expected_version_id&&!allowsManualStart(activePlan))
      throw new StateError('manual_trigger_required');
    // Reject invalid/unapproved runtime overrides before reserving a Run.
    // A legacy literal Session Plan remains immutable and must not pretend
    // that a supplied duration was honored.
    if(activePlan.parameters===undefined&&Object.hasOwn(inputs,'duration_minutes')){
      const sessions=activePlan.steps.filter(s=>s.uses==='github.run'&&
        (s.with.action as {type?:unknown}|undefined)?.type==='session');
      if(sessions.length&&!sessions.every(s=>isSessionDurationInputRef(
        (s.with.action as {inputs?:Record<string,unknown>}).inputs?.duration_minutes)))
        throw new StateError('session_duration_override_not_enabled');
      if(sessions.length&&(!Number.isSafeInteger(inputs.duration_minutes)||
         Number(inputs.duration_minutes)<1||Number(inputs.duration_minutes)>300))
        throw new StateError('github_action_invalid_duration');
    }

    const sessionSteps=activePlan.steps.filter(s=>s.uses==='github.run'&&
      (s.with.action as {type?:unknown}|undefined)?.type==='session');
    if(sessionSteps.length&&(Object.hasOwn(inputs,'profile_mode')||
      sessionSteps.some(s=>Object.hasOwn((s.with.action as {inputs?:Record<string,unknown>}).inputs??{},'profile_mode'))))
      throw new StateError('session_profile_mode_retired');

    const isCloudflareSelected=cloudflareSelectedFilePlan(activePlan)!==null;
    if(isCloudflareSelected!==(allowTransientFile==='cloudflare_selected_file'))
      throw new StateError('selected_file_tool_required');
    if(isCloudflareSelected&&(!idempotency_key||expected_version_id))
      throw new StateError('selected_file_manual_admission_required');
    const protocolActions=activePlan.steps.filter(step=>
      step.uses==='github.run'&&step.with?.capability==='github.action');
    // Session uses the same reviewed GitHub Action admission as Task.
    // A Session's physical capacity is reserved atomically (max 4) by its
    // durable Runner step BEFORE dispatch; admission here only reserves the
    // normal Workflow Run slot, and never grants an extra physical Session.
    if(protocolActions.some(step=>!['task','session'].includes(
       String((step.with.action as {type?:unknown}|undefined)?.type))))
      throw new StateError('github_action_invalid_publication');
    if(protocolActions.length &&
       (!this.env.GITHUB_DISPATCH_TOKEN||!this.env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE))
      throw new StateError('github_action_executor_not_configured');
    const hasChild=activePlan.steps.some(s=>s.uses==='flow.child');
    const weight=activePlan.steps.some(s=>s.uses==='flow.child'&&s.with.mode!=='detached')?2:1;
    if(hasChild&&(!activePlan.child_approvals||activePlan.child_approvals.length!==1))
      throw new StateError('child_approval_required');
    if(activePlan.parameters!==undefined){
      const trustedGithub=expected_version_id&&idempotency_key?.startsWith('github-event-')&&
        activePlan.triggers?.some(trigger=>trigger.type==='github_event');
      const {github,...business}=inputs;
      const {email,...emailBusiness}=inputs;
      const effective=resolveWorkflowParameters(activePlan,trustedGithub?business:trustedEmail?emailBusiness:inputs);
      if(trustedEmail)effective.email=email;
      if(trustedGithub)effective.github=github;
      for(const step of activePlan.steps){
        if(hasPublicGitHubInputs(activePlan,step))await resolvePublicGitHubInputs(activePlan,step,effective,undefined,true);
        checkCloudflarePublicAdmission(activePlan,step,effective);
      }
      inputJson=json(effective);
    }
    // Reconcile only the bounded number of stale starts occupying the eight
    // Workflow admission slots. This is ingress repair, not a new scheduler.
    // Spell out the partial-index predicate: SQLite does not infer it from queued alone.
    const stale=await this.db.prepare("SELECT * FROM runs WHERE parent_run_id IS NULL AND outcome='queued' AND outcome IN ('queued','running') AND start_state IN ('reserved','start_unknown') AND created_at<=? ORDER BY created_at ASC LIMIT 8")
      .bind(now()-START_RECONCILE_WINDOW_MS).all<RunRow>();
    for(const old of stale.results)await this.reconcileStart(old);
    // When all eight slots are occupied, bounded ingress repair also checks
    // started Workflows whose native engine completed but D1 never finalized.
    const capacity=await this.db.prepare(`SELECT ${ACTIVE_CAPACITY_UNITS_SQL} AS count`).first<{count:number}>();
    if((capacity?.count??0)>=8){
      const active=await this.db.prepare("SELECT * FROM runs WHERE start_state='started' AND outcome IN ('queued','running') ORDER BY created_at ASC LIMIT 8").all<RunRow>();
      for(const run of active.results){
        const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
          .bind(run.version_id).first<{plan:string}>();
        let plan:unknown;
        try{plan=JSON.parse(version?.plan??'');}catch{throw new StateError('published_plan_invalid');}
        // Old unresolved retired instances keep their original uncertain slot;
        // never reconcile them into a new physical execution or rewrite facts.
        if(hasRetiredGitHubFileAction(plan)||hasRetiredBarkAction(plan)||hasRetiredWeixinAction(plan)||hasRetiredPollTrigger(plan))continue;
        const observed=await observeInstance(this.env.WORKFLOW,run.instance_id);
        if(observed.kind==='found'){
          await this.rememberNativeTerminal(run,observed);
          await this.settleNativeOutcome(run,observed.status);
        }
      }
    }
    const id=crypto.randomUUID(),t=now();
    const emailRouteGuard=` AND (SELECT COUNT(*) FROM workflows ew JOIN workflow_versions ev ON ev.id=ew.active_version_id JOIN json_each(ev.plan,'$.triggers') et WHERE ew.state='active' AND ew.deleted_at IS NULL AND json_extract(et.value,'$.type')='email' AND json_extract(et.value,'$.address')=?)=1 AND EXISTS (SELECT 1 FROM json_each((SELECT plan FROM workflow_versions WHERE id=? AND workflow_id=?),'$.triggers') et WHERE json_extract(et.value,'$.type')='email' AND (? IS NULL OR json_extract(et.value,'$.id')=?) AND json_extract(et.value,'$.address')=?)`;
    const insert=await this.db.prepare(
      `INSERT OR IGNORE INTO runs(id,workflow_id,version_id,instance_id,admission_key,request_digest,inputs,trigger_context,start_state,outcome,created_at,updated_at,capacity_weight) SELECT ?,?,?,?,?,?,?,?, 'reserved','queued',?,?,? WHERE EXISTS (SELECT 1 FROM workflows WHERE id=? AND state='active' AND deleted_at IS NULL AND active_version_id=?) AND ${capacityAdmissionPredicate(weight as 1|2)}${trustedEmail?emailRouteGuard:''}`
    ).bind(id,workflow_id,version,id,idempotency_key??null,request_digest,inputJson,triggerContextJson,t,t,weight,workflow_id,version,...(trustedEmail?[emailAddress,version,workflow_id,triggerContext?.source_id??null,triggerContext?.source_id??null,emailAddress]:[])).run();
    if(!insert.meta.changes){
      if(idempotency_key){const prior=await this.db.prepare('SELECT * FROM runs WHERE workflow_id=? AND admission_key=?').bind(workflow_id,idempotency_key).first<RunRow>();
        if(prior){
          if(expected_published_version_id&&prior.version_id!==expected_published_version_id)
            throw new StateError('published_version_changed');
          if(allowTransientFile)throw new StateError('selected_file_duplicate_admission');
          if(prior.request_digest!==request_digest)throw new StateError('idempotency_conflict');
          if(expected_version_id&&prior.version_id!==expected_version_id&&!trustedEmail)
            throw new StateError('published_version_changed');
          return this.reconcileStart(prior);
        }
      }

      const latest=await this.row(workflow_id);
      if(latest.state!=='active')throw new StateError('workflow_not_active');
      if(latest.active_version_id!==version)throw new StateError('published_version_changed');
      throw new StateError('run_capacity_exceeded');
    }
    try{await this.env.WORKFLOW.create({id,params:{run_id:id}});await this.db.prepare("UPDATE runs SET start_state='started',updated_at=? WHERE id=? AND start_state IN ('reserved','start_unknown')").bind(now(),id).run();return {run_id:id,published_version_id:version,status:'queued',start_state:'started'};}
    catch {
      await this.db.prepare("UPDATE runs SET start_state='start_unknown',updated_at=? WHERE id=? AND start_state='reserved'").bind(now(),id).run();
      const prior=await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(id).first<RunRow>();
      const ack=await this.reconcileStart(prior!);return ack;
    }
  }
  private async reconcileStart(row:RunRow){
    if(row.parent_run_id)throw new StateError('child_start_requires_parent');
    let recoveryPlan:Plan|undefined;
    // A stale start-unknown retired Run must not be re-created, even with its
    // original instance ID. Leave the original unknown reservation untouched.
    if(!['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)){
      const v=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
        .bind(row.version_id).first<{plan:string}>();
      let plan:unknown;
      try{plan=JSON.parse(v?.plan??'');}catch{throw new StateError('published_plan_invalid');}
      if(hasRetiredGitHubFileAction(plan)||hasRetiredBarkAction(plan)||hasRetiredWeixinAction(plan)||hasRetiredPollTrigger(plan))return {run_id:row.id,
        published_version_id:row.version_id,
        status:row.start_state==='started'?row.outcome:'start_unknown',
        start_state:row.start_state,idempotent_replay:true};
      recoveryPlan=plan as Plan;
    }
    const started=()=>({run_id:row.id,published_version_id:row.version_id,status:row.outcome,start_state:'started',idempotent_replay:true});
    if(row.start_state==='started')return started();
    // D1 business terminal state is authoritative. An existing instance can
    // still repair a lost start ACK; a missing/unknown instance must never
    // downgrade the known result or cause a replacement execution.
    if(['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)){
      const observation=await observeInstance(this.env.WORKFLOW,row.instance_id);
      if(observation.kind==='found'){
        await this.db.prepare("UPDATE runs SET start_state='started',updated_at=? WHERE id=? AND start_state IN ('reserved','start_unknown')").bind(now(),row.id).run();
        await this.rememberNativeTerminal(row,observation);
      }
      return {run_id:row.id,published_version_id:row.version_id,status:row.outcome,start_state:observation.kind==='found'?'started':row.start_state,idempotent_replay:true};
    }
    // A generic get/status rejection is NOT evidence that an instance is absent.
    // In particular, network failures must never cause an automatic create.
    let observation=await observeInstance(this.env.WORKFLOW,row.instance_id);
    if(observation.kind==='found'){
      await this.db.prepare("UPDATE runs SET start_state='started',updated_at=? WHERE id=? AND start_state IN ('reserved','start_unknown')").bind(now(),row.id).run();
      await this.rememberNativeTerminal(row,observation);
      return started();
    }
    if(observation.kind==='missing' && row.outcome==='queued' && now()-row.created_at<START_RECONCILE_WINDOW_MS){
      // Recreate only while every saved Cloudflare Action still resolves to its
      // exact current Provider contract. This is catalog-driven, not a retired-ID
      // list, and only adds lookups on the positive-missing recovery path.
      for(const step of recoveryPlan?.steps??[]){
        if(step.uses!=='action.run'||step.with.executor!=='cloudflare')continue;
        const action=step.with.action,digest=step.with.contract_digest;
        if(typeof action!=='string'||typeof digest!=='string'||!this.env.ACTIONS)
          return {run_id:row.id,published_version_id:row.version_id,
            status:'start_unknown',start_state:'start_unknown',idempotent_replay:true};
        let live;
        try{live=await this.env.ACTIONS.getContract(action,digest);}catch{
          return {run_id:row.id,published_version_id:row.version_id,
            status:'start_unknown',start_state:'start_unknown',idempotent_replay:true};
        }
        if(!reviewedActionDeployment(live,digest))
          return {run_id:row.id,published_version_id:row.version_id,
            status:'start_unknown',start_state:'start_unknown',idempotent_replay:true};
      }
      // Positive missing evidence: create only with the ORIGINAL deterministic ID.
      try{await this.env.WORKFLOW.create({id:row.instance_id,params:{run_id:row.id}});}catch{}
      observation=await observeInstance(this.env.WORKFLOW,row.instance_id);
      if(observation.kind==='found'){
        await this.db.prepare("UPDATE runs SET start_state='started',updated_at=? WHERE id=? AND start_state IN ('reserved','start_unknown')").bind(now(),row.id).run();
        await this.rememberNativeTerminal(row,observation);
        return started();
      }
    }
    if(observation.kind==='missing' && row.outcome==='queued' && now()-row.created_at>=START_RECONCILE_WINDOW_MS){
      await this.db.prepare("UPDATE runs SET outcome='indeterminate',error_code='start_unconfirmed',updated_at=? WHERE id=? AND outcome='queued' AND start_state IN ('reserved','start_unknown') AND created_at<=?")
        .bind(now(),row.id,now()-START_RECONCILE_WINDOW_MS).run();
    }
    const latest=await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(row.id).first<RunRow>();
    if(latest?.outcome==='indeterminate')return {run_id:row.id,published_version_id:row.version_id,status:'indeterminate',start_state:latest.start_state,idempotent_replay:true};
    if(latest?.start_state==='started')return {run_id:row.id,published_version_id:row.version_id,status:latest.outcome,start_state:'started',idempotent_replay:true};
    // Unknown lookup error: retain quota and audit identity until observation works.
    return {run_id:row.id,published_version_id:row.version_id,status:'start_unknown',start_state:'start_unknown',idempotent_replay:true};
  }
  private async rememberNativeTerminal(row:RunRow, observation:InstanceObservation):Promise<void>{
    try{
      const saved=await recordNativeTerminalObservation(this.db,row,observation);
      if(saved==='conflict')console.warn('workflow_terminal_observation_conflict',row.id);
    }catch{console.warn('workflow_terminal_observation_unavailable',row.id);}
  }
  private async settleNativeOutcome(row:RunRow, native:string):Promise<RunRow>{
    if(row.start_state!=='started'||!['queued','running'].includes(row.outcome))return row;
    // The native engine may have stopped after the proven business effect but
    // before Bark completed. Only an exact, still-immutable source receipt can
    // repair this parent; never re-run the physical effect or the notification.
    if(['complete','errored','terminated'].includes(native)&&row.outcome==='running'){
      try{
        const published=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
          .bind(row.version_id).first<{plan:string}>();
        if(published&&await settleVerifiedAuxiliaryBusiness(this.db,
          JSON.parse(published.plan) as Plan,row.id))
          return (await this.db.prepare('SELECT * FROM runs WHERE id=?')
            .bind(row.id).first<RunRow>())!;
      }catch{/* Missing proof retains existing indeterminate behavior. */}
    }
    const terminalError=unresolvedNativeTerminalError(native,row.outcome);
    if(terminalError){
      await this.db.prepare("UPDATE runs SET outcome='indeterminate',error_code=?,updated_at=? WHERE id=? AND outcome IN ('queued','running')")
        .bind(terminalError,now(),row.id).run();
      return (await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(row.id).first<RunRow>())!;
    }
    if(native==='complete'){
      if(row.native_complete_seen_at===null){
        await this.db.prepare("UPDATE runs SET native_complete_seen_at=? WHERE id=? AND native_complete_seen_at IS NULL AND outcome IN ('queued','running')")
          .bind(now(),row.id).run();
      }else if(shouldExpireUnconfirmedOutcome(native,row.outcome,row.native_complete_seen_at,now())){
        await this.db.prepare("UPDATE runs SET outcome='indeterminate',error_code='outcome_unconfirmed',updated_at=? WHERE id=? AND native_complete_seen_at<=? AND outcome IN ('queued','running')")
          .bind(now(),row.id,now()-OUTCOME_SETTLE_WINDOW_MS).run();
      }
    }else if(row.native_complete_seen_at!==null){
      await this.db.prepare("UPDATE runs SET native_complete_seen_at=NULL WHERE id=? AND outcome IN ('queued','running')")
        .bind(row.id).run();
    }
    return (await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(row.id).first<RunRow>())!;
  }
  /** Recover only opted-in unsettled Runs with existing terminal evidence
   * or stale top-level start reservations, regardless of trigger. Never poll ordinary running instances. */
  async reconcileFailureNotificationRuns(limit:number){
    if(limit<=0)return;
    const t=now(),cutoff=t-START_RECONCILE_WINDOW_MS;
    const {results}=await this.db.prepare(`SELECT r.*,v.plan FROM runs r
      JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
      WHERE r.outcome IN ('queued','running')
        AND CASE WHEN json_valid(v.plan) THEN json_extract(v.plan,'$.failure_notification')=1 ELSE 0 END
        AND ((r.start_state='started' AND r.execution_terminal_proof IS NOT NULL
          AND (r.native_complete_seen_at IS NULL OR r.native_complete_seen_at<=?))
          OR (r.parent_run_id IS NULL AND r.outcome='queued' AND r.start_state IN ('reserved','start_unknown')
          AND r.created_at<=?
          AND NOT EXISTS(SELECT 1 FROM workflow_failure_notifications n WHERE n.run_id=r.id)))
      ORDER BY r.updated_at,r.id LIMIT ?`)
      .bind(t-OUTCOME_SETTLE_WINDOW_MS,cutoff,limit).all<RunRow & {plan:string}>();
    for(const row of results){
      try{
        const plan=JSON.parse(row.plan) as unknown;
        if(hasRetiredGitHubFileAction(plan)||hasRetiredBarkAction(plan))continue;
        if(row.start_state!=='started'){
          await this.reconcileStart(row);
          await recordUnconfirmedRunStart(this.db,row.id,cutoff,t);
          continue;
        }
        const proof=JSON.parse(row.execution_terminal_proof??'null') as {instance_id?:string;status?:string;observed_at?:number}|null;
        if(proof?.instance_id===row.instance_id&&['complete','errored','terminated'].includes(proof.status??'')&&
          Number.isSafeInteger(proof.observed_at)&&Number(proof.observed_at)>0)
          await this.settleNativeOutcome(row,proof.status!);
      }catch{console.warn('workflow_failure_notification_recovery_unavailable',row.id);}
    }
  }
  async status(run_id:string,ownerUi=false){
    assertId(run_id);let row=await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(run_id).first<RunRow>();
    if(!row)throw new StateError('run_not_found');
    const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .bind(row.version_id).first<{plan:string}>();
    if(!version)throw new StateError('version_missing');
    let publishedPlan:Plan;
    try{publishedPlan=JSON.parse(version.plan) as Plan;}catch{throw new StateError('published_plan_invalid');}
    const legacy=hasRetiredGitHubFileAction(publishedPlan)||hasRetiredBarkAction(publishedPlan)||hasRetiredWeixinAction(publishedPlan)||hasRetiredPollTrigger(publishedPlan);
    // Historical snapshots are readable without re-creating unknown native
    // instances or rewriting original Run/Step outcome facts.
    if(!legacy&&(row.start_state==='reserved'||row.start_state==='start_unknown')){
      if(!row.parent_run_id)await this.reconcileStart(row);
      row=(await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(run_id).first<RunRow>())!;
    }
    let native='unknown';
    if(!legacy&&row.start_state==='started' &&
      (['queued','running'].includes(row.outcome)||row.execution_terminal_proof===null)){
      const observed=await observeInstance(this.env.WORKFLOW,row.instance_id);
      if(observed.kind==='found'){
        native=observed.status;
        await this.rememberNativeTerminal(row,observed);
        row=await this.settleNativeOutcome(row,native);
      }
    }
    const stored=(await this.db.prepare('SELECT step_id,status,error_code FROM run_steps WHERE run_id=? ORDER BY step_id').bind(run_id).all<{step_id:string;status:string;error_code:string|null}>()).results;
    const terminal=['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)||native==='complete';
    const byId=new Map(stored.map(s=>[s.step_id,s]));
    const dynamicIds=new Set(publishedPlan.steps.flatMap(s=>{
      if(s.uses!=='flow.foreach')return [];
      const templates=(Array.isArray(s.with.templates)?s.with.templates:[s.with.template]) as
        Array<{id?:unknown}|undefined>;
      const count=s.with.max_items;
      if(!Number.isSafeInteger(count)||Number(count)<1||Number(count)>8||
         !templates.length||templates.length>4||
         templates.some(template=>typeof template?.id!=='string'))return [];
      return Array.from({length:count as number},(_,index)=>
        templates.map(template=>s.id+'_'+index+'_'+template!.id)).flat();
    }));
    const steps=[
      ...publishedPlan.steps.map(s=>{
        const saved=byId.get(s.id);
        if(saved && ['succeeded','failed','skipped','indeterminate','cancelled'].includes(saved.status))return saved;
        return {step_id:s.id,status:terminal?'indeterminate':saved?.status??'waiting',error_code:saved?.error_code??null};
      }),
      ...stored.filter(s=>dynamicIds.has(s.step_id)).map(saved=>
        terminal&&!['succeeded','failed','skipped','indeterminate'].includes(saved.status)
          ?{...saved,status:'indeterminate'}:saved),
    ].sort((a,b)=>a.step_id<b.step_id?-1:a.step_id>b.step_id?1:0);
    // A Session may remain live after the parent Workflow succeeds at Ready.
    // Expose its last durable state independently without calling it "online":
    // the GitHub physical health is not live-verified by this D1 snapshot.
    const hasSessions=publishedPlan.steps.some(s=>
      s.uses==='github.run'&&s.with.capability==='github.action'&&
      (s.with.action as {type?:unknown}|undefined)?.type==='session');
    if(hasSessions&&this.env.GITHUB_DISPATCH_TOKEN){
      // Status/Result are reconciliatory tools. A completed parent cannot
      // mask its still-running physical Session, and API outages cannot free
      // a slot. At most four active Sessions exist globally.
      const active=(await this.db.prepare(`SELECT s.step_id,a.attempt_id
        FROM session_executions s
        LEFT JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
        WHERE s.run_id=? AND s.state!='terminated' ORDER BY s.step_id LIMIT 4`)
        .bind(run_id).all<{step_id:string;attempt_id:string|null}>()).results;
      for(const session of active){
        if(!session.attempt_id)continue;
        try{
          await reconcilePersistedGitHubActionAttempt(
            this.db,session.attempt_id,this.env.GITHUB_DISPATCH_TOKEN);
          await releaseVerifiedSessionSlot(this.db,run_id,session.step_id);
        }catch{
          // GitHub API unknown never means terminal or capacity released.
        }
      }
    }
    // A Web Session has no Tailnet hostname. Never advertise a
    // guessed MagicDNS host for it just because its GitHub job became Ready.
    const tailnetSteps=new Map<string,{name:string;fixedHostname:boolean}>(publishedPlan.steps.flatMap(step=>{
      if(step.uses!=='github.run'||step.with.capability!=='github.action')return [];
      const action=step.with.action as {repository?:unknown;repositoryId?:unknown;
        workflowPath?:unknown;inputs?:unknown}|undefined;
      const executor=currentExecutorRepository(this.env.WORKFLOW_GITHUB_ACTION_IDENTITY);
      if(!executor||!action||action.repository!==executor.repository||
         action.repositoryId!==executor.repositoryId)return [];
      const name=action.workflowPath==='.github/workflows/windows.yml'?'session-windows':
        action.workflowPath==='.github/workflows/ubuntu.yml'?'session-ubuntu':null;
      // Single-instance admission is independent of Tailnet hostname mode.
      // Web Sessions never receive a fabricated private hostname.
      const inputs=action.inputs&&typeof action.inputs==='object'&&!Array.isArray(action.inputs)
        ?action.inputs as Record<string,unknown>:null;
      return name?[[step.id,{name,fixedHostname:inputs?.session_mode==='fixed'}] as const]:[];
    }));
    const sessions=hasSessions?(await this.db.prepare(`SELECT s.step_id,s.state,s.session_url,s.fixed_key,
      s.updated_at,a.attempt_id,a.candidate_run_id,a.candidate_run_attempt,a.state AS attempt_state
      FROM session_executions s
      LEFT JOIN step_attempts a ON a.run_id=s.run_id AND a.step_id=s.step_id
      WHERE s.run_id=? ORDER BY s.step_id`).bind(run_id)
      .all<{step_id:string;state:string;session_url:string|null;fixed_key:string|null;updated_at:number;attempt_id:string|null;candidate_run_id:number|null;candidate_run_attempt:number|null;attempt_state:string|null}>()).results
      .map(record=>({step_id:record.step_id,attempt_id:record.attempt_id,
        session_mode:record.fixed_key?'fixed':'temporary',
        recorded_state:record.state,
        recorded_at:record.updated_at,
        session_url:record.state==='ready'?record.session_url:null,
        github_run_id:record.candidate_run_id,
        github_run_attempt:record.candidate_run_attempt,
        // The pinned Runner validates the exact MagicDNS name before signed Ready.
        // This locator is not proof of physical connectivity.
        private_hostname:record.state==='ready' && tailnetSteps.has(record.step_id) &&
          Number.isSafeInteger(record.candidate_run_id) &&
          (record.candidate_run_id??0)>0
          && Number.isSafeInteger(record.candidate_run_attempt)
          && (record.candidate_run_attempt??0)>0
          ?(tailnetSteps.get(record.step_id)?.fixedHostname
            ?tailnetSteps.get(record.step_id)?.name??null
            :'sa-'+record.candidate_run_id+'-a'+record.candidate_run_attempt):null,
        attempt_state:record.attempt_state})):[];
    // The Session terminal state is written only after physical GitHub
    // confirmation. Repair the request-only Saga receipt after that proof,
    // without inferring physical cleanup from a native rollback ACK.
    if(publishedPlan.saga)for(const step of publishedPlan.steps){
      if(!step.compensate)continue;
      const receipt=byId.get('__saga_'+step.id);
      if(receipt?.status!=='requested')continue;
      const updated=await this.db.prepare(`UPDATE run_steps
        SET status='succeeded',updated_at=?
        WHERE run_id=? AND step_id=? AND status='requested'
        AND EXISTS(SELECT 1 FROM session_executions session
          JOIN step_attempts attempt ON attempt.run_id=session.run_id
            AND attempt.step_id=session.step_id
            AND attempt.capability_id='github.action'
          WHERE session.run_id=run_steps.run_id AND session.step_id=?
            AND session.state='terminated'
            AND attempt.state IN ('succeeded','failed','cancelled'))`)
        .bind(now(),run_id,'__saga_'+step.id,step.id).run();
      if(updated.meta.changes===1)receipt.status='succeeded';
    }
    const saga=publishedPlan.saga?(()=>{
      const triggered=(row.outcome==='cancelled'&&publishedPlan.saga!.on.includes('cancel'))||
        sagaFailureRequired(publishedPlan,row.outcome,row.error_code);
      const compensations=publishedPlan.steps.filter(s=>s.compensate).map(s=>{
        const prior=byId.get('__saga_'+s.id);
        const session=sessions.find(record=>record.step_id===s.id);
        const physicalTerminated=session?.recorded_state==='terminated';
        const confirmed=prior?.status==='succeeded'||(
          prior?.status==='requested'&&physicalTerminated);
        const status=confirmed?'succeeded':prior?.status??(
          triggered&&byId.get(s.id)?.status==='succeeded'?'unconfirmed':'not_required');
        return {step_id:s.id,kind:s.compensate!.kind,status,
          // Report verified physical termination independently of how it
          // happened; a manually cancelled Session is not Saga success.
          physical_terminated:physicalTerminated||confirmed};
      });
      return {on:publishedPlan.saga!.on,acid_rollback:false,
        status:!triggered?'not_triggered':
          compensations.some(x=>['requested','indeterminate','unconfirmed','running'].includes(x.status))?
            'incomplete':compensations.some(x=>x.status==='uncleared')?'partial':
            'settled',
        compensations};
    })():null;
    // A Session result and a source-bound notification merely repeat the
    // connection/receipt already shown in the Portal. Other steps may yield
    // independent business output; use the Run's pinned Plan, not today's plan.
    const sessionIds=new Set(publishedPlan.steps.filter(s=>s.uses==='github.run'&&
      s.with.capability==='github.action'&&(s.with.action as {type?:unknown})?.type==='session').map(s=>s.id));
    const hasBusinessResult=!sessionIds.size||publishedPlan.steps.some(s=>
      !sessionIds.has(s.id)&&!(s.uses==='action.run'&&s.with.executor==='cloudflare'&&
      s.with.provider==='bark'&&(s.with.action==='bark.send'||s.with.action==='bark.send_notification')&&
      sessionIds.has((s.with.input as {session_step_id?:string})?.session_step_id??'')));
    const taskReport=terminal?await selectedTaskReport(this.db,publishedPlan,run_id):undefined;
    const notification=publishedPlan.failure_notification===true?await readFailureNotification(this.db,run_id):null;
    return {run_id,workflow_id:row.workflow_id,published_version_id:row.version_id,start_state:row.start_state,status:['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)?row.outcome:row.start_state!=='started'?'start_unknown':applyStatus(native,row.outcome),steps,...(notification?{failure_notification:notification}:{}),...(hasSessions?{sessions}:{}),...(saga?{saga}:{}),...(taskReport?{task_report:taskReport}:{}),...(ownerUi?{has_business_result:hasBusinessResult}:{})};
  }
  /** Read the pinned Step and durable evidence without reconciliation. */
  async stepResult(run_id:string,step_id:string){
    assertId(run_id);
    if(!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(step_id))throw new StateError('invalid_step_id');
    const row=await this.db.prepare(`SELECT r.workflow_id,r.version_id,r.outcome,r.start_state,v.plan
      FROM runs r JOIN workflow_versions v ON v.id=r.version_id WHERE r.id=?`)
      .bind(run_id).first<{workflow_id:string;version_id:string;outcome:string;start_state:string;plan:string}>();
    if(!row)throw new StateError('run_not_found');
    const plan=JSON.parse(row.plan) as Plan;
    const step=plan.steps.find(s=>s.id===step_id);
    if(!step)throw new StateError('step_not_found');
    const publicHttp=step.uses==='http.request'&&!Object.hasOwn(plan,'http_approvals');
    const publicDispatch=step.uses==='mcp.call'&&step.with.scope==='write'&&step.with.tool===REVIEWED_DISPATCH_TOOL&&
       step.with.endpoint===PRODUCTION_PORTAL_ENDPOINT&&plan.mcp_write_execution_approved===true&&
       plan.mcp_target_risks_accepted===true&&
       reviewedWriteArguments(step.with.arguments,REVIEWED_DISPATCH_TOOL)&&
       Boolean(plan.mcp_approvals?.some(g=>g.endpoint===step.with.endpoint&&g.tool===step.with.tool&&
         g.scope==='write'&&g.schema_digest===step.with.schema_digest));
    const receipt=await this.db.prepare('SELECT status,output,error_code FROM run_steps WHERE run_id=? AND step_id=?')
      .bind(run_id,step_id).first<{status:string;output:string|null;error_code:string|null}>();
    const publicProjection=plan.output?.step===step_id&&Boolean(plan.output.schema);
    const publicResult=publicHttp||publicDispatch||publicProjection;
    let result:unknown=null;
    if((publicHttp||(publicProjection&&receipt?.status==='succeeded'))&&receipt?.output){
      try{
        const value=JSON.parse(receipt.output);
        if(publicHttp||!validateActionInputValues(plan.output?.schema,value))result=value;
      }catch{/* Unreadable historical results are not confirmed public outputs. */}
    }else if(publicDispatch&&receipt?.status==='succeeded'&&receipt.output){
      try{
        const safe=reviewedDispatchReceipt(JSON.parse(receipt.output),(step.with.arguments as {repo:string}).repo);
        if(safe)result={content:[{type:'text',text:JSON.stringify(safe)}]};
      }catch{/* Missing or unrecognized receipt is not a confirmed Run identity. */}
    }
    const attempt=step.uses==='github.run'?await this.db.prepare(
      "SELECT * FROM step_attempts WHERE run_id=? AND step_id=? AND capability_id='github.action'")
      .bind(run_id,step_id).first<PersistedGitHubAttemptIdentity>():null;
    const invocation=step.uses==='action.run'?await this.db.prepare(
      'SELECT invocation_id FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?')
      .bind(run_id,step_id).first<{invocation_id:string}>():null;
    const status=receipt?.status??'not_recorded';
    const blockers=status==='skipped'&&receipt?.error_code==='dependency_blocked'&&step.needs.length?
      (await this.db.prepare('SELECT step_id,status FROM run_steps WHERE run_id=? AND step_id IN ('+
        step.needs.map(()=>'?').join(',')+') ORDER BY step_id')
        .bind(run_id,...step.needs).all<{step_id:string;status:string}>()).results:undefined;
    const child=step.uses==='flow.child'?await this.db.prepare(
      'SELECT id,outcome FROM runs WHERE parent_run_id=? AND parent_step_id=?')
      .bind(run_id,step_id).first<{id:string;outcome:string}>():null;
    const githubIdentity=attempt&&resolvePersistedGitHubAction(plan,attempt);
    // A confirmed dispatch identifies the physical Run even before its signed
    // Claim. Claim remains a prerequisite for successful business execution.
    const githubRun=githubIdentity&&attempt&&['confirmed','claimed','succeeded','failed','cancelled'].includes(attempt.state)&&
      attempt.candidate_run_id!==null&&attempt.candidate_run_attempt!==null?
      {repository:attempt.repository,run_id:attempt.candidate_run_id,run_attempt:attempt.candidate_run_attempt}:undefined;
    return limitResult({run_id,workflow_id:row.workflow_id,published_version_id:row.version_id,
      run_status:row.outcome,start_state:row.start_state,step_id,status,uses:step.uses,
      error_code:receipt?.error_code??null,result,
      result_state:!publicResult?'not_public':!receipt?'not_recorded':result!==null?'available':'unavailable',
      ...(status==='skipped'?{skip_reason:receipt?.error_code??'unknown'}:{}),
      ...(blockers?{dependencies:blockers}:{}),
      ...(attempt?{github_attempt:{state:attempt.state,...githubRun}}:{}),
      ...(invocation?{cloudflare_invocation_id:invocation.invocation_id}:{}),
      ...(child?{child_run:{run_id:child.id,status:child.outcome}}:{}),
    },64*1024);
  }
  async result(run_id:string,ownerUi=false){
    const meta=await this.status(run_id,ownerUi);
    const row=await this.db.prepare('SELECT result,error_code FROM runs WHERE id=?').bind(run_id).first<{result:string|null;error_code:string|null}>();
    const artifactReferences=await workflowGitHubArtifactReferences(
      this.db,run_id,this.env.GITHUB_DISPATCH_TOKEN);
    const businessResult=row?.result?JSON.parse(row.result):null;
    // Historical sealed-claim ciphertext remains in D1 for audit, but
    // decryption and new claims are retired with their unused RSA keys.
    const legacyClaim=businessResult&&typeof businessResult==='object'&&
      !Array.isArray(businessResult)&&Object.hasOwn(businessResult,'claim_receipt_ref');
    return limitResult({...meta,result:businessResult,
      ...(legacyClaim?{claim_status:'retired'}:{}),
      ...(artifactReferences.length?{artifact_references:artifactReferences}:{}),
      error_code:row?.error_code??null},64*1024);
  }
}
