import test from 'node:test';
import assert from 'node:assert/strict';
import {nativeRuntimeDigest,verifyOrdinaryNativeBindings,verifyNativeBaseline,verifyRenamedBindings} from './native-worker-release.mjs';

const plain=(name,text)=>({name,type:'plain_text',text});
const secret=name=>({name,type:'secret_text'});
const source={
  compatibility_date:'2026-09-10',compatibility_flags:['nodejs_compat'],
  vars:{LIMIT:'20'},secrets:{required:['MCP_ACCESS_TOKEN']},
  d1_databases:[{binding:'DB',database_id:'db-reviewed'}],
  durable_objects:{bindings:[{name:'COORDINATOR',class_name:'Coordinator'}]},
  services:[{binding:'SVC',service:'provider',entrypoint:'Entry'}],
  ratelimits:[{name:'RATE',namespace_id:'1001',simple:{limit:120,period:60}}],
  hyperdrive:[{binding:'HD',id:'hd-reviewed'}],
};
const runtime=[secret('MCP_ACCESS_TOKEN'),secret('BUSINESS'),plain('LIMIT','10'),plain('REGION','native'),
  {name:'OPTIONS',type:'json',json:{b:2,a:1}}];
const resources=[
  {name:'DB',type:'d1',database_id:'db-reviewed'},
  {name:'COORDINATOR',type:'durable_object_namespace',class_name:'Coordinator',namespace_id:'ns-original'},
  {name:'SVC',type:'service',service:'provider',entrypoint:'Entry',environment:'production'},
  {name:'RATE',type:'ratelimit',namespace_id:'1001',simple:{limit:120,period:60}},
  {name:'HD',type:'hyperdrive',id:'hd-reviewed'},
];
const version=bindings=>({bindings,compatibility_date:source.compatibility_date,compatibility_flags:source.compatibility_flags});
const initial=version([...runtime,...resources]);
const deployed=version([...runtime.map(b=>b.name==='LIMIT'?plain('LIMIT','20'):b),...resources]);

test('native preservation projects only stable source overrides; other actual live values and Secret names persist',()=>{
  const baseline=verifyOrdinaryNativeBindings(initial,source);
  assert.equal(baseline.desiredRuntimeDigest,nativeRuntimeDigest(deployed.bindings));
  assert.notEqual(baseline.runtimeDigest,baseline.desiredRuntimeDigest);
  assert.equal(verifyOrdinaryNativeBindings(deployed,source,{mode:'readback',previous:baseline}).runtimeDigest,baseline.desiredRuntimeDigest);
  assert.deepEqual(baseline.namespaceIds,{COORDINATOR:'ns-original'});
  assert.ok(!JSON.stringify(baseline).includes('native'));
  for(const b of ['BUSINESS','REGION','OPTIONS']){
    assert.throws(()=>verifyOrdinaryNativeBindings(version(deployed.bindings.filter(x=>x.name!==b)),source,
      {mode:'readback',previous:baseline}),/configuration changed/);
  }
  for(const wrong of [plain('REGION','stale'),plain('BUSINESS','not a Secret')]){
    assert.throws(()=>verifyOrdinaryNativeBindings(version(deployed.bindings.map(x=>x.name===wrong.name?wrong:x)),source,
      {mode:'readback',previous:baseline}),/configuration changed/);
  }
  assert.throws(()=>verifyOrdinaryNativeBindings(version([...deployed.bindings,secret('UNEXPECTED')]),source,
    {mode:'readback',previous:baseline}),/configuration changed/);
});

test('missing ordinary business config does not block a code release; missing ingress or conflicting source does',()=>{
  const minimal=initial.bindings.filter(x=>x.name!=='BUSINESS');
  assert.doesNotThrow(()=>verifyOrdinaryNativeBindings(version(minimal),source));
  assert.throws(()=>verifyOrdinaryNativeBindings(version(minimal.filter(x=>x.name!=='MCP_ACCESS_TOKEN')),source),/Required runtime Secret missing/);
  assert.throws(()=>verifyOrdinaryNativeBindings(version(initial.bindings.map(x=>x.name==='LIMIT'?secret('LIMIT'):x)),source),/Source Variable conflicts/);
  assert.throws(()=>verifyOrdinaryNativeBindings(version(initial.bindings.map(x=>x.name==='DB'?secret('DB'):x)),source),/Source resource conflicts/);
  assert.throws(()=>verifyOrdinaryNativeBindings(version([...initial.bindings,initial.bindings[0]]),source),/duplicated/);
});

