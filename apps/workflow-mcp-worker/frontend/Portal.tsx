import {useEffect,useRef,useState,useSyncExternalStore} from 'react';
import {Inventory} from './Inventory';
import {AdmissionDialog} from './AdmissionDialog';
import {OperationDialog} from './OperationDialog';
import {Button} from './ui/button';
import {Dialog,DialogContent,DialogDescription,DialogFooter,DialogHeader,DialogTitle} from './ui/dialog';
import type {WorkflowSummary} from './inventory';
import type {PortalController} from './portal-controller';
const workflowSearch=()=>document.querySelector<HTMLElement>('input[type=search],button[aria-label="Search workflows"]');
const workflowManage=(id:string)=>Array.from(document.querySelectorAll<HTMLElement>('[data-manage-workflow]'))
  .find(e=>e.dataset.manageWorkflow===id&&!e.matches(':disabled,[aria-disabled=true]'));

export function Portal({controller:c}:{controller:PortalController}){
  const state=useSyncExternalStore(c.subscribe,c.getSnapshot,c.getSnapshot);
  const [deleteTarget,setDeleteTarget]=useState<WorkflowSummary|null>(null);
  const cancelDelete=useRef<HTMLButtonElement>(null);
  const [deleteFocus,setDeleteFocus]=useState<string|null>(null);
  useEffect(()=>{
    if(!deleteFocus||state.busy)return;
    (workflowManage(deleteFocus)??workflowSearch())?.focus();
    setDeleteFocus(null);
  },[deleteFocus,state.busy]);
  const priorMode=useRef(state.mode);
  useEffect(()=>{
    if(state.mode){priorMode.current=state.mode;return;}
    if(state.busy||!priorMode.current)return;
    priorMode.current='';
    const id=state.admission?.workflow.workflow_id;
    const control=Array.from(document.querySelectorAll<HTMLElement>('[data-control-workflow]')).find(e=>e.dataset.controlWorkflow===id&&!e.matches(':disabled,[aria-disabled=true]'));
    (control??workflowSearch())?.focus();
  },[state.mode,state.busy,state.admission]);
  useEffect(()=>{
    const onVisibility=()=>c.visibilityChanged(document.hidden);
    document.addEventListener('visibilitychange',onVisibility);
    void c.search();
    return ()=>{document.removeEventListener('visibilitychange',onVisibility);c.dispose();};
  },[c]);
  return <>
    <Inventory snapshot={state.inventory} rows={state.rows} now={state.now} busy={state.busy} searching={state.searching} query={state.query}
      pendingWorkflowId={state.pendingWorkflowId} status={[state.status,state.mode?'':state.message].filter(Boolean).join(' · ')} inventoryUnavailable={state.inventoryUnavailable}
      onOpenSearch={c.openSearch} onCloseSearch={c.closeSearch} onQuery={c.query} onSearch={()=>void c.search()} onControl={control=>void c.select(control)} lifecycleFeedback={state.lifecycleFeedback}
      onLifecycle={(workflow,action)=>{if(action==='delete')setDeleteTarget(workflow);else void c.controlWorkflow(workflow,action);}}/>
    <AdmissionDialog admission={state.mode==='parameters'&&state.admission?{...state.admission,message:state.message}:null} busy={state.busy} capacityFull={new Set(state.inventory.active_sessions.map(s=>s.slot)).size===4}
      onClose={c.close} onField={c.field} onSubmit={inputs=>void c.submit(inputs)}/>
    <OperationDialog controller={c} state={state}/>
    <Dialog open={Boolean(deleteTarget)} onOpenChange={open=>{if(!open)setDeleteTarget(null);}}>
      {deleteTarget&&<DialogContent initialFocus={cancelDelete} finalFocus={()=>workflowManage(deleteTarget.workflow_id)??workflowSearch()} showCloseButton={false} className="max-h-[calc(100dvh-2rem)] overflow-y-auto">
        <DialogHeader>
          <DialogTitle className="break-words leading-snug">Delete {deleteTarget.name}?</DialogTitle>
          <DialogDescription>This removes the workflow from the list. Run and Version history will be retained.</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button ref={cancelDelete} variant="outline" className="min-h-11" onClick={()=>setDeleteTarget(null)}>Cancel</Button>
          <Button variant="destructive" className="min-h-11" disabled={state.busy} onClick={()=>{setDeleteTarget(null);void c.controlWorkflow(deleteTarget,'delete').finally(()=>setDeleteFocus(deleteTarget.workflow_id));}}>Delete</Button>
        </DialogFooter>
      </DialogContent>}
    </Dialog>
  </>;
}
