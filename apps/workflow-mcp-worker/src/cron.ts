/** A deliberately small, explicit subset of five-field UTC Cron.
 * No names, Quartz extensions, timezone/DST interpretation or catch-up.
 * Reject unsupported syntax at Draft validation rather than guessing.
 */
const BOUNDS = [[0,59],[0,23],[1,31],[1,12],[0,7]] as const;
export type CronTrigger = { type:'cron'; id?:string; schedule:string };

type CronField = {wildcard:boolean; values:Set<number>};
function parseField(source:string,min:number,max:number):CronField {
  if(!source||source.length>80)throw Error('invalid_cron_schedule');
  const values=new Set<number>();
  const parts=source.split(',');
  if(parts.length>16)throw Error('invalid_cron_schedule');
  for(const part of parts){
    const fields=part.split('/');
    if(fields.length>2||!fields[0])throw Error('invalid_cron_schedule');
    const [base,stepSource]=fields;
    if(stepSource!==undefined && (!/^[1-9][0-9]*$/.test(stepSource)||Number(stepSource)>max-min+1))
      throw Error('invalid_cron_schedule');
    const step=stepSource===undefined?1:Number(stepSource);
    let start:number,end:number;
    if(base==='*'){start=min;end=max;}
    else if(/^\d+$/.test(base)){start=Number(base);end=start;if(stepSource!==undefined)throw Error('invalid_cron_schedule');}
    else {
      const range=/^(\d+)-(\d+)$/.exec(base);
      if(!range)throw Error('invalid_cron_schedule');
      start=Number(range[1]);end=Number(range[2]);
    }
    if(start<min||end>max||start>end)throw Error('invalid_cron_schedule');
    for(let number=start;number<=end;number+=step)values.add(number);
  }
  // Both 0 and 7 represent Sunday.
  if(max===7 && values.has(7))values.add(0);
  return {wildcard:source==='*',values};
}
export function parseUtcCron(schedule:unknown):readonly CronField[]{
  if(typeof schedule!=='string'||schedule.length>160||schedule.trim()!==schedule)
    throw Error('invalid_cron_schedule');
  const parts=schedule.split(/\s+/);
  if(parts.length!==5)throw Error('invalid_cron_schedule');
  return parts.map((part,i)=>parseField(part,BOUNDS[i][0],BOUNDS[i][1]));
}
export function cronMatchesUtc(schedule:string,scheduledTime:number):boolean {
  if(!Number.isSafeInteger(scheduledTime)||scheduledTime<0)throw Error('invalid_scheduled_time');
  const fields=parseUtcCron(schedule);
  const date=new Date(Math.floor(scheduledTime/60000)*60000);
  if(!Number.isFinite(date.getTime()))throw Error('invalid_scheduled_time');
  const [minute,hour,day,month,weekday]=fields;
  if(!minute.values.has(date.getUTCMinutes()) || !hour.values.has(date.getUTCHours()) ||
     !month.values.has(date.getUTCMonth()+1))return false;
  const dom=day.values.has(date.getUTCDate()), dow=weekday.values.has(date.getUTCDay());
  // Conventional Cron semantics: when both day fields are restricted, either matches.
  return day.wildcard ? dow : weekday.wildcard ? dom : dom||dow;
}

/** A positive Cron-origin receipt, derived from the reserved admission key.
 * The caller must verify that the pinned Plan contains a Cron trigger.
 * Non-Cron and malformed keys do not establish scheduled provenance.
 */
const CRON_ADMISSION_KEY=/^cron-(?:([A-Za-z][A-Za-z0-9_-]{0,63})-)?([0-9a-z]+)$/;
export function cronScheduledAt(key:string|null,createdAt:number):number|null {
  if(typeof key!=='string')return null;
  const match=CRON_ADMISSION_KEY.exec(key);
  if(!match)return null;
  const encoded=match[2];
  const minute=Number.parseInt(encoded,36),scheduledAt=minute*60000;
  if(!Number.isSafeInteger(scheduledAt)||scheduledAt<0||minute.toString(36)!==encoded||
     !Number.isFinite(new Date(scheduledAt).getTime())||scheduledAt>createdAt)return null;
  return scheduledAt;
}

/** Only the server-owned admission key and pinned Cron establish provenance.
 * Child/webhook/event admissions must not impersonate a manual start. */
export function admittedTriggerType(
  triggers:readonly {type:string;id?:string;schedule?:string}[]|undefined,
  key:string|null,createdAt:number,parentRunId:string|null,
):'cron'|'manual'|'other'|'email'{
  if(parentRunId!==null)return 'other';
  if(key?.startsWith('email-'))return triggers?.some(t=>t.type==='email')&&/^email-[a-f0-9]{64}$/.test(key)?'email':'other';
  const sourceId=typeof key==='string'?CRON_ADMISSION_KEY.exec(key)?.[1]:undefined;
  const cron=triggers?.find(t=>t.type==='cron'&&t.id===sourceId);
  const scheduled=cronScheduledAt(key,createdAt);
  if(cron?.schedule&&scheduled!==null&&cronMatchesUtc(cron.schedule,scheduled))return 'cron';
  if(key?.startsWith('cron-')||key?.startsWith('webhook-')||key?.startsWith('github-event-'))return 'other';
  return 'manual';
}
