import test from 'node:test';
import assert from 'node:assert/strict';
import {validateExecutorRepository,verifyWorkflowGitHubExecutor,verifyWorkflowGitHubDispatchPermission} from './workflow-github-executor.mjs';

const valid = 'different-owner/private-actions';
const meta = {full_name:valid,id:1800090011,default_branch:'main'};
const ci = {id:391234567,path:'.github/workflows/ci.yml',state:'active'};
function httpMock(options={}) {
  const seen=[];
  const http=async(request)=>{
    seen.push(request);
    const url=new URL(request.url);
    const path=url.pathname;
    let key='meta', data=options.meta??meta;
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
    await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',http),undefined,
      'expected rejection for '+JSON.stringify(change));
  }
});

test('missing token, redirects, denial, network errors, and invalid API bodies fail closed',async()=>{
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,''),
    /TOKEN/);
  for(const status of [301,302,401,403,404,429,500]) {
    const {http}=httpMock({metaStatus:status});
    await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',http),
      new RegExp('endpoint=repository_metadata; category='+
        (status===401?'permission_denied':
         [408,425,429].includes(status)||status>=500?'temporarily_unavailable':'http_status')+
        '; status='+status));
  }
  const {http:ciDenied}=httpMock({ciStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',ciDenied),
    /endpoint=ci_workflow_metadata; category=http_status; status=403/);
  const {http:repositoryNetwork}=httpMock({metaNetworkError:true});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',repositoryNetwork),
    error=>{
      assert.match(error.message,/endpoint=repository_metadata; category=network_error/);
      assert.doesNotMatch(error.message,/sensitive-token|private transport detail|different-owner/);
      return true;
    });
  const {http:contentsDenied}=httpMock({contentsStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',contentsDenied),
    /endpoint=ci_workflow_contents; category=http_status; status=403/);
  const {http:runsDenied}=httpMock({runsStatus:403});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'sensitive-token',runsDenied),
    /endpoint=workflow_run_list; category=http_status; status=403/);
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

