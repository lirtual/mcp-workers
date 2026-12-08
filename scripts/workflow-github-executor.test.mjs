import test from 'node:test';
import assert from 'node:assert/strict';
import {validateExecutorRepository,verifyWorkflowGitHubExecutor} from './workflow-github-executor.mjs';

const valid = 'different-owner/private-actions';
const meta = {full_name:valid,id:1800090011,default_branch:'main'};
const ci = {id:391234567,path:'.github/workflows/ci.yml',state:'active'};
function httpMock(options={}) {
  const seen=[];
  const http=async(request)=>{
    seen.push(request);
    const url=new URL(request.url);
    const path=url.pathname;
    let key='meta', data=meta;
    if(path.endsWith('/actions/workflows/ci.yml')) {key='ci';data=options.ci??ci;}
    else if(path.endsWith('/contents/.github/workflows/ci.yml')) {
      key='contents';data=options.contents??{type:'file',path:'.github/workflows/ci.yml',sha:'a'.repeat(40)};
    } else if(path.endsWith('/actions/runs')) {
      key='runs';data=options.runs??{total_count:1,workflow_runs:[{id:777,status:'completed',conclusion:'success'}]};
    } else if(path.endsWith('/actions/runs/777')) {
      key='run';data=options.run??{id:777,status:'completed',conclusion:'success'};
    }
    if(options[key+'NetworkError'])throw Error('private transport detail');
    const status=options[key+'Status']??options.status??200;
    return new Response(JSON.stringify(data),{status});
  };
  return {http,seen};
}

test('one arbitrary authorized owner/repo resolves immutable name, ID and active CI ID',async()=>{
  const {http,seen}=httpMock();
  const resolved=await verifyWorkflowGitHubExecutor(valid,'token',http);
  assert.deepEqual({...resolved},{repository:valid,repositoryId:meta.id,ciWorkflowId:ci.id});
  assert.deepEqual(seen.map(x=>new URL(x.url).pathname),[
    '/repos/'+valid,'/repos/'+valid+'/actions/workflows/ci.yml',
    '/repos/'+valid+'/contents/.github/workflows/ci.yml',
    '/repos/'+valid+'/actions/runs','/repos/'+valid+'/actions/runs/777']);
  assert.ok(seen.every(x=>x.redirect==='manual'&&x.headers.get('authorization')==='Bearer token'));
});

test('executor configuration requires a single literal owner/repo',()=>{
  for(const bad of [undefined,'','x','x/y/z',' x/y','x/y ','["x/y"]',
    'x/../y','../r','x/.repo','a/b\nextra','https://github.com/x/y','a/b?z=1']) {
    assert.throws(()=>validateExecutorRepository(bad),/WORKFLOW_GITHUB_ACTION_REPOSITORY/);
  }
  assert.equal(validateExecutorRepository(valid),valid);
});

test('repository renames, transfers, wrong defaults, and inactive or wrong CI fail before dispatch',async()=>{
  for(const change of [
    {meta:{...meta,full_name:'other/private-actions'}},
    {meta:{...meta,id:1234.5}},
    {meta:{...meta,id:0}},
    {meta:{...meta,default_branch:'develop'}},
    {ci:{...ci,path:'.github/workflows/other.yml'}},
    {ci:{...ci,id:0}},
    {ci:{...ci,state:'disabled_manually'}},
    {contents:{type:'dir',path:'.github/workflows/ci.yml'}},
    {runs:{total_count:1,workflow_runs:[{id:0,status:'completed'}]}},
    {run:{id:778,status:'completed'}},
    {run:{id:777,status:'mystery'}},
  ]) {
    const {http}=httpMock(change);
    await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',http),
      /mismatch/);
  }
});

test('missing token, redirects, denial, network errors, and invalid API bodies fail closed',async()=>{
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,''),
    /TOKEN/);
  for(const status of [301,302,401,403,404,429,500]) {
    const {http}=httpMock({metaStatus:status});
    await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',http),
      new RegExp('endpoint=repository_metadata; category='+
        ([401,403].includes(status)?'permission_denied':
         [408,425,429].includes(status)||status>=500?'temporarily_unavailable':'http_status')+
        '; status='+status));
  }
  const {http:ciDenied}=httpMock({ciStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',ciDenied),
    /endpoint=ci_workflow_metadata; category=permission_denied; status=403/);
  const {http:repositoryNetwork}=httpMock({metaNetworkError:true});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',repositoryNetwork),
    error=>{
      assert.match(error.message,/endpoint=repository_metadata; category=network_error/);
      assert.doesNotMatch(error.message,/sensitive-token|private transport detail|different-owner/);
      return true;
    });
  const {http:contentsDenied}=httpMock({contentsStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',contentsDenied),
    /endpoint=ci_workflow_contents; category=permission_denied; status=403/);
  const {http:runsDenied}=httpMock({runsStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',runsDenied),
    /endpoint=workflow_run_list; category=permission_denied; status=403/);
  const {http:rateLimited}=httpMock({runsStatus:429});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',rateLimited),
    /endpoint=workflow_run_list; category=temporarily_unavailable; status=429/);
  const {http:ciNetwork}=httpMock({ciNetworkError:true});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',ciNetwork),
    error=>{
      assert.match(error.message,/endpoint=ci_workflow_metadata; category=network_error/);
      assert.doesNotMatch(error.message,/sensitive-token|private transport detail|different-owner/);
      return true;
    });
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',
    async()=>new Response('not-json')),/response invalid/);
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',
    async()=>new Response('x'.repeat(70_000))),/response invalid/);
});


test('protected release preserves a separate environment-free Repository source capture',async()=>{
  const {readFileSync}=await import('node:fs');
  const ci=readFileSync(new URL('../.github/workflows/ci.yml',import.meta.url),'utf8');
  const release=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
  const validation=readFileSync(new URL('./manual-worker-release.mjs',import.meta.url),'utf8');
  assert.match(ci,/canonical_workflow_executor_repository:/);
  assert.match(ci,/validate-source "\$SOURCE_REPOSITORY"/);
  assert.match(release,/CANONICAL_WORKFLOW_EXECUTOR_REPOSITORY: \$\{\{ inputs\.operation == 'sync' && vars\.WORKFLOW_GITHUB_ACTION_REPOSITORY \|\| needs\.checks\.outputs\.canonical_workflow_executor_repository \}\}/);
  assert.match(validation,/CANONICAL_WORKFLOW_EXECUTOR_REPOSITORY ===/);
});
