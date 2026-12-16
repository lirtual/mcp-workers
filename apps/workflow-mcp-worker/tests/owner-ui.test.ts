import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { handleOwnerUi, isOwnerUiPath } from '../src/owner-ui.ts';
import type { Env } from '../src/store.ts';

const emptyEnv = {} as unknown as Env;

test('Owner page is a same-origin generic workflow manager with no Chrome-specific controls', async () => {
  const response = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'), emptyEnv);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(html, /<h1>Workflows<\/h1>/);
  assert.match(html, /Search name or ID/);
  assert.match(html, /id="search-toggle"[^>]*data-action="open-search"/);
  assert.match(html, /id="search-form"[^>]*hidden/);
  assert.doesNotMatch(html, /<button[^>]*>Search<\/button>/);
  assert.doesNotMatch(html, /<summary>History<\/summary>|id="run-history"|data-action="run-result"/);
  assert.doesNotMatch(html,/data-action="back-workflow"|id="active-inventory"|id="workflow-main"|id="workflow-options"|id="workflow-id"|id="run-technical-details"|id="run-technical"|id="new-run"/);
  assert.doesNotMatch(html, /browser-open|browser-status|browser-close|Open Chrome|Close Chrome/);
  assert.doesNotMatch(html, /Ubuntu Workspace|Start Ubuntu/);
  assert.doesNotMatch(html, /MCP_ACCESS_TOKEN|WORKFLOW_GITHUB_DISPATCH_TOKEN|CLOUDFLARE_API_TOKEN/);
});

test('Owner API rejects cross-origin and unauthenticated requests before touching services', async () => {
  const crossOrigin = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/inventory', {
    method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(crossOrigin.status, 403);
  const unauthenticated = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/inventory', {
    method: 'POST', headers: { origin: 'https://workflow.lirtual.dpdns.org', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/inventory'), emptyEnv);
  assert.equal(wrongMethod.status, 405);
});

test('Owner UI routing does not capture the existing MCP endpoint', () => {
  assert.equal(isOwnerUiPath('/'), true);
  assert.equal(isOwnerUiPath('/owner-api/inventory'), true);
  assert.equal(isOwnerUiPath('/mcp'), false);
  assert.equal(isOwnerUiPath('/configuration'), false);
  assert.equal(isOwnerUiPath('/owner-api/configuration'), false);
  assert.equal(isOwnerUiPath('/owner-api/configuration/inventory'), false);
});

class Element {
  tagName='';
  hidden = false; disabled = false; dataset:Record<string,string>={}; textContent=''; href=''; value='';
  checked=false; focused=false; type=''; private _id=''; name=''; title=''; className=''; rel=''; target=''; placeholder='';
  rows=0; spellcheck=true; required=false; min=''; max=''; open=false; htmlFor='';
  children:Element[]=[]; listeners=new Map<string,(event:any)=>unknown>(); attributes:Record<string,string>={};
  private readonly register:(id:string,element:Element)=>void;
  constructor(register:(id:string,element:Element)=>void){this.register=register;}
  set id(value:string){this._id=value;this.register(value,this);}
  get id(){return this._id;}
  set idValue(value:string){this.id=value;}
  appendChild(child:Element){this.children.push(child);return child;}
  replaceChildren(...children:Element[]){this.children=children;}
  addEventListener(name:string,handler:(event:any)=>unknown){this.listeners.set(name,handler);}
  setAttribute(name:string,value:string){this.attributes[name]=value;}
  getAttribute(name:string){return this.attributes[name]??null;}
  removeAttribute(name:string){delete this.attributes[name];if(name==='href')this.href='';}
  showModal(){this.open=true;}
  close(){this.open=false;}
  focus(){this.focused=true;}
  closest(selector:string){if(selector==='button'&&this.type==='button')return this;return null;}
}

async function runPage(
  fetchImpl:(url:string,init:RequestInit)=>Promise<Response>,
  signedIn=true,
  initialStorage:Record<string,string>={},
){
  const response=await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'),emptyEnv);
  const html=await response.text();
  const script=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(x=>x[1]).find(x=>x.includes('const config='));
  assert.ok(script,'rendered page JavaScript must be present');
  const elements=new Map<string,Element>(),all:Element[]=[];
  const create=()=>new Element((id,element)=>elements.set(id,element));
  const get=(id:string)=>{if(!elements.has(id)){const element=create();element.idValue=id;all.push(element);}return elements.get(id)!;};
  for(const match of html.matchAll(/<button\b([^>]*)>/g)){
    const attributes=match[1]||'',element=create();
    const id=attributes.match(/\bid="([^"]+)"/)?.[1];if(id)element.id=id;
    element.type=attributes.match(/\btype="([^"]+)"/)?.[1]||'submit';
    const action=attributes.match(/\bdata-action="([^"]+)"/)?.[1];if(action)element.dataset.action=action;
    if(/\bdisabled(?:\s|>|$)/.test(attributes))element.disabled=true;
    if(/\bhidden(?:\s|>|$)/.test(attributes))element.hidden=true;
    all.push(element);
  }
  const searchFormMarkup=html.match(/<form\b[^>]*\bid="search-form"[^>]*>/)?.[0]||'';
  if(/\bhidden(?:\s|>|$)/.test(searchFormMarkup))get('search-form').hidden=true;
  const searchInputMarkup=html.match(/<input\b[^>]*\bid="search"[^>]*>/)?.[0]||'';
  get('search').type=searchInputMarkup.match(/\btype="([^"]+)"/)?.[1]||'';
  get('search').placeholder=searchInputMarkup.match(/\bplaceholder="([^"]+)"/)?.[1]||'';
  const listeners=new Map<string,(event:any)=>unknown>();
  const doc:any={hidden:false,getElementById:get,createElement:(tag:string)=>{const element=create();element.tagName=tag.toUpperCase();all.push(element);return element;},
    createElementNS:(_namespace:string,tag:string)=>{const element=create();element.tagName=tag.toUpperCase();all.push(element);return element;},
    querySelectorAll:(selector:string)=>selector==='button[data-control-workflow]'?(get('workflow-list').children.flatMap(row=>row.children).filter(e=>e.dataset.controlWorkflow)):selector==='button[data-action],button[data-control-workflow],button[data-run-id],button[type=submit]'?all.filter(x=>x.type==='button'||x.type==='submit'):[],
    addEventListener:(name:string,handler:(event:any)=>unknown)=>listeners.set(name,handler),
    head:{appendChild(node:Element){doc.clerkScript=node;}}};
  const storage=new Map<string,string>(Object.entries(initialStorage));
  const timers=new Map<number,()=>unknown>();let timerId=0;
  let clock=Date.now();
  const context={Date:class extends Date {static now(){return clock;}},document:doc,setTimeout:(fn:()=>unknown)=>{timers.set(++timerId,fn);return timerId;},clearTimeout:(id:number)=>timers.delete(id),sessionStorage:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value),removeItem:(key:string)=>storage.delete(key)},
    crypto,URL,AbortSignal,fetch:fetchImpl,Clerk:{session:{getToken:async()=> 'fixture-token'},load:async()=>{},isSignedIn:signedIn},console};
  vm.runInNewContext(script+'\nglobalThis.__inventoryTest={loadInventory,refreshInventoryProjection};',context);
  await doc.clerkScript.onload();
  const click=async(element:Element)=>{await listeners.get('click')?.({target:element});};
  const submit=async(element:Element)=>{await element.listeners.get('submit')?.({preventDefault(){}});};
  const input=async(element:Element)=>{await element.listeners.get('input')?.({target:element});};
  return {doc,elements,all,storage,click,submit,input,listeners,timers,inventory:(context as any).__inventoryTest,advance:(ms:number)=>{clock+=ms;}};
}

function control(page:Awaited<ReturnType<typeof runPage>>,id='wf-example'){
 return page.elements.get('workflow-list')!.children.find(row=>row.children[1]?.dataset.controlWorkflow===id)!.children[1]!;
}
function deferred<T>(){
 let resolve!:(value:T)=>void,reject!:(reason?:unknown)=>void;
 const promise=new Promise<T>((yes,no)=>{resolve=yes;reject=no;});
 return {promise,resolve,reject};
}

const workflow={workflow_id:'wf-example',name:'Daily report',state:'active',published_version_id:'published-1',
  published_run_interface:{kind:'generic',inputs:{duration_minutes:{type:'integer',required:false,default:300,minimum:1,maximum:300}}},
  recent_runs:[{run_id:'run-old',published_version_id:'published-1',start_state:'started',recorded_outcome:'succeeded',created_at:1}],
  active_runs:[],
  session_runs:[],active_sessions:[],is_fixed_ubuntu:false};
const fixedSession={run_id:'run-active',step_id:'ubuntu',recorded_state:'ready',session_mode:'fixed',
  attempt_id:'attempt-fixed',github_run_id:42,github_run_attempt:3,private_hostname:'session-ubuntu'};
const activeRun={run_id:'run-active',published_version_id:'published-1',start_state:'started',recorded_outcome:'running',updated_at:2};
const activeWorkflow={...workflow,active_runs:[activeRun]};
const fixedWorkflow={...workflow,is_fixed_ubuntu:true,is_singleton_session:true,recent_runs:[...workflow.recent_runs,{...activeRun,recorded_outcome:'succeeded',created_at:2}],
  session_runs:[{run_id:'run-active',sessions:[fixedSession]}],
  ubuntu_state:{session:fixedSession,device:{device_id:'device-ubuntu',match_count:1,status:'online',
    capability_hints:{shell:'reported_enabled'}},slots:[]}};

test('signed-out Owner sees login prompt and no API call is made',async()=>{
  let requests=0;
  const {elements}=await runPage(async()=>{requests++;return Response.json({});},false);
  assert.equal(elements.get('signin-panel')?.hidden,false);
  assert.equal(elements.get('status')?.textContent,'Sign in to manage workflows.');
  assert.equal(requests,0);
});

test('search expands in the header, focuses immediately and filters on debounced input',async()=>{
 const requests:Array<Record<string,unknown>>=[],chrome={...workflow,workflow_id:'wf-chrome',name:'Chrome'},other={...workflow,workflow_id:'wf-other',name:'Daily report'};
 const page=await runPage(async(url,init)=>{
  const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
  if(path.endsWith('/inventory')){requests.push(body);return Response.json({workflows:body.query==='Chrome'?[chrome]:[chrome,other],active_runs:[],active_sessions:[],truncated:false});}
  throw Error(path);
 });
 const toggle=page.elements.get('search-toggle')!,form=page.elements.get('search-form')!,search=page.elements.get('search')!;
 assert.equal(form.hidden,true);
 await page.click(toggle);
 const title=page.elements.get('inventory-title')!;
 assert.equal(title.hidden,true);assert.equal(toggle.hidden,true);assert.equal(form.hidden,false);assert.equal(search.focused,true);
 search.value='Ch';await page.input(search);assert.equal(page.timers.size,1);
 search.value='Chrome';await page.input(search);assert.equal(page.timers.size,1);
 const [timerId,runSearch]=[...page.timers.entries()][0]!;page.timers.delete(timerId);await runSearch();
 assert.deepEqual(requests.at(-1),{query:'Chrome'});
 assert.deepEqual(page.elements.get('workflow-list')!.children.map(row=>row.children[0]!.children[0]!.children[0]!.textContent),['CHROME']);
 await page.click(page.all.find(e=>e.dataset.action==='close-search')!);
 assert.equal(form.hidden,true);assert.equal(title.hidden,false);assert.equal(toggle.hidden,false);assert.equal(search.value,'');
 assert.deepEqual(requests.at(-1),{});
});

test('search cannot race an operation, and closing a pending search restores the full inventory',async()=>{
 const calls:any[]=[],pending=deferred<Response>();
 const page=await runPage(async(url,init)=>{
  const body=JSON.parse(String(init.body||'{}'));calls.push({url,body});
  if(url.endsWith('/inventory'))return body.query?pending.promise:Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
  throw Error(url);
 });
 await page.click(page.elements.get('search-toggle')!);
 const search=page.elements.get('search')!;
 search.value='Daily';await page.input(search);
 const row=page.elements.get('workflow-list')!.children[0]!.children[1]!;
 assert.equal(row.disabled,true);await page.click(row);assert.equal(calls.length,1);
 const [id,callback]=[...page.timers.entries()][0]!;page.timers.delete(id);const reading=callback();
 await Promise.resolve();await Promise.resolve();
 search.value='';await page.input(search);
 await page.click(page.all.find(e=>e.dataset.action==='close-search')!);
 pending.resolve(Response.json({workflows:[],active_runs:[],active_sessions:[]}));
 await reading;
 assert.equal(page.elements.get('workflow-list')!.children.length,1);
 assert.equal(row.disabled,false);
 assert.equal(page.elements.get('search-form')!.hidden,true);
 assert.deepEqual(calls.at(-1).body,{});
});

test('workflow and Run loading feedback stays inside the dialog without adding inventory status text',async()=>{
 const workflowRead=deferred<Response>(),runRead=deferred<Response>();let runStarted!:()=>void;
 const runStartedPromise=new Promise<void>(resolve=>{runStarted=resolve;});
 const page=await runPage(async(url)=>{
  const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname;
  if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[{...activeRun,workflow_id:workflow.workflow_id,name:workflow.name}],active_sessions:[],truncated:false});
  if(path.endsWith('/workflow'))return workflowRead.promise;
  if(path.endsWith('/status')){runStarted();return runRead.promise;}
  throw Error(path);
 });
 const selecting=page.click(control(page));
 assert.equal(page.elements.get('workflow-detail')?.open,true);
 assert.equal(page.elements.get('workflow-detail')?.dataset.mode,'loading');
 assert.equal(page.elements.get('dialog-feedback')?.textContent,'Loading workflow…');
 assert.equal(page.elements.get('status')?.textContent,'');
 workflowRead.resolve(Response.json(activeWorkflow));
 await runStartedPromise;
 assert.equal(page.elements.get('workflow-detail')?.dataset.mode,'operation');
 assert.equal(page.elements.get('dialog-feedback')?.textContent,'Loading run…');
 assert.equal(page.elements.get('status')?.textContent,'');
 runRead.resolve(Response.json({run_id:'run-active',status:'running',sessions:[],steps:[]}));
 await selecting;
 assert.equal(page.elements.get('dialog-feedback')?.textContent,'');
 assert.equal(page.elements.get('status')?.textContent,'');
 assert.equal(page.elements.get('run-primary-state')?.textContent,'Starting…');
});

