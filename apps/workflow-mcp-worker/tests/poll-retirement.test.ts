import test from 'node:test';
import assert from 'node:assert/strict';
import {DatabaseSync} from 'node:sqlite';
import {readFileSync,readdirSync} from 'node:fs';
import {registerHooks} from 'node:module';
import {WorkflowService,type Env} from '../src/store.ts';

function setup(t:test.TestContext){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());
 for(const f of readdirSync(new URL('../migrations/',import.meta.url)).filter(x=>/^\d{4}_.+\.sql$/.test(x)).sort())db.exec(readFileSync(new URL('../migrations/'+f,import.meta.url),'utf8'));
 let dispatches=0;
 const env={DB:{prepare(sql:string){let args:any[]=[];return {sql,bind(...v:any[]){args=v;return this;},async first(){return db.prepare(sql).get(...args)??null;},async all(){return {results:db.prepare(sql).all(...args)};},async run(){return {meta:{changes:Number(db.prepare(sql).run(...args).changes)}};}};},async batch(items:{run:()=>Promise<unknown>}[]){db.exec('BEGIN');try{const result=[];for(const item of items)result.push(await item.run());db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}}},
 WORKFLOW:{async create(){dispatches++;},async get(){return {async status(){return {status:'running'};}};}}} as unknown as Env;
 return {db,env,service:new WorkflowService(env),get dispatches(){return dispatches;}};
}

test('minute tick admits ordinary Cron without reading retired Poll sources or state',async t=>{
 const s=setup(t);
 const wf=await s.service.create(JSON.stringify({version:1,name:'ordinary Cron',triggers:[{type:'cron',schedule:'0 * * * *'}],steps:[{id:'out',uses:'result.emit',with:{data:'ok'}}]}));
 await s.service.publish(wf.workflow_id,1);
 const historical=await s.service.create(JSON.stringify({version:1,triggers:[{type:'manual' as const}],name:'historical source',steps:[{id:'out',uses:'result.emit',with:{data:'never'}}]}));
 await s.service.publish(historical.workflow_id,1);
 const old=(await s.service.get(historical.workflow_id)).published_version_id!;
 const plan=JSON.parse(String(s.db.prepare('SELECT plan FROM workflow_versions WHERE id=?').get(old)?.plan));
 plan.triggers=[{type:'poll',id:'legacy',interval_minutes:5,source:{type:'http',request:{url:'https://poll.example/items'}},items_path:'items',id_field:'id',initial:'baseline',watch_fields:[],batch_size:1}];
 s.db.prepare('UPDATE workflow_versions SET plan=? WHERE id=?').run(JSON.stringify(plan),old);
 s.db.prepare('INSERT INTO source_poll_state(workflow_id,trigger_id,version_id,semantic_digest,last_status) VALUES(?,?,?,?,?)').run(historical.workflow_id,'legacy',old,'historical','baseline');
 const before=s.db.prepare('SELECT * FROM source_poll_state').all();
 const sourceChecks=(await s.service.get(historical.workflow_id)).source_checks;
 assert.equal(sourceChecks?.[0]?.status,'baseline');
 const original=globalThis.fetch;let fetches=0;
 globalThis.fetch=async()=>{fetches++;throw Error('retired source must never fetch');};
 t.after(()=>{globalThis.fetch=original;});
 const native=s.env.DB;let queries=0,inBatch=false;const retiredQueries:string[]=[];
 s.env.DB={prepare(sql:string){if(sql.includes('source_poll_'))retiredQueries.push(sql);let stmt=native.prepare(sql);return {bind(...args:any[]){stmt=stmt.bind(...args);return this;},async first<T>(){queries++;return stmt.first<T>();},async all<T>(){queries++;return stmt.all<T>();},async run(){if(!inBatch)queries++;return stmt.run();}};},async batch(items:any[]){queries++;inBatch=true;try{return await native.batch(items);}finally{inBatch=false;}}} as unknown as typeof s.env.DB;
 const hook=registerHooks({resolve(specifier,context,next){if(specifier==='cloudflare:workers')return {url:'data:text/javascript,export class WorkflowEntrypoint {} export class WorkerEntrypoint {}',shortCircuit:true};return next(specifier,context);}});
 let worker:typeof import('../src/index.ts').default;try{worker=(await import('../src/index.ts')).default;}finally{hook.deregister();}
 await worker.scheduled({scheduledTime:Date.UTC(2026,11,13,10,0)} as ScheduledController,s.env);
 assert.equal(s.dispatches,1);
 assert.equal(s.db.prepare('SELECT COUNT(*) n FROM runs WHERE workflow_id=?').get(wf.workflow_id)?.n,1);
 assert.equal(fetches,0);assert.deepEqual(retiredQueries,[]);
 assert.deepEqual(s.db.prepare('SELECT * FROM source_poll_state').all(),before);
 assert.ok(queries<=50,`ordinary scheduled handler issued ${queries} D1 queries`);
});