test('403 rate-limit evidence is temporary, while an unclassified 403 stays ambiguous',async()=>{
  for(const headers of [
    {'x-ratelimit-remaining':'0'},
    {'retry-after':'30'},
  ]){
    const http=async()=>new Response(JSON.stringify({message:'Forbidden'}),{status:403,headers});
    await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',http),
      /endpoint=repository_metadata; category=temporarily_unavailable; status=403/);
  }
  const http=async()=>new Response(JSON.stringify({message:'Forbidden'}),{status:403,
    headers:{'x-ratelimit-remaining':'12'}});
  await assert.rejects(verifyWorkflowGitHubExecutor(valid,'token',http),
    /endpoint=repository_metadata; category=http_status; status=403/);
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


test('explicit dispatch permission probe verifies task rejection without relying on runner setup steps',async()=>{
  const repository='different-owner/private-actions';
  const source=`name: Verify Workflow Action
on:
  workflow_dispatch:
jobs:
  verify:
    steps:
      - name: Claim approved physical Run before any task work
        run: |
          if (
              os.environ.get("CAPABILITY_ID") != "github.action"
          ):
              sys.exit("Action claim configuration or server-owned identity invalid")
          endpoint = os.environ.get("ACTIONS_ID_TOKEN_REQUEST_URL", "")
`;
  const requests=[];
  let firstStatusRead=true;
  let dispatchRejection=false;
  let groupsDenied=false;
  let laterConclusion='skipped';
  let extraSteps=[];
  let duplicateKnownStep=false;
  const http=async request=>{
    const url=new URL(request.url);
    requests.push(request);
    let body,status=200;
    if(url.pathname.endsWith('/actions/workflows/verify-action.yml'))
      body={id:998877,path:'.github/workflows/verify-action.yml',state:'active'};
    else if(url.pathname.endsWith('/contents/.github/workflows/verify-action.yml'))
      body={type:'file',path:'.github/workflows/verify-action.yml',encoding:'base64',
        content:Buffer.from(source).toString('base64')};
    else if(url.pathname.endsWith('/actions/concurrency_groups')) {
      if(groupsDenied)return Response.json({message:'Forbidden'},
        {status:403});
      body={total_count:0,concurrency_groups:[]};
    }
    else if(url.pathname.endsWith('/dispatches')) {
      if(dispatchRejection)return Response.json({message:'Actions has been disabled for this repository',errors:['private-token']},
        {status:422,headers:{'x-github-request-id':'AB12:CD34:EF56:1234'}});
      body={workflow_run_id:44112233,run_url:'https://api.github.com/run/44112233'};
    }
    else if(url.pathname.endsWith('/actions/runs/44112233')&&
        !url.pathname.endsWith('/jobs')) {
      if(firstStatusRead){firstStatusRead=false;status=404;body={message:'Not Found'};}
      else body={id:44112233,status:'completed',conclusion:'failure'};
    } else if(url.pathname.endsWith('/actions/runs/44112233/jobs')) {
      const steps=[
        {name:'Set up job',status:'completed',conclusion:'success'},
        {name:'Claim approved physical Run before any task work',status:'completed',conclusion:'failure'},
        {name:'Hold bounded Task after signed Claim',status:'completed',conclusion:laterConclusion},
        {name:'Execute bounded verification Task',status:'completed',conclusion:'skipped'},
        {name:'Submit small signed Task result after successful work',status:'completed',conclusion:'skipped'},
        ...extraSteps,
        {name:'Complete job',status:'completed',conclusion:'success'},
      ];
      if(duplicateKnownStep)steps.push({name:'Hold bounded Task after signed Claim',
        status:'completed',conclusion:'success'});
      body={jobs:[{id:5566,status:'completed',conclusion:'failure',steps}]};
    }
    else throw Error('unexpected request '+url.pathname);
    return new Response(JSON.stringify(body),{status});
  };
  const pauses=[];
  const result=await verifyWorkflowGitHubDispatchPermission(repository,'token',http,
    async ms=>pauses.push(ms));
  assert.deepEqual(result,{workflowRunId:44112233,
    result:'dispatch_and_status_permissions_verified',businessAttempt:'not_claimed'});
  const dispatch=requests.find(request=>new URL(request.url).pathname.endsWith('/dispatches'));
  assert.equal(dispatch.method,'POST');
  const body=JSON.parse(await dispatch.clone().text());
  assert.equal(body.return_run_details,true);
  assert.equal(body.ref,'main');
  assert.equal(body.inputs.attempt_id,'00000000-0000-4000-8000-000000000001');
  assert.equal(body.inputs.capability_id,'permission-probe-invalid');
  assert.ok(requests.every(request=>request.headers.get('authorization')==='Bearer token'));
  assert.equal(requests.filter(request=>new URL(request.url).pathname.endsWith('/dispatches')).length,1);
  assert.deepEqual(pauses,[1000]);
  const groupsCall=requests.find(request=>
    new URL(request.url).pathname.endsWith('/actions/concurrency_groups'));
  assert.ok(groupsCall,'the real PAT must read native concurrency groups');
  assert.equal(new URL(groupsCall.url).searchParams.get('per_page'),'1');
  groupsDenied=true;
  const previousDispatches=requests.filter(request=>
    new URL(request.url).pathname.endsWith('/dispatches')).length;
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),
    /endpoint=concurrency_group_list; category=http_status; status=403/);
  assert.equal(requests.filter(request=>
    new URL(request.url).pathname.endsWith('/dispatches')).length,
    previousDispatches,'failed read permission never dispatches the probe');
  groupsDenied=false;
  dispatchRejection=true;
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),error=>{
    assert.match(error.message,/status=422; reason=actions_disabled_repository; request_id=AB12:CD34:EF56:1234/);
    assert.doesNotMatch(error.message,/private-token/);
    return true;
  });
  dispatchRejection=false;
  firstStatusRead=true;
  laterConclusion='success';
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),
    /exceeded the pre-claim rejection boundary/);
  firstStatusRead=true;
  laterConclusion='skipped';
  extraSteps=[{name:'Unexpected business step',status:'completed',conclusion:'success'}];
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),
    /exceeded the pre-claim rejection boundary/);
  firstStatusRead=true;
  extraSteps=[];
  duplicateKnownStep=true;
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),
    /exceeded the pre-claim rejection boundary/);
});

test('dispatch permission probe refuses changed sentinel before creating a Run',async()=>{
  const repository='different-owner/private-actions';
  const source='on:\\n  workflow_dispatch:\\njobs:\\n  verify:\\n    steps:\\n      - run: echo not the verified sentinel\\n';
  const http=async request=>{
    const url=new URL(request.url);
    if(url.pathname.endsWith('/actions/workflows/verify-action.yml'))
      return new Response(JSON.stringify({id:998877,path:'.github/workflows/verify-action.yml',state:'active'}));
    if(url.pathname.endsWith('/contents/.github/workflows/verify-action.yml'))
      return new Response(JSON.stringify({type:'file',path:'.github/workflows/verify-action.yml',
        encoding:'base64',content:Buffer.from(source).toString('base64')}));
    throw Error('dispatch must not occur before safe source validation');
  };
  await assert.rejects(verifyWorkflowGitHubDispatchPermission(repository,'token',http),
    /no longer rejects before OIDC/);
});

test('public release identity proof uses only reviewed immutable repository and CI metadata',async()=>{
 const {verifyPublicWorkflowGitHubExecutor}=await import('./workflow-github-executor.mjs');
 const identity={repository:valid,repositoryId:meta.id,ciWorkflowId:ci.id};
 const {http,seen}=httpMock({meta:{...meta,private:false}});
 assert.deepEqual(await verifyPublicWorkflowGitHubExecutor(identity,http),identity);
 assert.equal(seen.length,2);
 assert.ok(seen.every(r=>r.method==='GET'&&!r.headers.has('authorization')));
 for(const change of [{meta:{...meta,private:true}},{meta:{...meta,private:false,id:2}},
   {meta:{...meta,private:false},ci:{...ci,id:2}},{metaStatus:403}]){
   await assert.rejects(verifyPublicWorkflowGitHubExecutor(identity,httpMock(change).http));
 }
});
