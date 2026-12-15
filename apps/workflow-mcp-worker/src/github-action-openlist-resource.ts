import type {ReviewedGitHubAction} from './github-action-review.ts';

type Http=(request:Request)=>Promise<Response>;
type Member={run_id:number;job_id?:number;status:'pending'|'in_progress'};
type Group=Member[]|'present'|'unknown';
const GROUP='openlist-persistent-database';

export function isOpenListSession(action:ReviewedGitHubAction):boolean{
 return action.type==='session'&&action.workflowPath==='.github/workflows/openlist.yml';
}

/** The four reviewed OpenList Actions share a native job concurrency group.
 * A generic queued Workflow Run alone is not evidence of database contention.
 */
async function group(action:ReviewedGitHubAction,token:string,http:Http,job?:number):Promise<Group>{
 const root='https://api.github.com/repos/'+action.repository+'/actions/concurrency_groups';
 const headers={accept:'application/vnd.github+json',authorization:'Bearer '+token,
  'x-github-api-version':'2026-03-10','user-agent':'workflow-openlist-admission'};
 const get=(url:string)=>http(new Request(url,{headers,redirect:'manual'}));
 try{
  const response=await get(root+'/'+GROUP+(job===undefined?'':'?ahead_of_job='+job));
  if(response.status===404&&job===undefined){
   // A private repository can also return 404 for insufficient permissions.
   // Prove list access before treating the absent group as unoccupied.
   const list=await get(root+'?per_page=100');
   if(list.status!==200)return 'unknown';
   const body=await list.json() as {total_count?:unknown;concurrency_groups?:unknown};
   if(!Array.isArray(body.concurrency_groups)||typeof body.total_count!=='number'||
      !Number.isSafeInteger(body.total_count)||body.total_count<body.concurrency_groups.length)return 'unknown';
   const groups=body.concurrency_groups as unknown[];
   if(groups.some(item=>!item||typeof item!=='object'||
      typeof (item as {group_name?:unknown}).group_name!=='string'))return 'unknown';
   if(groups.some(item=>(item as {group_name:string}).group_name===GROUP))return 'present';
   // A partial first page cannot prove that the target group is absent.
   return body.total_count===groups.length?[]:'unknown';
  }
  if(response.status!==200)return 'unknown';
  const body=await response.json() as {group_name?:unknown;total_count?:unknown;group_members?:unknown};
  if(body.group_name!==GROUP||!Array.isArray(body.group_members)||
     body.total_count!==body.group_members.length||body.group_members.length>101)return 'unknown';
  for(const m of body.group_members){
   if(!m||!Number.isSafeInteger(m.run_id)||m.run_id<=0||
      !['pending','in_progress'].includes(m.status)||
      (m.job_id!==undefined&&(!Number.isSafeInteger(m.job_id)||m.job_id<=0)))return 'unknown';
  }
  return body.group_members as Member[];
 }catch{return 'unknown';}
}

export async function openListResourceAdmission(action:ReviewedGitHubAction,token:string,http:Http):
 Promise<'free'|'busy'|'unknown'>{
 const members=await group(action,token,http);
 return members==='unknown'?'unknown':members==='present'||members.length?'busy':'free';
}

/** Confirm that this exact run's job is pending behind another group member.
 * GitHub's ahead_of_job response ends with the queried job. No position
 * inference from a generic queue, no cancellation of the predecessor.
 */
export async function openListResourceBlocksRun(action:ReviewedGitHubAction,runId:number,token:string,http:Http):
 Promise<boolean>{
 const members=await group(action,token,http);
 if(members==='unknown'||members==='present')return false;
 const own=members.filter(m=>m.run_id===runId&&m.status==='pending'&&m.job_id!==undefined);
 if(own.length!==1)return false;
 const job=own[0]!.job_id!;
 if(members.some(m=>m.run_id!==runId&&m.status==='in_progress'))return true;
 if(!members.some(m=>m.run_id!==runId))return false;
 const ahead=await group(action,token,http,job);
 if(ahead==='unknown'||ahead==='present'||ahead.length<2)return false;
 const last=ahead[ahead.length-1]!;
 return last.run_id===runId&&last.job_id===job&&last.status==='pending'&&
  ahead.slice(0,-1).some(m=>m.run_id!==runId);
}

// A day of native admission wait allows several maximum-length jobs without
// promising that all 100 pending jobs will execute. Claim starts a separate
// business execution budget, bounded by the pinned YAML job timeout + grace.
export const OPENLIST_TASK_QUEUE_MS=24*60*60_000;
export const OPENLIST_TASK_QUEUE_POLL_MS=5*60_000;
export const OPENLIST_TASK_EXECUTION_POLL_MS=2*60_000;
export const OPENLIST_TASK_TERMINAL_GRACE_MS=15*60_000;
export function openListTaskExecutionBudget(action:ReviewedGitHubAction):number|null{
 if(action.type!=='task')return null;
 switch(action.workflowPath){
  case '.github/workflows/cloud-download.yml':
  case '.github/workflows/cloud-transfer.yml':return 330*60_000+OPENLIST_TASK_TERMINAL_GRACE_MS;
  default:return null;
 }
}
