import {Menu} from '@base-ui/react/menu';
import {Ellipsis} from 'lucide-react';
import {Button} from './ui/button';
import {workflowLifecycleActions,type WorkflowSummary,type WorkflowLifecycleAction} from './inventory';

const actionLabel={pause:'Pause',resume:'Resume',delete:'Delete'};
export function WorkflowLifecycleMenu({workflow,disabled,onAction}:{workflow:WorkflowSummary;disabled:boolean;onAction:(action:WorkflowLifecycleAction)=>void}){
  const actions=workflowLifecycleActions(workflow);
  if(!actions.length)return null;
  return <Menu.Root>
    <Menu.Trigger render={<Button type="button" variant="ghost" size="icon" className="h-11 w-11"/>}
      aria-label={'Manage '+workflow.name} data-manage-workflow={workflow.workflow_id} disabled={disabled}>
      <Ellipsis aria-hidden="true"/>
    </Menu.Trigger>
    <Menu.Portal><Menu.Positioner align="end" sideOffset={4} className="z-40">
      <Menu.Popup className="min-w-32 rounded-lg bg-popover p-1 text-sm text-popover-foreground shadow-md ring-1 ring-foreground/10">
        {actions.map(action=><Menu.Item key={action} onClick={()=>onAction(action)}
          className={'flex min-h-11 cursor-default items-center rounded-md px-3 outline-none data-highlighted:bg-muted '+(action==='delete'?'text-destructive':'')}>
          {actionLabel[action]}
        </Menu.Item>)}
      </Menu.Popup>
    </Menu.Positioner></Menu.Portal>
  </Menu.Root>;
}
