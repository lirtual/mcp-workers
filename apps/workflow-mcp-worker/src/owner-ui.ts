import {WorkflowInputError} from './workflow-parameters.ts';
import { verifyClerkOwner } from '@mcp-workers/portal-auth/clerk-owner';
import {ownerPortalResponse,isPortalAssetPath,WORKFLOW_OWNER_ORIGIN} from './owner-portal.ts';
import { isOwnerUiId, ownerUiSessionTargetMatches } from './owner-ui-contract.ts';
import { WorkflowService, StateError, type Env } from './store.ts';

export {WORKFLOW_OWNER_ORIGIN};
const base = '/owner-api';
const headers = {
  'cache-control': 'no-store', 'referrer-policy': 'no-referrer',
  'x-content-type-options': 'nosniff', 'x-frame-options': 'DENY',
};
export interface OwnerControl {
  listDevices(): Promise<unknown>;
  startSessionCommand(input: { device_id: string; attempt_id: string; run_id: number;
    run_attempt: number; action: string; request_id: string; operation_id: string }): Promise<unknown>;
  sessionOperationStatus(input: { device_id: string; attempt_id: string; run_id:number;
    run_attempt:number;operation_id:string }):Promise<unknown>;
  readSessionCommand(input: { device_id: string; attempt_id: string; run_id: number;
    run_attempt: number; session_id: string }): Promise<unknown>;
}

function json(status: number, error: string) {
  return Response.json({ error }, { status, headers });
}

async function boundedBody(request: Request,maxBytes=32768): Promise<unknown | null> {
  if (request.headers.get('content-type')?.split(';', 1)[0]?.trim().toLowerCase() !== 'application/json') return null;
  try {
    const reader = request.body?.getReader();
    if (!reader) return null;
    const chunks: Uint8Array[] = [];
    let size = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > maxBytes) { await reader.cancel(); return null; }
      chunks.push(value);
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
    return JSON.parse(new TextDecoder().decode(bytes));
  } catch { return null; }
}

async function ownerRequest(request: Request, env: Env): Promise<boolean> {
  if (new URL(request.url).origin !== WORKFLOW_OWNER_ORIGIN ||
      request.headers.get('origin') !== WORKFLOW_OWNER_ORIGIN) return false;
  return verifyClerkOwner(request, env, WORKFLOW_OWNER_ORIGIN);
}

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
function exactKeys(input:Record<string,unknown>,allowed:string[]):boolean {
  return Object.keys(input).every(key=>allowed.includes(key));
}
function isOwnerUiPath(path: string): boolean {
  return path === '/' || isPortalAssetPath(path) || (path.startsWith(base + '/') && path !== base+'/configuration' && !path.startsWith(base+'/configuration/'));
}
export { isOwnerUiPath };