test('terminal Task report explains the original Run without changing its failed state',async()=>{
 const summary='离线任务受理未确认。请在网盘核实原任务，不要重复提交。';
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[{...activeRun,workflow_id:workflow.workflow_id,name:workflow.name}],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(activeWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:'run-active',status:'failed',
    task_report:{step_id:'task',physical_state:'failed',result:{summary,outcome:'unknown'}},
    steps:[{step_id:'task',status:'failed',error_code:'github_action_failed'}]});
  throw Error(url);
 });
 await page.click(control(page));
 const content=page.elements.get('run-detail-content')!;
 assert.ok(content.children.some(e=>e.tagName==='P'&&e.textContent===summary));
 assert.equal(page.elements.get('run-primary-state')?.textContent,'Failed');
 assert.equal(page.elements.get('workflow-detail')?.open,true);
 assert.ok(content.children.some(e=>e.textContent==='Github action failed'));
});

test('non-Session Step cancellation is grouped in a collapsed Steps disclosure',async()=>{
 const cancellations:Array<Record<string,unknown>>=[];
 const page=await runPage(async(url,init)=>{
  const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
  if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[{...activeRun,workflow_id:workflow.workflow_id,name:workflow.name}],active_sessions:[],truncated:false});
  if(path.endsWith('/workflow'))return Response.json(activeWorkflow);
  if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:cancellations.length?'cancelled':'running',sessions:[],steps:[{step_id:'notify_bark',status:cancellations.length?'cancelled':'waiting'}]});
  if(path.endsWith('/cancel')){cancellations.push(body);return Response.json({run_id:body.run_id,step_id:body.step_id,cancellation:'requested'});}
  throw Error(path);
 });
 await page.click(control(page));
 const content=page.elements.get('run-detail-content')!,details=content.children.find(e=>e.className.includes('step-details'))!;
 assert.ok(details);assert.equal(details.tagName,'DETAILS');assert.equal(details.open,false);assert.equal(details.children[0]?.textContent,'Steps (1)');
 const cancel=details.children[1]?.children[0]?.children.find(e=>e.dataset.action==='cancel:run-active:notify_bark');
 assert.ok(cancel);assert.equal(cancel.textContent,'Cancel');assert.equal(cancel.title,'Request cancellation');
 details.open=true;
 const timer=[...page.timers.entries()][0]!;
 page.timers.delete(timer[0]);await timer[1]();
 const refreshed=content.children.find(e=>e.className.includes('step-details'))!;
 assert.equal(refreshed.open,true);
 assert.equal(page.elements.get('run-history'),undefined);
 await page.click(refreshed.children[1]!.children[0]!.children[1]!);
 assert.deepEqual(cancellations,[{run_id:'run-active',step_id:'notify_bark'}]);
 assert.equal(page.elements.get('run-detail-content')?.children.some(e=>e.className.includes('step-details')),false);
});

test('Owner dynamically selects a workflow and submits only its declared interface inputs',async()=>{
  const calls:Array<{path:string;body:Record<string,unknown>}>=[],page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    calls.push({path,body});
    if(path.endsWith('/inventory'))return Response.json({workflows:[{...workflow}],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(workflow);
    if(path.endsWith('/run'))return Response.json({run_id:'run-new',status:'admitted'});
    throw new Error('unexpected '+path);
  });
  const choice=page.all.find(x=>x.dataset.controlWorkflow==='wf-example');assert.ok(choice);
  await page.click(choice);
  assert.equal(page.elements.get('workflow-title')?.textContent,'DAILY REPORT');
  assert.ok(page.elements.get('input-duration_minutes'));
  assert.equal(page.elements.get('workflow-detail')?.open,true);
  assert.equal(page.elements.get('run-admission')?.hidden,false);
  assert.equal(page.elements.get('run-inputs')?.children[0]?.children[0]?.id,'input-duration_minutes');
  assert.equal(page.elements.get('json-inputs'),undefined);
  page.elements.get('input-duration_minutes')!.value='99';
  await page.submit(page.elements.get('run-form')!);
  const run=calls.find(x=>x.path.endsWith('/run'))!;
  assert.equal(run.body.workflow_id,'wf-example');
  assert.equal(run.body.expected_published_version_id,'published-1');
  assert.deepEqual(run.body.inputs,{duration_minutes:99});
  assert.equal(typeof run.body.idempotency_key,'string');
  assert.ok(calls.filter(x=>x.path.endsWith('/workflow')).length>=2);
});

test('a lost Run response is reconciled with its original idempotency key',async()=>{
  const keys:string[]=[],workflowReads:Array<Record<string,unknown>>=[];
  const recovered={run_id:'run-recovered',published_version_id:'published-1',start_state:'started',recorded_outcome:'running',error_code:null};
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow')){workflowReads.push(body);return Response.json({...workflow,...(body.idempotency_key?{run_recovery:recovered}:{})});}
    if(path.endsWith('/run')){keys.push(String(body.idempotency_key));throw new Error('acknowledgment lost');}
    if(path.endsWith('/status')){assert.equal(body.run_id,'run-recovered');return Response.json({run_id:body.run_id,status:'running',start_state:'started',steps:[]});}
    throw Error(path);
  });
  await page.click(control(page));
  await page.submit(page.elements.get('run-form')!);
  assert.equal(keys.length,1);
  assert.equal(workflowReads.length,2);
  assert.equal(workflowReads[1]?.idempotency_key,keys[0]);
  assert.equal(page.elements.get('run-history'),undefined);
  assert.equal(JSON.parse(page.storage.get('workflow-owner-run:wf-example')!).run_id,'run-recovered');
  assert.equal(page.elements.get('workflow-detail')?.open,false);
});

test('a confirmed Published Version conflict releases the rejected Run intent after checking recovery',async()=>{
  const keys:string[]=[],workflowReads:Array<Record<string,unknown>>=[];let submitted=false;
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow')){
      workflowReads.push(body);
      const latest={...workflow,published_version_id:submitted?'published-2':'published-1'};
      return Response.json({...latest,...(body.idempotency_key?{run_recovery:null}:{})});
    }
    if(path.endsWith('/run')){
      keys.push(String(body.idempotency_key));
      if(!submitted){submitted=true;return Response.json({error:'published_version_changed'},{status:409});}
      return Response.json({run_id:'run-new',status:'admitted'});
    }
    throw Error(path);
  });
  await page.click(control(page));
  await page.submit(page.elements.get('run-form')!);
  const firstKey=keys[0];assert.ok(firstKey);
  assert.equal(workflowReads.some(x=>x.idempotency_key===firstKey),true);
  assert.equal(page.storage.has('workflow-owner-run:wf-example'),false);
  assert.equal(page.elements.get('run-submit')?.disabled,false);
  await page.submit(page.elements.get('run-form')!);
  assert.equal(keys.length,2);
  assert.notEqual(keys[1],firstKey);
});

test('unknown input fields require MCP instead of a JSON editor',async()=>{
  let submitted=false;
  const unknownWorkflow={...workflow,published_run_interface:{kind:'generic',inputs:{...workflow.published_run_interface.inputs,opaque:{type:'not_declared',required:'not_declared',default:'not_declared'}}}};
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname;
    if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(unknownWorkflow);
    if(path.endsWith('/run')){submitted=true;return Response.json({run_id:'run-new'});}
    throw Error(path);
  });
  await page.click(control(page));
  assert.equal(page.elements.get('json-inputs'),undefined);
  assert.equal(page.elements.get('input-opaque'),undefined);
  assert.equal(page.elements.get('run-unavailable')?.hidden,false);
  assert.match(page.elements.get('run-unavailable')!.textContent,/Workflow MCP/);
  assert.equal(page.elements.get('run-submit')?.disabled,true);
  await page.submit(page.elements.get('run-form')!);
  assert.equal(submitted,false);
});

test('retiring the JSON editor preserves an unresolved legacy admission for receipt lookup',async()=>{
 const original={key:'original-key',published_version_id:'published-1',state:'unknown',inputs:{opaque:{nested:['old-value']}}};
 const w={...workflow,published_run_interface:{kind:'generic',inputs:{opaque:{type:'not_declared',required:'not_declared',default:'not_declared'}}}};
 let recovered=false,reads=0,submissions=0;
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow')){
   assert.equal(b.idempotency_key,original.key);reads++;
   return Response.json({...w,run_recovery:recovered?{run_id:'run-old',published_version_id:'published-1',start_state:'started',recorded_outcome:'succeeded'}:null});
  }
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'succeeded',steps:[]});
  if(url.endsWith('/run'))submissions++;
  throw Error(url);
 },true,{'workflow-owner-run:wf-example':JSON.stringify(original)});
 await page.click(control(page));
 assert.equal(page.elements.get('json-inputs'),undefined);
 assert.deepEqual(JSON.parse(page.storage.get('workflow-owner-run:wf-example')!),original);
 await page.submit(page.elements.get('run-form')!);
 assert.equal(submissions,0);
 recovered=true;
 await page.click(page.elements.get('check-run')!);
 assert.equal(reads,2);
 assert.equal(page.storage.has('workflow-owner-run:wf-example'),false);
 assert.equal(submissions,0);
});

test('file-capable workflow is discoverable but the page does not submit an unsupported file input',async()=>{
  let submitted=false;
  const fileWorkflow={...workflow,published_run_interface:{kind:'manual_selected_file',available:true,
    inputs:{public_file_upload_accepted:{type:'boolean',required:true,const:true}},top_level_file:{required:true}}};
  const page=await runPage(async(url)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname;
    if(path.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fileWorkflow);
    if(path.endsWith('/run')){submitted=true;return Response.json({});}
    throw Error(path);
  });
  await page.click(control(page));
  assert.equal(page.elements.get('run-unavailable')?.hidden,false);
  assert.equal(page.elements.get('run-submit')?.disabled,true);
  await page.submit(page.elements.get('run-form')!);
  assert.equal(submitted,false);
});

test('Portal omits admission administration and keeps ordinary Run available',async()=>{
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
  if(url.endsWith('/workflow'))return Response.json(workflow);
  throw Error(url);
 });
 await page.click(control(page));
 assert.equal(page.all.some(x=>['pause','resume','new-run'].includes(x.dataset.action)),false);
 assert.equal(page.elements.get('run-submit')?.disabled,false);
});
test('Run remains disabled after rendering a paused workflow',async()=>{
  const paused={...workflow,state:'paused'};
  const page=await runPage(async(url)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname;
    if(path.endsWith('/inventory'))return Response.json({workflows:[paused],active_runs:[],active_sessions:[],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(paused);
    throw Error(path);
  });
  assert.equal(control(page).disabled,true);
  await page.click(control(page));
  assert.equal(page.elements.get('workflow-detail')?.open??false,false);
});

test('lost normal Stop response reconciles the original operation ID',async()=>{
  const requests:Array<Record<string,unknown>>=[];let lose=true;
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      requests.push(body);
      if(body.action==='request-stop'&&lose){lose=false;throw Error('response lost after dispatch');}
      if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'completed',
        session_id:'123e4567-e89b-42d3-a456-426614174003'});
      if(body.action==='read-output')return Response.json({status:'completed',eof:true,
        text:JSON.stringify({request_id:requests[0]?.request_id,state:'stopping'})});
      throw Error('unexpected command '+body.action);
    }
    throw Error(path);
  });
  await page.click(control(page));
  const original=String(requests[0]?.operation_id);assert.ok(original);
  await page.click(control(page));
  await page.click(page.all.find(x=>x.dataset.action==='check-stop')!);
  assert.deepEqual(requests.map(x=>x.action),['request-stop','operation-status','read-output']);
  assert.ok(requests.slice(1).every(x=>x.operation_id===original));
});

test('refresh before the Stop response returns restores Unknown and checks the original operation',async()=>{
  const key='workflow-owner-stop:attempt-fixed:42:3',firstRequests:Array<Record<string,unknown>>=[],refreshRequests:Array<Record<string,unknown>>=[];
  let releaseFirst:((response:Response)=>void)|undefined;
  const first=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      firstRequests.push(body);
      if(body.action==='request-stop')return new Promise<Response>(resolve=>{releaseFirst=resolve;});
      if(body.action==='read-output')return Response.json({status:'completed',eof:true,
        text:JSON.stringify({request_id:firstRequests[0]?.request_id,state:'pending'})});
    }
    throw Error(path);
  });
  const pendingClick=first.click(control(first));
  await new Promise(resolve=>setImmediate(resolve));
  const original=firstRequests[0];assert.ok(original);
  const saved=first.storage.get(key);assert.ok(saved);
  assert.equal(JSON.parse(saved).state,'unknown');

  const refreshed=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      refreshRequests.push(body);
      if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'running'});
    }
    throw Error(path);
  },true,{[key]:saved});
  await refreshed.click(control(refreshed));
  await refreshed.click(refreshed.all.find(x=>x.dataset.action==='check-stop')!);
  assert.deepEqual(refreshRequests.map(x=>x.action),['operation-status']);
  assert.equal(refreshRequests[0]?.operation_id,original.operation_id);

  releaseFirst?.(Response.json({operation_id:original.operation_id,status:'completed',
    session_id:'123e4567-e89b-42d3-a456-426614174003'}));
  await pendingClick;
});

