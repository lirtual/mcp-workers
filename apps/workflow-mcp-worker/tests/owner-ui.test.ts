import test from 'node:test';
import assert from 'node:assert/strict';
import vm from 'node:vm';
import { handleOwnerUi, isOwnerUiPath } from '../src/owner-ui.ts';
import type { Env } from '../src/store.ts';

const emptyEnv = {} as unknown as Env;

test('Owner page is same-origin, no-store, and does not expose Worker credentials', async () => {
  const response = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'), emptyEnv);
  const html = await response.text();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.match(response.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
  assert.match(html, /Sign in with Clerk/);
  assert.match(html, /Start Ubuntu/);
  assert.match(html, /Stop Session/);
  const visibleMarkup=html.slice(html.indexOf('<section id="details"'),html.indexOf('<script'));
  assert.doesNotMatch(visibleMarkup, /Workflow Run|Physical Session|Four Session slots|Operation result|The stop request follows/);
  assert.doesNotMatch(html, /MCP_ACCESS_TOKEN|WORKFLOW_GITHUB_DISPATCH_TOKEN|CLOUDFLARE_API_TOKEN/);
});

test('Owner API rejects cross-origin and unauthenticated requests before touching services', async () => {
  const crossOrigin = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state', {
    method: 'POST', headers: { origin: 'https://attacker.example', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(crossOrigin.status, 403);
  const unauthenticated = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state', {
    method: 'POST', headers: { origin: 'https://workflow.lirtual.dpdns.org', 'content-type': 'application/json' }, body: '{}',
  }), emptyEnv);
  assert.equal(unauthenticated.status, 401);
  const wrongMethod = await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/owner-api/state'), emptyEnv);
  assert.equal(wrongMethod.status, 405);
});

test('Owner UI routing does not capture the existing MCP endpoint', () => {
  assert.equal(isOwnerUiPath('/'), true);
  assert.equal(isOwnerUiPath('/owner-api/state'), true);
  assert.equal(isOwnerUiPath('/mcp'), false);
});

function element():any{return {hidden:false,disabled:false,dataset:{} as Record<string,string>,textContent:'',href:'',value:'300',removeAttribute(name:string){if(name==='href')this.href='';},addEventListener(_name:string,_handler:(event?:any)=>unknown){}};}

async function runPage(fetchImpl:(url:string,init:RequestInit)=>Promise<Response>,initialStorage:Record<string,string>={},signedIn=true){
  const response=await handleOwnerUi(new Request('https://workflow.lirtual.dpdns.org/'),emptyEnv);
  const html=await response.text();
  const script=[...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/g)].map(x=>x[1]).find(x=>x.includes('const config='));
  assert.ok(script,'rendered page JavaScript must be present');
  const elements=new Map<string,ReturnType<typeof element>>();
  const get=(id:string)=>{if(!elements.has(id))elements.set(id,element());return elements.get(id)!;};
  const actionIds=['refresh','browser-open','browser-status','browser-close','normal-stop','stop-status'];
  const buttons=actionIds.map(id=>{const e=get(id);e.dataset.action=id==='refresh'?'refresh':id;return e;});
  const events=new Map<string,(event?:any)=>unknown>();
  for(const button of buttons)button.addEventListener=(name:string,handler:(event?:any)=>unknown)=>events.set(button.dataset.action+':'+name,handler);
  get('duration-form').addEventListener=(name:string,handler:(event?:any)=>unknown)=>events.set('submit:'+name,handler);
  get('operation-reconcile').addEventListener=(name:string,handler:(event?:any)=>unknown)=>events.set('reconcile:'+name,handler);
  const doc={hidden:false,getElementById:get,createElement:()=>({setAttribute(){}}),querySelectorAll:(selector:string)=>selector==='button[data-action]'?buttons:[],
    addEventListener(){},head:{appendChild(node:any){doc.clerkScript=node;}}} as any;
  const storage=new Map<string,string>(Object.entries(initialStorage));
  const timers=new Map<number,{callback:()=>unknown,delay:number}>();let nextTimer=0;
  for(const id of ['signin-panel','details','chrome','stop','start-wrap','browser-link','operation-reconcile'])get(id).hidden=true;
  const tickChrome=async()=>{
    const entry=[...timers].find(([,timer])=>timer.delay===5000);
    assert.ok(entry,'pending Chrome follow-up timer');
    timers.delete(entry[0]);await entry[1].callback();
  };
  const context={document:doc,sessionStorage:{getItem:(key:string)=>storage.get(key)??null,setItem:(key:string,value:string)=>storage.set(key,value)},
    crypto,URL,AbortSignal,fetch:fetchImpl,Clerk:{session:{getToken:async()=> 'fixture-token'},load:async()=>{},isSignedIn:signedIn},
    setTimeout:(callback:()=>unknown,delay:number)=>{const id=++nextTimer;timers.set(id,{callback,delay});return id;},clearTimeout:(id:number)=>{timers.delete(id);},console};
  vm.runInNewContext(script,context);
  await doc.clerkScript.onload();
  return {doc,elements,events,storage,tickChrome,timers};
}

