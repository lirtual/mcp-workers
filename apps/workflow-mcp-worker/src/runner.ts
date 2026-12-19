import {explicitWorkflowOutput,isOutputContractError} from './workflow-output.ts';
import {checkCloudflarePublicAdmission} from './cloudflare-public-inputs.ts';
import {resolveWorkflowParameters,WorkflowInputError} from './workflow-parameters.ts';
import {admittedTriggerType,cronScheduledAt} from './cron.ts';
import {parseCompletedCloudflareExecutions,type CloudflareExecutionClosure} from './cloudflare-execution-closure.ts';
import {runPublishedCloudflareAction} from './cloudflare-action-executor.ts';
import {cloudflareSelectedFilePlan} from './cloudflare-selected-file.ts';
import {recordedCloudflareFileStep} from './cloudflare-selected-file-ingress.ts';
import {watchPersistedSessions} from './github-action-session-watch.ts';
import {compensateSession,sagaFailureRequired} from './saga.ts';
import {awaitedChildRunId,transferAwaitedChildCapacity,admitDetachedChild,startReservedDetachedChild,startReservedAwaitedChild} from './child-capacity.ts';
import {canonicalJsonString,PlanError} from './plan.ts';
import {eventTypeForStep,payloadDigest,EVENT_WAIT_UUID} from './event-wait.ts';
import {waitForRuntimeApproval} from './runtime-approval.ts';
import {reservePortalCall} from './portal-authorization.ts';
import {reviewedWriteTool,reviewedWriteArguments,reviewedDispatchCallback,reviewedDispatchReceipt,reviewedReleaseDispatchRuntimeArgs} from './mcp-write-contract.ts';
import {resolveHttpFields,executeHttp,HttpDispatchError} from './http-action.ts';
import { runPublishedGitHubActionTask } from './github-action-task.ts';
import {usesFrozenForeachTaskInputs,reviewedForeachTaskContract,checkedFrozenTaskInputs,frozenTaskInputDigest} from './github-action-foreach-inputs.ts';
import { runPublishedGitHubActionSession } from './github-action-session.ts';
import { WorkflowEntrypoint, type WorkflowEvent, type WorkflowStep } from 'cloudflare:workers';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import {evaluateArguments, evaluateCondition} from './basic-expressions.ts';
import {toolSchemaDigest, PLAN_LIMITS} from './plan.ts';
import {hasRetiredPollTrigger,auxiliaryBarkStepId,type Plan,type Step} from './plan.ts';
import {settleVerifiedAuxiliaryBusiness} from './auxiliary-bark-recovery.ts';
import {hasHistoricalTaggedGitHubAction} from './github-action-main.ts';
import {hasRetiredGitHubFileAction} from './github-file-retirement.ts';
import {hasRetiredBarkAction,hasRetiredWeixinAction} from './cloudflare-action-contract.ts';
import type { Env } from './store.ts';
import { limitResult,WorkflowService } from './store.ts';
import { scopedPublicMcpFetch, PRODUCTION_PORTAL_ENDPOINT, type PortalServiceToken } from './mcp-public-fetch.ts';
import {isWorkflowPortalToolAllowed} from './portal-tool-policy.ts';

import {dependenciesPermitRun,stepSkipReason,evaluateEmit,evaluateMcpArguments,hasUnresolvedArgument,type StepOutcome as Outcome} from './step-logic.ts';
const now=()=>Date.now();
// A condition error is deterministic and occurs before any dispatch fence.
// Keep this catch local to evaluation; an exception after dispatch may still
// mean an external effect occurred.
function preDispatchOutcome(s:Step,ctx:Parameters<typeof stepSkipReason>[1]):Outcome|undefined{
  try{
    const skip=stepSkipReason(s,ctx);
    if(skip)return {status:'skipped',error_code:skip};
  }catch(error){
    if(error instanceof PlanError)return {status:'failed',error_code:error.code};
    throw error;
  }
}

async function callApprovedMcp(env:Env,plan:Plan,step:Step,args:Record<string,unknown>,
  runId:string,stepId:string):Promise<unknown>{
  // Enforce the approved published contract before any remote call.
  if(plan.mcp_target_risks_accepted!==true)throw Error('target_risk_acknowledgment_required');
  const endpoint=step.with.endpoint,tool=step.with.tool,schema_digest=step.with.schema_digest;
  if(typeof endpoint==='string'&&typeof tool==='string'&&
     !isWorkflowPortalToolAllowed(endpoint,tool))
    throw Error('portal_tool_not_available');
  const scope=step.with.scope;
  const write=scope==='write';
  if(scope!=='read'&&!write)throw Error('external_approval_required');
  if(write&&(plan.mcp_write_execution_approved!==true||
     !plan.steps.some(x=>x.id===stepId&&x.uses==='mcp.call'&&x.with.scope==='write')||
     !reviewedWriteArguments(args,tool as string)||
     !reviewedWriteArguments(step.with.arguments,tool as string)||
     (canonicalJsonString(args)!==canonicalJsonString(step.with.arguments)&&
       !reviewedReleaseDispatchRuntimeArgs(step.with.arguments,args))))
    throw Error('mcp_write_approval_required');
  if(step.callback_step!==undefined){
    const pinned=plan.steps.find(x=>x.id===stepId);
    if(!write||!pinned||canonicalJsonString(pinned)!==canonicalJsonString(step)||
       !reviewedDispatchCallback(step,plan.steps)||!EVENT_WAIT_UUID.test(runId)||
       (canonicalJsonString(args)!==canonicalJsonString(step.with.arguments)&&
         !reviewedReleaseDispatchRuntimeArgs(step.with.arguments,args)))
      throw Error('invalid_dispatch_callback');
    args={...args,inputs:{...(args.inputs as Record<string,string>|undefined),
      workflow_event_path:'/events/'+runId+'/'+step.callback_step}};
    if(!reviewedWriteArguments(args,tool as string))throw Error('invalid_dispatch_callback');
  }
  const grant=plan.mcp_approvals?.some(g=>g.endpoint===endpoint&&g.tool===tool&&g.scope===scope&&g.schema_digest===schema_digest);
  if(!grant||typeof endpoint!=='string'||typeof tool!=='string'||
     typeof schema_digest!=='string'||!/^[0-9a-f]{64}$/.test(schema_digest))
    throw Error('external_approval_required');
  // Recompute from the pinned contract so a tampered Plan cannot replace the
  // expected schema while keeping an older authorized digest.
  if(await toolSchemaDigest(step.with.input_schema,step.with.output_schema)!==schema_digest)
    throw Error('approved_schema_changed');
  const client=new Client({name:'workflow-mcp-reviewed-candidate',version:'0.1.0'});
  // Repository-sourced Portal identity cannot be changed by a Draft, a
  // Published Plan, or Run inputs. Only the production Portal is supported.
  const chosenPortal=env.WORKFLOW_MCP_PORTAL_ENDPOINT;
  if(chosenPortal===undefined)throw Error('portal_target_not_configured');
  if(chosenPortal!==PRODUCTION_PORTAL_ENDPOINT || endpoint!==PRODUCTION_PORTAL_ENDPOINT)
    throw Error('portal_target_not_authorized');
  let portalToken:PortalServiceToken|undefined;
  if(endpoint===PRODUCTION_PORTAL_ENDPOINT){
    // Fail closed before making a network request; never fall back to
    // unauthenticated access or pass credentials through Workflow inputs.
    if(!env.MCP_PORTAL_CLIENT_ID||!env.MCP_PORTAL_CLIENT_SECRET)
      throw Error('portal_auth_not_configured');
    portalToken={clientId:env.MCP_PORTAL_CLIENT_ID,clientSecret:env.MCP_PORTAL_CLIENT_SECRET};
  }
  const transport=new StreamableHTTPClientTransport(new URL(endpoint),{
    fetch:scopedPublicMcpFetch(endpoint,fetch,portalToken,PRODUCTION_PORTAL_ENDPOINT),
  });
  try{
    await client.connect(transport);
    const discovered=await client.listTools();
    const matches=discovered.tools.filter(t=>t.name===tool);
    const candidate=matches[0];
    // A live advertised tool is not a grant. Fail closed on identity drift,
    // duplicate names or an unexpected write contract, before reserving.
    if(matches.length!==1 || !candidate ||
       (write?!reviewedWriteTool(candidate):
        candidate.annotations?.readOnlyHint!==true||candidate.annotations?.destructiveHint===true))
      throw Error(write?'write_tool_unconfirmed':'readonly_tool_unconfirmed');
    if(await toolSchemaDigest(candidate.inputSchema,candidate.outputSchema)!==schema_digest)
      throw Error('tool_schema_drift');
    const reservation=await reservePortalCall(env.DB,runId,stepId,plan.mcp_connection_generation??0);
    if(reservation!=='reserved')throw Error(reservation==='cancelled'?'run_cancelled':reservation==='revoked'?
      'portal_connection_revoked':'mcp_dispatch_already_reserved');
    // Once tools/call is attempted, a thrown error, remote error, or unreadable
    // result does not prove the external tool had no side effects.
    try{
      const output=await client.callTool({name:tool,arguments:args});
      if(output.isError)throw Error('remote_tool_failed');
      if(step.callback_step!==undefined){
        const safe=reviewedDispatchReceipt(output,args.repo as string);
        if(!safe)throw Error('dispatch_receipt_unconfirmed');
        return limitResult({content:[{type:'text',text:JSON.stringify(safe)}],
          workflow_run_id:String(safe.workflow_run_id)});
      }
      return limitResult(output);
    }catch{throw Error('external_outcome_unknown');}
  }finally{
    // A stateful peer's optional HTTP DELETE can hang even after tools/call
    // succeeded. Never block the durable Run result on remote teardown; the
    // trusted peer owns expiration of its unused session.
    // SDK close() releases local transport state without sending DELETE.
    await client.close().catch(()=>{});
  }
}

