import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {WorkflowService,StateError,type Env} from '../src/store.ts';

const definition=(aliases:string|string[],name='Email route')=>JSON.stringify({version:1,name,
  triggers:(Array.isArray(aliases)?aliases:[aliases]).map((alias,index)=>({type:'email',alias,id:'source'+index})),
  steps:[{id:'emit',uses:'result.emit',with:{data:'done'}}]});
async function prepare(service:WorkflowService,id:string,revision:number){
  const result=await service.validate(id,revision);
  assert.equal(result.valid,true,JSON.stringify(result));
  assert.ok('digest'in result&&result.digest);
  const digest=result.digest;
  return ()=>service.publishReviewed(id,revision,{expected_digest:digest});
}

function setup(t:test.TestContext){
  const db=new DatabaseSync(':memory:');
  t.after(()=>db.close());
  for(const name of readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>x.endsWith('.sql')).sort())
    db.exec(readFileSync(new URL('../migrations/'+name,import.meta.url),'utf8'));
  let batchGate:(()=>Promise<void>)|undefined;
  type Statement={execute:()=>{meta:{changes:number}}};
  const env={DB:{
    prepare(sql:string){let args:any[]=[];return {
      bind(...v:any[]){args=v;return this;},
      async first(){return db.prepare(sql).get(...args)??null;},
      async all(){return {results:db.prepare(sql).all(...args)};},
      execute(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};},
      async run(){return this.execute();},
    };},
    async batch(statements:Statement[]){
      // Model D1 batch's single transaction and rollback semantics, not
      // independent statement promises.
      if(batchGate)await batchGate();
      db.exec('BEGIN IMMEDIATE');
      try{const results=statements.map(s=>s.execute());db.exec('COMMIT');return results;}
      catch(error){db.exec('ROLLBACK');throw error;}
    },
  },WORKFLOW_EMAIL_DOMAIN:'example.com',WORKFLOW:{async create(){throw Error('unexpected dispatch');},async get(){throw Error('unexpected lookup');}}} as unknown as Env;
  return {db,env,service:new WorkflowService(env),beforeNextBatch(callback:()=>Promise<unknown>){
    batchGate=async()=>{batchGate=undefined;await callback();};
  },gateNextTwoBatches(){
    let arrivals=0,release!:()=>void;
    const ready=new Promise<void>(resolve=>release=resolve);
    batchGate=async()=>{if(++arrivals===2){batchGate=undefined;release();}await ready;};
  }};
}

test('Drafts do not occupy routes; cross-workflow conflict preserves losing Draft',async t=>{
  const {db,service}=setup(t);
  const first=await service.create(definition('alert','same name'));
  const second=await service.create(definition('alert','same name'));
  const commitFirst=await prepare(service,first.workflow_id,1);
  const commitSecond=await prepare(service,second.workflow_id,1);
  const winner=await commitFirst();
  assert.equal((await service.validate(first.workflow_id,1)).valid,true);
  const conflict=await service.validate(second.workflow_id,1);
  assert.equal(conflict.valid,false);
  assert.ok('email_conflicts'in conflict);
  assert.equal(conflict.email_conflicts?.[0]?.source_id,'source0');
  assert.equal(conflict.email_conflicts?.[0]?.address,'workflow+alert@example.com');
  assert.equal(conflict.email_conflicts?.[0]?.workflow_id,first.workflow_id);
  const inline=await service.validateDefinition(definition('alert','same name'));
  assert.equal(inline.valid,false);
  assert.ok('email_conflicts'in inline&&inline.email_conflicts?.length);
  await assert.rejects(commitSecond,(e:unknown)=>e instanceof StateError&&e.code==='email_route_conflict');
  assert.equal((await service.get(first.workflow_id)).published_version_id,winner.published_version_id);
  assert.equal((await service.get(second.workflow_id)).published_version_id,null);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,1);
});

test('concurrent publishes reach the transaction and exactly one admits',async t=>{
  const {db,service,gateNextTwoBatches}=setup(t);
  const first=await service.create(definition('same'));
  const second=await service.create(definition('same'));
  const a=await prepare(service,first.workflow_id,1);
  const b=await prepare(service,second.workflow_id,1);
  gateNextTwoBatches();
  const results=await Promise.allSettled([a(),b()]);
  assert.equal(results.filter(x=>x.status==='fulfilled').length,1);
  const rejected=results.find(x=>x.status==='rejected');
  assert.ok(rejected&&rejected.reason instanceof StateError);
  assert.equal(rejected.reason.code,'email_route_conflict');
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflows WHERE active_version_id IS NOT NULL').get()?.n,1);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,1);
});

test('cross-domain alias occupation, paused idempotent publish, rename and delete release',async t=>{
  const {db,env,service}=setup(t);
  const first=await service.create(definition('alert'));
  const second=await service.create(definition('alert','second'));
  env.WORKFLOW_EMAIL_DOMAIN='example.org';
  const commitSecond=await prepare(service,second.workflow_id,1);
  env.WORKFLOW_EMAIL_DOMAIN='example.com';
  const firstCommit=await (await prepare(service,first.workflow_id,1))();
  await service.pause(first.workflow_id);
  const repeat=await (await prepare(service,first.workflow_id,1))();
  assert.equal(repeat.published_version_id,firstCommit.published_version_id);
  assert.equal(repeat.state,'paused');
  env.WORKFLOW_EMAIL_DOMAIN='example.org';
  const loserValidation=await service.validate(second.workflow_id,1);
  assert.equal(loserValidation.valid,false);
  assert.ok('email_conflicts'in loserValidation);
  assert.equal(loserValidation.email_conflicts?.[0]?.state,'paused');
  assert.equal(loserValidation.email_conflicts?.[0]?.address,'workflow+alert@example.org');
  assert.equal(loserValidation.email_conflicts?.[0]?.published_version_id,firstCommit.published_version_id);
  await assert.rejects(commitSecond,/email_route_conflict/);
  await service.resume(first.workflow_id);
  const moved=await (await prepare(service,first.workflow_id,1))();
  assert.notEqual(moved.published_version_id,firstCommit.published_version_id);
  assert.equal(JSON.parse(String(db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(firstCommit.published_version_id)?.plan)).triggers[0].address,'workflow+alert@example.com');
  assert.equal(JSON.parse(String(db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(moved.published_version_id)?.plan)).triggers[0].address,'workflow+alert@example.org');
  await service.update(first.workflow_id,1,definition('other'));
  await (await prepare(service,first.workflow_id,2))();
  await commitSecond();
  await service.pause(second.workflow_id);
  await service.delete(second.workflow_id,1);
  const third=await service.create(definition('alert'));
  await (await prepare(service,third.workflow_id,1))();
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflows WHERE active_version_id IS NOT NULL AND deleted_at IS NULL').get()?.n,2);
});