const attemptA='123e4567-e89b-42d3-a456-426614174002';
const runState=()=>({workflow:{name:'Ubuntu',state:'active'},duration:{available:true,default:300},
  recent_runs:[],session:{attempt_id:attemptA,github_run_id:42,github_run_attempt:1,run_id:'run-active',recorded_state:'ready'},
  device:{device_id:'123e4567-e89b-42d3-a456-426614174001',status:'online',capability_hints:{shell:'reported_enabled'}},slots:[]});

test('signed-out Owner shows an explicit login state without exposing controls',async()=>{
  const {elements}=await runPage(async()=>{throw new Error('signed-out page must not fetch state');},{},false);
  assert.match(elements.get('status')!.textContent,/Sign in to manage Ubuntu Session/);
  assert.equal(elements.get('signin-panel')!.hidden,false);
  assert.equal(elements.get('details')!.hidden,true);
});

test('Chrome Open automatically reconciles the same operation and checks until Ready',async()=>{
  const actions:string[]=[];let openedId='';let reads=0;let statusCount=0;
  const {events,elements,storage,tickChrome,timers}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));actions.push(body.action);
    if(body.action==='browser-open'){openedId=body.operation_id;return Response.json({operation_id:openedId,status:'running'});}
    if(body.action==='operation-status'){
      assert.equal(body.operation_id,openedId);
      reads++;
      return Response.json({operation_id:openedId,status:reads===1?'running':'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
    }
    if(body.action==='browser-status'){statusCount++;return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});}
    if(body.action==='read-output'){
      return Response.json({status:'completed',eof:true,text:statusCount?'ready https://abc-123.trycloudflare.com':'starting'});
    }
    throw Error('unexpected command '+body.action);
  });
  await events.get('browser-open:click')?.();
  assert.equal(elements.get('operation-reconcile')!.hidden,false);
  assert.equal(elements.get('browser-open')!.disabled,true);
  await tickChrome(); // Same original operation is still running.
  assert.equal(elements.get('operation-reconcile')!.hidden,false);
  await tickChrome(); // Recover original output: starting.
  assert.equal(elements.get('feedback')!.textContent,'Chrome status: starting.');
  await tickChrome(); // One status check, not a second Open.
  assert.equal(elements.get('browser-link')!.href,'https://abc-123.trycloudflare.com/');
  assert.equal(elements.get('feedback')!.textContent,'Chrome is ready.');
  assert.equal(actions.filter(x=>x==='browser-open').length,1);
  assert.equal(statusCount,1);
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').session_ops['browser-open'],undefined);
  assert.equal([...timers.values()].filter(x=>x.delay===5000).length,0);
});