export async function handleOwnerUi(request: Request, env: Env): Promise<Response> {
  const url = new URL(request.url);
  if (url.pathname === '/' || isPortalAssetPath(url.pathname)) return ownerPortalResponse(request);
  if (!url.pathname.startsWith(base + '/') || url.pathname===base+'/configuration' || url.pathname.startsWith(base+'/configuration/')) return json(404, 'not_found');
  if (request.method !== 'POST') return json(405, 'method_not_allowed');
  if (url.origin !== WORKFLOW_OWNER_ORIGIN || request.headers.get('origin') !== WORKFLOW_OWNER_ORIGIN) return json(403, 'invalid_origin');
  if (!await ownerRequest(request, env)) return json(401, 'unauthorized');
  const input = await boundedBody(request);
  if (!isObject(input)) return json(400, 'bad_request');
  const service = new WorkflowService(env);
  try {
    if(url.pathname===base+'/inventory'){
      if(!exactKeys(input,['query'])||(input.query!==undefined&&
        (typeof input.query!=='string'||!input.query.trim()||input.query.length>128)))return json(400,'bad_request');
      return Response.json(await service.ownerUiInventory(input.query as string|undefined),{headers});
    }
    if(url.pathname===base+'/workflow'){
      if(!exactKeys(input,['workflow_id','idempotency_key'])||!isOwnerUiId(input.workflow_id)||
        (input.idempotency_key!==undefined&&!isOwnerUiId(input.idempotency_key)))return json(400,'bad_request');
      const snapshot=await service.ownerUiWorkflow(input.workflow_id);
      const devices= snapshot.session_runs.length ? await env.REMOTE_CONTROL_OWNER?.listDevices().catch(()=>null)??null : null;
      const session_runs=snapshot.session_runs.map((run:any)=>({...run,sessions:run.sessions.map((session:any)=>{
        const matches=Array.isArray(devices)?devices.filter((device:any)=>device?.grant_type==='session'&&
          device.session_attempt_id===session.attempt_id&&device.session_run_id===session.github_run_id&&
          device.session_run_attempt===session.github_run_attempt):[];
        const device=matches.length===1?matches[0]:null;
        return {...session,device:device?{device_id:device.device_id,status:device.status,
          capability_hints:device.capability_hints,match_count:matches.length}:{status:devices===null?'unavailable':'unmatched',match_count:matches.length}};
      })}));
      const runRecovery=typeof input.idempotency_key==='string'
        ?await service.ownerRunStartByAdmissionKey(input.workflow_id,input.idempotency_key):null;
      const response:Record<string,unknown>={...snapshot,session_runs,
        ...(typeof input.idempotency_key==='string'?{run_recovery:runRecovery}: {})};
      if(snapshot.is_fixed_ubuntu){
        const ubuntu=await service.ownerUbuntuSnapshot();
        let device:null|Record<string,unknown>=null;
        if(ubuntu.session){
          const candidates=Array.isArray(devices)?devices.filter((x:any)=>x?.grant_type==='session'&&
            x.session_attempt_id===ubuntu.session?.attempt_id&&x.session_run_id===ubuntu.session?.github_run_id&&
            x.session_run_attempt===ubuntu.session?.github_run_attempt):[];
          if(candidates.length===1){const x=candidates[0] as Record<string,unknown>;device={device_id:x.device_id,
            status:x.status,capability_hints:x.capability_hints,match_count:1};}
          else device={status:devices===null?'unavailable':'unmatched',match_count:candidates.length};
        }
        response.ubuntu_state={...ubuntu,device};
      }
      return Response.json(response,{headers});
    }
    if(url.pathname===base+'/run'){
      if(!exactKeys(input,['workflow_id','inputs','idempotency_key','expected_published_version_id'])||
        !isOwnerUiId(input.workflow_id)||!isOwnerUiId(input.idempotency_key)||
        !isOwnerUiId(input.expected_published_version_id)||(input.inputs!==undefined&&!isObject(input.inputs)))return json(400,'bad_request');
      const existingSessionRun=await service.ownerExistingFixedUbuntuSessionRun(input.workflow_id,input.expected_published_version_id);
      if(existingSessionRun)return Response.json({status:'existing_session',run_id:existingSessionRun},{headers});
      const result=await service.start(input.workflow_id,input.inputs as Record<string,unknown>|undefined,
        input.idempotency_key,undefined,false,input.expected_published_version_id);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/workflow-control'){
      if(input.action==='delete'){
        if(!exactKeys(input,['workflow_id','action','expected_revision'])||!isOwnerUiId(input.workflow_id)||
          typeof input.expected_revision!=='number'||!Number.isSafeInteger(input.expected_revision)||input.expected_revision<1)
          return json(400,'bad_request');
        return Response.json(await service.delete(input.workflow_id,input.expected_revision),{headers});
      }
      if(!exactKeys(input,['workflow_id','action'])||!isOwnerUiId(input.workflow_id)||
        (input.action!=='pause'&&input.action!=='resume'))return json(400,'bad_request');
      const result=input.action==='pause'?await service.pause(input.workflow_id):await service.resume(input.workflow_id);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/status'||url.pathname===base+'/result'){
      if(!exactKeys(input,['run_id'])||!isOwnerUiId(input.run_id))return json(400,'bad_request');
      const result=url.pathname===base+'/status'?await service.status(input.run_id,true):await service.result(input.run_id,true);
      return Response.json(result,{headers});
    }
    if(url.pathname===base+'/cancel'){
      if(!exactKeys(input,['run_id','step_id'])||!isOwnerUiId(input.run_id)||!isOwnerUiId(input.step_id))return json(400,'bad_request');
      if(await service.ownerIsActiveFixedUbuntuSessionStep(input.run_id,input.step_id))return json(409,'ubuntu_session_requires_normal_stop');
      return Response.json(await service.cancel(input.run_id,input.step_id,false),{headers});
    }
    if(url.pathname===base+'/session-command'){
      const targetFields=['attempt_id','github_run_id','github_run_attempt','device_id'];
      if(!exactKeys(input,['action','operation_id','request_id','session_id',...targetFields])||
         !isOwnerUiId(input.operation_id))return json(400,'bad_request');
      const allowedActions=new Set(['request-stop','stop-status','operation-status','read-output']);
      if(!allowedActions.has(String(input.action)))return json(400,'bad_request');
      const snapshot=await service.ownerUbuntuSnapshot();
      const session=snapshot.session;
      if(!session||session.recorded_state!=='ready'&&input.action==='request-stop')return json(409,'ubuntu_session_not_ready');
      if(typeof session.attempt_id!=='string'||typeof session.github_run_id!=='number'||
        !Number.isSafeInteger(session.github_run_id)||typeof session.github_run_attempt!=='number'||
        !Number.isSafeInteger(session.github_run_attempt))return json(409,'session_identity_unavailable');
      if(!ownerUiSessionTargetMatches(input,session))return json(409,'session_target_changed');
      const devices=await env.REMOTE_CONTROL_OWNER?.listDevices();
      if(!Array.isArray(devices))return json(503,'rca_unavailable');
      const matches=devices.filter((device:any)=>device?.grant_type==='session'&&device.device_id===input.device_id&&
        device.session_attempt_id===session.attempt_id&&device.session_run_id===session.github_run_id&&
        device.session_run_attempt===session.github_run_attempt);
      if(matches.length!==1)return json(409,'session_device_not_unique');
      const device=matches[0];
      if(device.status!=='online'||device.capability_hints?.shell!=='reported_enabled')return json(409,'session_device_unavailable');
      const target={device_id:device.device_id as string,attempt_id:session.attempt_id,
        run_id:session.github_run_id,run_attempt:session.github_run_attempt};
      if(input.action==='operation-status'){
        if(Object.keys(input).length!==6)return json(400,'bad_request');
        return Response.json(await env.REMOTE_CONTROL_OWNER?.sessionOperationStatus({...target,operation_id:input.operation_id})??{status:'unavailable'},{headers});
      }
      if(input.action==='read-output'){
        if(Object.keys(input).length!==7||typeof input.session_id!=='string'||
          !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(input.session_id))return json(400,'bad_request');
        return Response.json(await env.REMOTE_CONTROL_OWNER?.readSessionCommand({...target,session_id:input.session_id})??{status:'unavailable'},{headers});
      }
      if(!['request-stop','stop-status'].includes(String(input.action))||!isOwnerUiId(input.request_id)||Object.keys(input).length!==7)return json(400,'bad_request');
      const result=await env.REMOTE_CONTROL_OWNER?.startSessionCommand({...target,action:String(input.action),
        request_id:input.request_id,operation_id:input.operation_id});
      return Response.json(result??{status:'unavailable'},{headers});
    }
    return json(404,'not_found');
  }catch(error){
    if(error instanceof WorkflowInputError)return Response.json({error:error.code,...(error.field?{field:error.field}:{})},{status:422,headers});
    if(error instanceof StateError)return json(409,error.code);
    return json(503,'workflow_state_unavailable');
  }
}
