import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {verifyPausedInventory,verifyFrozenGate,
 readOnlyPrepare,verifyUnifiedActionsBindings,verifyActivationGate} from './actions-cutover-prepare.mjs';
const old=[
 {type:'service',name:'WEIXIN_ACTION_PROVIDER',service:'weixin-mcp-worker',entrypoint:'WeixinActionProvider'},
 {type:'service',name:'BARK_ACTION_PROVIDER',service:'bark-provider',entrypoint:'BarkActionProvider'}
];
const good={active_workflows:0,paused_workflows:6,unsettled_runs:0};
test('cutover preparation requires fully paused published admissions and terminal Runs',()=>{
 assert.equal(verifyPausedInventory([good]),true);
 for(const bad of [{...good,active_workflows:1},{...good,paused_workflows:0},
  {...good,unsettled_runs:1},{...good,active_workflows:null},{}])
  assert.throws(()=>verifyPausedInventory([bad]),/blocked/);
 assert.throws(()=>verifyPausedInventory([]),/blocked/);
});
test('fence must read exact new migration and frozen state',()=>{
 assert.equal(verifyFrozenGate([{gate_state:'frozen',migration_count:1}]),true);
 for(const bad of [[{gate_state:'open',migration_count:1}],
  [{gate_state:'frozen',migration_count:0}],[],null])
  assert.throws(()=>verifyFrozenGate(bad),/blocked/);
});
test('read-only maintenance preflight checks unified bindings, D1 paused inventory and six native statuses',async()=>{
 const calls=[];
 const fake=async(url,options)=>{
  const u=new URL(url);calls.push({path:u.pathname,method:options.method,body:options.body});
  const data=u.pathname.endsWith('/settings')?{success:true,result:{bindings:unified}}:
   u.pathname.endsWith('/query')?{success:true,result:[{success:true,results:[{...good,gate_state:'open',migration_count:1}]}]}:
   {success:true,result:[],result_info:{count:0,total_count:0}};
  return {ok:true,json:async()=>data};
 };
 const env={CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'test',ACTIONS_INGRESS_QUIESCED:'true'};
 assert.equal(await readOnlyPrepare(env,fake),true);
 assert.equal(calls.length,8);
 assert.deepEqual(calls.map(c=>c.method),['GET','POST',...Array(6).fill(undefined)]);
 assert.match(JSON.parse(calls[1].body).sql,/SELECT .*COUNT\(\*\)/);
 assert.ok(calls.every(c=>!c.body||/^SELECT\s/i.test(JSON.parse(c.body).sql.trim())));
 await assert.rejects(()=>readOnlyPrepare({...env,ACTIONS_INGRESS_QUIESCED:'false'},fake),/quiescence/);
 assert.equal(calls.length,8);
});
test('maintenance freeze retains exact Owner, shared release lock and strict drain',()=>{
 const s=readFileSync(new URL('../.github/workflows/workflow-maintenance.yml',import.meta.url),'utf8');
 const job=s.slice(s.indexOf('  workflow-actions-gate-freeze:'),s.indexOf('  workflow-actions-gate-reopen:'));
 for(const required of ["github.actor == 'lirtual'","github.ref == 'refs/heads/main'",
  "inputs.operation == 'freeze'","inputs.actions_ingress_quiesced == true",
  'group: worker-release-workflow-mcp-worker','actions-cutover-prepare.mjs preflight',
  'manual-worker-release.mjs workflow-freeze-check workflow-mcp-worker',
  "state='frozen'",'actions-cutover-prepare.mjs postflight'])assert.ok(job.includes(required),required);
 assert.ok(job.indexOf('mjs preflight')<job.indexOf('workflow-freeze-check workflow-mcp-worker'));
 assert.ok(job.indexOf('workflow-freeze-check workflow-mcp-worker')<job.indexOf("UPDATE cloudflare_action_gate SET state='frozen'"));
 assert.ok(job.indexOf("UPDATE cloudflare_action_gate SET state='frozen'")<job.indexOf('mjs postflight'));
 assert.doesNotMatch(s,/wrangler (?:versions |d1 migrations )?deploy|wrangler d1 migrations apply/);
});

