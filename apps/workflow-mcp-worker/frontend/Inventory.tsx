import {Popover} from '@base-ui/react/popover';
import {Clock,GitBranch,Link2,Mail,Play,Search,X,LoaderCircle,CircleHelp} from 'lucide-react';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Switch} from './ui/switch';
import {WorkflowLifecycleMenu} from './WorkflowLifecycleMenu';
import {localCronDisplay,slotPresentation,type InventorySnapshot,type InventoryRow,type WorkflowControl,type WorkflowSummary,type WorkflowLifecycleAction} from './inventory';
const triggers={cron:{Icon:Clock,label:'Cron trigger'},webhook:{Icon:Link2,label:'Webhook trigger'},github_event:{Icon:GitBranch,label:'GitHub event trigger'},email:{Icon:Mail,label:'Email trigger'}};
const tones={empty:'bg-muted-foreground/30',unknown:'bg-neutral-500',green:'bg-[#22a65b]',yellow:'bg-[#dba719]',red:'bg-[#e34c4c]'};
function TriggerMarkers({workflow,compact}:{workflow:WorkflowSummary;compact:boolean}){
  return <span className={'inline-flex shrink-0 items-center gap-1.5 text-xs text-muted-foreground'+(compact?' max-[399px]:min-w-0 max-[399px]:shrink max-[399px]:gap-1':'')}>
    {Object.entries(triggers).filter(([key])=>workflow.trigger_types?.includes(key)).map(([key,{Icon,label}])=>{
      const paused=workflow.state==='paused';
      const next=key==='cron'&&!paused&&typeof workflow.next_cron_at==='number'&&Number.isSafeInteger(workflow.next_cron_at)?localCronDisplay(workflow.next_cron_at):null;
      if(key==='cron'){
        const detail=paused?'Paused':next??'Next time unavailable';
        return <Popover.Root key={key}>
          <Popover.Trigger type="button" openOnHover aria-label={label+'. '+detail} data-trigger-type={key}
            className="inline-flex size-6 shrink-0 items-center justify-center rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-ring">
            <Icon size={15} className={compact?'shrink-0 max-[399px]:size-3':undefined} aria-hidden="true"/>
          </Popover.Trigger>
          <Popover.Portal><Popover.Positioner sideOffset={4} collisionPadding={8} className="z-40">
            <Popover.Popup initialFocus={false} className="max-w-[calc(100vw-16px)] rounded-lg bg-popover px-3 py-2 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
              <Popover.Title className="font-medium">{label}</Popover.Title>
              <Popover.Description>{detail}</Popover.Description>
            </Popover.Popup>
          </Popover.Positioner></Popover.Portal>
        </Popover.Root>;
      }
      return <span key={key} data-trigger-type={key} className="inline-flex shrink-0 items-center whitespace-nowrap" role="img" aria-label={label} title={label}>
        <Icon size={15} className={compact?'shrink-0 max-[399px]:size-3':undefined} aria-hidden="true"/>
      </span>;
    })}
  </span>;
}
interface Props{
  snapshot:InventorySnapshot;
  rows:InventoryRow[];
  now:number;
  busy:boolean;
  pendingWorkflowId?:string;
  searching:boolean;
  query:string;
  status:string;
  inventoryUnavailable:boolean;
  onOpenSearch:()=>void;
  onCloseSearch:()=>void;
  onQuery:(query:string)=>void;
  onSearch:()=>void;
  onControl:(control:WorkflowControl)=>void;
  lifecycleFeedback:Record<string,string>;
  onLifecycle:(workflow:WorkflowSummary,action:WorkflowLifecycleAction)=>void;
}
export function Inventory(p:Props){
  const sessions=p.rows.filter(row=>row.workflow.is_singleton_session===true);
  const tasks=p.rows.filter(row=>row.workflow.is_singleton_session!==true);
  const renderRows=(rows:InventoryRow[])=><div className="grid gap-2 xl:grid-cols-2">
      {rows.map(row=>{
        const w=row.workflow;
        const activate=()=>p.onControl(row.control);
        const disabled=p.busy||row.unavailable||(w.state==='paused'&&row.control.mode==='start');
        const submitting=p.pendingWorkflowId===w.workflow_id;
        const paused=w.state==='paused';
        const compact=paused||(w.trigger_types?.length??0)+row.sessions.length>=3;
        return <div key={w.workflow_id} className="min-w-0"><div className="workflow-row flex h-14 min-w-0 items-center justify-between gap-2 rounded-xl border border-border bg-background px-3">
          <div data-workflow-id={w.workflow_id} className={'flex min-w-0 flex-1 items-center gap-1.5'+(compact?' max-[399px]:grid max-[399px]:grid-cols-[minmax(0,1fr)_auto] max-[399px]:content-center max-[399px]:gap-x-1.5 max-[399px]:gap-y-0':'')}>
            <span title={w.name} className="row-title min-w-0 flex-1 truncate font-medium">{w.name}</span>
            {paused&&<span data-workflow-state="paused" className="inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground"><span aria-hidden="true" className="size-2 rounded-full bg-neutral-500"/>Paused</span>}
            <div className={'contents'+(compact?' max-[399px]:col-span-2 max-[399px]:flex max-[399px]:items-center max-[399px]:gap-1':'')}>
            <TriggerMarkers workflow={w} compact={compact}/>
            {row.sessions.filter(s=>Number.isSafeInteger(s.slot)).sort((a,b)=>a.slot-b.slot).map(s=>{
              const {tone,status}=slotPresentation(s,p.now,p.inventoryUnavailable);
              const label='Session slot '+s.slot+': '+status;
              return <span key={s.slot} role="img" data-session-slot={s.slot} data-tone={tone}
                title={label} aria-label={label} className={'session-slot size-2 shrink-0 rounded-full '+tones[tone]}/>;
            })}
            </div>
          </div>
          <div className="flex h-11 w-[46px] shrink-0 items-center justify-center">
          {row.controlVisible&&(w.is_singleton_session&&row.control.mode!=='operation'&&!submitting?
            <Switch checked={row.on} disabled={disabled} data-control-workflow={w.workflow_id} aria-label={row.label} title={row.label} onCheckedChange={activate} className="after:-inset-x-2 after:-inset-y-4 data-checked:bg-[#269a60]" />:
            <Button type="button" variant="ghost" size="icon" className="h-11 w-[46px] hover:bg-transparent dark:hover:bg-transparent" disabled={disabled} aria-label={row.label} title={row.label}
              data-control-workflow={w.workflow_id} data-mode={row.control.mode} data-pending={submitting||row.pending} data-unknown={!submitting&&row.unknown} onClick={activate}>
              <span className="inline-flex size-8 items-center justify-center rounded-lg border border-border bg-background transition-colors group-hover/button:bg-muted">
                {submitting||row.pending?<LoaderCircle className="motion-safe:animate-spin"/>:row.control.mode==='operation'?<CircleHelp/>:<Play fill="currentColor"/>}
              </span>
            </Button>)}
          </div>
          <WorkflowLifecycleMenu workflow={w} disabled={p.busy||p.inventoryUnavailable} onAction={action=>p.onLifecycle(w,action)}/>
        </div>
        {p.lifecycleFeedback[w.workflow_id]&&<p role="status" data-workflow-control-status={w.workflow_id} className="mt-1 break-words px-3 text-xs text-destructive">{p.lifecycleFeedback[w.workflow_id]}</p>}
        </div>;
      })}
    </div>;
  return <section className="mx-auto w-full max-w-4xl space-y-4 xl:max-w-6xl px-4 py-6">
    <header className="flex min-h-11 items-center justify-between gap-2">
      {p.searching?<form className="flex min-w-0 flex-1 items-center gap-2" onSubmit={event=>{event.preventDefault();p.onSearch();}}>
        <Input type="search" autoFocus aria-label="Search workflows" placeholder="Search name or ID" value={p.query} className="min-h-11" onChange={event=>p.onQuery(event.target.value)}/>
        <Button type="button" variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label="Close search" onClick={p.onCloseSearch}><X/></Button>
      </form>:<>
        <h1 className="text-2xl font-semibold tracking-tight">Workflows</h1>
        <Button type="button" variant="ghost" size="icon" className="min-h-11 min-w-11" aria-label="Search workflows" disabled={p.busy} onClick={p.onOpenSearch}><Search/></Button>
      </>}
    </header>
    {p.status&&<p role="status" className="text-sm text-muted-foreground">{p.status}</p>}
    {p.inventoryUnavailable&&<Button type="button" variant="outline" disabled={p.busy} onClick={p.onSearch}>Retry</Button>}
    <div id="workflow-list" className="space-y-4">
      {sessions.length>0&&<section id="workflow-sessions" aria-labelledby="workflow-sessions-heading" className="space-y-2">
        <h2 id="workflow-sessions-heading" className="text-sm font-medium text-muted-foreground">Sessions</h2>
        <ul role="list" aria-label="Session slots" className="grid list-none grid-cols-4 gap-1.5 p-0" id="session-slots">
          {[1,2,3,4].map(slot=>{
            const holder=p.snapshot.active_sessions.find(s=>s.slot===slot);
            const {tone,status}=slotPresentation(holder,p.now,p.inventoryUnavailable);
            const label='Session slot '+slot+': '+status;
            return <li key={slot} title={label} data-occupied={Boolean(holder)} data-tone={tone} className={'session-slot h-2 rounded-full '+tones[tone]}>
              <span className="sr-only">{label}</span>
            </li>;
          })}
        </ul>
        {renderRows(sessions)}
      </section>}
      {tasks.length>0&&<section id="workflow-tasks" aria-labelledby="workflow-tasks-heading" className="space-y-2">
        <h2 id="workflow-tasks-heading" className="text-sm font-medium text-muted-foreground">Tasks</h2>
        {renderRows(tasks)}
      </section>}
    </div>
    {!p.rows.length&&!p.busy&&!p.inventoryUnavailable&&<p className="text-sm text-muted-foreground">No workflows found.</p>}
    {p.snapshot.truncated&&<p className="text-xs text-muted-foreground">Showing the latest 100; search spans all workflows.</p>}
  </section>;
}
