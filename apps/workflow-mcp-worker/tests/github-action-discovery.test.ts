import test from 'node:test';
import assert from 'node:assert/strict';
import { discoverGitHubActions } from '../src/github-action-discovery.ts';

const sha = 'a'.repeat(40);
const yaml = `name: Short Linux build
on:
  workflow_dispatch:
    inputs:
      attempt_id:
        type: string
        required: true
      dispatch_id:
        type: string
        required: true
      capability_id:
        type: string
        required: true
      duration_minutes:
        type: number
        default: 5
env:
  WORKFLOW_ACTION_TYPE: session
jobs:
  test:
    runs-on: ubuntu-latest
    timeout-minutes: 360
    steps:
      - run: echo test
`;
const grant = { repository: 'lirtual/github-actions', repositoryId: 123, commitSha: sha, token: 'test-token' };
function server(paths: string[], wrongIdentity = false) {
  return async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    paths.push(url.pathname + url.search);
    assert.equal(url.host, 'api.github.com');
    assert.equal(req.redirect, 'manual');
    if (url.pathname.endsWith('/commits/' + sha)) {
      assert.equal(req.headers.get('accept'),'application/vnd.github.sha');
      return new Response(sha);
    }
    if (url.pathname.endsWith('/actions/workflows'))
      return Response.json({ workflows: [{ id: 5, path: '.github/workflows/linux.yml',state:'active' }, { id: 7, path: '.github/workflows/ci.yml',state:'active' }] });
    if (url.pathname.endsWith('/linux.yml'))
      return Response.json({ path: '.github/workflows/linux.yml', encoding: 'base64', content: btoa(yaml) });
    if (url.pathname.endsWith('/ci.yml'))
      return Response.json({ path: '.github/workflows/ci.yml', encoding: 'base64', content: btoa('name: CI\non: push\njobs: {}') });
    return Response.json({ id: wrongIdentity ? 456 : 123, full_name: grant.repository });
  };
}
test('discovers native Action at approved commit and skips regular CI', async () => {
  const paths: string[] = [];
  const actions = await discoverGitHubActions(grant, server(paths));
  assert.equal(actions.length, 1);
  assert.equal(actions[0].contract.type, 'session');
  assert.equal(actions[0].commitSha, sha);
  assert(paths.some(x => x.endsWith('?ref=' + sha)));
});
test('rejects unapproved repository identity before reading workflow definitions', async () => {
  const paths: string[] = [];
  await assert.rejects(discoverGitHubActions(grant, server(paths, true)), /repository_mismatch/);
  assert.equal(paths.length, 1);
});
test('rejects bad grant without outbound traffic', async () => {
  const paths: string[] = [];
  await assert.rejects(discoverGitHubActions({ ...grant, repository: 'invalid/repo/extra' }, server(paths)), /invalid_grant/);
  assert.equal(paths.length, 0);
});

test('authorized repository discovers a fresh default-branch revision without updating Worker config',async()=>{
  const paths:string[]=[];
  const newest='c'.repeat(40);
  const identity={repository:grant.repository,repositoryId:grant.repositoryId,token:grant.token};
  const http=async(req:Request):Promise<Response>=>{
    const url=new URL(req.url);
    paths.push(url.pathname+url.search);
    if(url.pathname.endsWith('/commits/main')){
      // The real GitHub JSON commit response for actions#a661696 was 320605 bytes.
      if(req.headers.get('accept')!=='application/vnd.github.sha')
        return Response.json({sha:newest,files:[{patch:'x'.repeat(320605)}]});
      return new Response(newest);
    }
    if(url.pathname.endsWith('/actions/workflows'))
      return Response.json({workflows:[{id:5,path:'.github/workflows/linux.yml',state:'active'}]});
    if(url.pathname.endsWith('/linux.yml'))return Response.json({
      path:'.github/workflows/linux.yml',encoding:'base64',content:btoa(yaml),
    });
    return Response.json({id:123,full_name:identity.repository,default_branch:'main'});
  };
  const actions=await discoverGitHubActions(identity,http);
  assert.equal(actions.length,1);
  assert.equal(actions[0].commitSha,newest);
  assert(paths.some(p=>p.endsWith('?ref='+newest)));
  assert(!paths.some(p=>p.includes(sha)));
});

