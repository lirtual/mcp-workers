import {PlanError} from './plan.ts';

// Only opt-in Plans interpret a single-key {calc: [operation, ...operands]}.
// The compiler and evaluator use the same arity and operation vocabulary.
const arity={
 trim:[1,1],replace:[3,3],split:[2,2],join:[2,2],coalesce:[1,100],
 length:[1,1],json_parse:[1,1],json_stringify:[1,1],to_string:[1,1],
 to_number:[1,1],to_boolean:[1,1],run_time:[0,0],cron_time:[0,0],
 date:[2,2],date_time:[2,2],date_add:[3,3],day_bounds:[2,2],
 unix_ms:[1,1],from_unix_ms:[1,1],
} as const;
type Operation=keyof typeof arity;
export function calcOperands(value:unknown,path='/'):{op:Operation;args:unknown[]}{
 if(!Array.isArray(value)||typeof value[0]!=='string'||!Object.hasOwn(arity,value[0]))
  throw new PlanError('invalid_operator',path);
 const op=value[0] as Operation, args=value.slice(1);
 const [min,max]=arity[op];
 if(args.length<min||args.length>max)throw new PlanError('invalid_operator',path);
 return {op,args};
}
export type CalculationTime={run_created_at?:number;cron_scheduled_at?:number};
const bad=():never=>{throw new PlanError('invalid_calc_operand');};
const text=(v:unknown):string=>typeof v==='string'?v:bad();
const number=(v:unknown):number=>typeof v==='number'&&Number.isFinite(v)?v:bad();
const integer=(v:unknown):number=>Number.isSafeInteger(v)?v as number:bad();
// Use the existing Step result ceiling for operations capable of expanding
// intermediate data. Check join size before allocating its result.
const MAX_BYTES=48*1024;
function boundedString(s:string):string{
 if(s.length>MAX_BYTES||new TextEncoder().encode(s).byteLength>MAX_BYTES)
  throw new PlanError('result_too_large');
 return s;
}
function jsonString(v:unknown):string{
 let result:string|undefined;
 try{result=JSON.stringify(v,(_key,value)=>{
  if(value===undefined||typeof value==='number'&&!Number.isFinite(value))return bad();
  return value;
 });}catch(error){if(error instanceof PlanError)throw error;return bad();}
 if(result===undefined)return bad();
 return boundedString(result);
}
function date(v:unknown):Temporal.PlainDate{
 const s=text(v);
 if(!/^\d{4}-\d{2}-\d{2}$/.test(s))return bad();
 return Temporal.PlainDate.from(s);
}
function instant(v:unknown):Temporal.Instant{
 const s=text(v);
 if(!/^\d{4}-\d{2}-\d{2}T.*(?:Z|[+-]\d{2}:\d{2})$/i.test(s))return bad();
 return Temporal.Instant.from(s);
}
function zone(v:unknown):string{
 const s=text(v);
 // An offset is not a named time zone. Temporal validates the actual IANA ID.
 if(!/^[A-Za-z][A-Za-z0-9_+/-]*$/.test(s))return bad();
 return s;
}
function timeOperation(op:Operation,args:unknown[],time:CalculationTime):unknown{
 try{
  switch(op){
   case 'run_time':case 'cron_time':{
    const ms=op==='run_time'?time.run_created_at:time.cron_scheduled_at;
    if(ms===undefined)throw new PlanError('unresolved_required_reference');
    return Temporal.Instant.fromEpochMilliseconds(integer(ms)).toString();
   }
   case 'date':return instant(args[0]).toZonedDateTimeISO(zone(args[1])).toPlainDate().toString();
   case 'date_time':return instant(args[0]).toZonedDateTimeISO(zone(args[1])).toString({timeZoneName:'never'});
   case 'date_add':{
    const d=date(args[0]),amount=integer(args[1]),unit=args[2];
    if(unit!=='days'&&unit!=='months'&&unit!=='years')return bad();
    return d.add({[unit]:amount},{overflow:'constrain'}).toString();
   }
   case 'day_bounds':{
    const d=date(args[0]),z=zone(args[1]);
    return {start:d.toZonedDateTime(z).toInstant().toString(),
     end:d.add({days:1}).toZonedDateTime(z).toInstant().toString()};
   }
   case 'unix_ms':return instant(args[0]).epochMilliseconds;
   case 'from_unix_ms':return Temporal.Instant.fromEpochMilliseconds(integer(args[0])).toString();
   default:return bad();
  }
 }catch(error){
  if(error instanceof PlanError)throw error;
  if(error instanceof RangeError||error instanceof TypeError)throw new PlanError('invalid_date_time');
  throw error;
 }
}
export function calculate(value:unknown,evaluate:(v:unknown,allowMissing?:boolean)=>unknown,time:CalculationTime):unknown{
 const {op,args}=calcOperands(value);
 if(op==='coalesce'){
  for(const arg of args){const v=evaluate(arg,true);if(v!==null&&v!==undefined)return v;}
  return null;
 }
 const v=args.map(arg=>evaluate(arg));
 switch(op){
  case 'trim':return text(v[0]).trim();
  case 'replace':{
   const replacement=text(v[2]);
   return boundedString(text(v[0]).replace(text(v[1]),()=>replacement));
  }
  case 'split':{
   const result=text(v[0]).split(text(v[1]));
   jsonString(result);return result;
  }
  case 'join':{
   if(!Array.isArray(v[0])||!v[0].every(item=>typeof item==='string'))return bad();
   const sep=text(v[1]),parts=v[0] as string[];
   if(parts.reduce((n,s)=>n+s.length,0)+Math.max(0,parts.length-1)*sep.length>MAX_BYTES)
    throw new PlanError('result_too_large');
   return boundedString(parts.join(sep));
  }
  case 'length':{
   const x=v[0];
   if(typeof x==='string'||Array.isArray(x))return x.length;
   if(x&&typeof x==='object')return Object.keys(x).length;
   return bad();
  }
  case 'json_parse':{
   try{return JSON.parse(text(v[0]),(_key,x)=>typeof x==='number'&&!Number.isFinite(x)?bad():x);}
   catch(error){if(error instanceof PlanError)throw error;throw new PlanError('invalid_json');}
  }
  case 'json_stringify':return jsonString(v[0]);
  case 'to_string':
   if(typeof v[0]==='string'||typeof v[0]==='boolean')return String(v[0]);
   return String(number(v[0]));
  case 'to_number':
   if(typeof v[0]==='number')return number(v[0]);
   if(typeof v[0]!=='string'||!/^[-+]?(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][-+]?\d+)?$/.test(v[0]))return bad();
   return number(Number(v[0]));
  case 'to_boolean':
   if(v[0]===true||v[0]==='true')return true;
   if(v[0]===false||v[0]==='false')return false;
   return bad();
  default:return timeOperation(op,v,time);
 }
}
