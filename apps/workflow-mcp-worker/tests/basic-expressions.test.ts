import test from 'node:test';
import assert from 'node:assert/strict';
import {compilePlan} from '../src/plan-compiler.ts';
import {evaluateArguments, type EvaluationContext} from '../src/basic-expressions.ts';
import {PlanError} from '../src/plan.ts';

const calc=(op:string,...args:unknown[])=>({calc:[op,...args]});
const ctx:EvaluationContext={inputs:{zero:0,no:false,empty:'',nil:null},steps:{},expressions:'extended',time:{run_created_at:1767200460000,cron_scheduled_at:1767200400000}};
const evaluate=(op:string,...args:unknown[])=>evaluateArguments(calc(op,...args),ctx,true);

test('extended expressions keep JSON values and explicit conversion semantics',()=>{
 assert.equal(evaluate('trim',' a '),'a');
 assert.equal(evaluate('replace','abc abc','abc','$&'),'$& abc');
 assert.deepEqual(evaluate('split','a,,b',','),['a','','b']);
 assert.equal(evaluate('join',['a','','b'],'|'),'a||b');
 for(const key of ['zero','no','empty'])assert.equal(evaluate('coalesce',{ref:'inputs.missing'},{ref:'inputs.nil'},{ref:'inputs.'+key},'fallback'),ctx.inputs[key]);
 assert.equal(evaluate('coalesce',null,{ref:'inputs.missing'}),null);
 assert.equal(evaluate('length','abc'),3);
 assert.equal(evaluate('length',[false,0]),2);
 assert.equal(evaluate('length',{a:null}),1);
 assert.deepEqual(evaluate('json_parse','{"a":[0,false,null]}'),{a:[0,false,null]});
 assert.equal(evaluate('json_stringify',{a:[0,false,null]}),'{"a":[0,false,null]}');
 assert.equal(evaluate('to_string',false),'false');
 assert.equal(evaluate('to_number','-1.25e2'),-125);
 assert.equal(evaluate('to_boolean','false'),false);
 for(const [op,...args] of [['trim',null],['replace','a','b',false],['join',[1],','],['length',null],['json_parse','{'],['json_parse','1e999'],['to_number',''],['to_number','0x10'],['to_number',false],['to_boolean',0],['to_string',null]] as [string,...unknown[]][])
   assert.throws(()=>evaluate(op,...args),PlanError);
 assert.throws(()=>evaluate('join',['x'.repeat(30000),'x'.repeat(30000)],''),/result_too_large/);
});

test('calendar operations use fixed instants and IANA local day boundaries',()=>{
 assert.equal(evaluate('run_time'),'2025-12-31T17:01:00Z');
 assert.equal(evaluate('cron_time'),'2025-12-31T17:00:00Z');
 assert.equal(evaluate('date',calc('cron_time'),'Asia/Shanghai'),'2026-01-01');
 assert.equal(evaluate('date_time','2025-12-31T17:00:00Z','Asia/Shanghai'),'2026-01-01T01:00:00+08:00');
 assert.equal(evaluate('date_add','2024-02-29',1,'years'),'2025-02-28');
 assert.equal(evaluate('date_add','2025-01-31',1,'months'),'2025-02-28');
 assert.equal(evaluate('date_add','2025-01-01',-1,'days'),'2024-12-31');
 assert.deepEqual(evaluate('day_bounds','2025-03-09','America/New_York'),{start:'2025-03-09T05:00:00Z',end:'2025-03-10T04:00:00Z'});
 assert.deepEqual(evaluate('day_bounds','2025-11-02','America/New_York'),{start:'2025-11-02T04:00:00Z',end:'2025-11-03T05:00:00Z'});
 assert.equal(evaluate('unix_ms','1970-01-01T00:00:01.123Z'),1123);
 assert.equal(evaluate('from_unix_ms',1123),'1970-01-01T00:00:01.123Z');
 for(const args of [['date','2025-02-29T00:00:00Z','UTC'],['date','2025-01-01T00:00:00','UTC'],['day_bounds','2025-01-01','Bad/Zone'],['day_bounds','2025-01-01','+08:00'],['date_add','2025-01-01',0.5,'days'],['from_unix_ms',1.5]] as [string,...unknown[]][])
   assert.throws(()=>evaluate(...args),PlanError);
 assert.throws(()=>evaluateArguments(calc('cron_time'),{...ctx,time:{run_created_at:1}},true),/unresolved_required_reference/);
});

