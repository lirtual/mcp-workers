import {createRemoteJWKSet,jwtVerify} from 'jose';
import type {JWTPayload} from 'jose';
import {matchPinnedActionRunIdentity} from './github-dispatch.ts';
import {isPublishedGitHubActionApproved,type ReviewedGitHubAction} from './github-action-review.ts';
import {publishedGitHubActionStep,type Plan} from './plan.ts';
import {actionForAttempt} from './github-action-main.ts';
import {openListTaskExecutionBudget,OPENLIST_TASK_QUEUE_MS} from './github-action-openlist-resource.ts';

type Db=Pick<D1Database,'prepare'>;
export type GithubActionKeys=Parameters<typeof jwtVerify>[1];
const githubKeys=createRemoteJWKSet(new URL('https://token.actions.githubusercontent.com/.well-known/jwks'));
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
type PinnedIdentityOptions={allowSettledReadyReplay?:boolean;allowTerminalTaskReport?:boolean};
export type PinnedActionRow={run_id:string;step_id:string;state:string;capability_id:string;repository:string;repository_id:string;workflow_ref:string;ref:string;resolved_sha:string|null;candidate_run_id:number|null;candidate_run_attempt:number|null;owner_run_id:number|null;owner_run_attempt:number|null;run_outcome:string;plan:string};

/**
 * Shared, read-only signature and immutable Published Plan verification for
 * first Claim and later Session Ready. Every token is verified independently;
 * a signed JWT alone does not grant ownership or prove readiness.
 */
export async function verifyPinnedGitHubActionIdentity(
 db:Db,attemptId:string,jwt:string,audience:string,
 keys:GithubActionKeys=githubKeys,
 options:PinnedIdentityOptions={},
):Promise<{row:PinnedActionRow;action:ReviewedGitHubAction}|null>{
 if(!UUID.test(attemptId)||typeof jwt!=='string'||jwt.length>8192||
    !/^workflow-github-[a-z0-9:-]{4,120}$/.test(audience))return null;
 const row=await db.prepare(`SELECT a.run_id,a.step_id,a.state,a.capability_id,a.repository,
  a.repository_id,a.workflow_ref,a.ref,a.resolved_sha,a.candidate_run_id,a.candidate_run_attempt,
  a.owner_run_id,a.owner_run_attempt,r.outcome AS run_outcome,v.plan
  FROM step_attempts a JOIN runs r ON r.id=a.run_id
  JOIN workflow_versions v ON v.id=r.version_id WHERE a.attempt_id=?`)
  .bind(attemptId).first<PinnedActionRow>();
 if(!row||row.capability_id!=='github.action'||
    !['confirmed','claimed'].includes(row.state)||
    !row.candidate_run_id||!row.candidate_run_attempt)return null;
 let plan:Plan;
 try{plan=JSON.parse(row.plan) as Plan;}catch{return null;}
 if(plan.github_execution_approved!==true||!Array.isArray(plan.steps))return null;
 const step=publishedGitHubActionStep(plan,row.step_id);
 if(!step||step.uses!=='github.run'||step.with?.capability!=='github.action')return null;
 const raw=step.with.action as (ReviewedGitHubAction & {inputs?:unknown;ref?:string})|undefined;
 if(!raw)return null;
 const action:ReviewedGitHubAction={
  repository:raw.repository,repositoryId:raw.repositoryId,
  workflowId:raw.workflowId,workflowPath:raw.workflowPath,
  commitSha:raw.commitSha,type:raw.type,contractDigest:raw.contractDigest,
 };
 // First Claim always requires an active parent. A Ready HTTP response
 // may be lost after D1 Ready was committed and the parent succeeded.
 // A Task report may arrive later, but only from an already-claimed exact
 // owner. Neither exception creates ownership or authorizes new effects.
 if(!['queued','running'].includes(row.run_outcome)){
  const settledTaskResult=options.allowTerminalTaskReport===true &&
    ['succeeded','failed','cancelled','indeterminate'].includes(row.run_outcome) &&
    action.type==='task' && row.state==='claimed' &&
    row.owner_run_id===row.candidate_run_id &&
    row.owner_run_attempt===row.candidate_run_attempt;
  if(!settledTaskResult){
   if(!options.allowSettledReadyReplay || row.run_outcome!=='succeeded' ||
      action.type!=='session' || row.state!=='claimed')return null;
   const existing=await db.prepare(`SELECT state FROM session_executions
     WHERE run_id=? AND step_id=?`)
     .bind(row.run_id,row.step_id).first<{state:string}>();
   if(existing?.state!=='ready')return null;
  }
 }
 if(!isPublishedGitHubActionApproved(plan.github_action_approvals,action)||
    row.repository!==action.repository||row.repository_id!==String(action.repositoryId)||
    row.workflow_ref!==action.repository+'/'+action.workflowPath+'@'+row.ref||
    row.ref!==raw.ref)return null;
 const runtime=actionForAttempt(action,row.ref,plan.name,row.resolved_sha);
 if(!runtime)return null;
 let claims:JWTPayload;
 try{
  const verified=await jwtVerify(jwt,keys,{issuer:'https://token.actions.githubusercontent.com',
   audience,algorithms:['RS256'],clockTolerance:'5s',maxTokenAge:'5m'});
  claims=verified.payload;
  if(typeof claims.iat!=='number'||typeof claims.exp!=='number'||claims.exp-claims.iat>600)return null;
 }catch{return null;}
 if(!matchPinnedActionRunIdentity(claims as JWTPayload & {
    repository_id?:unknown;sha?:unknown;repository?:unknown;workflow_ref?:unknown;
    ref?:unknown;run_id?:unknown;run_attempt?:unknown;event_name?:unknown;
   },{
    repository:row.repository,repositoryId:row.repository_id,workflowRef:row.workflow_ref,
    ref:row.ref,runId:row.candidate_run_id,runAttempt:row.candidate_run_attempt,
    commitSha:runtime.commitSha,
   }))return null;
 return {row,action:runtime};
}

