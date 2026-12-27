import assert from 'node:assert/strict';
import {handleWorkflowWebhook} from '../src/webhook.ts';

// #1499 fixture from the current deployed receipt branch, replacing only
// external identity/secret values. Manual dispatch and release callback are
// outside this fixture. The real Provider and Workflow Runner are composed
// by spec184-provider-catalog with isolated delivery transports.
const receiptSteps=[
  {"id":"webhook_gate","uses":"result.emit","if":{"and":[{"eq":[{"ref":"trigger.type"},"other"]},{"eq":[{"ref":"trigger.source_type"},"webhook"]},{"eq":[{"ref":"trigger.source_id"},"deployment-receipt"]}]},"with":{"data":null}},
  {"id":"parse_receipt","uses":"result.emit","needs":["webhook_gate"],"with":{"data":{"status":{"ref":"trigger.event.body.status"},"status_label":{"ref":"trigger.event.body.status_label"},"exit_code":{"ref":"trigger.event.body.exit_code"},"build_sha":{"ref":"trigger.event.body.build_sha"},"registry_digest":{"ref":"trigger.event.body.registry_digest"},"summary":{"ref":"trigger.event.body.summary"},"event_id":{"ref":"trigger.event.body.event_id"}},"require":{"and":[{"eq":[{"ref":"trigger.event.body.project"},"scrape_relay"]},{"eq":[{"ref":"trigger.event.body.repository"},"ray-workspace/scrape_relay"]},{"matches":[{"ref":"trigger.event.body.event_id"},"^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$"]},{"eq":[{"ref":"trigger.event_id"},{"ref":"trigger.event.body.event_id"}]},{"matches":[{"ref":"trigger.event.body.summary"},"^.{1,300}$"]},{"or":[{"and":[{"eq":[{"ref":"trigger.event.body.status"},"deployed"]},{"eq":[{"ref":"trigger.event.body.status_label"},"部署成功"]},{"eq":[{"ref":"trigger.event.body.exit_code"},0]},{"matches":[{"ref":"trigger.event.body.build_sha"},"^[0-9a-f]{40}$"]},{"matches":[{"ref":"trigger.event.body.registry_digest"},"^.+@sha256:[0-9a-f]{64}$"]}]},{"and":[{"eq":[{"ref":"trigger.event.body.status"},"preflight_blocked"]},{"eq":[{"ref":"trigger.event.body.status_label"},"部署前已阻断"]},{"eq":[{"ref":"trigger.event.body.exit_code"},2]},{"or":[{"eq":[{"ref":"trigger.event.body.build_sha"},null]},{"matches":[{"ref":"trigger.event.body.build_sha"},"^[0-9a-f]{40}$"]}]},{"or":[{"eq":[{"ref":"trigger.event.body.registry_digest"},null]},{"matches":[{"ref":"trigger.event.body.registry_digest"},"^.+@sha256:[0-9a-f]{64}$"]}]}]},{"and":[{"eq":[{"ref":"trigger.event.body.status"},"needs_reconciliation"]},{"eq":[{"ref":"trigger.event.body.status_label"},"部署后需要核实"]},{"eq":[{"ref":"trigger.event.body.exit_code"},3]},{"or":[{"eq":[{"ref":"trigger.event.body.build_sha"},null]},{"matches":[{"ref":"trigger.event.body.build_sha"},"^[0-9a-f]{40}$"]}]},{"or":[{"eq":[{"ref":"trigger.event.body.registry_digest"},null]},{"matches":[{"ref":"trigger.event.body.registry_digest"},"^.+@sha256:[0-9a-f]{64}$"]}]}]}]}]}}},
  {"id":"notify","uses":"http.request","needs":["parse_receipt"],"with":{"url":{"secret":"FEISHU_WEBHOOK"},"method":"POST","body":{"msg_type":"interactive","card":{"header":{"template":"blue","title":{"tag":"plain_text","content":{"calc":["replace",{"calc":["replace",{"ref":"steps.parse_receipt.output.status_label"},"部署前已阻断","部署未执行"]},"部署后需要核实","部署结果待确认"]}}},"elements":[{"tag":"markdown","content":{"calc":["coalesce",{"extract":[{"concat":[{"ref":"steps.parse_receipt.output.status"},":版本：",{"calc":["coalesce",{"ref":"steps.parse_receipt.output.build_sha"},""]}]},"^deployed:(版本：[0-9a-f]{8})"]},{"ref":"steps.parse_receipt.output.summary"}]}}]}}}},
  {"id":"notification_result","uses":"result.emit","needs":["parse_receipt","notify"],"with":{"data":{"deployment_status":{"ref":"steps.parse_receipt.output.status"},"event_id":{"ref":"steps.parse_receipt.output.event_id"},"http_status":{"ref":"steps.notify.output.status"},"business_code":{"ref":"steps.notify.output.json.code"}},"require":{"and":[{"eq":[{"ref":"steps.notify.output.status"},200]},{"eq":[{"ref":"steps.notify.output.json.code"},0]}]}}},
  {"id":"notify_dot_event","flow":"child","workflow_id":"CHILD_ID","version_id":"CHILD_VERSION","mode":"detached","needs":["parse_receipt"],"inputs":{"event":{"concat":["Scrape Relay · ",{"ref":"steps.parse_receipt.output.status_label"}]},"detail":{"concat":["仓库：https://github.com/ray-workspace/scrape_relay\n部署状态：",{"ref":"steps.parse_receipt.output.status"},"\n构建 SHA：",{"calc":["coalesce",{"ref":"steps.parse_receipt.output.build_sha"},"未取得"]},"\n部署事件 ID：",{"ref":"steps.parse_receipt.output.event_id"},"\n说明：",{"ref":"steps.parse_receipt.output.summary"}]}}}
];