/** GitHub Action dispatch/terminal verification is handled by its own durable helpers. */
async function runGithubStep(
  env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep,
):Promise<Outcome>{
  if(plan.github_execution_approved!==true)
    return {status:'failed',error_code:'github_execution_approval_required'};
  // A malformed persisted Plan must never regain retired executor privileges.
  if(s.with.capability!=='github.action')
    return {status:'failed',error_code:'github_capability_not_registered'};
  return (s.with.action as {type?:unknown}|undefined)?.type==='session'
    ?runPublishedGitHubActionSession(env,plan,s,runId,step)
    :runPublishedGitHubActionTask(env,plan,s,runId,step);
}

const templateIsExternal=(step:Step)=>
  ['mcp.call','github.run'].includes(
    String((step.with.template as {uses?:unknown}|undefined)?.uses));

/** Bounded per-item sequential template. A native array checkpoint freezes
 * expansion before execution, and each external child's own native arguments
 * checkpoint freezes its effective request after same-item dependencies.
 * Mixed templates may contain one reviewed GitHub Task and approved read-only
 * MCP calls; skipped stages never authorize subsequent external dispatch.
 */
async function runMultiForeach(
  env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep,
  ctx:{inputs:Record<string,unknown>;steps:Record<string,Outcome>},
):Promise<Outcome>{
  const config=s.with;
  const children=config.templates as Array<{id:string;uses:string;with:{data?:unknown;arguments?:unknown;action?:unknown};if?:unknown}>;
  const taskStages=Array.isArray(children)?children.flatMap((c,i)=>c?.uses==='github.run'?[i]:[]):[];
  // Keep checkpoint names and decisions for previously Published Plans.
  const legacyTaskShape=taskStages.length===1&&taskStages[0]===1&&
    children?.length===3&&children[0]?.uses==='result.emit'&&children[2]?.uses==='result.emit';
  if(!Array.isArray(children)||children.length<2||children.length>4||
     children.some(c=>!['result.emit','mcp.call','github.run'].includes(c?.uses)||typeof c.id!=='string')||
     taskStages.length>1||
     !Number.isSafeInteger(config.max_items)||Number(config.max_items)<1||
     Number(config.max_items)>8||Number(config.max_items)*children.length+1>32)
    return {status:'failed',error_code:'invalid_foreach_plan'};
  let externalMayHaveStarted=false;
  try{
    const snapshot=await step.do('workflow-'+s.id+'-snapshot',
      {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>{
        const items=evaluateArguments(config.items,ctx);
        if(!Array.isArray(items)||items.length>Number(config.max_items))
          return {valid:false,items:[]} as const;
        return {valid:true,items:limitResult(items)} as const;
      });
    if(!snapshot.valid||!Array.isArray(snapshot.items)||
       snapshot.items.length>Number(config.max_items))
      return {status:'failed',error_code:'invalid_foreach_items'};
    const collected:unknown[]=[];
    let succeeded=0;
    for(const [index,value] of snapshot.items.entries()){
      const localSteps:Record<string,Outcome>={...ctx.steps};
      let final:Outcome={status:'skipped'};
      for(const [stage,child] of children.entries()){
        const childId=s.id+'_'+index+'_'+child.id;
        const localCtx={...ctx,steps:localSteps,item:{value,index}};
        const earlierSucceeded=children.slice(0,stage)
          .every(prior=>localSteps[prior.id]?.status==='succeeded');
        let outcome:Outcome;
        // New mixed sequences fail closed after a skipped prerequisite.
        // Original three-stage Plans retain their native checkpoint names.
        if(taskStages.length>0&&!legacyTaskShape&&!earlierSucceeded){
          outcome=await step.do('workflow-'+childId+'-blocked',
            {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
            async():Promise<Outcome>=>({status:'skipped'}));
        }else if(child.uses==='result.emit'){
          outcome=await step.do('workflow-'+childId,
            {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async():Promise<Outcome>=>{
              // A skipped Task cannot authorize a follow-up stage or
              // manufacture a successful result from an absent receipt.
              if(legacyTaskShape&&child.id===children[2]!.id&&
                 localSteps[children[1]!.id]?.status!=='succeeded')
                return {status:'skipped'};
              if(child.if!==undefined&&!evaluateCondition(child.if,localCtx))
                return {status:'skipped'};
              return {status:'succeeded',output:limitResult(evaluateArguments(child.with.data,localCtx))};
            });
        }else if(child.uses==='github.run'){
          // Only the compiler-authorized emit -> literal Task -> emit shape.
          // Selection is frozen BEFORE any GitHub dispatch; an upstream
          // skipped emit may never trigger the external Task.
          const selected=await step.do('workflow-'+childId+'-selection',
            {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>({
              selected:(legacyTaskShape?
                localSteps[children[0]!.id]?.status==='succeeded':earlierSucceeded)&&
                (child.if===undefined||evaluateCondition(child.if,localCtx)),
            }));
          if(!selected.selected){
            outcome={status:'skipped'};
          }else{
            await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
              SELECT ?,?,'running',? WHERE EXISTS(
                SELECT 1 FROM runs WHERE id=? AND outcome='running')
              ON CONFLICT(run_id,step_id) DO NOTHING`)
              .bind(runId,childId,now(),runId).run();
            externalMayHaveStarted=true;
            const task:Step={id:childId,uses:'github.run',needs:s.needs,with:child.with};
            outcome=await runPublishedGitHubActionTask(env,plan,task,runId,step);
          }
        }else{
          // Never evaluate mutable previous outputs again after this checkpoint.
          // The output is an ordinary JSON object, not a dynamic expression.
          let frozen:{selected:boolean;args_json:string|null};
          try{
            frozen=await step.do('workflow-'+childId+'-args',
              {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>{
                const selected=child.if===undefined||evaluateCondition(child.if,localCtx);
                if(!selected)return {selected:false,args_json:null};
                const evaluated=evaluateArguments(child.with.arguments,localCtx);
                if(!evaluated||typeof evaluated!=='object'||Array.isArray(evaluated)||
                   hasUnresolvedArgument(evaluated))
                  throw Error('invalid_foreach_arguments');
                return {selected:true,args_json:JSON.stringify(limitResult(evaluated as Record<string,unknown>))};
              });
          }catch{
            outcome={status:'failed',error_code:'invalid_foreach_arguments'};
            await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at)
              VALUES(?,?,'failed',?,?) ON CONFLICT(run_id,step_id) DO NOTHING`)
              .bind(runId,childId,outcome.error_code,now()).run();
            return {status:'failed',error_code:'foreach_child_failed'};
          }
          if(!frozen.selected){
            outcome=await step.do('workflow-'+childId,
              {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
              async():Promise<Outcome>=>({status:'skipped'}));
          }else if(!frozen.args_json||typeof frozen.args_json!=='string'){
            outcome={status:'failed',error_code:'invalid_foreach_arguments'};
          }else{
            let args:Record<string,unknown>;
            try{
              const candidate=JSON.parse(frozen.args_json) as unknown;
              if(!candidate||typeof candidate!=='object'||Array.isArray(candidate)||
                 hasUnresolvedArgument(candidate))throw Error('bad_snapshot');
              args=candidate as Record<string,unknown>;
            }catch{
              return {status:'failed',error_code:'invalid_foreach_snapshot'};
            }
            // After entering a dispatch checkpoint, loss of native progress or
            // D1 response is ambiguous. The durable child fence prevents a
            // second tools/call even if this checkpoint is lost on replay.
            externalMayHaveStarted=true;
            outcome=await step.do('workflow-'+childId,
              {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async():Promise<Outcome>=>{
                const fenced=await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
                  SELECT ?,?,'running',? WHERE EXISTS(
                    SELECT 1 FROM runs WHERE id=? AND outcome='running')
                  ON CONFLICT(run_id,step_id) DO NOTHING`)
                  .bind(runId,childId,now(),runId).run();
                if(fenced.meta.changes!==1)
                  return {status:'indeterminate',error_code:'foreach_dispatch_unconfirmed'};
                const childStep:Step={id:childId,uses:'mcp.call',needs:s.needs,with:child.with};
                try{
                  return {status:'succeeded',
                    output:await callApprovedMcp(env,plan,childStep,args,runId,childId)};
                }catch(error){
                  if(error instanceof Error&&error.message==='run_cancelled')return {status:'skipped',error_code:'run_cancelled'};
                  return error instanceof Error&&error.message==='portal_connection_revoked'
                    ?{status:'failed',error_code:'portal_connection_revoked'}
                    :error instanceof Error&&['external_outcome_unknown','mcp_dispatch_already_reserved'].includes(error.message)
                    ?{status:'indeterminate',error_code:'external_outcome_unknown'}
                    :{status:'failed',error_code:'step_execution_failed'};
                }
              });
          }
        }
        await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,output,error_code,updated_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,step_id)
          DO UPDATE SET status=excluded.status,output=excluded.output,
          error_code=excluded.error_code,updated_at=excluded.updated_at
          WHERE run_steps.status IN ('waiting','running')`)
          .bind(runId,childId,outcome.status,
            outcome.output===undefined?null:JSON.stringify(outcome.output),
            outcome.error_code??null,now()).run();
        localSteps[child.id]=outcome;
        final=outcome;
        if(outcome.status==='succeeded')succeeded++;
        if(outcome.status==='indeterminate')
          return {status:'indeterminate',error_code:'foreach_child_indeterminate'};
        if(outcome.status==='failed')
          return {status:'failed',error_code:isOutputContractError(outcome.error_code)?outcome.error_code:'foreach_child_failed'};
      }
      collected.push(final.status==='succeeded'?final.output:null);
    }
    return succeeded?{status:'succeeded',output:limitResult(collected)}:{status:'skipped'};
  }catch{
    return externalMayHaveStarted
      ?{status:'indeterminate',error_code:'foreach_execution_unconfirmed'}
      :{status:'failed',error_code:'foreach_execution_failed'};
  }
}

/** Freeze all conditions and arguments in a native checkpoint before effects.
 * MCP read children use run_steps as a durable one-shot dispatch fence.
 * Reviewed GitHub Task children reuse the existing Attempt-before-POST fence,
 * OIDC Claim and native physical completion checks, never Session lifecycle.
 */
async function runForeachStep(
  env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep,
  ctx:{inputs:Record<string,unknown>;steps:Record<string,Outcome>},
):Promise<Outcome>{
  const db=env.DB;
  try{
    await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
      .bind(runId,s.id,now()).run();
    if(!dependenciesPermitRun(s,ctx.steps))return {status:'skipped',error_code:'dependency_blocked'};
    const config=s.with;
    if(Array.isArray(config.templates))
      return await runMultiForeach(env,plan,s,runId,step,ctx);
    const template=config.template as {id:string;uses:string;with:Record<string,unknown>;if?:unknown};
    const frozenInputs=usesFrozenForeachTaskInputs(s);
    // Never trust a shape-only check for a mutable external input:
    // the exact GitHub-reviewed contract is persisted at Publish.
    const typedContract=frozenInputs?await reviewedForeachTaskContract(plan,s):undefined;
    if(!['result.emit','mcp.call','github.run'].includes(template?.uses)||!Number.isSafeInteger(config.max_items)||
       Number(config.max_items)<1||Number(config.max_items)>8)
      return {status:'failed',error_code:'invalid_foreach_plan'};
    const snapshot=await step.do('workflow-'+s.id+'-snapshot',
      {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
      async()=>{
        const list=evaluateArguments(config.items,ctx);
        if(!Array.isArray(list)||list.length>Number(config.max_items))
          return {valid:false,items:[]} as const;
        const entries=list.map((value,index)=>{
          const itemCtx={...ctx,item:{value,index}};
          const selected=template.if===undefined||evaluateCondition(template.if,itemCtx);
          const candidate=selected?evaluateArguments(
            template.uses==='mcp.call'?template.with.arguments:
              template.uses==='github.run'?(template.with.action as {inputs?:unknown})?.inputs:
              template.with.data,itemCtx):null;
          // All selected Task inputs are fully typed (including choices and
          // required fields) within this single durable snapshot. A late
          // malformed item cannot cause a preceding item to dispatch.
          // The input validator deliberately uses a null-prototype object
          // for key safety, but native Cloudflare Workflow checkpoints must
          // persist an ordinary JSON value. Only reviewed input names survive.
          const evaluated=selected&&typedContract?
            Object.fromEntries(Object.entries(checkedFrozenTaskInputs(typedContract,candidate))):candidate;
          // Before any external dispatch, reject unresolved arguments across the
          // entire bounded array. Partial pre-dispatch validation is not enough.
          if(selected&&template.uses==='mcp.call'&&
             (!evaluated||typeof evaluated!=='object'||Array.isArray(evaluated)||
              hasUnresolvedArgument(evaluated)))throw Error('invalid_foreach_arguments');
          return {id:s.id+'_'+index+'_'+template.id,selected,
            output:evaluated===undefined?null:evaluated};
        });
        return {valid:true,items:limitResult(entries)} as const;
      }).catch(()=>({valid:false,items:[]} as const));
    // Snapshot evaluation/checkpoint is pure. A failure here happens before
    // every child dispatch, so do not misclassify it as an external ambiguity.
    if(!snapshot.valid)return {status:'failed',error_code:'invalid_foreach_items'};
    if(!Array.isArray(snapshot.items)||snapshot.items.length>Number(config.max_items))
      return {status:'failed',error_code:'invalid_foreach_snapshot'};
    const collected:unknown[]=[];
    let succeeded=0;
    for(let i=0;i<snapshot.items.length;i++){
      const entry=snapshot.items[i];
      if(entry.id!==s.id+'_'+i+'_'+template.id||typeof entry.selected!=='boolean')
        return {status:'failed',error_code:'invalid_foreach_snapshot'};
      // GitHub Task already wraps its dispatch and every physical poll in
      // separate native checkpoints; do not place a long-running Task under
      // the ordinary 30-second emission checkpoint.
      const outcome=template.uses==='github.run'&&entry.selected
        ? await (async():Promise<Outcome>=>{
            try{
              if(frozenInputs){
                const values=entry.output as Record<string,string>;
                const sha=await frozenTaskInputDigest(values);
                const marker=JSON.stringify({input_sha256:sha});
                // D1 stores only a digest, not a raw dynamically generated
                // argument or secret. Preserve an existing marker on replay.
                await db.prepare(`INSERT INTO run_steps(run_id,step_id,status,output,updated_at)
                  SELECT ?,?,'running',?,? WHERE EXISTS(
                    SELECT 1 FROM runs WHERE id=? AND outcome='running')
                  ON CONFLICT(run_id,step_id) DO NOTHING`)
                  .bind(runId,entry.id,marker,now(),runId).run();
                const frozen=await db.prepare(`SELECT status,output FROM run_steps
                  WHERE run_id=? AND step_id=?`).bind(runId,entry.id)
                  .first<{status:string;output:string|null}>();
                if(frozen?.status!=='running'||frozen.output!==marker)
                  return {status:'indeterminate',error_code:'github_input_snapshot_unconfirmed'};
              }else{
                await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
                  .bind(runId,entry.id,now()).run();
              }
              const childWith=frozenInputs?{...template.with,action:{
                ...(template.with.action as Record<string,unknown>),inputs:entry.output,
              }}:template.with;
              const child:Step={id:entry.id,uses:'github.run',needs:s.needs,with:childWith};
              // The Task's native dispatch checkpoint first registers a
              // UNIQUE D1 Attempt. A lost response cannot dispatch again.
              return await runPublishedGitHubActionTask(env,plan,child,runId,step);
            }catch{
              return {status:'indeterminate',error_code:'github_dispatch_unknown'};
            }
          })()
        : await step.do('workflow-'+entry.id,
        {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
        async():Promise<Outcome>=>{
          if(!entry.selected){
            await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
              .bind(runId,entry.id,now()).run();
            return {status:'skipped'};
          }
          if(template.uses==='result.emit'){
            await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
              .bind(runId,entry.id,now()).run();
            return {status:'succeeded',output:limitResult(entry.output)};
          }
          // Persist BEFORE calling an external peer. If a native checkpoint is
          // lost or the worker restarts mid-call, a repeated callback sees the
          // existing fence and returns indeterminate without a second call.
          // No new D1 table or at-most-once claim about the remote system.
          const fenced=await db.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
            SELECT ?,?,'running',? WHERE EXISTS (
              SELECT 1 FROM runs WHERE id=? AND outcome='running'
            ) ON CONFLICT(run_id,step_id) DO NOTHING`)
            .bind(runId,entry.id,now(),runId).run();
          if(fenced.meta.changes!==1)
            return {status:'indeterminate',error_code:'foreach_dispatch_unconfirmed'};
          const child:Step={id:entry.id,uses:'mcp.call',needs:s.needs,with:template.with};
          try{
            const args=entry.output as Record<string,unknown>;
            return {status:'succeeded',output:await callApprovedMcp(env,plan,child,args,runId,entry.id)};
          }catch(error){
            if(error instanceof Error&&error.message==='run_cancelled')return {status:'skipped',error_code:'run_cancelled'};
            return error instanceof Error&&error.message==='portal_connection_revoked'
              ?{status:'failed',error_code:'portal_connection_revoked'}
              :error instanceof Error&&['external_outcome_unknown','mcp_dispatch_already_reserved'].includes(error.message)
              ?{status:'indeterminate',error_code:'external_outcome_unknown'}
              :{status:'failed',error_code:'step_execution_failed'};
          }
        });
      await db.prepare("INSERT INTO run_steps(run_id,step_id,status,output,error_code,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,step_id) DO UPDATE SET status=excluded.status,output=excluded.output,error_code=excluded.error_code,updated_at=excluded.updated_at WHERE run_steps.status IN ('waiting','running','waiting_approval')")
        .bind(runId,entry.id,outcome.status,outcome.output===undefined?null:JSON.stringify(outcome.output),
          outcome.error_code??null,now()).run();
collected.push(outcome.status==='succeeded'?outcome.output:null);
if(outcome.status==='succeeded')succeeded++;
      if(outcome.status==='indeterminate')return {status:'indeterminate',error_code:'foreach_child_indeterminate'};
      if(outcome.status==='failed')return {status:'failed',error_code:isOutputContractError(outcome.error_code)?outcome.error_code:'foreach_child_failed'};
    }
    return succeeded?{status:'succeeded',output:limitResult(collected)}:{status:'skipped'};
  }catch{
    // On an MCP child, a native checkpoint/DB failure can have occurred
    // after the external request. Never classify that as confirmed failure.
    return templateIsExternal(s)
      ?{status:'indeterminate',error_code:'foreach_execution_unconfirmed'}
      :{status:'failed',error_code:'foreach_execution_failed'};
  }
}

/** Bounded loop with stable decision/iteration checkpoints. The only
 * permitted external body is a single reviewed read-only MCP call. Its
 * arguments are checkpointed before dispatch; an existing D1 child row
 * and the Portal generation fence prohibit a second tools/call on replay.
 */
async function runBoundedLoop(env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep,
  ctx:{inputs:Record<string,unknown>;steps:Record<string,Outcome>}):Promise<Outcome>{
  if(!dependenciesPermitRun(s,ctx.steps))return {status:'skipped',error_code:'dependency_blocked'};
  const mode=s.with.mode;
  const max=s.with.max_iterations;
  const template=s.with.template as
    {uses?:unknown;with?:{data?:unknown;arguments?:unknown;scope?:unknown}}|undefined;
  const external=template?.uses==='mcp.call';
  if((mode!=='while'&&mode!=='until')||!Number.isSafeInteger(max)||
     Number(max)<1||Number(max)>PLAN_LIMITS.maxRepeat||
     (template?.uses!=='result.emit'&&!external)||
     !template.with||(external?
       template.with.scope!=='read'||!template.with.arguments:
       !Object.hasOwn(template.with,'data')))
    return {status:'failed',error_code:'invalid_loop_plan'};
  let value:unknown=null;
  let count=0;
  let dispatchUnconfirmed=false;
  try{
    const complete=():Outcome=>({status:'succeeded',output:limitResult({iterations:count,value})});
    const check=async(index:number,current:unknown):Promise<boolean> =>
      step.do('workflow-'+s.id+':loop:condition:'+index,
        {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
        async()=>evaluateCondition(s.with.condition,{...ctx,item:{index,value:current}}));
    for(let index=0;index<Number(max);index++){
      if(mode==='while'&&!(await check(index,value)))return complete();
      if(external){
        const childId=s.id+':loop:read:'+index;
        // This immutable checkpoint freezes current-item references and
        // effective argument values before any external operation.
        const frozen=await step.do('workflow-'+s.id+':loop:args:'+index,
          {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>{
            const resolved=evaluateArguments(template.with!.arguments,
              {...ctx,item:{index,value}});
            if(!resolved||typeof resolved!=='object'||Array.isArray(resolved)||
               hasUnresolvedArgument(resolved))throw Error('invalid_loop_arguments');
            return JSON.stringify(limitResult(resolved));
          });
        if(typeof frozen!=='string')return {status:'failed',error_code:'invalid_loop_arguments'};
        const args=JSON.parse(frozen) as unknown;
        if(!args||typeof args!=='object'||Array.isArray(args)||hasUnresolvedArgument(args))
          return {status:'failed',error_code:'invalid_loop_arguments'};
        dispatchUnconfirmed=true;
        const outcome=await step.do('workflow-'+s.id+':loop:iteration:'+index,
          {retries:{limit:0,delay:'1 second'},timeout:'90 seconds'},async():Promise<Outcome>=>{
            // Existing D1 run_steps is a once-only admission fence. A lost
            // native callback may return Unknown but must not call again.
            const fenced=await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
              SELECT ?,?,'running',? WHERE EXISTS (
                SELECT 1 FROM runs WHERE id=? AND outcome='running'
              ) ON CONFLICT(run_id,step_id) DO NOTHING`)
              .bind(runId,childId,now(),runId).run();
            if(fenced.meta.changes!==1)
              return {status:'indeterminate',error_code:'loop_dispatch_unconfirmed'};
            const child:Step={id:childId,uses:'mcp.call',needs:s.needs,with:template.with as Record<string,unknown>};
            try{
              return {status:'succeeded',output:await callApprovedMcp(
                env,plan,child,args as Record<string,unknown>,runId,childId)};
            }catch(error){
              if(error instanceof Error&&error.message==='run_cancelled')return {status:'skipped',error_code:'run_cancelled'};
              return error instanceof Error&&error.message==='portal_connection_revoked'
                ?{status:'failed',error_code:'portal_connection_revoked'}
                :error instanceof Error&&
                   ['external_outcome_unknown','mcp_dispatch_already_reserved'].includes(error.message)
                ?{status:'indeterminate',error_code:'external_outcome_unknown'}
                :{status:'failed',error_code:'step_execution_failed'};
            }
          });
        await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,output,error_code,updated_at)
          VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,step_id)
          DO UPDATE SET status=excluded.status,output=excluded.output,
          error_code=excluded.error_code,updated_at=excluded.updated_at
          WHERE run_steps.status IN ('waiting','running')`)
          .bind(runId,childId,outcome.status,
            outcome.output===undefined?null:JSON.stringify(outcome.output),
            outcome.error_code??null,now()).run();
        dispatchUnconfirmed=false;
        if(outcome.status!=='succeeded')return {status:outcome.status,
          error_code:outcome.status==='indeterminate'?'loop_child_indeterminate':
            outcome.error_code??'loop_child_failed'};
        value=outcome.output;
      }else{
        value=await step.do('workflow-'+s.id+':loop:iteration:'+index,
          {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
          async()=>{
            const output=evaluateArguments(template.with!.data,{...ctx,item:{index,value}});
            if(hasUnresolvedArgument(output))throw Error('invalid_loop_output');
            return limitResult(output);
          });
      }
      count++;
      if(mode==='until'&&await check(index,value))return complete();
    }
    if(mode==='while'&&!(await check(Number(max),value)))return complete();
    return {status:'failed',error_code:'loop_budget_exceeded'};
  }catch{
    return dispatchUnconfirmed?
      {status:'indeterminate',error_code:'loop_execution_unconfirmed'}:
      {status:'failed',error_code:'loop_evaluation_failed'};
  }
}

/** A bounded time wait uses Cloudflare's native, replayable sleep checkpoint.
 * No JS timer, external poller, D1 deadline table or second scheduler. The
 * persisted waiting Step is readable while the Workflow instance is asleep.
 */
async function runDurableWait(
  env:Env,s:Step,runId:string,step:WorkflowStep,
  outcomes:Record<string,Outcome>,
):Promise<Outcome>{
  if(!dependenciesPermitRun(s,outcomes))return {status:'skipped',error_code:'dependency_blocked'};
  const duration=Number(s.with.duration_seconds);
  if(!Number.isSafeInteger(duration)||duration<1||duration>300)
    return {status:'failed',error_code:'invalid_wait_duration'};
  try{
    await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
      SELECT ?,?,'waiting',? WHERE EXISTS (
        SELECT 1 FROM runs WHERE id=? AND outcome='running'
          AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested'
      ) ON CONFLICT(run_id,step_id) DO NOTHING`)
      .bind(runId,s.id,now(),runId).run();
    const recorded=await env.DB.prepare(
      'SELECT status FROM run_steps WHERE run_id=? AND step_id=?')
      .bind(runId,s.id).first<{status:string}>();
    if(recorded?.status==='succeeded')return {status:'succeeded',output:null};
    if(recorded?.status!=='waiting'){
      const owner=await env.DB.prepare('SELECT error_code FROM runs WHERE id=?')
        .bind(runId).first<{error_code:string|null}>();
      if(!recorded&&owner?.error_code==='cloudflare_action_cancel_requested')
        return {status:'skipped',error_code:'run_cancelled'};
      return {status:'indeterminate',error_code:'wait_admission_unconfirmed'};
    }
    // The stable name and literal duration are pinned to this Published Plan.
    // A replay resumes the existing native sleep rather than restarting a timer.
    await step.sleep('workflow-'+s.id+'-wait',duration*1000);
    const active=await env.DB.prepare('SELECT outcome FROM runs WHERE id=?')
      .bind(runId).first<{outcome:string}>();
    if(active?.outcome!=='running')
      return {status:'indeterminate',error_code:'wait_owner_not_active'};
    return {status:'succeeded',output:null};
  }catch{
    return {status:'indeterminate',error_code:'wait_resume_unconfirmed'};
  }
}

/** One native event wait. The durable D1 receipt pre-dates the native
 * signal and prevents distinct logical events from racing to this Step.
 */
async function runWaitForEvent(
  env:Env,s:Step,runId:string,step:WorkflowStep,
  outcomes:Record<string,Outcome>,
):Promise<Outcome>{
  if(!dependenciesPermitRun(s,outcomes))return {status:'skipped',error_code:'dependency_blocked'};
  const timeout=Number(s.with.timeout_seconds);
  if(!Number.isSafeInteger(timeout)||timeout<1||timeout>3600)
    return {status:'failed',error_code:'invalid_event_wait_timeout'};
  try{
    await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
      SELECT ?,?,'waiting',? WHERE EXISTS (
        SELECT 1 FROM runs WHERE id=? AND outcome='running'
          AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested'
      ) ON CONFLICT(run_id,step_id) DO NOTHING`)
      .bind(runId,s.id,now(),runId).run();
    const recorded=await env.DB.prepare(
      'SELECT status,output FROM run_steps WHERE run_id=? AND step_id=?')
      .bind(runId,s.id).first<{status:string;output:string|null}>();
    if(recorded?.status==='succeeded')
      return {status:'succeeded',output:recorded.output?JSON.parse(recorded.output):null};
    if(recorded?.status!=='waiting'){
      const owner=await env.DB.prepare('SELECT error_code FROM runs WHERE id=?')
        .bind(runId).first<{error_code:string|null}>();
      if(!recorded&&owner?.error_code==='cloudflare_action_cancel_requested')
        return {status:'skipped',error_code:'run_cancelled'};
      return {status:'indeterminate',error_code:'event_wait_admission_unconfirmed'};
    }
    const event=await step.waitForEvent(
      'workflow-'+s.id+'-event',{type:eventTypeForStep(s.id),timeout:`${timeout} seconds`});
    const payload=event.payload as {event_id?:unknown;data?:unknown}|null;
    const receipt=await env.DB.prepare(`SELECT event_id,payload_digest FROM wait_event_receipts
      WHERE run_id=? AND step_id=?`).bind(runId,s.id)
      .first<{event_id:string;payload_digest:string}>();
    const active=await env.DB.prepare('SELECT outcome FROM runs WHERE id=?')
      .bind(runId).first<{outcome:string}>();
    // Even a natively delivered event cannot resume business effects after
    // Run cancellation, and it must equal the D1-reserved event identity.
    if(active?.outcome!=='running')
      return {status:'indeterminate',error_code:'event_wait_owner_not_active'};
    if(!receipt||typeof payload?.event_id!=='string'||
       payload.event_id!==receipt.event_id||
       !payload.data||typeof payload.data!=='object'||
       Array.isArray(payload.data)||
       await payloadDigest(payload.data)!==receipt.payload_digest)
      return {status:'indeterminate',error_code:'event_wait_receipt_mismatch'};
    return {status:'succeeded',output:limitResult(payload!.data)};
  }catch(error){
    const message=error instanceof Error?error.message:'';
    if(/timed?\s*out|timeout/i.test(message))
      return {status:'failed',error_code:'event_wait_timeout'};
    return {status:'indeterminate',error_code:'event_wait_unconfirmed'};
  }
}

/** One awaited, non-recursive child per parent, with its own Published Plan.
 * D1 child lineage is durable before native create; all loop sleeps are
 * Cloudflare-native, not a polling Worker or an external scheduler.
 */
async function runAwaitedChild(
 env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep,
 ctx:{inputs:Record<string,unknown>;steps:Record<string,Outcome>},
):Promise<Outcome>{
 if(!dependenciesPermitRun(s,ctx.steps))return {status:'skipped',error_code:'dependency_blocked'};
 const detached=s.with.mode==='detached';
 const target=s.with.workflow_id,version=s.with.version_id;
 const approval=plan.child_approvals?.find(x=>x.workflow_id===target&&x.version_id===version);
 if(!approval||typeof target!=='string'||typeof version!=='string')
   return {status:'failed',error_code:'child_approval_required'};
 let childId:string;
 let frozen:{inputJson:string;digest:string};
 try{
   childId=await awaitedChildRunId(runId,s.id);
   frozen=await step.do('workflow-'+s.id+'-child-inputs',
     {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>{
       const inputs=evaluateArguments(s.with.inputs,ctx);
       if(!inputs||typeof inputs!=='object'||Array.isArray(inputs)||hasUnresolvedArgument(inputs))
         throw Error('invalid_child_inputs');
       const inputJson=canonicalJsonString(limitResult(inputs));
       const sha=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(inputJson));
       return {inputJson,digest:[...new Uint8Array(sha)].map(x=>x.toString(16).padStart(2,'0')).join('')};
     });
   if(typeof frozen.inputJson!=='string'||typeof frozen.digest!=='string')
     return {status:'failed',error_code:'invalid_child_snapshot'};
 }catch{return {status:'failed',error_code:'invalid_child_inputs'};}
 try{
   const published=await env.DB.prepare(`SELECT v.digest,v.plan,w.state,w.active_version_id
     FROM workflow_versions v JOIN workflows w ON w.id=v.workflow_id
     WHERE v.id=? AND w.id=?`)
     .bind(version,target).first<{digest:string;plan:string;state:string;active_version_id:string|null}>();
   if(!published||published.digest!==approval.digest)
     return {status:'failed',error_code:'child_approved_version_changed'};
   let childPlan:unknown;
   try{childPlan=JSON.parse(published.plan);}catch{return {status:'failed',error_code:'published_plan_invalid'};}
   if(hasRetiredGitHubFileAction(childPlan))return {status:'failed',error_code:'github_file_action_retired'};
   if(hasRetiredBarkAction(childPlan))return {status:'failed',error_code:'bark_action_retired'};
   if(hasRetiredPollTrigger(childPlan))return {status:'failed',error_code:'poll_trigger_retired'};
   if(hasHistoricalTaggedGitHubAction(childPlan)){
     const existing=await env.DB.prepare(
       'SELECT id FROM runs WHERE parent_run_id=? AND parent_step_id=?')
       .bind(runId,s.id).first<{id:string}>();
     if(!existing)return {status:'failed',error_code:'tagged_plan_admission_retired'};
   }
   // An explicitly paused (or republished) child is a known rejection,
   // not an ambiguous D1/native admission. Keep the atomic reservation
   // predicate as the final authority if this state races with a change.
   if(published.state!=='active'||published.active_version_id!==version)
     return {status:'failed',error_code:'child_target_unavailable'};
   let inputJson=frozen.inputJson;
   if((childPlan as Plan).parameters!==undefined){
     try{
       const typed=childPlan as Plan;
       const effective=resolveWorkflowParameters(typed,JSON.parse(frozen.inputJson));
       for(const childStep of typed.steps)checkCloudflarePublicAdmission(typed,childStep,effective);
       inputJson=canonicalJsonString(limitResult(effective));
     }
     catch(error){
       if(error instanceof WorkflowInputError)return {status:'failed',error_code:error.code};
       throw error;
     }
   }
   const reservation={parentRunId:runId,parentStepId:s.id,childRunId:childId,
     childWorkflowId:target,childVersionId:version,
     admissionKey:'child-'+childId,requestDigest:frozen.digest,
     inputJson,timestamp:now()};
   if(detached)await admitDetachedChild(env.DB,reservation);
   else await transferAwaitedChildCapacity(env.DB,reservation);
 }catch(error){
   if(error instanceof Error&&error.message==='run_cancelled')return {status:'skipped',error_code:'run_cancelled'};
   if(detached&&error instanceof Error&&error.message==='detached_child_admission_rejected')
     return {status:'failed',error_code:'detached_child_admission_rejected'};
   return {status:'indeterminate',error_code:'child_admission_unconfirmed'};
 }
 if(detached){
   const childReference={run_id:childId,published_version_id:version};
   for(let i=0;i<=20;i++){
     try{
       const started=await step.do('workflow-'+s.id+'-detached-child-start-'+i,
         {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
         async()=>startReservedDetachedChild(env,{
           parentRunId:runId,parentStepId:s.id,childRunId:childId,timestamp:now(),
         }));
       // A detached child completes the calling Step at confirmed native
       // creation, not after its independent business Run completes.
       if(started.start_state==='started')
         return {status:'succeeded',output:childReference};
       if(started.start_state==='rejected')
         return {status:'failed',error_code:'detached_parent_not_active'};
       if(started.start_state==='indeterminate')break;
     }catch{
       // Unknown native creation must not trigger a second create().
     }
     if(i<20)await step.sleep('workflow-'+s.id+'-detached-child-reconcile-'+i,30_000);
   }
   // Keep the child identity visible even when a native ACK cannot be
   // established. A provider outcome is never guessed from a timeout.
   return {status:'indeterminate',output:childReference,
     error_code:'detached_child_start_unconfirmed'};
 }
 // Child start and every observation use the SAME derived ID. If an ACK
 // disappears, the helper only retries on a proven native not-found.
 for(let i=0;i<120;i++){
   try{
     const start=await step.do('workflow-'+s.id+'-child-start-'+i,
       {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},
       async()=>startReservedAwaitedChild(env,{
         parentRunId:runId,parentStepId:s.id,childRunId:childId,timestamp:now(),
       }));
     if(start.start_state==='indeterminate')
       return {status:'indeterminate',error_code:'child_start_unconfirmed'};
     const status=await step.do('workflow-'+s.id+'-child-status-'+i,
       {retries:{limit:0,delay:'1 second'},timeout:'30 seconds'},async()=>{
         // Reconcile native child errors/termination without confusing a
         // native complete ACK with a successful D1 business result.
         await new WorkflowService(env).status(childId);
         return env.DB.prepare('SELECT outcome,result,error_code FROM runs WHERE id=? AND parent_run_id=? AND parent_step_id=?')
           .bind(childId,runId,s.id).first<{outcome:string;result:string|null;error_code:string|null}>();
       });
     if(!status)return {status:'indeterminate',error_code:'child_lineage_missing'};
     if(status.outcome==='succeeded'){
       // A child may finish after its native termination request lost an ACK.
       // This read MUST be outside step.do: replay can return a cached successful
       // status, but a subsequently committed cancellation still wins over
       // parent dependency authorization. Preserve the child's real D1 result.
       const cancelled=await env.DB.prepare(
         'SELECT child_run_id FROM child_cancellations WHERE child_run_id=?')
         .bind(childId).first<{child_run_id:string}>();
       if(cancelled)return {status:'failed',error_code:'child_cancel_requested'};
       try{return {status:'succeeded',output:limitResult(status.result===null?null:JSON.parse(status.result))};}
       catch{return {status:'indeterminate',error_code:'child_result_unreadable'};}
     }
     if(status.outcome==='failed'||status.outcome==='cancelled')
       return {status:'failed',error_code:status.outcome==='failed'&&isOutputContractError(status.error_code)?status.error_code!: 'child_failed'};
     if(status.outcome==='indeterminate')
       return {status:'indeterminate',error_code:'child_outcome_unknown'};
   }catch{
     // D1 or native admission uncertainty is not a confirmed child failure.
     return {status:'indeterminate',error_code:'child_observation_unconfirmed'};
   }
   if(i<119)await step.sleep('workflow-'+s.id+'-child-sleep-'+i,30_000);
 }
 return {status:'indeterminate',error_code:'child_wait_expired'};
}

/** File bytes are handled only by the owner-selected MCP call, never by
 * the native engine. The durable fenced result is authoritative, not the wake.
 */
async function awaitSelectedFileReceipt(env:Env,plan:Plan,s:Step,runId:string,step:WorkflowStep):Promise<Outcome>{
 const receipt=()=>recordedCloudflareFileStep(env.DB,plan,runId,s.id);
 try{
  await env.DB.prepare(`INSERT INTO run_steps(run_id,step_id,status,updated_at)
    SELECT ?,?,'waiting',? WHERE EXISTS(
      SELECT 1 FROM runs WHERE id=? AND outcome='running')
    ON CONFLICT(run_id,step_id) DO NOTHING`)
   .bind(runId,s.id,now(),runId).run();
  const recorded=await receipt();
  if(recorded)return recorded;
  try{
   await step.waitForEvent('workflow-'+s.id+'-selected-file',{
    type:'selected-file-complete-'+s.id,
    timeout:'180 seconds'});
  }catch{/* A lost wake is never evidence that the upload did not happen. */}
  const final=await receipt();
  if(final)return final;
  const fenced=await env.DB.prepare(`SELECT invocation_id
    FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?`)
   .bind(runId,s.id).first<{invocation_id:string}>();
  return fenced?{status:'indeterminate',error_code:'litterbox_receipt_unconfirmed'}:
   {status:'failed',error_code:'litterbox_file_not_submitted'};
 }catch{return {status:'indeterminate',error_code:'litterbox_wait_unknown'};}
}

export class WorkflowOrchestrator extends WorkflowEntrypoint<Env,{run_id:string}> {
  async run(event:WorkflowEvent<{run_id:string}>,step:WorkflowStep){
    const id=event.payload.run_id;
    const executionClosures=new Map<string,CloudflareExecutionClosure>();
    const db=this.env.DB;
    const row=await db.prepare('SELECT version_id,inputs,trigger_context,outcome,error_code,admission_key,created_at,parent_run_id FROM runs WHERE id=?').bind(id).first<{version_id:string;inputs:string;trigger_context:string|null;outcome:string;error_code:string|null;admission_key:string|null;created_at:number;parent_run_id:string|null}>();
    if(!row)throw Error('run_missing');
    const version=await db.prepare('SELECT plan FROM workflow_versions WHERE id=?').bind(row.version_id).first<{plan:string}>();
    if(!version)throw Error('version_missing');
    const plan=JSON.parse(version.plan) as Plan;
    if(hasRetiredPollTrigger(plan)){
      if(row.outcome==='queued'||row.outcome==='running')throw Error('poll_trigger_retired');
      return;
    }
    const hasSession=plan.steps.some(s=>s.uses==='github.run'&&s.with.capability==='github.action'&&
      (s.with.action as {type?:unknown}|undefined)?.type==='session');
    const finishLifecycle=async(outcome:string,errorCode?:string|null)=>{
      // Native rollback must retain the durable failure decision on replay.
      if(sagaFailureRequired(plan,outcome,errorCode))throw Error('saga_compensation_trigger');
      if(!hasSession||outcome==='queued'||outcome==='running')return;
      // A monitoring failure must be visible in native execution without
      // rewriting the already committed business result or releasing quota.
      if(await watchPersistedSessions(this.env,id,step)==='unverified'){
        const active=await db.prepare("SELECT 1 AS present FROM session_executions WHERE run_id=? AND state!='terminated' LIMIT 1")
          .bind(id).first<{present:number}>();
        if(active)throw Error('session_watch_unconfirmed');
      }
    };
    // Native wake never replays terminal business effects. Both entry paths
    // use the same durable outcome and the actual declared Saga policy.
    if(row.outcome!=='queued'&&row.outcome!=='running'){
      await finishLifecycle(row.outcome,row.error_code);
      return;
    }
    // Native wake/restore must never run an immutable Weixin Plan. Do not
    // rewrite its previous step/terminal facts or attempt a replacement send.
    if(hasRetiredWeixinAction(plan))throw Error('weixin_action_retired');
    if(hasRetiredBarkAction(plan))throw Error('bark_action_retired');
    if(hasRetiredGitHubFileAction(plan))throw Error('github_file_action_retired');
    if(Object.hasOwn(plan,'http_approvals'))throw Error('http_plan_requires_republish');
    const triggerType=admittedTriggerType(plan.triggers,row.admission_key,row.created_at,row.parent_run_id);
    const scheduledAt=triggerType==='cron'?cronScheduledAt(row.admission_key,row.created_at):null;
    const inputs=JSON.parse(row.inputs) as Record<string,unknown>;
    if(triggerType==='email'&&inputs.email&&typeof inputs.email==='object')
      inputs.email={...inputs.email,received_at:new Date(row.created_at).toISOString()};
    let triggerContext:Record<string,unknown>|undefined;
    try{triggerContext=row.trigger_context?JSON.parse(row.trigger_context) as Record<string,unknown>:undefined;}catch{throw Error('trigger_context_invalid');}
    const ctx={inputs,steps:{} as Record<string,Outcome>,expressions:plan.expressions,
      ...(plan.expressions==='extended'?{time:{run_created_at:row.created_at,...(scheduledAt===null?{}:{cron_scheduled_at:scheduledAt})}}:{}),
      trigger:{type:triggerType,...(scheduledAt===null?{}:{utc_date:new Date(scheduledAt).toISOString().slice(0,10)}),...triggerContext}};
    if(row.outcome==='queued'){
      // A native child create can become visible AFTER a cancellation request
      // (e.g. when create() loses its ACK). Fence the first business step with
      // the durable child cancellation in the SAME atomic D1 transition.
      const transition=await db.prepare(`UPDATE runs
        SET outcome='running',updated_at=? WHERE id=? AND outcome='queued'
        AND NOT EXISTS(SELECT 1 FROM child_cancellations WHERE child_run_id=runs.id)`)
        .bind(now(),id).run();
      if(!transition.meta.changes){
        // Native execution was prevented before its first business step.
        // Report a failed, side-effect-free admission, not a successful native
        // termination (which was never independently observed).
        await db.prepare(`UPDATE runs SET outcome='failed',
          error_code='child_cancel_requested',updated_at=?
          WHERE id=? AND outcome='queued' AND parent_run_id IS NOT NULL
          AND EXISTS(SELECT 1 FROM child_cancellations WHERE child_run_id=runs.id)`)
          .bind(now(),id).run();
        return;
      }
    }
    const pending=new Map(plan.steps.map(s=>[s.id,s]));
    const auxiliaryNotificationId=auxiliaryBarkStepId(plan);
    let emitted:unknown=null;
    let hasEmitted=false;
    let failed=false;
    let ordinaryFailure=false;
    let outputFailure:string|null=null;
    let uncertain=false;
    let uncertainCode:string|null=null;
    const hasEventWait=plan.steps.some(s=>s.uses==='flow.wait_event'||s.uses==='action.run'||s.approval?.required===true);
    try{
      while(pending.size){
        let cancellationPending=false;
        // Cancellation can commit after the native event was received but
        // before its dependent wave begins. Recheck the durable Run fence.
        // Existing plans without external event waits retain their flow.
        if(hasEventWait){
          const owner=await db.prepare('SELECT outcome,error_code FROM runs WHERE id=?')
            .bind(id).first<{outcome:string;error_code:string|null}>();
          cancellationPending=owner?.error_code==='cloudflare_action_cancel_requested';
          if(owner?.outcome==='cancelled'){
            // Do not execute another wave after the cancellation fence.
            // Persist pending Steps as skipped, not an unexplained unknown
            // status; previously completed/failed Steps retain their result.
            for(const pendingStep of pending.values()){
              await db.prepare(`INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at)
                VALUES(?,?,'skipped','run_cancelled',?) ON CONFLICT(run_id,step_id)
                DO UPDATE SET status='skipped',output=NULL,error_code=excluded.error_code,updated_at=excluded.updated_at
                WHERE run_steps.status IN ('waiting','running')`)
                .bind(id,pendingStep.id,now()).run();
            }
            return;
          }
          if(owner?.outcome!=='running')return;
        }
        // A failed Saga must not admit unrelated effects in later waves.
        // Earlier confirmed effects retain their native rollback handlers.
        if(plan.saga&&(failed||uncertain)){
          for(const waiting of pending.values()){
            await db.prepare(`INSERT INTO run_steps(run_id,step_id,status,error_code,updated_at)
              VALUES(?,?,'skipped','saga_blocked',?) ON CONFLICT(run_id,step_id) DO NOTHING`)
              .bind(id,waiting.id,now()).run();
          }
          break;
        }
        const ready=[...pending.values()].filter(s=>s.needs.every(n=>ctx.steps[n])).slice(0,plan.saga?1:8);
        if(!ready.length)throw Error('invalid_execution_graph');
        // On native replay, preserve durable Step facts and resume only
        // previously admitted Steps. A new wave after cancellation must not
        // start previously absent work; the executor fences cover mid-wave races.
        const recorded=cancellationPending?new Map((await db.prepare(
          'SELECT step_id,status,output,error_code FROM run_steps WHERE run_id=?')
          .bind(id).all<{step_id:string;status:string;output:string|null;error_code:string|null}>()).results
          .map(row=>[row.step_id,row])):null;
        const settled=await Promise.allSettled(ready.map(async (s:Step):Promise<Outcome>=>{
          let result:Outcome;
          try{
          const prior=recorded?.get(s.id);
          if(recorded&&!prior)result={status:'skipped',error_code:'run_cancelled'};
          else if(prior?.status==='cancelled')result={status:'skipped',error_code:prior.error_code??'run_cancelled'};
          else if(prior&&['succeeded','failed','skipped','indeterminate'].includes(prior.status))
            result={status:prior.status as Outcome['status'],...(prior.output===null?{}:{output:JSON.parse(prior.output)}),...(prior.error_code?{error_code:prior.error_code}:{})};
          else result=(s.uses==='flow.wait'
? await runDurableWait(this.env,s,id,step,ctx.steps)
: s.uses==='flow.wait_event'
            ? await runWaitForEvent(this.env,s,id,step,ctx.steps)
            : s.uses==='flow.child'
            ? await runAwaitedChild(this.env,plan,s,id,step,ctx)
            : s.uses==='flow.loop'
            ? await runBoundedLoop(this.env,plan,s,id,step,ctx)
            : s.uses==='flow.foreach'
            ? await runForeachStep(this.env,plan,s,id,step,ctx)
            : s.uses==='action.run'&&
              cloudflareSelectedFilePlan(plan)?.step_id===s.id
            ? await awaitSelectedFileReceipt(this.env,plan,s,id,step)
            : s.uses==='action.run'
            ? await (async():Promise<Outcome>=>{
              const {execution_closure,...outcome}=await step.do('workflow-'+s.id,
              {retries:{limit:0,delay:'1 second'},timeout:'90 seconds'},async():Promise<Outcome & {execution_closure?:CloudflareExecutionClosure}>=>{
                try{
                  await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
                    .bind(id,s.id,now()).run();
                  const preflight=preDispatchOutcome(s,ctx);
                  if(preflight)return preflight;
                  return await runPublishedCloudflareAction(this.env,plan,s,id,undefined,ctx);
                }catch{return {status:'indeterminate',error_code:'cloudflare_dispatch_unconfirmed'};}
              });
              if(execution_closure)executionClosures.set(s.id,execution_closure);
              return outcome;
            })()
            : s.uses==='github.run'
            ? await (async()=>{
              try{
                await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
                  .bind(id,s.id,now()).run();
                const preflight=preDispatchOutcome(s,ctx);
                if(preflight)return preflight;
                if(s.approval?.required){
                  // Native wake is only a hint; D1 holds the one-use decision.
                  // No GitHub Attempt or POST exists before this gate succeeds.
                  const approval=await waitForRuntimeApproval(db,step,id,s.id,row.version_id,
                    async()=>{
                      const state=await db.prepare(`SELECT outcome,error_code,
                        EXISTS(SELECT 1 FROM step_attempts a WHERE a.run_id=runs.id AND a.step_id=?) AS admitted
                        FROM runs WHERE id=?`)
                        .bind(s.id,id).first<{outcome:string;error_code:string|null;admitted:number}>();
                      // A previously admitted Attempt still owns its receipt.
                      return state?.outcome!=='running'||(state.error_code==='cloudflare_action_cancel_requested'&&!state.admitted);
                    });
                  if(!approval.ok){
                    if(approval.error_code==='approval_run_not_active'){
                      const cancelled=await db.prepare(`SELECT 1 AS present FROM runs r
                        WHERE r.id=? AND r.error_code='cloudflare_action_cancel_requested'
                        AND NOT EXISTS(SELECT 1 FROM step_attempts a
                          WHERE a.run_id=r.id AND a.step_id=?)`)
                        .bind(id,s.id).first();
                      if(cancelled)return {status:'skipped',error_code:'run_cancelled'};
                    }
                    return {status:'failed',error_code:approval.error_code};
                  }
                  await db.prepare(`UPDATE run_steps SET status='running',updated_at=?
                    WHERE run_id=? AND step_id=? AND status='waiting_approval'`)
                    .bind(now(),id,s.id).run();
                }
                return await runGithubStep(this.env,plan,s,id,step);
              }catch{
                // Never retry an uncertain GitHub dispatch on a Workflow replay.
                return {status:'indeterminate',error_code:'github_dispatch_unknown'} as Outcome;
              }
            })()
            // Portal MCP handshake + live tool discovery occur before the D1 call fence.
            // Bound those reads and a single call together without permitting retries.
            : await step.do('workflow-'+s.id,{retries:{limit:0,delay:'1 second'},
              timeout:s.uses==='mcp.call'?'90 seconds':'30 seconds'},async ():Promise<Outcome>=>{
            try{
              // Only an executing callback marks a Step running. Cached replay
              // must never replace a previously persisted terminal Step state.
              await db.prepare("INSERT INTO run_steps(run_id,step_id,status,updated_at) VALUES(?,?,'running',?) ON CONFLICT(run_id,step_id) DO NOTHING")
                .bind(id,s.id,now()).run();
              const preflight=preDispatchOutcome(s,ctx);
              if(preflight)return preflight;
              // Exhaustive runtime dispatch is required even for a pinned plan
              // read from D1. Never reinterpret a future/unknown capability as
              // a successful result.emit operation.
              if(s.uses==='result.emit')return evaluateEmit(plan,s,ctx,limitResult);
              if(s.uses==='http.request'){
                try{
                  let request;
                  try{request=resolveHttpFields(s.with,this.env,v=>evaluateArguments(v,ctx,true),false,plan.expressions==='extended');}
                  catch(error){return {status:'failed',error_code:error instanceof HttpDispatchError||plan.expressions==='extended'&&error instanceof PlanError?error.code:'http_invalid_request'};}
                  return await executeHttp(db,s,id,request);
                }catch(error){
                  if(error instanceof HttpDispatchError)
                    return {status:error.uncertain?'indeterminate':'failed',
                      error_code:error.code};
                  // Unknown exceptions after a possible dispatch must fail closed.
                  return {status:'indeterminate',error_code:'http_outcome_unknown'};
                }
              }
              if(s.uses==='mcp.call'){
                const a=evaluateMcpArguments(s,ctx);
                try{
                  return {status:'succeeded',output:await callApprovedMcp(this.env,plan,s,a as Record<string,unknown>,id,s.id)};
                }catch(error){
                  if(error instanceof Error&&error.message==='run_cancelled')return {status:'skipped',error_code:'run_cancelled'};
                  if(error instanceof Error&&error.message==='portal_connection_revoked')
                    return {status:'failed',error_code:'portal_connection_revoked'};
                  if(error instanceof Error&&['external_outcome_unknown','mcp_dispatch_already_reserved'].includes(error.message))
                    return {status:'indeterminate',error_code:'external_outcome_unknown'};
                  throw error;
                }
              }
              throw Error('unsupported_capability');
            }catch{return {status:'failed',error_code:'step_execution_failed'};}
          })) as Outcome;
          }catch{
            if(s.id!==auxiliaryNotificationId)throw Error('step_unconfirmed');
            // Bark may have been sent despite a lost response: never retry.
            result={status:'indeterminate',error_code:'bark_step_unconfirmed'};
          }
          if(result.status==='succeeded'&&plan.saga&&s.compensate){
            if(plan.saga_compensation_approved!==true){
              result={status:'indeterminate',error_code:'saga_approval_missing'};
            }else{
              try{
                // Serialize Saga Steps to preserve reverse-dependency order.
                // Native Workflow rollback is the only compensation scheduler.
                await step.do('workflow-'+s.id+'-saga-registration',
                  {retries:{limit:0,delay:'1 second'},timeout:'20 seconds'},
                  async()=>({step_id:s.id}),
                  {rollback:async()=>{
                    // A failed handler must not skip independent later handlers.
                    // D1 holds the actual outcome; physical GitHub cancellation
                    // is verified separately. Never pretend 202 means stopped.
                    try{
                      const owner=await db.prepare('SELECT outcome,error_code FROM runs WHERE id=?')
                        .bind(id).first<{outcome:string;error_code:string|null}>();
                      // Native rollback can also be triggered by a watcher
                      // error after success, or by a native execution failure
                      // before D1 settlement. Respect the declared trigger.
                      if(owner&&(sagaFailureRequired(plan,owner.outcome,owner.error_code)||
                         (owner.outcome==='running'&&plan.saga?.on.includes('failure'))||
                         (owner.outcome==='cancelled'&&plan.saga?.on.includes('cancel'))))
                        await compensateSession(this.env,plan,id,s);
                    }catch{/* Missing receipt is visibly unconfirmed. */}
                  },rollbackConfig:{retries:{limit:0,delay:'1 second'},timeout:'45 seconds'}});
              }catch{
                result={status:'indeterminate',error_code:'saga_registration_unconfirmed'};
              }
            }
          }
          await db.prepare("INSERT INTO run_steps(run_id,step_id,status,output,error_code,updated_at) VALUES(?,?,?,?,?,?) ON CONFLICT(run_id,step_id) DO UPDATE SET status=excluded.status,output=excluded.output,error_code=excluded.error_code,updated_at=excluded.updated_at WHERE run_steps.status IN ('waiting','running','waiting_approval')")
          .bind(id,s.id,result.status,result.output===undefined?null:JSON.stringify(result.output),result.error_code??null,now()).run();
          return result;
        }));
        // Even a D1 write rejection must not settle the Run before its siblings
        // return. Failed persistence is not a confirmed business outcome.
        if(settled.some(x=>x.status==='rejected'))throw Error('step_unconfirmed');
        const outcomes=settled.map(x=>(x as PromiseFulfilledResult<Outcome>).value);
        ready.forEach((s,i)=>{ctx.steps[s.id]=outcomes[i];pending.delete(s.id);
          // An auxiliary Owner notification never changes the original effect.
          if(s.id===auxiliaryNotificationId)return;
          if(outcomes[i].status==='failed'){
            failed=true;
            if(isOutputContractError(outcomes[i].error_code))outputFailure??=outcomes[i].error_code!;
            else ordinaryFailure=true;
          }
          if(outcomes[i].status==='indeterminate'){
            uncertain=true;uncertainCode??=outcomes[i].error_code??'external_outcome_unknown';
          }
          if(s.uses==='result.emit'&&outcomes[i].status==='succeeded'){emitted=outcomes[i].output;hasEmitted=true;}});
      }
      const businessResultStep=auxiliaryNotificationId?plan.steps[0]!.id:plan.steps.at(-1)!.id;
      let output:unknown;
      if(plan.output!==undefined){
        const projected=failed||uncertain?{output:null}:explicitWorkflowOutput(plan,ctx.steps);
        output=projected.output;
        if(projected.error_code){failed=true;outputFailure??=projected.error_code;}
      }else output=hasEmitted?emitted:ctx.steps[businessResultStep]?.output??null;
      output=limitResult(output);
      // Read the cancellation intent in the final CAS itself, not a stale
      // snapshot taken before the final batch. Unknown evidence wins over
      // cancellation; confirmed Step receipts remain independently readable.
      await db.prepare(`UPDATE runs SET
        outcome=CASE WHEN ?='indeterminate' THEN 'indeterminate'
          WHEN error_code='cloudflare_action_cancel_requested' THEN 'cancelled' ELSE ? END,
        result=CASE WHEN error_code='cloudflare_action_cancel_requested' THEN NULL ELSE ? END,
        error_code=CASE WHEN ?='indeterminate' THEN ?
          WHEN error_code='cloudflare_action_cancel_requested' THEN error_code ELSE ? END,
        updated_at=? WHERE id=? AND outcome='running'`)
        .bind(uncertain?'indeterminate':failed?'failed':'succeeded',uncertain?'indeterminate':failed?'failed':'succeeded',
          JSON.stringify(output),uncertain?'indeterminate':failed?'failed':'succeeded',uncertainCode,
          ordinaryFailure?null:outputFailure,now(),id).run();
    }catch{
      executionClosures.clear();
      let recovered=false;
      try{recovered=await settleVerifiedAuxiliaryBusiness(db,plan,id);}catch{}
      if(!recovered){
        await db.prepare("UPDATE runs SET outcome='indeterminate',error_code='execution_interrupted',updated_at=? WHERE id=? AND outcome='running'").bind(now(),id).run();
        throw Error('execution_interrupted');
      }
    }finally{
      // The parent business Run can finish at Session Ready, but its GitHub
      // job is a separate physical resource. Keep THIS native Workflow
      // sleeping and reconciling until terminal evidence or the bounded
      // watch window. No external scheduler, false completion, or slot leak
      // on a successful Ready. Expiry requests normal cancellation only.
      if(hasSession||plan.saga?.on.includes('failure')){
        const owner=await db.prepare('SELECT outcome,error_code FROM runs WHERE id=?')
          .bind(id).first<{outcome:string;error_code:string|null}>();
        if(!owner)throw Error('run_missing');
        await finishLifecycle(owner.outcome,owner.error_code);
      }
    }
    if(executionClosures.size)return parseCompletedCloudflareExecutions({
      kind:'cloudflare-execution-closures-v1',run_id:id,version_id:row.version_id,
      closures:[...executionClosures.values()].sort((a,b)=>a.step_id.localeCompare(b.step_id)),
    })??undefined;
  }
}