test('partial conflict cannot replace an existing Version or claim any other route',async t=>{
  const {db,service}=setup(t);
  const owner=await service.create(definition('occupied','owner'));
  const changing=await service.create(definition('old','changing'));
  const old=await (await prepare(service,changing.workflow_id,1))();
  await service.update(changing.workflow_id,1,definition(['free','occupied'],'changing'));
  const commitChanging=await prepare(service,changing.workflow_id,2);
  await (await prepare(service,owner.workflow_id,1))();
  const conflict=await service.validate(changing.workflow_id,2);
  assert.equal(conflict.valid,false);
  assert.ok('email_conflicts'in conflict);
  assert.deepEqual(conflict.email_conflicts?.map(x=>x.source_id),['source1']);
  await assert.rejects(commitChanging,/email_route_conflict/);
  const after=await service.get(changing.workflow_id);
  assert.equal(after.published_version_id,old.published_version_id);
  assert.equal(after.draft_revision,2);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?').get(changing.workflow_id)?.n,1);
  const newOwner=await service.create(definition('free'));
  await (await prepare(service,newOwner.workflow_id,1))();
  const oldAddress=await service.create(definition('old'));
  assert.equal((await service.validate(oldAddress.workflow_id,1)).valid,false);
});

test('old native subaddress Version reserves alias across domains, ordinary address remains exact',async t=>{
  const {db,service}=setup(t);
  async function seedOld(address:string){
    const wf=await service.create(definition('unused'));
    const version=crypto.randomUUID();
    const plan={version:1,name:'Historical',triggers:[{type:'email',address}],steps:[{id:'emit',uses:'result.emit',with:{data:'done'}}]};
    db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,?)')
      .run(version,wf.workflow_id,'historical',JSON.stringify(plan),Date.now());
    db.prepare("UPDATE workflows SET active_version_id=?,state='active' WHERE id=?").run(version,wf.workflow_id);
    return wf;
  }
  const old=await seedOld('workflow+alert@example.net');
  await seedOld('ordinary@example.net');
  const newRoute=await service.create(definition('alert'));
  const conflict=await service.validate(newRoute.workflow_id,1);
  assert.equal(conflict.valid,false);
  assert.ok('email_conflicts'in conflict);
  assert.equal(conflict.email_conflicts?.length,1);
  assert.equal(conflict.email_conflicts?.[0]?.workflow_id,old.workflow_id);
  const ordinaryAlias=await service.create(definition('ordinary'));
  await (await prepare(service,ordinaryAlias.workflow_id,1))();
});

test('preexisting ambiguous Version cannot be reported as successful unchanged Publish',async t=>{
  const {db,service}=setup(t);
  const first=await service.create(definition('alert','first'));
  const publish=await prepare(service,first.workflow_id,1);
  const firstVersion=await publish();
  const other=await service.create(definition('alert','historical duplicate'));
  const version=crypto.randomUUID();
  const old=db.prepare('SELECT digest,plan FROM workflow_versions WHERE id=?').get(firstVersion.published_version_id)! as {digest:string;plan:string};
  db.prepare('INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) VALUES(?,?,?,?,?)').run(version,other.workflow_id,old.digest,old.plan,Date.now());
  db.prepare("UPDATE workflows SET active_version_id=?,state='active' WHERE id=?").run(version,other.workflow_id);
  await assert.rejects(publish,/email_route_conflict/);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,2);
});

test('concurrent pause/resume cannot leave a new Version with a stale state receipt',async t=>{
  const {db,service,beforeNextBatch}=setup(t);
  const first=await service.create(definition('alert'));
  const original=await (await prepare(service,first.workflow_id,1))();
  await service.update(first.workflow_id,1,definition('new'));
  const commit=await prepare(service,first.workflow_id,2);
  beforeNextBatch(()=>service.pause(first.workflow_id));
  await assert.rejects(commit,/revision_conflict/);
  const paused=await service.get(first.workflow_id);
  assert.equal(paused.state,'paused');
  assert.equal(paused.published_version_id,original.published_version_id);
  const pausedPublish=await commit();
  assert.equal(pausedPublish.state,'paused');
  assert.notEqual(pausedPublish.published_version_id,original.published_version_id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions WHERE workflow_id=?').get(first.workflow_id)?.n,2);
});

test('concurrent identical Publish of same Workflow returns the one winning Version',async t=>{
  const {db,service,gateNextTwoBatches}=setup(t);
  const first=await service.create(definition('alert'));
  const commit=await prepare(service,first.workflow_id,1);
  gateNextTwoBatches();
  const [a,b]=await Promise.all([commit(),commit()]);
  assert.equal(a.published_version_id,b.published_version_id);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM workflow_versions').get()?.n,1);
});