/** First, one-time owner Claim; re-using the same JWT cannot claim twice. */
export async function verifyAndClaimPinnedGitHubAction(
 db:Db,attemptId:string,jwt:string,audience:string,
 keys:GithubActionKeys=githubKeys,
):Promise<boolean>{
 const valid=await verifyPinnedGitHubActionIdentity(db,attemptId,jwt,audience,keys);
 if(!valid)return false;
 const {row}=valid;
 const time=Date.now();
 const queueDeadline=openListTaskExecutionBudget(valid.action)!==null?time-OPENLIST_TASK_QUEUE_MS:null;
 if(row.state!=='confirmed'||row.owner_run_id!==null||row.owner_run_attempt!==null)return false;
 const written=await db.prepare(`UPDATE step_attempts
   SET state='claimed',owner_run_id=?,owner_run_attempt=?,updated_at=?
   WHERE attempt_id=? AND capability_id='github.action' AND state='confirmed'
    AND owner_run_id IS NULL AND owner_run_attempt IS NULL
    AND (? IS NULL OR created_at>?)
    AND candidate_run_id=? AND candidate_run_attempt=?
    AND repository=? AND repository_id=? AND workflow_ref=? AND ref=?
    AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c
      WHERE c.attempt_id=step_attempts.attempt_id)
    AND EXISTS(SELECT 1 FROM runs WHERE id=step_attempts.run_id
      AND outcome IN ('queued','running'))`)
  .bind(row.candidate_run_id,row.candidate_run_attempt,time,attemptId,queueDeadline,queueDeadline,
   row.candidate_run_id,row.candidate_run_attempt,row.repository,row.repository_id,
   row.workflow_ref,row.ref).run();
 return written.meta.changes===1;
}

/** A registered Attempt can exist briefly before GitHub's dispatch ACK is
 * persisted. Do not authorize it, but return a retryable status ONLY to the
 * already-signed job matching the exact approved Published Plan. Invalid
 * signature, wrong Run/ref/SHA or a durable cancellation are permanent denial.
 */
