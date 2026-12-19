import type {Env} from './store.ts';
import type {Plan} from './plan.ts';
import {cloudflareActionManifest,reviewedActionDeployment,canonical} from './cloudflare-action-contract.ts';
import {checkedBarkNotification} from './bark-action-executor.ts';
import {selectedTaskReport} from './github-action-task-output.ts';
import {cronScheduledAt} from './cron.ts';

type FailureOutcome='failed'|'indeterminate'|'not_started';
type NotificationRow={
 id:string;workflow_id:string;version_id:string;run_id:string|null;admission_key:string|null;
 outcome:FailureOutcome;error_code:string|null;occurred_at:number;status:string;
 invocation_id:string|null;receipt_code:string|null;updated_at:number;
};
type Pending=NotificationRow&{plan:string;gate_changed_at:number};
export type MissedCron={workflow_id:string;version_id:string;admission_key:string;
 outcome:'not_started'|'indeterminate';error_code:string;occurred_at:number};

/** Record only observed admissions without an existing Run. Version/pause
 * races and admission ACK loss cannot fabricate a failed Run. */
export async function recordMissedCrons(db:D1Database,events:MissedCron[]){
 if(!events.length)return;
 await db.batch(events.map(e=>db.prepare(`INSERT OR IGNORE INTO workflow_failure_notifications
  (id,workflow_id,version_id,admission_key,outcome,error_code,occurred_at,updated_at)
  SELECT ?,?,?,?,?,?,?,? WHERE EXISTS(SELECT 1 FROM workflows w JOIN workflow_versions v
   ON v.id=w.active_version_id AND v.workflow_id=w.id
   WHERE w.id=? AND w.active_version_id=? AND w.state='active' AND w.deleted_at IS NULL
    AND json_extract(v.plan,'$.failure_notification')=1)
   AND NOT EXISTS(SELECT 1 FROM runs WHERE workflow_id=? AND admission_key=?)`)
  .bind('cron:'+e.workflow_id+':'+e.admission_key,e.workflow_id,e.version_id,e.admission_key,
   e.outcome,e.error_code,e.occurred_at,e.occurred_at,e.workflow_id,e.version_id,e.workflow_id,e.admission_key)));
}

/** The unknown start notification never changes the original Run outcome. */
export async function recordUnconfirmedRunStart(db:D1Database,runId:string,cutoff:number,now:number){
 await db.prepare(`INSERT OR IGNORE INTO workflow_failure_notifications
  (id,workflow_id,version_id,run_id,admission_key,outcome,error_code,occurred_at,updated_at)
 SELECT CASE WHEN substr(r.admission_key,1,5)='cron-'
   THEN 'cron:'||r.workflow_id||':'||r.admission_key ELSE 'run:'||r.id END,
 r.workflow_id,r.version_id,r.id,
 r.admission_key,'indeterminate','start_unconfirmed',?,?
 FROM runs r JOIN workflow_versions v ON v.id=r.version_id AND v.workflow_id=r.workflow_id
 WHERE r.id=? AND r.parent_run_id IS NULL AND r.outcome='queued'
  AND r.start_state IN ('reserved','start_unknown') AND r.created_at<=?
  AND json_extract(v.plan,'$.failure_notification')=1`)
  .bind(now,now,runId,cutoff).run();
}
const descriptions:Record<string,string>={
 run_capacity_exceeded:'No free Workflow run slot at the scheduled time.',
 start_unconfirmed:'The Workflow start could not be confirmed.',
 cron_admission_unconfirmed:'The scheduled admission could not be confirmed.',
 cron_admission_failed:'The scheduled admission was rejected.',
 execution_interrupted:'Execution was interrupted before its outcome could be confirmed.',
 orchestration_errored:'The native Workflow stopped with an error before recording its outcome.',
 orchestration_terminated:'The native Workflow ended before recording its outcome.',
 outcome_unconfirmed:'The native Workflow ended without a confirmed business outcome.',
};
const stableCode=(code:unknown)=>typeof code==='string'&&/^[a-z][a-z0-9_]{0,79}$/.test(code)?code:null;

async function notificationBody(db:D1Database,row:NotificationRow,plan:Plan){
 const title=plan.name+' — '+(row.outcome==='not_started'?'Scheduled start failed':
  row.outcome==='indeterminate'?'Outcome unknown':'Run failed');
 const lines=[new Date(row.occurred_at).toISOString()];
 const scheduled=cronScheduledAt(row.admission_key,row.occurred_at);
 if(scheduled!==null)lines.push('Scheduled: '+new Date(scheduled).toISOString());
 if(row.run_id)lines.push('Run: '+row.run_id);
 else lines.push('Workflow: '+row.workflow_id+' / '+row.admission_key);
 let description=descriptions[row.error_code??''];
 let reportSummary:string|undefined;
 if(row.run_id){
  // Only an already-public, signed and schema-checked report may describe
  // partial business success. Never copy raw Step outputs or logs.
  const report=await selectedTaskReport(db,plan,row.run_id);
  const value=report?.result;
  if(value&&typeof value==='object'&&!Array.isArray(value)){
   const summary=(value as Record<string,unknown>).summary;
   if(typeof summary==='string'&&summary.trim()&&summary.length<=300)
    reportSummary=summary;
  }
  if(!description){
   const step=await db.prepare(`SELECT step_id,error_code FROM run_steps WHERE run_id=?
     AND status IN ('failed','indeterminate') ORDER BY updated_at ASC,step_id ASC LIMIT 1`)
    .bind(row.run_id).first<{step_id:string;error_code:string|null}>();
   const code=stableCode(row.error_code)||stableCode(step?.error_code);
   description=(row.outcome==='failed'?'A Workflow step failed.':'The business outcome could not be confirmed.')+
     (step?' Step: '+step.step_id+'.':'')+(code?' Reason: '+code+'.':'');
  }
 }
 lines.push(description??'The scheduled admission did not complete.');
 if(reportSummary)lines.push('Verified Task report: '+reportSummary);
 return {title,body:lines.join('\n')};
}

