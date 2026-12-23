import type {Plan,Step} from './plan.ts';
import {httpRuntimeConfigSelection} from './http-action.ts';
import {runtimeConfigProblems,type RuntimeConfigSelection} from './runtime-config.ts';

type ConfigIssue={code:'configuration_key_missing'|'configuration_name_conflict';path:string;message:string};
type StepConfiguration={stepId:string;path:string;selection:RuntimeConfigSelection};
const records=(step:Step)=>step.uses==='flow.foreach'?
 (Array.isArray(step.with.templates)?step.with.templates:[step.with.template]):[];

/** Static dependencies only: never evaluate conditions, inputs, or expressions. */
function stepConfigurations(plan:Plan):StepConfiguration[]{
 const items:StepConfiguration[]=[];
 plan.steps.forEach((step,index)=>{
  if(step.uses==='http.request')items.push({stepId:step.id,path:`/steps/${index}/with`,
   selection:httpRuntimeConfigSelection(step.with,false,plan.expressions==='extended')});
  if(step.uses==='flow.foreach'){
   for(const [templateIndex,template] of records(step).entries()){
    if(template?.uses==='http.request'&&template.with&&typeof template.with==='object')
     items.push({stepId:step.id,path:`/steps/${index}/template/steps/${templateIndex}/with`,
      selection:httpRuntimeConfigSelection(template.with as Record<string,unknown>,false,plan.expressions==='extended')});
   }
  }
 });
 for(const [stepId,action] of Object.entries(plan.github_dynamic_input_contracts??{})){
  if(action.type==='task'&&action.configuration)
   items.push({stepId,path:`/steps/${Math.max(0,plan.steps.findIndex(step=>step.id===stepId))}/with/action`,
    selection:action.configuration});
 }
 return items;
}

function issuesFor(stepId:string,path:string,selection:RuntimeConfigSelection,env:object):ConfigIssue[]{
 const issue=(code:ConfigIssue['code'],name:string,type:'Variable'|'Secret')=>({code,path,
  message:code==='configuration_name_conflict'?
   `Step "${stepId}" uses conflicting bindings VAR_${name} and SECRET_${name}.`:
   `Step "${stepId}" requires the Worker ${type} binding ${type==='Variable'?'VAR_':'SECRET_'}${name}.`});
 const result:ConfigIssue[]=[];
 for(const problem of runtimeConfigProblems(env,selection)){
  if(problem.code==='configuration_invalid')throw new Error(problem.code);
  if(problem.code==='configuration_name_conflict'){
   result.push(issue(problem.code,problem.name??'UNKNOWN','Variable'));
   continue;
  }
  result.push(issue(problem.code,problem.name??'UNKNOWN',problem.kind==='variable'?'Variable':'Secret'));
 }
 return result;
}

export function inspectPlanConfiguration(plan:Plan,env:object):{
 required_configuration?:Record<string,RuntimeConfigSelection>;issues:ConfigIssue[];
}{
 const required:Record<string,RuntimeConfigSelection>={};
 const issues:ConfigIssue[]=[];
 for(const item of stepConfigurations(plan)){
  if(item.selection.variables.length||item.selection.secrets.length)
   required[item.stepId]={variables:item.selection.variables,secrets:item.selection.secrets};
  issues.push(...issuesFor(item.stepId,item.path,item.selection,env));
 }
 const unique=[...new Map(issues.map(issue=>[
  `${issue.code}:${issue.path}:${issue.message}`,issue,
 ])).values()];
 return { ...(Object.keys(required).length?{required_configuration:required}:{}),issues:unique};
}
