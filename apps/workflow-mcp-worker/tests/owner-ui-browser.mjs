// Local Chromium smoke for the real Owner page, using only synthetic loopback data.
// Run on a development host with Chromium and a matching chromedriver on PATH.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleOwnerUi } from '../src/owner-ui.ts';

const task = (id, name, extra = {}) => ({
  workflow_id: id, name, state: 'active', published_version_id: 'fixture-version', manual_admission_allowed: true,
  published_run_interface: { kind: 'generic', inputs: {} },
  recent_runs: [], active_runs: [], session_runs: [], active_sessions: [], ...extra,
});
// Dec 17 is today in Shanghai and tomorrow in UTC at this instant.
const fixtureNow = Date.UTC(2026, 11, 16, 20);
const scheduledAt = Date.UTC(2026, 11, 17, 8);
const scheduledName = 'Extremely-long-scheduled-workflow-name-'.repeat(5);
const longDialogName = 'LongAPIWorkflowName'.repeat(6);
const workflows = [
  task('long', 'Extremely-long-workflow-name-'.repeat(5)),
  task('ubuntu', 'Ubuntu', { is_singleton_session: true, published_run_interface: {
    kind: 'generic', inputs: { duration_minutes: { type: 'integer', description: 'Session lifetime (minutes)', default: 300, minimum: 1, maximum: 300 } },
  }}),
  task('paused', 'Paused task', { state: 'paused' }),
  task('pending', 'Pending task'), task('unknown', 'UNKNOWN TASK'),
  task('held', 'Held session'),
  task('download', longDialogName, {published_run_interface:{kind:'generic',undeclared_input_policy:'reject',inputs:{
    urls:{type:'array',description:'Download links',items:{type:'string',minLength:1},minItems:1,required:true},
    path:{type:'string',description:'Destination',required:true,minLength:1,examples:['/Storage/Folder']},
    tool:{type:'string',enum:['aria2','PikPak'],default:'aria2'},
    media:{type:'array',description:'Media',items:{type:'string',enum:['video','audio','subtitles']},minItems:1,default:['video']},
    operation:{type:'string',enum:['copy','move'],default:'copy'},
    enabled:{type:'boolean',default:false},
    count:{type:'integer',minimum:1,maximum:300,default:60},
    date:{type:'string',format:'date'},
  }}}),
  task('scheduled', scheduledName, {is_singleton_session:true,trigger_types:['cron','webhook','github_event','email'],next_cron_at:scheduledAt}),
  task('la-date', 'Los Angeles date boundary', {trigger_types:['cron'],next_cron_at:Date.UTC(2026,11,18,1,0)}),
  task('la-before', 'Los Angeles before DST', {trigger_types:['cron'],next_cron_at:Date.UTC(2027,2,14,9,30)}),
  task('la-after', 'Los Angeles after DST', {trigger_types:['cron'],next_cron_at:Date.UTC(2027,2,14,10,30)}),
  task('berlin-before', 'Berlin before DST', {trigger_types:['cron'],next_cron_at:Date.UTC(2027,2,28,0,30)}),
  task('berlin-after', 'Berlin after DST', {trigger_types:['cron'],next_cron_at:Date.UTC(2027,2,28,1,30)}),
];
const active_runs = [
  { workflow_id: 'pending', name: 'Pending task', run_id: 'p1', start_state: 'started', recorded_outcome: 'running' },
  { workflow_id: 'unknown', name: 'Unknown task', run_id: 'u1', start_state: 'start_unknown' },
];
const active_sessions = [
  {workflow_id:'scheduled',name:scheduledName,run_id:'scheduled-session',slot:1,recorded_state:'ready',deadline_at:fixtureNow+3600000},
  ...[2,3,4].map(slot => ({
    workflow_id:'held',name:'Held session',run_id:'held-'+slot,slot,recorded_state:'ready',
    deadline_at:[null,fixtureNow+1200000,fixtureNow-1,null][slot-1],
  })),
];
let unexpected = [], staleAsset=false, signedIn=true, stopScenario=false, terminated=false, groupSearchScenario=false;
let stopObservedState='ready';
const stopWorkflow={...workflows.find(w=>w.workflow_id==='ubuntu'),is_fixed_ubuntu:true};
const stopSession={workflow_id:'ubuntu',name:'Ubuntu',run_id:'held-ubuntu',step_id:'ubuntu',slot:1,
 recorded_state:'ready',session_mode:'fixed',attempt_id:'fixture-attempt',github_run_id:42,github_run_attempt:1,
 deadline_at:fixtureNow+3600000};
