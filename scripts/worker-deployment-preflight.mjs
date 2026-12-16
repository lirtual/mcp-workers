import {execFileSync} from 'node:child_process';

const ACCOUNT_ID=/^[0-9a-f]{32}$/;
const SOURCE_SHA=/^[a-f0-9]{40}$/;

async function requestJson(transport,url,headers,reject){
 let response;
 try{
  response=await transport(new Request(url,{
   method:'GET',redirect:'manual',signal:AbortSignal.timeout(12000),headers,
  }));
 }catch{reject('read_unavailable')}
 if(response.status!==200||response.redirected||response.headers.has('location'))
  reject('read_unavailable');
 try{
  const body=await response.json();
  if(body?.success!==true)reject('read_unavailable');
  return body;
 }catch{reject('read_unavailable')}
}

function apiContext(env,scriptName,errorPrefix){
 const reject=reason=>{throw new Error(errorPrefix+'_'+reason)};
 const account=env.CLOUDFLARE_ACCOUNT_ID,token=env.CLOUDFLARE_API_TOKEN;
 if(!ACCOUNT_ID.test(account??'')||typeof token!=='string'||!token.trim()||
  !/^[a-z0-9-]+$/.test(scriptName))reject('auth_unavailable');
 return {reject,base:'https://api.cloudflare.com/client/v4/accounts/'+account+
  '/workers/scripts/'+scriptName,headers:{authorization:'Bearer '+token,accept:'application/json'}};
}

export async function readWorkerScriptSettings(
 env,scriptName,transport=fetch,errorPrefix='worker_deployment',
){
 const {reject,base,headers}=apiContext(env,scriptName,errorPrefix);
 const body=await requestJson(transport,base+'/settings',headers,reject);
 if(!body.result||typeof body.result!=='object')reject('settings_unverifiable');
 return body.result;
}

export async function readActiveWorkerVersion(
 env,scriptName,transport=fetch,errorPrefix='worker_deployment',
){
 const {reject,base,headers}=apiContext(env,scriptName,errorPrefix);
 const deployments=await requestJson(transport,base+'/deployments?per_page=1',headers,reject);
 const active=deployments.result?.deployments;
 if(!Array.isArray(active)||active.length!==1)reject('deployment_unverifiable');
 const versions=active[0]?.versions;
 if(!Array.isArray(versions)||versions.length!==1||
  versions[0]?.percentage!==100||
  typeof versions[0]?.version_id!=='string'||!versions[0].version_id)
  reject('deployment_not_fully_active');
 const versionBody=await requestJson(transport,
  base+'/versions/'+encodeURIComponent(versions[0].version_id),headers,reject);
 const version=versionBody.result;
 const sha=version?.annotations?.['workers/tag'];
 if(typeof sha!=='string'||!SOURCE_SHA.test(sha))reject('source_unverifiable');
 return {sha,version};
}

/**
 * Compare deployed source identity with the trusted, CI-checked checkout.
 * This is provenance, not an attempt to infer behavior from source spelling.
 * The selected Worker release and normal behavioral CI remain the evidence
 * for the code; live positive/negative access checks remain required.
 * Unrelated applications and documentation do not require redeployment.
 */
export function compareDeployedWorkerSource(sha,worker,cwd=process.cwd()){
 if(typeof sha!=='string'||!SOURCE_SHA.test(sha)||
  !['workflow-mcp-worker','configuration-worker'].includes(worker))return 'untrusted';
 const git=args=>execFileSync('git',args,{cwd,stdio:'ignore'});
 try{git(['merge-base','--is-ancestor',sha,'HEAD']);}catch{return 'untrusted';}
 const root='apps/'+worker;
 const paths=[root+'/src',root+'/package.json',root+'/wrangler.jsonc',
  'packages/portal-auth/src','packages/portal-auth/package.json',
  'packages/ui/src','packages/ui/package.json'];
 if(worker==='workflow-mcp-worker')paths.push('apps/configuration-worker/src/contract.ts');
 try{git(['diff','--quiet',sha,'HEAD','--',...paths]);}
 catch{return 'different';}
 return 'matches';
}
