import {useRef} from 'react';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription} from './ui/dialog';
import {Button} from './ui/button';
import {friendlyState,sessionIdentity,runLabel} from './inventory';
import {activeRunIds} from './admission';
import type {PortalController,PortalState} from './portal-controller';
export function OperationDialog({controller:c,state:p}:{controller:PortalController;state:PortalState}){
  const title=useRef<HTMLHeadingElement>(null);
  const a=p.admission,w=a?.workflow,r=p.run;
  const state=r?.start_state==='start_unknown'?'start_unknown':r?.status||r?.recorded_outcome||'unknown';
  const sessions=r?.sessions??[],ids=w?activeRunIds(w):[];
  const records=new Map((w?.recent_runs??[]).map(record=>[record.run_id,record]));
  for(const record of w?.active_runs??[])records.set(record.run_id,{...records.get(record.run_id),...record});
  const record=r?records.get(r.run_id):undefined;
  const starting=r?.sessions&&(!sessions.length&&['queued','running','waiting','starting'].includes(state)||sessions.some(s=>['queued','starting'].includes(s.recorded_state)));
  const elapsed=starting&&record?.created_at?Math.max(0,Math.floor((p.now-record.created_at)/1000)):null;
  const known=state!=='unknown'&&state!=='start_unknown';
  const steps=(r?.steps??[]).filter(s=>!sessions.some(a=>a.step_id===s.step_id)&&known&&!['succeeded','failed','cancelled','indeterminate'].includes(state)&&['waiting','waiting_approval','running'].includes(s.status));
  return <Dialog open={p.mode==='operation'||p.mode==='loading'} onOpenChange={open=>{if(!open&&!p.busy)c.close();}}>
    {(p.mode==='operation'||p.mode==='loading')&&<DialogContent initialFocus={title} showCloseButton={!p.busy} closeButtonClassName="min-h-11 min-w-11" className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
      <DialogHeader className="min-w-0"><DialogTitle ref={title} tabIndex={-1} className="pr-10 text-xl [overflow-wrap:anywhere]">{w?.name.toUpperCase()??'Workflow'}</DialogTitle>
        <DialogDescription className="sr-only">Run and Session status</DialogDescription></DialogHeader>
      <p role="status" aria-live="polite" className="text-sm">{p.mode==='loading'?'Loading workflow…':p.message}</p>
      {w&&w.state!=='active'&&<p className="text-sm text-muted-foreground">{friendlyState(w.state)}</p>}
      {ids.some(id=>id!==p.selectedRunId)&&<section className="space-y-1">
        {ids.map(id=>{
          const record=records.get(id),held=w?.session_runs?.find(run=>run.run_id===id)?.sessions.filter(s=>s.recorded_state!=='terminated')??[];
          return <Button key={id} type="button" variant="outline" disabled={p.busy} aria-current={id===p.selectedRunId} className="min-h-11 w-full justify-between" onClick={()=>void c.selectRun(id)}>
            <span>{runLabel(record??{},p.now)}</span><span className="text-muted-foreground">{held.length===1?friendlyState(held[0]?.recorded_state):held.length>1?held.length+' Sessions':friendlyState(record?.recorded_outcome??record?.start_state)}</span>
          </Button>;
        })}
      </section>}
      {r&&<section className="space-y-3">
        {elapsed!==null?<p className="text-xs text-muted-foreground">{Math.floor(elapsed/60)}m {elapsed%60}s elapsed</p>:!r.sessions&&record&&<p className="text-xs text-muted-foreground">{runLabel(record,p.now)}</p>}
        {!sessions.length&&<p className="text-sm font-medium">{r.sessions&&['queued','running','waiting','starting'].includes(state)?'Starting…':friendlyState(state)}</p>}
        {sessions.map(s=>{
          const key=sessionIdentity(r.run_id,s),intent=c.stopIntent(s),pending=s.recorded_state!=='terminated'&&c.pendingStop(r.run_id,s);
          const fixed=Boolean(w?.is_fixed_ubuntu&&s.session_mode==='fixed'&&s.recorded_state!=='terminated');
          const exact=c.normalStopTarget(key),singleton=Boolean(w?.is_singleton_session&&c.currentSingletonTarget(r.run_id,s));
          const device=w?.ubuntu_state?.session&&sessionIdentity(r.run_id,w.ubuntu_state.session)===key?w.ubuntu_state.device:s.private_hostname?w?.session_runs?.find(run=>run.run_id===r.run_id)?.sessions.find(a=>sessionIdentity(r.run_id,a)===key)?.device:undefined;
          if(w?.is_singleton_session&&sessions.length===1&&s.recorded_state!=='terminated'&&!singleton)return <p key={key} className="text-sm text-destructive">Current Session needs verification. Refresh to check it.</p>;
          return <div key={key} className="space-y-2 rounded-xl bg-muted p-3">
            <h3 className="font-medium">{sessions.length>1?s.step_id+' · ':''}{friendlyState(pending?((intent?.state==='unknown'||c.cancellationUnknown(r.run_id,s))&&s.recorded_state!=='stopping'?'stop_unconfirmed':'stopping'):s.recorded_state)}</h3>
            {device&&device.status!=='online'&&s.recorded_state!=='terminated'&&<p className="text-sm text-destructive">Remote control {friendlyState(device.status??'unavailable')}</p>}
            {fixed&&device?.status==='online'&&device.capability_hints?.shell!=='reported_enabled'&&<p className="text-sm text-destructive">Remote shell unavailable</p>}
            {fixed?(exact?<div className="flex flex-wrap gap-2">
              {s.recorded_state==='ready'&&!pending&&<Button variant="outline" className="min-h-11" disabled={p.busy} onClick={()=>void c.stop(key)}>Stop</Button>}
              {intent&&<Button variant="outline" className="min-h-11" disabled={p.busy} onClick={()=>void c.stop(key,true)}>Check stop result</Button>}
            </div>:<p className="text-sm text-destructive">Normal Stop unavailable. Refresh to check the Session.</p>):
            known&&!pending&&['queued','starting','ready','uncertain'].includes(s.recorded_state)&&<Button variant="outline" className="min-h-11" disabled={p.busy} onClick={()=>void c.cancel(r.run_id,s.step_id,singleton&&s.recorded_state==='ready'?key:undefined)}>{s.recorded_state==='ready'?'Stop':s.recorded_state==='uncertain'?'Request cancellation':'Cancel'}</Button>}
          </div>;
        })}
        {typeof r.task_report?.result?.summary==='string'&&r.task_report.result.summary.trim()&&<p className="whitespace-pre-wrap break-words text-sm">{r.task_report.result.summary}</p>}
        {(r.steps??[]).filter(s=>s.error_code).map(s=><p key={s.step_id} className="text-sm text-destructive">{friendlyState(s.error_code)}</p>)}
        {steps.length>0&&<details key={r.run_id}><summary className="cursor-pointer text-sm">Steps ({steps.length})</summary><div className="mt-2 space-y-2">
          {steps.map(s=><div key={s.step_id} className="flex items-center justify-between gap-2">
            <div className="min-w-0 text-sm"><div className="break-words">{s.step_id.replaceAll('_',' ')}</div><div className="text-muted-foreground">{friendlyState(s.status)}</div></div>
            <Button variant="outline" disabled={p.busy} className="min-h-11" onClick={()=>void c.cancel(r.run_id,s.step_id)}>Cancel</Button>
          </div>)}
        </div></details>}
        {r.error_code?<p className="text-sm text-destructive">{friendlyState(r.error_code)}</p>:r.sessions&&['failed','indeterminate'].includes(state)&&<p className="text-sm text-destructive">{sessions.some(s=>s.recorded_state==='ready')?'A workflow step did not complete.':state==='indeterminate'?'Run outcome is unknown. Refresh to check the original Run.':'Run failed.'}</p>}
      </section>}
      <div className="flex flex-wrap justify-center gap-2">
        {(w||p.selectedRunId)&&<Button variant="outline" disabled={p.busy} className="min-h-11" onClick={()=>void c.check()}>Check</Button>}
        {c.canRetryOriginal()&&<Button variant="outline" disabled={p.busy} className="min-h-11" onClick={()=>void c.retryOriginal()}>Retry original Run</Button>}
        {c.canRunAnother()&&<Button variant="outline" disabled={p.busy} className="min-h-11" onClick={c.runAnother}>Run another</Button>}
      </div>
    </DialogContent>}
  </Dialog>;
}
