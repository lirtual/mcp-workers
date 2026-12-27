import {useEffect,useRef} from 'react';
import {Dialog,DialogContent,DialogHeader,DialogTitle,DialogDescription} from './ui/dialog';
import {RunParameters} from './RunParameters';
import type {Admission} from './admission';
import type {RunInputs} from './run-form';
export function AdmissionDialog({admission,busy,capacityFull,onClose,onField,onSubmit}:{
  admission:Admission|null;busy:boolean;capacityFull:boolean;
  onClose:()=>void;onField:(key:string,text:string)=>void;onSubmit:(inputs:RunInputs)=>void;
}){
  const title=useRef<HTMLHeadingElement>(null);
  useEffect(()=>{
    if(admission?.invalidField&&!busy)document.getElementById('input-'+admission.invalidField)?.focus();
  },[admission?.invalidField,busy]);
  return <Dialog open={admission!==null} onOpenChange={open=>{if(!open&&!busy)onClose();}}>
    {admission&&<DialogContent initialFocus={title} showCloseButton={!busy} closeButtonClassName="min-h-11 min-w-11" className="max-h-[calc(100dvh-2rem)] overflow-y-auto sm:max-w-lg">
      <DialogHeader className="min-w-0"><DialogTitle ref={title} tabIndex={-1} className="pr-10 text-xl [overflow-wrap:anywhere]">{admission.workflow.name}</DialogTitle>
        <DialogDescription className="sr-only">Workflow parameters</DialogDescription></DialogHeader>
      {admission.message&&<p role="status" aria-live="polite" className="text-sm">{admission.message}</p>}
      {!admission.workflow.published_version_id?<p role="status" className="text-sm text-destructive">This workflow is not published and cannot be run here.</p>:admission.workflow.manual_admission_allowed!==true?<p role="status" className="text-sm text-muted-foreground">This Published Version does not allow manual runs.</p>:<>
        {capacityFull&&admission.admissible&&admission.workflow.is_singleton_session&&<p className="text-sm text-destructive">All session slots occupied.</p>}
        <RunParameters form={admission.form} values={admission.values} locked={admission.locked} busy={busy} admissible={admission.admissible}
          singleton={Boolean(admission.workflow.is_singleton_session)} invalidField={admission.invalidField} onField={onField} onSubmit={onSubmit}/>
      </>}
    </DialogContent>}
  </Dialog>;
}
