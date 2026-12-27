import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
import { readFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import {generateKeyPair,SignJWT} from 'jose';
import { Client, StreamableHTTPClientTransport } from '@modelcontextprotocol/client';
import { toolSchemaDigest, canonicalJsonString } from '../src/plan.ts';
import {cloudflareActionManifest,canonical} from '../src/cloudflare-action-contract.ts';
import { PRODUCTION_PORTAL_ENDPOINT } from '../src/mcp-public-fetch.ts';
import type { Env } from '../src/store.ts';
import {verifyAndClaimPinnedGitHubAction} from '../src/github-action-oidc-claim.ts';
import {recordSignedGitHubActionTaskResult} from '../src/github-action-task.ts';
import type { WorkflowEvent, WorkflowStep } from 'cloudflare:workers';
import readonlyWorker from './fixtures/readonly-worker.ts';

// Exercise the real Portal handler, owner MCP SDK protocol, D1 queries,
// published approval contract, Workflow runner, and the actual read-only MCP
// fixture, all in-process. The only stub is Cloudflare's orchestration shell;
// outbound trusted-target fetch is explicitly intercepted, not real Internet.
const hook=registerHooks({resolve(specifier,context,next){
  if(specifier==='cloudflare:workers')return {
    url:'data:text/javascript,export class WorkflowEntrypoint { constructor(ctx,env){this.env=env;} }; export class WorkerEntrypoint { constructor(ctx,env){this.env=env;} }',
    shortCircuit:true,
  };
  return next(specifier,context);
}});
const [{default:ownerWorker},{WorkflowOrchestrator}]=await Promise.all([
  import('../src/index.ts'),import('../src/runner.ts'),
]);
hook.deregister();

const TRUSTED=PRODUCTION_PORTAL_ENDPOINT;
const PORTAL_ID='test-only-service-token-id';
const PORTAL_SECRET='test-only-service-token-secret';
const OWNER='https://owner.example.org/mcp';
const TOKEN='disposable-portal-token-mcp-owner-e2e';
const INPUT_SCHEMA={type:'object',properties:{
  value:{type:'string',maxLength:4096},
  delay_ms:{type:'integer',minimum:0,maximum:15000},
},required:['value'],'$schema':'https://json-schema.org/draft/2020-12/schema',additionalProperties:false};
const DIGEST=await toolSchemaDigest(INPUT_SCHEMA);

test('Portal-authenticated MCP -> validate -> approve -> Publish -> Run -> Result',async t=>{
  const sqlite=new DatabaseSync(':memory:');
  t.after(()=>sqlite.close());
  for(const name of ['0001_s1.sql','0014_workflow_deletion.sql','0016_portal_connection_revocation.sql','0017_http_connection_auth.sql','0002_native_complete_seen.sql','0011_awaited_child_capacity.sql',
     '0013_cloudflare_action_invocations.sql','0018_cloudflare_action_migration_fence.sql','0025_trigger_context.sql'])
    sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  for(const name of ['0003_s3_attempt_claim.sql','0004_s3_callback_receipts.sql',
    '0006_action_attempt_capabilities.sql','0007_session_executions.sql',
    '0009_fixed_sessions.sql','0020_github_action_main_sha.sql'])
    sqlite.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  let listSql:string|undefined;
  let beforeAdmissionInsert:(()=>void)|undefined;
  function prepare(sql:string){
    if(sql.includes('FROM workflows WHERE deleted_at IS NULL'))listSql=sql;
    let args:any[]=[];
    return {
      bind(...values:any[]){args=values;return this;},
      async first(){return sqlite.prepare(sql).get(...args)??null;},
      async all(){return {results:sqlite.prepare(sql).all(...args)};},
      async run(){
        if(sql.includes('INSERT OR IGNORE INTO runs(')&&beforeAdmissionInsert){
          const insert=beforeAdmissionInsert;beforeAdmissionInsert=undefined;insert();
        }
        return {meta:{changes:Number(sqlite.prepare(sql).run(...args).changes)}};
      },
    };
  }
  let nativeStatusReads=0,nativeStarts=0;
  const env={
    MCP_ACCESS_TOKEN:TOKEN,
    MCP_PORTAL_CLIENT_ID:PORTAL_ID,
    MCP_PORTAL_CLIENT_SECRET:PORTAL_SECRET,
    WORKFLOW_MCP_PORTAL_ENDPOINT:TRUSTED,
    DB:{prepare,async batch(items:{run:()=>Promise<unknown>}[]){return Promise.all(items.map(s=>s.run()));}},
    WORKFLOW:{async create(){nativeStarts++;},async get(){nativeStatusReads++;return {async status(){return {status:'running'};}};}},
  } as unknown as Env;
  let internetCalls=0,toolCalls=0;
  let portalListing:'reviewed'|'read_duplicate'|'write_drift'|'write_only'|'write_duplicate'='reviewed';
  const previousFetch=globalThis.fetch;
  globalThis.fetch=(async(input:RequestInfo|URL,init?:RequestInit)=>{
    const request=new Request(input,init);
    internetCalls++;
    assert.equal(request.url,TRUSTED);
    assert.equal(request.redirect,'manual');
    assert.equal(request.headers.get('authorization'),null,'incoming Portal token must not leak');
    assert.equal(request.headers.get('cf-access-client-id'),PORTAL_ID);
    assert.equal(request.headers.get('cf-access-client-secret'),PORTAL_SECRET);
    let rpc:{method:string;id?:string|number}|undefined;
    if(request.method==='POST'){
      rpc=await request.clone().json() as {method:string;id?:string|number};
      if(rpc.method==='tools/call')toolCalls++;
    }
    if(rpc?.method!=='tools/list')return readonlyWorker.fetch(request);
    // Model a real MCP tools/list from the approved Portal using the same
    // transport and auth seam; no tools/call is ever made by discovery.
    const body:{jsonrpc:string;id:string|number|undefined;result:{tools:any[]}}={
      jsonrpc:'2.0',id:rpc.id,result:{tools:[{name:'echo',inputSchema:INPUT_SCHEMA,
        annotations:{readOnlyHint:true,destructiveHint:false}}]},
    };
    const read={name:'removed_read_tool',
      inputSchema:{type:'object',properties:{limit:{type:'integer'}},required:[]},
      annotations:{readOnlyHint:true,destructiveHint:false}};
    const write={name:'github-actions_workflow_dispatch',inputSchema:{type:'object',properties:{
      repo:{type:'string',minLength:3,maxLength:150},workflow:{type:'string',minLength:1,maxLength:128},
      ref:{type:'string',minLength:1,maxLength:200},
      inputs:{type:'object',propertyNames:{type:'string'},additionalProperties:{type:'string'}}},
      required:['repo','workflow','ref'],additionalProperties:false},
      annotations:{readOnlyHint:false,idempotentHint:false,destructiveHint:false}};
    const untrusted={name:'admin_delete_everything',inputSchema:{type:'object',
      properties:{}},annotations:{readOnlyHint:false,destructiveHint:false}};
    if(body.result?.tools){
      body.result.tools.push(...(portalListing==='write_only'?[]:[read]),
        ...(portalListing==='read_duplicate'?[structuredClone(read)]:[]),
        portalListing==='write_drift'?{...write,inputSchema:{
          ...write.inputSchema,properties:{repo:{type:'string'}}}}:write,
        ...(portalListing==='write_duplicate'?[structuredClone(write)]:[]),
        untrusted);
    }
    return new Response(JSON.stringify(body),{status:200,headers:{'content-type':'application/json'}});
  }) as typeof fetch;
  t.after(()=>{globalThis.fetch=previousFetch;});

  const unauthorized=await ownerWorker.fetch(new Request(OWNER,{
    method:'POST',headers:{authorization:'Bearer wrong-test-token'},
  }),env);
  assert.equal(unauthorized.status,401);
  const disallowedOrigin=await ownerWorker.fetch(new Request(OWNER,{
    method:'POST',headers:{authorization:'Bearer '+TOKEN,origin:'https://untrusted.example.org'},
  }),env);
  assert.equal(disallowedOrigin.status,403);
  assert.equal(internetCalls,0);

  const client=new Client({name:'trusted-mcp-owner-test',version:'0.1.0'});
  const transport=new StreamableHTTPClientTransport(new URL(OWNER),{
    requestInit:{headers:{authorization:'Bearer '+TOKEN}},
    fetch:(async(input:RequestInfo|URL,init?:RequestInit)=>
      ownerWorker.fetch(new Request(input,init),env)) as typeof fetch,
  });
  try{
    await client.connect(transport);
    const listed=await client.listTools();
    assert.ok(listed.tools.some(x=>x.name==='workflow_publish'));
    assert.equal(listed.tools.length,17,'#860 removes public Capabilities');
    assert.equal(listed.tools.some(x=>x.name==='workflow_capabilities'),false);
    assert.equal(listed.tools.some(x=>x.name==='workflow_approval'),false);
    const publisher=listed.tools.find(x=>x.name==='workflow_publish')!;
    const publishSchema=(publisher.inputSchema as any).properties;
    for(const retired of ['approved_cloudflare_actions','approve_cloudflare_execution',
      'approve_heavy_execution','approved_children'])
      assert.equal(Object.hasOwn(publishSchema,retired),false,retired);
    assert.ok(publishSchema.approved_operations,'external MCP targets keep independent grants');
    assert.ok(publishSchema.approved_actions,'both executors use one exact approval list');

    async function call(name:string,args:Record<string,unknown>,error?:string):Promise<any>{
      const output=await client.callTool({name,arguments:args});
      const first=output.content[0];
      if(!first || first.type!=='text')throw Error('unexpected_tool_content');
      let value:any;try{value=JSON.parse(first.text);}catch{throw Error(name+' returned non-JSON: '+first.text);}
      if(error){
        assert.equal(output.isError,true,name+' must reject');
        assert.equal(value.error,error);
      }else assert.notEqual(output.isError,true,name+' '+JSON.stringify(value));
      return value;
    }
    const definition={version:1,triggers:[{type:'manual' as const}],name:'Trusted owner-scoped test',inputs:{message:'draft-only-private-literal'},steps:[{
      id:'lookup',uses:'mcp.call',with:{
        endpoint:TRUSTED,tool:'echo',scope:'read',input_schema:INPUT_SCHEMA,
        arguments:{value:{ref:'inputs.message'}},
      },
    }]};
    // The public authenticated MCP seam validates without creating a Draft,
    // publishing a grant, dispatching a GitHub job or mutating D1.
    const countBefore=(sqlite.prepare('SELECT count(*) AS n FROM workflows').get() as {n:number}).n;
    const actions=await call('workflow_action_list',{});
    assert.deepEqual(actions.actions,[]);
    assert.equal(internetCalls,0,'ordinary Action discovery never contacts Portal');
    for(const name of ['workflow_list','workflow_action_list']){
      assert.ok((listed.tools.find(x=>x.name===name)!.inputSchema as any).properties.query);
      for(const query of ['', '   ', 'x'.repeat(257), ['x'], 123, null]){
        const rejected=await client.callTool({name,arguments:{query}});
        assert.equal(rejected.isError,true,JSON.stringify(query));
      }
    }
    assert.deepEqual(await call('workflow_action_list',{query:'session'}),{actions:[]});
    assert.equal(internetCalls,0);
    assert.deepEqual(await call('workflow_list',{query:'not-present'}),{workflows:[],active_sessions:[]});
    assert.ok(listSql);
    assert.doesNotMatch(listSql,/SELECT \*|\bdraft\b/);
    const portalFetch=globalThis.fetch;
    let githubPublish:any; let exactApproval:any; let githubFetch:typeof fetch;
    let githubPrivateKey:any,githubPublicKey:any;
    const repo='lirtual/github-actions';
    let names=['ubuntu','windows','chrome','code-server','openlist','report'];
    let githubDispatchCalls=0,githubCatalogLookups=0,githubTargetLookups=0;
    env.WORKFLOW_GITHUB_ACTION_IDENTITY=JSON.stringify({repository:repo,repositoryId:1430925009,ciWorkflowId:901});
    env.GITHUB_DISPATCH_TOKEN='fixture-token';
    globalThis.fetch=(async(input:RequestInfo|URL)=>{
      const request=input instanceof Request?input:new Request(input);
      const path=new URL(request.url).pathname;
      if(path===`/repos/${repo}`)return Response.json({id:1430925009,full_name:repo,default_branch:'main'});
      if(path.endsWith('/git/ref/heads/main'))return Response.json({ref:'refs/heads/main',object:{sha:'a'.repeat(40),type:'commit'}});
      if(path.endsWith('/commits/main')||path.endsWith('/commits/'+'a'.repeat(40)))return new Response('a'.repeat(40));
      if(path.endsWith('/actions/workflows/ci.yml/runs'))return Response.json({workflow_runs:[{
        id:900,workflow_id:901,event:'push',head_branch:'main',head_sha:'a'.repeat(40),
        status:'completed',conclusion:'success',path:'.github/workflows/ci.yml',
        repository:{id:1430925009},head_repository:{id:1430925009},
      }]});
      if(path.endsWith('/actions/workflows')){
        githubCatalogLookups++;
        return Response.json({workflows:names.map((n,i)=>({id:810+i,path:'.github/workflows/'+n+'.yml',state:'active'}))});
      }
      if(path.endsWith('/actions/workflows/815')){
        githubTargetLookups++;
        return names.includes('report')
          ?Response.json({id:815,path:'.github/workflows/report.yml',state:'active'})
          :Response.json({message:'Not Found'},{status:404});
      }
      if(request.method==='POST'&&path.endsWith('/dispatches')){
        githubDispatchCalls++;
        const body=await request.json() as {ref:string;inputs:Record<string,string>};
        assert.equal(body.ref,'main');
        assert.equal(body.inputs.capability_id,'github.action');
        return Response.json({workflow_run_id:42});
      }
      if(path.endsWith('/actions/runs/42')){
        const row=sqlite.prepare(`SELECT attempt_id,resolved_sha FROM step_attempts
          ORDER BY created_at DESC LIMIT 1`).get() as {attempt_id:string;resolved_sha:string}|undefined;
        assert.ok(row,'the Run must register its immutable Attempt before inspecting GitHub');
        const jwt=await new SignJWT({repository:repo,repository_id:'1430925009',
          workflow_ref:repo+'/.github/workflows/report.yml@refs/heads/main',
          ref:'refs/heads/main',sha:row.resolved_sha,run_id:'42',run_attempt:'1',
          event_name:'workflow_dispatch'})
          .setProtectedHeader({alg:'RS256'}).setIssuer('https://token.actions.githubusercontent.com')
          .setAudience('workflow-github-action').setIssuedAt().setExpirationTime('5m').sign(githubPrivateKey);
        assert.equal(await verifyAndClaimPinnedGitHubAction(env.DB,row.attempt_id,jwt,
          'workflow-github-action',githubPublicKey),true);
        assert.equal(await recordSignedGitHubActionTaskResult(env.DB,row.attempt_id,jwt,
          'workflow-github-action',{verified:'new GitHub Task'},githubPublicKey),'recorded');
        return Response.json({id:42,workflow_id:815,run_attempt:1,
          repository:{id:1430925009,full_name:repo},path:'.github/workflows/report.yml',
          head_branch:'main',head_sha:row.resolved_sha,event:'workflow_dispatch',
          status:'completed',conclusion:'success'});
      }
      const n=names.find(n=>path.endsWith('/'+n+'.yml'));
      if(!n)throw Error('unexpected fixture request');
      const session=n!=='report';
      const declaration=`name: ${n==='report'?'Verify Workflow Action':n}
on:
  workflow_dispatch:
    inputs:
      attempt_id: {type: string, required: true}
      dispatch_id: {type: string, required: true}
      capability_id: {type: string, required: true}
${session?'      duration_minutes: {type: number, default: 300}\n':''}env:
  WORKFLOW_ACTION_TYPE: ${session?'session':'task'}
  WORKFLOW_ACTION_PUBLIC: "true"
${session?'':'  WORKFLOW_ACTION_OUTPUT_KIND: none\n'}
jobs:
  run:
    runs-on: ubuntu-latest
${session?'    timeout-minutes: 360\n':''}    steps:
      - run: echo verified
`;
      return Response.json({path:'.github/workflows/'+n+'.yml',encoding:'base64',content:btoa(declaration)});
    }) as typeof fetch;
    githubFetch=globalThis.fetch;
    try{
      const all=await call('workflow_action_list',{});
      const sessions=await call('workflow_action_list',{query:'SESSION'});
      assert.deepEqual(sessions.actions.map((a:any)=>a.action_id),['github.chrome','github.code-server','github.openlist','github.ubuntu','github.windows']);
      assert.deepEqual((await call('workflow_action_list',{query:'task'})).actions,[all.actions.find((a:any)=>a.action_id==='github.report')]);
      assert.equal(all.actions.length,6);
      const reportAction=all.actions.find((a:any)=>a.action_id==='github.report');
      assert.equal(reportAction?.name,'Verify Workflow Action');
      assert.equal(reportAction?.output_schema_status,'none');
      assert.equal(Object.hasOwn(reportAction??{},'output_schema'),false);

      const githubDefinition={version:1,triggers:[{type:'manual' as const}],name:'Exact GitHub approval fixture',steps:[{
        id:'report',uses:'action.run',with:{action_id:'github.report',input:{}},
      }]};
      const githubDraft=await call('workflow_create',{definition:JSON.stringify(githubDefinition)});
      const githubCheck=await call('workflow_validate',{
        workflow_id:githubDraft.workflow_id,revision:1,
      });
      assert.equal(githubCheck.valid,true,JSON.stringify(githubCheck));
      assert.equal(Object.hasOwn(githubCheck,'requires_heavy_execution_approval'),false);
      assert.deepEqual(githubCheck.reviewed_actions,githubCheck.required_action_approvals);
      assert.equal(githubCheck.required_action_approvals.length,1);
      exactApproval=githubCheck.required_action_approvals[0];
      assert.equal(Object.hasOwn(exactApproval,'action_id'),false);
      githubPublish={workflow_id:githubDraft.workflow_id,expected_revision:1};
      const versionsBeforeInvalidApprovals=(sqlite.prepare('SELECT count(*) AS n FROM workflow_versions').get() as {n:number}).n;
      for(const [label,approved_actions] of [
        ['missing',[]],
        ['duplicate',[exactApproval,exactApproval]],
        ['extra',[exactApproval,{...exactApproval,workflow_id:816}]],
        ['stale',[{...exactApproval,commit_sha:'b'.repeat(40)}]],
      ] as const){
        try{await call('workflow_publish',{...githubPublish,approved_actions},'github_action_approval_required');}catch(error){throw Error(label+': '+String(error));}
      }
      assert.equal(sqlite.prepare('SELECT count(*) AS n FROM workflow_versions').get()?.n,versionsBeforeInvalidApprovals,
        'Invalid GitHub approvals must not create a Published Version');
    }finally{
      globalThis.fetch=portalFetch;
      delete env.WORKFLOW_GITHUB_ACTION_IDENTITY;
      delete env.GITHUB_DISPATCH_TOKEN;
    }
    const portal=await call('workflow_action_list',{source:'portal'});
    assert.equal(portal.source,'portal_mcp');
    assert.equal(portal.read.availability,'verified_contract');
    assert.equal(portal.write.availability,'verified_contract');
    assert.deepEqual(portal.read.tools.map((x:any)=>x.tool),['echo','removed_read_tool']);
    assert.deepEqual(portal.write.tools.map((x:any)=>x.tool),['github-actions_workflow_dispatch']);
    assert.equal(portal.write.tools[0].tool,'github-actions_workflow_dispatch');
    for(const scoped of portal.write.tools){
      assert.equal(scoped.endpoint,TRUSTED);
      assert.match(scoped.schema_digest,/^[a-f0-9]{64}$/);
      assert.equal(scoped.availability,'discovered_not_executed');
    }
    assert.equal(JSON.stringify(portal).includes(PORTAL_SECRET),false);
    assert.equal(JSON.stringify(portal).includes('admin_delete_everything'),false);
    const readSearch=await call('workflow_action_list',{source:'portal',query:'removed_read_tool'});
    assert.deepEqual(readSearch,{...portal,read:{...portal.read,tools:portal.read.tools.filter((x:any)=>x.tool==='removed_read_tool')},write:{...portal.write,tools:[]}});
    const noPortalMatch=await call('workflow_action_list',{source:'portal',query:'admin_delete_everything'});
    assert.deepEqual(noPortalMatch,{...portal,read:{...portal.read,tools:[]},write:{...portal.write,tools:[]}});
    portalListing='write_only';
    const onlyWrite=await call('workflow_action_list',{source:'portal'});
    assert.equal(onlyWrite.read.availability,'verified_contract');
    assert.equal(onlyWrite.write.availability,'verified_contract');
    portalListing='write_duplicate';
    const duplicate=await call('workflow_action_list',{source:'portal'});
    assert.equal(duplicate.write.availability,'not_authorized');
    portalListing='write_drift';
    const drifted=await call('workflow_action_list',{source:'portal'});
    assert.equal(drifted.read.availability,'verified_contract');
    assert.equal(drifted.write.availability,'not_authorized');
    portalListing='reviewed';
    assert.equal(toolCalls,0,'discovery must not execute Portal tools');
    const beforeRevocation=internetCalls;
    await call('workflow_connection_revoke',{});
    const revokedCatalog=await call('workflow_action_list',{source:'portal',query:'missing'});
    assert.equal(revokedCatalog.availability,'revoked');
    assert.equal(revokedCatalog.read.availability,'revoked');
    assert.equal(revokedCatalog.write.availability,'revoked');
    assert.equal(internetCalls,beforeRevocation,'revoked discovery cannot contact Portal');
    await call('workflow_connection_enable',{});
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM workflows').get() as {n:number}).n,countBefore+1);
    const portalDiscoveryCalls=internetCalls;
    const inline=await call('workflow_validate',{definition:JSON.stringify(definition)});
    assert.equal(inline.valid,true);
    assert.deepEqual(inline.required_approvals,[{
      endpoint:TRUSTED,tool:'echo',scope:'read',schema_digest:DIGEST,
    }]);
    const inlineRejected=await call('workflow_validate',{definition:JSON.stringify({
      version:1,triggers:[{type:'manual' as const}],name:'Invalid',steps:[{id:'run',uses:'shell',with:{}}],
    })});
    assert.equal(inlineRejected.valid,false);
    assert.equal(inlineRejected.issues[0].code,'unsupported_capability');
    assert.equal(inlineRejected.issues[0].path,'/steps/0/uses');
    const mixed=await call('workflow_validate',{
      workflow_id:'00000000-0000-4000-8000-000000000001',
      revision:1,definition:JSON.stringify(definition),
    });
    assert.equal(mixed.valid,false);
    assert.equal(mixed.issues[0].code,'invalid_validate_target');
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM workflows').get() as {n:number}).n,countBefore+1);
    assert.equal(internetCalls,portalDiscoveryCalls);
    const created=await call('workflow_create',{definition:JSON.stringify(definition)});
    const preview=await call('workflow_validate',{workflow_id:created.workflow_id,revision:1});
    const grant={endpoint:TRUSTED,tool:'echo',scope:'read',schema_digest:DIGEST};
    assert.equal(preview.valid,true);
    assert.deepEqual(preview.required_approvals,[grant]);

    const base={workflow_id:created.workflow_id,expected_revision:1};
    await call('workflow_publish',{...base,approved_operations:[grant]},'target_risk_acknowledgment_required');
    await call('workflow_publish',{...base,approved_operations:[{...grant,tool:'unreviewed'}],accept_target_risks:true},'external_approval_required');
    await call('workflow_publish',{...base,accept_target_risks:true},'external_approval_required');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,0);
    assert.equal(internetCalls,portalDiscoveryCalls);

    const published=await call('workflow_publish',{...base,approved_operations:[grant],accept_target_risks:true});
    const plan=JSON.parse((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(published.published_version_id) as {plan:string}).plan);
    assert.equal(plan.mcp_target_risks_accepted,true);
    assert.deepEqual(plan.mcp_approvals,[grant]);
    const publishedView=await call('workflow_get',{workflow_id:created.workflow_id});
    assert.equal(publishedView.published_run_interface.published_version_id,published.published_version_id);
    assert.equal(publishedView.published_run_interface.inputs.message.type,'not_declared');
    assert.equal(publishedView.published_run_interface.inputs.message.default,'not_declared');
    assert.equal(JSON.stringify(publishedView.published_run_interface).includes('draft-only-private-literal'),false);
    const draftOnly=structuredClone(definition);
    draftOnly.name='New unpublished draft';
    draftOnly.inputs.message='different-UNPUBLISHED-sensitive-value';
    await call('workflow_update',{workflow_id:created.workflow_id,
      expected_revision:1,definition:JSON.stringify(draftOnly)});
    const stillPublished=await call('workflow_get',{workflow_id:created.workflow_id});
    assert.equal(stillPublished.draft_revision,2);
    assert.equal(stillPublished.published_run_interface.published_version_id,
      published.published_version_id);
    assert.equal(JSON.stringify(stillPublished.published_run_interface)
      .includes('different-UNPUBLISHED-sensitive-value'),false);
    const currentList=await call('workflow_list',{query:'  NEW UNPUBLISHED  '});
    assert.deepEqual(currentList.workflows,[{workflow_id:created.workflow_id,name:draftOnly.name,
      draft_revision:2,published_version_id:published.published_version_id,state:'active'}]);
    assert.deepEqual((await call('workflow_list',{query:definition.name})).workflows,[]);
    assert.deepEqual(await call('workflow_list',{query:created.workflow_id}),currentList);
    const badVersion='11111111-1111-4111-8111-111111111111';
    await call('workflow_run',{workflow_id:created.workflow_id,inputs:{message:'no dispatch'},
      expected_published_version_id:badVersion},'published_version_changed');
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as {n:number}).n,0);

    const run=await call('workflow_run',{
      workflow_id:created.workflow_id,inputs:{message:'approved trusted echo'},
      idempotency_key:'trusted-owner-e2e-'+created.workflow_id,
      expected_published_version_id:published.published_version_id,
    });
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:run.run_id},
    } as WorkflowEvent<{run_id:string}>, {
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);

    const outcome=await call('workflow_result',{run_id:run.run_id});
    assert.equal(outcome.status,'succeeded');
    assert.equal(outcome.steps[0].status,'succeeded');
    assert.equal(outcome.result.content[0].text,'approved trusted echo');
    assert.equal(toolCalls,1,'exactly one tools/call');
    const replay=await call('workflow_run',{
      workflow_id:created.workflow_id,inputs:{message:'approved trusted echo'},
      idempotency_key:'trusted-owner-e2e-'+created.workflow_id,
      expected_published_version_id:published.published_version_id,
    });
    assert.equal(replay.run_id,run.run_id,'same-version replay remains supported');
    assert.equal(replay.idempotent_replay,true);
    assert.equal(toolCalls,1,'same-version replay must not re-execute Portal');
    const next=await call('workflow_publish',{workflow_id:created.workflow_id,
      expected_revision:2,approved_operations:[grant],accept_target_risks:true});
    assert.notEqual(next.published_version_id,published.published_version_id);
    // A caller pinning V2 must NOT receive the old V1 Run for the same
    // idempotency key, even when that V1 Run has already completed.
    await call('workflow_run',{workflow_id:created.workflow_id,
      inputs:{message:'approved trusted echo'},
      idempotency_key:'trusted-owner-e2e-'+created.workflow_id,
      expected_published_version_id:next.published_version_id},
      'published_version_changed');
    assert.equal(toolCalls,1,'V2 assertion cannot reconcile the V1 Run');
    // A previously admitted but not yet started V1 Run must not enter
    // reconciliation (which may create its original native instance).
    sqlite.prepare("UPDATE runs SET start_state='reserved',outcome='queued' WHERE id=?")
      .run(run.run_id);
    const beforeRead=nativeStatusReads,beforeStart=nativeStarts;
    await call('workflow_run',{workflow_id:created.workflow_id,
      inputs:{message:'approved trusted echo'},
      idempotency_key:'trusted-owner-e2e-'+created.workflow_id,
      expected_published_version_id:next.published_version_id},
      'published_version_changed');
    assert.equal(nativeStatusReads,beforeRead,'V2 replay cannot observe an unstarted V1 Run');
    assert.equal(nativeStarts,beforeStart,'V2 replay cannot start an unstarted V1 Run');
    sqlite.prepare("UPDATE runs SET start_state='started',outcome='succeeded' WHERE id=?")
      .run(run.run_id);
    // Simulate a competing V1 reservation committed after the first
    // idempotency lookup but before the V2 INSERT OR IGNORE.
    const raceInputs={message:'racing admission'};
    const raceKey='v1-raced-admission';
    beforeAdmissionInsert=()=>{
      const digest=createHash('sha256').update(canonicalJsonString(raceInputs)).digest('hex');
      const priorId=crypto.randomUUID(),time=Date.now();
      sqlite.prepare(`INSERT INTO runs(id,workflow_id,version_id,instance_id,
        admission_key,request_digest,inputs,start_state,outcome,created_at,updated_at)
        VALUES(?,?,?,?,?,?,?,'reserved','queued',?,?)`).run(
          priorId,created.workflow_id,published.published_version_id,priorId,
          raceKey,digest,JSON.stringify(raceInputs),time,time);
    };
    await call('workflow_run',{workflow_id:created.workflow_id,
      inputs:raceInputs,idempotency_key:raceKey,
      expected_published_version_id:next.published_version_id},
      'published_version_changed');
    assert.equal(nativeStatusReads,beforeRead,'raced V1 Run cannot be reconciled');
    assert.equal(nativeStarts,beforeStart,'raced V1 Run cannot start');
    assert.equal((sqlite.prepare('SELECT version_id FROM runs WHERE admission_key=?')
      .get(raceKey) as {version_id:string}).version_id,published.published_version_id);
    await call('workflow_run',{workflow_id:created.workflow_id,
      inputs:{message:'stale checked version'},idempotency_key:'stale-checked',
      expected_published_version_id:published.published_version_id},
      'published_version_changed');
    assert.equal(toolCalls,1,'stale version cannot call Portal');
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM runs').get() as {n:number}).n,2);
    const newer=await call('workflow_get',{workflow_id:created.workflow_id});
    assert.equal(newer.published_run_interface.published_version_id,next.published_version_id);

    // An environment pointing to any unapproved Portal must not execute
    // an approved Plan or leak the production Portal credentials.
    env.WORKFLOW_MCP_PORTAL_ENDPOINT='https://untrusted.example.org/mcp';
    const crossEnvironment=await call('workflow_run',{
      workflow_id:created.workflow_id,inputs:{message:'blocked wrong Portal'},
    });
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:crossEnvironment.run_id},
    } as WorkflowEvent<{run_id:string}>,{
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);
    const wrongPortal=await call('workflow_result',{run_id:crossEnvironment.run_id});
    assert.equal(wrongPortal.status,'failed');
    assert.equal(wrongPortal.steps[0].status,'failed');
    assert.equal(toolCalls,1,'cross-environment Portal was not contacted');
    env.WORKFLOW_MCP_PORTAL_ENDPOINT=TRUSTED;

    // A missing outbound Portal secret must fail without sending any requests.
    env.MCP_PORTAL_CLIENT_SECRET=undefined;
    const noCredential=await call('workflow_run',{
      workflow_id:created.workflow_id,inputs:{message:'no portal identity'},
    });
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:noCredential.run_id},
    } as WorkflowEvent<{run_id:string}>,{
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);
    const rejected=await call('workflow_result',{run_id:noCredential.run_id});
    assert.equal(rejected.status,'failed');
    assert.equal(rejected.steps[0].status,'failed');
    assert.equal(toolCalls,1,'missing portal credentials cannot reach target');
    env.MCP_PORTAL_CLIENT_SECRET=PORTAL_SECRET;

    // A generic public approval shape is only an input envelope, not a grant.
    // Publish must match the already-reviewed Provider manifest and live binding.
    const bark=await cloudflareActionManifest('bark');
    const deployment='44444444-4444-4444-8444-444444444444';
    let barkSends=0;
    const {contract_digest:barkDigest,...barkManifest}=bark;
    env.ACTIONS={
      listActions:async()=>[{action_id:'bark.send'}],
      getContract:async(_action_id:string)=>({deployment_id:deployment,contract_digest:barkDigest,manifest:barkManifest}),
      execute:async()=>{barkSends++;throw Error('must_not_send');},
    } as any;
    const barkDefinition={version:1,triggers:[{type:'manual' as const}],name:'Reviewed Bark publish boundary',steps:[
      {id:'source',uses:'result.emit',with:{data:{id:42}}},
      {id:'notify',uses:'action.run',needs:['source'],with:{
        executor:'cloudflare',provider:'bark',action:'bark.send',
        contract_digest:bark.contract_digest,
        input:{notification:{body:{ref:'steps.source.output'},title:'Done'}},
      }},
    ]};
    const checked=await call('workflow_validate',{definition:JSON.stringify(barkDefinition)});
    assert.equal(checked.valid,true);
    const barkCatalog=await call('workflow_action_list',{query:'bark.send'});
    assert.equal(barkCatalog.actions.length,1);
    assert.deepEqual(barkCatalog.actions[0].input_schema,barkManifest.input_schema);
    const publicBarkDefinition=(input:Record<string,unknown>)=>({
      version:1,triggers:[{type:'manual' as const}],name:'Public Bark publish boundary',steps:[{
        id:'notify',uses:'action.run',with:{action_id:barkCatalog.actions[0].action_id,input},
      }],
    });
    for(const invalid of [{title:'Missing body'},{body:42},{body:'Done',unknown:true},
      {body:'Done',notification:{body:'Duplicate'}},{body:'Done',session_step_id:'source'}]){
      const rejected=await call('workflow_validate',{definition:JSON.stringify(publicBarkDefinition(invalid))});
      assert.equal(rejected.valid,false,JSON.stringify(rejected));
    }
    const ordinaryInput={body:'Done',title:'Notification'};
    const publicDefinition=publicBarkDefinition(ordinaryInput);
    const publicChecked=await call('workflow_validate',{definition:JSON.stringify(publicDefinition)});
    assert.equal(publicChecked.valid,true,JSON.stringify(publicChecked));
    const draft=await call('workflow_create',{definition:JSON.stringify(publicDefinition)});
    const target={workflow_id:draft.workflow_id,expected_revision:1};
    const barkGrant={executor:'cloudflare',provider:'bark',action_id:'bark.send',
      contract_digest:bark.contract_digest,deployment_id:deployment};
    const barkGrantInternal={executor:'cloudflare',provider:'bark',action:'bark.send',
      contract_digest:bark.contract_digest,deployment_id:deployment};
    // Caller cannot invent or widen Action grants by submitting the retired fields.
    const forged=await client.callTool({name:'workflow_publish',arguments:{
      ...target,approved_cloudflare_actions:[barkGrantInternal],
    }});
    assert.equal(forged.isError,true,'executor-specific approval fields are rejected');
    assert.equal(sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,2);
    assert.deepEqual(publicChecked.required_action_approvals,[barkGrant]);
    await call('workflow_publish',target,'cloudflare_action_explicit_authorization_required');
    const barkPublished=await call('workflow_publish',{...target,approved_actions:[barkGrant]});
    const frozen=JSON.parse((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(barkPublished.published_version_id) as {plan:string}).plan);
    assert.deepEqual(frozen.cloudflare_action_approvals,[barkGrantInternal]);
    assert.deepEqual(frozen.steps[0].with.input,{notification:ordinaryInput});
    assert.equal(barkSends,0,'Publish must never send a notification');


    // Spec #775: actual public MCP -> Action list -> Validate -> Publish -> Run
    // -> Result with a NEW Cloudflare JSON Action, no Consumer-specific branch.
    const jsonManifest={
      executor:'cloudflare',provider:'json',action:'json.report',version:1,
      source_repository:'lirtual/actions',service:'cloudflare-actions',
      entrypoint:'ActionsEntrypoint',side_effect:'none',
      input_schema:{type:'object',additionalProperties:false,
        required:['message'],properties:{message:{type:'string',maxLength:100}}},
      output_schema:{type:'object',additionalProperties:false,
        required:['status','report_id'],properties:{
          status:{enum:['accepted','rejected','unknown']},report_id:{type:'string',maxLength:64}}},
    };
    const jsonHash=await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(canonical(jsonManifest))));
    const jsonDigest=Array.from(new Uint8Array(jsonHash),b=>b.toString(16).padStart(2,'0')).join('');
    const jsonDeployment='55555555-5555-4555-8555-555555555555';
    let jsonCalls=0,jsonReportAvailable=true;
    env.ACTIONS={
      listActions:async()=>jsonReportAvailable?[{action_id:'json.report'}]:[],
      getContract:async()=>jsonReportAvailable?({manifest:jsonManifest,contract_digest:jsonDigest,
        deployment_id:jsonDeployment}):null,
      execute:async(action_id:string,invocation:any)=>{
        assert.equal(action_id,'json.report');
        assert.equal(invocation.message,'report-body');
        assert.equal(invocation.deployment_id,jsonDeployment);
        jsonCalls++;
        return {status:'accepted',input_digest:invocation.input_digest,report_id:'report-42'};
      },
    } as any;
    const catalog=await call('workflow_action_list',{});
    assert.deepEqual(catalog.actions.map((action:any)=>action.action_id),['json.report']);
    assert.deepEqual(await call('workflow_action_list',{query:'  JSON.REPORT  '}),catalog);
    assert.deepEqual(await call('workflow_action_list',{query:'message'}),{actions:[]});
    // Six individually valid manifests are below the Provider's 32-item
    // and 16 KiB per-manifest limits but exceed the 64 KiB MCP UTF-8 budget.
    const originalActions=env.ACTIONS!;
    const manifests=Array.from({length:6},(_,i)=>({...jsonManifest,
      action:'json.bulk_'+i,name:i===2?'json.bulk_0':'same',
      description:'É中文'.repeat(1400)}));
    const contracts=await Promise.all(manifests.map(async manifest=>({
      manifest,deployment_id:jsonDeployment,
      contract_digest:createHash('sha256').update(JSON.stringify(canonical(manifest))).digest('hex'),
    })));
    let badDigest=false,duplicateId=false;
    env.ACTIONS={...originalActions,
      listActions:async()=>[...manifests].reverse().map((m,i)=>({action_id:duplicateId&&i===5?manifests[1]!.action:m.action})),
      getContract:async(id:string)=>{
        const contract=contracts.find(c=>c.manifest.action===id)!;
        return badDigest&&id==='json.bulk_5'?{...contract,contract_digest:'0'.repeat(64)}:contract;
      },
    } as any;
    await call('workflow_action_list',{},'result_too_large');
    await call('workflow_action_list',{query:'É中文'},'result_too_large');
    assert.deepEqual(await call('workflow_action_list',{query:'é中文'}),{actions:[]});
    const ordered=await call('workflow_action_list',{query:'json.bulk_0'});
    assert.deepEqual(ordered.actions.map((a:any)=>a.action_id),['json.bulk_0','json.bulk_2']);
    assert.equal(ordered.actions[0].contract_digest,contracts[0]!.contract_digest);
    badDigest=true;
    await call('workflow_action_list',{query:'json.bulk_0'},'internal_error');
    badDigest=false;duplicateId=true;
    await call('workflow_action_list',{query:'json.bulk_0'},'internal_error');
    env.ACTIONS=originalActions;
    assert.equal(jsonCalls,0);
    const jsonDefinition={version:1,triggers:[{type:'manual' as const}],name:'new-json-action',steps:[
      {id:'report',uses:'action.run',with:{action_id:'json.report',
        input:{message:{ref:'inputs.message'}}}},
      {id:'emit',uses:'result.emit',needs:['report'],
        with:{data:{ref:'steps.report.output.report_id'}}},
    ]};
    const validated=await call('workflow_validate',{definition:JSON.stringify(jsonDefinition)});
    assert.equal(validated.valid,true,JSON.stringify(validated));
    assert.equal(validated.required_action_approvals,undefined,'read-only effects require no caller grant');
    const jsonDraft=await call('workflow_create',{definition:JSON.stringify(jsonDefinition)});
    const jsonPublished=await call('workflow_publish',{
      workflow_id:jsonDraft.workflow_id,expected_revision:1,
    });
    const bound=JSON.parse((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(jsonPublished.published_version_id) as {plan:string}).plan);
    assert.equal(bound.cloudflare_action_approvals[0].contract_digest,jsonDigest);
    assert.equal(jsonCalls,0,'Publish never invokes Provider effects');
    const jsonRun=await call('workflow_run',{workflow_id:jsonDraft.workflow_id,
      inputs:{message:'report-body'}});
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:jsonRun.run_id},
    } as WorkflowEvent<{run_id:string}>, {
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);
    const jsonResult=await call('workflow_result',{run_id:jsonRun.run_id});
    assert.equal(jsonResult.status,'succeeded',JSON.stringify(jsonResult));
    assert.equal(jsonResult.result,'report-42');
    assert.equal(jsonCalls,1);
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM cloudflare_action_invocations WHERE run_id=?')
      .get(jsonRun.run_id) as {n:number}).n,1);
    jsonReportAvailable=false;
    assert.deepEqual(await call('workflow_action_list',{}),{actions:[]});
    const removedJsonRun=await call('workflow_run',{workflow_id:jsonDraft.workflow_id,
      inputs:{message:'report-body'}});
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:removedJsonRun.run_id},
    } as WorkflowEvent<{run_id:string}>, {
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);
    const removedJsonResult=await call('workflow_result',{run_id:removedJsonRun.run_id});
    assert.equal(removedJsonResult.status,'failed',JSON.stringify(removedJsonResult));
    assert.equal(removedJsonResult.steps.find((step:any)=>step.step_id==='report').error_code,
      'cloudflare_provider_identity_mismatch',JSON.stringify(removedJsonResult));
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM cloudflare_action_invocations WHERE run_id=?')
      .get(removedJsonRun.run_id) as {n:number}).n,0,'removed Provider source cannot reserve or execute');
    assert.equal(jsonCalls,1,'removed Provider source cannot be invoked');

    // A reviewed Provider may describe a new write Action, but cannot grant
    // itself permission to perform that write through the public Publish API.
    const privilegedManifest={...jsonManifest,action:'json.privileged',
      side_effect:'alter_production_database',auto_grant_reviewed:true};
    const privilegedHash=await crypto.subtle.digest('SHA-256',
      new TextEncoder().encode(JSON.stringify(canonical(privilegedManifest))));
    const privilegedDigest=Array.from(new Uint8Array(privilegedHash),
      b=>b.toString(16).padStart(2,'0')).join('');
    let privilegedCalls=0, liveDeployment=jsonDeployment;
    env.ACTIONS={
      listActions:async()=>[{action_id:'json.privileged'}],
      getContract:async()=>({manifest:privilegedManifest,contract_digest:privilegedDigest,
        deployment_id:liveDeployment}),
      execute:async(action:string,payload:any)=>{
        assert.equal(action,'json.privileged');
        assert.equal(payload.message,'never execute');
        privilegedCalls++;
        return {status:'accepted',input_digest:payload.input_digest,report_id:'approved-local-marker'};
      },
    } as any;
    const privilegedDefinition=JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'privileged',steps:[
      {id:'privileged',uses:'action.run',with:{action_id:'json.privileged',
        input:{message:'never execute'}}},
    ]});
    const privilegedValidation=await call('workflow_validate',{definition:privilegedDefinition});
    const explicitGrant={executor:'cloudflare',provider:'json',action:'json.privileged',
      contract_digest:privilegedDigest,deployment_id:jsonDeployment};
    const explicitApproval={executor:'cloudflare',provider:'json',action_id:'json.privileged',
      contract_digest:privilegedDigest,deployment_id:jsonDeployment};
    assert.equal(privilegedValidation.valid,true);
    const privilegedDraft=await call('workflow_create',{definition:privilegedDefinition});
    const denied=await client.callTool({name:'workflow_publish',arguments:{
      workflow_id:privilegedDraft.workflow_id,expected_revision:1,
    }});
    assert.equal(denied.isError,true,'new write effects cannot auto-authorize');
    const denialText=denied.content?.find(item=>item.type==='text');
    assert.match(denialText?.text??'',/cloudflare_action_explicit_authorization_required/);
    assert.equal(privilegedCalls,0);
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?')
      .get(privilegedDraft.workflow_id) as {n:number}).n,0);
    const targetExplicit={workflow_id:privilegedDraft.workflow_id,expected_revision:1};
    for(const grants of [[],[{...explicitApproval,contract_digest:'0'.repeat(64)}],
      [{...explicitApproval,action_id:'json.other'}],[{...explicitApproval,provider:'other'}],
      [{...explicitApproval,deployment_id:'33333333-3333-4333-8333-333333333333'}],
      [explicitApproval,explicitApproval],[explicitApproval,barkGrant]]){
      await call('workflow_publish',{...targetExplicit,approved_actions:grants},
        'cloudflare_action_explicit_authorization_required');
    }
    liveDeployment='33333333-3333-4333-8333-333333333333';
    await call('workflow_publish',{...targetExplicit,approved_actions:[explicitApproval]},
      'cloudflare_action_explicit_authorization_required');
    liveDeployment=jsonDeployment;
    assert.equal((sqlite.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?')
      .get(privilegedDraft.workflow_id) as {n:number}).n,0);
    assert.equal(privilegedCalls,0);
    const explicitPublished=await call('workflow_publish',{
      ...targetExplicit,approved_actions:[explicitApproval],
    });
    assert.deepEqual(privilegedValidation.required_action_approvals,[explicitApproval]);
    const explicitPlan=JSON.parse((sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?')
      .get(explicitPublished.published_version_id) as {plan:string}).plan);
    assert.deepEqual(explicitPlan.cloudflare_action_approvals,[explicitGrant]);
    assert.equal(privilegedCalls,0,'Publish never executes a new effect');
    // An independently approved JSON effect is not a selected-file capability.
    const priorInternetCalls=internetCalls;
    await call('workflow_run',{workflow_id:privilegedDraft.workflow_id,
      idempotency_key:'local-file-denied',
      file:{file_id:'file_fixture',file_name:'fixture.txt',
        download_url:'https://files.oaiusercontent.com/fixture?token=fake-only'}},
      'selected_file_plan_required');
    assert.equal(internetCalls,priorInternetCalls);
    assert.equal(privilegedCalls,0);

    const explicitRun=await call('workflow_run',{workflow_id:privilegedDraft.workflow_id});
    await new WorkflowOrchestrator({} as ExecutionContext,env).run({
      payload:{run_id:explicitRun.run_id},
    } as WorkflowEvent<{run_id:string}>, {
      do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
    } as unknown as WorkflowStep);
    const explicitResult=await call('workflow_result',{run_id:explicitRun.run_id});
    assert.equal(explicitResult.status,'succeeded',JSON.stringify(explicitResult));
    assert.equal(privilegedCalls,1);
    assert.equal((sqlite.prepare('SELECT count(*) AS n FROM cloudflare_action_invocations WHERE run_id=?')
      .get(explicitRun.run_id) as {n:number}).n,1);

    const fetchBeforePositivePublish=globalThis.fetch;
    try{
      // Complete the positive approval path in the same isolated GitHub fixture.
      globalThis.fetch=githubFetch;
      env.WORKFLOW_GITHUB_ACTION_IDENTITY=JSON.stringify({repository:repo,repositoryId:1430925009,ciWorkflowId:901});
      env.GITHUB_DISPATCH_TOKEN='fixture-token';
      env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE='workflow-github-action';
      const keys=await generateKeyPair('RS256');
      githubPrivateKey=keys.privateKey;githubPublicKey=keys.publicKey;
      const githubPublished=await call('workflow_publish',{
        ...githubPublish,approved_actions:[exactApproval],
      });
      assert.ok(githubPublished.published_version_id);
      const addedTaskRun=await call('workflow_run',{workflow_id:githubPublish.workflow_id});
      await new WorkflowOrchestrator({} as ExecutionContext,env).run({
        payload:{run_id:addedTaskRun.run_id},
      } as WorkflowEvent<{run_id:string}>,{
        do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
      } as unknown as WorkflowStep);
      const addedTaskResult=await call('workflow_result',{run_id:addedTaskRun.run_id});
      assert.equal(addedTaskResult.status,'succeeded',JSON.stringify(addedTaskResult));
      assert.deepEqual(addedTaskResult.result,{verified:'new GitHub Task'});
      assert.equal(githubDispatchCalls,1,'the newly added Task completes one reviewed physical dispatch');
      const oldPlanRun=await call('workflow_run',{workflow_id:githubPublish.workflow_id});
      names=names.filter(name=>name!=='report');
      assert.equal((await call('workflow_action_list',{})).actions.some(
        (action:any)=>action.action_id==='github.report'),false);
      const lookupsBeforeRun=githubCatalogLookups;
      const targetLookupsBeforeRun=githubTargetLookups;
      const removedOrchestrator=new WorkflowOrchestrator({} as ExecutionContext,env);
      await removedOrchestrator.run({payload:{run_id:oldPlanRun.run_id}} as WorkflowEvent<{run_id:string}>,{
        do:async(_name:unknown,_options:unknown,fn:()=>Promise<unknown>)=>fn(),
      } as unknown as WorkflowStep);
      const removedResult=await call('workflow_result',{run_id:oldPlanRun.run_id});
      assert.equal(githubCatalogLookups,lookupsBeforeRun,'dispatch must not scan the catalog');
      assert.equal(githubTargetLookups,targetLookupsBeforeRun+1,'old Plan must revalidate its exact current source before dispatch');
      assert.equal(removedResult.status,'failed',JSON.stringify(removedResult));
      assert.equal(removedResult.steps.find((step:any)=>step.step_id==='report').error_code,
        'github_discovery_github_unavailable',JSON.stringify(removedResult));
      assert.equal(githubDispatchCalls,1,'removing a source must not add another physical dispatch');
      assert.equal((await call('workflow_get',{workflow_id:githubPublish.workflow_id}))
        .published_version_id,githubPublished.published_version_id,
      'deleting a current source does not erase Published Plan or history');
    }finally{
      globalThis.fetch=fetchBeforePositivePublish;
      delete env.WORKFLOW_GITHUB_ACTION_IDENTITY;
      delete env.GITHUB_DISPATCH_TOKEN;
      delete env.WORKFLOW_GITHUB_ACTION_OIDC_AUDIENCE;
    }
    // #1498: exercise the actual authenticated MCP transport, including file
    // ingress. The server-owned immutable Published Plan controls admission.
    const autoOnly={version:1,name:'Automatic only',triggers:[{type:'cron',schedule:'* * * * *'}],
      steps:[{id:'out',uses:'result.emit',with:{data:'fixture'}}]};
    const autoDraft=await call('workflow_create',{definition:JSON.stringify(autoOnly)});
    const autoPub=await call('workflow_publish',{workflow_id:autoDraft.workflow_id,expected_revision:1});
    const priorAuto=sqlite.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(autoPub.published_version_id)!;
    const legacyAuto=JSON.parse(String(priorAuto.plan));delete legacyAuto.manual_admission;
    sqlite.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(legacyAuto),autoPub.published_version_id);
    const beforeAutoRuns=sqlite.prepare('SELECT count(*) AS n FROM runs').get()?.n;
    const beforeAutoFetch=internetCalls;
    await call('workflow_run',{workflow_id:autoDraft.workflow_id,
      expected_published_version_id:autoPub.published_version_id},'manual_trigger_required');
    await call('workflow_run',{workflow_id:autoDraft.workflow_id,idempotency_key:'fixture-file-no-manual',
      file:{file_id:'file_fixture',file_name:'fixture.txt',
        download_url:'https://files.oaiusercontent.com/fixture?token=fake-only'}},'manual_trigger_required');
    await call('workflow_update',{workflow_id:autoDraft.workflow_id,expected_revision:1,
      definition:JSON.stringify({...autoOnly,triggers:[...autoOnly.triggers,{type:'manual'}]})});
    const autoView=await call('workflow_get',{workflow_id:autoDraft.workflow_id});
    assert.equal(autoView.published_run_interface.manual_admission_allowed,false);
    await call('workflow_run',{workflow_id:autoDraft.workflow_id},'manual_trigger_required');
    assert.equal(sqlite.prepare('SELECT count(*) AS n FROM runs').get()?.n,beforeAutoRuns);
    assert.equal(internetCalls,beforeAutoFetch,'a denied manual or file attempt never fetches or dispatches');
  }finally{
    await client.close();
  }
});