const stopCommands=[];
const groupSearchWorkflows=[
  task('group-task','Pair Task',{is_singleton_session:false,manual_admission_allowed:false,trigger_types:['cron']}),
  task('group-session','Pair Session',{is_singleton_session:true}),
];
let detailScenario="",detailCancelled=false;const detailCalls=[];
let lifecycle;
const lifecycleName='Lifecycle test workflow';
const lifecycleDraft='Unpublished fixture workflow';
const lifecycleRow=()=>task('lifecycle',lifecycleName,{
  state:lifecycle.state,draft_revision:7,trigger_types:['cron'],
  next_cron_at:lifecycle.state==='active'?lifecycle.cronAt:null,
});
const pausedSession=task('paused-session','Paused Session with a very long workflow name'.repeat(3),{
  is_singleton_session:true,state:'paused',draft_revision:4,trigger_types:['cron','webhook','github_event','email'],
});
const multiTask=task('pause-multi','Task with a very long workflow name'.repeat(3),{
  state:'paused',draft_revision:4,trigger_types:['cron','webhook','github_event','email'],
});
const pauseHolders=[1,2,3,4].map(slot=>({
  workflow_id:slot===1?'paused-session':'pause-multi',run_id:'existing-session-'+slot,slot,
  recorded_state:'ready',deadline_at:fixtureNow+3600000,
}));
const draftRow=()=>task('draft-lifecycle',lifecycleDraft,{
  state:'draft',draft_revision:3,published_version_id:null,manual_admission_allowed:false,published_run_interface:null,
});
let reads = 0;
const submitted=[];
const server = createServer(async (req, res) => {
  try {
    if (req.url === '/mock-clerk.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end("globalThis.Clerk={session:{getToken:async()=> 'fixture'},load:async()=>{},isSignedIn:"+signedIn+"};");
    }
    if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.url.startsWith('/assets/')) {
      const asset=await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org'+req.url),{});
      res.writeHead(asset.status,Object.fromEntries(asset.headers));return res.end(Buffer.from(await asset.arrayBuffer()));
    }
    if (req.url === '/') {
      const page = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org'+req.url),{});
      let html = (await page.text()).replace(/"sdk":"[^"]+"/, '"sdk":"/mock-clerk.js"');
      assert.ok(html.includes('"sdk":"/mock-clerk.js"'));
      if(staleAsset)html=html.replace(/src="\/assets\/[^"\s]+\.js"/,'src="/assets/index-obsolete-fixture.js"');
      res.writeHead(page.status, Object.fromEntries(page.headers)); return res.end(html);
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    let result;
    if(lifecycle){
      const route=req.url;
      lifecycle.calls.push({route,body});
      const reply=(status,value)=>{
        res.writeHead(status,{'content-type':'application/json'});
        return res.end(JSON.stringify(value));
      };
      if(route==='/owner-api/inventory'){
        const rows=[pausedSession,lifecycle.denseActive?{...multiTask,state:'active',next_cron_at:Date.UTC(2027,3,10,19)}:multiTask,...(lifecycle.state!=='deleted'?[lifecycleRow()]:[]),...(!lifecycle.draftDeleted?[draftRow()]:[])];
        return reply(200,{workflows:rows,active_runs:[],active_sessions:pauseHolders});
      }
      if(route==='/owner-api/workflow'){
        const w=body.workflow_id==='lifecycle'&&lifecycle.state!=='deleted'?lifecycleRow():
          body.workflow_id==='draft-lifecycle'&&!lifecycle.draftDeleted?draftRow():null;
        if(!w)return reply(409,{error:'workflow_not_found'});
        const {next_cron_at,...details}=w; // Only inventory projects next Cron, not the exact detail read.
        return reply(200,details);
      }
      if(route!=='/owner-api/workflow-control')throw Error('Unexpected lifecycle fixture route '+route);
      lifecycle.mutations.push(body);
      assert.ok(['lifecycle','draft-lifecycle'].includes(body.workflow_id));
      if(body.action==='pause'||body.action==='resume'){
        assert.deepEqual(Object.keys(body).sort(),['action','workflow_id']);
        const desired=body.action==='pause'?'paused':'active';
        assert.notEqual(lifecycle.state,desired);
        lifecycle.state=desired;
        if(desired==='active')lifecycle.cronAt+=3_600_000;
        return reply(200,{workflow_id:body.workflow_id,state:lifecycle.state});
      }
      assert.equal(body.action,'delete');
      if(body.workflow_id==='draft-lifecycle'){
        assert.deepEqual(body,{workflow_id:'draft-lifecycle',action:'delete',expected_revision:3});
        lifecycle.draftDeleted=true;
        return reply(200,{workflow_id:body.workflow_id,state:'deleted',history_preserved:true});
      }
      assert.deepEqual(body,{workflow_id:'lifecycle',action:'delete',expected_revision:7});
      assert.equal(lifecycle.state,'paused','no implicit pause; only pre-paused target can be deleted');
      if(lifecycle.reject){
        lifecycle.reject=false;
        return reply(409,{error:'workflow_has_unsettled_runs'});
      }
      lifecycle.state='deleted';
      if(lifecycle.loseReceipt){
        // Transport loses the response after the server committed the only attempt.
        res.writeHead(200,{'content-type':'application/json','content-length':'1000','connection':'close'});
        return res.end('{');
      }
      return reply(200,{workflow_id:body.workflow_id,state:'deleted',history_preserved:true});
    }
    if(detailScenario){
      const run={run_id:"detail-run",recorded_outcome:"running",start_state:"started",created_at:fixtureNow-60000};
      const workflow=task("details",longDialogName,{active_runs:detailCancelled?[]:[run],recent_runs:[{run_id:"old-history",recorded_outcome:"succeeded",created_at:1}]});
      detailCalls.push({path:req.url,body});
      if(req.url==="/owner-api/inventory")result={workflows:[workflow],active_runs:workflow.active_runs.map(r=>({...r,workflow_id:"details",name:longDialogName})),active_sessions:[]};
      else if(req.url==="/owner-api/workflow")result=workflow;
      else if(req.url==="/owner-api/status"){
        assert.equal(body.run_id,run.run_id);
        result=detailScenario==="failed"?{run_id:run.run_id,status:"failed",error_code:"fixture_error",task_report:{result:{summary:"Fixture task report: upload rejected"}},steps:[{step_id:"task",status:"failed"}]}:
          {run_id:run.run_id,status:detailCancelled?"cancelled":"running",steps:[{step_id:"task",status:detailCancelled?"cancelled":"running"}]};
      }else if(req.url==="/owner-api/cancel"){assert.deepEqual(body,{run_id:run.run_id,step_id:"task"});detailCancelled=true;result={cancellation:"requested"};}
      else throw Error("Unexpected detail fixture path "+req.url);
      res.writeHead(200,{"content-type":"application/json"});return res.end(JSON.stringify(result));
    }
    if(groupSearchScenario&&req.method==='POST'&&req.url==='/owner-api/inventory'){
      result={workflows:groupSearchWorkflows.filter(w=>!body.query||[w.name,w.workflow_id].some(value=>value.toLowerCase().includes(body.query.toLowerCase()))),active_runs:[],active_sessions:[]};
      res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(result));
    }
    if(stopScenario){
      if(req.method!=='POST')throw Error('Unexpected Stop fixture request');
      const observedSession={...stopSession,recorded_state:stopObservedState};
      if(req.url==='/owner-api/inventory')result={workflows:[stopWorkflow],active_runs:[],active_sessions:terminated?[]:[observedSession]};
      else if(req.url==='/owner-api/workflow'&&body.workflow_id==='ubuntu')result={...stopWorkflow,
        session_runs:terminated?[]:[{run_id:stopSession.run_id,sessions:[observedSession]}],
        ubuntu_state:{session:terminated?null:observedSession,device:{device_id:'fixture-device',status:'online',match_count:1,capability_hints:{shell:'reported_enabled'}}}};
      else if(req.url==='/owner-api/status'&&body.run_id===stopSession.run_id)result={run_id:body.run_id,status:'succeeded',steps:[],sessions:[{...observedSession,recorded_state:terminated?'terminated':stopObservedState}]};
      else if(req.url==='/owner-api/session-command'){
        stopCommands.push(body);
        if(body.action==='request-stop'&&stopCommands.length===1){
          // Response headers were received but the receipt body was interrupted.
          res.writeHead(200,{'content-type':'application/json','content-length':'1000','connection':'close'});res.write('{');return res.end();
        }
        const original=stopCommands[0];assert.equal(body.operation_id,original.operation_id);
        if(body.action==='operation-status')result={status:'completed',operation_id:original.operation_id,session_id:'fixture-command'};
        else if(body.action==='read-output'){
          assert.equal(body.session_id,'fixture-command');terminated=true;
          result={status:'completed',eof:true,text:JSON.stringify({request_id:original.request_id,state:'stopped'})};
        }else throw Error('Unexpected Stop action '+body.action);
      }else throw Error('Unexpected Stop fixture route '+req.url);
      res.writeHead(200,{'content-type':'application/json'});return res.end(JSON.stringify(result));
    }
    if (req.method === 'POST' && req.url === '/owner-api/inventory') {
      reads++;
      // The real inventory includes declared metadata for active work that is outside the search matches.
      const activeIds=new Set([...active_runs,...active_sessions].map(run=>run.workflow_id));
      result={workflows:workflows.filter(w=>!body.query||activeIds.has(w.workflow_id)||
        [w.name,w.workflow_id].some(value=>value.toLowerCase().includes(body.query.toLowerCase()))),active_runs,active_sessions};
    } else if (req.method === 'POST' && req.url === '/owner-api/workflow' && ['ubuntu','download','long'].includes(body.workflow_id)) {
      reads++; result = {...workflows.find(w => w.workflow_id === body.workflow_id),...(body.idempotency_key?{run_recovery:null}:{})};
    } else if(req.method==='POST'&&req.url==='/owner-api/run'&&body.workflow_id==='long'){
      await new Promise(resolve=>setTimeout(resolve,500));
      result={run_id:'fixture-long',status:'queued'};
    } else if(req.method==='POST'&&req.url==='/owner-api/status'&&body.run_id==='fixture-long'){
      result={run_id:'fixture-long',status:'succeeded',steps:[],sessions:[]};
    } else if(req.method==='POST'&&req.url==='/owner-api/run'&&body.workflow_id==='download'){
      submitted.push(body);
      if(!body.inputs.media?.length||body.inputs.urls[0]==='https://example.test/a'){
        const field=body.inputs.media?.length?'urls':'media';
        res.writeHead(422,{'content-type':'application/json'});return res.end(JSON.stringify({error:'invalid_input_constraint',field}));
      }
      result={run_id:'fixture-download',status:'queued'};
    } else if(req.method==='POST'&&req.url==='/owner-api/status'&&body.run_id==='fixture-download'){
      result={run_id:'fixture-download',status:'succeeded',steps:[],sessions:[]};
    } else if (req.method === 'POST' && req.url === '/owner-api/status' && body.run_id === 'p1') {
      result = { run_id: 'p1', status: 'running', steps: [], sessions: [] };
    } else { unexpected.push(req.url); throw Error('Unexpected mock route'); }
    res.writeHead(200, { 'content-type': 'application/json' }); res.end(JSON.stringify(result));
  } catch (err) { res.writeHead(500); res.end(String(err.message)); }
});
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function eventually(check, label) {
  for (let i = 0; i < 50; i++) {
    if (await check()) return;
    await pause(100);
  }
  throw Error('Timed out: ' + label);
}
let driver, sid, port;
async function wd(path, method = 'GET', body) {
  const res = await fetch('http://127.0.0.1:' + port + path, {
    method, headers: { 'content-type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body), signal: AbortSignal.timeout(30000),
  }).catch(error=>{throw Error(method+' '+path+': '+error.message,{cause:error});});
  const { value } = await res.json();
  if (!res.ok || value?.error) throw Error(path + ': ' + JSON.stringify(value));
  return value;
}
const output = await mkdtemp(join(tmpdir(), 'owner-ui-browser-'));
const started = performance.now();
try {
  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', resolve); });
  driver = spawn('chromedriver', ['--port=0', '--allowed-ips=127.0.0.1'], { stdio: ['ignore', 'pipe', 'ignore'] });
  port = await new Promise((resolve, reject) => {
    let log = '';
    const timer = setTimeout(() => reject(Error('chromedriver startup timeout')), 5000);
    driver.once('error', err => { clearTimeout(timer); reject(err); });
    driver.once('exit', code => { clearTimeout(timer); reject(Error('chromedriver exited: ' + code)); });
    driver.stdout.on('data', chunk => {
      log += chunk;
      const match = log.match(/started successfully on port (\d+)/i);
      if (match) { clearTimeout(timer); resolve(Number(match[1])); }
    });
  });
  sid = (await wd('/session', 'POST', { capabilities: { alwaysMatch: {
    browserName: 'chrome', 'goog:loggingPrefs': {browser:'ALL'}, 'goog:chromeOptions': { prefs: {'download.default_directory':output,'download.prompt_for_download':false}, binary: execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(), args: [
      '--headless=new', '--disable-dev-shm-usage', '--no-first-run', '--disable-background-networking',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost, EXCLUDE 127.0.0.1',
      '--no-sandbox', // disposable synthetic local browser, no user Profile or external site
    ] },
  } } })).sessionId;
  const call = (p, m, b) => wd('/session/' + sid + p, m, b);
  const cdp = (cmd, params) => call('/goog/cdp/execute', 'POST', { cmd, params });
  const js = script => call('/execute/sync', 'POST', { script, args: [] });
  const element = async selector => Object.values(await call('/element', 'POST', { using: 'css selector', value: selector }))[0];
  const click = async selector => call('/element/' + await element(selector) + '/click', 'POST', {});
  const checkDialogName=async()=>{
    const name=await js(`const dialog=document.querySelector('[role=dialog]'),title=dialog.querySelector('[data-slot=dialog-title]');
      return {text:title.textContent,accessible:dialog.getAttribute('aria-labelledby')?.split(' ').includes(title.id)};`);
    assert.deepEqual(name,{text:longDialogName,accessible:true},'dialog preserves the original visible and accessible workflow name');
  };
  const checkLongDialog=async()=>{
    await eventually(()=>js('return document.querySelector("[data-slot=dialog-close]")?.getBoundingClientRect().width>=44'),'full-size dialog Close');
    const layout=await js(`const title=document.querySelector('[data-slot=dialog-title]'), button=document.querySelector('[data-slot=dialog-close]'), dialog=document.querySelector('[role=dialog]');
      const rect=button.getBoundingClientRect(), range=document.createRange();range.selectNodeContents(title);
      const lines=[...range.getClientRects()];
      return {width:rect.width,height:rect.height,widthFits:dialog.scrollWidth<=dialog.clientWidth,wrapped:lines.length>1,
        overlap:lines.some(r=>r.left<rect.right&&r.right>rect.left&&r.top<rect.bottom&&r.bottom>rect.top),
        hits:[[rect.left+2,rect.y+rect.height/2],[rect.right-2,rect.y+rect.height/2],[rect.x+rect.width/2,rect.top+2],[rect.x+rect.width/2,rect.bottom-2]]
          .every(([x,y])=>document.elementFromPoint(x,y)?.closest('[data-slot=dialog-close]')===button)};`);
    assert.ok(layout.width>=44&&layout.height>=44&&layout.hits,'full dialog Close target');
    assert.ok(layout.widthFits&&layout.wrapped&&!layout.overlap,'long workflow title wraps without overflow or overlapping Close');
  };
  await cdp('Page.addScriptToEvaluateOnNewDocument', {source: `Date.now = () => ${fixtureNow};`});
  await cdp('Emulation.setTimezoneOverride',{timezoneId:'Asia/Shanghai'});
  await cdp('Emulation.setLocaleOverride',{locale:'zh-CN'});
  const widths=[320,390,768,1200,1279,1280], themes=['light','dark'];
  // Probe the real Portal using only an isolated, simulated Owner service.
  const lifecycleUrl='http://127.0.0.1:'+server.address().port;
  const menuItems=()=>js('return [...document.querySelectorAll("[role=menuitem]")].map(item=>item.textContent.trim())');
  const clickLabel=async(role,label)=>{
    const selector=role==='menuitem'?'//*[@role="menuitem"]':'//*[@role="dialog"]//button';
    const id=Object.values(await call('/element','POST',{using:'xpath',value:selector+'[normalize-space(.)="'+label+'"]'}))[0];
    return call('/element/'+id+'/click','POST',{});
  };
  const workflowMenu=id=>'[data-manage-workflow='+id+']';
  const openMenu=async(id,method='mouse')=>{
    const trigger=workflowMenu(id);
    if(method==='keyboard'){
      const key='\uE007';
      await call('/element/'+await element(trigger)+'/value','POST',{text:key,value:[key]});
    }else if(method==='touch'){
      await js('document.querySelector('+JSON.stringify(trigger)+').scrollIntoView({block:"center"})');
      const point=await js('const r=document.querySelector('+JSON.stringify(trigger)+').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}');
      await cdp('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else await click(trigger);
    await eventually(async()=>(await menuItems()).length>0,'visible workflow management menu');
  };
  const clockTrigger=id=>'[data-workflow-id='+id+'] [data-trigger-type=cron]';
  const clockDetail=()=>js('return document.querySelector("[role=dialog]")?.textContent ?? ""');
  const openClock=async(id,method='click')=>{
    const trigger=clockTrigger(id);
    await js('document.querySelector('+JSON.stringify(trigger)+').scrollIntoView({block:"nearest"})');
    const point=await js('const r=document.querySelector('+JSON.stringify(trigger)+').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}');
    if(method==='hover')await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',...point});
    else if(method==='touch'){
      await cdp('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else if(method==='Enter'||method==='Space'){
      const key=method==='Enter'?'\uE007':' ';
      await call('/element/'+await element(trigger)+'/value','POST',{text:key,value:[key]});
    }else await click(trigger);
    await eventually(async()=>(await clockDetail()).includes('Cron trigger'),'visible cron detail');
    const popup=await js('const p=document.querySelector("[role=dialog]"),r=p.getBoundingClientRect();return {left:r.left,top:r.top,right:r.right,bottom:r.bottom,width:innerWidth,height:innerHeight,text:p.textContent,modal:p.getAttribute("aria-modal")}');
    assert.ok(popup.left>=0&&popup.right<=popup.width&&popup.top>=0&&popup.bottom<=popup.height&&popup.modal!=='true','nonmodal clock popup stays in viewport');
  };
  const closeClock=async(method='outside')=>{
    if(method==='Escape'){
      const key='\uE00C';
      await call('/actions','POST',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value:key},{type:'keyUp',value:key}]}]});
    }else if(method==='leave'){
      await cdp('Input.dispatchMouseEvent',{type:'mouseMoved',x:1,y:1});
    }else if(method==='tapAgain'){
      const trigger=clockTrigger('lifecycle');
      const point=await js('const r=document.querySelector('+JSON.stringify(trigger)+').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2}');
      await cdp('Input.dispatchTouchEvent',{type:'touchStart',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent',{type:'touchEnd',touchPoints:[]});
    }else await click('h1');
    await eventually(async()=>!(await clockDetail()).includes('Cron trigger'),'clock detail dismissed');
  };
  const terminalDialog=()=>js('return document.querySelector("[role=dialog]")?.textContent');
  const deleteDialog=async name=>{
    await clickLabel('menuitem','Delete');
    await eventually(async()=>(await terminalDialog())?.includes(name),'explicit Delete confirmation');
    assert.match(await terminalDialog(),/history will be retained/i);
  };
  const portalState=()=>js('return {paused:document.querySelector("[data-workflow-id=lifecycle] [data-workflow-state=paused]")?.textContent,cron:document.querySelector("[data-workflow-id=lifecycle] [data-trigger-type=cron]")?.getAttribute("aria-label")??"",disabled:!!document.querySelector("[data-control-workflow=lifecycle]")?.matches(":disabled,[aria-disabled=true]"),row:!!document.querySelector("[data-workflow-id=lifecycle]"),top:document.querySelector("#workflow-list")?.getBoundingClientRect().top}');
  for(const width of [320,1280])for(const theme of themes){
    lifecycle={state:'active',cronAt:scheduledAt,denseActive:theme==='light',draftDeleted:false,calls:[],mutations:[],reject:width===320&&theme==='dark',loseReceipt:theme==='dark'};
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width===320});
    await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await call('/url','POST',{url:lifecycleUrl});
    await eventually(()=>js('return !!document.querySelector("[data-manage-workflow=lifecycle]")'),'lifecycle controls');
    const initial=await portalState();
    assert.equal(await js('return document.querySelector("[data-workflow-id=lifecycle] [data-trigger-type=cron]").textContent.trim()'), '', 'Cron marker must not contain inline date text');
    const held=await js(`return ['paused-session','pause-multi'].map(id=>{
      const row=document.querySelector('[data-workflow-id='+id+']');
      const control=document.querySelector('[data-control-workflow='+id+']'), manage=document.querySelector('[data-manage-workflow='+id+']');
      const right=Math.max(...[...row.querySelectorAll('[data-trigger-type],[data-session-slot]')].map(e=>e.getBoundingClientRect().right));
      return {visibleName:row.querySelector('.row-title').getBoundingClientRect().width>=20,
        triggers:row.querySelectorAll('[data-trigger-type]').length,slots:row.querySelectorAll('[data-session-slot]').length,
        running:!control.disabled&&(id==='paused-session'?control.getAttribute('aria-checked')==='true':control.dataset.mode==='operation'),
        fits:right<=control.parentElement.getBoundingClientRect().left&&manage.getBoundingClientRect().right<=document.documentElement.clientWidth};
    });`);
    assert.deepEqual(held,[
      {visibleName:true,triggers:4,slots:1,running:true,fits:true},
      {visibleName:true,triggers:4,slots:3,running:true,fits:true},
    ],'dense rows retain their identity, markers and live controls, without overlap');
    assert.match(initial.cron,/16:00.*Asia\/Shanghai/,'active clock carries its next Cron time');
    await openClock('lifecycle',width===320?'touch':'hover');
    assert.match(await clockDetail(),/16:00.*Asia\/Shanghai/);
    await closeClock(width===320?'tapAgain':'leave');
    assert.equal(lifecycle.mutations.length,0,'clock interaction must not activate a workflow operation');
    await openMenu('lifecycle',width===320?'touch':'keyboard');
    assert.deepEqual(await menuItems(),['Pause'],'active menu does not offer Delete or Resume');
    await clickLabel('menuitem','Pause');
    await eventually(async()=>/Paused/.test((await portalState()).paused??''),'server-confirmed pause');
    assert.equal((await portalState()).disabled,true,'paused cannot start a new Run');
    assert.equal((await portalState()).cron,'Cron trigger. Paused','paused hides next Cron');
    await openClock('lifecycle','click');assert.match(await clockDetail(),/Paused/);assert.doesNotMatch(await clockDetail(),/Next run:/);await closeClock();

    await openMenu('lifecycle');
    assert.deepEqual(await menuItems(),['Resume','Delete'],'paused menu permits Resume or Delete');
    await clickLabel('menuitem','Resume');
    await eventually(async()=>(await portalState()).cron.includes('17:00'),'server-confirmed resume restores fresh next Cron from inventory');
    assert.equal((await portalState()).disabled,false,'resume allows a new Run');
    await openClock('lifecycle','click');assert.match(await clockDetail(),/17:00/);await closeClock();

    await openMenu('lifecycle');
    await clickLabel('menuitem','Pause');
    await eventually(async()=>/Paused/.test((await portalState()).paused??''),'paused before independent delete');
    await openMenu('lifecycle');
    await deleteDialog(lifecycleName);
    const prior=lifecycle.mutations.length;
    await clickLabel('button','Cancel');
    await eventually(async()=>!await terminalDialog(),'cancel confirmation closes without mutation');
    assert.equal(lifecycle.mutations.length,prior);
    await eventually(()=>js('return document.activeElement?.dataset.manageWorkflow==="lifecycle"'),'cancelling Delete restores focus to the workflow menu');
    await openMenu('lifecycle');
    await deleteDialog(lifecycleName);
    const exerciseRejection=lifecycle.reject;
    await clickLabel('button','Delete');
    if(exerciseRejection){
      await eventually(()=>js('return !!document.querySelector("[data-workflow-control-status=lifecycle]")?.textContent.trim()'),'row-local actionable deletion refusal');
      assert.equal((await portalState()).row,true);
      assert.equal((await portalState()).top,initial.top,'row failure does not add a global banner');
      await openMenu('lifecycle');
      await deleteDialog(lifecycleName);
      await clickLabel('button','Delete');
    }
    await eventually(async()=>!(await portalState()).row,'confirmed absence removes the deleted row');
    await eventually(()=>js('return document.activeElement?.getAttribute("aria-label")==="Search workflows"'),'deleted target restores keyboard focus to search');
    const deletes=lifecycle.mutations.filter(m=>m.action==='delete'&&m.workflow_id==='lifecycle');
    assert.equal(deletes.length,exerciseRejection?2:1,'a lost receipt is read back, never retried');
    const lastWrite=lifecycle.calls.findLastIndex(x=>x.route==='/owner-api/workflow-control');
    assert.ok(lifecycle.calls.slice(lastWrite+1).some(c=>c.route==='/owner-api/workflow'&&c.body.workflow_id==='lifecycle'),'postflight reads the exact target');
    await call('/url','POST',{url:lifecycleUrl});
    await eventually(()=>js('return !!document.querySelector("[data-manage-workflow=draft-lifecycle]")'),'draft visible after refresh');
    assert.equal((await portalState()).row,false,'refresh cannot resurrect a deleted Workflow');
    await openMenu('draft-lifecycle');
    assert.deepEqual(await menuItems(),['Delete'],'unpublished Draft never needs Pause');
    await deleteDialog(lifecycleDraft);
    await clickLabel('button','Delete');
    await eventually(()=>js('return !document.querySelector("[data-workflow-id=draft-lifecycle]")'),'confirmed Draft deletion');
    assert.deepEqual(lifecycle.mutations.filter(m=>m.workflow_id==='draft-lifecycle').map(m=>m.action),['delete']);
    lifecycle=null;
    console.log(width+' '+theme+' Workflow lifecycle PASS');
  }
  let initialOrder;
  for (const width of widths) for (const theme of themes) {
    const columns=width>=1280?2:1;
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 768 });
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await call('/url', 'POST', { url: 'http://127.0.0.1:' + server.address().port });
    await eventually(() => js('return document.querySelectorAll(".workflow-row").length===13 && !document.querySelector("[data-control-workflow=ubuntu]").disabled'), 'inventory');
    const layout = await js(`
      const q=s=>document.querySelector(s), rect=e=>e.getBoundingClientRect();
      const rows=[...document.querySelectorAll('.workflow-row')], b=q('[data-control-workflow=long]'), r=rect(b), i=rect(b.querySelector('svg'));
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');
      function lum(color){ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,k)=>s+v*[.2126,.7152,.0722][k],0);}
      const off=q('[data-control-workflow=ubuntu]');
      const scheduledName=q('[data-workflow-id=scheduled]'),trigger=q('[data-workflow-id=scheduled] [data-trigger-type]').parentElement;
      const title=q('[data-workflow-id=scheduled] .row-title'),slot=q('[data-workflow-id=scheduled] [data-session-slot]');
      const triggerRect=rect(trigger),titleRect=rect(title),slotRect=rect(slot),actionRect=rect(q('[data-control-workflow=scheduled]').parentElement);
      const contrast=(a,c)=>(Math.max(a,c)+.05)/(Math.min(a,c)+.05);
      const face=b.querySelector('svg').parentElement, faceRect=rect(face);
      const track=lum(getComputedStyle(face).backgroundColor);
      const slotList=q('#session-slots'), slots=rect(slotList), list=rect(q('#workflow-list'));
      const groups=[...q('#workflow-list').children].map(group=>{
        const heading=q('#'+group.getAttribute('aria-labelledby'));
        return {name:heading?.textContent, rows:[...group.querySelectorAll('[data-workflow-id]')].map(row=>row.dataset.workflowId)};
      });
      const slotHeading=q('#workflow-sessions-heading'), sessionFirst=q('#workflow-sessions .workflow-row');
      const icon=lum(getComputedStyle(b.querySelector('svg')).color);
      const offTrack=lum(getComputedStyle(off).backgroundColor);
      const thumb=lum(getComputedStyle(off.querySelector('[data-slot=switch-thumb]')).backgroundColor);
      return { viewport:innerWidth, clientWidth:document.documentElement.clientWidth, scroll:document.documentElement.scrollWidth,
        listWidth:list.width, fullWidthHeader:rect(q('header')).left===list.left&&rect(q('header')).right===list.right,
        rows:rows.map(row=>{
          const {left,right,top,height,width}=rect(row), action=rect(row.querySelector('[data-control-workflow]').parentElement);
          return {id:row.firstElementChild.dataset.workflowId,left,right,top,height,width,button:action.width,touch:action.height};
        }),
        center:[i.x+i.width/2-r.x-r.width/2,i.y+i.height/2-r.y-r.height/2],
        target:document.elementFromPoint(i.x+i.width/2,i.y+i.height/2)?.closest('[data-control-workflow]')===b,
        runSize:[faceRect.width,faceRect.height,r.width,r.height],
        runEdges:[[r.left+2,i.y+i.height/2],[r.right-2,i.y+i.height/2],[i.x+i.width/2,r.top+2],[i.x+i.width/2,r.bottom-2]].every(([x,y])=>document.elementFromPoint(x,y)?.closest('[data-control-workflow]')===b),
        groups,slotsBelowTitle:slotHeading?.nextElementSibling===slotList&&slotList.parentElement.id==='workflow-sessions'&&
          rect(slotHeading).bottom<slots.top&&slots.bottom+8<=rect(sessionFirst).top&&slots.left===list.left&&slots.right===list.right,
        runContrast:contrast(icon,track), thumbContrast:contrast(thumb,offTrack),
        slots:[...q('#session-slots').children].map(e=>e.dataset.tone),
        slotDescriptions:[...q('#session-slots').children].map(e=>e.textContent.trim()),
        slotBorderStyles:[...q('#session-slots').children].map(e=>getComputedStyle(e).borderTopStyle),
        slotPatterns:[...q('#session-slots').children].map(e=>getComputedStyle(e).backgroundImage),
        rowPatterns:[...document.querySelectorAll('[data-session-slot]')].map(e=>[e.dataset.tone,getComputedStyle(e).backgroundImage]),
        unknownRowSlot:q('[data-session-slot="4"]').getAttribute('aria-label'),
        unknownRowBorder:getComputedStyle(q('[data-session-slot="4"]')).borderTopStyle,
        markers:[...document.querySelectorAll('[data-session-slot]')].map(e=>e.dataset.tone),
        pending:q('[data-control-workflow=pending]').dataset.pending,
        unknown:q('[data-control-workflow=unknown]').dataset.unknown,
        paused:q('[data-control-workflow=paused]').matches(':disabled,[aria-disabled=true]'),
        triggerTypes:[...trigger.children].map(item=>item.dataset.triggerType),
        cronTime:trigger.querySelector('[data-trigger-type=cron]').textContent.trim(),
        cronTitle:trigger.children[0].getAttribute('aria-label'),
        titleTruncated:title.scrollWidth>title.clientWidth,
        titleBeforeTrigger:titleRect.right<=triggerRect.left||titleRect.bottom<=triggerRect.top,
        triggerBeforeSlot:triggerRect.right<=slotRect.left,
        slotMarkers:scheduledName.querySelectorAll('[data-session-slot]').length,
        slotTone:slot.dataset.tone,
        slotBeforeAction:slotRect.right<actionRect.left,
        actionVisible:actionRect.width===46&&actionRect.right<=innerWidth };`);
    const names=await js(`const q=s=>document.querySelector(s),title=q('[data-workflow-id=download] .row-title');
      return {text:title.textContent,tooltip:title.title,transform:getComputedStyle(title).textTransform,
        control:q('[data-control-workflow=download]').getAttribute('aria-label'),uppercase:q('[data-workflow-id=unknown] .row-title').textContent};`);
    assert.deepEqual(names,{text:longDialogName,tooltip:longDialogName,transform:'none',control:'Run '+longDialogName,uppercase:'UNKNOWN TASK'},
      'list and tooltip preserve mixed-case and explicitly uppercase names');
    assert.equal(await js('return document.querySelector(".portal-nav")===null'),true);
    assert.equal(await js('return ![...document.querySelectorAll("a")].some(a=>a.getAttribute("href")=="/configuration")'),true);
    assert.equal(layout.viewport, width); assert.ok(layout.scroll <= width, 'viewport overflow');
    assert.ok(layout.rows.every(row=>row.left>=0&&row.right<=width&&row.touch>=44&&row.button===46&&row.height===56), 'row/control geometry');
    const {rows,listWidth,groups}=layout;
    initialOrder??=rows.map(row=>row.id);
    assert.deepEqual(rows.map(row=>row.id),initialOrder,'viewport does not reorder inventory');
    assert.deepEqual(groups,[
      {name:'Sessions',rows:['scheduled','ubuntu']},
      {name:'Tasks',rows:['berlin-after','berlin-before','long','held','download','la-after','la-before','la-date','paused','pending','unknown']},
    ],'stable type, canonical order within groups, no omissions or duplicate rows; held work without singleton metadata is a Task');
    assert.deepEqual(rows.map(row=>row.id),groups.flatMap(group=>group.rows),'every displayed workflow is in exactly one group');
    assert.equal(listWidth,Math.min(layout.clientWidth,columns===2?1152:896)-32,'centered list width at breakpoint');
    assert.ok(layout.fullWidthHeader&&layout.slotsBelowTitle,'global header and Session slots span their grids');
    const cell=(listWidth-(columns-1)*8)/columns;
    for(const group of groups){
      const items=group.rows.map(id=>rows.find(row=>row.id===id));
      const first=items[0];
      assert.equal(first.left,(layout.clientWidth-listWidth)/2,'centered '+group.name+' grid');
      assert.ok(items.every((row,index)=>row.width===cell&&row.left===first.left+(index%columns)*(cell+8)&&
        row.top===first.top+Math.floor(index/columns)*(first.height+8)), group.name+' grid remains row-major at this viewport');
    }
    if(width===1280&&theme==='light'){
      const expected=await js(`return [...document.querySelectorAll('.workflow-row')].flatMap(row=>{
        const clock=row.querySelector('[data-trigger-type=cron]'),run=row.querySelector('[data-control-workflow]'),manage=row.querySelector('[data-manage-workflow]');
        return [clock,run,manage].filter(e=>e&&!e.matches(':disabled,[aria-disabled=true]'))
          .map(e=>[e.dataset.controlWorkflow??null,e.dataset.manageWorkflow??null,e.dataset.triggerType??null]);
      });`);
      await js(`document.querySelector('button[aria-label="Search workflows"]').focus()`);
      const tab=String.fromCharCode(0xE004);
      for(const target of expected){
        await call('/actions','POST',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value:tab},{type:'keyUp',value:tab}]}]});
        assert.deepEqual(await js('return [document.activeElement.dataset.controlWorkflow??null,document.activeElement.dataset.manageWorkflow??null,document.activeElement.dataset.triggerType??null]'),target,
          'Tab follows visible row-major order and includes each enabled Manage control');
        if(target[2]==='cron')assert.equal(await js('return document.activeElement.matches(":focus-visible")&&getComputedStyle(document.activeElement).boxShadow!=="none"'),true,'keyboard clock focus is visible');
      }
    }
    assert.ok(layout.center.every(n=>Math.abs(n)<1)&&layout.target, 'icon alignment and hit target');
    assert.deepEqual(layout.runSize,[32,32,46,44],'compact Run surface and full button');
    assert.ok(layout.runEdges,'Run remains clickable beyond the visible surface');
    assert.ok(layout.slotsBelowTitle,'full-width slots directly below the Sessions heading and before its rows');
    assert.ok(layout.runContrast >= 3, 'Run icon/surface contrast');
    if (theme === 'light') {
      assert.ok(layout.thumbContrast >= 3, 'light off-switch thumb/track contrast');
    }
    assert.deepEqual(layout.slots,['green','yellow','red','unknown']); assert.deepEqual([...layout.markers].sort(),[...layout.slots].sort());
    assert.deepEqual(layout.slotDescriptions,[
      'Session slot 1: Ready, more than 30 minutes left',
      'Session slot 2: Ready, 10 to 30 minutes left',
      'Session slot 3: Ready, past scheduled end',
      'Session slot 4: Ready, end time unknown',
    ]);
    assert.ok(layout.slotBorderStyles.every(style=>style!=='dashed'),'all slot markers use solid fills, not dashed outlines');
    assert.ok(layout.slotPatterns.every(pattern=>pattern==='none'),'slot indicators have no stripe or double-line patterns');
    for(const [tone,pattern] of layout.rowPatterns)assert.equal(pattern,'none',`${tone} list marker is solid`);
    if(width===320){
      await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme},{name:'forced-colors',value:'active'}]});
      const forced=await js(`const style=e=>{const c=getComputedStyle(e);return [e.dataset.tone,c.backgroundImage,c.backgroundColor,c.borderTopStyle];};
        return {active:matchMedia('(forced-colors: active)').matches,canvas:getComputedStyle(document.body).backgroundColor,
          text:getComputedStyle(document.body).color,bodyAdjustment:getComputedStyle(document.body).forcedColorAdjust,
          slots:[...document.querySelectorAll('#session-slots > li')].map(style),
          markers:[...document.querySelectorAll('[data-session-slot]')].map(style)};`);
      assert.equal(forced.active,true);
      assert.notEqual(forced.canvas,forced.text,'the forced-color palette has visible foreground');
      assert.equal(forced.bodyAdjustment,'auto','forced colors remain enabled for the rest of the page');
      const [green,yellow,red,unknown]=forced.slots;
      assert.deepEqual(green.slice(0,3),['green','none',forced.text]);
      assert.equal(yellow[1],'none');
      assert.equal(red[1],'none');
      assert.ok(forced.slots.every(s=>s[1]==='none'&&s[3]!=='dashed'),'forced-colors keeps solid markers without decorative patterns');
      for(const marker of forced.markers)assert.deepEqual(marker,forced.slots.find(s=>s[0]===marker[0]));
      await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    }
    assert.equal(layout.unknownRowSlot,layout.slotDescriptions[3]);
    assert.notEqual(layout.unknownRowBorder,'dashed');
    assert.equal(layout.pending,'true'); assert.equal(layout.unknown,'true'); assert.ok(layout.paused);
    assert.deepEqual(layout.triggerTypes,['cron','webhook','github_event','email']);
    assert.equal(layout.cronTime,'','all views present the clock icon without inline date text');
    assert.ok(layout.cronTitle.includes('Asia/Shanghai'));
    assert.ok(layout.titleTruncated,'the long workflow name is ellipsized before the fixed markers');
    assert.ok(layout.titleBeforeTrigger&&layout.triggerBeforeSlot,'the long name, trigger icons and Slot marker do not overlap');
    assert.equal(layout.slotMarkers,1);assert.equal(layout.slotTone,'green');
    assert.ok(layout.slotBeforeAction&&layout.actionVisible,'the Slot marker and operation capsule remain visible');
    const before = reads;
    await click('[data-workflow-id=long]');
    assert.equal(reads,before,'workflow name must be inert');
    const listTop=await js('return document.querySelector("#workflow-list").getBoundingClientRect().top');
    await click('[data-control-workflow=long]');
    await eventually(()=>js('return document.querySelector("[data-control-workflow=long]").disabled'),'direct task submission');
    assert.equal(await js('return document.querySelector("#workflow-list").getBoundingClientRect().top'),listTop,'direct task submission must not shift inventory');
    assert.equal(await js('return document.querySelector("[data-control-workflow=long]").dataset.pending'),'true','direct task control shows pending');
    assert.equal(await js('return !!document.querySelector("[role=dialog]")'),false,'no parameter dialog for parameterless task');
    await eventually(()=>js('return !document.querySelector("[data-control-workflow=long]").disabled && document.querySelector("[data-control-workflow=long]").dataset.pending!=="true"'),'direct task completion');
    assert.equal(await js('return document.querySelector("#workflow-list").getBoundingClientRect().top'),listTop,'direct task completion must not shift inventory');
    assert.equal(await js('return [...document.querySelectorAll("[role=status]")].filter(e=>!e.hidden).map(e=>e.textContent).join("")'),'','no duplicate success feedback');

    if (width < 768) {
      const point = await js('const r=document.querySelector("[data-control-workflow=ubuntu]").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};');
      await cdp('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    } else await click('[data-control-workflow=ubuntu]');
    await eventually(()=>js('return !!document.querySelector("[role=dialog]") && document.querySelector("#input-duration_minutes")?.value==="300"'),'parameter dialog');
    assert.equal(await js('return document.activeElement.dataset.slot'),'dialog-title');
    const form=await js(`const input=document.querySelector('#input-duration_minutes'),label=input.labels[0];
      return {label:label.textContent.trim(),value:input.value,placeholder:input.placeholder,
        min:input.min,max:input.max,hints:document.querySelectorAll('#run-form .field-hint').length,
        controls:label.control===input?1:0};`);
    assert.deepEqual(form,{label:'Session lifetime (minutes)',value:'300',placeholder:'1–300',min:'1',max:'300',hints:0,controls:1});
    assert.deepEqual(await js(`const field=document.querySelector('#input-duration_minutes');
      field.value='';const empty=field.matches(':placeholder-shown');
      field.value='301';const overflow=field.validity.rangeOverflow;field.value='300';
      return {empty,overflow,valid:field.validity.valid};`),{empty:true,overflow:true,valid:true});

    const screenshot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'-parameters.png'),Buffer.from(screenshot.data,'base64'));
    if (theme === 'dark') await call('/actions','POST',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value:'\uE00C'},{type:'keyUp',value:'\uE00C'}]}]});
    else await click('[data-slot=dialog-close]');
    assert.equal(await js('return !!document.querySelector("[role=dialog]")'),false);
    assert.equal(await js('return document.activeElement.dataset.controlWorkflow'),'ubuntu');
    await click('[data-control-workflow=download]');
    await eventually(()=>js('return !!document.querySelector("[role=dialog]") && document.querySelector("#input-urls")?.tagName==="TEXTAREA"'),'typed parameters');
    await checkDialogName();
    if(width===320)await checkLongDialog();
    const native=await js('const q=s=>document.querySelector(s);return {json:!!q("#json-inputs"),tool:q("#input-tool").selectedOptions[0].textContent,count:q("#input-count").value,min:q("#input-count").min,max:q("#input-count").max,date:q("#input-date").type,scroll:document.documentElement.scrollWidth};');
    assert.ok(native.scroll<=width,'parameter dialog does not overflow');
    assert.deepEqual({...native,scroll:undefined},{json:false,tool:'Aria2',count:'60',min:'1',max:'300',date:'date',scroll:undefined});
    const choices=await js(`const q=s=>document.querySelector(s),op=q('#input-operation'),dest=q('#input-path');
      return {operation:[...op.options].map(x=>x.textContent),selected:op.selectedOptions[0].textContent,
        tool:[...q('#input-tool').options].map(x=>x.textContent),example:dest.placeholder,empty:dest.matches(':placeholder-shown'),value:dest.value};`);
    assert.deepEqual(choices,{operation:['Copy','Move'],selected:'Copy',tool:['Aria2','PikPak'],example:'/Storage/Folder',empty:true,value:''});
    const labels=await js(`const field=document.querySelector('#input-urls');
      return {label:field.labels[0].firstChild.textContent,placeholder:field.placeholder,
      fallback:document.querySelector('#input-count').labels[0].firstChild.textContent,
      hints:document.querySelectorAll('#run-form .field-hint').length};`);
    assert.deepEqual(labels,{label:'Download links',placeholder:'One item per line',fallback:'count',hints:0});

    await js("const set=(id,value,proto,event)=>{const field=document.querySelector(id);Object.getOwnPropertyDescriptor(proto,'value').set.call(field,value);field.dispatchEvent(new Event(event,{bubbles:true}));};set('#input-urls','https://example.test/a\\nhttps://example.test/b',HTMLTextAreaElement.prototype,'input');set('#input-path','/download',HTMLInputElement.prototype,'input');set('#input-tool','2',HTMLSelectElement.prototype,'change');");
    await click('#run-submit');
    await eventually(()=>js('return document.querySelector("#input-urls")?.getAttribute("aria-invalid")==="true"&&!document.querySelector("#input-urls").disabled'),'parameter rejection restores editable fields');
    assert.equal(await js('return document.activeElement.id'),'input-urls');
    assert.deepEqual(submitted.at(-1).inputs,{urls:['https://example.test/a','https://example.test/b'],path:'/download',tool:'PikPak',media:['video'],operation:'copy',enabled:false,count:60});
    const displayed=await js("return [...document.querySelectorAll('#input-media input')].map(e=>[e.value,e.labels[0].textContent.trim(),e.checked]);");
    assert.deepEqual(displayed,[['video','Video',true],['audio','Audio',false],['subtitles','Subtitles',false]]);
    await click('#input-media input[value=video]');
    await click('#run-submit');
    await eventually(()=>js('return document.activeElement?.id==="input-media" && document.querySelector("#input-media")?.getAttribute("aria-invalid")==="true"'),'explicit empty array remains rejected and focusable');
    assert.deepEqual(submitted.at(-1).inputs.media,[]);
    await click('#input-media input[value=audio]');
    await click('#input-media input[value=subtitles]');
    const typedShot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'-typed.png'),Buffer.from(typedShot.data,'base64'));
    await js("const field=document.querySelector('#input-urls');Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype,'value').set.call(field,'https://example.test/c');field.dispatchEvent(new Event('input',{bubbles:true}));");
    await click('#run-submit');
    await eventually(()=>js('return !document.querySelector("[role=dialog]")'),'typed submitted');
    assert.notEqual(submitted.at(-1).idempotency_key,submitted.at(-2).idempotency_key);
    assert.deepEqual(submitted.at(-1).inputs,{urls:['https://example.test/c'],path:'/download',tool:'PikPak',media:['audio','subtitles'],operation:'copy',enabled:false,count:60});
    await eventually(()=>js('return ![...document.querySelectorAll("button")].find(b=>b.getAttribute("aria-label")==="Search workflows").disabled'),'run refresh complete');
    await click('button[aria-label="Search workflows"]');
    assert.equal(await js('return document.activeElement.type'),'search');
    if(width===1280&&theme==='light'){
      assert.ok(await js(`const r=s=>document.querySelector(s).getBoundingClientRect(),form=r('header form'),list=r('#workflow-list');
        return form.left===list.left&&form.right===list.right;`),'search spans the same width as the grid');
      await js(`const field=document.querySelector('input[type=search]');
        Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(longDialogName)});
        field.dispatchEvent(new Event('input',{bubbles:true}));`);
      const expected=initialOrder.filter(id=>['download','held','pending','scheduled','unknown'].includes(id));
      await eventually(()=>js(`return JSON.stringify([...document.querySelectorAll('[data-workflow-id]')].map(e=>e.dataset.workflowId))===${JSON.stringify(JSON.stringify(expected))}`),
        'wide search keeps matching task and existing active work in order');
    }
    await click('button[aria-label="Close search"]');
    assert.equal(await js('return !document.querySelector("input[type=search]")'),true);
    await eventually(()=>js(`return JSON.stringify([...document.querySelectorAll('[data-workflow-id]')].map(e=>e.dataset.workflowId))===${JSON.stringify(JSON.stringify(initialOrder))}`),
      'closing search restores the same workflow order');
    assert.deepEqual(unexpected,[]);
    const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'.png'),Buffer.from(shot.data,'base64'));
    if([320,390,1280].includes(width)){
      const effects=submitted.length;
      const method=width<768?'touch':'Enter';
      await openClock('scheduled',method);
      assert.match(await clockDetail(),/16:00.*Asia\/Shanghai/);
      const clockShot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
      await writeFile(join(output,'cron-'+width+'-'+theme+'.png'),Buffer.from(clockShot.data,'base64'));
      await closeClock(width<768?'outside':'Escape');
      if(width===1280){
        await openClock('scheduled','Space');await closeClock('Escape');
      }
      assert.equal(submitted.length,effects,'Cron controls do not start a Run');
    }
    console.log(width,theme,'PASS');
  }
  await cdp('Emulation.setTimezoneOverride',{timezoneId:'America/Los_Angeles'});
  await cdp('Emulation.setLocaleOverride',{locale:'en-US'});
  await call('/url','POST',{url:'http://127.0.0.1:'+server.address().port});
  await eventually(()=>js('return document.querySelectorAll(\".workflow-row\").length===13'),'Los Angeles inventory');
  const la=await js(`const item=id=>document.querySelector('[data-workflow-id="'+id+'"] [data-trigger-type=cron]');
    return {date:item('la-date').getAttribute('aria-label'),dateTitle:item('la-date').getAttribute('aria-label'),
      before:item('la-before').getAttribute('aria-label'),beforeTitle:item('la-before').getAttribute('aria-label'),
      after:item('la-after').getAttribute('aria-label'),afterTitle:item('la-after').getAttribute('aria-label')};`);
  assert.ok(la.date.includes('December 17')&&la.date.includes('5:00 PM'),'UTC-to-local conversion crosses the Los Angeles calendar date');
  assert.ok(la.dateTitle.includes('America/Los_Angeles'));
  assert.ok(la.before.includes('1:30 AM')&&la.beforeTitle.includes('PST'));
  assert.ok(la.after.includes('3:30 AM')&&la.afterTitle.includes('PDT'));

  await cdp('Emulation.setTimezoneOverride',{timezoneId:'Europe/Berlin'});
  await call('/url','POST',{url:'http://127.0.0.1:'+server.address().port});
  await eventually(()=>js('return document.querySelectorAll(\".workflow-row\").length===13'),'Berlin inventory');
  const berlin=await js(`const item=id=>document.querySelector('[data-workflow-id="'+id+'"] [data-trigger-type=cron]');
    return {before:item('berlin-before').getAttribute('aria-label'),beforeTitle:item('berlin-before').getAttribute('aria-label'),
      after:item('berlin-after').getAttribute('aria-label'),afterTitle:item('berlin-after').getAttribute('aria-label')};`);
  assert.ok(berlin.before.includes('1:30 AM')&&berlin.beforeTitle.includes('GMT+1')&&berlin.beforeTitle.includes('Europe/Berlin'));
  assert.ok(berlin.after.includes('3:30 AM')&&berlin.afterTitle.includes('GMT+2')&&berlin.afterTitle.includes('Europe/Berlin'));
  await cdp('Emulation.setTimezoneOverride',{timezoneId:'UTC'});
  await cdp('Emulation.setLocaleOverride',{locale:'en-US'});
  await call('/url','POST',{url:'http://127.0.0.1:'+server.address().port});
  await eventually(()=>js('return document.querySelectorAll(\".workflow-row\").length===13'),'UTC inventory');
  const utc=await js(`const item=document.querySelector('[data-workflow-id=scheduled] [data-trigger-type=cron]');
    return {text:item.getAttribute('aria-label'),title:item.getAttribute('aria-label')};`);
  const utcDate=new Intl.DateTimeFormat('en-US',{month:'2-digit',day:'2-digit',timeZone:'UTC'}).format(new Date(scheduledAt));
  assert.ok(utc.text.includes('December 17')&&utc.text.includes('8:00 AM'),'08:00 UTC stays 08:00 in a UTC browser');
  assert.ok(utc.title.includes('UTC'),'the accessible Cron time identifies the UTC browser zone');
  console.log('Asia/Shanghai, UTC, Los Angeles date/DST, and Berlin DST conversions PASS');
  const browserLogs=await call('/log','POST',{type:'browser'});
  assert.deepEqual(browserLogs.filter(log=>/Content Security Policy|Uncaught (?:Error|TypeError|ReferenceError)/i.test(log.message)),[]);
  await cdp('Network.setCacheDisabled',{cacheDisabled:true});
  const url='http://127.0.0.1:'+server.address().port;
  const beforeStale=reads;
  staleAsset=true;await call('/url','POST',{url});
  await eventually(()=>js('return document.getElementById("portal-assets-error")?.hidden===false'),'old versioned resource recovery');
  assert.equal(await js('return document.getElementById("root").hidden'),true);
  assert.equal(reads,beforeStale,'old asset must not replay any Owner API call');
  staleAsset=false;await click('#portal-assets-error a');
  await eventually(()=>js('return document.querySelectorAll(".workflow-row").length===13'),'explicit reload obtains new build');
  const beforeSignedOut=reads;signedIn=false;
  await call('/url','POST',{url});
  await eventually(()=>js('return [...document.querySelectorAll("a")].some(a=>a.textContent==="Sign in with Clerk")'),'signed out');
  assert.equal(reads,beforeSignedOut,'signed-out page must not call Owner API');
  signedIn=true;
  console.log('Stale asset reload and signed-out bootstrap PASS');
  stopScenario=true;
  const ubuntuInSessions=()=>js('return !!document.querySelector("#workflow-sessions [data-workflow-id=ubuntu]")&&!document.querySelector("#workflow-tasks")');
  for(const state of ['starting','stopping']){
    stopObservedState=state;
    await call('/url','POST',{url});
    await eventually(()=>js('return document.querySelector("[data-control-workflow=ubuntu]")?.dataset.mode==="operation"'),'transitional Singleton '+state);
    assert.equal(await ubuntuInSessions(),true,state+' Session remains in Sessions');
  }
  stopObservedState='ready';
  await call('/url','POST',{url});
  await eventually(()=>js('return document.querySelector("[data-control-workflow=ubuntu]")?.getAttribute("aria-checked")==="true"'),'Ready Stop control');
  assert.equal(await ubuntuInSessions(),true,'Ready Session remains in Sessions');
  await click('[data-control-workflow=ubuntu]');
  await eventually(()=>js('return document.querySelector("[data-control-workflow=ubuntu]")?.dataset.unknown==="true"'),'unknown original Stop');
  assert.equal(await ubuntuInSessions(),true,'Unknown Session remains in Sessions');
  assert.equal(await js('return !!document.querySelector("[role=dialog]")'),false,'Ready switch stops directly');
  assert.equal(stopCommands.length,1);
  const original=await js('return JSON.parse(sessionStorage.getItem("workflow-owner-stop:fixture-attempt:42:1"))');
  assert.equal(original.operation_id,stopCommands[0].operation_id);
  await call('/url','POST',{url});
  await eventually(()=>js('return document.querySelector("[data-control-workflow=ubuntu]")?.dataset.unknown==="true"'),'reload retains unknown Stop');
  await click('[data-control-workflow=ubuntu]');
  await eventually(()=>js('return [...document.querySelectorAll("[role=dialog] button")].some(b=>b.textContent==="Check stop result"&&!b.disabled)'),'exact Stop recovery control');
  const check=Object.values(await call('/element','POST',{using:'xpath',value:'//*[@role="dialog"]//button[normalize-space(.)="Check stop result"]'}))[0];
  await call('/element/'+check+'/click','POST',{});
  await eventually(()=>js('return document.querySelector("[data-control-workflow=ubuntu]")?.getAttribute("aria-checked")==="false"'),'confirmed physical termination');
  assert.equal(await ubuntuInSessions(),true,'Stopped Session remains in Sessions');
  await eventually(()=>js(`const slots=[...document.querySelectorAll('#session-slots > li')];
    return slots.length===4&&slots.every(e=>e.dataset.tone==='empty'&&e.dataset.occupied==='false'&&
      getComputedStyle(e).backgroundImage==='none'&&getComputedStyle(e).borderTopWidth==='0px');`),'Stopped Session shows four empty solid slot indicators');
  assert.deepEqual(stopCommands.map(c=>c.action),['request-stop','operation-status','read-output']);
  assert.ok(stopCommands.every(c=>c.attempt_id===stopSession.attempt_id&&c.operation_id===original.operation_id));
  console.log('Direct Stop and exact original-operation recovery after reload PASS');
  stopScenario=false;groupSearchScenario=true;
  await call('/url','POST',{url});
  await eventually(()=>js('return !!document.querySelector("#workflow-sessions [data-workflow-id=group-session]")&&!!document.querySelector("#workflow-tasks [data-workflow-id=group-task]")'),'ready grouped search fixture');
  assert.equal(await js('return !!document.querySelector("[data-workflow-id=group-task] [data-trigger-type=cron]")&&!document.querySelector("[data-control-workflow=group-task]")&&!!document.querySelector("[data-control-workflow=group-session]")'),true,'automatic-only workflow retains trigger marker without exposing a Run control');
  await openClock('group-task','click');assert.match(await clockDetail(),/Next time unavailable/);await closeClock();
  await click('button[aria-label="Search workflows"]');
  const groupSearchState=()=>js(`const q=s=>document.querySelector(s);
    return {sessions:q('#workflow-sessions')!==null,tasks:q('#workflow-tasks')!==null,slots:q('#session-slots')!==null,
      empty:[...document.querySelectorAll('p')].filter(p=>p.textContent==='No workflows found.').length};`);
  for(const [query,expected] of [
    ['group-session',{sessions:true,tasks:false,slots:true,empty:0}],
    ['group-task',{sessions:false,tasks:true,slots:false,empty:0}],
    ['Pair',{sessions:true,tasks:true,slots:true,empty:0}],
    ['no-such-workflow',{sessions:false,tasks:false,slots:false,empty:1}],
  ]){
    await js(`const field=document.querySelector('input[type=search]');
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(field,${JSON.stringify(query)});
      field.dispatchEvent(new Event('input',{bubbles:true}));`);
    await eventually(async()=>{
      const actual=await groupSearchState();
      return Object.entries(expected).every(([key,value])=>actual[key]===value);
    },'grouped search: '+query);
  }
  await click('button[aria-label="Close search"]');
  await eventually(async()=>{const state=await groupSearchState();return state.sessions&&state.tasks&&state.slots&&state.empty===0;},'close search restores both groups');
  console.log('Stable Session grouping and shared search PASS');
  groupSearchScenario=false;detailScenario="failed";
  await cdp('Emulation.setDeviceMetricsOverride', { width:320, height:844, deviceScaleFactor:1, mobile:true });
  await call('/url','POST',{url});
  await eventually(()=>js('return !!document.querySelector("[data-control-workflow=details]")'),'failed Run fixture');
  assert.equal(await js('return !!document.querySelector("#workflow-tasks [data-workflow-id=details]")&&!document.querySelector("#workflow-sessions,#session-slots")'),true,'Task-only inventory hides Sessions and its capacity indicators');
  await click('[data-control-workflow=details]');
  await eventually(()=>js('return document.querySelector("[role=dialog]")?.textContent.includes("Fixture task report: upload rejected")'),'original terminal Task report');
  await checkDialogName();
  await checkLongDialog();
  assert.ok(await js('return document.querySelector("[role=dialog]").textContent.includes("Failed")'));
  assert.equal(await js('return [...document.querySelectorAll("[role=dialog] button")].some(b=>b.textContent==="Cancel")'),false);
  assert.equal(await js('return document.querySelector("[role=dialog]").textContent.includes("old-history")'),false);
  detailScenario="running";await call('/url','POST',{url});
  await eventually(()=>js('return !!document.querySelector("[data-control-workflow=details]")'),'active Run fixture');
  await click('[data-control-workflow=details]');
  await eventually(()=>js('return !!document.querySelector("[role=dialog] details")'),'active Steps disclosure');
  assert.equal(await js('return document.querySelector("[role=dialog] details").open'),false);
  await click('[role=dialog] summary');assert.equal(await js('return document.querySelector("[role=dialog] details").open'),true);
  const cancel=Object.values(await call('/element','POST',{using:'xpath',value:'//*[@role="dialog"]//button[normalize-space(.)="Cancel"]'}))[0];
  await call('/element/'+cancel+'/click','POST',{});
  await eventually(()=>js('return !document.querySelector("[role=dialog]")'),'cancelled Run confirmed');
  assert.deepEqual(detailCalls.filter(c=>c.path==="/owner-api/cancel").map(c=>c.body),[{run_id:"detail-run",step_id:"task"}]);
  assert.equal(detailCalls.some(c=>c.path==="/owner-api/result"||c.body.run_id==="old-history"),false);
  console.log('Terminal Task summary and exact active Step cancellation PASS');

  const cases=widths.length*themes.length;
  console.log(`${cases}/${cases} Workflow Chromium viewport/theme cases passed in `+((performance.now()-started)/1000).toFixed(2)+'s; screenshots: '+output);
} finally {
  if (sid) await wd('/session/'+sid,'DELETE').catch(()=>{});
  driver?.kill();
  server.close();
}