test('legacy Stop intent without a state is restored as Unknown',async()=>{
  const key='workflow-owner-stop:attempt-fixed:42:3',original={request_id:'original-request',operation_id:'original-operation',action:'request-stop'};
  const requests:Array<Record<string,unknown>>=[];
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      requests.push(body);
      if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'running'});
    }
    throw Error(path);
  },true,{[key]:JSON.stringify(original)});
  await page.click(control(page));
  await page.click(page.all.find(x=>x.dataset.action==='check-stop')!);
  assert.deepEqual(requests.map(x=>x.action),['operation-status']);
  assert.equal(requests[0]?.operation_id,original.operation_id);
  assert.equal(JSON.parse(page.storage.get(key)!).state,'unknown');
});

test('blocked normal Stop can be retried with a fresh request after the blocker is cleared',async()=>{
  const calls:Array<Record<string,unknown>>=[],receipts=new Map<string,Record<string,unknown>>();let stopCount=0;
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      calls.push(body);
      if(body.action==='request-stop'){
        const state=stopCount++===0?'blocked':'checking';
        receipts.set(String(body.operation_id),{request_id:body.request_id,state,...(state==='blocked'?{reason:'ssh-busy'}:{})});
        return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
      }
      if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:JSON.stringify(receipts.get(String(body.operation_id)))});
      throw Error('unexpected command '+body.action);
    }
    throw Error(path);
  });
  await page.click(control(page));
  await page.click(control(page));
  await page.click(page.elements.get('run-detail-content')!.children[0]!.children.find(x=>x.dataset.action==='stop-session')!);
  const stops=calls.filter(x=>x.action==='request-stop');
  assert.equal(stops.length,2);
  assert.notEqual(stops[1]?.request_id,stops[0]?.request_id);
  assert.notEqual(stops[1]?.operation_id,stops[0]?.operation_id);
});

test('blocked Check result permits a new request-stop instead of reusing stop-status',async()=>{
  const calls:Array<Record<string,unknown>>=[],receipts=new Map<string,Record<string,unknown>>();
  const page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));
    if(path.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
    if(path.endsWith('/session-command')){
      calls.push(body);
      if(body.action==='request-stop')receipts.set(String(body.operation_id),{request_id:body.request_id,state:'blocked',reason:'ssh-busy'});
      if(body.action==='stop-status')receipts.set(String(body.operation_id),{request_id:body.request_id,state:'blocked',reason:'ssh-busy'});
      if(body.action==='request-stop'||body.action==='stop-status')
        return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
      if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:JSON.stringify(receipts.get(String(body.operation_id)))});
      throw Error('unexpected command '+body.action);
    }
    throw Error(path);
  });
  await page.click(control(page));
  await page.click(control(page));
  await page.click(page.elements.get('run-detail-content')!.children[0]!.children.find(x=>x.dataset.action==='check-stop')!);
  const previous=String(calls.find(x=>x.action==='request-stop')?.request_id);
  await page.click(page.elements.get('run-detail-content')!.children[0]!.children.find(x=>x.dataset.action==='stop-session')!);
  const stops=calls.filter(x=>x.action==='request-stop');
  assert.equal(stops.length,2);
  assert.notEqual(stops[1]?.request_id,previous);
  assert.equal(calls.filter(x=>x.action==='stop-status').length,1);
});

test('normal Ready Ubuntu name is inert and its switch stops directly without a routine card',async()=>{
 const requests:any[]=[];
 const page=await runPage(async(url,init)=>{
  const body=JSON.parse(String(init.body||'{}'));requests.push({url,body});
  if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:'wf-example',name:fixedWorkflow.name}]});
  if(url.endsWith('/workflow'))return Response.json(fixedWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:[fixedSession],steps:[]});
  if(url.endsWith('/session-command'))return Response.json({operation_id:body.operation_id,status:'running'});
  throw Error(url);
 });
 const row=page.elements.get('workflow-list')!.children[0]!;
 assert.equal(row.children[0]!.type,'');assert.equal(row.children[0]!.title,'DAILY REPORT');
 await page.click(row.children[0]!);
 assert.equal(requests.length,1);assert.equal(page.elements.get('workflow-detail')?.open??false,false);
 await page.click(control(page));
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 const cmd=requests.filter(r=>r.url.endsWith('/session-command'));
 assert.equal(cmd.length,1);assert.equal(cmd[0].body.action,'request-stop');assert.equal(cmd[0].body.attempt_id,'attempt-fixed');
 assert.ok(requests.every(r=>!/\/(run|cancel)$/.test(r.url)));
 assert.equal(page.all.some(e=>e.dataset.action==='stop-session'),false);
});


test('fixed Ubuntu recovery never exposes generic Run cancellation',async()=>{
 const key='workflow-owner-stop:attempt-fixed:42:3';
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:'wf-example',name:fixedWorkflow.name}]});
  if(url.endsWith('/workflow'))return Response.json(fixedWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'succeeded',sessions:[fixedSession],steps:[{step_id:'ubuntu',status:'succeeded'}]});
  throw Error(url);
 },true,{[key]:JSON.stringify({state:'unknown',request_id:'original',operation_id:'old-op'})});
 await page.click(control(page));
 assert.equal(page.elements.get('workflow-detail')?.open,true);
 assert.equal(page.all.some(e=>e.dataset.action==='cancel:run-active:ubuntu'),false);
 assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.dataset.action==='check-stop'));
});


test('active Run cancellation remains pinned to the actual Run and Step; history and result are not read',async()=>{
 const requests:any[]=[];let cancelled=false;
 const page=await runPage(async(url,init)=>{
  const body=JSON.parse(String(init.body||'{}'));requests.push({url,body});
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:cancelled?[]:[{...activeRun,workflow_id:'wf-example',name:workflow.name}],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(cancelled?workflow:activeWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:cancelled?'cancelled':'running',steps:[{step_id:'task',status:cancelled?'cancelled':'running'}]});
  if(url.endsWith('/cancel')){cancelled=true;return Response.json({cancellation:'requested'});}
  throw Error(url);
 });
 await page.click(control(page));
 const steps=page.elements.get('run-detail-content')!.children.find(e=>e.className.includes('step-details'))!;
 steps.open=true;await page.click(steps.children[1]!.children[0]!.children[1]!);
 assert.deepEqual(requests.filter(r=>r.url.endsWith('/cancel')).map(r=>r.body),[{run_id:'run-active',step_id:'task'}]);
 assert.ok(requests.every(r=>!r.url.endsWith('/result')&&r.body.run_id!=='run-old'));
 assert.equal(page.elements.get('workflow-detail')?.open,false);
});


test('idle name is inert and a parameterless ordinary Run never opens a dialog',async()=>{
 const w={...workflow,published_run_interface:{kind:'generic',inputs:{}}};
 const requests:any[]=[];const read=deferred<Response>();
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));requests.push({url,b});
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow'))return read.promise;
  if(url.endsWith('/run'))return Response.json({run_id:'run-active',status:'admitted'});
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'succeeded',steps:[]});
  throw Error(url);
 });
 await page.click(page.elements.get('workflow-list')!.children[0]!.children[0]!);
 assert.equal(requests.length,1);
 const clicking=page.click(control(page));await Promise.resolve();await Promise.resolve();
 assert.equal(page.elements.get('workflow-detail')?.open??false,false);
 assert.equal(control(page).dataset.pending,'true');
 read.resolve(Response.json(w));await clicking;
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 assert.equal(requests.filter(r=>r.url.endsWith('/run')).length,1);
 assert.ok(requests.every(r=>!r.url.endsWith('/result')&&r.b.run_id!=='run-old'));
});


test('inventory has one row per workflow; active items outside the search window remain discoverable',async()=>{
  const recent={...activeWorkflow,recent_runs:[{run_id:'run-old',recorded_outcome:'succeeded',created_at:Date.now()}]};
  const other={workflow_id:'wf-other',name:'Other task',state:'active',published_version_id:'published-2'};
  const requests:Array<{path:string;body:any}>=[],page=await runPage(async(url,init)=>{
    const path=new URL(url,'https://workflow.lirtual.dpdns.org').pathname,body=JSON.parse(String(init.body||'{}'));requests.push({path,body});
    if(path.endsWith('/inventory'))return Response.json({workflows:[other,workflow],active_runs:[{workflow_id:'wf-example',name:'Daily report',...activeRun},{workflow_id:'wf-hidden',name:'Zebra workflow',run_id:'run-hidden',recorded_outcome:'running'}],active_sessions:[{workflow_id:'wf-example',name:'Daily report',run_id:'run-active',recorded_state:'ready'}],truncated:false});
    if(path.endsWith('/workflow'))return Response.json(recent);
    if(path.endsWith('/status'))return Response.json({run_id:body.run_id,status:'running',steps:[]});
    throw Error(path);
  });
  const rows=page.elements.get('workflow-list')!.children;
  assert.deepEqual(rows.map(x=>x.children[0]!.dataset.workflowId),['wf-example','wf-other','wf-hidden']);
  assert.equal(rows[0]!.children[1]!.className,'capsule run-capsule');
  assert.equal(rows[2]!.children[0]!.children.length,1);
  await page.click(rows[0]!.children[1]!);
  assert.equal(page.elements.get('workflow-detail')?.open,true);
  assert.ok(requests.some(x=>x.path.endsWith('/status')&&x.body.run_id==='run-active'));
  assert.equal(page.elements.get('run-history'),undefined);
});

test('workflow positions remain alphabetical when Runs and Sessions become active',async()=>{
 const alpha={...workflow,workflow_id:'wf-alpha',name:'Alpha'};
 const alphaTie={...workflow,workflow_id:'wf-alpha-2',name:'Alpha'};
 const beta={...workflow,workflow_id:'wf-beta',name:'Beta'};
 let active=false;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[beta,alphaTie,alpha],
    active_runs:active?[{...activeRun,workflow_id:beta.workflow_id,name:beta.name}]:[],
    active_sessions:active?[{...fixedSession,workflow_id:alphaTie.workflow_id,name:alphaTie.name,slot:1}]:[],truncated:false});
  throw Error(url);
 });
 const ids=()=>page.elements.get('workflow-list')!.children.map(row=>row.children[0]!.dataset.workflowId);
 const before=ids();
 assert.deepEqual(before,['wf-alpha','wf-alpha-2','wf-beta']);
 active=true;await page.inventory.refreshInventoryProjection();
 assert.deepEqual(ids(),before,'activity and same-name ties never change the stable alphabetical order');
});

test('automatic triggers use restrained accessible line icons and show Cron time in browser-local time',async()=>{
 const next=Date.now()+60000;
 const triggered={...workflow,workflow_id:'wf-triggered',name:'Triggered',
  trigger_types:['email','cron','webhook','github_event','cron','unknown'],next_cron_at:next};
 const manual={...workflow,workflow_id:'wf-manual',name:'Manual',trigger_types:[],next_cron_at:null};
 const unavailable={...workflow,workflow_id:'wf-no-next',name:'No next time',trigger_types:['cron'],next_cron_at:null};
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[triggered,manual,unavailable],active_runs:[],active_sessions:[],truncated:false});
  throw Error(url);
 });
 const row=(id:string)=>page.elements.get('workflow-list')!.children.find(r=>r.children[0]!.dataset.workflowId===id)!;
 const group=row('wf-triggered').children[0]!.children.find(e=>e.className==='workflow-trigger-markers')!;
 assert.ok(group);
 assert.deepEqual(group.children.map(item=>item.dataset.triggerType),['cron','webhook','github_event','email']);
 for(const item of group.children){
  assert.equal(item.attributes.role,'img');
  assert.ok(item.attributes['aria-label']);
  assert.equal(item.title,item.attributes['aria-label']);
  const svg=item.children[0]!;
  assert.equal(svg.tagName,'SVG');
  assert.equal(svg.attributes.viewBox,'0 0 16 16');
  assert.equal(svg.attributes.fill,'none');
  assert.equal(svg.attributes.stroke,'currentColor');
  assert.equal(svg.attributes['stroke-width'],'1.6');
  assert.equal(svg.attributes['stroke-linecap'],'round');
  assert.equal(svg.attributes['stroke-linejoin'],'round');
  assert.equal(svg.attributes['aria-hidden'],'true');
  assert.equal(svg.attributes.focusable,'false');
 }
 const cron=group.children[0]!;
 assert.match(cron.attributes['aria-label'],/Next run:/);
 assert.match(cron.attributes['aria-label'],new RegExp(Intl.DateTimeFormat().resolvedOptions().timeZone));
 assert.equal(cron.children[1]!.textContent,new Intl.DateTimeFormat(undefined,{hour:'numeric',minute:'2-digit'}).format(new Date(next)));
 assert.equal(cron.children[1]!.attributes['aria-hidden'],'true');
 assert.equal(row('wf-manual').children[0]!.children.some(e=>e.className==='workflow-trigger-markers'),false);
 const unavailableItem=row('wf-no-next').children[0]!.children.find(e=>e.className==='workflow-trigger-markers')!.children[0]!;
 assert.match(unavailableItem.attributes['aria-label'],/Next time unavailable/);
 assert.equal(unavailableItem.children.length,1,'an uncomputable Cron does not fabricate a visible time');
});

test('paused Cron keeps its published trigger icon without suggesting or refreshing a next run',async()=>{
 const next=Date.now()+60000;let paused=false;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[{
   ...workflow,state:paused?'paused':'active',trigger_types:['cron'],next_cron_at:paused?null:next,
  }],active_runs:[],active_sessions:[],truncated:false});
  throw Error(url);
 });
 const cron=()=>page.elements.get('workflow-list')!.children[0]!.children[0]!.children.find(
  item=>item.className==='workflow-trigger-markers')!.children[0]!;
 assert.equal(page.timers.size,1,'an active Cron schedules its next one-shot display refresh');
 assert.equal(cron().children.length,2,'the active Cron displays a local time');
 paused=true;
 await page.inventory.refreshInventoryProjection();
 assert.equal(page.timers.size,0,'pausing removes the expired-time refresh timer');
 assert.equal(cron().children.length,1,'the published Cron icon remains but its next time is hidden');
 assert.match(cron().attributes['aria-label'],/Paused/);
 assert.doesNotMatch(cron().attributes['aria-label'],/Next run:|Next time unavailable/);
 paused=false;
 await page.inventory.refreshInventoryProjection();
 assert.equal(page.timers.size,1,'resuming restores the one-shot display refresh');
 assert.equal(cron().children.length,2,'resuming restores the local next-run time');
});

