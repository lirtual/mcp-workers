import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtempSync,readFileSync,readdirSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {getPlatformProxy} from 'wrangler';
import {WorkflowService,type Env} from '../src/store.ts';
import {admitScheduledCron} from '../src/scheduled.ts';
import {collectNativeTerminalProofs} from '../src/instance-observation.ts';

const migrations=new URL('../migrations/',import.meta.url);
const files=()=>readdirSync(migrations).filter(f=>/^\d{4}_.+\.sql$/.test(f)).sort();
const lastOld='0029_failure_notifications.sql';
const oldQueued="SELECT * FROM runs WHERE parent_run_id IS NULL AND outcome='queued' AND start_state IN ('reserved','start_unknown') AND created_at<=? ORDER BY created_at ASC LIMIT 8";
const day=86400000;
const now=Date.UTC(2026,11,28);
const plan=JSON.stringify({version:1,name:'Test',triggers:[{type:'manual'}],steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]});
const observedBoundary=Error('stop after reading recovery candidates');

async function fixture(t:test.TestContext,scales:number[]){
 const dir=mkdtempSync(join(tmpdir(),'workflow-d1-cost-'));
 t.after(()=>rmSync(dir,{recursive:true,force:true}));
 const config=join(dir,'wrangler.json');
 writeFileSync(config,JSON.stringify({name:'workflow-d1-cost-test',compatibility_date:'2026-09-10',
  d1_databases:scales.map(n=>({binding:'DB'+n,database_name:'local-cost-'+n,
   database_id:'00000000-0000-4000-8000-'+String(n).padStart(12,'0')}))}));
 const platform=await getPlatformProxy<Record<string,D1Database>>({configPath:config,persist:false,remoteBindings:false,envFiles:[]});
 t.after(()=>platform.dispose());
 return platform.env;
}

