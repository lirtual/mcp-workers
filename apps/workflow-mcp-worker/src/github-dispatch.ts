/** Shared GitHub Action dispatch outcomes and signed physical job identity predicates. */
type RejectionReason='integration_scope'|'rate_limit'|'workflow_trigger'|'policy'|'actions_disabled_repository'|'actions_disabled_user'|'unknown';
type RejectionEvidence={reason:RejectionReason;request_id?:string};
export type DispatchOutcome=
  | {status:'confirmed';runId:number;runAttempt:1}
  | {status:'rejected';httpStatus:400|401|403|404|422;
      error_code?:string}&RejectionEvidence
  | {status:'dispatch_unknown'};

/** Diagnostic only: a missing or slow error body cannot turn a definite HTTP rejection into Unknown. */
export async function readGitHubRejectionEvidence(response:Response):Promise<RejectionEvidence>{
 const id=response.headers.get('x-github-request-id');
 const evidence:RejectionEvidence={reason:'unknown',
  ...(id&&/^[0-9a-f]{1,16}(?::[0-9a-f]{1,16}){2,5}$/i.test(id)?{request_id:id}:{})};
 if(response.status===403&&(response.headers.get('x-ratelimit-remaining')==='0'||
    response.headers.has('retry-after'))){evidence.reason='rate_limit';return evidence;}
 if(![403,422].includes(response.status)||!response.body||response.body.locked)return evidence;
 const reader=response.body.getReader(),decoder=new TextDecoder();
 let timer:ReturnType<typeof setTimeout>|undefined;
 try{
  const body=await Promise.race([(async()=>{
   let size=0,text='';
   for(;;){
    const {done,value}=await reader.read();
    if(done)return text+decoder.decode();
    size+=value.byteLength;
    if(size>16384)return '';
    text+=decoder.decode(value,{stream:true});
   }
  })(),new Promise<string>(resolve=>{timer=setTimeout(()=>resolve(''),1000);})]);
  const message=(JSON.parse(body) as {message?:unknown})?.message;
  // Only exact, known upstream messages may become public diagnostic codes.
  const normalized=typeof message==='string'?message.replace(/\.$/,''):'';
  if(response.status===422){
   if(normalized==='Actions has been disabled for this repository')evidence.reason='actions_disabled_repository';
   else if(normalized==='Actions has been disabled for this user')evidence.reason='actions_disabled_user';
   else if(normalized==="Workflow does not have 'workflow_dispatch' trigger")evidence.reason='workflow_trigger';
  }else if(normalized==='Resource not accessible by integration'||
           normalized==='Resource not accessible by personal access token')evidence.reason='integration_scope';
 }catch{/* Missing or unrecognized diagnostic content is not a new cause. */}
 finally{if(timer!==undefined)clearTimeout(timer);void reader.cancel().catch(()=>{});}
 return evidence;
}

export type ConfirmedCandidate={
  repository:string;
  workflowRef:string;
  ref:string;
  runId:number;
  runAttempt:number;
};
export type VerifiedGitHubClaims={
  repository?:unknown;
  workflow_ref?:unknown;
  ref?:unknown;
  run_id?:unknown;
  run_attempt?:unknown;
  event_name?:unknown;
};

/** Compare cryptographically verified OIDC claims with the persisted Job identity. */
export function matchCandidateIdentity(
  verified:VerifiedGitHubClaims,expected:ConfirmedCandidate,
):boolean{
  return typeof verified.repository==='string' &&
    verified.repository===expected.repository &&
    verified.workflow_ref===expected.workflowRef &&
    verified.ref===expected.ref &&
    verified.event_name==='workflow_dispatch' &&
    verified.run_id===String(expected.runId) &&
    verified.run_attempt===String(expected.runAttempt) &&
    Number.isSafeInteger(expected.runId) && expected.runId>0 &&
    Number.isSafeInteger(expected.runAttempt) && expected.runAttempt>0;
}

/** Only a signed, exact reviewed SHA and physical GitHub Job can own an Action. */
export function matchPinnedActionRunIdentity(
  verified: VerifiedGitHubClaims & {repository_id?:unknown;sha?:unknown;job_workflow_sha?:unknown},
  expected: ConfirmedCandidate & {repositoryId:string;commitSha:string},
): boolean {
  return /^[a-f0-9]{40}$/i.test(expected.commitSha) &&
    /^\d+$/.test(expected.repositoryId) &&
    verified.repository_id===expected.repositoryId &&
    verified.sha===expected.commitSha &&
    matchCandidateIdentity(verified,expected);
}