test('reloaded Owner resumes only the original pending Chrome operation',async()=>{
  const device='123e4567-e89b-42d3-a456-426614174001';
  const initialStorage={'workflow-owner-session':JSON.stringify({
    target_key:[attemptA,42,1,device].join(':'),
    session_ops:{'browser-open':{operation_id:'web-original',request_id:'original',state:'unknown'}}
  })};
  const actions:Record<string,unknown>[]=[];
  const {elements,storage,tickChrome}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));actions.push(body);
    if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
    if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:'ready https://abc-123.trycloudflare.com'});
    throw new Error('must recover original operation, not dispatch '+body.action);
  },initialStorage);
  await tickChrome();
  assert.deepEqual(actions.map(x=>x.action),['operation-status','read-output']);
  assert.equal(actions[0].operation_id,'web-original');
  assert.equal(elements.get('browser-link')!.href,'https://abc-123.trycloudflare.com/');
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').session_ops['browser-open'],undefined);
});

test('bounded Chrome follow-up retains an unknown operation without re-sending Open',async()=>{
  let opens=0,checks=0;
  const {events,elements,storage,tickChrome,timers}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));
    if(body.action==='browser-open'){opens++;return Response.json({operation_id:body.operation_id,status:'running'});}
    if(body.action==='operation-status'){checks++;return Response.json({operation_id:body.operation_id,status:'running'});}
    throw new Error('unexpected '+body.action);
  });
  await events.get('browser-open:click')?.();
  for(let i=0;i<12;i++)await tickChrome();
  assert.equal(opens,1);
  assert.equal(checks,12);
  assert.equal([...timers.values()].filter(x=>x.delay===5000).length,0);
  assert.equal(elements.get('browser-link')!.hidden,true);
  assert.match(elements.get('feedback')!.textContent,/Use Check/);
  assert.ok(JSON.parse(storage.get('workflow-owner-session')||'{}').session_ops['browser-open']);
});

test('Chrome Close follows closing to closed without starting another Close',async()=>{
  let closeCount=0,statusCount=0;
  const {events,elements,tickChrome}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));
    if(body.action==='browser-close')closeCount++;
    if(body.action==='browser-status')statusCount++;
    if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:!closeCount?'ready https://abc-123.trycloudflare.com':statusCount===1?'closing':'closed'});
    return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  });
  // First observe Ready so the Close button is shown.
  await events.get('browser-status:click')?.();
  await events.get('browser-close:click')?.();
  assert.equal(elements.get('feedback')!.textContent,'Chrome status: closing.');
  await tickChrome();
  assert.equal(elements.get('feedback')!.textContent,'Chrome is closed.');
  assert.equal(closeCount,1);assert.equal(statusCount,2);
});

test('Chrome follow-up pauses when tab becomes hidden',async()=>{
  const {events,doc,timers,tickChrome}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));
    if(body.action==='browser-open')return Response.json({operation_id:body.operation_id,status:'running'});
    return Response.json({status:'unavailable'});
  });
  await events.get('browser-open:click')?.();
  assert.equal([...timers.values()].filter(x=>x.delay===5000).length,1);
  doc.hidden=true;
  await tickChrome();
  assert.equal([...timers.values()].filter(x=>x.delay===5000).length,0);
});

test('actual page script sends the observed Attempt and opens only the verified Chrome Ready link',async()=>{
  const commands:Record<string,unknown>[]=[];
  const {elements,events}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));commands.push(body);
    if(body.action==='read-output')return Response.json({status:'completed',state:'completed',exit_code:0,eof:true,
      text:'ready https://abc-123.trycloudflare.com'});
    return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  });
  await events.get('browser-status:click')?.();
  const command=commands.find(x=>x.action==='browser-status')!;
  assert.equal(command.attempt_id,attemptA);
  assert.equal(command.github_run_id,42);
  assert.equal(command.github_run_attempt,1);
  assert.equal(command.device_id,'123e4567-e89b-42d3-a456-426614174001');
  assert.equal(elements.get('browser-link')?.hidden,false);
  assert.equal(elements.get('browser-link')?.href,'https://abc-123.trycloudflare.com/');
  assert.equal(elements.get('feedback')?.textContent,'Chrome is ready.');
  await events.get('refresh:click')?.();
  assert.equal(elements.get('feedback')?.textContent,'Chrome is ready.');
});