test('initial inventory failure exposes Retry; successful retry clears only read errors',async()=>{
  let reads=0;
  const page=await runPage(async(url)=>{
    if(url.endsWith('/inventory')){
      if(++reads!==2)return Response.json({error:'temporary_unavailable'},{status:503});
      return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
    }
    throw Error(url);
  });
  assert.equal(page.elements.get('inventory-retry')?.hidden,false);
  assert.match(page.elements.get('status')?.textContent||'',/temporary_unavailable/);
  page.elements.get('feedback')!.textContent='Stop result is unknown';
  page.elements.get('feedback')!.hidden=false;
  await page.click(page.elements.get('inventory-retry')!);
  assert.equal(page.elements.get('inventory-retry')?.hidden,true);
  assert.equal(page.elements.get('status')?.textContent,'');
  assert.equal(page.elements.get('feedback')?.textContent,'Stop result is unknown');
});

test('completed steps have no cancellation, but a held Session after successful Run remains actionable',async()=>{
  const page=await runPage(async(url)=>{
    if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[{workflow_id:'wf-example',name:workflow.name,run_id:'run-old',step_id:'session',recorded_state:'ready'}],truncated:false});
    if(url.endsWith('/workflow'))return Response.json({...workflow,session_runs:[{run_id:'run-old',sessions:[{step_id:'session',recorded_state:'ready'}]}]});
    if(url.endsWith('/status'))return Response.json({run_id:'run-old',status:'succeeded',steps:[{step_id:'send',status:'succeeded'},{step_id:'session',status:'succeeded'},{step_id:'ended',status:'succeeded'}],sessions:[{step_id:'session',recorded_state:'ready',session_mode:'temporary',session_url:'https://example.com/session'},{step_id:'ended',recorded_state:'terminated',session_mode:'temporary'}]});
    throw Error(url);
  });
  await page.click(control(page));
  assert.equal(page.elements.get('workflow-title')?.textContent,'DAILY REPORT');
  assert.equal(page.elements.get('run-primary-state')?.textContent,'');
  assert.equal(page.all.some(x=>x.textContent==='session · Ready'),true);
  assert.equal(page.all.some(x=>x.textContent==='ended · Terminated'),true);
  assert.equal(page.all.some(x=>x.href==='https://example.com/session'),false);
  assert.deepEqual(page.all.filter(x=>x.dataset.action?.startsWith('cancel:')).map(x=>x.dataset.action),['cancel:run-old:session']);
});

test('lost Stop receipt gives way to exact physical termination proof without discarding the receipt',async()=>{
  const key='workflow-owner-stop:attempt-fixed:42:3';
  for(const exact of [true,false]){
    let requested=false;const commands:string[]=[];
    const page=await runPage(async(url,init)=>{
      const body=JSON.parse(String(init.body||'{}'));
      if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
      if(url.endsWith('/workflow'))return Response.json(requested?{...fixedWorkflow,session_runs:[],ubuntu_state:{session:null,slots:[]}}:fixedWorkflow);
      if(url.endsWith('/session-command')){requested=true;commands.push(body.action);throw Error('device offline');}
      if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',steps:[],sessions:[{...fixedSession,attempt_id:!requested||exact?'attempt-fixed':'other-attempt',recorded_state:requested?'terminated':'ready'}]});
      throw Error(url);
    });
    await page.click(control(page));
    assert.deepEqual(commands,['request-stop']);
    assert.equal(JSON.parse(page.storage.get(key)!).state,'unknown');
    assert.match(page.elements.get('feedback')?.textContent||'',exact?/^Session terminated\.$/:/Stop result is unknown/);
    assert.equal(page.storage.has(key),true);
  }
});


test('manual workflow refresh confirms the original Session termination after Stop initially remains unknown',async()=>{
  let requested=false,terminated=false;const commands:string[]=[];
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(terminated?{...fixedWorkflow,session_runs:[],ubuntu_state:{session:null,slots:[]}}:fixedWorkflow);
    if(url.endsWith('/session-command')){requested=true;commands.push(body.action);throw Error('device offline');}
    if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',steps:[],sessions:[{...fixedSession,recorded_state:terminated?'terminated':'ready'}]});
    throw Error(url);
  });
  await page.click(control(page));
  assert.ok(requested);
  assert.match(page.elements.get('feedback')?.textContent||'',/Stop result is unknown/);
  await page.click(control(page));
  terminated=true;
  await page.click(page.all.find(x=>x.dataset.action==='check-workflow')!);
  assert.deepEqual(commands,['request-stop']);
  assert.equal(page.elements.get('feedback')?.textContent,'Session terminated.');
});


test('a visible starting Session refreshes its exact Run then stops on Ready without replaying mutations',async()=>{
  let reads=0;const requests:string[]=[];
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));requests.push(url);
    if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[{...activeRun,run_id:'run-active',workflow_id:workflow.workflow_id,name:workflow.name}],active_sessions:[],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(activeWorkflow);
    if(url.endsWith('/status')){assert.equal(body.run_id,'run-active');return Response.json({run_id:body.run_id,status:reads++?'succeeded':'running',steps:[{step_id:'notify_bark',status:'waiting'}],sessions:[{step_id:'service',recorded_state:reads===1?'starting':'ready',session_mode:'temporary',session_url:'https://example.com/session'}]});}
    throw Error(url);
  });
  await page.click(control(page));
  assert.equal(page.timers.size,1);
  page.doc.hidden=true;await page.listeners.get('visibilitychange')?.({});
  assert.equal(page.timers.size,0);assert.equal(reads,1);
  page.doc.hidden=false;await page.listeners.get('visibilitychange')?.({});
  assert.equal(page.timers.size,1);assert.equal(reads,1);
  assert.equal(page.elements.get('run-primary-state')?.textContent,'');
  assert.equal(page.elements.get('run-technical-details'),undefined);
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.textContent==='Starting'));
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.every(e=>!e.href));
  const [id,callback]=[...page.timers.entries()][0]!;page.timers.delete(id);await callback();
  assert.equal(reads,2);assert.equal(page.timers.size,0);
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.every(e=>!e.href));
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.textContent==='Ready'));
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.textContent==='Stop'));
  assert.ok(requests.every(x=>!/\/(run|cancel|session-command)$/.test(x)));
});

test('Session plan before reservation refreshes and ordinary Running Run is observed while the list remains visible',async()=>{
  for(const isSession of [true,false]){
    let reads=0,submits=0;
    const page=await runPage(async(url,init)=>{
      const body=JSON.parse(String(init.body||'{}'));
      if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
      if(url.endsWith('/workflow'))return Response.json(workflow);
      if(url.endsWith('/run')){submits++;return Response.json({run_id:'run-active',status:'running',start_state:'started'});}
      if(url.endsWith('/status')){reads++;assert.equal(body.run_id,'run-active');return Response.json({run_id:body.run_id,status:'running',start_state:'started',steps:[],...(isSession?{sessions:reads===1?[]:[{step_id:'service',recorded_state:'ready',session_url:'https://example.com/'}]}:{})});}
      throw Error(url);
    });
    await page.click(control(page));
    await page.submit(page.elements.get('run-form')!);
    assert.equal(page.elements.get('workflow-detail')?.open,false);
    assert.equal(page.elements.get('run-history'),undefined);
    assert.equal(page.timers.size,1);
    if(isSession){const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();assert.equal(reads,2);assert.equal(page.timers.size,0);}
    assert.equal(submits,1);
  }
});

test('background status reads do not lock navigation or reopen the obsolete Run',async()=>{
  let reads=0;let release!:()=>void,entered!:()=>void;
  const blocked=new Promise<void>(r=>{release=r;}),started=new Promise<void>(r=>{entered=r;});
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[{...activeRun,run_id:'run-active',workflow_id:workflow.workflow_id,name:workflow.name}],active_sessions:[],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(activeWorkflow);
    if(url.endsWith('/status')){if(++reads>1){entered();await blocked;}return Response.json({run_id:body.run_id,status:'running',sessions:[{step_id:'service',recorded_state:reads>1?'ready':'starting'}],steps:[]});}
    throw Error(url);
  });
  await page.click(control(page));
  const [id,cb]=[...page.timers][0]!;page.timers.delete(id);const reading=cb();await started;
  const back=page.all.find(x=>x.dataset.action==='close-dialog')!;
  assert.equal(back.disabled,false);
  await page.click(back);
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  release();await reading;
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.equal(page.timers.size,1);
});

test('generic Session cancellation receipt keeps observing the exact physical resource without another cancel',async()=>{
  for(const receipt of ['cancel_requested','cancel_unknown','already_requested']){
    let reads=0,cancels=0;
    const session={step_id:'service',attempt_id:'attempt-service',github_run_id:88,github_run_attempt:1,session_mode:'fixed',recorded_state:'ready',session_url:'https://example.com/'};
    const page=await runPage(async(url,init)=>{
      const body=JSON.parse(String(init.body||'{}'));
      if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[{workflow_id:'wf-example',name:'service',run_id:'run-active',recorded_state:'ready'}],truncated:false});
      if(url.endsWith('/workflow'))return Response.json(workflow);
      if(url.endsWith('/cancel')){cancels++;return Response.json({run_id:body.run_id,step_id:body.step_id,cancellation:receipt,physical_terminated:false});}
      if(url.endsWith('/status')){reads++;return Response.json({run_id:body.run_id,status:'succeeded',steps:[],sessions:[{...session,recorded_state:reads>2?'terminated':'ready'}]});}
      throw Error(url);
    });
    await page.click(control(page));
    await page.click(page.elements.get('run-detail-content')!.children[0]!.children.find(x=>x.dataset.action==='cancel:run-active:service')!);
    const card=page.elements.get('run-detail-content')!.children[0]!;
    assert.equal(card.children[0]?.textContent,receipt==='cancel_unknown'?'Stop unconfirmed':'Stopping');
    assert.ok(!card.children.some(x=>x.href||x.dataset.action?.startsWith('cancel:')));
    assert.equal(page.timers.size,1);
    const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
    assert.equal(page.elements.get('workflow-detail')?.open,false);
    assert.equal(page.elements.get('feedback')?.textContent,'Session terminated.');
    assert.equal(page.timers.size,0);
    assert.equal(cancels,1);
  }
});

test('late normal Stop termination supersedes the old receipt on the same Run only',async()=>{
  let reads=0,requestId='';const commands:string[]=[];
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,workflow_id:'wf-example',name:'ubuntu'}],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(fixedWorkflow);
    if(url.endsWith('/status')){reads++;return Response.json({run_id:body.run_id,status:'succeeded',steps:[],sessions:[{...fixedSession,recorded_state:reads>=3?'terminated':'ready'}]});}
    if(url.endsWith('/session-command')){
      commands.push(body.action);
      if(body.action==='request-stop'){requestId=body.request_id;return Response.json({status:'completed',operation_id:body.operation_id,session_id:'receipt-session'});}
      if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:JSON.stringify({request_id:requestId,state:'pending'})});
    }
    throw Error(url);
  });
  await page.click(control(page));
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.match(page.elements.get('feedback')?.textContent||'',/Normal stop: pending/);
  assert.equal(page.timers.size,1);
  const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.equal(page.elements.get('feedback')?.textContent,'Session terminated.');
  assert.equal(page.timers.size,0);
  assert.equal(JSON.parse(page.storage.get('workflow-owner-stop:attempt-fixed:42:3')!).state,'pending');
  assert.deepEqual(commands,['request-stop','read-output']);
});

test('multiple active Runs are selectable from the capsule without a history view',async()=>{
  const running={...activeWorkflow,active_runs:[activeRun,{...activeRun,run_id:'run-second',updated_at:3}],
    session_runs:[{run_id:'run-active',sessions:[{run_id:'run-active',step_id:'one',recorded_state:'ready',session_url:'https://example.com/one'}]},{run_id:'run-second',sessions:[{run_id:'run-second',step_id:'two',recorded_state:'starting'}]}]};
  const reads:string[]=[];
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[running],active_runs:running.active_runs.map(r=>({...r,workflow_id:running.workflow_id,name:running.name})),active_sessions:[],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(running);
    if(url.endsWith('/status')){reads.push(body.run_id);if(body.run_id==='run-old')return Response.json({run_id:body.run_id,status:'succeeded',steps:[]});return Response.json({run_id:body.run_id,status:'running',steps:[],sessions:running.session_runs.find(r=>r.run_id===body.run_id)?.sessions});}
    throw Error(url);
  });
  await page.click(control(page));
  assert.equal(page.elements.get('workflow-detail')?.open,true);
  assert.deepEqual(reads,[]);
  assert.equal(page.elements.get('current-runs')?.hidden,false);
  assert.deepEqual(page.elements.get('current-runs')!.children.map(r=>r.dataset.runId).sort(),['run-active','run-second']);
  await page.click(page.elements.get('current-runs')!.children.find(r=>r.dataset.runId==='run-active')!);
  assert.equal(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.href==='https://example.com/one'),false);
  assert.ok(page.elements.get('run-detail-content')!.children[0]!.children.some(e=>e.dataset.action==='cancel:run-active:one'));
  assert.equal(page.elements.get('current-runs')?.hidden,false);
  await page.click(page.elements.get('current-runs')!.children.find(r=>r.dataset.runId==='run-second')!);
  assert.equal(page.elements.get('run-detail-content')!.children[0]!.children[0]!.textContent,'Starting');
  assert.equal(page.timers.size,1);
  assert.equal(page.timers.size,1);
  assert.equal(page.elements.get('current-runs')?.hidden,false);
  assert.equal(page.elements.get('run-admission')?.hidden,true);
  assert.equal(page.elements.get('workflow-detail')?.open,true);
  assert.deepEqual(reads,['run-active','run-second']);
});

