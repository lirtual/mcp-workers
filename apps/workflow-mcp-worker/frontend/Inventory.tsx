import {Clock,GitBranch,Link2,Mail,Play,Search,X,LoaderCircle,CircleHelp} from 'lucide-react';
import {Button} from './ui/button';
import {Input} from './ui/input';
import {Switch} from './ui/switch';
import {localCronDisplay,slotTone,type InventorySnapshot,type InventoryRow,type WorkflowControl,type WorkflowSummary} from './inventory';
const triggers={cron:{Icon:Clock,label:'Cron trigger'},webhook:{Icon:Link2,label:'Webhook trigger'},github_event:{Icon:GitBranch,label:'GitHub event trigger'},email:{Icon:Mail,label:'Email trigger'}};
const tones={empty:'bg-border',unknown:'bg-input',green:'bg-[#22a65b]',yellow:'bg-[#dba719]',red:'bg-[#e34c4c]'};
function TriggerMarkers({workflow,now}:{workflow:WorkflowSummary;now:number}){
  return <span className="inline-flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
    {Object.entries(triggers).filter(([key])=>workflow.trigger_types?.includes(key)).map(([key,{Icon,label}])=>{
      const paused=workflow.state==='paused';
      const next=key==='cron'&&!paused&&typeof workflow.next_cron_at==='number'&&Number.isSafeInteger(workflow.next_cron_at)?localCronDisplay(workflow.next_cron_at,now):null;
      const title=key==='cron'?(paused?label+'. Paused':next?label+'. '+next.title:label+'. Next time unavailable'):label;
      return <span key={key} data-trigger-type={key} className="inline-flex items-center gap-1 whitespace-nowrap" role="img" aria-label={title} title={title}>
        <Icon size={15} aria-hidden="true"/>{next&&<span aria-hidden="true">{next.text}</span>}
      </span>;
    })}
  </span>;
}
interface Props{
  snapshot:InventorySnapshot;
  rows:InventoryRow[];
  now:number;
  busy:boolean;
  searching:boolean;
  query:string;
  status:string;
  inventoryUnavailable:boolean;
  onOpenSearch:()=>void;
  onCloseSearch:()=>void;
  onQuery:(query:string)=>void;
  onSearch:()=>void;
  onControl:(control:WorkflowControl)=>void;
}
export function Inventory(p:Props){
  return <section className="mx-auto w-full max-w-4xl space-y-4 px-4 py-6">
    <div role="img" aria-label={p.snapshot.active_sessions.length+' of 4 Session slots occupied'} className="grid grid-cols-4 gap-1.5" id="session-slots">
      {[1,2,3,4].map(slot=>{
        const holder=p.snapshot.active_sessions.find(s=>s.slot===slot);
        const tone=slotTone(holder,p.now);
        return <span key={slot} aria-hidden="true" data-occupied={Boolean(holder)} data-tone={tone} className={'h-2 rounded-full '+tones[tone]}/>;
      })}
    </div>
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
    <div className="space-y-2" id="workflow-list">
      {p.rows.map(row=>{
        const w=row.workflow;
        const activate=()=>p.onControl(row.control);
        const disabled=p.busy||row.unavailable;
        return <div key={w.workflow_id} className="flex min-w-0 items-center justify-between gap-3 rounded-xl border border-border bg-background px-3 py-2">
          <div className="min-w-0 flex-1 space-y-1">
            <div data-workflow-id={w.workflow_id} title={w.name.toUpperCase()} className="break-words font-medium [overflow-wrap:anywhere]">{w.name.toUpperCase()}</div>
            <div className="flex flex-wrap items-center gap-2">
              <TriggerMarkers workflow={w} now={p.now}/>
              {row.sessions.filter(s=>Number.isSafeInteger(s.slot)).sort((a,b)=>a.slot-b.slot).map(s=>
                <span key={s.slot} data-slot={s.slot} data-tone={slotTone(s,p.now)} title={'Session slot '+s.slot} aria-label={'Session slot '+s.slot} className={'size-2 rounded-full '+tones[slotTone(s,p.now)]}/>)}
              {(row.activity||row.admission)&&<span className="text-xs text-muted-foreground">{[row.activity,row.admission].filter(Boolean).join(' · ')}</span>}
            </div>
          </div>
          {w.is_singleton_session&&row.control.mode!=='operation'?
            <Switch checked={row.on} disabled={disabled} aria-label={row.label} onCheckedChange={activate} className="mr-2 after:-inset-y-4 data-checked:bg-[#269a60]" />:
            <Button type="button" variant={row.control.mode==='operation'?'outline':'default'} size="icon" className="min-h-11 min-w-11" disabled={disabled} aria-label={row.label} title={row.label}
              data-mode={row.control.mode} data-pending={row.pending} data-unknown={row.unknown} onClick={activate}>
              {row.control.mode==='operation'?(row.pending?<LoaderCircle className="motion-safe:animate-spin"/>:<CircleHelp/>):<Play fill="currentColor"/>}
            </Button>}
        </div>;
      })}
    </div>
    {!p.rows.length&&!p.busy&&!p.inventoryUnavailable&&<p className="text-sm text-muted-foreground">No workflows found.</p>}
    {p.snapshot.truncated&&<p className="text-xs text-muted-foreground">Showing the latest 100; search spans all workflows.</p>}
  </section>;
}