// Use SQLite's parser only to find complete migration statements (including
// trigger bodies). The actual statements and measured queries execute through
// the isolated workerd D1 binding, not through the parser database.
async function applyMigrations(db:D1Database,names:string[],parser:DatabaseSync){
 for(const name of names){
  let sql=readFileSync(new URL(name,migrations),'utf8');
  while(sql.replace(/--[^\n]*/g,'').trim()){
   const statement=parser.prepare(sql).sourceSQL;
   assert.ok(statement.length>0,'migration SQL parser must progress');
   await db.prepare(statement).run();
   parser.exec(statement);
   sql=sql.slice(statement.length);
  }
 }
}
async function seed(db:D1Database,scale:number){
 const nums="WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<?) ";
 await db.prepare(nums+"INSERT INTO workflows(id,name,draft,active_version_id,state,created_at,updated_at,deleted_at) SELECT printf('old-%05d',n),'old','{}',printf('v-old-%05d',n),CASE n%3 WHEN 0 THEN 'active' WHEN 1 THEN 'paused' ELSE 'draft' END,100,100,CASE WHEN n%3=0 THEN 100 ELSE NULL END FROM nums").bind(100*scale).run();
 await db.prepare(nums+"INSERT INTO workflows(id,name,draft,active_version_id,state,created_at,updated_at) SELECT printf('act-%04d',n),'active','{}',printf('v-act-%04d',n),'active',100,100 FROM nums").bind(12).run();
 await db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) SELECT active_version_id,id,'d',?,100 FROM workflows").bind(plan).run();
 await db.prepare(nums+"INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at,execution_terminal_proof) SELECT printf('oldrun-%06d',n),'act-0001','v-act-0001',printf('oldinst-%06d',n),'d','{}','started','succeeded',100+(n%1000),100+(n%1000),CASE WHEN n%2=0 THEN '{}' ELSE NULL END FROM nums").bind(1500*scale).run();
}
type Row={id:string;created_at:number};
type Read={sql:string;args:unknown[];result:D1Result<Row>};
function observe(db:D1Database,match:(sql:string)=>boolean,stop=false){
 const reads:Read[]=[];
 const traced={prepare(sql:string){
  let bound=db.prepare(sql),args:unknown[]=[];
  return {bind(...v:unknown[]){args=v;bound=bound.bind(...v);return this;},
   first<T>(column?:string){return column===undefined?bound.first<T>():bound.first<T>(column);},
   async all<T>(){
    const result=await bound.all<T>();
    if(match(sql)){reads.push({sql,args,result:result as D1Result<Row>});if(stop)throw observedBoundary;}
    return result;
   },run(){return bound.run();}};
 }} as unknown as D1Database;
 return {traced,reads};
}
async function queued(db:D1Database){
 const t=observe(db,sql=>sql.startsWith('SELECT * FROM runs WHERE parent_run_id IS NULL')&&sql.includes('ORDER BY created_at ASC'),true);
 const service=new WorkflowService({DB:t.traced,WORKFLOW:{
  async create(){throw Error('unexpected dispatch');},async get(){throw Error('unexpected observation');}
 }} as unknown as Env);
 await assert.rejects(()=>service.start('act-0001'),e=>e===observedBoundary);
 assert.equal(t.reads.length,1);
 return t.reads[0];
}
const rowIds=(result:D1Result<Row>)=>result.results.map(row=>row.id);
async function addRun(db:D1Database,id:string,state:string,outcome:string,created:number,updated:number,parent:string|null=null,proof:string|null=null){
 return db.prepare("INSERT INTO runs(id,workflow_id,version_id,instance_id,request_digest,inputs,start_state,outcome,created_at,updated_at,parent_run_id,execution_terminal_proof) VALUES (?,'act-0001','v-act-0001',?,'d','{}',?,?,?,?,?,?)").bind(id,id,state,outcome,created,updated,parent,proof).run();
}
async function addQueued(db:D1Database){
 // The synthetic candidates fit the existing eight-unit admission bound.
 await addRun(db,'queue-old-1','reserved','queued',1000,now);
 await addRun(db,'queue-old-2','start_unknown','queued',1000,now);
 await addRun(db,'queue-old-3','reserved','queued',2000,now);
 await addRun(db,'queue-old-4','start_unknown','queued',3000,now);
 await addRun(db,'queue-recent','reserved','queued',Date.now()+day,now);
 await addRun(db,'queue-started','started','queued',1000,now);
 await addRun(db,'queue-running','started','running',1000,now);
 await addRun(db,'queue-child','reserved','queued',500,now,'queue-old-1');
}
function assertQueuedOrder(rows:Row[]){
 assert.deepEqual(rows.map(row=>row.created_at),[1000,1000,2000,3000]);
 assert.deepEqual(rows.map(row=>row.id).sort(),['queue-old-1','queue-old-2','queue-old-3','queue-old-4']);
}
async function queuedCost(t:test.TestContext,db:D1Database,scale:number){
 for(const pending of [false,true]){
  if(pending)await addQueued(db);
  const read=await queued(db);
  const baseline=await db.prepare(oldQueued).bind(...read.args).all<Row>();
  if(pending){assertQueuedOrder(baseline.results);assertQueuedOrder(read.result.results);}
  else assert.equal(read.result.results.length,0);
  const details=await db.prepare('EXPLAIN QUERY PLAN '+read.sql).bind(...read.args).all<{detail:string}>();
  t.diagnostic(JSON.stringify({query:'queued',scale,pending,old:baseline.meta.rows_read,new:read.result.meta.rows_read,plan:details.results.map(r=>r.detail)}));
  assert.ok(read.result.meta.rows_read<=32,'bounded candidate work must not scan historical runs');
  if(scale===10)assert.ok(read.result.meta.rows_read<baseline.meta.rows_read/10);
 }
}
test('#1508 Run admission reads only bounded unsettled candidates on actual D1',async t=>{
 const dbs=await fixture(t,[1,10]);
 for(const scale of [1,10]){
  const parser=new DatabaseSync(':memory:');t.after(()=>parser.close());
  const db=dbs['DB'+scale];
  const historical=files().filter(f=>f<=lastOld);
  await applyMigrations(db,historical,parser);
  await seed(db,scale);
  await queuedCost(t,db,scale);
 }
});