test('default parameters are submitted without opening Options; a terminal Session permits a new Run on the same page',async()=>{
  const w={...workflow,published_run_interface:{kind:'generic',inputs:{duration_minutes:{type:'integer',required:false,default:300,minimum:1,maximum:300}}}};
  const calls:any[]=[];
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(w);
    if(url.endsWith('/run')){calls.push(body);return Response.json({run_id:'run-'+calls.length,status:'admitted'});}
    if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:'failed',steps:[{step_id:'chrome',status:'failed',error_code:'startup_failed'}],sessions:[{step_id:'chrome',recorded_state:'terminated'}]});
    throw Error(url);
  });
  await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
  assert.equal(page.elements.get('run-inputs')?.children.length,1);
  await page.submit(page.elements.get('run-form')!);
  assert.deepEqual(calls[0].inputs,{duration_minutes:300});
  assert.equal(page.elements.get('run-admission')?.hidden,true);
  assert.equal(page.elements.get('run-submit')?.disabled,false);
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.match(page.elements.get('feedback')?.textContent||'',/Failed.*Startup failed/);
  await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
  await page.submit(page.elements.get('run-form')!);
  assert.equal(calls.length,2);
  assert.notEqual(calls[0].idempotency_key,calls[1].idempotency_key);
});

test('an unavailable active Run cannot leave actions for the previously selected Run in view',async()=>{
  const w={...workflow,active_runs:[activeRun,{...activeRun,run_id:'other'}]};
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:w.active_runs.map(r=>({...r,workflow_id:w.workflow_id,name:w.name})),active_sessions:[],truncated:false});
    if(url.endsWith('/workflow'))return Response.json(w);
    if(url.endsWith('/status')){if(body.run_id==='other')throw Error('temporary_unavailable');return Response.json({run_id:body.run_id,status:'succeeded',sessions:[{step_id:'one',recorded_state:'ready',session_url:'https://example.com/one'}]});}
    throw Error(url);
  });
  await page.click(control(page));
  await page.click(page.elements.get('current-runs')!.children.find(r=>r.dataset.runId==='run-active')!);
  assert.equal(page.elements.get('run-detail')?.hidden,false);
  await page.click(page.elements.get('current-runs')!.children.find(r=>r.dataset.runId==='other')!);
  assert.equal(page.elements.get('run-detail')?.hidden,true);
  assert.match(page.elements.get('dialog-feedback')?.textContent||'',/temporary_unavailable/);
  assert.equal(page.elements.get('workflow-detail')?.open,true);
});

test('a stale Ready switch cannot stop a replacement Session',async()=>{
 const replacement={...fixedSession,run_id:'run-replacement',attempt_id:'attempt-replacement',github_run_id:99};
 const latest={...fixedWorkflow,session_runs:[{run_id:replacement.run_id,sessions:[replacement]}],ubuntu_state:{...fixedWorkflow.ubuntu_state,session:replacement}};
 let changed=false;const commands:any[]=[];
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[changed?latest:fixedWorkflow],active_runs:[],active_sessions:[{...(changed?replacement:fixedSession),workflow_id:'wf-example',name:workflow.name}]});
  if(url.endsWith('/workflow'))return Response.json(changed?latest:fixedWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'succeeded',sessions:[b.run_id===replacement.run_id?replacement:fixedSession],steps:[]});
  if(url.endsWith('/session-command')){commands.push(b);return Response.json({status:'running',operation_id:b.operation_id});}
  throw Error(url);
 });
 const old=control(page);changed=true;await page.click(old);
 assert.equal(commands.length,0);
 await page.click(page.all.find(x=>x.dataset.action==='close-dialog')!);
 await page.click(control(page));assert.equal(commands.length,1);assert.equal(commands[0].attempt_id,replacement.attempt_id);
});


test('fixed Ubuntu starts from empty inventory and becomes Ready before workflow metadata is refreshed',async()=>{
 let started=false,ready=false,reads=0,workflowReads=0;
 const idle={...workflow,is_fixed_ubuntu:true,is_singleton_session:true,ubuntu_state:{session:null,slots:[]},session_runs:[]};
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[idle],active_runs:started&&!ready?[{...activeRun,workflow_id:'wf-example',name:idle.name}]:[],active_sessions:ready?[{...fixedSession,workflow_id:'wf-example',name:idle.name}]:[],truncated:false});
  if(url.endsWith('/workflow')){workflowReads++;return Response.json(ready?fixedWorkflow:started?{...idle,active_runs:[activeRun]}:idle);}
  if(url.endsWith('/run')){started=true;return Response.json({run_id:'run-active',status:'admitted'});}
  if(url.endsWith('/status')){reads++;ready=reads>1;return Response.json({run_id:b.run_id,status:reads===1?'running':'succeeded',sessions:reads===1?[]:[fixedSession],steps:[]});}
  throw Error(url);
 });
 await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
 await page.submit(page.elements.get('run-form')!);
 const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
 assert.equal(control(page).attributes['aria-checked'],'true');
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 assert.equal(page.elements.get('new-run'),undefined);
 assert.equal(page.timers.size,0);
 assert.equal(workflowReads,3);
});

test('Unknown new admission never presents the previous Run result',async()=>{
 let started=false;let runRequests=0;
 const recovery={...activeRun,run_id:'run-new',start_state:'start_unknown',recorded_outcome:'queued'};
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[],truncated:false});
  if(url.endsWith('/workflow'))return Response.json(started?{...workflow,active_runs:[recovery],run_recovery:recovery}:workflow);
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:b.run_id==='run-new'?'start_unknown':'succeeded',...(b.run_id==='run-new'?{start_state:'start_unknown'}:{}),steps:[]});
  if(url.endsWith('/result'))return Response.json({run_id:b.run_id,status:'succeeded',result:{value:'OLD_RESULT'},steps:[]});
  if(url.endsWith('/run')){started=true;runRequests++;return Response.json({run_id:'run-new',status:'start_unknown'});}
  throw Error(url);
 });
 await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
 await page.submit(page.elements.get('run-form')!);
 assert.equal(runRequests,1);
 assert.equal(page.elements.get('run-detail')?.hidden,true);
 assert.equal(page.elements.get('run-history'),undefined);
 assert.equal(JSON.parse(page.storage.get('workflow-owner-run:wf-example')!).run_id,'run-new');
 assert.equal(page.elements.get('run-detail-content')!.children.some(x=>x.className==='result-section'),false);
 assert.match(page.elements.get('feedback')?.textContent||'',/unknown/i);
 assert.equal(JSON.parse(page.storage.get('workflow-owner-run:wf-example')!).state,'unknown');
});

test('only current active Run choices are rendered, even with recent historical records',async()=>{
 const historical=Array.from({length:5},(_,i)=>({run_id:'old-'+i,recorded_outcome:'succeeded'}));
 const w={...activeWorkflow,recent_runs:historical,active_runs:[activeRun,{...activeRun,run_id:'second'}]};
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:w.active_runs.map(r=>({...r,workflow_id:w.workflow_id,name:w.name})),active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(w);
  throw Error(url);
 });
 await page.click(control(page));
 assert.deepEqual(page.elements.get('current-runs')!.children.map(r=>r.dataset.runId),['run-active','second']);
 assert.equal(page.elements.get('run-history'),undefined);
});


test('a reserved Ubuntu Session refreshes the initially unmatched device once when Ready',async()=>{
  for(const deviceAvailable of [true,false]){
    let reads=0,workflowReads=0;
    const starting={...fixedSession,recorded_state:'starting'};
    const pending={...fixedWorkflow,session_runs:[{run_id:starting.run_id,sessions:[starting]}],
      ubuntu_state:{session:starting,device:{status:'unmatched',match_count:0},slots:[]}};
    const page=await runPage(async(url,init)=>{
      const body=JSON.parse(String(init.body||'{}'));
      if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...(reads>1?fixedSession:starting),workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
      if(url.endsWith('/workflow')){workflowReads++;if(workflowReads===1)return Response.json(pending);if(!deviceAvailable)throw Error('device snapshot unavailable');return Response.json(fixedWorkflow);}
      if(url.endsWith('/status')){if(body.run_id==='run-old')return Response.json({run_id:body.run_id,status:'succeeded',steps:[]});reads++;return Response.json({run_id:body.run_id,status:reads===1?'running':'succeeded',sessions:[reads===1?starting:fixedSession],steps:[]});}
      throw Error(url);
    });
    await page.click(control(page));
    assert.equal(page.timers.size,1);
    const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
    const card=page.elements.get('run-detail-content')!.children[0]!;
    assert.equal(card.children[0]?.textContent,'Ready');
    assert.equal(card.children.some(x=>x.dataset.action==='stop-session'),deviceAvailable);
    assert.equal(page.elements.get('new-run'),undefined);
    assert.equal(workflowReads,2);
    assert.equal(page.timers.size,0);
    assert.equal(page.elements.get('workflow-detail')?.open,!deviceAvailable);
  }
});

test('leaving during the Ready device lookup cannot commit the obsolete Workflow snapshot',async()=>{
  let reads=0,workflowReads=0,entered!:()=>void,release!:()=>void;
  const started=new Promise<void>(r=>{entered=r;}),blocked=new Promise<void>(r=>{release=r;});
  const starting={...fixedSession,recorded_state:'starting'};
  const pending={...fixedWorkflow,session_runs:[{run_id:starting.run_id,sessions:[starting]}],
    ubuntu_state:{session:starting,device:{status:'unmatched',match_count:0},slots:[]}};
  const page=await runPage(async(url,init)=>{
    const body=JSON.parse(String(init.body||'{}'));
    if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...starting,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
    if(url.endsWith('/workflow')){if(++workflowReads===1)return Response.json(pending);entered();await blocked;return Response.json(fixedWorkflow);}
    if(url.endsWith('/status')){reads++;return Response.json({run_id:body.run_id,status:reads===1?'running':'succeeded',sessions:[reads===1?starting:fixedSession],steps:[]});}
    throw Error(url);
  });
  await page.click(control(page));
  const [id,cb]=[...page.timers][0]!;page.timers.delete(id);const observing=cb();await started;
  const back=page.all.find(x=>x.dataset.action==='close-dialog')!;
  assert.equal(back.disabled,false);
  await page.click(back);
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  release();await observing;
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.equal(page.elements.get('workflow-detail')?.open,false);
  assert.equal(page.timers.size,1);
});

test('a newer exact physical termination during Ready device lookup cannot be overwritten by Ready',async()=>{
  for(const observedIn of ['session_runs','ubuntu_state']){
    let reads=0,workflowReads=0,commands=0;
    const starting={...fixedSession,recorded_state:'starting'};
    const ended={...fixedSession,recorded_state:'terminated'};
    const initial={...fixedWorkflow,session_runs:[{run_id:starting.run_id,sessions:[starting]}],
      ubuntu_state:{session:starting,device:{status:'unmatched',match_count:0},slots:[]}};
    const latest={...fixedWorkflow,session_runs:[{run_id:ended.run_id,sessions:[observedIn==='session_runs'?ended:fixedSession]}],
      ubuntu_state:observedIn==='session_runs'?{session:null,device:null,slots:[]}:{session:ended,device:fixedWorkflow.ubuntu_state.device,slots:[]}};
    const page=await runPage(async(url,init)=>{
      const body=JSON.parse(String(init.body||'{}'));
      if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...starting,workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name}],truncated:false});
      if(url.endsWith('/workflow'))return Response.json(++workflowReads===1?initial:latest);
      if(url.endsWith('/status')){reads++;return Response.json({run_id:body.run_id,status:reads===1?'running':'succeeded',sessions:[reads===1?starting:fixedSession],steps:[]});}
      if(url.endsWith('/session-command')){commands++;throw Error('unexpected command');}
      throw Error(url);
    });
    await page.click(control(page));
    const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
    const card=page.elements.get('run-detail-content')!.children[0]!;
    assert.equal(card.children[0]!.textContent,'Terminated',observedIn);
    assert.equal(card.children.some(x=>x.dataset.action==='stop-session'),false);
    assert.equal(page.elements.get('run-admission')?.hidden,true);
    assert.equal(page.elements.get('run-submit')?.disabled,false);
    assert.equal(page.timers.size,0);
    assert.equal(workflowReads,2);
    assert.equal(reads,2);
    assert.equal(commands,0);
  }
});

test('inventory uses upper-case display names and a global four-position Slot strip without capacity text',async()=>{
 const a={...workflow,workflow_id:'first',name:'code-server'},b={...workflow,workflow_id:'second',name:'Chrome'};
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[a,b],active_runs:[],active_sessions:[{slot:3,workflow_id:'second',name:b.name,run_id:'run-held',recorded_state:'ready'}],truncated:false});
  throw Error(url);
 });
 const rows=page.elements.get('workflow-list')!.children;
 assert.deepEqual(rows.map(r=>r.children[0]!.dataset.workflowId),['second','first']);
 assert.equal(rows[0]!.children[0]!.children[0]!.children[0]!.textContent,'CHROME');
 assert.equal(rows[1]!.children[0]!.children[0]!.children[0]!.textContent,'CODE-SERVER');
 assert.equal(rows[0]!.children[1]!.className,'capsule run-capsule');
 const strip=page.elements.get('session-slots')!;
 assert.deepEqual(strip.children.map(x=>x.dataset.occupied),['false','false','true','false']);
 assert.ok(strip.children.every(x=>x.textContent===''));
});

