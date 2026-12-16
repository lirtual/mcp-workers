// Local Chromium smoke for the real Owner page, using only synthetic loopback data.
// Run on a development host with Chromium and a matching chromedriver on PATH.
import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleOwnerUi } from '../src/owner-ui.ts';
import { handleConfigurationAdmin } from '../src/configuration-admin.ts';
import { MemoryBucket } from './configuration-fixture.ts';
import { generateX25519Identity,identityToRecipient,Decrypter } from 'age-encryption';
import { readFile } from 'node:fs/promises';

const task = (id, name, extra = {}) => ({
  workflow_id: id, name, state: 'active', published_version_id: 'fixture-version',
  published_run_interface: { kind: 'generic', inputs: {} },
  recent_runs: [], active_runs: [], session_runs: [], active_sessions: [], ...extra,
});
const workflows = [
  task('long', 'Extremely-long-workflow-name-'.repeat(5)),
  task('ubuntu', 'Ubuntu', { is_singleton_session: true, published_run_interface: {
    kind: 'generic', inputs: { duration_minutes: { type: 'integer', description: 'Session lifetime (minutes)', default: 300, minimum: 1, maximum: 300 } },
  }}),
  task('paused', 'Paused task', { state: 'paused' }),
  task('pending', 'Pending task'), task('unknown', 'Unknown task'),
  task('held', 'Held session'),
  task('download', 'Cloud download', {published_run_interface:{kind:'generic',undeclared_input_policy:'reject',inputs:{
    urls:{type:'array',description:'Download links',items:{type:'string',minLength:1},minItems:1,required:true},
    path:{type:'string',description:'Destination',required:true,minLength:1,examples:['/Storage/Folder']},
    tool:{type:'string',enum:['aria2','PikPak'],default:'aria2'},
    operation:{type:'string',enum:['copy','move'],default:'copy'},
    enabled:{type:'boolean',default:false},
    count:{type:'integer',minimum:1,maximum:300,default:60},
    date:{type:'string',format:'date'},
  }}}),
];
const active_runs = [
  { workflow_id: 'pending', name: 'Pending task', run_id: 'p1', start_state: 'started', recorded_outcome: 'running' },
  { workflow_id: 'unknown', name: 'Unknown task', run_id: 'u1', start_state: 'start_unknown' },
];
const active_sessions = [1, 2, 3, 4].map(slot => ({
  workflow_id: 'held', name: 'Held session', run_id: 'held-' + slot, slot, recorded_state: 'ready',
  deadline_at: [Date.now() + 3600000, Date.now() + 1200000, Date.now() - 1, null][slot - 1],
}));
let configurationEnv, configurationRecovery;
let unexpected = [];
let reads = 0;
const submitted=[];
const server = createServer(async (req, res) => {
  try {
    if (req.url === '/mock-clerk.js') {
      res.writeHead(200, { 'content-type': 'application/javascript' });
      return res.end("globalThis.Clerk={session:{getToken:async()=> 'fixture'},load:async()=>{},isSignedIn:true};");
    }
    if (req.url === '/favicon.ico') { res.writeHead(204); return res.end(); }
    if (req.url === '/' || req.url === '/configuration') {
      const page = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org'+req.url), {});
      const html = (await page.text()).replace(/"sdk":"[^"]+"/, '"sdk":"/mock-clerk.js"');
      assert.ok(html.includes('"sdk":"/mock-clerk.js"'));
      res.writeHead(page.status, Object.fromEntries(page.headers)); return res.end(html);
    }
    let raw = ''; for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw || '{}');
    if(req.method==='POST' && req.url.startsWith('/owner-api/configuration/')){
      assert.equal(req.headers.authorization,'Bearer fixture');
      const response=await handleConfigurationAdmin(req.url,body,configurationEnv);
      res.writeHead(response.status,Object.fromEntries(response.headers));return res.end(Buffer.from(await response.arrayBuffer()));
    }
    let result;
    if (req.method === 'POST' && req.url === '/owner-api/inventory') {
      reads++;
      result = { workflows: workflows.filter(w => !body.query || w.name.toLowerCase().includes(body.query.toLowerCase())), active_runs, active_sessions };
    } else if (req.method === 'POST' && req.url === '/owner-api/workflow' && ['ubuntu','download','long'].includes(body.workflow_id)) {
      reads++; result = {...workflows.find(w => w.workflow_id === body.workflow_id),...(body.idempotency_key?{run_recovery:null}:{})};
    } else if(req.method==='POST'&&req.url==='/owner-api/run'&&body.workflow_id==='long'){
      await new Promise(resolve=>setTimeout(resolve,500));
      result={run_id:'fixture-long',status:'queued'};
    } else if(req.method==='POST'&&req.url==='/owner-api/status'&&body.run_id==='fixture-long'){
      result={run_id:'fixture-long',status:'succeeded',steps:[],sessions:[]};
    } else if(req.method==='POST'&&req.url==='/owner-api/run'&&body.workflow_id==='download'){
      submitted.push(body);
      if(submitted.length%2===1){res.writeHead(422,{'content-type':'application/json'});return res.end(JSON.stringify({error:'invalid_input_constraint',field:'urls'}));}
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
    browserName: 'chrome', 'goog:chromeOptions': { prefs: {'download.default_directory':output,'download.prompt_for_download':false}, binary: execFileSync('which', ['chromium'], { encoding: 'utf8' }).trim(), args: [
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
  for (const width of [320, 390, 768, 1200]) for (const theme of ['light', 'dark']) {
    await cdp('Emulation.setDeviceMetricsOverride', { width, height: 844, deviceScaleFactor: 1, mobile: width < 768 });
    await cdp('Emulation.setEmulatedMedia', { features: [{ name: 'prefers-color-scheme', value: theme }] });
    await call('/url', 'POST', { url: 'http://127.0.0.1:' + server.address().port });
    await eventually(() => js('return document.querySelectorAll(".workflow-row").length===7 && !document.querySelector("[data-control-workflow=ubuntu]").disabled'), 'inventory');
    const layout = await js(`
      const q=s=>document.querySelector(s), rect=e=>e.getBoundingClientRect();
      const rows=[...document.querySelectorAll('.workflow-row')], b=q('[data-control-workflow=long]'), r=rect(b), i=rect(b.firstElementChild);
      const canvas=document.createElement('canvas');canvas.width=canvas.height=1;const ctx=canvas.getContext('2d');
      function lum(color){ctx.clearRect(0,0,1,1);ctx.fillStyle=color;ctx.fillRect(0,0,1,1);return [...ctx.getImageData(0,0,1,1).data].slice(0,3).map(v=>v/255).map(v=>v<=.04045?v/12.92:((v+.055)/1.055)**2.4).reduce((s,v,k)=>s+v*[.2126,.7152,.0722][k],0);}
      const off=q('[data-control-workflow=ubuntu]');
      const contrast=(a,c)=>(Math.max(a,c)+.05)/(Math.min(a,c)+.05);
      const track=lum(getComputedStyle(b,'::before').backgroundColor);
      const icon=lum(getComputedStyle(b.querySelector('path')).fill);
      const offTrack=lum(getComputedStyle(off,'::before').backgroundColor);
      const thumb=lum(getComputedStyle(off,'::after').backgroundColor);
      return { viewport:innerWidth, scroll:document.documentElement.scrollWidth,
        rows:rows.map(row=>({left:rect(row).left,right:rect(row).right,height:rect(row).height,button:rect(row.lastElementChild).width,touch:rect(row.lastElementChild).height})),
        center:[i.x+i.width/2-r.x-r.width/2,i.y+i.height/2-r.y-r.height/2],
        target:document.elementFromPoint(i.x+i.width/2,i.y+i.height/2)===b,
        runContrast:contrast(icon,track), thumbContrast:contrast(thumb,offTrack),
        slots:[...q('#session-slots').children].map(e=>e.dataset.tone),
        markers:[...document.querySelectorAll('.workflow-slot-marker')].map(e=>e.dataset.tone),
        pending:q('[data-control-workflow=pending]').dataset.pending,
        unknown:q('[data-control-workflow=unknown]').dataset.unknown,
        paused:q('[data-control-workflow=paused]').disabled };`);
    assert.equal(await js('return document.querySelector(".portal-nav [aria-current=page]").textContent'),'Workflows');
    assert.equal(layout.viewport, width); assert.ok(layout.scroll <= width, 'viewport overflow');
    assert.ok(layout.rows.every(row=>row.left>=0&&row.right<=width&&row.touch>=44&&row.button===layout.rows[0].button&&row.height===layout.rows[0].height), 'row/control geometry');
    assert.ok(layout.center.every(n=>Math.abs(n)<1)&&layout.target, 'icon alignment and hit target');
    if (theme === 'light') {
      assert.ok(layout.runContrast >= 3, 'light Run icon/track contrast');
      assert.ok(layout.thumbContrast >= 3, 'light off-switch thumb/track contrast');
    }
    assert.deepEqual(layout.slots,['green','yellow','red','unknown']); assert.deepEqual(layout.markers,layout.slots);
    assert.equal(layout.pending,'true'); assert.equal(layout.unknown,'true'); assert.ok(layout.paused);
    const before = reads;
    await click('[data-workflow-id=long]');
    assert.equal(reads,before,'workflow name must be inert');
    const listTop=await js('return document.querySelector("#workflow-list").getBoundingClientRect().top');
    await click('[data-control-workflow=long]');
    await eventually(()=>js('return document.querySelector("[data-control-workflow=long]").disabled'),'direct task submission');
    assert.equal(await js('return document.querySelector("#workflow-list").getBoundingClientRect().top'),listTop,'direct task submission must not shift inventory');
    assert.equal(await js('return document.querySelector("[data-control-workflow=long]").dataset.pending'),'true','direct task control shows pending');
    assert.equal(await js('return document.querySelector("#workflow-detail").open'),false,'no parameter dialog for parameterless task');
    await eventually(()=>js('return !document.querySelector("[data-control-workflow=long]").disabled && document.querySelector("[data-control-workflow=long]").dataset.pending!=="true"'),'direct task completion');
    assert.equal(await js('return document.querySelector("#workflow-list").getBoundingClientRect().top'),listTop,'direct task completion must not shift inventory');
    assert.equal(await js('return document.querySelector("#feedback").textContent'),'','no duplicate success feedback');

    if (width < 768) {
      const point = await js('const r=document.querySelector("[data-control-workflow=ubuntu]").getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};');
      await cdp('Input.dispatchTouchEvent', {type:'touchStart',touchPoints:[point]});
      await cdp('Input.dispatchTouchEvent', {type:'touchEnd',touchPoints:[]});
    } else await click('[data-control-workflow=ubuntu]');
    await eventually(()=>js('return document.querySelector("#workflow-detail").open && document.querySelector("#input-duration_minutes")?.value==="300"'),'parameter dialog');
    assert.equal(await js('return document.activeElement.id'),'workflow-title');
    const form=await js(`const input=document.querySelector('#input-duration_minutes'),label=input.labels[0];
      return {label:label.textContent.trim(),value:input.value,placeholder:input.placeholder,
        min:input.min,max:input.max,hints:document.querySelectorAll('#run-inputs .field-hint').length,
        controls:label.querySelectorAll('input').length};`);
    assert.deepEqual(form,{label:'Session lifetime (minutes)',value:'300',placeholder:'1–300',min:'1',max:'300',hints:0,controls:1});
    assert.deepEqual(await js(`const field=document.querySelector('#input-duration_minutes');
      field.value='';const empty=field.matches(':placeholder-shown');
      field.value='301';const overflow=field.validity.rangeOverflow;field.value='300';
      return {empty,overflow,valid:field.validity.valid};`),{empty:true,overflow:true,valid:true});

    const screenshot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'-parameters.png'),Buffer.from(screenshot.data,'base64'));
    if (theme === 'dark') await call('/actions','POST',{actions:[{type:'key',id:'keyboard',actions:[{type:'keyDown',value:'\uE00C'},{type:'keyUp',value:'\uE00C'}]}]});
    else await click('[data-action=close-dialog]');
    assert.equal(await js('return document.querySelector("#workflow-detail").open'),false);
    assert.equal(await js('return document.activeElement.dataset.controlWorkflow'),'ubuntu');
    await click('[data-control-workflow=download]');
    await eventually(()=>js('return document.querySelector("#workflow-detail").open && document.querySelector("#input-urls")?.tagName==="TEXTAREA"'),'typed parameters');
    const native=await js('const q=s=>document.querySelector(s);return {json:!!q("#json-inputs"),tool:q("#input-tool").selectedOptions[0].textContent,count:q("#input-count").value,min:q("#input-count").min,max:q("#input-count").max,date:q("#input-date").type,scroll:document.documentElement.scrollWidth};');
    assert.deepEqual(native,{json:false,tool:'Aria2',count:'60',min:'1',max:'300',date:'date',scroll:width});
    const choices=await js(`const q=s=>document.querySelector(s),op=q('#input-operation'),dest=q('#input-path');
      return {operation:[...op.options].map(x=>x.textContent),selected:op.selectedOptions[0].textContent,
        tool:[...q('#input-tool').options].map(x=>x.textContent),example:dest.placeholder,empty:dest.matches(':placeholder-shown'),value:dest.value};`);
    assert.deepEqual(choices,{operation:['Copy','Move'],selected:'Copy',tool:['Aria2','PikPak'],example:'/Storage/Folder',empty:true,value:''});
    const labels=await js(`const field=document.querySelector('#input-urls');
      return {label:field.labels[0].firstChild.textContent,placeholder:field.placeholder,
      fallback:document.querySelector('#input-count').labels[0].firstChild.textContent,
      hints:document.querySelectorAll('#run-inputs .field-hint').length};`);
    assert.deepEqual(labels,{label:'Download links',placeholder:'One item per line',fallback:'count',hints:0});

    await js("document.querySelector('#input-urls').value='https://example.test/a\\nhttps://example.test/b';document.querySelector('#input-path').value='/download';document.querySelector('#input-tool').value='2';");
    await click('#run-submit');
    await eventually(()=>js('return document.querySelector("#input-urls")?.getAttribute("aria-invalid")==="true"&&!document.querySelector("#input-urls").disabled'),'parameter rejection restores editable fields');
    assert.equal(await js('return document.activeElement.id'),'input-urls');
    assert.deepEqual(submitted.at(-1).inputs,{urls:['https://example.test/a','https://example.test/b'],path:'/download',tool:'PikPak',operation:'copy',enabled:false,count:60});
    const typedShot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'-typed.png'),Buffer.from(typedShot.data,'base64'));
    await js("const field=document.querySelector('#input-urls');field.value='https://example.test/c';field.dispatchEvent(new Event('input',{bubbles:true}));");
    await click('#run-submit');
    await eventually(()=>js('return !document.querySelector("#workflow-detail").open'),'typed submitted');
    assert.notEqual(submitted.at(-1).idempotency_key,submitted.at(-2).idempotency_key);
    assert.deepEqual(submitted.at(-1).inputs,{urls:['https://example.test/c'],path:'/download',tool:'PikPak',operation:'copy',enabled:false,count:60});
    await eventually(()=>js('return !document.querySelector("#search-toggle").disabled'),'run refresh complete');
    await click('#search-toggle');
    assert.equal(await js('return document.activeElement.id'),'search');
    await click('[data-action=close-search]');
    assert.equal(await js('return document.querySelector("#search-form").hidden'),true);
    assert.deepEqual(unexpected,[]);
    const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});
    await writeFile(join(output,width+'-'+theme+'.png'),Buffer.from(shot.data,'base64'));
    console.log(width,theme,'PASS');
  }
  console.log('8/8 Workflow Chromium cases passed');
  for (const width of [320,390,1200]) for (const theme of ['light','dark']) {
    const bucket=new MemoryBucket();
    configurationRecovery=await generateX25519Identity();
    configurationEnv={CONFIGURATION_BUCKET:bucket,CONFIGURATION_AGE_IDENTITY:await generateX25519Identity(),CONFIGURATION_RECOVERY_RECIPIENT:await identityToRecipient(configurationRecovery)};
    const origin='http://127.0.0.1:'+server.address().port;
    const visible=selector=>js('return Boolean(document.querySelector('+JSON.stringify(selector)+')?.getClientRects().length)');
    const waitVisible=selector=>eventually(()=>visible(selector),selector);
    const value=(selector,v)=>js('const e=document.querySelector('+JSON.stringify(selector)+');e.value='+JSON.stringify(v)+';e.dispatchEvent(new Event("change",{bubbles:true}));');
    const waitSaved=()=>eventually(()=>js('return document.querySelector("#status").textContent==="Saved."&&!document.querySelector("#export").disabled'),'save and reload');
    const confirmClick=async selector=>{await click(selector);await call('/alert/accept','POST',{});await waitSaved();};
    const setScope=async (trigger,name)=>{await click(trigger);await waitVisible('#scope-dialog');await value('#scope-name',name);await click('#scope-submit');await waitSaved();};
    const capture=async name=>{assert.ok(await js('return document.documentElement.scrollWidth<=document.documentElement.clientWidth'),'configuration viewport overflow');const shot=await cdp('Page.captureScreenshot',{format:'png',fromSurface:true});await writeFile(join(output,width+'-'+theme+'-configuration-'+name+'.png'),Buffer.from(shot.data,'base64'));};
    await cdp('Emulation.setDeviceMetricsOverride',{width,height:844,deviceScaleFactor:1,mobile:width<768});
    await cdp('Emulation.setEmulatedMedia',{features:[{name:'prefers-color-scheme',value:theme}]});
    await call('/url','POST',{url:origin+'/configuration'});
    await waitVisible('#initialize');assert.equal(await visible('#manager'),false);
    assert.equal(await js('return document.querySelector(".portal-nav [aria-current=page]").textContent'),'Configuration');
    await click('#initialize');await waitVisible('#first-project');
    assert.equal(await visible('#project'),false);assert.equal(await visible('#environment'),false);assert.equal(await visible('#add'),false);
    await capture('empty');
    await setScope('#first-project','Personal');await waitVisible('#first-environment');
    assert.equal(await visible('#environment'),false);assert.equal(await visible('#project'),true);
    await capture('project');
    await setScope('#first-environment','Development');await waitVisible('#first-entry');
    assert.equal(await visible('#search'),false);
    await click('#first-entry');await waitVisible('#editor');
    await value('#name','REGION');await value('#value','dev');await click('#entry-form button[type=submit]');await waitSaved();
    await waitVisible('#search');assert.equal(await js('return document.querySelector("#entries").textContent.includes("dev")'),true);
    await click('#add');await value('#kind','secret');await value('#name','KEY');await value('#value','synthetic\nsecret 中文');await click('#entry-form button[type=submit]');await waitSaved();
    assert.equal(await js('return document.body.innerText.includes("synthetic")'),false);
    await click('#entries .entry-row:first-child button');assert.equal(await js('return document.querySelector("#value").value'),'');
    assert.equal(await js('return document.querySelector("#value").required'),true);
    await value('#value','updated\nsecret');await click('#entry-form button[type=submit]');await waitSaved();
    await js('const e=document.querySelector("#search");e.value="REGION";e.dispatchEvent(new Event("input",{bubbles:true}));');
    assert.equal(await js('return document.querySelectorAll("#entries .entry-row").length'),1);
    await js('const e=document.querySelector("#search");e.value="";e.dispatchEvent(new Event("input",{bubbles:true}));');
    await click('summary[aria-label="Manage environment"]');await setScope('#create-environment','Production');await waitVisible('#first-entry');
    await click('#entry-manager details summary');await value('#import-value',JSON.stringify([{kind:'variable',name:'REGION',value:'prod'},{kind:'secret',name:'KEY',value:'prod-secret'}]));await confirmClick('#import');
    await value('#environment','Development');assert.equal(await js('return document.querySelector("#entries").innerText.includes("dev")'),true);
    await capture('ready');
    await cdp('Browser.setDownloadBehavior',{behavior:'allow',downloadPath:output});
    await click('#export');await eventually(()=>js('return document.querySelector("#status").textContent==="Encrypted file exported."'),'export');
    let encrypted;await eventually(async()=>{try{encrypted=await readFile(join(output,'configuration.age'));return true;}catch{return false;}},'download');
    const decoder=new Decrypter();decoder.addIdentity(configurationRecovery);
    const restored=JSON.parse(await decoder.decrypt(new Uint8Array(encrypted),'text'));
    assert.equal(restored.projects[0].environments[0].secrets.KEY,'updated\nsecret');
    assert.equal(restored.projects[0].environments[1].variables.REGION,'prod');
    await (await import('node:fs/promises')).unlink(join(output,'configuration.age'));
    const inventory=await (await handleConfigurationAdmin('/owner-api/configuration/inventory',{},configurationEnv)).json();
    const result=await handleConfigurationAdmin('/owner-api/configuration/mutate',{etag:inventory.etag,change:{operation:'set_entry',project:'Personal',environment:'Development',mode:'replace',entry:{kind:'variable',name:'REGION',value:'concurrent'}}},configurationEnv);
    assert.equal(result.status,200);
    await click('#add');await value('#name','OTHER');await value('#value','stale');await click('#entry-form button[type=submit]');await waitVisible('#reload');
    assert.equal(await visible('#manager'),false);assert.equal(await js('return document.querySelector("#editor").open'),false);
    await click('#reload');await waitVisible('#search');assert.equal(await js('return document.querySelector("#entries").innerText.includes("concurrent")'),true);
    await click('summary[aria-label="Manage environment"]');await setScope('#rename-environment','Dev');
    await click('summary[aria-label="Manage project"]');await setScope('#rename-project','Home');
    await confirmClick('#entries .entry-row:first-child button:last-child');assert.equal(await js('return document.querySelectorAll("#entries .entry-row").length'),1);
    await click('summary[aria-label="Manage environment"]');await confirmClick('#remove-environment');
    await click('summary[aria-label="Manage project"]');await confirmClick('#remove-project');await waitVisible('#first-project');
    bucket.failRead=true;await call('/url','POST',{url:origin+'/configuration'});await waitVisible('#reload');assert.equal(await visible('#manager'),false);
    bucket.failRead=false;await click('#reload');await waitVisible('#first-project');
    await click('.portal-nav a[href="/"]');await eventually(()=>js('return document.querySelectorAll(".workflow-row").length===7'),'navigation back');
    assert.deepEqual(unexpected,[]);
    console.log(width,theme,'Configuration PASS');
  }
  console.log('6/6 Configuration Chromium cases passed');
  console.log('14/14 real Chromium cases passed in '+((performance.now()-started)/1000).toFixed(2)+'s; screenshots: '+output);
} finally {
  if (sid) await wd('/session/'+sid,'DELETE').catch(()=>{});
  driver?.kill();
  server.close();
}
