import {PlanError} from './plan.ts';
import {emailDefinitionSuggestion} from './plan-compiler.ts';
import type {StepSample} from './step-sample.ts';
import {WorkflowInputError} from './workflow-parameters.ts';
import {matchingCandidates} from './discovery-query.ts';
import {listUnifiedActions} from './action-catalog.ts';
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { discoverPortalTools } from './portal-discovery.ts';
import {portalAuthorization} from './portal-authorization.ts';
import { WorkflowService, StateError, cleanError } from './store.ts';
import {startSelectedFile} from './cloudflare-selected-file-ingress.ts';
import type { Env } from './store.ts';

const sampleSchema=z.object({
 step_id:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),
 inputs:z.record(z.string(),z.unknown()).optional(),
 steps:z.record(z.string(),z.object({status:z.enum(['succeeded','failed','skipped','indeterminate','cancelled']),output:z.unknown().optional()}).strict()).optional(),
 trigger:z.object({type:z.enum(['cron','manual','other','email']),utc_date:z.string().optional(),
  source_id:z.string().optional(),source_type:z.string().optional(),event_id:z.string().optional(),event:z.unknown().optional()}).strict().optional(),
 time:z.object({run_created_at:z.number().int().optional(),cron_scheduled_at:z.number().int().optional()}).strict().optional(),
}).strict();
const id=z.string().uuid();
const revision=z.number().int().positive();
const discoveryQuery=z.string().max(256).trim().min(1).optional();
// ChatGPT fileParams needs a top-level descriptor, not a nested Run input.
// Shape validation only; the upload path enforces the source allowlist.
const chatGptFileDescriptor=z.object({
 download_url:z.string().min(1).max(4096),
 file_id:z.string().min(1).max(512),
 mime_type:z.string().max(255).optional(),
 file_name:z.string().max(255).optional(),
}).strict();
const readonlyOperation=z.object({endpoint:z.string().url(),tool:z.string().min(1).max(128),scope:z.enum(['read','write']),schema_digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();
const approvedGitHubAction=z.object({executor:z.literal('github'),
 repository:z.string().min(1).max(200),repository_id:z.number().int().positive(),
 workflow_id:z.number().int().positive(),workflow_path:z.string().min(1).max(255),
 commit_sha:z.string().regex(/^[a-f0-9]{40}$/i),type:z.enum(['task','session']),
 contract_digest:z.string().regex(/^[a-f0-9]{64}$/i)}).strict();
const approvedCloudflareAction=z.object({executor:z.literal('cloudflare'),
 action_id:z.string().min(1).max(128).regex(/^(?!github\.)[a-z][a-z0-9_.-]*$/),
 provider:z.string().min(1).max(64).regex(/^[a-z][a-z0-9_-]*$/),
 contract_digest:z.string().regex(/^[a-f0-9]{64}$/),deployment_id:z.string().uuid()}).strict();
const approvedAction=z.discriminatedUnion('executor',[approvedGitHubAction,approvedCloudflareAction]);
const reviewedChild=z.object({workflow_id:z.string().uuid(),version_id:z.string().uuid(),digest:z.string().regex(/^[0-9a-f]{64}$/)}).strict();

type JsonSchemaOptions = {target:string};
type JsonSchemaInput = (options:JsonSchemaOptions)=>unknown;
/** Cache the immutable input JSON Schema projection, not runtime Zod validation. */
export function cacheToolInputSchemaJson<T extends z.ZodType>(schema:T,target:string):T{
 const jsonSchema=(schema as unknown as {"~standard":{jsonSchema?:{input:JsonSchemaInput}}})["~standard"].jsonSchema;
 if(!jsonSchema)return schema;
 const input=jsonSchema.input,cache=new Map<string,unknown>();
 jsonSchema.input=options=>{
  const key=JSON.stringify(options);
  if(cache.has(key))return cache.get(key);
  const result=input.call(jsonSchema,options);cache.set(key,result);return result;
 };
 jsonSchema.input({target});
 return schema;
}

// Static tool schemas are reused across per-request MCP server instances.
const toolInputSchemas = {
  workflow_connection_status: z.object({target:z.literal('portal').optional()}).strict(),
  workflow_connection_revoke: z.object({target:z.literal('portal').optional()}).strict(),
  workflow_connection_enable: z.object({target:z.literal('portal').optional()}).strict(),
  workflow_action_list: z.object({source:z.literal('portal').optional(),query:discoveryQuery}).strict(),
  workflow_list: z.object({query:discoveryQuery}).strict(),
  workflow_get: z.object({workflow_id:id,recent_runs_limit:z.number().int().min(1).max(20).optional()}).strict(),
  workflow_create: z.object({definition:z.string().min(3).max(32768)}).strict(),
  workflow_update: z.object({workflow_id:id,expected_revision:revision,definition:z.string().min(3).max(32768)}).strict(),
  workflow_validate: z.object({workflow_id:id.optional(),revision:revision.optional(),definition:z.string().min(3).max(32768).optional(),sample:sampleSchema.optional()}).strict(),
  workflow_publish: z.object({
     workflow_id:id,expected_revision:revision,expected_digest:z.string().regex(/^[0-9a-f]{64}$/).optional(),
     approved_operations:z.array(readonlyOperation).max(32).optional(),
     approved_actions:z.array(approvedAction).max(32).optional(),
     accept_target_risks:z.literal(true).optional(),
     approve_mcp_write_execution:z.literal(true).optional(),
     approve_saga_compensation:z.literal(true).optional(),
   }).strict(),
  workflow_pause: z.object({workflow_id:id}).strict(),
  workflow_delete: z.object({workflow_id:id,expected_revision:revision}).strict(),
  workflow_resume: z.object({workflow_id:id}).strict(),
  workflow_run: z.object({
       workflow_id:id,inputs:z.record(z.string(),z.unknown()).optional(),
       idempotency_key:z.string().min(1).max(128).optional(),
       expected_published_version_id:id.optional(),
       file:chatGptFileDescriptor.optional(),
     }).strict(),
  workflow_cancel: z.object({run_id:id,step_id:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/),force:z.literal(true).optional()}).strict(),
  workflow_status: z.object({run_id:id}).strict(),
  workflow_result: z.object({run_id:id,step_id:z.string().regex(/^[A-Za-z][A-Za-z0-9_-]{0,63}$/).optional()}).strict(),
};

// The MCP SDK creates a new server per request. Precompute static input schemas
// once per isolate; the original Zod validators remain unchanged.
const MCP_JSON_SCHEMA_TARGET='draft-2020-12';
for(const schema of Object.values(toolInputSchemas))
 cacheToolInputSchemaJson(schema,MCP_JSON_SCHEMA_TARGET);

const write={readOnlyHint:false,idempotentHint:false,openWorldHint:false};
const read={readOnlyHint:true,idempotentHint:true,openWorldHint:false};
// These queries may reconcile an already admitted Run, mutate D1 and resume
// its deterministic Workflow instance. Do not advertise them as read-only.
const reconcile={readOnlyHint:false,idempotentHint:true,openWorldHint:false};
// GitHub discovery, validation, publication, start, status and cancellation
// cross the external GitHub API boundary; don't mark them closed-world.
const externalRead={...read,openWorldHint:true};
const externalWrite={...write,openWorldHint:true};
const externalReconcile={...reconcile,openWorldHint:true};
export function success(body:unknown){const text=JSON.stringify(body);if(new TextEncoder().encode(text).byteLength>64*1024)return {isError:true,content:[{type:'text' as const,text:'{"error":"result_too_large"}'}]};return {content:[{type:'text' as const,text}]};}
async function safe(f:()=>Promise<unknown>){
 try{return success(await f());}catch(e){
   const suggestion=e instanceof PlanError
     ? e.path==='/expected_digest'?'Validate the current Draft and pass its digest as expected_digest.':emailDefinitionSuggestion(e.code)
     : undefined;
   return {isError:true,content:[{type:'text' as const,text:JSON.stringify({error:cleanError(e),
     ...(e instanceof WorkflowInputError&&e.field?{field:e.field}:{}),
     ...(e instanceof PlanError&&suggestion?{path:e.path,suggestion}:{}),
   })}]};
 }
}
export function buildMcpServer(env:Env){
 const service=new WorkflowService(env);
 const server=new McpServer({name:'workflow-mcp-worker',version:'0.1.0'},
 {capabilities:{tools:{}},instructions:'Known Published workflow with authorized manual start and inputs: call workflow_run, then workflow_result; use workflow_status only if not terminal. Unknown ID: workflow_list with query (name or ID); unknown inputs or manual qualification: workflow_get.published_run_interface (manual_admission_allowed describes the immutable trigger qualification; the Draft is not runnable). To author, consult the Workflow Skill or README for DSL, use workflow_action_list with query for source-reviewed GitHub/Cloudflare Actions or explicit source=portal and query for reviewed Portal MCP tool contracts; omit query for inventory, narrow query on result_too_large, then workflow_validate inline when ready; incomplete Drafts may omit triggers. Validation for Publish and Publish require at least one trigger; declare type manual to enable manual start. Publish requires explicit human authorization for real effects and the exact target-risk grants; discovery or validation alone grants nothing. Published Plans are immutable; opt into expected_published_version_id when consistency with workflow_get matters. File disclosure requires reviewed Action consent and Owner authorization; Unknown external effects must never be blindly retried.'});
 server.registerTool('workflow_connection_status',{description:'Read current Portal authorization and generation; no credentials.',inputSchema:toolInputSchemas.workflow_connection_status,annotations:read},async()=>safe(()=>service.portalConnectionStatus()));
 server.registerTool('workflow_connection_revoke',{description:'Revoke Portal Connection. New calls are fenced atomically; existing physical effects may finish. Repeated revoke is idempotent.',inputSchema:toolInputSchemas.workflow_connection_revoke,annotations:write},async()=>safe(()=>service.portalConnectionRevoke()));
 server.registerTool('workflow_connection_enable',{description:'Re-enable Portal Connection for newly republished Plans. Previous generation stays fenced; no unknown effect replay.',inputSchema:toolInputSchemas.workflow_connection_enable,annotations:write},async()=>safe(()=>service.portalConnectionEnable()));
 server.registerTool('workflow_action_list',{description:'Discover current reviewed GitHub and Cloudflare action.run candidates; optional query matches ID, name, description or type literally (ASCII case-insensitive). Explicit source=portal searches approved Portal mcp.call read/write Tool names, retaining scope status and schema digests. Omit query for inventory; narrow query on result_too_large. Discovery never executes tools or grants permission.',inputSchema:toolInputSchemas.workflow_action_list,annotations:externalRead},async({source,query})=>safe(async()=>{
   if(source===undefined){
     const {actions}=await listUnifiedActions(env);
     return {actions:matchingCandidates(actions,query,a=>a.action_id,a=>a.name,
       a=>['description' in a?a.description:undefined,'type' in a?a.type:undefined])};
   }
   const authorization=await portalAuthorization(env.DB);
   if(authorization.state==='revoked')return {source:'portal_mcp',availability:'revoked',
     read:{availability:'revoked',tools:[]},write:{availability:'revoked',tools:[]}};
   const found=await discoverPortalTools(env);
   const readTools=found.tools,writeTools=found.write_tools??[];
   const scopeStatus=(items:unknown[])=>items.length?'verified_contract':
     found.availability==='unavailable'?'unavailable':'not_authorized';
   return {source:'portal_mcp',availability:readTools.length||writeTools.length?
     'verified_contract':found.availability,
     read:{availability:scopeStatus(readTools),tools:matchingCandidates(readTools,query,t=>t.tool,t=>t.tool)},
     write:{availability:scopeStatus(writeTools),tools:matchingCandidates(writeTools,query,t=>t.tool,t=>t.tool)},
     ...(found.reason?{reason:found.reason}:{})};
 }));
 server.registerTool('workflow_list',{description:'List publication state for the latest 100 updated non-deleted workflows, or use query for literal ID/name search across all non-deleted workflows (ASCII case-insensitive). Narrow query on result_too_large; no silent search truncation. Global active Session quota holders (up to four) are independent of query; Slot numbers are assigned by the Worker; Session records describe held slots, not current device connectivity.',inputSchema:toolInputSchemas.workflow_list,annotations:read},async({query})=>safe(()=>service.list(query)));
 server.registerTool('workflow_get',{description:'Read editable Draft and current immutable Published Version. For email compare draft_email_routes (or draft_email_issues) with published_email_routes; paused routes remain reserved, not receiving. published_run_interface describes provable runtime inputs and explicitly declared public outputs, never Draft defaults or secret literal values. When recent_runs_limit is explicitly 1–20 (usually 5), include that many latest D1 Run snapshots. cron_scheduled_at is the verified scheduled UTC epoch millisecond for Cron admission, or null when Cron origin is not established. Omitted performs no Run-history query.',inputSchema:toolInputSchemas.workflow_get,annotations:read},async({workflow_id,recent_runs_limit})=>safe(()=>service.get(workflow_id,recent_runs_limit)));
 server.registerTool('workflow_create',{description:'Create a Draft YAML/JSON Workflow without executing it. Email triggers require explicit alias, e.g. daily-report; creating a Draft does not reserve its address.',inputSchema:toolInputSchemas.workflow_create,annotations:write},async({definition})=>safe(()=>service.create(definition)));
 server.registerTool('workflow_update',{description:'Update a Draft at its expected revision; invalid email aliases cannot advance it. A legacy address can only be retained on its existing source during migration.',inputSchema:toolInputSchemas.workflow_update,annotations:write},async({workflow_id,expected_revision,definition})=>safe(()=>service.update(workflow_id,expected_revision,definition)));
 server.registerTool('workflow_validate',{description:'Validate either an existing Draft (workflow_id plus revision) or an inline YAML/JSON definition. Validation for Publish requires at least one declared trigger; a Draft can be saved with no triggers. Email results include expected email_routes, digest, and conflicts with other active/paused published owners (inline has no owner identity). Returns definition issues and required Publish approvals, plus independent configuration_issues for statically declared HTTP and reviewed GitHub Task bindings. Configuration diagnostics do not change valid/issues and never include binding values. If diagnostics exceed the response budget, Validate preserves all definition and approval results and returns a prefix marked configuration_issues_truncated with configuration_issues_total. required_configuration retains the reviewed GitHub Task contract. Optional sample checks one Step using caller inputs and dependency outcomes; no effects or Run. Inline validation never creates a Draft, publishes, dispatches or writes D1.',inputSchema:toolInputSchemas.workflow_validate,annotations:externalRead},async input=>safe(()=>validateWorkflowTarget(service,input)));
 server.registerTool('workflow_publish',{description:'Publish a validated immutable Workflow with at least one declared trigger using the current trusted Action catalog. For email pass expected_digest from Validate as well as expected_revision; the receipt includes the immutable email_routes and state, not proof of delivery. The current Draft revision is checked for statically declared HTTP and reviewed GitHub Task business bindings; the returned configuration_issues are informational and do not block an otherwise authorized Publish. A same-Step declaration using the same logical name as both Variable and Secret is an invalid definition. If configuration diagnostics exceed the response budget, Publish preserves the receipt and returns a prefix marked configuration_issues_truncated with configuration_issues_total. Action identities and minimum grants are derived and rechecked internally; submit only the exact approved_actions listed by workflow_validate.required_action_approvals. Do not supply automatic grants or use discovery as approval. HTTP requests are authorized by the Owner-published definition. External MCP requires exact approved_operations, target-risk acceptance and independent write approval. Saga compensation requires separate approval. This authenticated API action never substitutes for explicit permission to affect production data, secrets or protected resources.',inputSchema:toolInputSchemas.workflow_publish,annotations:externalWrite},async ({workflow_id,expected_revision,...options})=>
   safe(()=>service.publishReviewed(workflow_id,expected_revision,options)));
 server.registerTool('workflow_pause',{description:'Block new Run admissions without cancelling active Runs.',inputSchema:toolInputSchemas.workflow_pause,annotations:write},async({workflow_id})=>safe(()=>service.pause(workflow_id)));
 server.registerTool('workflow_delete',{description:'Tombstone a paused or never-published Workflow at its exact Draft revision. Rejects unsettled Runs, physical Sessions and published parent references; preserves Run, Version and receipt history. Repeated deletion is idempotent.',inputSchema:toolInputSchemas.workflow_delete,annotations:write},async({workflow_id,expected_revision})=>safe(()=>service.delete(workflow_id,expected_revision)));
 server.registerTool('workflow_resume',{description:'Allow new Run admissions for a previously paused published Workflow.',inputSchema:toolInputSchemas.workflow_resume,annotations:write},async({workflow_id})=>safe(()=>service.resume(workflow_id)));
 server.registerTool('workflow_run',{
   description:'Run an approved Published Workflow that allows manual admission. Ordinary calls without a file start asynchronously and return the Run ID; A selected top-level file is allowed only for a reviewed Published file-capable Plan. Cloudflare bounded-memory file Action requires fresh public-upload consent via the reviewed input. An idempotency_key and the applicable Owner authorization for real external effects remain mandatory for file runs. Never retry unknown effects; arbitrary file URLs and unreviewed providers are forbidden.',
   inputSchema:toolInputSchemas.workflow_run,
   _meta:{'openai/fileParams':['file']},
   annotations:externalWrite,
 },async({workflow_id,inputs,idempotency_key,expected_published_version_id,file})=>safe(()=>{
   if(file===undefined)return service.start(workflow_id,inputs??{},idempotency_key,undefined,false,expected_published_version_id);
   if(!idempotency_key)throw new StateError('file_idempotency_key_required');
   return startSelectedFile(env,{workflow_id,file,inputs:inputs??{},
     idempotency_key,expected_published_version_id});
 }));
 server.registerTool('workflow_cancel',{description:'Request cancellation by Run/Step ID for a reviewed Cloudflare or GitHub Action, a historical already-approved gate before its first durable GitHub Attempt, awaited child or native external event wait. For a Cloudflare Action before its durable Invocation, fence new Run effects and preserve in-flight receipts before settlement; an already reserved Invocation may complete. No physical termination is implied. A pending/approved gate or event wait must have no other active Steps; force requires an existing GitHub Attempt and cannot force-cancel an event wait. If a registered GitHub Attempt still has no confirmed physical Run identity, cancellation durably fences any later signed Claim without asserting physical termination. Once a physical Run is confirmed, existing GitHub cancellation and reconciliation govern. For children, check native Cloudflare termination but never infer external resource termination. An explicit force=true is accepted only after a prior normal cancellation and a verified still-running job has exceeded the guarded wait. Force may bypass cleanup. Repeated requests never re-POST an uncertain cancellation.',inputSchema:toolInputSchemas.workflow_cancel,annotations:externalWrite},async({run_id,step_id,force})=>safe(()=>service.cancel(run_id,step_id,force===true)));
 server.registerTool('workflow_status',{description:'Inspect durable Run and Step states; may reconcile a previously admitted Run.',inputSchema:toolInputSchemas.workflow_status,annotations:externalReconcile},async({run_id})=>safe(()=>service.status(run_id)));
 server.registerTool('workflow_result',{description:'Inspect safe Run result and errors; may reconcile a previously admitted Run. Optional step_id reads the pinned Step status, safe public result and recorded external identity, without reconciliation.',inputSchema:toolInputSchemas.workflow_result,annotations:externalReconcile},async({run_id,step_id})=>safe(()=>step_id===undefined?service.result(run_id):service.stepResult(run_id,step_id)));
 return server;
}

/** Reject ambiguous validation targets without touching a Draft or D1. */
export async function validateWorkflowTarget(
 service:Pick<WorkflowService,'validate'|'validateDefinition'>,
 input:{workflow_id?:string;revision?:number;definition?:string;sample?:StepSample},
){
 const hasId=input.workflow_id!==undefined;
 const hasRevision=input.revision!==undefined;
 const hasDefinition=input.definition!==undefined;
 const invalid=(path:string,message:string)=>({
   valid:false as const,issues:[{
     code:'invalid_validate_target',path,message,
     suggestion:'Provide either workflow_id with revision, or definition, never both.',
   }],
 });
 if(hasDefinition && (hasId||hasRevision))
   return invalid('/','Inline definition cannot be combined with a Draft ID or revision.');
 if(hasDefinition) return service.validateDefinition(input.definition!,input.sample);
 if(hasId && hasRevision) return service.validate(input.workflow_id!,input.revision!,input.sample);
 if(hasId) return invalid('/revision','revision is required with workflow_id.');
 if(hasRevision) return invalid('/workflow_id','workflow_id is required with revision.');
 return invalid('/','Provide a Draft ID and revision, or an inline definition.');
}