export async function verifyAgentMessageMigration({service,env,sqlite,run,agentMessages,setMode}){
 const before=agentMessages.length;
 const oldDefinition={version:1,name:'Dot Event',triggers:[{type:'manual'}],
  parameters:{event:{type:'string',minLength:1,maxLength:240,required:true,pattern:'\\S'},
    detail:{type:'string',default:'',maxLength:4000}},
  steps:[{id:'prepare',uses:'result.emit',with:{data:{subject:{concat:['[Event] ',{ref:'inputs.event'}]},text:{concat:[{ref:'inputs.event'},'\n\n',{ref:'inputs.detail'}]}}}},
    {id:'send',uses:'action.run',needs:['prepare'],with:{action_id:'email.send',input:{to:'recipient@example.invalid',
      subject:{ref:'steps.prepare.output.subject'},text:{ref:'steps.prepare.output.text'}}}}],output:{step:'send'}};
 const publish=async(id,revision)=>{
   const check=await service.validate(id,revision);assert.equal(check.valid,true,JSON.stringify(check));
   return service.publishReviewed(id,revision,{approved_actions:check.required_action_approvals??[]});
 };
 const child=await service.create(JSON.stringify(oldDefinition));
 const oldChild=await publish(child.workflow_id,1);
 const token='A'.repeat(43);
 const tokenHash=Buffer.from(await crypto.subtle.digest('SHA-256',new TextEncoder().encode(token))).toString('hex');
 const oldParentDef={version:1,name:'scrape-relay-release fixture',expressions:'extended',
   parameters:{},triggers:[{type:'webhook',id:'deployment-receipt',token_sha256:tokenHash,request:{}},{type:'manual'}],
   steps:receiptSteps.map(step=>step.id==='notify_dot_event'?{...step,workflow_id:child.workflow_id,
     version_id:oldChild.published_version_id}:step)};
 const originalFetch=globalThis.fetch;
 env.SECRET_FEISHU_WEBHOOK='https://fixture.example.invalid/deployment-notification';
 const cards=[];
 globalThis.fetch=async(url,init)=>{
   if(String(url)===env.SECRET_FEISHU_WEBHOOK){cards.push(JSON.parse(String(init.body)));return Response.json({code:0});}
   return originalFetch(url,init);
 };
 try{
  const parent=await service.create(JSON.stringify(oldParentDef));
  const oldParent=await publish(parent.workflow_id,1);
  const bodyOf=(status,label,exit,sha,summary)=>({project:'scrape_relay',repository:'ray-workspace/scrape_relay',
    event_id:crypto.randomUUID(),status,status_label:label,exit_code:exit,build_sha:sha,
    registry_digest:sha?'repo/image@sha256:'+'b'.repeat(64):null,summary});
  const receive=async(body)=>{
    const response=await handleWorkflowWebhook(new Request('https://fixture.example.invalid/triggers/webhook/'+parent.workflow_id+'/deployment-receipt',{
     method:'POST',headers:{authorization:'Bearer '+token,'content-type':'application/json','x-workflow-event-id':body.event_id},
     body:JSON.stringify(body)}),env);
    const data=await response.json();assert.ok([200,202].includes(response.status),JSON.stringify(data));return {...data,httpStatus:response.status};
  };
  const childOf=run=>sqlite.prepare('SELECT id,version_id,inputs,outcome FROM runs WHERE parent_run_id=?').all(run);
  const firstBody=bodyOf('deployed','部署成功',0,'a'.repeat(40),'旧版已受理');
  const first=await receive(firstBody);assert.equal(first.published_version_id,oldParent.published_version_id);
  await run(first.run_id);assert.equal((await service.result(first.run_id)).status,'succeeded');
  const [oldQueued]=childOf(first.run_id);assert.ok(oldQueued);assert.equal(oldQueued.version_id,oldChild.published_version_id);
  assert.equal(oldQueued.outcome,'queued');assert.equal(agentMessages.length,before);
  const newDefinition={version:1,name:'Agent Message',triggers:[{type:'manual'}],
    parameters:{message:{type:'string',required:true}},
    steps:[{id:'send',uses:'action.run',with:{action_id:'agent.send',input:{message:{ref:'inputs.message'}}}}],
    output:{step:'send'}};
  await service.update(child.workflow_id,1,JSON.stringify(newDefinition));
  const newChild=await publish(child.workflow_id,2);
  assert.equal((await service.get(child.workflow_id)).name,'Agent Message');
  assert.notEqual(newChild.published_version_id,oldChild.published_version_id);
  setMode('accepted');
  await run(oldQueued.id);assert.equal((await service.result(oldQueued.id)).status,'succeeded');
  assert.equal(agentMessages.length,before,'old accepted child retains original email action');
  // An old parent entering during the deliberately unmatched child/parent
  // window is rejected, never redirected to the new child or replayed. Cutover
  // must first settle old parents and defer new receipts until bindings match.
  const staleReceipt=await receive(bodyOf('deployed','部署成功',0,'c'.repeat(40),'stale pin fixture'));
  await run(staleReceipt.run_id);
  const staleResult=await service.result(staleReceipt.run_id);
  assert.equal(staleResult.status,'failed');
  assert.equal(staleResult.steps.find(step=>step.step_id==='notify_dot_event').error_code,'child_target_unavailable');
  assert.equal(childOf(staleReceipt.run_id).length,0);
  assert.equal(agentMessages.length,before);
  const siblingBefore=cards.length;

  const oldNotify=oldParentDef.steps.find(s=>s.id==='notify_dot_event');
  const newNotify={...oldNotify,version_id:newChild.published_version_id,inputs:{message:{concat:[
    ...oldNotify.inputs.event.concat,'\n\n',...oldNotify.inputs.detail.concat]}}};
  const newParentDef={...oldParentDef,steps:oldParentDef.steps.map(s=>s.id==='notify_dot_event'?newNotify:s)};
  assert.deepEqual(newParentDef.steps.filter(s=>s.id!=='notify_dot_event'),oldParentDef.steps.filter(s=>s.id!=='notify_dot_event'));
  const stale=await service.validate(parent.workflow_id,1);assert.equal(stale.valid,false,'stale child pin cannot silently republish');
  await service.update(parent.workflow_id,1,JSON.stringify(newParentDef));
  const newParent=await publish(parent.workflow_id,2);
  assert.notEqual(newParent.published_version_id,oldParent.published_version_id);
  for(const [providerOutcome,status,label,exit,sha,summary] of [
    ['accepted','deployed','部署成功',0,'c'.repeat(40),'测试中文部署结果'],
    ['rejected','preflight_blocked','部署前已阻断',2,null,'前置检查拒绝'],
    ['unknown','needs_reconciliation','部署后需要核实',3,null,'结果未知'],
  ]){
    setMode(providerOutcome);
    const body=bodyOf(status,label,exit,sha,summary);
    const countBefore=agentMessages.length;
    const receipt=await receive(body);assert.equal(receipt.published_version_id,newParent.published_version_id);
    assert.equal(receipt.httpStatus,202);
    const duplicate=await receive(body);
    assert.equal(duplicate.httpStatus,200);assert.equal(duplicate.run_id,receipt.run_id);
    await run(receipt.run_id);
    assert.equal((await service.result(receipt.run_id)).status,'succeeded');
    assert.equal(agentMessages.length,countBefore,'detached parent is terminal before any agent message');
    const children=childOf(receipt.run_id);assert.equal(children.length,1);
    const [queued]=children;assert.equal(queued.version_id,newChild.published_version_id);assert.equal(queued.outcome,'queued');
    const expected='Scrape Relay · '+label+'\n\n仓库：https://github.com/ray-workspace/scrape_relay\n部署状态：'+status+'\n构建 SHA：'+(sha??'未取得')+'\n部署事件 ID：'+body.event_id+'\n说明：'+summary;
    assert.deepEqual(JSON.parse(queued.inputs),{message:expected});
    await run(queued.id);
    assert.equal(agentMessages.length,countBefore+1);assert.equal(agentMessages.at(-1),expected);
    const result=await service.result(queued.id);
    assert.equal(result.status,providerOutcome==='accepted'?'succeeded':providerOutcome==='rejected'?'failed':'indeterminate',JSON.stringify(result));
    if(providerOutcome==='accepted')assert.equal(result.result.status,'accepted');
    await run(queued.id);await run(receipt.run_id);
    assert.equal(agentMessages.length,countBefore+1,'known/unknown prior send is not replayed');
    assert.equal((await service.result(receipt.run_id)).status,'succeeded');
  }
  assert.equal(cards.length,siblingBefore+3,'each valid parent keeps its existing sibling Feishu branch');
  const badBody=bodyOf('deployed','部署成功',0,'c'.repeat(40),'bad project');badBody.project='wrong';
  const bad=await receive(badBody);
  await run(bad.run_id);assert.equal((await service.result(bad.run_id)).status,'failed');
  assert.equal(childOf(bad.run_id).length,0);assert.equal(cards.length,siblingBefore+3);
  assert.equal(agentMessages.length,before+3);
  console.log(JSON.stringify({agent_message_contract:'pass',detached_migration:'pass',accepted_rejected_unknown:3,old_child_retained:true}));
 }finally{globalThis.fetch=originalFetch;}
}
