Warning: truncated output (original token count: 24925)
Total output lines: 1471

import {asciiLower} from './discovery-query.ts';
import {cronScheduledAt} from './cron.ts';
import {resolvePublicActionDefinition} from './public-action-definition.ts';
import {needsExplicitCloudflareEffectGrant} from './action-catalog.ts';
import {requestGitHubActionCancellation} from './github-action-cancel.ts';
import {workflowGitHubArtifactReferences} from './github-action-artifacts.ts';
import {compensateCancelledSessions} from './saga.ts';
import {cancelAwaitedChild} from './child-cancel.ts';
import {ACTIVE_CAPACITY_UNITS_SQL,capacityAdmissionPredicate} from './child-capacity.ts';
import { PRODUCTION_PORTAL_ENDPOINT } from './mcp-public-fetch.ts';
import {reconcilePersistedGitHubActionAttempt} from './github-action-attempt-reconcile.ts';
import {releaseVerifiedSessionSlot,releaseNeverDispatchedSessionSlot} from './github-action-session.ts';
import { discoverGitHubActions } from './github-action-discovery.ts';
import { verifyActionDispatchRef } from './github-action-dispatch-ref.ts';
import {containsDynamicForeachTaskInputs,validateForeachTaskInputTemplate,isSessionDurationInputRef} from './github-action-inputs.ts';
import { reviewedGitHubAction, assertReviewedGitHubAction, type ReviewedGitHubAction } from './github-action-review.ts';
import { currentExecutorRepository } from './github-action-catalog.ts';
import {hasHistoricalTaggedGitHubAction,isDynamicMainAction} from './github-action-main.ts';
import { compilePublicPlan, assertPublicActionSyntax, PlanError, canonicalJsonString, validateStaticOutputReferences } from './plan.ts';
import {settleVerifiedAuxiliaryBusiness} from './auxiliary-bark-recovery.ts';
import {observeInstance, recordNativeTerminalObservation, type InstanceObservation, shouldExpireUnconfirmedOutcome, unresolvedNativeTerminalError, OUTCOME_SETTLE_WINDOW_MS} from './instance-observation.ts';
import YAML from 'yaml';
import {reviewedActionDeployment,cloudflareActionManifest,hasRetiredWeixinAction} from './cloudflare-action-contract.ts';
import {publishedRunInterface} from './published-run-interface.ts';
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
import type { Plan, Step, ReadonlyOperation } from './plan.ts';
import {httpOperation,type HttpOperation} from './http-action.ts';
import {httpAuthorization,changeHttpAuthorization} from './http-authorization.ts';
import {isFixedUbuntuPlan} from './owner-ui-contract.ts';

export type Env = {
  DB: D1Database;
  MCP_ACCESS_TOKEN: string;
  WORKFLOW: {
    create(options:{id:string;params:{run_id:string}}):Promise<unknown>;
    get(id:string):Promise<{status():Promise<{status:string}>;terminate?(options?:{rollback?:boolean}):Promise<void>;sendEvent?(event:{type:string;payload:unknown}):Promise<void>}>;
  };
  CLERK_OWNER_USER_ID?: string;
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
  WORKFLOW_MCP_PORTAL_CLIENT_ID?: string;
  WORKFLOW_MCP_PORTAL_CLIENT_SECRET?: string;
  // The sole approved Portal is fixed by release configuration.
  WORKFLOW_MCP_PORTAL_ENDPOINT?: string;
  // Production GitHub requires explicit opt-in and fixed OIDC/executor pins.
  WORKFLOW_GITHUB_DISPATCH_TOKEN?: string;
  // Server-owned, read-only Action discovery scopes; no publication or execution grant.
  WORKFLOW_GITHUB_ACTION_IDENTITY?: string;
  // Separate GitHub-issued OIDC audience for immutable Action claims.
  // This is an identity binding, not an execution feature switch.
  WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE?: string;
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
  if(e instanceof StateError||e instanceof PlanError)return e.code;
  // Only our narrowly named discovery failures are safe to expose. Never
  // reflect GitHub response bodies, transport exceptions or request secrets.
  if(e instanceof Error&&/^github_(?:discovery|action_catalog|action_tag_discovery)_[a-z_]{1,40}$/.test(e.message))
    return e.message;
  return 'internal_error';
}
export function limitResult<T>(value:T,maxBytes=MAX_RESULT):T {if(new TextEncoder().encode(JSON.stringify(value)).byteLength>maxBytes)throw new StateError('result_too_large');return value;}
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
type RunRow={id:string;parent_run_id:string|null;workflow_id:string;version_id:string;instance_id:string;request_digest:string;start_state:string;outcome:string;result:string|null;error_code:string|null;inputs:string;created_at:number;updated_at:number;native_complete_seen_at:number|null;execution_terminal_proof:string|null};
const workflowView=(row:WorkflowRow)=>({workflow_id:row.id,name:row.name,draft_revision:row.draft_revision,definition:row.draft,published_version_id:row.active_version_id,state:row.state});
type RecentRunSnapshot={run_id:string;published_version_id:string;created_at:number;
  updated_at:number;start_state:string;recorded_outcome:string;error_code:string|null;
  cron_scheduled_at:number|null};