test('only explicitly opted-in Plans interpret the new calculation grammar',async()=>{
 const data={nested:[calc('trim',' x '),{trim:' a '}]};
 const definition={version:1,name:'Literal',steps:[{id:'emit',uses:'result.emit',with:{data}}]};
 const old=await compilePlan(definition);
 assert.equal(old.plan.expressions,undefined);
 assert.deepEqual(evaluateArguments(old.plan.steps[0].with.data,{inputs:{},steps:{}},true),data);
 const extended=await compilePlan({...definition,expressions:'extended'});
 assert.deepEqual(evaluateArguments(extended.plan.steps[0].with.data,ctx,true),{nested:['x',{trim:' a '}]});
 for(const invalid of [calc('unknown'),calc('trim'),calc('length',{ref:'steps.missing.output'})])
   await assert.rejects(()=>compilePlan({...definition,expressions:'extended',steps:[{id:'emit',uses:'result.emit',with:{data:invalid}}]}),PlanError);
});

test('sample validation and HTTP mapping share the opt-in grammar without effects',async()=>{
 const {evaluateStepSample}=await import('../src/step-sample.ts');
 const {limitResult}=await import('../src/store.ts');
 const step={id:'call',uses:'http.request',with:{url:'https://example.org/',method:'POST',body_format:'json',body:{nested:calc('trim',' x '),date:calc('date',calc('cron_time'),'Asia/Shanghai')}}};
 const {plan}=await compilePlan({version:1,name:'Preview',expressions:'extended',steps:[step]});
 const sample=await evaluateStepSample(plan,{step_id:'call',trigger:{type:'cron'},time:ctx.time},limitResult);
 assert.equal(sample.status,'checked');
 assert.ok('request' in sample);
 assert.deepEqual(JSON.parse(sample.request.body!),{nested:'x',date:'2026-01-01'});
 assert.equal((await evaluateStepSample(plan,{step_id:'call'},limitResult)).status,'unverified');
 assert.equal((await evaluateStepSample(plan,{step_id:'call',time:ctx.time},limitResult)).status,'unverified');
 const old=await compilePlan({version:1,name:'Old HTTP',steps:[{...step,with:{...step.with,body:{nested:calc('trim',' x ')}}}]});
 const literal=await evaluateStepSample(old.plan,{step_id:'call'},limitResult);
 assert.ok('request' in literal);
 assert.deepEqual(JSON.parse(literal.request.body!),{nested:calc('trim',' x ')});
 const invalid=await compilePlan({version:1,name:'Invalid',expressions:'extended',steps:[{id:'emit',uses:'result.emit',with:{data:calc('to_number',false)}}]});
 assert.equal((await evaluateStepSample(invalid.plan,{step_id:'emit'},limitResult)).status,'failed');
});

test('Cron sample UTC date is derived from the same scheduled instant as cron_time',async()=>{
 const {evaluateStepSample}=await import('../src/step-sample.ts');
 const {limitResult}=await import('../src/store.ts');
 const {plan}=await compilePlan({version:1,name:'Cron sample consistency',expressions:'extended',steps:[
  {id:'emit',uses:'result.emit',if:{eq:[{ref:'trigger.utc_date'},'2025-12-31']},with:{data:calc('cron_time')}},
 ]});
 const time={cron_scheduled_at:Date.UTC(2025,11,31,23,59)};
 const sample=(utc_date?:string)=>evaluateStepSample(plan,{step_id:'emit',trigger:{type:'cron',...(utc_date===undefined?{}:{utc_date})},time},limitResult);
 assert.deepEqual(await sample(),{step_id:'emit',mode:'sample',status:'checked',output:'2025-12-31T23:59:00Z'});
 assert.deepEqual(await sample('2025-12-31'),await sample());
 assert.deepEqual(await sample('2026-01-01'),{step_id:'emit',mode:'sample',status:'unverified',reason:'sample_cron_date_mismatch'});
 assert.deepEqual(await evaluateStepSample(plan,{step_id:'emit',trigger:{type:'cron'},time:{cron_scheduled_at:Number.MAX_SAFE_INTEGER}},limitResult),
  {step_id:'emit',mode:'sample',status:'unverified',reason:'sample_cron_time_invalid'});
 const old=await compilePlan({version:1,name:'Old Cron sample',steps:[
  {id:'emit',uses:'result.emit',if:{eq:[{ref:'trigger.utc_date'},'2025-12-31']},with:{data:'legacy'}},
 ]});
 assert.deepEqual(await evaluateStepSample(old.plan,{step_id:'emit',trigger:{type:'cron',utc_date:'2025-12-31'}},limitResult),
  {step_id:'emit',mode:'sample',status:'checked',output:'legacy'});
});
