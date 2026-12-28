import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync} from 'node:fs';
import {WorkflowService,type Env} from '../src/store.ts';

function setup(t:test.TestContext){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const name of ['0001_s1','0014_workflow_deletion'])db.exec(readFileSync(new URL('../migrations/'+name+'.sql',import.meta.url),'utf8'));
 const env={WORKFLOW_EMAIL_DOMAIN:'mail.example.org', DB:{prepare(sql:string){let args:any[]=[];return {
   bind(...v:any[]){args=v;return this;},async first(){return db.prepare(sql).get(...args)??null;},
   async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}}}
 };},async batch(items:{run:()=>Promise<unknown>}[]){db.exec('BEGIN');try{const out=[];for(const x of items)out.push(await x.run());db.exec('COMMIT');return out;}catch(e){db.exec('ROLLBACK');throw e;}}}} as unknown as Env;
 return {db,env,s:new WorkflowService(env)};
}
const def=(triggers:Record<string,unknown>[],name='Alerts')=>JSON.stringify({version:1,name,triggers,steps:[{id:'emit',uses:'result.emit',with:{data:'done'}}]});
const alias=(value:string)=>({type:'email',id:'incoming',alias:value});
test('create/update reject invalid email fields without modifying draft; Validate returns the same issue',async t=>{
 const {s,db}=setup(t);
 const draft=await s.create(JSON.stringify({version:1,name:'Incomplete'}));
 assert.equal((await s.validate(draft.workflow_id,1)).valid,false);
 for(const bad of [{type:'email',address:'person@example.com'},alias('bad--name'),{type:'email',alias:null}]){
   const v=await s.validateDefinition(def([bad]));assert.equal(v.valid,false);
   assert.match(v.issues[0]!.path,/^\/triggers\/0\/(alias|address)$/);
   assert.match(v.issues[0]!.suggestion??'',/alias/);
   await assert.rejects(()=>s.create(def([bad])),e=>(e as any).code===v.issues[0]!.code&&(e as any).path===v.issues[0]!.path);
   await assert.rejects(()=>s.update(draft.workflow_id,1,def([bad])),e=>(e as any).code===v.issues[0]!.code);
 }
 assert.equal(db.prepare('SELECT COUNT(*) n FROM workflows').get()?.n,1);
 assert.equal((await s.get(draft.workflow_id)).draft_revision,1);
});
test('Validate pins actual email address; stale preview or missing domain cannot displace paused published routes',async t=>{
  const {s,env,db}=setup(t);const created=await s.create(def([alias('reports')]));
  const id=created.workflow_id;
  const v=await s.validate(id,1);assert.equal(v.valid,true);
  if(!('digest' in v)||!v.digest)throw Error('missing digest');
  const baseline=[{source_id:'incoming',alias:'reports',address:'workflow+reports@mail.example.org'}];
  assert.deepEqual(v.email_routes,baseline);
  await assert.rejects(()=>s.publishReviewed(id,1),/expected_email_digest_required/);
  const first=await s.publishReviewed(id,1,{expected_digest:v.digest});assert.deepEqual(first.email_routes,baseline);
  const repeat=await s.publishReviewed(id,1,{expected_digest:v.digest});assert.equal(repeat.published_version_id,first.published_version_id);
  const inline=await s.validateDefinition(def([alias('reports')],'Same name does not own the route'));assert.equal(inline.valid,false);
  assert.deepEqual(inline.email_routes,baseline);
  assert.ok('email_conflicts' in inline);assert.equal(inline.email_conflicts[0]?.workflow_id,id);
  assert.equal((await s.validate(id,1)).valid,true);
  await s.pause(id);env.WORKFLOW_EMAIL_DOMAIN='next.example.org';
  const after=await s.get(id);assert.equal(after.state,'paused');assert.deepEqual(after.published_email_routes,baseline);
  const next=[{source_id:'incoming',alias:'reports',address:'workflow+reports@next.example.org'}];assert.deepEqual(after.draft_email_routes,next);
  const changed=await s.validate(id,1);assert.equal(changed.valid,true);
  if(!('digest' in changed)||!changed.digest)throw Error('missing digest');
  assert.notEqual(changed.digest,v.digest);
  await assert.rejects(()=>s.publishReviewed(id,1,{expected_digest:v.digest}),/expected_digest_changed/);
  assert.equal((await s.get(id)).published_version_id,first.published_version_id);
  const replaced=await s.publishReviewed(id,1,{expected_digest:changed.digest});assert.equal(replaced.state,'paused');assert.deepEqual(replaced.email_routes,next);
  delete env.WORKFLOW_EMAIL_DOMAIN;
  assert.equal((await s.validate(id,1)).valid,false);
  await assert.rejects(()=>s.publishReviewed(id,1,{expected_digest:changed.digest}),/email_receiving_domain_not_configured/);
  const get=await s.get(id);assert.deepEqual(get.published_email_routes,next);assert.equal(get.draft_email_routes,undefined);
  assert.equal(get.draft_email_issues?.[0]?.code,'email_receiving_domain_not_configured');
  const manual=await s.create(def([{type:'manual'}]));assert.equal((await s.validate(manual.workflow_id,1)).valid,true);
  assert.equal((await s.publishReviewed(manual.workflow_id,1)).state,'active');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflow_versions WHERE workflow_id=?').get(id)?.n,2);
});
test('retired address cannot be retained or reintroduced even on an existing historical source',async t=>{
 const {db,s}=setup(t);
 const legacy={type:'email',id:'old',address:'old@example.org'};
 const id=crypto.randomUUID(),version=crypto.randomUUID();
 const old=def([legacy]);
 db.prepare("INSERT INTO workflows(id,name,draft,draft_revision,active_version_id,state,created_at,updated_at) VALUES(?,?,?,1,?,'active',1,1)").run(id,'old',old,version);
 db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,1)').run(version,id,'historical',old);
 const expected=(e:unknown)=>(e as any).code==='email_address_retired'&&(e as any).path==='/triggers/0/address';
 for(const bad of [legacy,{...legacy,id:'new'},{...legacy,address:'arbitrary@example.org'}]){
   await assert.rejects(()=>s.update(id,1,def([bad])),expected);
   assert.equal((await s.get(id)).draft_revision,1);
 }
 const inline=await s.validateDefinition(old);
 const existing=await s.validate(id,1);
 for(const v of [inline,existing]){
   assert.equal(v.valid,false);
   assert.equal(v.issues[0]?.code,'email_address_retired');
   assert.equal(v.issues[0]?.path,'/triggers/0/address');
   assert.match(v.issues[0]?.suggestion??'',/address field is retired/);
 }
 await assert.rejects(()=>s.publishReviewed(id,1,{expected_digest:'historical'}),expected);
 assert.equal(db.prepare('SELECT count(*) n FROM workflow_versions WHERE workflow_id=?').get(id)?.n,1);
 const before=await s.get(id);
 assert.equal(before.draft_revision,1);
 assert.equal(before.published_version_id,version);
 assert.equal(before.draft_email_issues?.[0]?.code,'email_address_retired');
 assert.deepEqual(before.published_email_routes,[{source_id:'old',alias:null,address:legacy.address}]);
 await s.update(id,1,def([alias('future')]));
 await assert.rejects(()=>s.update(id,2,def([legacy,alias('future')])),expected);
 const v=await s.validate(id,2);assert.equal(v.valid,true);
 if(!('digest' in v)||!v.digest)throw Error('missing digest');
 const migrated=await s.publishReviewed(id,2,{expected_digest:v.digest});
 assert.deepEqual(migrated.email_routes,[{source_id:'incoming',alias:'future',address:'workflow+future@mail.example.org'}]);
 assert.equal(db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(version)?.plan,old);
});
test('public MCP reports a fixable field error and consumes the validated digest on Publish',async t=>{
 const {env}=setup(t);
 const {Client,InMemoryTransport}=await import('@modelcontextprotocol/client');
 const {buildMcpServer}=await import('../src/tools.ts');
 const server=buildMcpServer(env),client=new Client({name:'email-alias-fixture',version:'1'});
 const [ct,st]=InMemoryTransport.createLinkedPair();await server.connect(st);await client.connect(ct);
 try{
   const call=async(name:string,args:Record<string,unknown>,error=false)=>{
     const out=await client.callTool({name,arguments:args});assert.equal(!!out.isError,error);
     const content=out.content[0];assert.ok(content?.type==='text');return JSON.parse(content.text);
   };
   const error=await call('workflow_create',{definition:def([alias('BAD')])},true);
   assert.equal(error.path,'/triggers/0/alias');assert.match(error.suggestion,/daily-report/);
   const wf=await call('workflow_create',{definition:def([alias('mcp')])});
   const args={workflow_id:wf.workflow_id,expected_revision:1};
   const missing=await call('workflow_publish',args,true);assert.equal(missing.path,'/expected_digest');assert.match(missing.suggestion,/Validate/);
   const valid=await call('workflow_validate',{workflow_id:wf.workflow_id,revision:1});assert.equal(valid.valid,true);
   const receipt=await call('workflow_publish',{...args,expected_digest:valid.digest});
   assert.deepEqual(receipt.email_routes,[{source_id:'incoming',alias:'mcp',address:'workflow+mcp@mail.example.org'}]);
   assert.deepEqual((await call('workflow_get',{workflow_id:wf.workflow_id})).published_email_routes,receipt.email_routes);
 }finally{await client.close();await server.close();}
});
test('an invalid email declaration is rejected by public MCP before any Draft state changes',async t=>{
 const {env,db}=setup(t);
 const {Client,InMemoryTransport}=await import('@modelcontextprotocol/client');
 const {buildMcpServer}=await import('../src/tools.ts');
 const server=buildMcpServer(env),client=new Client({name:'email-draft-input',version:'1'});
 const [ct,st]=InMemoryTransport.createLinkedPair();await server.connect(st);await client.connect(ct);
 try{
  const parsed=async(name:string,args:Record<string,unknown>)=>{
   const out=await client.callTool({name,arguments:args});
   const first=out.content[0];assert.ok(first?.type==='text');
   return {failed:!!out.isError,result:JSON.parse(first.text)};
  };
  const created=await parsed('workflow_create',{definition:JSON.stringify({name:'unfinished',version:1})});
  const id=created.result.workflow_id;assert.equal(created.failed,false);
  const yaml='version: 1\nname: test\ntriggers:\n  - type: email\n    alias: BAD\n    alias: good\nsteps: [{id: emit, uses: result.emit, with: {data: ok}}]';
  for(const definition of [yaml,def([{type:'email',aliases:'oops'}])]){
   const input={definition};
   const actual=await parsed('workflow_create',input);
   assert.equal(actual.failed,true);assert.match(actual.result.path,/^\/triggers/);assert.match(actual.result.suggestion,/alias/);
   const update=await parsed('workflow_update',{workflow_id:id,expected_revision:1,...input});
   assert.equal(update.failed,true);assert.equal(update.result.error,actual.result.error);
   const validate=await parsed('workflow_validate',input);
   assert.equal(validate.result.valid,false);assert.equal(validate.result.issues[0].code,actual.result.error);
  }
  assert.equal(db.prepare('SELECT COUNT(*) n FROM workflows').get()?.n,1);
  assert.equal(db.prepare('SELECT draft_revision FROM workflows WHERE id=?').get(id)?.draft_revision,1);
 }finally{await client.close();await server.close();}
});