test('a singleton uses an off/on switch derived from Published capability and preserves the exact active target',async()=>{
 let started=false,cancels=0,runs=0,ended=false;const requests:any[]=[];
 const session={...fixedSession,step_id:'web',private_hostname:null,session_url:'https://example.com/session'};
 const idle={...workflow,is_singleton_session:true,published_run_interface:{kind:'generic',inputs:{duration_minutes:{type:'integer',required:false,default:300,minimum:1,maximum:300}}}};
 const page=await runPage(async(url,init)=>{
  const body=JSON.parse(String(init.body||'{}'));requests.push({url,body});
  if(url.endsWith('/inventory'))return Response.json({workflows:[idle],active_runs:[],active_sessions:started&&!ended?[{...session,workflow_id:idle.workflow_id,name:idle.name,slot:1}]:[],truncated:false});
  if(url.endsWith('/workflow'))return Response.json(started&&!ended?{...idle,session_runs:[{run_id:session.run_id,sessions:[session]}]}:idle);
  if(url.endsWith('/run')){runs++;started=true;return Response.json({run_id:session.run_id,status:'admitted'});}
  if(url.endsWith('/status'))return Response.json({run_id:body.run_id,status:'succeeded',sessions:body.run_id===session.run_id?[{...session,recorded_state:ended?'terminated':'ready'}]:[],steps:[]});
  if(url.endsWith('/cancel')){cancels++;ended=true;return Response.json({cancellation:'terminal_confirmed'});}
  throw Error(url);
 });
 const control=()=>page.elements.get('workflow-list')!.children[0]!.children[1]!;
 const start=control();
 assert.equal(start.attributes.role,'switch');assert.equal(start.attributes['aria-checked'],'false');
 await page.click(start);assert.equal(page.elements.get('workflow-detail')?.open,true);assert.equal(runs,0);
 await page.submit(page.elements.get('run-form')!);
 const stop=control();
 assert.equal(stop.attributes['aria-checked'],'true');
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 assert.equal(page.elements.get('run-admission')?.hidden,true);
 await page.click(page.elements.get('workflow-list')!.children[0]!.children[0]!);
 assert.equal(cancels,0);
 await page.click(control());
 assert.equal(cancels,1);assert.equal(runs,1);assert.equal(control().attributes['aria-checked'],'false');
 assert.equal(page.elements.get('run-admission')?.hidden,true);
});

test('an externally started singleton invalidates an open parameter admission without exposing a Ready card',async()=>{
 const s={...fixedSession,step_id:'web',private_hostname:null};
 const idle={...workflow,is_singleton_session:true};let external=false;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[idle],active_runs:[],active_sessions:external?[{...s,workflow_id:idle.workflow_id,name:idle.name}]:[]});
  if(url.endsWith('/workflow'))return Response.json(external?{...idle,session_runs:[{run_id:s.run_id,sessions:[s]}]}:idle);
  throw Error(url);
 });
 await page.click(control(page));assert.equal(page.elements.get('workflow-detail')?.open,true);
 external=true;await page.inventory.loadInventory();
 assert.equal(control(page).attributes['aria-checked'],'true');
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 assert.equal(page.elements.get('run-submit')?.disabled,true);
});




test('desktop inventory reflects observed start and physical termination without a manual refresh',async()=>{
 const s={...fixedSession,step_id:'web',private_hostname:null,session_url:'https://example.com/session',slot:2};
 const w={...workflow,is_singleton_session:true};
 let state='idle',inventoryReads=0;
 const p=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory')){inventoryReads++;return Response.json({workflows:[w],active_runs:[],active_sessions:state==='ready'?[{...s,workflow_id:w.workflow_id,name:w.name}]:[],truncated:false});}
  if(url.endsWith('/workflow'))return Response.json(state==='ready'?{...w,session_runs:[{run_id:s.run_id,sessions:[s]}]}:w);
  if(url.endsWith('/run')){state='ready';return Response.json({run_id:s.run_id,status:'admitted'});}
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'succeeded',has_business_result:false,sessions:[{...s,recorded_state:state==='ended'?'terminated':'ready'}],steps:[]});
  if(url.endsWith('/cancel')){state='ended';return Response.json({cancellation:'terminal_confirmed'});}
  throw Error(url);
 });
 const slots=()=>p.elements.get('session-slots')!.children.map(x=>x.dataset.occupied);
 await p.click(p.elements.get('workflow-list')!.children[0]!.children[1]!);
 await p.submit(p.elements.get('run-form')!);
 assert.deepEqual(slots(),['false','true','false','false']);
 assert.ok(inventoryReads>=2);
 await p.click(p.elements.get('workflow-list')!.children[0]!.children[1]!);
 assert.deepEqual(slots(),['false','false','false','false']);
 assert.ok(inventoryReads>=3);
});

test('full capacity warns only an idle singleton without disabling admission or an ordinary Workflow',async()=>{
 const w={...workflow,is_singleton_session:true},ordinary={...workflow,workflow_id:'ordinary',name:'Ordinary'};
 const holders=[1,2,3,4].map(slot=>({slot,workflow_id:'other-'+slot,name:'other-'+slot,run_id:'run-'+slot,recorded_state:'ready'}));
 let full=true;
 const p=await runPage(async(url,init)=>{
  const body=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[w,ordinary],active_runs:[],active_sessions:full?holders:holders.slice(0,3),truncated:false});
  if(url.endsWith('/workflow'))return Response.json(body.workflow_id==='ordinary'?ordinary:w);
  throw Error(url);
 });
 await p.click(p.elements.get('workflow-list')!.children.find(x=>x.children[0]?.dataset.workflowId===w.workflow_id)!.children[1]!);
 assert.equal(p.elements.get('run-capacity')?.hidden,false);
 assert.match(await (await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'),emptyEnv)).text(),/All session slots occupied\./);
 assert.equal(p.elements.get('run-submit')?.disabled,false);
 full=false;
 await p.click(p.all.find(x=>x.dataset.action==='check-workflow')!);
 assert.equal(p.elements.get('run-capacity')?.hidden,true);
 full=true;
 await p.click(p.all.find(x=>x.dataset.action==='close-dialog')!);
 await p.click(p.elements.get('workflow-list')!.children.find(x=>x.children[0]?.dataset.workflowId==='ordinary')!.children[1]!);
 assert.equal(p.elements.get('run-capacity')?.hidden,true);
 assert.equal(p.elements.get('run-submit')?.disabled,false);
});

test('single-list controls use matching capsule geometry, with no second page or refresh control',async()=>{
 const html=await (await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'),emptyEnv)).text();
 assert.match(html,/<dialog id="workflow-detail"/);
 assert.doesNotMatch(html,/data-action="(?:refresh|refresh-inventory|back-inventory)"|id="run-default-options"/);
 assert.match(html,/\.capsule::before\{[^}]*width:46px;height:28px;box-sizing:border-box;border-radius:99px;background:var\(--border\);border:0/);
 assert.doesNotMatch(html,/\.capsule::before\{background:var\(--control-border\)/);
 assert.match(html,/@media\(prefers-color-scheme:light\)\{\s*\.slot-segment\[data-tone=empty\]\{background:var\(--border\)\}/);
 assert.doesNotMatch(html,/\.switch-capsule\[aria-checked=false\][^{]*::before\{/);
 assert.match(html,/\.switch-capsule\[aria-checked=false\]:not\(\[data-pending=true\]\):not\(\[data-unknown=true\]\)::after\{background:color-mix\(in srgb,var\(--control-border\) 95%,var\(--fg\)\);box-shadow:none\}/);
 assert.match(html,/\.capsule::after\{[^}]*width:22px;height:22px;border-radius:50%;background:#fff/);
 assert.match(html,/\.switch-capsule\[aria-checked=true\]:not\(\[data-pending=true\]\):not\(\[data-unknown=true\]\)::before\{background:#269a60/);
 assert.doesNotMatch(html,/clip-path:polygon/);
 assert.match(html,/\.workflow-row\{[^}]*height:48px;/); assert.match(html,/\.surface,\.panel\{[^}]*border-radius:var\(--radius\);background:color-mix/); assert.match(html,/workflow-row surface/);
 assert.match(html,/#workflow-list\{display:flex;flex-direction:column;gap:4px\}/);
 assert.match(html,/\.run-icon\{[^}]*left:14px;top:13px;width:18px;height:18px;pointer-events:none/);
 assert.match(html,/\.capsule\[data-pending=true\] \.run-icon,\.capsule\[data-unknown=true\] \.run-icon\{display:none\}/);
 assert.match(html,/\.capsule\[data-pending=true\]::after\{[^}]*left:14px;top:13px;width:18px;height:18px;box-sizing:border-box;[^}]*border:2px solid var\(--fg\)/);
 assert.match(html,/\.capsule\[data-pending=true\]:disabled\{opacity:1\}/);
 assert.match(html,/\.slot-segment\[data-tone=empty\]\{background:var\(--surface\)\}/);
 assert.match(html,/\.slot-segment\[data-tone=unknown\]\{background:var\(--control-border\)\}/);
 assert.match(html,/\.workflow-slot-marker\[data-tone=unknown\]\{background:var\(--control-border\)\}/);
 const s={...workflow,is_singleton_session:true,name:'arbitrary session'},t={...workflow,workflow_id:'ordinary',name:'ordinary'};
 let mutations=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[s,t],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(s);
  mutations++;throw Error(url);
 });
 const controls=page.elements.get('workflow-list')!.children.map(r=>r.children[1]!);
 assert.equal(controls[0]?.className,'capsule switch-capsule');
 assert.equal(controls[1]?.className,'capsule run-capsule');
 const icon=controls[1]!.children[0]!;
 assert.equal(icon.tagName,'SVG');
 assert.equal(icon.attributes['aria-hidden'],'true');
 assert.equal(icon.attributes.focusable,'false');
 assert.equal(icon.children[0]?.attributes.fill,'currentColor');
 assert.equal(icon.children[0]?.attributes.d,'M6.1 2.8 C4.2 1.8 2.8 3 2.8 5 V11 C2.8 13 4.2 14.2 6.1 13.2 L12.1 9.8 C13.8 8.8 13.8 7.2 12.1 6.2 Z');
 assert.equal(controls[0]!.children.length,0);
 assert.equal(controls[0]?.attributes['aria-checked'],'false');
 await page.click(controls[0]!);
 assert.equal(page.elements.get('workflow-detail')?.open,true);
 assert.equal(mutations,0);
 await page.click(page.all.find(x=>x.dataset.action==='close-dialog')!);
 assert.equal(page.elements.get('workflow-detail')?.open,false);
 assert.equal(mutations,0);
});

test('dialog dismissal restores the current workflow control, including after inventory replacement',async()=>{
 const other={...workflow,workflow_id:'other',name:'Other'};
 let records=[workflow,other],mutations=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:records,active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(workflow);
  mutations++;throw Error(url);
 });
 const dialog=page.elements.get('workflow-detail')!;
 const close=page.all.find(x=>x.dataset.action==='close-dialog')!;
 const original=control(page);
 await page.click(original);
 assert.equal(dialog.open,true);
 await page.inventory.refreshInventoryProjection();
 const current=control(page);
 assert.notEqual(original,current);
 await page.click(close);
 assert.equal(dialog.open,false);
 assert.equal(current.focused,true);
 assert.equal(original.focused,false);
 current.focused=false;
 await page.click(current);
 assert.equal(dialog.open,true);
 let prevented=false;
 await dialog.listeners.get('cancel')!({preventDefault(){prevented=true;}});
 assert.equal(prevented,true);
 assert.equal(dialog.open,false);
 assert.equal(current.focused,true);
 await page.click(current);
 records=[other];await page.inventory.refreshInventoryProjection();
 await page.click(close);
 assert.equal(page.elements.get('search-toggle')?.focused,true);
 assert.equal(mutations,0);
});

test('occupied deadline colors distinguish expiry, unknown evidence and empty slots',async()=>{
 const now=Date.now();
 const sessions=[{slot:1,deadline_at:now+31*60000},{slot:2,deadline_at:now+20*60000},{slot:3,deadline_at:now-1},{slot:4,deadline_at:null}]
 .map(s=>({...s,workflow_id:'wf-example',name:workflow.name,run_id:'run-'+s.slot,recorded_state:'ready'}));
 let reads=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory')){reads++;return Response.json({workflows:[workflow],active_runs:[],active_sessions:sessions});}
  throw Error(url);
 });
 const strip=page.elements.get('session-slots')!;
 assert.deepEqual(strip.children.map(x=>x.dataset.tone),['green','yellow','red','unknown']);
 assert.deepEqual(strip.children.map(x=>x.dataset.occupied),['true','true','true','true']);
 assert.ok(strip.children.every(x=>x.textContent===''));
 const row=page.elements.get('workflow-list')!.children[0]!;
 const markers=row.children[0]!.children[1]!;
 assert.deepEqual(markers.children.map(x=>x.dataset.tone),strip.children.map(x=>x.dataset.tone));
 assert.deepEqual(markers.children.map(x=>x.dataset.slot),['1','2','3','4']);
 assert.equal(reads,1);
});

test('deadline timer keeps global Slot segments and workflow row markers in sync',async()=>{
 const deadline=Date.now()+31*60000;
 const session={slot:2,deadline_at:deadline,workflow_id:workflow.workflow_id,name:workflow.name,run_id:'run-held',recorded_state:'ready'};
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[session]});
  throw Error(url);
 });
 const tone=()=>page.elements.get('session-slots')!.children[1]!.dataset.tone;
 const marker=()=>page.elements.get('workflow-list')!.children[0]!.children[0]!.children[1]!.children[0]!.dataset.tone;
 assert.equal(tone(),'green');assert.equal(marker(),'green');
 let [id,callback]=[...page.timers][0]!;page.timers.delete(id);
 page.advance(60002);await callback();
 assert.equal(tone(),'yellow');assert.equal(marker(),'yellow');
 [id,callback]=[...page.timers][0]!;page.timers.delete(id);
 page.advance(20*60000+2);await callback();
 assert.equal(tone(),'red');assert.equal(marker(),'red');
});