async function cronReads(db:D1Database){
 const t=observe(db,sql=>sql.startsWith('SELECT w.id,w.active_version_id,v.plan FROM workflows w'));
 const result=await admitScheduledCron({DB:t.traced} as Env,now);
 assert.equal(result.due,0,'manual definitions must not be dispatched');
 assert.equal(result.checked,t.reads.flatMap(r=>r.result.results).length);
 return t.reads;
}
async function seedMoreActive(db:D1Database){
 await db.prepare("WITH RECURSIVE nums(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM nums WHERE n<205) INSERT INTO workflows(id,name,draft,active_version_id,state,created_at,updated_at) SELECT printf('act-p%04d',n),'active','{}',printf('v-act-p%04d',n),'active',100,100 FROM nums").run();
 await db.prepare("INSERT INTO workflow_versions(id,workflow_id,digest,plan,created_at) SELECT active_version_id,id,'d',?,100 FROM workflows WHERE id LIKE 'act-p%'").bind(plan).run();
}
const summarize=(reads:Read[])=>({ids:reads.flatMap(r=>rowIds(r.result)),reads:reads.map(r=>r.result.meta.rows_read),pages:reads.map(r=>r.result.results.length)});
async function explain(db:D1Database,read:Read){
 return (await db.prepare('EXPLAIN QUERY PLAN '+read.sql).bind(...read.args).all<{detail:string}>()).results.map(r=>r.detail);
}
test('#1508 Cron reads only enabled published definitions on actual D1 and stays paginated after migration',async t=>{
 const dbs=await fixture(t,[1,10]);
 for(const scale of [1,10]){
  const parser=new DatabaseSync(':memory:');t.after(()=>parser.close());
  const db=dbs['DB'+scale];
  await applyMigrations(db,files().filter(f=>f<=lastOld),parser);
  await seed(db,scale);
  const before=await cronReads(db);
  await applyMigrations(db,files().filter(f=>f>lastOld),parser);
  const after=await cronReads(db);
  const a=summarize(before),b=summarize(after);
  assert.deepEqual(b.ids,a.ids);assert.deepEqual(b.pages,[12]);
  t.diagnostic(JSON.stringify({query:'cron',scale,old:a.reads,new:b.reads,plan:await explain(db,after[0])}));
  assert.ok(b.reads[0]<a.reads[0],'enabled definitions must not read unrelated historical definitions');
  if(scale===10)assert.ok(b.reads[0]<a.reads[0]/10);
  // Fixed active set: compared cost does not grow with unrelated historical data.
  assert.ok(b.reads[0]<=48);
  if(scale===1){
   await seedMoreActive(db);
   const page=await cronReads(db),p=summarize(page);
   assert.deepEqual(p.pages,[100,100,17]);
   const ids=Array.from({length:12},(_,i)=>'act-'+String(i+1).padStart(4,'0'))
    .concat(Array.from({length:205},(_,i)=>'act-p'+String(i+1).padStart(4,'0')));
   assert.deepEqual(p.ids,ids,'no duplicate/missed enabled definitions across stable cursors');
   t.diagnostic(JSON.stringify({query:'cron-pagination',pages:p.pages,reads:p.reads}));
  }
 }
});

