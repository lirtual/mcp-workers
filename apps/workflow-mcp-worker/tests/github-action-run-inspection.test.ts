import test from 'node:test';
import assert from 'node:assert/strict';
import { inspectGitHubActionRun } from '../src/github-action-run-inspection.ts';
import type { ReviewedGitHubAction } from '../src/github-action-review.ts';
const action:ReviewedGitHubAction={repository:'lirtual/github-actions',repositoryId:123,workflowId:3,workflowPath:'.github/workflows/linux.yml',commitSha:'a'.repeat(40),type:'session',contractDigest:'b'.repeat(64)};
const ref='refs/tags/test-v1';
const physical={id:999,workflow_id:action.workflowId,run_attempt:1,repository:{id:123,full_name:action.repository},path:action.workflowPath,head_branch:'test-v1',head_sha:action.commitSha,event:'workflow_dispatch',status:'completed',conclusion:'success'};
test('reads pinned physical GitHub Run and confirms real terminal success',async()=>{
 let requests=0;
 const result=await inspectGitHubActionRun(action,999,1,'test',ref,async req=>{
  requests++;
  assert.equal(new URL(req.url).pathname,'/repositories/123/actions/runs/999');
  assert.equal(req.method,'GET'); assert.equal(req.redirect,'manual');
  return Response.json(physical);
 });
 assert.deepEqual(result,{state:'completed',conclusion:'success'}); assert.equal(requests,1);
});
test('GitHub uncertainty never becomes success or triggers automatic retry',async()=>{
 for(const http of [async()=>new Response('',{status:403}),async()=>{throw Error('network');},async()=>new Response('{broken')]){
  let requests=0;
  const result=await inspectGitHubActionRun(action,999,1,'test',ref,async(req)=>{requests++;return http();});
  assert.deepEqual(result,{state:'unknown'}); assert.equal(requests,1);
 }
});
test('readback rejects mismatched physical identity and rerun',async()=>{
 const result=await inspectGitHubActionRun(action,999,1,'test',ref,async()=>Response.json({...physical,run_attempt:2}));
 assert.deepEqual(result,{state:'identity_mismatch'});
});
test('never queries GitHub with invalid run ID or missing credential',async()=>{
 await assert.rejects(inspectGitHubActionRun(action,0,1,'token',ref),/inspection_invalid/);
 await assert.rejects(inspectGitHubActionRun(action,999,1,'',ref),/inspection_invalid/);
});

test('reads a renamed repository by the persisted numeric ID, without following redirects',async()=>{
 const renamed={...physical,repository:{id:123,full_name:'another-owner/renamed-actions'}};
 const result=await inspectGitHubActionRun(action,999,1,'test',ref,async req=>{
  assert.equal(req.url,'https://api.github.com/repositories/123/actions/runs/999');
  assert.equal(req.redirect,'manual');
  return Response.json(renamed);
 });
 assert.deepEqual(result,{state:'completed',conclusion:'success'});
 assert.deepEqual(await inspectGitHubActionRun(action,999,1,'test',ref,async()=>Response.json({
  ...renamed,repository:{id:456,full_name:action.repository},
 })),{state:'identity_mismatch'});
 let calls=0;
 assert.deepEqual(await inspectGitHubActionRun(action,999,1,'test',ref,async()=>{
  calls++;return new Response(null,{status:301,headers:{Location:'https://other.example/run'}});
 }),{state:'unknown'});
 assert.equal(calls,1);
 await assert.rejects(inspectGitHubActionRun({...action,repositoryId:0},999,1,'token',ref),/inspection_invalid/);
});

test('public release proof checks the exact Run without runtime credentials',async()=>{
 const {inspectPublicGitHubActionRun}=await import('../src/github-action-run-inspection.ts');
 assert.deepEqual(await inspectPublicGitHubActionRun(action,999,1,ref,async request=>{
  assert.equal(request.method,'GET');
  assert.equal(request.headers.has('authorization'),false);
  return Response.json(physical);
 }),{state:'completed',conclusion:'success'});
 assert.deepEqual(await inspectPublicGitHubActionRun(action,999,1,ref,async()=>new Response('',{status:404})),{state:'unknown'});
 assert.deepEqual(await inspectPublicGitHubActionRun(action,999,1,ref,async()=>Response.json({...physical,run_attempt:2})),{state:'identity_mismatch'});
});
