import {OwnerApiError,type OwnerCall} from './owner-api.ts';
import {workflowLifecycleActions,type WorkflowLifecycleAction,type WorkflowSummary,projectInventory,sessionIdentity,friendlyState,type InventorySnapshot,type InventoryRow,type WorkflowControl} from './inventory.ts';
import {activeRunIds,heldSession,entryMode,readAdmission,submitAdmission,type Admission,type WorkflowDetails} from './admission.ts';
import {confirmRunStatus,needsRunRecovery,storedRunIntent,type IntentStorage} from './run-intent.ts';
import {executeStop,storedStopIntent,stopTarget,stopKey,type SessionAttempt} from './stop-intent.ts';
import {initialValues,type RunInputs} from './run-form.ts';

export interface RunStatus {
  run_id:string;status?:string;start_state?:string;recorded_outcome?:string;error_code?:string;has_business_result?:boolean;
  sessions?:SessionAttempt[];
  steps?:Array<{step_id:string;status:string;error_code?:string}>;
  task_report?:{result?:{summary?:string}};
}
interface Watch{until:number;finished?:boolean;failed?:boolean;unknown?:boolean}
export interface PortalState {
  inventory:InventorySnapshot;rows:InventoryRow[];now:number;busy:boolean;searching:boolean;query:string;
  inventoryUnavailable:boolean;status:string;message:string;admission:Admission|null;pendingWorkflowId?:string;
  lifecycleFeedback:Record<string,string>;
  mode:''|'loading'|'parameters'|'operation';run:RunStatus|null;selectedRunId:string;
}
const empty=():InventorySnapshot=>({workflows:[],active_runs:[],active_sessions:[]});
const terminal=(state?:string)=>['succeeded','failed','cancelled','indeterminate'].includes(state??'');
const active=(state?:string)=>['queued','running','waiting','starting','start_unknown'].includes(state??'');
const lifecycleErrors:Record<string,string>={
  revision_conflict:'Workflow changed. Review the current workflow before trying again.',
  poll_trigger_retired:'Replace the retired Poll trigger and republish before resuming.',
  weixin_action_retired:'Replace the retired Weixin action and republish before resuming.',
  http_plan_requires_republish:'Republish this Workflow to update its HTTP steps before resuming.',
  tagged_plan_admission_retired:'Replace the retired tagged GitHub Action and republish before resuming.',
  published_plan_invalid:'Review the published Workflow Plan and republish a valid version before resuming.',
  workflow_not_paused:'Pause this workflow before deleting it.',
  workflow_has_unsettled_runs:'This workflow still has unfinished Runs.',
  workflow_has_active_sessions:'This workflow still has active Sessions.',
  workflow_referenced_by_parent:'Another published Workflow still references this workflow.',
  workflow_delete_conflict:'Workflow changed while Delete was requested. Review it before trying again.',
};
const lifecycleFailure=(code:string)=>(Object.hasOwn(lifecycleErrors,code)?lifecycleErrors[code]:undefined)??'The workflow action was rejected. Check the current workflow.';
const messageOf=(e:unknown)=>e instanceof Error?e.message:String(e);

