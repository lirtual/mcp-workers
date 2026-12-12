import {TASK_OUTPUT_ERRORS} from './workflow-output.ts';
import {resolvePersistedGitHubAction,type PersistedGitHubAttemptIdentity} from './github-action-attempt-inspection.ts';
import type {Plan} from './plan.ts';
import {githubPhysicalRunUrl,inspectGitHubActionRun} from './github-action-run-inspection.ts';

type Db=Pick<D1Database,'prepare'>;
type Http=(request:Request)=>Promise<Response>;
export type GitHubArtifactReference={provider:'github_actions';repository:string;repository_id:number;
 workflow_run_id:number;run_attempt:1;artifact_id:number;name:string;size_bytes:number;
 expires_at:string;digest?:string;requires_auth:'github_actions_read'};
export type GitHubArtifactObservation={step_id:string;status:'verified'|'none'|'unavailable';
 references:GitHubArtifactReference[]};
const MAX_TASKS=8,MAX_ARTIFACTS=8,MAX_RESPONSE=48*1024;
const isInteger=(n:unknown)=>Number.isSafeInteger(n)&&(n as number)>0;
const object=(x:unknown):x is Record<string,unknown>=>!!x&&typeof x==='object'&&!Array.isArray(x);

/** On-demand, bounded, credential-free metadata in workflow_result only.
 * The published Action, signed Claim and exact physical terminal must agree.
 * A failed business output contract does not invalidate an actual Artifact. This never saves artifact bytes or provider download URLs.
 */
export async function workflowGitHubArtifactReferences(
 db:Db,runId:string,token:string|undefined,http:Http=fetch,
):Promise<GitHubArtifactObservation[]>{
 if(!token?.trim())return [];
 const version=await db.prepare(`SELECT v.plan FROM runs r
   JOIN workflow_versions v ON v.id=r.version_id WHERE r.id=?`)
   .bind(runId).first<{plan:string}>();
 if(!version)return [];
 let plan:Plan;
 try{plan=JSON.parse(version.plan) as Plan;}catch{return [];}
 if(plan.github_execution_approved!==true)return [];
 const rows=(await db.prepare(`SELECT a.attempt_id,a.run_id,a.step_id,a.state,a.capability_id,a.repository,a.repository_id,
   a.workflow_ref,a.ref,a.resolved_sha,a.owner_run_id,a.owner_run_attempt,
   a.candidate_run_id,a.candidate_run_attempt
   FROM step_attempts a JOIN run_steps s ON s.run_id=a.run_id AND s.step_id=a.step_id
   WHERE a.run_id=? AND a.capability_id='github.action' AND a.state='succeeded'
     AND (s.status='succeeded' OR (s.status='failed' AND s.error_code IN (?,?,?)))
     ORDER BY a.step_id LIMIT ?`)
   .bind(runId,...TASK_OUTPUT_ERRORS,MAX_TASKS+1).all<PersistedGitHubAttemptIdentity>()).results;
 if(rows.length>MAX_TASKS)return [{step_id:'*',status:'unavailable',references:[]}];
 const results:GitHubArtifactObservation[]=[];
 for(const row of rows){
   // Use the same persisted Attempt identity as physical reconciliation.
   // A reviewed moving-main contract can execute a later verified SHA;
   // the initial grant is still checked against its original digest.
   const action=resolvePersistedGitHubAction(plan,row);
   if(!action||action.type!=='task'||
     !isInteger(row.owner_run_id)||row.owner_run_id!==row.candidate_run_id||
     row.owner_run_attempt!==1||row.candidate_run_attempt!==1)continue;
   const entry:GitHubArtifactObservation={step_id:row.step_id,status:'unavailable',references:[]};
   results.push(entry);
   // The Artifact API does not expose an attempt number. Recheck the live
   // physical run identity so a later rerun cannot be mistaken for Attempt 1.
   // A vanished/changed run is an unknown observation, not an artifact grant.
   const physical=await inspectGitHubActionRun(action,row.owner_run_id!,1,token,row.ref,http);
   if(physical.state!=='completed'||physical.conclusion!=='success')continue;
   try{
     const response=await http(new Request(githubPhysicalRunUrl(action.repositoryId,row.owner_run_id!)+
       '/artifacts?per_page=9',{redirect:'manual',headers:{
         accept:'application/vnd.github+json',authorization:'Bearer '+token,
         'x-github-api-version':'2026-03-10','user-agent':'workflow-mcp-artifact-metadata',
       }}));
     if(response.status!==200)continue;
     const length=Number(response.headers.get('content-length'));
     if(Number.isFinite(length)&&length>MAX_RESPONSE)continue;
     const raw=await response.text();
     if(raw.length>MAX_RESPONSE)continue;
     const data:unknown=JSON.parse(raw);
     if(!object(data)||!Array.isArray(data.artifacts)||
       !Number.isSafeInteger(data.total_count)||
       (data.total_count as number)>MAX_ARTIFACTS||
       data.artifacts.length>MAX_ARTIFACTS||data.artifacts.length!==data.total_count)continue;
     const refs:GitHubArtifactReference[]=[];
     let invalid=false;
     for(const item of data.artifacts){
       if(!object(item)||!object(item.workflow_run)||!isInteger(item.id)||
         typeof item.name!=='string'||!item.name||item.name.length>128||
         !Number.isSafeInteger(item.size_in_bytes)||Number(item.size_in_bytes)<0||
         item.expired!==false||typeof item.expires_at!=='string'||
         !Number.isFinite(Date.parse(item.expires_at))||Date.parse(item.expires_at)<=Date.now()||
         item.workflow_run.id!==row.owner_run_id||
         item.workflow_run.repository_id!==action.repositoryId||
         item.workflow_run.head_sha!==action.commitSha||
         (item.workflow_run.head_repository_id!==undefined&&
          item.workflow_run.head_repository_id!==action.repositoryId)){
         invalid=true;break;
       }
       if(item.digest!==undefined&&
          (typeof item.digest!=='string'||!/^sha256:[a-f0-9]{64}$/i.test(item.digest))){
         invalid=true;break;
       }
       refs.push({provider:'github_actions',repository:action.repository,
         repository_id:action.repositoryId,workflow_run_id:row.owner_run_id!,
         run_attempt:1,artifact_id:Number(item.id),name:item.name,
         size_bytes:Number(item.size_in_bytes),expires_at:item.expires_at,
         ...(item.digest?{digest:item.digest}:{}),requires_auth:'github_actions_read'});
     }
     if(invalid)continue;
     entry.references=refs;
     entry.status=refs.length?'verified':'none';
   }catch{/* An unknown read is not proof of an artifact or its absence. */}
 }
 return results;
}