const unified=[
 {name:'ACTIONS',type:'service',service:'cloudflare-actions',entrypoint:'ActionsEntrypoint',environment:'production'},
 {name:'REMOTE_CONTROL_OWNER',type:'service',service:'remote-control-mcp-worker',entrypoint:'WorkflowOwnerControl',environment:'production'}
];
test('reopening is permitted only after exact unified bindings and full migration readback',()=>{
 assert.equal(verifyUnifiedActionsBindings(unified),true);
 for(const bad of [[],old,[...old,...unified], [...unified,unified[0]],
  [{...unified[0],entrypoint:'wrong'}]])
  assert.throws(()=>verifyUnifiedActionsBindings(bad),/blocked/);
 for(const [state,expect] of [['frozen','frozen'],['open','open']])
  assert.equal(verifyActivationGate([{gate_state:state,migration_count:1}],expect),true);
 for(const bad of [[],[{gate_state:'open',migration_count:0}],
  [{gate_state:'open',migration_count:2}], [{gate_state:'frozen',migration_count:1}]])
  assert.throws(()=>verifyActivationGate(bad,'open'),/blocked/);
});
test('protected preparation may refreeze only a paused, drained, exact unified Consumer with 0018',async()=>{
 const env={CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'test',ACTIONS_INGRESS_QUIESCED:'true'};
 for(const [bindings,row,shouldPass] of [
  [unified,{...good,gate_state:'open',migration_count:1},true],
  [unified,{...good,gate_state:'frozen',migration_count:1},true],
  [unified,{...good,gate_state:'open',migration_count:0},false],
  [unified,{...good,active_workflows:1,gate_state:'open',migration_count:1},false],
  [old,{...good,gate_state:'open',migration_count:1},false],
  [[...old,...unified],{...good,gate_state:'open',migration_count:1},false],
  [[{...unified[0],service:'unreviewed'}],{...good,gate_state:'open',migration_count:1},false]
 ]){
  const requests=[];
  const fake=async(url,opt)=>{
   const u=new URL(url);requests.push({path:u.pathname,body:opt.body});
   const data=u.pathname.endsWith('/settings')?{success:true,result:{bindings}}:
    u.pathname.endsWith('/query')?{success:true,result:[{success:true,results:[row]}]}:
    {success:true,result:[],result_info:{count:0,total_count:0}};
   return {ok:true,json:async()=>data};
  };
  if(shouldPass)assert.equal(await readOnlyPrepare(env,fake),true);
  else await assert.rejects(()=>readOnlyPrepare(env,fake),/blocked/);
  assert.ok(requests.every(r=>!r.body||/^SELECT\s/i.test(JSON.parse(r.body).sql.trim())));
 }
});
test('activation remains read-only before and after the UPDATE and refuses unpaused plans',async()=>{
 const env={CLOUDFLARE_ACCOUNT_ID:'f'.repeat(32),CLOUDFLARE_API_TOKEN:'test',ACTIONS_INGRESS_QUIESCED:'true'};
 for(const [phase,state] of [['frozen','frozen'],['open','open']]){
  let calls=[];
  const fake=async(url,options)=>{
   const u=new URL(url);calls.push({path:u.pathname,method:options.method,sql:options.body&&JSON.parse(options.body).sql});
   const data=u.pathname.endsWith('/settings')?{success:true,result:{bindings:unified}}:
    u.pathname.endsWith('/query')?{success:true,result:[{success:true,results:[{...good,gate_state:state,migration_count:1}]}]}:
     {success:true,result:[],result_info:{count:0,total_count:0}};
   return {ok:true,json:async()=>data};
  };
  assert.equal(await readOnlyPrepare(env,fake,phase),true);
  assert.equal(calls.length,8);
  assert.ok(calls.every(c=>!c.sql||/^SELECT\s/i.test(c.sql.trim())));
  const fails=async(url,opt)=>{
   const u=new URL(url);
   const data=u.pathname.endsWith('/settings')?{success:true,result:{bindings:unified}}:
    u.pathname.endsWith('/query')?{success:true,result:[{success:true,results:[{...good,active_workflows:1,gate_state:state,migration_count:1}]}]}:
     {success:true,result:[],result_info:{count:0,total_count:0}};
   return {ok:true,json:async()=>data};
  };
  await assert.rejects(()=>readOnlyPrepare(env,fails,phase),/blocked/);
 }
});
test('ordinary release cannot mutate admission; separate maintenance retains reviewed reopen checks',()=>{
 const release=readFileSync(new URL('../.github/workflows/release.yml',import.meta.url),'utf8');
 const s=readFileSync(new URL('../.github/workflows/workflow-maintenance.yml',import.meta.url),'utf8');
 assert.doesNotMatch(release,/actions_gate_(?:freeze|reopen)|actions_ingress_quiesced|UPDATE cloudflare_action_gate/);
 const start=s.indexOf('  workflow-actions-gate-reopen:');
 const recovery=s.slice(start);
 for(const guard of ["github.actor == 'lirtual'","github.ref == 'refs/heads/main'",
  "inputs.operation == 'reopen'","inputs.actions_ingress_quiesced == true",
  'group: worker-release-workflow-mcp-worker','actions-cutover-prepare.mjs activate-preflight',
  'actions-cutover-prepare.mjs activate-postflight','workflow-maintenance-check workflow-mcp-worker',
  'inspectGateRecovery',"inputs.actions_expected_provider_version != ''",
  "inputs.actions_expected_consumer_version != ''"])assert.ok(recovery.includes(guard),guard);
 assert.ok(recovery.indexOf('inspectGateRecovery')<recovery.indexOf('activate-preflight'));
 assert.ok(recovery.indexOf('activate-preflight')<recovery.indexOf('workflow-maintenance-check'));
 assert.ok(recovery.indexOf('workflow-maintenance-check')<recovery.indexOf("UPDATE cloudflare_action_gate SET state='open'"));
 assert.ok(recovery.indexOf("UPDATE cloudflare_action_gate SET state='open'")<recovery.indexOf('activate-postflight'));
 assert.equal(s.split("UPDATE cloudflare_action_gate SET state='open'").length,2);
 assert.doesNotMatch(s,/wrangler (?:versions |d1 migrations )?deploy|wrangler d1 migrations apply/);
});