test('disabled GitHub workflow is excluded even if its YAML still parses',async()=>{
 const paths:string[]=[];
 const normal=server(paths);
 const http=async(req:Request):Promise<Response>=>{
   if(new URL(req.url).pathname.endsWith('/actions/workflows'))
     return Response.json({workflows:[{id:5,path:'.github/workflows/linux.yml',
       state:'disabled_manually'}]});
   return normal(req);
 };
 const found=await discoverGitHubActions(grant,http);
 assert.deepEqual(found,[]);
 assert.equal(paths.some(p=>p.includes('/contents/')),false);
});

test('pinned recheck reads one workflow and does not list the repository', async () => {
  const paths: string[] = [];
  const http = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    paths.push(url.pathname + url.search);
    if (url.pathname.endsWith('/commits/' + sha)) {
      assert.equal(req.headers.get('accept'),'application/vnd.github.sha');
      return new Response(sha);
    }
    if (url.pathname.endsWith('/actions/workflows/5'))
      return Response.json({ id: 5, path: '.github/workflows/linux.yml', state: 'active' });
    if (url.pathname.endsWith('/linux.yml'))
      return Response.json({ path: '.github/workflows/linux.yml', encoding: 'base64', content: btoa(yaml) });
    if (url.pathname.includes('/actions/workflows'))
      return Response.json({ workflows: [] });
    return Response.json({ id: 123, full_name: grant.repository });
  };
  const actions = await discoverGitHubActions({
    ...grant, workflowId: 5, workflowPath: '.github/workflows/linux.yml',
  }, http);
  assert.equal(actions.length, 1);
  assert.equal(actions[0].workflowId, 5);
  assert.equal(paths.some(p => p.includes('/actions/workflows?')), false);
  assert.equal(paths.filter(p => p.includes('/contents/')).length, 1);
});

test('a partial workflow pin is rejected before any request', async () => {
  const paths: string[] = [];
  await assert.rejects(
    discoverGitHubActions({ ...grant, workflowId: 5 }, async () => {
      paths.push('called');
      return Response.json({});
    }),
    /invalid_grant/,
  );
  assert.equal(paths.length, 0);
});

test('pinned recheck returns nothing when the workflow is no longer active', async () => {
  const paths: string[] = [];
  const http = async (req: Request): Promise<Response> => {
    const url = new URL(req.url);
    paths.push(url.pathname + url.search);
    if (url.pathname.endsWith('/commits/' + sha)) {
      assert.equal(req.headers.get('accept'),'application/vnd.github.sha');
      return new Response(sha);
    }
    if (url.pathname.endsWith('/actions/workflows/5'))
      return Response.json({ id: 5, path: '.github/workflows/linux.yml', state: 'disabled_manually' });
    return Response.json({ id: 123, full_name: grant.repository });
  };
  const actions = await discoverGitHubActions({
    ...grant, workflowId: 5, workflowPath: '.github/workflows/linux.yml',
  }, http);
  assert.deepEqual(actions, []);
  assert.equal(paths.some(p => p.includes('/contents/')), false);
});

test('retired GitHub encrypted-locator Task declaration cannot be discovered',async()=>{
 const {parseGitHubAction}=await import('../src/github-action-contract.ts');
 const extra=`name: Arbitrary selected-file action
on:
  workflow_dispatch:
    inputs:
      attempt_id:
        type: string
        required: true
      dispatch_id:
        type: string
        required: true
      capability_id:
        type: string
        required: true
      drop_part_0:
        type: string
        required: true
      drop_part_1:
        type: string
        default: ''
      drop_part_2:
        type: string
        default: ''
env:
  WORKFLOW_ACTION_TYPE: task
  WORKFLOW_ACTION_OUTPUT_KIND: none
  WORKFLOW_ACTION_SELECTED_FILE: '{"delivery":"github_encrypted_locator_v1","extensions":[".html",".zip"],"max_bytes":10485760,"input_slots":["drop_part_0","drop_part_1","drop_part_2"],"consent":"cloudflare_terms_v1","receipt":"owner_claim_v1"}'
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: echo safe
`;
 assert.throws(()=>parseGitHubAction(extra),/retired_selected_file/);
});

test('SHA-only discovery rejects malformed, mismatched and oversized revisions before reading YAML', async () => {
  for (const [body, error] of [
    [JSON.stringify({sha}), /revision_mismatch/],
    ['b'.repeat(40), /revision_mismatch/],
    ['x'.repeat(129), /oversized_response/],
  ] as const) {
    const paths: string[] = [];
    await assert.rejects(discoverGitHubActions(grant, async req => {
      const path = new URL(req.url).pathname;
      paths.push(path);
      if (path.endsWith('/commits/'+sha)) return new Response(body);
      return Response.json({id:123,full_name:grant.repository});
    }), error);
    assert.equal(paths.length,2);
  }
});