test('next Cron time refreshes once at its occurrence and resumes after a hidden page returns',async()=>{
 const first=Date.now()+60000;let next=first,reads=0;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory')){reads++;return Response.json({workflows:[{...workflow,trigger_types:['cron'],next_cron_at:next}],active_runs:[],active_sessions:[],truncated:false});}
  throw Error(url);
 });
 assert.equal(reads,1);
 assert.equal(page.timers.size,1,'only the next Cron occurrence schedules a local timer');
 page.doc.hidden=true;await page.listeners.get('visibilitychange')?.({});
 assert.equal(page.timers.size,0,'hidden pages do not retain a wake-up timer');
 page.advance(first-Date.now()+1000);next=first+60000;
 page.doc.hidden=false;await page.listeners.get('visibilitychange')?.({});
 assert.equal(reads,2,'an expired occurrence refreshes once when the page becomes visible');
 assert.equal(page.timers.size,1,'the refreshed next occurrence is scheduled once');
});

test('next Cron time refreshes once when its one-shot deadline expires while the page remains visible',async()=>{
 const first=Date.now()+60000;let next=first,reads=0;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory')){reads++;return Response.json({workflows:[{...workflow,trigger_types:['cron'],next_cron_at:next}],active_runs:[],active_sessions:[],truncated:false});}
  throw Error(url);
 });
 assert.equal(page.doc.hidden,false);
 assert.equal(reads,1);
 assert.equal(page.timers.size,1,'the next Cron occurrence schedules one local timer');
 const [timerId,refresh]=[...page.timers.entries()][0]!;
 page.timers.delete(timerId);
 page.advance(first-Date.now()+1000);
 next=first+60000;
 await refresh();
 await new Promise(resolve=>setImmediate(resolve));
 assert.equal(page.doc.hidden,false,'the page remains visible throughout the refresh');
 assert.equal(reads,2,'the expired occurrence refreshes inventory exactly once');
 assert.equal(page.timers.size,1,'the refreshed next occurrence is scheduled once');
});

test('latest inventory response wins when an older projection refresh returns after a newer list load',async()=>{
 const older=deferred<Response>(),newer=deferred<Response>(),refreshEntered=deferred<void>(),loadEntered=deferred<void>();
 let reads=0;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory')){
   reads++;
   if(reads===1)return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
   if(reads===2){refreshEntered.resolve(undefined);return older.promise;}
   if(reads===3){loadEntered.resolve(undefined);return newer.promise;}
  }
  throw Error(url);
 });
 const staleRefresh=page.inventory.refreshInventoryProjection();
 await refreshEntered.promise;
 const currentLoad=page.inventory.loadInventory('current');
 await loadEntered.promise;
 const current={...workflow,workflow_id:'current',name:'Current'};
 newer.resolve(Response.json({workflows:[current],active_runs:[],active_sessions:[],truncated:false}));
 await currentLoad;
 const stale={...workflow,workflow_id:'stale',name:'Stale'};
 older.resolve(Response.json({workflows:[stale],active_runs:[],active_sessions:[],truncated:false}));
 await staleRefresh;
 const label=page.elements.get('workflow-list')!.children[0]!.children[0]!.children[0]!.children[0]!.textContent;
 assert.equal(label,'CURRENT');
});

test('a newer projection refresh supersedes an inventory load, ignores its failure and releases its busy state',async()=>{
 const older=deferred<Response>(),newer=deferred<Response>(),after=deferred<Response>();
 const oldEntered=deferred<void>(),refreshEntered=deferred<void>(),afterEntered=deferred<void>();
 let reads=0;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory')){
   reads++;
   if(reads===1)return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
   if(reads===2){oldEntered.resolve(undefined);return older.promise;}
   if(reads===3){refreshEntered.resolve(undefined);return newer.promise;}
   if(reads===4){afterEntered.resolve(undefined);return after.promise;}
  }
  throw Error(url);
 });
 const staleLoad=page.inventory.loadInventory('stale');
 await oldEntered.promise;
 const currentRefresh=page.inventory.refreshInventoryProjection();
 await refreshEntered.promise;
 const current={...workflow,workflow_id:'current',name:'Current'};
 newer.resolve(Response.json({workflows:[current],active_runs:[],active_sessions:[],truncated:false}));
 await currentRefresh;
 const currentLabel=()=>page.elements.get('workflow-list')!.children[0]!.children[0]!.children[0]!.children[0]!.textContent;
 assert.equal(currentLabel(),'CURRENT');
 assert.equal(page.elements.get('status')?.textContent,'');
 assert.equal(page.elements.get('workflow-list')!.children[0]!.children[1]!.disabled,false);
 const afterSearch=page.inventory.loadInventory('after');
 await afterEntered.promise;
 const afterWorkflow={...workflow,workflow_id:'after',name:'After'};
 after.resolve(Response.json({workflows:[afterWorkflow],active_runs:[],active_sessions:[],truncated:false}));
 await afterSearch;
 older.reject(new Error('stale inventory failure'));
 await staleLoad;
 assert.equal(currentLabel(),'AFTER');
 assert.equal(page.elements.get('inventory-retry')?.hidden,true);
 assert.equal(page.elements.get('status')?.textContent,'');
});

test('a failed latest projection preserves its retry feedback when the older load succeeds',async()=>{
 const older=deferred<Response>(),newer=deferred<Response>(),oldEntered=deferred<void>(),newEntered=deferred<void>();
 let reads=0;
 const page=await runPage(async url=>{
  if(!url.endsWith('/inventory'))throw Error(url);
  if(++reads===1)return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
  if(reads===2){oldEntered.resolve(undefined);return older.promise;}
  newEntered.resolve(undefined);return newer.promise;
 });
 const stale=page.inventory.loadInventory();
 await oldEntered.promise;
 const latest=page.inventory.refreshInventoryProjection();
 await newEntered.promise;
 newer.reject(Error('latest inventory failure'));
 await latest;
 assert.match(page.elements.get('status')!.textContent,/latest inventory failure/);
 assert.equal(page.elements.get('inventory-retry')!.hidden,false);
 older.resolve(Response.json({workflows:[{...workflow,name:'Stale'}],active_runs:[],active_sessions:[]}));
 await stale;
 assert.match(page.elements.get('status')!.textContent,/latest inventory failure/);
 assert.equal(page.elements.get('inventory-retry')!.hidden,false);
 assert.equal(page.elements.get('workflow-list')!.children[0]!.children[0]!.children[0]!.children[0]!.textContent,'DAILY REPORT');
});

test('superseded inventory load cannot commit a late selected workflow response',async()=>{
 const detail=deferred<Response>(),entered=deferred<void>();
 let details=0;
 const page=await runPage(async url=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow')){
   if(++details===1)return Response.json(workflow);
   entered.resolve(undefined);return detail.promise;
  }
  throw Error(url);
 });
 await page.click(control(page));
 const oldLoad=page.inventory.loadInventory();
 await entered.promise;
 await page.inventory.refreshInventoryProjection();
 const before=page.elements.get('workflow-title')?.textContent;
 detail.resolve(Response.json({...workflow,name:'Obsolete details'}));
 await oldLoad;
 assert.equal(page.elements.get('workflow-title')?.textContent,before);
});

test('lost admission before persistence offers a safe original-intent retry',async()=>{
 const submissions:any[]= []; let checks=0;
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow')){if(b.idempotency_key)checks++;return Response.json({...workflow,run_recovery:null});}
  if(url.endsWith('/run')){submissions.push(b);throw Error('connection lost before request reached server');}
  throw Error(url);
 });
 const control=()=>page.elements.get('workflow-list')!.children[0]!.children[1]!;
 await page.click(control());page.elements.get('input-duration_minutes')!.value='17';await page.submit(page.elements.get('run-form')!);
 await page.click(page.all.find(e=>e.dataset.action==='close-dialog')!);
 await page.click(control());
 await page.click(page.elements.get('check-run')!);
 const state=JSON.parse(page.storage.get('workflow-owner-run:wf-example')!);
 assert.equal(page.elements.get('retry-original')?.hidden,false);
 const originalKey=state.key;
 await page.click(page.elements.get('retry-original')!);
 assert.equal(page.elements.get('run-admission')?.hidden,false);
 assert.equal(page.elements.get('input-duration_minutes')?.value,'17');
 await page.submit(page.elements.get('run-form')!);
 assert.equal(submissions.length,2);
 assert.ok(checks>=1);
 assert.deepEqual(submissions[1],submissions[0]);
 assert.deepEqual(submissions[0].inputs,{duration_minutes:17});
 assert.equal(JSON.parse(page.storage.get('workflow-owner-run:wf-example')!).key,originalKey);
});

test('one ready physical singleton plus another active run can stop from the list',async()=>{
 const session={...fixedSession,step_id:'web',session_mode:'temporary',session_url:'https://example.com/'};
 const w={...workflow,is_singleton_session:true,session_runs:[{run_id:session.run_id,sessions:[session]}],active_runs:[activeRun,{...activeRun,run_id:'run-second'}]};
 const cancels:any[]=[];
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:w.active_runs.map(r=>({...r,workflow_id:w.workflow_id,name:w.name})),active_sessions:[{...session,slot:1,workflow_id:w.workflow_id,name:w.name}]});
  if(url.endsWith('/workflow'))return Response.json(w);
  if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'running',sessions:b.run_id===session.run_id?[session]:[],steps:[]});
  if(url.endsWith('/cancel')){cancels.push(b);return Response.json({cancellation:'requested'});}
  throw Error(url);
 });
 const control=page.elements.get('workflow-list')!.children[0]!.children[1]!;
 assert.equal(control.dataset.mode,'stop');
 await page.click(control);
 assert.deepEqual(cancels,[{run_id:session.run_id,step_id:session.step_id}]);
 assert.equal(page.elements.get('workflow-detail')?.open,false);
});

test('a ready singleton outside search results retains its correct control',async()=>{
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[{...workflow,workflow_id:'search-match'},{...fixedWorkflow,workflow_id:'hidden-singleton',name:'Chrome'}],active_runs:[],active_sessions:[{...fixedSession,workflow_id:'hidden-singleton',name:'Chrome',slot:1}]});
  throw Error(url);
 });
 const c=page.elements.get('workflow-list')!.children.find(r=>r.children[0]?.dataset.workflowId==='hidden-singleton')!.children[1]!;
 assert.equal(c.attributes.role,'switch');
 assert.equal(c.attributes['aria-checked'],'true');
 assert.equal(c.dataset.mode,'stop');
});
test('unknown normal Stop is not represented as a confirmed in-progress operation',async()=>{
 const w={...fixedWorkflow,active_runs:[]};
 const key='workflow-owner-stop:attempt-fixed:42:3';
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[{...fixedSession,workflow_id:w.workflow_id,name:w.name,slot:1}]});
  throw Error(url);
 },true,{[key]:JSON.stringify({request_id:'old-request',operation_id:'old-operation',action:'request-stop',state:'unknown'})});
 const c=page.elements.get('workflow-list')!.children[0]!.children[1]!;
 assert.equal(c.dataset.unknown,'true');
});

test('active business work after a Session terminates remains observed',async()=>{
 const w={...workflow,is_singleton_session:false};
 let reads=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[{...activeRun,workflow_id:w.workflow_id,name:w.name}],active_sessions:[]});
  if(url.endsWith('/status')){reads++;return Response.json({run_id:activeRun.run_id,status:reads===1?'running':'succeeded',has_business_result:true,sessions:[{...fixedSession,recorded_state:'terminated'}],steps:[{step_id:'task',status:reads===1?'running':'succeeded'}]});}
  throw Error(url);
 });
 const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
 const c=page.elements.get('workflow-list')!.children[0]!.children[1]!;
 assert.ok(page.timers.size>0,'active Run needs continued bounded observation');
});
test('failed background status read must not leave a permanent loading indicator',async()=>{
 const w={...workflow,is_singleton_session:false};let reads=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[{...activeRun,workflow_id:w.workflow_id,name:w.name}],active_sessions:[]});
  if(url.endsWith('/status')){reads++;throw Error('temporary status failure');}
  throw Error(url);
 });
 const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
 const c=page.elements.get('workflow-list')!.children[0]!.children[1]!;
 assert.notEqual(c.dataset.pending,'true','loading must not continue after observation has stopped');
});

test('observation of a reserved Run cannot renew the original six-minute window',async()=>{
 const w={...workflow,is_singleton_session:false};
 let reads=0,inventoryReads=0;
 const pending={...activeRun,start_state:'reserved',recorded_outcome:'queued',workflow_id:w.workflow_id,name:w.name};
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory')){inventoryReads++;return Response.json({workflows:[w],active_runs:[pending],active_sessions:[]});}
  if(url.endsWith('/status')){reads++;return Response.json({run_id:pending.run_id,status:'start_unknown',start_state:'reserved',steps:[]});}
  throw Error(url);
 });
 for(let i=0;i<31&&page.timers.size;i++){
  page.advance(12000);
  const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
 }
 assert.equal(page.timers.size,0);
 assert.ok(reads<=30);
 assert.notEqual(page.elements.get('workflow-list')!.children[0]!.children[1]!.dataset.pending,'true');
});

test('a continuously running task stops animating after its bounded observation without renewal',async()=>{
 const w={...workflow,is_singleton_session:false};
 const run={...activeRun,workflow_id:w.workflow_id,name:w.name};
 let reads=0;
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[run],active_sessions:[]});
  if(url.endsWith('/status')){reads++;return Response.json({run_id:run.run_id,status:'running',start_state:'started',steps:[]});}
  throw Error(url);
 });
 for(let i=0;i<30;i++){
  assert.equal(page.timers.size,1);
  page.advance(12000);
  const [id,cb]=[...page.timers][0]!;page.timers.delete(id);await cb();
 }
 assert.equal(reads,29);
 assert.equal(page.timers.size,0);
 assert.equal(page.elements.get('workflow-list')!.children[0]!.children[1]!.dataset.pending,'false');
 await page.click(page.all.find(x=>x.dataset.action==='retry-inventory')!);
 assert.equal(page.timers.size,0);
});