test('background Run recovery does not overwrite a newer Chrome result',async()=>{
  const run={run_id:'run-active',published_version_id:'pinned-version',start_state:'started',recorded_outcome:'succeeded'};
  const state={...runState(),recent_runs:[run],run_recovery:run};
  const initialStorage={'workflow-owner-session':JSON.stringify({run_intent:{key:'start-key',run_id:'run-active',state:'accepted'}})};
  const {events,elements}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(state);
    const body=JSON.parse(String(init.body));
    if(body.action==='read-output')return Response.json({status:'completed',eof:true,text:'ready https://host.trycloudflare.com'});
    return Response.json({status:'completed',operation_id:body.operation_id,session_id:'123e4567-e89b-42d3-a456-426614174003'});
  },initialStorage);
  await events.get('browser-status:click')?.();
  assert.equal(elements.get('feedback')!.textContent,'Chrome is ready.');
  await events.get('refresh:click')?.();
  assert.equal(elements.get('feedback')!.textContent,'Chrome is ready.');
});

test('actual page rejects untrusted Ready links',async()=>{
 for(const text of ['ready https://host.trycloudflare.com.evil.test','ready http://host.trycloudflare.com',
                   'ready https://host.trycloudflare.com:8443','ready https://host.trycloudflare.com/path']){
  const {events,elements}=await runPage(async(url,init)=>{
   if(url.endsWith('/state'))return Response.json(runState());
   const body=JSON.parse(String(init.body));
   if(body.action==='read-output')return Response.json({status:'completed',eof:true,exit_code:0,text});
   return Response.json({status:'completed',operation_id:body.operation_id,session_id:'123e4567-e89b-42d3-a456-426614174003'});
  });
  await events.get('browser-status:click')?.();
  assert.equal(elements.get('browser-link')?.hidden,true);
 }
});

test('actual page script uses a new operation ID for each completed Chrome open intent',async()=>{
  const opens:Record<string,unknown>[]=[];
  const {events}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));
    if(body.action==='browser-open')opens.push(body);
    if(body.action==='read-output')return Response.json({status:'completed',state:'completed',exit_code:0,eof:true,text:'starting'});
    return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  });
  await events.get('browser-open:click')?.();
  await events.get('browser-open:click')?.();
  assert.equal(opens.length,2);
  assert.notEqual(opens[0]?.operation_id,opens[1]?.operation_id);
  assert.notEqual(opens[0]?.request_id,opens[1]?.request_id);
  assert.equal(opens[0]?.attempt_id,opens[1]?.attempt_id);
});

test('actual page script reuses an unresolved Stop operation ID and hides Start while a Session is held',async()=>{
  const commands:Record<string,unknown>[]=[];let starts=0;
  const {events,elements}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));
    if(url.endsWith('/start')){starts++;return Response.json({run_id:'unexpected',status:'admitted'});}
    if(body.action==='request-stop'){commands.push(body);return Response.json({operation_id:body.operation_id,status:'timeout_unknown'});}
    return Response.json({status:'unavailable'});
  });
  await events.get('normal-stop:click')?.();await events.get('normal-stop:click')?.();
  assert.equal(commands.length,2);
  assert.equal(commands[0].operation_id,commands[1].operation_id);
  await events.get('submit:submit')?.({preventDefault(){}});
  assert.equal(starts,0);
  assert.equal(elements.get('start-wrap')?.hidden,true);
});

test('actual page script retains an admitted Run key until that Run is terminal',async()=>{
  const keys:string[]=[];let terminal=false;
  const {events,elements}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json({...runState(),session:null,recent_runs:terminal?[{run_id:'run-started',start_state:'succeeded',recorded_outcome:'succeeded'}]:[]});
    const body=JSON.parse(String(init.body));keys.push(body.idempotency_key);
    return Response.json({run_id:'run-started',status:'admitted'});
  });
  elements.get('duration-wrap')!.open=true;
  const submit=events.get('submit:submit')!;
  await submit({preventDefault(){}});await submit({preventDefault(){}});
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
  elements.get('duration')!.value='121';await submit({preventDefault(){}});
  assert.equal(keys.length,2);
  terminal=true;await events.get('refresh:click')?.();await submit({preventDefault(){}});
  assert.equal(keys.length,3);assert.notEqual(keys[2],keys[1]);
});

