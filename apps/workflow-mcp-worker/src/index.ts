import {deliverPendingFailureNotifications} from './failure-notification.ts';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { WorkerEntrypoint } from 'cloudflare:workers';
import {decideSessionAdmission,type SessionAdmission,decideWebSessionAdmission,type WebSessionAdmission,decideUbuntuBrowserParent} from './session-device-authority.ts';
import { authenticatePortalRequest } from '@mcp-workers/portal-auth';
import { buildMcpServer } from './tools.ts';
import { WorkflowOrchestrator } from './runner.ts';
import {admitScheduledCron} from './scheduled.ts';
import {ScheduledD1QueryBudget} from './scheduled-d1-budget.ts';
import {collectNativeTerminalProofs} from './instance-observation.ts';
import {handleWorkflowWebhook} from './webhook.ts';
import {handleWorkflowEmail} from './email.ts';
import {handleWaitEvent} from './wait-event-ingress.ts';
import {handleGithubEvent} from './github-event.ts';
import { handleGithubActionClaimRequest } from './github-action-ingress.ts';
import {handleGithubActionPublicConfig} from './github-action-public-config.ts';
import {WorkflowService,type Env} from './store.ts';
import { handleOwnerUi, isOwnerUiPath } from './owner-ui.ts';
export { WorkflowOrchestrator };
const error=(status:number,code:string)=>Response.json({error:code},{status,headers:{'cache-control':'no-store',...(status===401?{'www-authenticate':'Bearer'}:{})}});
export default {
 async email(message:ForwardableEmailMessage,env:Env):Promise<void>{
  await handleWorkflowEmail(message,env);
 },
 async scheduled(controller:ScheduledController,env:Env):Promise<void>{
  if(!env.DB||!env.WORKFLOW)throw Error('workflow_bindings_missing');
  const d1Budget=new ScheduledD1QueryBudget(),scheduledEnv={...env,DB:d1Budget.wrap(env.DB)} as Env;
  // Give the existing bounded notification and recovery work a chance before
  // potentially saturated admission consumes the shared Free-plan allowance.
  // With no pending work these are just two indexed reads.
  try{await deliverPendingFailureNotifications(scheduledEnv,2);}
  catch{console.warn('workflow_failure_notification_tick_unavailable');}
  try{await new WorkflowService(scheduledEnv).reconcileFailureNotificationRuns(1);}
  catch{console.warn('workflow_failure_notification_recovery_unavailable');}
  // Reuse the existing minute tick; no extra scheduler or sensitive logging.
  const result=await admitScheduledCron(scheduledEnv,controller.scheduledTime,d1Budget);
  if(result.capacity_skipped||result.failed)
    console.warn('workflow_cron_tick',JSON.stringify(result));
  // Admission is authoritative and runs first. A failed evidence read or
  // persistence must never suppress the normal minute-tick behavior.
  try{
    const proof=await collectNativeTerminalProofs(scheduledEnv,controller.scheduledTime);
    if(proof.unavailable||proof.conflicts)
      console.warn('workflow_terminal_proof_tick',JSON.stringify(proof));
  }catch{console.warn('workflow_terminal_proof_collection_unavailable');}

 },
 async fetch(request:Request,env:Env):Promise<Response>{
  const url=new URL(request.url);
  if(url.pathname.startsWith('/triggers/webhook/'))return handleWorkflowWebhook(request,env);
  if(url.pathname.startsWith('/events/'))return handleWaitEvent(request,env);
  if(url.pathname.startsWith('/triggers/github/'))return handleGithubEvent(request,env);
  // Non-secret audience is discovered at this fixed origin before GitHub requests OIDC.
  if(url.pathname==='/github/action/config')return handleGithubActionPublicConfig(request,env);
  // Only approved GitHub Actions use the signed Action claim/result routes.
  // Retired fixed-executor callbacks fall through to 404.
  if(url.pathname==='/github/action/claim'||url.pathname==='/github/action/ready'||
     url.pathname==='/github/action/result'||url.pathname==='/github/action/tunnel'||url.pathname==='/github/action/configuration')
    return handleGithubActionClaimRequest(request,env);
  if(url.pathname==='/health'&&request.method==='GET')return Response.json({ok:true,service:'workflow-mcp-worker',scope:'workflow',execution_terminal_proof_schema:23}, {headers:{'cache-control':'no-store'}});
  if(isOwnerUiPath(url.pathname))return handleOwnerUi(request,env);
  if(url.pathname!=='/mcp')return new Response('Not found',{status:404});
  const auth=await authenticatePortalRequest(request,{expectedToken:env.MCP_ACCESS_TOKEN,allowedOrigins:[]});
  if(!auth.ok)return error(auth.reason==='misconfigured'?503:auth.reason==='invalid_origin'?403:401,auth.reason==='misconfigured'?'auth_misconfigured':auth.reason==='invalid_origin'?'invalid_origin':'unauthorized');
  if(!env.DB||!env.WORKFLOW)return error(503,'workflow_bindings_missing');
  return createMcpHandler(()=>buildMcpServer(env),{legacy:'stateless'}).fetch(auth.request);
 }
};

/** Private named RPC only; not a public fetch route or extra MCP tool. */
export class SessionAuthorization extends WorkerEntrypoint<Env> {
 async authorizeSessionAttempt(input:{attempt_id:unknown;oidc_jwt?:unknown}):Promise<SessionAdmission>{
  return decideSessionAdmission(this.env,input);
 }
 async authorizeUbuntuBrowserParent(input:{attempt_id:unknown}):Promise<SessionAdmission>{
  return decideUbuntuBrowserParent(this.env,input);
 }
 async authorizeWebSession(input:{attempt_id:unknown;session_url:unknown}):Promise<WebSessionAdmission>{
  return decideWebSessionAdmission(this.env,input);
 }
}