test('readback proves declared resource identity and retained persistent namespace, not just name',()=>{
  const baseline=verifyOrdinaryNativeBindings(initial,source);
  const verify=rows=>verifyOrdinaryNativeBindings(version(rows),source,{mode:'readback',previous:baseline});
  for(const wrong of [
    {...resources[0],database_id:'wrong'},
    {...resources[1],namespace_id:'new'},
    {...resources[2],entrypoint:'Wrong'},
    {...resources[3],simple:{limit:1,period:60}},
    {...resources[4],id:'wrong'},
  ]) assert.throws(()=>verify(deployed.bindings.map(x=>x.name===wrong.name?wrong:x)),/resource readback|namespace changed/);
  assert.throws(()=>verify([...deployed.bindings,{name:'OLD_RESOURCE',type:'service',service:'retired'}]),/resource readback/);
  assert.throws(()=>verify(deployed.bindings.filter(x=>x.name!=='LIMIT')),/Source Variable readback/);
});

test('native latest must be the exact active version and baseline before Wrangler publishes',()=>{
  const active={version_id:'active',deployment_id:'deployment'};
  assert.doesNotThrow(()=>verifyNativeBaseline(active,{id:'active'}));
  assert.throws(()=>verifyNativeBaseline(active,{id:'undeployed'}),/Latest Worker Version differs/);
  assert.throws(()=>verifyNativeBaseline({...active,version_id:'new'},{id:'new'},active),/baseline changed/);
  assert.throws(()=>verifyNativeBaseline({...active,deployment_id:'different'},{id:'active'},active),/baseline changed/);
});

test('one-time name cutover rejects legacy-only configuration and wrong types, without requiring optional values',()=>{
  for(const [worker,oldName,newName] of [
    ['ssh-mcp-worker','SSH_ENCRYPTION_KEY','ENCRYPTION_KEY'],
    ['github-actions-mcp-worker','ACTIONS_GITHUB_DISPATCH_TOKENS','GITHUB_DISPATCH_TOKENS'],
    ['workflow-mcp-worker','WORKFLOW_GITHUB_DISPATCH_TOKEN','GITHUB_DISPATCH_TOKEN'],
    ['workflow-mcp-worker','WORKFLOW_MCP_PORTAL_CLIENT_SECRET','MCP_PORTAL_CLIENT_SECRET'],
  ]){
    assert.doesNotThrow(()=>verifyRenamedBindings(worker,[]));
    assert.throws(()=>verifyRenamedBindings(worker,[secret(oldName)]),/migration incomplete/);
    assert.throws(()=>verifyRenamedBindings(worker,[plain(newName,'fixture')]),/type mismatch/);
    assert.doesNotThrow(()=>verifyRenamedBindings(worker,[secret(oldName),secret(newName)]));
    assert.doesNotThrow(()=>verifyRenamedBindings(worker,[secret(newName)]));
  }
  for(const [worker,oldName,newName] of [
    ['database-mcp-worker','DATABASE_CONNECTIONS','CONNECTIONS'],
    ['workflow-mcp-worker','WORKFLOW_MCP_PORTAL_CLIENT_ID','MCP_PORTAL_CLIENT_ID'],
  ]){
    assert.throws(()=>verifyRenamedBindings(worker,[plain(oldName,'one')]),/migration incomplete/);
    assert.throws(()=>verifyRenamedBindings(worker,[plain(oldName,'one'),plain(newName,'two')]),/value mismatch/);
    assert.doesNotThrow(()=>verifyRenamedBindings(worker,[plain(oldName,'one'),plain(newName,'one')]));
  }
});