test('actual page script reconciles a lost Chrome response using the original operation ID',async()=>{
  const requests:Record<string,unknown>[]=[];let lost=true;
  const {events,elements}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));requests.push(body);
    if(body.action==='browser-open'&&lost){lost=false;throw new Error('response lost after dispatch');}
    if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
    if(body.action==='read-output')return Response.json({status:'completed',state:'completed',exit_code:0,eof:true,
      text:'ready https://abc-123.trycloudflare.com'});
    return Response.json({status:'completed'});
  });
  await events.get('browser-open:click')?.();
  const original=requests.find(x=>x.action==='browser-open')?.operation_id;
  assert.ok(original);assert.equal(elements.get('operation-reconcile')?.hidden,false);
  await events.get('reconcile:click')?.();
  assert.equal(requests.find(x=>x.action==='operation-status')?.operation_id,original);
  assert.equal(requests.find(x=>x.action==='read-output')?.operation_id,original);
  assert.equal(elements.get('browser-link')?.hidden,false);
});

test('actual page script retains the original operation ID when the device is temporarily unavailable',async()=>{
  const requests:Record<string,unknown>[]=[];let recoveryCalls=0;
  const {events,storage}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(runState());
    const body=JSON.parse(String(init.body));requests.push(body);
    if(body.action==='browser-open')return Response.json({operation_id:body.operation_id,status:'timeout_unknown'});
    if(body.action==='operation-status'&&recoveryCalls++===0)return Response.json({error:'session_device_unavailable'},{status:409});
    if(body.action==='operation-status')return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
    if(body.action==='read-output')return Response.json({status:'completed',state:'completed',exit_code:0,eof:true,
      text:'ready https://abc-123.trycloudflare.com'});
    return Response.json({status:'completed'});
  });
  await events.get('browser-open:click')?.();
  const original=requests.find(x=>x.action==='browser-open')?.operation_id;
  await events.get('reconcile:click')?.();
  const unresolved=JSON.parse(storage.get('workflow-owner-session')||'{}');
  assert.equal(unresolved.session_ops['browser-open']?.operation_id,original);
  await events.get('reconcile:click')?.();
  assert.deepEqual(requests.filter(x=>x.action==='operation-status').map(x=>x.operation_id),[original,original]);
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').session_ops['browser-open'],undefined);
});

test('actual page script clears a definitively rejected start and permits a new intent without losing inputs',async()=>{
  const starts:Record<string,unknown>[]=[];let reject=true;
  const {events,elements,storage}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json({...runState(),session:null,device:null});
    const body=JSON.parse(String(init.body));starts.push(body);
    if(reject){reject=false;return Response.json({error:'idempotency_conflict'},{status:409});}
    return Response.json({run_id:'run-new',status:'admitted'});
  });
  elements.get('duration-wrap')!.open=true;
  elements.get('duration')!.value='121';
  const submit=events.get('submit:submit')!;
  await submit({preventDefault(){}});
  const afterReject=JSON.parse(storage.get('workflow-owner-session')||'{}');
  assert.equal(afterReject.run_intent,undefined);
  assert.match(elements.get('feedback')!.textContent,/Start request was rejected/);
  assert.equal(elements.get('duration')!.value,'121');
  await submit({preventDefault(){}});
  assert.equal(starts.length,2);
  assert.notEqual(starts[0]?.idempotency_key,starts[1]?.idempotency_key);
  assert.equal(starts[1]?.duration_minutes,121);
});