async function hourRead(db:D1Database){
 const t=observe(db,sql=>sql.startsWith('SELECT id,instance_id,version_id FROM runs')&&sql.includes('execution_terminal_proof IS NULL'));
 const seen:string[]=[];
 const stats=await collectNativeTerminalProofs({DB:t.traced,WORKFLOW:{
  async get(id:string){seen.push(id);return {async status(){return {status:'running'};}};}
 }} as unknown as {DB:D1Database;WORKFLOW:Workflow},now,now);
 assert.equal(t.reads.length,1);
 assert.deepEqual(seen,rowIds(t.reads[0].result));assert.equal(stats.checked,seen.length);assert.equal(stats.recorded,0);
 return t.reads[0];
}
async function addProofCandidates(db:D1Database){
 for(let i=0;i<15;i++)await addRun(db,'proof-'+String(i).padStart(2,'0'),'started',
  ['succeeded','failed','indeterminate','cancelled'][i%4],now-day,now-100+Math.floor(i/2));
 await addRun(db,'proof-running','started','running',now-500,now);
 await addRun(db,'proof-queued','started','queued',now-500,now-1);
 await addRun(db,'proof-reserved','reserved','failed',now-500,now);
 await addRun(db,'proof-existing','started','succeeded',now-500,now,null,'{}');
 await addRun(db,'proof-too-old','started','succeeded',now-day*4,now-day*3-1);
}
const expectedProofIds=['proof-running','proof-queued','proof-14','proof-12','proof-13','proof-10','proof-11','proof-08','proof-09','proof-06','proof-07','proof-04'];
test('#1508 hourly native proof reads stay bounded for terminal and active Runs without changing their state',async t=>{
 const dbs=await fixture(t,[1,10]);
 for(const scale of [1,10]){
  const parser=new DatabaseSync(':memory:');t.after(()=>parser.close());
  const db=dbs['DB'+scale];
  await applyMigrations(db,files().filter(f=>f<=lastOld),parser);await seed(db,scale);
  const beforeEmpty=await hourRead(db);
  assert.deepEqual(rowIds(beforeEmpty.result),[]);
  await addProofCandidates(db);
  const before=await hourRead(db);
  assert.deepEqual(rowIds(before.result),expectedProofIds);
  const stored=await db.prepare("SELECT id,outcome,start_state,execution_terminal_proof FROM runs WHERE id LIKE 'proof-%' ORDER BY id").all();
  await applyMigrations(db,files().filter(f=>f>lastOld),parser);
  const after=await hourRead(db);
  assert.deepEqual(rowIds(after.result),expectedProofIds);
  assert.deepEqual((await db.prepare("SELECT id,outcome,start_state,execution_terminal_proof FROM runs WHERE id LIKE 'proof-%' ORDER BY id").all()).results,stored.results);
  // Retire only synthetic candidate work to observe the empty path.
  await db.prepare("UPDATE runs SET execution_terminal_proof='{}' WHERE id LIKE 'proof-%' AND start_state='started' AND execution_terminal_proof IS NULL").run();
  const afterEmpty=await hourRead(db);
  assert.equal(afterEmpty.result.results.length,0);
  t.diagnostic(JSON.stringify({query:'native-proof',scale,empty:[beforeEmpty.result.meta.rows_read,afterEmpty.result.meta.rows_read],nonempty:[before.result.meta.rows_read,after.result.meta.rows_read],plan:await explain(db,after)}));
  assert.ok(after.result.meta.rows_read<=24&&afterEmpty.result.meta.rows_read<=4,'hourly proof scan must not grow with unrelated Runs');
  if(scale===10){
   assert.ok(after.result.meta.rows_read<before.result.meta.rows_read/10);
   assert.ok(afterEmpty.result.meta.rows_read<beforeEmpty.result.meta.rows_read/10);
  }
 }
});