test('failed admission leaves the open parameter card displaying exactly the retained request even when refresh fails',async()=>{
 for(const failRefresh of [false,true]){
  const sent:any[]=[];
  const page=await runPage(async(url,init)=>{
   const b=JSON.parse(String(init.body||'{}'));
   if(url.endsWith('/inventory'))return Response.json({workflows:[workflow],active_runs:[],active_sessions:[]});
   if(url.endsWith('/workflow')){
    if(failRefresh&&sent.length)throw Error('temporary refresh failure');
    return Response.json({...workflow,run_recovery:null});
   }
   if(url.endsWith('/run')){sent.push(b);throw Error('connection lost');}
   throw Error(url);
  });
  await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
  page.elements.get('input-duration_minutes')!.value='17';
  await page.submit(page.elements.get('run-form')!);
  assert.equal(page.elements.get('workflow-detail')?.open,true);
  assert.equal(page.elements.get('run-admission')?.hidden,false);
  assert.equal(page.elements.get('input-duration_minutes')?.value,'17');
  assert.equal(page.elements.get('input-duration_minutes')?.disabled,true);
  await page.submit(page.elements.get('run-form')!);
  assert.equal(sent.length,2);
  assert.deepEqual(sent[1],sent[0]);
 }
});

test('a superseded unknown admission resolves only on explicit Check with an exact absent receipt',async()=>{
 const original={key:'original-key',published_version_id:'published-1',state:'unknown',inputs:{duration_minutes:17}};
 const w={...workflow,published_version_id:'published-2'};
 const submitted:any[]=[];
 let receiptReads=0;
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow')){
   if(b.idempotency_key===original.key){receiptReads++;return Response.json({...w,run_recovery:null});}
   return Response.json(w);
  }
  if(url.endsWith('/run')){submitted.push(b);return Response.json({run_id:'run-new',status:'queued'});}
  if(url.endsWith('/status'))return Response.json({run_id:'run-new',status:'running',steps:[]});
  throw Error(url);
 },true,{'workflow-owner-run:wf-example':JSON.stringify(original)});
 const control=()=>page.elements.get('workflow-list')!.children[0]!.children[1]!;
 await page.click(control());
 assert.equal(receiptReads,1);
 assert.ok(page.storage.has('workflow-owner-run:wf-example'));
 assert.equal(page.elements.get('retry-original')?.hidden,true);
 await page.click(page.elements.get('check-run')!);
 assert.equal(receiptReads,2);
 assert.equal(page.storage.has('workflow-owner-run:wf-example'),false);
 assert.equal(submitted.length,0);
 assert.equal(control().dataset.mode,'start');
 await page.click(page.all.find(x=>x.dataset.action==='close-dialog')!);
 await page.click(control());
 assert.equal(page.elements.get('input-duration_minutes')?.value,'300');
 await page.submit(page.elements.get('run-form')!);
 assert.equal(submitted.length,1);
 assert.equal(submitted[0].expected_published_version_id,'published-2');
 assert.notEqual(submitted[0].idempotency_key,original.key);
});

test('Check never discards an old intent on unavailable lookup or missing known Run receipt',async()=>{
 for(const caseName of ['lookup failure','lookup omitted','known run missing','same version absent','old receipt exists']){
  const original={key:'original-key',published_version_id:'published-1',state:'unknown',inputs:{duration_minutes:17},...(caseName==='known run missing'?{run_id:'run-existing'}:{})};
  const w={...workflow,published_version_id:caseName==='same version absent'?'published-1':'published-2'};
  const receipt={...activeRun,run_id:'run-existing',start_state:'start_unknown',recorded_outcome:'queued'};
  let checks=0,mutations=0;
  const page=await runPage(async(url,init)=>{
   const b=JSON.parse(String(init.body||'{}'));
   if(url.endsWith('/inventory'))return Response.json({workflows:[w],active_runs:[],active_sessions:[]});
   if(url.endsWith('/workflow')){
    checks++;
    if(caseName==='lookup failure'&&checks>1)throw Error('temporary failure');
    return Response.json({...w,...(caseName==='lookup omitted'?{}:{run_recovery:caseName==='old receipt exists'?receipt:null})});
   }
   if(url.endsWith('/status'))return Response.json({run_id:b.run_id,status:'start_unknown',start_state:'start_unknown',steps:[]});
   if(url.endsWith('/run'))mutations++;
   throw Error(url);
  },true,{'workflow-owner-run:wf-example':JSON.stringify(original)});
  await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
  await page.click(page.elements.get('check-run')!);
  const remaining=JSON.parse(page.storage.get('workflow-owner-run:wf-example')!);
  assert.equal(remaining.key,original.key,caseName);
  assert.equal(remaining.state,'unknown',caseName);
  assert.equal(mutations,0,caseName);
 }
});


test('inventory empty message is visible only when no rows exist; states never add a second line',async()=>{
 for(const empty of [true,false]){
  const idle={...workflow,name:'CHROME',is_singleton_session:true};
  const paused={...workflow,workflow_id:'paused',name:'PAUSED',state:'paused'};
  const draft={...workflow,workflow_id:'draft',name:'SCRAPE-RELAY-DAILY-REPORT-EMAIL',published_version_id:null,state:'draft'};
  const holder={...fixedSession,workflow_id:idle.workflow_id,name:idle.name,recorded_state:'queued',slot:1};
  const page=await runPage(async(url)=>{
   if(url.endsWith('/inventory'))return Response.json({workflows:empty?[]:[idle,paused,draft],active_runs:[],active_sessions:empty?[]:[holder]});
   throw Error(url);
  });
  assert.equal(page.elements.get('inventory-empty')?.hidden,!empty);
  for(const row of page.elements.get('workflow-list')!.children){
   assert.equal(row.children[0]!.children[0]!.children.length,1);
  }
  if(!empty){
   const row=page.elements.get('workflow-list')!.children[0]!;
   assert.match(row.children[1]!.attributes['aria-label'],/Queued/);
   assert.equal(row.children[1]!.dataset.pending,'true');
   assert.equal(page.elements.get('workflow-list')!.children.find(r=>r.children[0]!.dataset.workflowId==='draft')!.children[1]!.disabled,true);
  }
 }
});
test('dialog starts at a static focus anchor and does not display raw Session connection',async()=>{
 const html=await (await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'),emptyEnv)).text();
 assert.match(html,/<h2 id="workflow-title" tabindex="-1" autofocus><\/h2>/);
 assert.match(html,/#workflow-title:focus\{outline:none\}/);
 assert.match(html,/<dialog id="workflow-detail" aria-labelledby="workflow-title">/);
 assert.doesNotMatch(html,/aria-label="Close" autofocus/);
 const page=await runPage(async(url)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[fixedWorkflow],active_runs:[],active_sessions:[{...fixedSession,recorded_state:'starting',workflow_id:fixedWorkflow.workflow_id,name:fixedWorkflow.name,slot:1}]});
  if(url.endsWith('/workflow'))return Response.json(fixedWorkflow);
  if(url.endsWith('/status'))return Response.json({run_id:fixedSession.run_id,status:'running',sessions:[{...fixedSession,recorded_state:'starting',session_url:'https://example.com/session'}],steps:[]});
  throw Error(url);
 });
 await page.click(control(page));
 const card=page.elements.get('run-detail-content')!.children[0]!;
 assert.equal(card.children.some(e=>e.href||e.textContent.includes('ssh runner@')),false);
 assert.equal(page.elements.get('workflow-detail')?.open,true);
});


test('bounded integer inputs use generic empty placeholders without changing Published numeric values',async()=>{
 const wf={...workflow,published_run_interface:{kind:'generic',inputs:{duration_minutes:{type:'integer',description:'Session lifetime (minutes)',required:true,minimum:5,maximum:90,default:17},batch_size:{type:'integer',required:false,minimum:1,maximum:12}}}};
 let received:any;
 const page=await runPage(async(url,init)=>{
  if(url.endsWith('/inventory'))return Response.json({workflows:[wf],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json(wf);
  if(url.endsWith('/run')){received=JSON.parse(String(init.body));return Response.json({run_id:'run-test',status:'admitted'});}
  if(url.endsWith('/status'))return Response.json({run_id:'run-test',status:'succeeded',steps:[]});
  throw Error(url);
 });
 await page.click(page.elements.get('workflow-list')!.children[0]!.children[1]!);
 const input=page.elements.get('input-duration_minutes')!;
 assert.equal(input.type,'number');assert.equal(input.min,'5');assert.equal(input.max,'90');assert.equal(input.value,'17');assert.equal(input.required,true);
 assert.equal(input.placeholder,'5–90');
 assert.equal(page.elements.get('run-inputs')?.children[0]?.textContent,'Session lifetime (minutes)');
 assert.equal(page.elements.get('run-inputs')?.children[1]?.textContent,'batch_size');
 assert.equal(page.all.some(e=>e.className==='field-hint'),false);
 const generic=page.elements.get('input-batch_size')!;
 assert.equal(generic.type,'number');assert.equal(generic.min,'1');assert.equal(generic.max,'12');
 assert.equal(generic.placeholder,'1–12');assert.equal(generic.value,'');
 assert.equal(page.all.some(e=>e.className==='bounded-input'),false);
 input.value='';
 assert.equal(input.value,'');
 assert.equal(input.placeholder,'5–90');
 input.value='23';
 await page.submit(page.elements.get('run-form')!);
 assert.equal(received.inputs.duration_minutes,23);
});

test('typed Run controls use native values and recover a confirmed parameter rejection',async()=>{
 const typed={...workflow,published_run_interface:{kind:'generic',undeclared_input_policy:'reject',inputs:{
  urls:{type:'array',description:'Download links',items:{type:'string'},minItems:1,required:true},
  path:{type:'string',required:true,minLength:1,examples:['/Storage/Folder']},
  tool:{type:'string',enum:['aria2','PikPak','115 Open'],default:'aria2'},
  operation:{type:'string',enum:['copy','move'],default:'copy'},
  requiredChoice:{type:'string',enum:['yes','no'],required:true},
  optionalChoice:{type:'string',enum:['TCP','UDP']},
  minutes:{type:'integer',minimum:1,maximum:300,default:60},
  ratio:{type:'number',default:0},
  date:{type:'string',format:'date'},
  enabled:{type:'boolean',default:false},
  note:{type:'string'},
 }}};
 const sent:any[]=[];
 const page=await runPage(async(url,init)=>{
  const b=JSON.parse(String(init.body||'{}'));
  if(url.endsWith('/inventory'))return Response.json({workflows:[typed],active_runs:[],active_sessions:[]});
  if(url.endsWith('/workflow'))return Response.json({...typed,...(b.idempotency_key?{run_recovery:null}:{})});
  if(url.endsWith('/run')){
   sent.push(b);
   if(sent.length===1)return Response.json({error:'invalid_input_constraint',field:'urls'},{status:422});
   return Response.json({run_id:'new',status:'queued'});
  }
  if(url.endsWith('/status'))return Response.json({run_id:'new',status:'running',steps:[]});
  throw Error(url);
 });
 await page.click(control(page));
 const field=(key:string)=>page.elements.get('input-'+key)!;
 assert.equal(page.elements.get('json-inputs'),undefined);
 assert.equal(field('urls').tagName,'TEXTAREA');
 assert.equal(field('tool').tagName,'SELECT');
 assert.deepEqual(field('tool').children.map(x=>x.textContent),['Aria2','PikPak','115 Open']);
 assert.equal(field('tool').value,'1');
 assert.deepEqual(field('operation').children.map(x=>x.textContent),['Copy','Move']);
 assert.deepEqual(field('operation').children.map(x=>x.value),['1','2']);
 assert.equal(field('operation').value,'1');
 assert.deepEqual(field('enabled').children.map(x=>x.textContent),['True','False']);
 assert.deepEqual(field('requiredChoice').children.map(x=>x.textContent),['Select…','Yes','No']);
 assert.equal(field('requiredChoice').value,'');
 assert.equal(field('requiredChoice').required,true);
 assert.deepEqual(field('optionalChoice').children.map(x=>x.textContent),['Not supplied','TCP','UDP']);
 assert.equal(field('optionalChoice').value,'');
 assert.equal(field('path').placeholder,'/Storage/Folder');
 assert.equal(field('path').value,'');
 assert.equal(field('minutes').min,'1');
 assert.equal(field('minutes').max,'300');
 assert.equal(field('date').type,'date');
 assert.equal(field('urls').placeholder,'One item per line');
 assert.equal(page.elements.get('run-inputs')?.children[0]?.textContent,'Download links');
 assert.equal(page.elements.get('run-inputs')?.children[1]?.textContent,'path');
 assert.equal(page.all.some(e=>e.className==='field-hint'),false);
 field('urls').value='https://example.test/a\nhttps://example.test/b';
 field('path').value='/download';
 field('tool').value='2';
 field('operation').value='2';
 field('requiredChoice').value='1';
 field('date').value='2028-02-29';
 await page.input(field('note')); // explicitly supplied empty string
 await page.submit(page.elements.get('run-form')!);
 assert.deepEqual(sent[0].inputs,{urls:['https://example.test/a','https://example.test/b'],
  path:'/download',tool:'PikPak',operation:'move',requiredChoice:'yes',minutes:60,ratio:0,date:'2028-02-29',enabled:false,note:''});
 assert.equal(field('urls').value,'https://example.test/a\nhttps://example.test/b');
 assert.equal(field('urls').disabled,false);
 assert.equal(field('urls').getAttribute('aria-invalid'),'true');
 assert.match(page.elements.get('dialog-feedback')!.textContent,/urls:/);
 field('urls').value='https://example.test/c';
 field('tool').value='1';
 await page.input(field('urls'));
 assert.equal(field('urls').getAttribute('aria-invalid'),null);
 assert.equal(page.elements.get('dialog-feedback')!.textContent,'');
 await page.submit(page.elements.get('run-form')!);
 assert.equal(sent.length,2);
 assert.notEqual(sent[1].idempotency_key,sent[0].idempotency_key);
 assert.deepEqual(sent[1].inputs,{...sent[0].inputs,urls:['https://example.test/c'],tool:'aria2'});
});