test('actual page script retains an unknown start key when a later retry is rejected',async()=>{
  const keys:string[]=[];let starts=0;
  const {events,storage}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json({...runState(),session:null,device:null});
    const body=JSON.parse(String(init.body));keys.push(body.idempotency_key);starts++;
    if(starts===1)throw new Error('first response lost after dispatch');
    return Response.json({error:starts===2?'unauthorized':'published_version_changed'},{status:starts===2?401:409});
  });
  const submit=events.get('submit:submit')!;
  await submit({preventDefault(){}});await submit({preventDefault(){}});await submit({preventDefault(){}});
  assert.equal(keys.length,3);assert.equal(keys[0],keys[1]);assert.equal(keys[1],keys[2]);
  const intent=JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent;
  assert.equal(intent?.key,keys[0]);assert.equal(intent?.state,'unknown');
});

test('actual page script recovers a lost Run by its admission key after Published Version changes',async()=>{
  const keys:string[]=[];let starts=0,stateReads=0;
  const run={run_id:'run-created-before-response-loss',published_version_id:'pinned-version-old',
    start_state:'started',recorded_outcome:'queued',error_code:null,result:{status:'accepted'}};
  const {events,elements,storage}=await runPage(async(url,init)=>{
    if(url.endsWith('/state')){
      const body=JSON.parse(String(init.body));stateReads++;
      if(body.idempotency_key)assert.equal(body.idempotency_key,keys[0]);
      return Response.json({...runState(),session:null,device:null,...(body.idempotency_key?{run_recovery:run}:{})});
    }
    const body=JSON.parse(String(init.body));keys.push(body.idempotency_key);starts++;
    if(starts===1)throw new Error('admission response lost after Run creation');
    return Response.json({error:'published_version_changed'},{status:409});
  });
  const submit=events.get('submit:submit')!;
  await submit({preventDefault(){}});
  const recovered=JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent;
  assert.equal(recovered?.run_id,run.run_id);
  assert.equal(recovered?.published_version_id,run.published_version_id);
  assert.match(elements.get('feedback')!.textContent,/Start: started \/ queued/);
  await submit({preventDefault(){}});
  assert.equal(keys.length,2);assert.equal(keys[0],keys[1]);
  assert.ok(stateReads>=3);
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent?.run_id,run.run_id);
});

test('actual page script keeps the current Session Run ID and status paired when recovering a different terminal Run',async()=>{
  const recovered={run_id:'old-run',published_version_id:'old-version',start_state:'started',
    recorded_outcome:'failed',error_code:'runner_failed',result:{status:'failed'}};
  const current={run_id:'new-session-run',start_state:'started',recorded_outcome:'succeeded'};
  const state={...runState(),session:{...runState().session,run_id:current.run_id},recent_runs:[current],run_recovery:recovered};
  const initialStorage={'workflow-owner-session':JSON.stringify({run_intent:{key:'original-start-key',state:'unknown'}})};
  const {elements,storage}=await runPage(async(url)=>url.endsWith('/state')?Response.json(state):Response.json({error:'unexpected'}),initialStorage);
  assert.match(elements.get('status')!.textContent,/Ready · RCA online/);
  assert.doesNotMatch(elements.get('feedback')?.textContent||'',/old-run|failed/);
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent,undefined);
});

test('actual page script retains a terminal Run intent while its Run remains the current Session',async()=>{
  const run={run_id:'same-session-run',published_version_id:'pinned-version',start_state:'started',
    recorded_outcome:'failed',error_code:'runner_failed',result:{status:'failed'}};
  const state={...runState(),session:{...runState().session,run_id:run.run_id},recent_runs:[run],run_recovery:run};
  const initialStorage={'workflow-owner-session':JSON.stringify({run_intent:{key:'original-start-key',state:'unknown'}})};
  const {elements,storage}=await runPage(async(url)=>url.endsWith('/state')?Response.json(state):Response.json({error:'unexpected'}),initialStorage);
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent?.run_id,'same-session-run');
  assert.match(elements.get('feedback')!.textContent,/Start: started \/ failed/);
});