/** Reserve unknown before the single RPC; lost acknowledgements never replay. */
async function sendPending(env:Env,row:Pending){
 const db=env.DB;
 const settle=async(code:string)=>db.prepare(`UPDATE workflow_failure_notifications
  SET status='not_sent',receipt_code=?,updated_at=? WHERE id=? AND status='pending'
  AND EXISTS(SELECT 1 FROM cloudflare_action_gate WHERE id=1 AND state='open' AND changed_at=?)`)
  .bind(code,Date.now(),row.id,row.gate_changed_at).run();
 const plan=JSON.parse(row.plan) as Plan;
 const manifest=await cloudflareActionManifest('bark');
 if(plan.failure_notification!==true||plan.cloudflare_execution_approved!==true||
  !plan.cloudflare_action_approvals?.some(g=>g.executor==='cloudflare'&&g.provider==='bark'&&
    g.action===manifest.action&&g.contract_digest===manifest.contract_digest))
  {await settle('failure_notification_approval_required');return;}
 const provider=env.ACTIONS;
 if(!provider){await settle('cloudflare_provider_not_configured');return;}
 let live;
 try{live=await provider.getContract(manifest.action,manifest.contract_digest);}
 catch{await settle('cloudflare_provider_identity_unconfirmed');return;}
 const deployment=reviewedActionDeployment(live,manifest.contract_digest);
 if(!deployment){await settle('cloudflare_provider_identity_mismatch');return;}
 const body=await notificationBody(db,row,plan);
 let notification;
 try{notification=checkedBarkNotification(body,manifest.input_schema);}
 catch{await settle('invalid_bark_notification');return;}
 const digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
  new TextEncoder().encode(JSON.stringify(canonical(notification))))),b=>b.toString(16).padStart(2,'0')).join('');
 const id=crypto.randomUUID();
 const reserved=await db.prepare(`UPDATE workflow_failure_notifications
  SET status='unknown',invocation_id=?,input_digest=?,deployment_id=?,contract_digest=?,
  receipt_code='bark_outcome_unconfirmed',updated_at=?
  WHERE id=? AND status='pending'
    AND EXISTS(SELECT 1 FROM cloudflare_action_gate WHERE id=1 AND state='open' AND changed_at=?)`)
  .bind(id,digest,deployment,manifest.contract_digest,Date.now(),row.id,row.gate_changed_at).run();
 // Freeze or a concurrent reservation leaves this send unadmitted. Only the
 // durable reservation winner may execute; maintenance is not a receipt.
 if(reserved.meta.changes!==1)return;
 let status:'accepted'|'rejected'|'unknown'='unknown',code='bark_outcome_unknown';
 try{
  const result=await provider.execute(manifest.action,{invocation_id:id,deployment_id:deployment,
    contract_digest:manifest.contract_digest,input_digest:digest,notification});
  if(result.input_digest!==digest)code='bark_digest_conflict';
  else if(result.status==='accepted'){status='accepted';code='bark_accepted';}
  else if(result.status==='rejected'){status='rejected';code='bark_rejected';}
 }catch{/* A lost ACK is not permission to send again. */}
 await db.prepare(`UPDATE workflow_failure_notifications SET status=?,receipt_code=?,updated_at=?
  WHERE id=? AND invocation_id=? AND status='unknown'`)
  .bind(status,code,Date.now(),row.id,id).run();
}

/** Indexed pending intents only; no historical Run scan or extra scheduler. */
export async function deliverPendingFailureNotifications(env:Env,limit:number){
 if(limit<=0)return;
 const {results}=await env.DB.prepare(`SELECT n.*,v.plan,g.changed_at AS gate_changed_at FROM workflow_failure_notifications n
  JOIN workflow_versions v ON v.id=n.version_id AND v.workflow_id=n.workflow_id
  JOIN cloudflare_action_gate g ON g.id=1 AND g.state='open'
  WHERE n.status='pending' ORDER BY n.occurred_at,n.id LIMIT ?`).bind(limit).all<Pending>();
 for(const row of results){
  try{await sendPending(env,row);}
  catch{console.warn('workflow_failure_notification_unconfirmed',row.id);}
 }
}

export async function readFailureNotification(db:D1Database,runId:string){
 return db.prepare(`SELECT id AS notification_id,outcome,status,receipt_code,occurred_at,updated_at,invocation_id
  FROM workflow_failure_notifications WHERE run_id=? LIMIT 1`).bind(runId).first();
}
export async function recentFailureNotifications(db:D1Database,workflowId:string,limit:number){
 return (await db.prepare(`SELECT id AS notification_id,version_id AS published_version_id,run_id,
  CASE WHEN substr(admission_key,1,5)='cron-' THEN admission_key ELSE NULL END AS admission_key,
  outcome,error_code,status,receipt_code,occurred_at,updated_at,invocation_id
  FROM workflow_failure_notifications WHERE workflow_id=? ORDER BY occurred_at DESC,id DESC LIMIT ?`)
  .bind(workflowId,limit).all()).results;
}
