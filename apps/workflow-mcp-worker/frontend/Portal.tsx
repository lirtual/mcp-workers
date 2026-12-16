import {useEffect,useRef,useSyncExternalStore} from 'react';
import {Inventory} from './Inventory';
import {AdmissionDialog} from './AdmissionDialog';
import {OperationDialog} from './OperationDialog';
import type {PortalController} from './portal-controller';
export function Portal({controller:c}:{controller:PortalController}){
  const state=useSyncExternalStore(c.subscribe,c.getSnapshot,c.getSnapshot);
  const priorMode=useRef(state.mode);
  useEffect(()=>{
    if(state.mode){priorMode.current=state.mode;return;}
    if(state.busy||!priorMode.current)return;
    priorMode.current='';
    const id=state.admission?.workflow.workflow_id;
    const control=Array.from(document.querySelectorAll<HTMLElement>('[data-control-workflow]')).find(e=>e.dataset.controlWorkflow===id&&!e.matches(':disabled,[aria-disabled=true]'));
    (control??document.querySelector<HTMLElement>('input[type=search],button[aria-label="Search workflows"]'))?.focus();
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
      onOpenSearch={c.openSearch} onCloseSearch={c.closeSearch} onQuery={c.query} onSearch={()=>void c.search()} onControl={control=>void c.select(control)}/>
    <AdmissionDialog admission={state.mode==='parameters'&&state.admission?{...state.admission,message:state.message}:null} busy={state.busy} capacityFull={new Set(state.inventory.active_sessions.map(s=>s.slot)).size===4}
      onClose={c.close} onField={c.field} onSubmit={inputs=>void c.submit(inputs)}/>
    <OperationDialog controller={c} state={state}/>
  </>;
}