async function writes(db:D1Database,suffix:string){
 const id='write-pending-'+suffix;
 const insert=await addRun(db,id,'started','succeeded',now,now);
 const updated=await db.prepare("UPDATE runs SET updated_at=? WHERE id=?").bind(now+1,id).run();
 const settled=await db.prepare("UPDATE runs SET execution_terminal_proof='{}' WHERE id=?").bind(id).run();
 const old=await addRun(db,'write-completed-'+suffix,'started','succeeded',1,2,null,'{}');
 const draft=await db.prepare("INSERT INTO workflows(id,name,draft,state,created_at,updated_at) VALUES (?,?,'{}','draft',100,100)").bind('write-draft-'+suffix,'draft').run();
 const pause=await db.prepare("UPDATE workflows SET state='paused' WHERE id='act-0001'").run();
 const resume=await db.prepare("UPDATE workflows SET state='active' WHERE id='act-0001'").run();
 const removed=await db.prepare("UPDATE workflows SET deleted_at=?,updated_at=? WHERE id=? AND state='paused' AND deleted_at IS NULL").bind(now,now,'old-00001').run();
 // Restore the synthetic paused definition before the same operation is
 // measured after migration; restoration is not part of the measured cost.
 await db.prepare("UPDATE workflows SET deleted_at=NULL,updated_at=100 WHERE id='old-00001'").run();
 return Object.fromEntries(Object.entries({insert,updated,settled,old,draft,pause,resume,removed}).map(([name,r])=>{
  assert.equal(r.meta.changes,1,name);
  return [name,r.meta.rows_written];
 }));
}
test('#1508 additive migration retains old query semantics and bounds writes to actual index members',async t=>{
 const db=(await fixture(t,[1])).DB1;
 const parser=new DatabaseSync(':memory:');t.after(()=>parser.close());
 await applyMigrations(db,files().filter(f=>f<=lastOld),parser);await seed(db,1);
 const beforeWrites=await writes(db,'before');
 // The original active-capacity invariant permits eight top-level queued
 // Runs. Exact creation order and timeout cutoff are still the contract.
 const cutoff=now-10*60000;
 for(let i=0;i<8;i++)await addRun(db,'boundary-'+i,i%2?'reserved':'start_unknown','queued',cutoff-7+i,now);
 await addRun(db,'terminal-reserved','reserved','indeterminate',1,now);
 const original=await db.prepare(oldQueued).bind(cutoff).all<Row>();
 const ids=Array.from({length:8},(_,i)=>'boundary-'+i);
 assert.deepEqual(rowIds(original),ids);
 const dataSql="SELECT id,workflow_id,version_id,start_state,outcome,created_at,updated_at,execution_terminal_proof FROM runs WHERE id LIKE 'boundary-%' OR id LIKE 'write-%' ORDER BY id";
 const snapshot=await db.prepare(dataSql).all();
 await applyMigrations(db,files().filter(f=>f>lastOld),parser);
 assert.deepEqual((await db.prepare(dataSql).all()).results,snapshot.results);
 const oldAfter=await db.prepare(oldQueued).bind(cutoff).all<Row>();
 assert.deepEqual(rowIds(oldAfter),ids,'old Worker query remains compatible with the additive indexes');
 const production=await queued(db);
 const current=await db.prepare(production.sql).bind(cutoff).all<Row>();
 assert.deepEqual(rowIds(current),ids);
 const earlier=await db.prepare(production.sql).bind(cutoff-1).all<Row>();
 assert.deepEqual(rowIds(earlier),ids.slice(0,-1),'threshold remains inclusive');
 t.diagnostic(JSON.stringify({query:'queued-limit',before:original.meta.rows_read,after:current.meta.rows_read}));

 const afterWrites=await writes(db,'after');
 for(const key of ['insert','updated','settled','resume'])assert.ok(afterWrites[key]>=beforeWrites[key]&&afterWrites[key]-beforeWrites[key]<=1,key);
 for(const key of ['old','draft','pause','removed'])assert.equal(afterWrites[key],beforeWrites[key],key);
 t.diagnostic(JSON.stringify({writes:{before:beforeWrites,after:afterWrites}}));

 // Read the actual index catalog and sort order, not just migration text.
 const cronIndex=await db.prepare("SELECT name,[partial] FROM pragma_index_list('workflows') WHERE name='workflows_cron_enabled'").first<{name:string;partial:number}>();
 const proofIndex=await db.prepare("SELECT name,[partial] FROM pragma_index_list('runs') WHERE name='runs_native_proof_pending'").first<{name:string;partial:number}>();
 assert.equal(cronIndex?.partial,1);assert.equal(proofIndex?.partial,1);
 const columns=(name:string)=>db.prepare('SELECT name,[desc] AS descending FROM pragma_index_xinfo(?) WHERE [key]=1 ORDER BY seqno').bind(name).all();
 assert.deepEqual((await columns('workflows_cron_enabled')).results,[{name:'id',descending:0}]);
 assert.deepEqual((await columns('runs_native_proof_pending')).results,[{name:'updated_at',descending:1},{name:'id',descending:0}]);
 // The three-day native proof cutoff is inclusive, including terminal rows.
 const proofCutoff=now-3*day;
 await addRun(db,'exact-proof-cutoff','started','cancelled',proofCutoff,proofCutoff);
 await addRun(db,'older-proof-cutoff','started','cancelled',proofCutoff-1,proofCutoff-1);
 assert.deepEqual(rowIds((await hourRead(db)).result),['exact-proof-cutoff']);
});