/** Owner API interactions, independent of React rendering. */
export class PortalController {
  private state:PortalState={inventory:empty(),rows:[],now:Date.now(),busy:false,searching:false,query:'',inventoryUnavailable:false,status:'Loading workflows…',lifecycleFeedback:{},message:'',admission:null,mode:'',run:null,selectedRunId:''};
  private listeners=new Set<()=>void>();
  private inventorySequence=0;
  private selectionSequence=0;
  private selectedWorkflowId='';
  private searchTimer:ReturnType<typeof setTimeout>|undefined;
  private readingInventory=false;
  private watches=new Map<string,Watch>();
  private pendingStops=new Map<string,string>();
  private stopFeedbackKey='';
  private liveRead=false;
  private liveTimer:ReturnType<typeof setTimeout>|undefined;
  private clockTimer:ReturnType<typeof setTimeout>|undefined;
  private disposed=false;
  private hidden=false;
  private call:OwnerCall;
  private storage:IntentStorage;
  constructor(call:OwnerCall,storage:IntentStorage){this.call=call;this.storage=storage;}
  getSnapshot=()=>this.state;
  subscribe=(listener:()=>void)=>{this.listeners.add(listener);return ()=>{this.listeners.delete(listener);};};
  private set(patch:Partial<PortalState>){
    if(this.disposed)return;
    this.state={...this.state,...patch};this.listeners.forEach(fn=>fn());
  }
  private watching(id:string){const w=this.watches.get(id);return Boolean(w&&!w.finished&&!w.failed&&Date.now()<w.until);}
  private track(id:string,pending:boolean){
    if(!pending){const w=this.watches.get(id);if(w)w.finished=true;}
    else if(!this.watches.has(id))this.watches.set(id,{until:Date.now()+360000});
  }
  pendingStop(runId:string,s:SessionAttempt){
    const intent=storedStopIntent(this.storage,s);
    return intent?.state!=='blocked'&&(this.pendingStops.has(sessionIdentity(runId,s))||['pending','checking','stopping','unknown','stopped'].includes(intent?.state??''));
  }
  stopIntent(s:SessionAttempt){return storedStopIntent(this.storage,s);}
  cancellationUnknown(runId:string,s:SessionAttempt){return this.pendingStops.get(sessionIdentity(runId,s))==='cancel_unknown';}
  private project(snapshot=this.state.inventory){
    const now=Date.now();
    for(const s of snapshot.active_sessions)if(['queued','starting','stopping'].includes(s.recorded_state)||this.pendingStop(s.run_id,s))this.track(s.run_id,true);
    for(const r of snapshot.active_runs)if(r.start_state!=='start_unknown'&&['queued','running'].includes(r.recorded_outcome??''))this.track(r.run_id,true);
    const rows=projectInventory(snapshot,{
      runIntent:id=>{const intent=storedRunIntent(this.storage,id);return intent?.awaiting_status?'unknown':intent?.state;},stopIntent:s=>this.stopIntent(s)?.state,
      pendingStop:s=>this.pendingStop(s.run_id,s),cancellationUnknown:s=>this.pendingStops.get(sessionIdentity(s.run_id,s))==='cancel_unknown',
      runUnknown:id=>this.watches.get(id)?.unknown===true,watching:id=>this.watching(id),
    });
    this.set({inventory:snapshot,rows,now});this.armClock();this.armLive();
  }
  private armClock(){
    clearTimeout(this.clockTimer);this.clockTimer=undefined;
    if(this.disposed||this.hidden||this.state.inventoryUnavailable)return;
    const now=Date.now(),cron=this.state.inventory.workflows.filter(w=>w.state==='active').map(w=>w.next_cron_at).filter((t):t is number=>typeof t==='number'&&Number.isSafeInteger(t)&&t>now);
    const slot=this.state.inventory.active_sessions.flatMap(s=>typeof s.deadline_at==='number'?[s.deadline_at-1800000+1,s.deadline_at-600000+1,s.deadline_at]:[]).filter(t=>t>now);
    const next=Math.min(...cron.map(t=>t+1000),...slot,now+2147483647);
    if(!cron.length&&!slot.length)return;
    this.clockTimer=setTimeout(()=>{this.clockTimer=undefined;if(cron.some(t=>t<=Date.now()))void this.refreshInventory();else this.project();},Math.max(1,next-now));
  }
  private armLive(){
    if(this.disposed||this.hidden||this.state.busy||this.liveTimer!==undefined||this.liveRead||![...this.watches.keys()].some(id=>this.watching(id)))return;
    this.liveTimer=setTimeout(async()=>{
      this.liveTimer=undefined;
      if(this.state.busy||this.disposed||this.hidden)return;
      const id=[...this.watches.keys()].find(key=>this.watching(key));if(!id){this.project();return;}
      const watch=this.watches.get(id)!;this.watches.delete(id);this.watches.set(id,watch);
      const workflowId=this.state.inventory.active_runs.find(r=>r.run_id===id)?.workflow_id??this.state.inventory.active_sessions.find(r=>r.run_id===id)?.workflow_id;
      const name=this.state.selectedRunId===id?this.state.admission?.workflow.name:this.state.inventory.workflows.find(w=>w.workflow_id===workflowId)?.name;
      this.liveRead=true;const sequence=this.selectionSequence;
      try{
        const result=await this.call<RunStatus>('/status',{run_id:id});
        if(this.disposed||this.hidden||this.state.busy||sequence!==this.selectionSequence)return;
        if(result.run_id!==id)throw Error('run_status_mismatch');
        if(workflowId)confirmRunStatus(this.storage,workflowId,{...result,recorded_outcome:result.status??result.recorded_outcome});
        if(this.state.selectedRunId===id&&this.state.mode!=='parameters'){
          await this.observeRun(result,()=>!this.disposed&&!this.hidden&&!this.state.busy&&sequence===this.selectionSequence);
          if(this.disposed||this.hidden||this.state.busy||sequence!==this.selectionSequence)return;
        }else this.recordObservation(result);
        if(this.inventoryChanged(result))await this.refreshInventory();
        if(this.disposed||this.hidden||this.state.busy||sequence!==this.selectionSequence)return;
        if(!this.state.mode&&['failed','indeterminate'].includes(result.status??'')){
          this.showFailedRun(result,name);
        }
        this.finishOperationView();
      }catch(e){
        if(sequence===this.selectionSequence&&!this.state.busy&&!this.hidden){
          watch.failed=true;
          if(this.state.selectedRunId===id&&this.state.mode==='operation'){
            this.unavailableRun(id,'Run status unavailable. Check the original Run. '+messageOf(e));
          }else this.set({status:'Run status unavailable. Use the workflow control to check it.'});
        }
      }
      finally{this.liveRead=false;this.project();}
    },12000);
  }
  dispose(){
    this.disposed=true;++this.inventorySequence;++this.selectionSequence;
    clearTimeout(this.searchTimer);clearTimeout(this.liveTimer);clearTimeout(this.clockTimer);
  }
  visibilityChanged(hidden:boolean){
    this.hidden=hidden;
    if(hidden){if(!this.state.busy){++this.selectionSequence;++this.inventorySequence;}clearTimeout(this.liveTimer);this.liveTimer=undefined;clearTimeout(this.clockTimer);this.clockTimer=undefined;}
    else{
      const overdue=this.state.inventory.workflows.some(w=>w.state==='active'&&typeof w.next_cron_at==='number'&&w.next_cron_at<=Date.now());
      if(overdue&&!this.state.busy)void this.refreshInventory();else this.project();
      this.armLive();
    }
  }
  openSearch=()=>{if(!this.state.busy)this.set({searching:true});};
  closeSearch=()=>{if(this.state.busy&&!this.readingInventory)return;this.set({searching:false,query:''});void this.search();};
  query=(query:string)=>{
    if(this.state.busy&&!this.readingInventory)return;
    this.set({query});++this.inventorySequence;++this.selectionSequence;
    clearTimeout(this.searchTimer);this.readingInventory=true;this.set({busy:true});
    this.searchTimer=setTimeout(()=>{this.searchTimer=undefined;void this.search();},250);
  };
  search=async()=>{
    if(this.state.busy&&!this.readingInventory)return;
    clearTimeout(this.searchTimer);this.searchTimer=undefined;
    this.readingInventory=true;++this.selectionSequence;this.set({busy:true});
    await this.refreshInventory(true);
  };
  private async refreshInventory(fromSearch=false,onUnavailable?:()=>void){
    const seq=++this.inventorySequence,query=this.state.query.trim();
    try{
      const result=await this.call<InventorySnapshot>('/inventory',query?{query}:{});
      if(this.disposed||seq!==this.inventorySequence)return;
      this.set({inventoryUnavailable:false,status:result.truncated?'Showing the 100 most recently updated workflows. Search to find older workflows.':''});
      this.project(result);
      const a=this.state.admission;
      if(!fromSearch&&!this.state.busy&&a&&this.state.mode==='parameters'&&a.workflow.is_singleton_session&&
        (result.active_runs.some(r=>r.workflow_id===a.workflow.workflow_id)||result.active_sessions.some(r=>r.workflow_id===a.workflow.workflow_id))&&
        !['unknown','rejected'].includes(storedRunIntent(this.storage,a.workflow.workflow_id)?.state??'')){
        this.set({mode:'',admission:null});
      }
      if(fromSearch&&a&&(this.state.mode||a.workflow.ubuntu_state?.session&&this.pendingStop(a.workflow.ubuntu_state.session.run_id??'',a.workflow.ubuntu_state.session))){
        try{
          const updated=await this.readSelection(a.workflow.workflow_id,false,()=>seq===this.inventorySequence);
          if(!updated||seq!==this.inventorySequence)return;
          if(this.state.mode==='parameters'&&heldSession(updated.workflow)&&!['unknown','rejected'].includes(storedRunIntent(this.storage,updated.workflow.workflow_id)?.state??''))this.set({mode:''});
        }catch(e){
          if(seq!==this.inventorySequence)return;
          this.set({admission:null,run:null,selectedRunId:'',mode:'',status:'Selected workflow details unavailable: '+messageOf(e)});
        }
      }
    }catch(e){
      if(this.disposed||seq!==this.inventorySequence)return;
      clearTimeout(this.clockTimer);this.clockTimer=undefined;
      if(onUnavailable)onUnavailable();
      else this.set({inventoryUnavailable:true,status:'Workflow inventory unavailable: '+messageOf(e)});
    }finally{
      if(seq===this.inventorySequence&&(fromSearch||this.readingInventory)){this.readingInventory=false;this.set({busy:false});this.armLive();}
    }
  }
  private begin():boolean{
    if(this.state.busy||this.disposed)return false;
    ++this.selectionSequence;++this.inventorySequence;clearTimeout(this.liveTimer);this.liveTimer=undefined;
    this.set({busy:true});return true;
  }
  private end(){this.set({busy:false,pendingWorkflowId:undefined});this.project();}
  controlWorkflow=async(workflow:WorkflowSummary,action:WorkflowLifecycleAction)=>{
    if(!this.begin())return;
    const id=workflow.workflow_id;
    const feedback=(message:string)=>this.set({lifecycleFeedback:{...this.state.lifecycleFeedback,[id]:message}});
    feedback('');
    try{
      const expected=action==='delete'?'deleted':action==='pause'?'paused':'active';
      const current=this.state.inventory.workflows.find(w=>w.workflow_id===id);
      if(!current||!workflowLifecycleActions(current).includes(action)||
          (action==='delete'&&current.draft_revision!==workflow.draft_revision)){
        feedback('Workflow changed. Refresh and check its current state.');return;
      }
      if(action==='delete'){
        // A failed read is not permission to replay a previous Delete.
        try{
          const exact=await this.call<WorkflowSummary>('/workflow',{workflow_id:id});
          if(exact?.workflow_id!==id||exact.draft_revision!==workflow.draft_revision||!workflowLifecycleActions(exact).includes('delete')){
            feedback('Workflow changed. Refresh and check its current state.');return;
          }
        }catch{
          feedback('Workflow state unavailable. Refresh before requesting Delete again.');return;
        }
      }
      let failure:unknown;
      try{
        await this.call('/workflow-control',{workflow_id:id,action,
          ...(action==='delete'?{expected_revision:workflow.draft_revision}:{})});
      }catch(e){failure=e;}
      // A mutation receipt or a filtered list is not proof of the actual state.
      let observed:WorkflowSummary|undefined;
      let gone=false;
      try{
        const result=await this.call<WorkflowSummary>('/workflow',{workflow_id:id});
        if(result?.workflow_id===id)observed=result;
      }catch(e){gone=e instanceof OwnerApiError&&e.status===409&&e.code==='workflow_not_found';}
      // A clock read may have started while the control request was pending.
      ++this.inventorySequence;
      const snapshot=this.state.inventory;
      if(gone){
        this.project({...snapshot,workflows:snapshot.workflows.filter(w=>w.workflow_id!==id),
          active_runs:snapshot.active_runs.filter(r=>r.workflow_id!==id),
          active_sessions:snapshot.active_sessions.filter(s=>s.workflow_id!==id)});
      }else if(observed){
        const resumed=action==='resume'&&observed.state==='active';
        this.project({...snapshot,workflows:snapshot.workflows.map(w=>w.workflow_id===id?
          {...w,...observed,...(resumed?{next_cron_at:null}:{})}:w)});
        // Exact details confirm the state but do not carry the inventory's next Cron.
        if(resumed){
          clearTimeout(this.clockTimer);this.clockTimer=undefined;
          await this.refreshInventory(false,()=>feedback('Workflow resumed. Refresh to check its next scheduled Run.'));
        }
      }
      if((gone&&expected==='deleted')||observed?.state===expected)return;
      if(failure instanceof OwnerApiError&&failure.status<500){
        feedback(lifecycleFailure(failure.code));return;
      }
      feedback(gone?'This workflow no longer exists.':
        observed?'The action was not confirmed. Check the workflow before trying again.':
          'Workflow state unavailable. Refresh to check the result.');
    }finally{this.end();}
  };
  close=()=>{if(this.state.busy)return;++this.selectionSequence;this.set({mode:''});};
  field=(key:string,value:string)=>{
    const a=this.state.admission;if(!a||a.locked||this.state.busy)return;
    this.set({admission:{...a,values:{...a.values,[key]:{text:value,supplied:true}},
      ...(a.invalidField===key?{invalidField:undefined,message:''}:{})},...(a.invalidField===key?{message:''}:{})});
  };
  private recoveryTarget(w:WorkflowDetails):{runId?:string}|undefined{
    const intent=storedRunIntent(this.storage,w.workflow_id);
    // An unresolved admission is distinct from other current Runs. A receipt
    // or a previously acknowledged exact Run ID is the only recovery target.
    if(w.run_recovery)return {runId:w.run_recovery.run_id};
    if(needsRunRecovery(intent))return {runId:intent?.run_id};
  }
  private async readSelection(id:string,resolveSuperseded=false,current=()=>true){
    const seq=this.selectionSequence;
    const a=await readAdmission(this.storage,this.call,id,()=>!this.disposed&&seq===this.selectionSequence&&current(),resolveSuperseded);
    if(!a)return;
    const held=a.workflow.ubuntu_state?.session,previous=this.state.admission?.workflow.ubuntu_state?.session;
    if(previous?.run_id&&this.state.run?.run_id===previous.run_id&&previous.recorded_state!=='terminated'&&
      (!held||held.recorded_state==='terminated'||sessionIdentity(previous.run_id,previous)!==sessionIdentity(held.run_id??'',held)))this.set({run:null});
    this.set({admission:a,...(a.message?{message:a.message}:{})});
    return a;
  }
  select=async(control:WorkflowControl)=>{
    if(!this.begin())return;
    this.selectedWorkflowId=control.workflowId;
    this.stopFeedbackKey='';
    this.set({admission:null,run:null,selectedRunId:'',mode:control.mode==='operation'?'loading':'',message:'',pendingWorkflowId:control.mode==='operation'?undefined:control.workflowId});
    try{
      const a=await this.readSelection(control.workflowId);if(!a)return;
      const w=a.workflow,ids=activeRunIds(w);
      const recovery=this.recoveryTarget(w);
      const runId=recovery?recovery.runId:ids.length===1?ids[0]:ids.length===0?control.runId:undefined;
      if(control.mode==='start'){
        const entry=entryMode(this.storage,a);
        if(entry==='direct'){await this.submitWithin(a,{});return;}
        if(entry==='parameters'){this.set({mode:'parameters'});return;}
        this.set({mode:'operation'});if(runId)await this.loadRun(runId);return;
      }
      if(control.mode==='operation')this.set({mode:'operation'});
      if(control.mode==='stop'){
        const preferred=control.runId;
        if(preferred&&ids.includes(preferred)){
          const result=await this.loadRun(preferred);
          const s=result&&!['unknown','start_unknown'].includes(result.status??'')&&result.start_state!=='start_unknown'?result.sessions?.find(s=>s.recorded_state==='ready'&&sessionIdentity(preferred,s)===control.sessionIdentity&&this.currentSingletonTarget(preferred,s)):undefined;
          if(s&&!this.pendingStop(preferred,s)){
            if(w.is_fixed_ubuntu&&s.session_mode==='fixed'){
              if(this.normalStopTarget(control.sessionIdentity??'')){await this.stopWithin(s,'request-stop');return;}
            }else{await this.cancelWithin(preferred,s.step_id);return;}
          }
        }
        this.set({mode:'operation',message:'Current Session changed or is unavailable. Check its actual state.'});
        await this.refreshInventory();
      }
      if(runId&&this.state.run?.run_id!==runId)await this.loadRun(runId);
    }catch(e){
      this.set({mode:'operation',message:'Workflow unavailable: '+messageOf(e)});
      await this.checkSavedRun(control.workflowId);
    }
    finally{this.end();this.finishOperationView();}
  };
  submit=async(inputs:RunInputs)=>{
    const a=this.state.admission;if(this.state.mode!=='parameters'||!a||!this.begin())return;
    try{await this.submitWithin(a,inputs);}finally{this.end();}
  };
  private async submitWithin(a:Admission,inputs:RunInputs){
    const w=a.workflow,parameterMode=this.state.mode==='parameters';
    this.set({message:parameterMode?'Submitting Run…':'',run:null,selectedRunId:''});
    try{
      const outcome=await submitAdmission(this.storage,this.call,a,inputs);
      const saved=storedRunIntent(this.storage,w.workflow_id);
      const retained=saved&&['unknown','rejected'].includes(saved.state)&&saved.published_version_id===w.published_version_id&&saved.inputs!==undefined;
      if(retained)this.set({admission:{...a,values:initialValues(a.form,saved.inputs),locked:true,
        admissible:saved.state==='unknown'&&!saved.run_id&&a.admissible,invalidField:undefined,message:outcome.message}});
      this.set({message:outcome.message});
      if(outcome.result?.run_id)this.set({mode:'',selectedRunId:outcome.result.run_id});
      let next:Admission|undefined;
      try{next=await this.readSelection(w.workflow_id);}
      catch(e){
        const runId=outcome.result?.run_id;
        if(!runId)throw e;
        // A temporary workflow read failure does not invalidate the exact admission receipt.
        this.set({mode:'operation',message:'Workflow details unavailable: '+messageOf(e)});
        await this.refreshInventory();
        await this.loadRun(runId);
        this.finishOperationView();
        return;
      }
      await this.refreshInventory();
      if(!next)return;
      const intent=storedRunIntent(this.storage,w.workflow_id);
      const admitted=next.workflow.run_recovery?.run_id||outcome.intent?.run_id;
      if(next.invalidField){this.set({mode:'parameters',message:next.message});return;}
      if(intent&&(intent.state==='unknown'||intent.state==='rejected')){
        const preserveForm=parameterMode&&next.locked&&!next.workflow.run_recovery&&!intent.run_id&&intent.published_version_id===next.workflow.published_version_id;
        this.set({mode:preserveForm?'parameters':'operation'});
      }
      if(admitted){
        if(intent?.state==='accepted'||next.workflow.run_recovery&&intent?.state!=='unknown')this.set({message:''});
        await this.loadRun(admitted);
      }else if(!outcome.result?.run_id&&this.state.mode==='')this.set({mode:'operation'});
    }catch(e){
      const intent=storedRunIntent(this.storage,w.workflow_id);
      const preserveForm=parameterMode&&intent?.inputs!==undefined&&intent.published_version_id===w.published_version_id&&!intent.run_id;
      this.set({mode:preserveForm?'parameters':'operation',message:'Refresh failed: '+messageOf(e)});
    }
  }
  currentSingletonTarget(runId:string,session:SessionAttempt){
    const w=this.state.admission?.workflow;
    if(!w?.is_singleton_session||session.recorded_state==='terminated')return false;
    const holders=(w.session_runs??[]).flatMap(r=>r.sessions.filter(s=>s.recorded_state!=='terminated').map(s=>({runId:r.run_id,session:s})));
    return holders.length===1&&sessionIdentity(runId,session)===sessionIdentity(holders[0]!.runId,holders[0]!.session);
  }
  normalStopTarget(identity:string){
    const w=this.state.admission?.workflow;
    return stopTarget({fixedUbuntu:Boolean(w?.is_fixed_ubuntu),session:w?.ubuntu_state?.session,device:w?.ubuntu_state?.device,
      expectedIdentity:identity,selectedRunId:this.state.selectedRunId,visibleRun:this.state.run});
  }
  private recordObservation(result:RunStatus){
    for(const s of result.sessions??[])if(s.recorded_state==='terminated'){
      const key=sessionIdentity(result.run_id,s);this.pendingStops.delete(key);
      if(this.stopIntent(s)?.state==='stopped')this.storage.removeItem(stopKey(s));
      if(this.stopFeedbackKey===key)this.set({message:''});
    }
    const unknown=result.start_state==='start_unknown'||['unknown','start_unknown'].includes(result.status??'');
    const sessions=result.sessions;
    const pending=!unknown&&(sessions?sessions.some(s=>['queued','starting','stopping'].includes(s.recorded_state)||
      s.recorded_state!=='terminated'&&this.pendingStop(result.run_id,s))||
      (active(result.status)&&(result.has_business_result===true||!sessions.length||sessions.every(s=>s.recorded_state==='terminated'))):active(result.status));
    this.track(result.run_id,pending);
    const watch=this.watches.get(result.run_id);if(watch)watch.unknown=unknown;
  }
  private inventoryChanged(result:RunStatus){
    const snapshot=this.state.inventory,prior=snapshot.active_runs.find(r=>r.run_id===result.run_id);
    if(this.state.inventoryUnavailable||Boolean(prior)!==(active(result.status)||result.start_state==='start_unknown')||prior&&result.start_state&&prior.start_state!==result.start_state)return true;
    if(!result.sessions)return false;
    const projection=(sessions:SessionAttempt[])=>JSON.stringify(sessions.filter(s=>s.recorded_state!=='terminated').map(s=>[sessionIdentity(result.run_id,s),s.recorded_state]).sort((a,b)=>a[0]!.localeCompare(b[0]!)));
    return projection(snapshot.active_sessions.filter(s=>s.run_id===result.run_id))!==projection(result.sessions);
  }
  private applyObservation(result:RunStatus){
    const a=this.state.admission;
    if(!a){this.set({run:result});return;}
    const w=a.workflow,held=w.ubuntu_state?.session,prior=w.session_runs?.find(r=>r.run_id===result.run_id);
    const ended=[...(prior?.sessions??[]),...(held?.run_id===result.run_id?[held]:[])].filter(s=>s.recorded_state==='terminated'&&s.attempt_id&&s.github_run_id&&s.github_run_attempt);
    if(result.sessions)result={...result,sessions:result.sessions.map(s=>{
      const exact=ended.find(t=>sessionIdentity(result.run_id,t)===sessionIdentity(result.run_id,s));return exact?{...s,...exact}:s;
    })};
    this.recordObservation(result);
    const state=result.status||result.recorded_outcome||'unknown';
    const observedSession=held?.run_id===result.run_id?result.sessions?.find(s=>sessionIdentity(result.run_id,s)===sessionIdentity(result.run_id,held)):undefined;
    const next={...w};
    if(observedSession)next.ubuntu_state={...w.ubuntu_state,session:{...held,...observedSession}};
    if(result.sessions)next.session_runs=[...(w.session_runs??[]).filter(r=>r.run_id!==result.run_id),{run_id:result.run_id,sessions:result.sessions.map(s=>({...prior?.sessions.find(p=>sessionIdentity(result.run_id,p)===sessionIdentity(result.run_id,s)),...s}))}];
    if(state!=='unknown'){
      const remaining=(w.active_runs??[]).filter(r=>r.run_id!==result.run_id);
      const record=[...(w.active_runs??[]),...(w.recent_runs??[]),...(w.run_recovery?[w.run_recovery]:[])].find(r=>r.run_id===result.run_id);
      next.active_runs=terminal(state)&&result.start_state!=='start_unknown'?remaining:[{...record,run_id:result.run_id,recorded_outcome:state,...(result.start_state?{start_state:result.start_state}:{})},...remaining];
    }
    this.set({run:result,admission:{...a,workflow:next,admissible:a.admissible&&!heldSession(next)}});
  }
  private async observeRun(result:RunStatus,current=()=>!this.disposed){
    if(!current())return;
    const id=result.run_id,w=this.state.admission?.workflow,held=w?.ubuntu_state?.session,device=w?.ubuntu_state?.device;
    if(w?.is_fixed_ubuntu&&result.sessions?.some(s=>s.session_mode==='fixed'&&s.recorded_state==='ready'&&(!held||held.recorded_state!=='ready'||sessionIdentity(id,s)!==sessionIdentity(held.run_id??'',held)||device?.match_count!==1||device.status!=='online'||device.capability_hints?.shell!=='reported_enabled'))){
      try{await this.readSelection(w.workflow_id,false,current);}catch{/* Ready is not sufficient authority for normal Stop. */}
    }
    if(current())this.applyObservation(result);
  }
  private showFailedRun(result:RunStatus,name?:string){
    const error=result.error_code||result.steps?.find(s=>s.error_code)?.error_code;
    this.set({message:(name??'Run')+': '+friendlyState(result.status)+(error?' · '+friendlyState(error):'')});
  }
  private unavailableRun(id:string,message:string){
    const prior=this.state.admission?.workflow.session_runs?.find(r=>r.run_id===id);
    // Preserve exact resource identity as a hint, not a fresh observation.
    this.set({run:{run_id:id,status:'unknown',sessions:prior?.sessions,steps:[]},message});
  }
  private async checkSavedRun(workflowId:string,selectedRunId?:string){
    const intent=storedRunIntent(this.storage,workflowId);
    const runId=needsRunRecovery(intent)?intent?.run_id:selectedRunId;
    if(runId)await this.loadRun(runId,workflowId);
  }
  private async loadRun(id:string,workflowId=this.state.admission?.workflow.workflow_id){
    this.set({selectedRunId:id,...(this.state.run?.run_id!==id?{run:null}:{})});
    try{
      const result=await this.call<RunStatus>('/status',{run_id:id});if(result?.run_id!==id)throw Error('run_status_mismatch');
      if(workflowId)confirmRunStatus(this.storage,workflowId,{...result,recorded_outcome:result.status??result.recorded_outcome});
      const w=this.state.admission?.workflow;
      await this.observeRun(result);
      if(this.inventoryChanged(result))await this.refreshInventory();
      if(!this.state.mode&&['failed','indeterminate'].includes(result.status??''))this.showFailedRun(result,w?.name);
      return this.state.run??undefined;
    }catch(e){
      if(workflowId&&storedRunIntent(this.storage,workflowId)?.awaiting_status)this.set({mode:'operation'});
      const prior=this.state.admission?.workflow.session_runs?.find(r=>r.run_id===id);
      this.set({run:prior?{run_id:id,status:'unknown',sessions:prior.sessions,steps:[]}:null,message:'Run details unavailable: '+messageOf(e)});
      const watch=this.watches.get(id);if(watch)watch.failed=true;
    }
  }
  private finishOperationView(){
    const {mode,run,admission:a,message}=this.state;if(mode!=='operation'||!run||!a)return;
    const state=run.start_state==='start_unknown'?'start_unknown':run.status||run.recorded_outcome||'unknown',sessions=run.sessions??[];
    const intent=storedRunIntent(this.storage,a.workflow.workflow_id);
    if(['unknown','start_unknown','failed','indeterminate'].includes(state)||needsRunRecovery(intent)||run.error_code||run.steps?.some(s=>s.error_code))return;
    const s=sessions.length===1?sessions[0]:undefined;
    const ready=s?.recorded_state==='ready'&&this.currentSingletonTarget(run.run_id,s)&&this.state.inventory.active_sessions.some(h=>h.recorded_state==='ready'&&sessionIdentity(h.run_id,h)===sessionIdentity(run.run_id,s));
    if(ready&&s&&!message&&!this.pendingStop(run.run_id,s)&&(!a.workflow.is_fixed_ubuntu||this.normalStopTarget(sessionIdentity(run.run_id,s))&&!this.stopIntent(s))&&activeRunIds(a.workflow).length===1)this.set({mode:''});
    else if(['succeeded','cancelled'].includes(state)&&!activeRunIds(a.workflow).length&&sessions.every(s=>s.recorded_state==='terminated'))this.set({mode:''});
  }
  selectRun=async(id:string)=>{
    const w=this.state.admission?.workflow;
    if(!w||!activeRunIds(w).includes(id)||!this.begin())return;
    try{this.set({message:'',mode:'operation'});await this.loadRun(id);}
    finally{this.end();}
  };
  check=async()=>{
    const w=this.state.admission?.workflow;
    const workflowId=w?.workflow_id||this.selectedWorkflowId;
    if(!workflowId||!this.begin())return;
    const selectedRunId=this.state.selectedRunId;
    try{
      const original=w?.ubuntu_state?.session;
      const a=await this.readSelection(workflowId,true);
      if(!a)return;
      if(original?.run_id&&original.recorded_state!=='terminated'&&
        (this.stopIntent(original)||this.pendingStop(original.run_id,original))){
        this.stopFeedbackKey=sessionIdentity(original.run_id,original);
        const held=a.workflow.ubuntu_state?.session;
        if(!held||held.recorded_state==='terminated'||sessionIdentity(original.run_id,original)!==sessionIdentity(held.run_id??'',held)){
          try{
            const observed=await this.call<RunStatus>('/status',{run_id:original.run_id});
            if(observed.run_id===original.run_id&&observed.sessions?.some(s=>s.recorded_state==='terminated'&&sessionIdentity(observed.run_id,s)===sessionIdentity(original.run_id!,original)))this.recordObservation(observed);
          }catch{/* Preserve the original receipt when a read cannot confirm termination. */}
        }
      }
      await this.refreshInventory();
      const ids=activeRunIds(a.workflow),recovery=this.recoveryTarget(a.workflow);
      const id=recovery?recovery.runId:a.workflow.is_singleton_session&&ids.length===1?ids[0]:this.state.selectedRunId;
      if(recovery&&!id)this.set({run:null,selectedRunId:''});
      if(id)await this.loadRun(id);
      else if(!ids.length&&!needsRunRecovery(storedRunIntent(this.storage,workflowId)))this.set({mode:''});
    }catch(e){this.set({message:'Refresh failed: '+messageOf(e)});await this.checkSavedRun(workflowId,selectedRunId);}
    finally{this.end();this.finishOperationView();}
  };
  retryOriginal=async()=>{
    const w=this.state.admission?.workflow;if(!w||!this.begin())return;
    try{
      const a=await this.readSelection(w.workflow_id);if(!a)return;
      const intent=storedRunIntent(this.storage,w.workflow_id);
      if(!intent||intent.state!=='unknown'||a.workflow.run_recovery||heldSession(a.workflow)||intent.published_version_id!==a.workflow.published_version_id||!a.admissible){
        this.set({message:'Original Run needs reconciliation.'});return;
      }
      this.set({mode:'parameters',message:intent.inputs?'Retry uses the original Run inputs and admission key.':'Re-enter the original inputs; the original admission key is retained.',admission:a});
    }catch(e){this.set({message:'Refresh failed: '+messageOf(e)});}
    finally{this.end();}
  };
  runAnother=()=>{
    const w=this.state.admission?.workflow;
    if(w&&!w.is_singleton_session&&!needsRunRecovery(storedRunIntent(this.storage,w.workflow_id)))void this.select({workflowId:w.workflow_id,mode:'start'});
  };
  canRetryOriginal(){
    const a=this.state.admission;if(!a)return false;
    const i=storedRunIntent(this.storage,a.workflow.workflow_id);
    return a.admissible&&i?.state==='unknown'&&!a.workflow.run_recovery&&!i.run_id&&i.published_version_id===a.workflow.published_version_id;
  }
  canRunAnother(){
    const a=this.state.admission;if(!a)return false;
    return Boolean(!a.workflow.is_singleton_session&&a.admissible&&activeRunIds(a.workflow).length&&!needsRunRecovery(storedRunIntent(this.storage,a.workflow.workflow_id)));
  }
  stop=async(identity:string,check=false)=>{
    const w=this.state.admission?.workflow,s=w?.ubuntu_state?.session;
    if(!s||!this.begin())return;
    try{
      if(!this.normalStopTarget(identity)){this.set({message:'The exact Ubuntu Session target is unavailable. Refresh before operating.'});return;}
      const intent=this.stopIntent(s);
      if(!check&&intent?.state!=='unknown'&&(s.recorded_state!=='ready'||!this.state.run?.sessions?.some(x=>x.recorded_state==='ready'&&sessionIdentity(this.state.selectedRunId,x)===identity))){this.set({message:'Current Session needs verification. Refresh to check it.'});return;}
      if(check&&!intent){this.set({message:'No original stop request is recorded.'});return;}
      if(!check&&this.pendingStop(s.run_id??'',s)&&intent?.state!=='unknown'){
        this.set({message:'Stop was requested; refresh to confirm physical termination.'});return;
      }
      await this.stopWithin(s,check?(intent?.state==='unknown'?'operation-status':'stop-status'):'request-stop');
    }catch(e){this.set({message:messageOf(e)});}
    finally{this.end();this.finishOperationView();}
  };
  private async stopWithin(s:SessionAttempt,action:'request-stop'|'stop-status'|'operation-status'){
    const w=this.state.admission?.workflow,runId=s.run_id??this.state.selectedRunId;
    const identity=sessionIdentity(runId,s),target=this.normalStopTarget(identity);
    if(!w||!target){this.set({message:'The exact Ubuntu Session target is unavailable. Refresh before operating.'});return;}
    this.stopFeedbackKey=identity;
    this.watches.delete(runId);this.track(runId,true);
    this.set({message:action==='operation-status'?'Checking the original stop operation…':'Requesting normal Session stop…'});
    const outcome=await executeStop(this.storage,this.call,s,target,action);
    if(outcome.receiptState==='stopped')this.pendingStops.set(identity,'stopped');
    this.set({message:outcome.message});
    try{await this.readSelection(w.workflow_id);}catch{/* Preserve the command receipt; the exact Run may still establish termination. */}
    await this.loadRun(runId);
    await this.refreshInventory();
  }
  cancel=async(runId:string,stepId:string,identity?:string)=>{
    const result=this.state.run,w=this.state.admission?.workflow;
    if(!result||!w||result.run_id!==runId||['unknown','start_unknown'].includes(result.status??'')||result.start_state==='start_unknown'||!this.begin())return;
    try{
      const s=result.sessions?.find(x=>x.step_id===stepId);
      if(s&&!['queued','starting','ready','uncertain'].includes(s.recorded_state))return;
      if(s&&w.is_fixed_ubuntu&&s.session_mode==='fixed'){this.set({message:'Use normal Stop for this Ubuntu Session.'});return;}
      if(identity&&(!s||s.recorded_state!=='ready'||!this.currentSingletonTarget(runId,s)||sessionIdentity(runId,s)!==identity)){
        this.set({message:'Refresh to check the current Session.'});return;
      }
      if(!s&&!result.steps?.some(x=>x.step_id===stepId&&['waiting','waiting_approval','running'].includes(x.status)))return;
      await this.cancelWithin(runId,stepId);
    }catch(e){this.set({message:messageOf(e)});}
    finally{this.end();this.finishOperationView();}
  };
  private async cancelWithin(runId:string,stepId:string){
    const s=this.state.run?.run_id===runId?this.state.run.sessions?.find(x=>x.step_id===stepId):undefined;
    if(s&&this.pendingStop(runId,s))return;
    this.set({message:'Requesting cancellation…'});
    try{
      const result=await this.call<{cancellation?:string;status?:string}>('/cancel',{run_id:runId,step_id:stepId});
      // The refreshed Run/Session state is the user-facing outcome; keep protocol receipts out of the page banner.
      this.set({message:''});
      if(s&&['cancel_requested','cancel_unknown','already_requested','terminal_confirmed','requested','requested_unverified'].includes(result.cancellation??'')){
        const key=sessionIdentity(runId,s);this.watches.delete(runId);this.track(runId,true);this.pendingStops.set(key,result.cancellation!);this.stopFeedbackKey=key;
      }
    }catch(e){this.set({message:messageOf(e)});}
    await this.loadRun(runId);await this.refreshInventory();
  }
}
