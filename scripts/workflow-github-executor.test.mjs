import test from 'node:test';
import assert from 'node:assert/strict';
import {validateExecutorRepository,parseVerifiedExecutorIdentity,verifyPublicWorkflowGitHubExecutor} from './workflow-github-executor.mjs';

const valid='owner/public-actions';
const identity={repository:valid,repositoryId:1800090011,ciWorkflowId:391234567};
const meta={full_name:valid,id:identity.repositoryId,default_branch:'main',private:false};
const ci={id:identity.ciWorkflowId,path:'.github/workflows/ci.yml',state:'active'};
function httpMock(options={}){
 const seen=[];
 const http=async request=>{
  seen.push(request);
  const path=new URL(request.url).pathname;
  const key=path==='/repos/'+valid?'meta':path==='/repos/'+valid+'/actions/workflows/ci.yml'?'ci':null;
  assert.ok(key,'unexpected endpoint');
  if(options[key+'NetworkError'])throw Error('private transport detail');
  return Response.json(options[key]??(key==='meta'?meta:ci),{status:options[key+'Status']??200,headers:options.headers});
 };
 return {http,seen};
}
test('executor configuration requires a single literal owner/repo and exact immutable IDs',()=>{
 for(const bad of [undefined,'','x','x/y/z',' x/y','x/y ','x/.repo','../r','x/y?z=1','https://github.com/x/y'])
  assert.throws(()=>validateExecutorRepository(bad),/WORKFLOW_GITHUB_ACTION_REPOSITORY/);
 assert.deepEqual(parseVerifiedExecutorIdentity(JSON.stringify(identity)),identity);
 for(const bad of [{...identity,repositoryId:0},{...identity,ciWorkflowId:1.5},{...identity,extra:true},'invalid'])
  assert.throws(()=>parseVerifiedExecutorIdentity(bad));
});
test('public release proof uses only immutable repository and CI metadata',async()=>{
 const {http,seen}=httpMock();
 assert.deepEqual(await verifyPublicWorkflowGitHubExecutor(identity,http),identity);
 assert.deepEqual(seen.map(r=>new URL(r.url).pathname),['/repos/'+valid,'/repos/'+valid+'/actions/workflows/ci.yml']);
 assert.ok(seen.every(r=>r.method==='GET'&&r.redirect==='manual'&&!r.headers.has('authorization')));
 for(const change of [
   {meta:{...meta,private:true}},{meta:{...meta,id:2}},{meta:{...meta,full_name:'other/repo'}},
   {meta:{...meta,default_branch:'develop'}},{ci:{...ci,id:2}},{ci:{...ci,state:'disabled_manually'}},
   {ci:{...ci,path:'.github/workflows/other.yml'}}
 ]) await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,httpMock(change).http),/identity mismatch/);
});
test('public metadata proof rejects redirects, invalid bodies, and unavailable endpoints',async()=>{
 for(const status of [301,302,401,403,404,429,500]){
  await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,httpMock({metaStatus:status}).http),
   new RegExp('endpoint=repository_metadata; category=.+; status='+status));
 }
 for(const key of ['meta','ci']){
  await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,httpMock({[key+'NetworkError']:true}).http),e=>{
   assert.match(e.message,/category=network_error/);assert.doesNotMatch(e.message,/private transport detail/);return true;
  });
 }
 await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,async()=>new Response('not-json')),/response invalid/);
 await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,async()=>new Response('x'.repeat(70_000))),/response invalid/);
 for(const headers of [{'x-ratelimit-remaining':'0'},{'retry-after':'30'}])
  await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,httpMock({metaStatus:403,headers}).http),/temporarily_unavailable/);
});
test('protected release preserves a separate environment-free Repository source capture',async()=>{
  const {readFileSync}=await import('node:fs');
  const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
  const release=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
  const validation=readFileSync(new URL('./manual-worker-release.mjs',import.meta.url),'utf8');
  assert.match(ci,/canonical_workflow_executor_repository:/);
  assert.match(ci,/validate-source "\$SOURCE_REPOSITORY"/);
  assert.ok(release.includes('CANONICAL_WORKFLOW_EXECUTOR_REPOSITORY: '+String.fromCharCode(36)+'{{ needs.checks.outputs.canonical_workflow_executor_repository }}'));
  assert.match(validation,/verifyPublicWorkflowGitHubExecutor\(identity\)/);
  assert.doesNotMatch(release,/verify-executor-permissions|secrets.WORKFLOW_GITHUB_DISPATCH_TOKEN|inputs.operation/);
  assert.doesNotMatch(validation,/verifyWorkflowGitHubDispatchPermission/);

});