type WorkflowGetResponse=ReturnType<typeof workflowView>&{
  published_run_interface:ReturnType<typeof publishedRunInterface>|null;
  recent_runs?:RecentRunSnapshot[];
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
        published_run_interface:publishedRunInterface(plan,row.active_version_id)};
    }
    if(recent_runs_limit===undefined)return response;
    const recentRuns=await this.db.prepare(`SELECT r.id,r.version_id,r.created_at,r.updated_at,
      r.start_state,r.outcome,r.error_code,r.admission_key,
      CASE WHEN json_valid(v.plan) THEN json_extract(v.plan,'$.triggers[0].type') ELSE NULL END AS trigger_type
      FROM runs r LEFT JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
      WHERE r.workflow_id=? ORDER BY r.created_at DESC,r.id DESC LIMIT ?`)
      .bind(workflow_id,recent_runs_limit)
      .all<{id:string;version_id:string;created_at:number;updated_at:number;
        start_state:string;outcome:string;error_code:string|null;admission_key:string|null;trigger_type:string|null}>();
    return {...response,recent_runs:recentRuns.results.map(run=>({
      run_id:run.id,published_version_id:run.version_id,created_at:run.created_at,
      updated_at:run.updated_at,start_state:run.start_state,
      recorded_outcome:run.outcome,error_code:run.error_code,
      cron_scheduled_at:run.trigger_type==='cron'?cronScheduledAt(run.admission_key,run.created_at):null,
    }))};
  }
  /** Owner UI view over the existing Published Plan, Run and Session records. */
  async ownerUbuntuSnapshot(){
    const rows=await this.db.prepare(`SELECT w.id,w.name,w.state,w.active_version_id,v.plan
      FROM workflows w JOIN workflow_versions v ON v.workflow_id=w.id AND v.id=w.active_version_id
      WHERE w.deleted_at IS NULL AND w.state='active'`).all<{
        id:string;name:string;state:string;active_version_id:string;plan:string;
      }>();
    const plans=rows.results.filter(row=>{
      try{return isFixedUbuntuPlan(JSON.parse(row.plan));}catch{return false;}
    });
    if(plans.length!==1)throw new StateError(plans.length?'fixed_ubuntu_plan_ambiguous':'fixed_ubuntu_plan_unavailable');
    const selected=plans[0]!;
    const meta=await this.get(selected.id,5);
    const duration=meta.published_run_interface &&
      typeof meta.published_run_interface==='object' &&
      (meta.published_run_interface as {inputs?:Record<string,unknown>}).inputs?.duration_minutes;
    const durationShape=duration && typeof duration==='object' ? duration as Record<string,unknown> : null;
    const available=durationShape?.type==='integer'&&durationShape.required===false&&
      durationShape.default===300&&durationShape.minimum===1&&durationShape.maximum===300;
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
      duration:{available,default:available?300:undefined,minimum:available?1:undefined,maximum:available?300:undefined},
      recent_runs:meta.recent_runs??[],session,
      slots:all.active_sessions,
    };
  }
  private async row(id:string){const row=await this.db.prepare('SELECT * FROM workflows WHERE id=? AND deleted_at IS NULL').bind(id).first<WorkflowRow>();if(!row)throw new StateError('workflow_not_found');return row;}
  async create(definition:string){
    assertPublicActionSyntax(definition);
    const name=draftName(definition);
    const id=crypto.randomUUID(),time=now();
    await this.db.prepare('INSERT INTO workflows(id,name,draft,draft_revision,state,created_at,updated_at) VALUES(?,?,?,1,\'draft\',?,?)').bind(id,name,definition,time,time).run();
    return {workflow_id:id,draft_revision:1,state:'draft'};
  }
  async update(workflow_id:string,expected_revision:number,definition:string){
    assertId(workflow_id);if(!Number.isSafeInteger(expected_revision)||expected_revision<1)throw new StateError('invalid_revision');
    assertPublicActionSyntax(definition);
    const name=draftName(definition);
    const x=await this.db.prepare('UPDATE workflows SET draft=?,name=?,draft_revision=draft_revision+1,updated_at=? WHERE id=? AND draft_revision=? AND deleted_at IS NULL').bind(definition,name,now(),workflow_id,expected_revision).run();
    if(!x.meta.changes) {await this.row(workflow_id);throw new StateError('revision_conflict');}
    return {workflow_id,draft_revision:expected_revision+1};
  }
  private async checkedGitHubActions(plan:Plan):Promise<ReviewedGitHubAction[]> {
    const actions=reviewedGitHubSteps(plan);
    if(!actions.length)return [];
    const token=this.env.WORKFLOW_GITHUB_DISPATCH_TOKEN;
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
        const isDynamic=path.includes('/template/steps/0/')&&containsDynamicForeachTaskInputs(given);
        const validated=isDynamic?validateForeachTaskInputTemplate(candidate.contract,given):
          expected.type==='session'?{
            ...given,
            ...(isSessionDurationInputRef(given.duration_minutes)?{duration_minutes:300}:{}),
          }:given;
        await assertReviewedGitHubAction(expected,candidate,this.env.WORKFLOW_GITHUB_ACTION_IDENTITY,validated);
        if(!isDynamic){
          // Only a source re-fetched at the reviewed GitHub SHA supplies output fields.
          plan.github_dynamic_input_contracts??={};
          plan.github_dynamic_input_contracts[step.id]=candidate.contract;
        }
        if(isDynamic){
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
      plan.github_dynamic_input_contracts);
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
    if(!Array.isArray(childPlan.steps)||childPlan.steps.some(s=>s…12925 tokens truncated…uts.duration_minutes)>300))
        throw new StateError('github_action_invalid_duration');
    }

    const sessionSteps=activePlan.steps.filter(s=>s.uses==='github.run'&&
      (s.with.action as {type?:unknown}|undefined)?.type==='session');
    if(sessionSteps.length&&(Object.hasOwn(inputs,'profile_mode')||
      sessionSteps.some(s=>Object.hasOwn((s.with.action as {inputs?:Record<string,unknown>}).inputs??{},'profile_mode'))))
      throw new StateError('session_profile_mode_retired');

    // No new or replayed Litterbox invocation is authorized after retirement.
    if(activePlan.steps.some(s=>s.uses==='action.run'&&s.with.provider==='litterbox'))
      throw new StateError('litterbox_action_retired');
    if(hasRetiredGitHubFileAction(activePlan))throw new StateError('github_file_action_retired');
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
       (!this.env.WORKFLOW_GITHUB_DISPATCH_TOKEN||!this.env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE))
      throw new StateError('github_action_executor_not_configured');
    const hasChild=activePlan.steps.some(s=>s.uses==='flow.child');
    const weight=activePlan.steps.some(s=>s.uses==='flow.child'&&s.with.mode!=='detached')?2:1;
    if(hasChild&&(!activePlan.child_approvals||activePlan.child_approvals.length!==1))
      throw new StateError('child_approval_required');
    const id=crypto.randomUUID(),t=now();
    const insert=await this.db.prepare(
      `INSERT OR IGNORE INTO runs(id,workflow_id,version_id,instance_id,admission_key,request_digest,inputs,start_state,outcome,created_at,updated_at,capacity_weight) SELECT ?,?,?,?,?,?,?, 'reserved','queued',?,?,? WHERE EXISTS (SELECT 1 FROM workflows WHERE id=? AND state='active' AND deleted_at IS NULL AND active_version_id=?) AND ${capacityAdmissionPredicate(weight as 1|2)}`
    ).bind(id,workflow_id,version,id,idempotency_key??null,request_digest,inputJson,t,t,weight,workflow_id,version).run();
    if(!insert.meta.changes){
      if(idempotency_key){const prior=await this.db.prepare('SELECT * FROM runs WHERE workflow_id=? AND admission_key=?').bind(workflow_id,idempotency_key).first<RunRow>();
        if(prior){
          if(expected_published_version_id&&prior.version_id!==expected_published_version_id)
            throw new StateError('published_version_changed');
          if(allowTransientFile)throw new StateError('selected_file_duplicate_admission');
          if(prior.request_digest!==request_digest)throw new StateError('idempotency_conflict');
          if(expected_version_id&&prior.version_id!==expected_version_id)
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
    // A stale start-unknown Weixin Run must not be re-created, even with its
    // original instance ID. Leave the original unknown reservation untouched.
    if(!['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)){
      const v=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
        .bind(row.version_id).first<{plan:string}>();
      let plan:unknown;
      try{plan=JSON.parse(v?.plan??'');}catch{throw new StateError('published_plan_invalid');}
      if(hasRetiredWeixinAction(plan))return {run_id:row.id,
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
  async status(run_id:string){
    assertId(run_id);let row=await this.db.prepare('SELECT * FROM runs WHERE id=?').bind(run_id).first<RunRow>();
    if(!row)throw new StateError('run_not_found');
    const version=await this.db.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .bind(row.version_id).first<{plan:string}>();
    if(!version)throw new StateError('version_missing');
    let publishedPlan:Plan;
    try{publishedPlan=JSON.parse(version.plan) as Plan;}catch{throw new StateError('published_plan_invalid');}
    const legacy=hasRetiredWeixinAction(publishedPlan);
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
    if(hasSessions&&this.env.WORKFLOW_GITHUB_DISPATCH_TOKEN){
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
            this.db,session.attempt_id,this.env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
          await releaseVerifiedSessionSlot(this.db,run_id,session.step_id);
        }catch{
          // GitHub API unknown never means terminal or capacity released.
        }
      }
    }
    // A web Quick Tunnel Session has no Tailnet hostname. Never advertise a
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
        (['failed','indeterminate'].includes(row.outcome)&&publishedPlan.saga!.on.includes('failure'));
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
    return {run_id,workflow_id:row.workflow_id,published_version_id:row.version_id,start_state:row.start_state,status:['succeeded','failed','indeterminate','cancelled'].includes(row.outcome)?row.outcome:row.start_state!=='started'?'start_unknown':applyStatus(native,row.outcome),steps,...(hasSessions?{sessions}:{}),...(saga?{saga}:{})};
  }
  async result(run_id:string){
    const meta=await this.status(run_id);
    const row=await this.db.prepare('SELECT result,error_code FROM runs WHERE id=?').bind(run_id).first<{result:string|null;error_code:string|null}>();
    const artifactReferences=await workflowGitHubArtifactReferences(
      this.db,run_id,this.env.WORKFLOW_GITHUB_DISPATCH_TOKEN);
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