test('actual page shows a failed physical start even after its intent is cleared',async()=>{
  let terminal=false;
  const running={run_id:'failed-run',published_version_id:'pinned-version',start_state:'started',
    recorded_outcome:'running',error_code:null};
  const failed={...running,recorded_outcome:'failed',error_code:'runner_failed'};
  const initialStorage={'workflow-owner-session':JSON.stringify({
    run_intent:{key:'start-key',run_id:'failed-run',state:'accepted'}})};
  const {events,elements,storage}=await runPage(async(url)=>{
    if(url.endsWith('/state'))return Response.json({...runState(),session:null,device:null,
      recent_runs:[terminal?failed:running],run_recovery:terminal?failed:running});
    return Response.json({error:'unexpected'});
  },initialStorage);
  assert.match(elements.get('feedback')!.textContent,/Start: started \/ running/);
  terminal=true;
  await events.get('refresh:click')?.();
  assert.equal(elements.get('feedback')!.textContent,'Ubuntu failed to start.');
  assert.equal(JSON.parse(storage.get('workflow-owner-session')||'{}').run_intent,undefined);
  await events.get('refresh:click')?.();
  assert.equal(elements.get('feedback')!.textContent,'Ubuntu failed to start.');
});

test('actual page script prefers the reconciled outcome for the current Session Run',async()=>{
  const recent={run_id:'same-current-run',published_version_id:'pinned-version',start_state:'started',
    recorded_outcome:'running',error_code:null,result:{status:'running'}};
  const recovered={...recent,recorded_outcome:'indeterminate',error_code:'terminal_outcome_unknown',
    result:{status:'indeterminate'}};
  const state={...runState(),session:{...runState().session,run_id:recent.run_id},recent_runs:[recent],run_recovery:recovered};
  const initialStorage={'workflow-owner-session':JSON.stringify({run_intent:{key:'original-start-key',state:'unknown'}})};
  const {elements}=await runPage(async(url)=>url.endsWith('/state')?Response.json(state):Response.json({error:'unexpected'}),initialStorage);
  assert.match(elements.get('feedback')!.textContent,/Start: started \/ indeterminate/);
});

test('actual page script restores the unresolved operation entry after page reload',async()=>{
  const key=[attemptA,'42','1','123e4567-e89b-42d3-a456-426614174001'].join(':');
  const persisted=JSON.stringify({target_key:key,session_ops:{'browser-open':{request_id:'request-old',operation_id:'web-operation-old',state:'unknown'}}});
  const {elements}=await runPage(async(url)=>url.endsWith('/state')?Response.json(runState()):Response.json({error:'unexpected'}),{'workflow-owner-session':persisted});
  assert.equal(elements.get('operation-reconcile')?.hidden,false);
});

test('actual page script clears a Chrome link when the observed Session Attempt ends',async()=>{
  let ended=false;
  const {events,elements}=await runPage(async(url,init)=>{
    if(url.endsWith('/state'))return Response.json(ended?{...runState(),session:null,device:null}:runState());
    const body=JSON.parse(String(init.body));
    if(body.action==='read-output')return Response.json({status:'completed',state:'completed',exit_code:0,eof:true,
      text:'ready https://abc-123.trycloudflare.com'});
    return Response.json({operation_id:body.operation_id,status:'completed',session_id:'123e4567-e89b-42d3-a456-426614174003'});
  });
  await events.get('browser-status:click')?.();
  const link=elements.get('browser-link')!;assert.equal(link.hidden,false);assert.equal(link.href,'https://abc-123.trycloudflare.com/');
  ended=true;await events.get('refresh:click')?.();
  assert.equal(link.hidden,true);assert.equal(link.href,'');
});

test('actual page script shows the fixed Ubuntu Runner SSH account instead of the Owner device default',async()=>{
  const state={...runState(),session:{...runState().session,private_hostname:'session-ubuntu'}};
  const {elements}=await runPage(async(url)=>url.endsWith('/state')?Response.json(state):Response.json({error:'unexpected'}));
  assert.equal(elements.get('ssh')?.hidden,false);
  assert.equal(elements.get('ssh-command')?.textContent,'ssh runner@session-ubuntu');
});