export async function verifySignedPendingGitHubActionClaim(
 db:Db,attemptId:string,jwt:string,audience:string,
 keys:GithubActionKeys=githubKeys,
):Promise<boolean>{
 if(!UUID.test(attemptId)||typeof jwt!=='string'||jwt.length>8192||
    !/^workflow-github-[a-z0-9:-]{4,120}$/.test(audience))return false;
 const row=await db.prepare(`SELECT a.state,a.capability_id,a.step_id,
   a.repository,a.repository_id,a.workflow_ref,a.ref,a.resolved_sha,
   a.candidate_run_id,a.candidate_run_attempt,a.owner_run_id,a.owner_run_attempt,
   r.outcome AS run_outcome,v.plan
   FROM step_attempts a JOIN runs r ON r.id=a.run_id
   JOIN workflow_versions v ON v.id=r.version_id
   WHERE a.attempt_id=?
   AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c
     WHERE c.attempt_id=a.attempt_id)`)
  .bind(attemptId).first<Omit<PinnedActionRow,'run_id'>>();
 if(!row||row.capability_id!=='github.action'||row.state!=='created'||
    row.candidate_run_id!==null||row.candidate_run_attempt!==null||
    row.owner_run_id!==null||row.owner_run_attempt!==null||
    !['queued','running'].includes(row.run_outcome))return false;
 let plan:Plan;
 try{plan=JSON.parse(row.plan) as Plan;}catch{return false;}
 if(plan.github_execution_approved!==true||!Array.isArray(plan.steps))return false;
 const step=publishedGitHubActionStep(plan,row.step_id);
 if(!step||step.uses!=='github.run'||step.with?.capability!=='github.action')
  return false;
 const raw=step.with.action as (ReviewedGitHubAction & {ref?:string})|undefined;
 if(!raw)return false;
 const action:ReviewedGitHubAction={
  repository:raw.repository,repositoryId:raw.repositoryId,
  workflowId:raw.workflowId,workflowPath:raw.workflowPath,
  commitSha:raw.commitSha,type:raw.type,contractDigest:raw.contractDigest,
 };
 if(!isPublishedGitHubActionApproved(plan.github_action_approvals,action)||
    row.repository!==action.repository||
    row.repository_id!==String(action.repositoryId)||
    row.workflow_ref!==action.repository+'/'+action.workflowPath+'@'+row.ref||
    row.ref!==raw.ref)return false;
 const runtime=actionForAttempt(action,row.ref,plan.name,row.resolved_sha);
 if(!runtime)return false;
 try{
  const {payload}=await jwtVerify(jwt,keys,{
   issuer:'https://token.actions.githubusercontent.com',audience,
   algorithms:['RS256'],clockTolerance:'5s',maxTokenAge:'5m',
  });
  if(typeof payload.iat!=='number'||typeof payload.exp!=='number'||
     payload.exp-payload.iat>600||typeof payload.run_id!=='string'||
     !/^[1-9][0-9]*$/.test(payload.run_id)||
     !Number.isSafeInteger(Number(payload.run_id))||
     payload.run_attempt!=='1')return false;
  return matchPinnedActionRunIdentity(payload as JWTPayload & {
   repository_id?:unknown;sha?:unknown;repository?:unknown;workflow_ref?:unknown;
   ref?:unknown;run_id?:unknown;run_attempt?:unknown;event_name?:unknown;
  },{
   repository:row.repository,repositoryId:row.repository_id,
   workflowRef:row.workflow_ref,ref:row.ref,
   runId:Number(payload.run_id),runAttempt:1,commitSha:runtime.commitSha,
  });
 }catch{return false;}
}

/** Idempotent HTTP response recovery only: the same signed, reviewed,
 * already-owned physical Run can acknowledge a lost first Claim response.
 * This does not grant a new owner, change the Attempt or authorize execution
 * after a durable cancellation intent / parent termination.
 */
export async function verifyAlreadyClaimedPinnedGitHubAction(
 db:Db,attemptId:string,jwt:string,audience:string,
 keys:GithubActionKeys=githubKeys,
):Promise<boolean>{
 const verified=await verifyPinnedGitHubActionIdentity(db,attemptId,jwt,audience,keys);
 if(!verified)return false;
 return isClaimedPinnedGitHubAction(db,attemptId,verified.row);
}

export async function isClaimedPinnedGitHubAction(db:Db,attemptId:string,row:PinnedActionRow):Promise<boolean>{
 if(row.state!=='claimed'||row.owner_run_id!==row.candidate_run_id||
    row.owner_run_attempt!==row.candidate_run_attempt)return false;
 const accepted=await db.prepare(`SELECT 1 AS present FROM step_attempts a
   JOIN runs r ON r.id=a.run_id
   WHERE a.attempt_id=? AND a.capability_id='github.action'
     AND a.state='claimed'
     AND a.owner_run_id=? AND a.owner_run_attempt=?
     AND a.candidate_run_id=? AND a.candidate_run_attempt=?
     AND a.repository=? AND a.repository_id=? AND a.workflow_ref=? AND a.ref=?
     AND a.resolved_sha IS ?
     AND r.outcome IN ('queued','running')
     AND NOT EXISTS(SELECT 1 FROM github_action_cancellations c
       WHERE c.attempt_id=a.attempt_id)`)
  .bind(attemptId,row.candidate_run_id,row.candidate_run_attempt,
   row.candidate_run_id,row.candidate_run_attempt,
   row.repository,row.repository_id,row.workflow_ref,row.ref,row.resolved_sha??null)
  .first<{present:number}>();
 return accepted?.present===1;
}
