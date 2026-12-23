import type {Plan,Step} from './plan.ts';
import {httpRuntimeConfigSelection} from './http-action.ts';
import {runtimeConfigProblems,type RuntimeConfigSelection} from './runtime-config.ts';

export type ConfigurationIssue={
 step_id:string;
 path:string;
 configuration_name:string;
 configuration_type:'variable'|'secret'|'variable_and_secret';
 expected_binding_name?:string;
 expected_binding_names?:string[];
 code:'configuration_key_missing'|'configuration_name_conflict'|'configuration_unverified';
 status?:'unverified';
};
type StepConfiguration={stepId:string;path:string;selection:RuntimeConfigSelection};

function taskConfigurationPath(plan:Plan,stepId:string):string|undefined{
 const index=plan.steps.findIndex(step=>step.id===stepId);
 if(index<0)return undefined;
 const step=plan.steps[index]!;
 if(step.uses!=='flow.foreach')return `/steps/${index}/with/action`;
 const templates=Array.isArray(step.with.templates)?step.with.templates:[step.with.template];
 const templateIndex=templates.findIndex(template=>
  template!==null&&typeof template==='object'&&(template as {uses?:unknown}).uses==='github.run');
 return templateIndex<0?undefined:`/steps/${index}/template/steps/${templateIndex}/with/action`;
}

/** Collect only direct, static configuration declarations from the compiled Plan. */
function stepConfigurations(plan:Plan):StepConfiguration[]{
 const items:StepConfiguration[]=[];
 plan.steps.forEach((step,index)=>{
  if(step.uses==='http.request')items.push({stepId:step.id,path:`/steps/${index}/with`,
   selection:httpRuntimeConfigSelection(step.with,false,plan.expressions==='extended')});
 });
 for(const [stepId,action] of Object.entries(plan.github_dynamic_input_contracts??{})){
  if(action.type!=='task'||!action.configuration)continue;
  const path=taskConfigurationPath(plan,stepId);
  if(path)items.push({stepId,path,selection:action.configuration});
  else items.push({stepId,path:'/steps',selection:action.configuration});
 }
 return items;
}

function declaredNames(selection:RuntimeConfigSelection){
 return [
  ...selection.variables.map(name=>({name,type:'variable' as const,binding:'VAR_'+name})),
  ...selection.secrets.map(name=>({name,type:'secret' as const,binding:'SECRET_'+name})),
 ];
}
function unverified(stepId:string,path:string,selection:RuntimeConfigSelection):ConfigurationIssue[]{
 return declaredNames(selection).map(item=>({step_id:stepId,path,configuration_name:item.name,
  configuration_type:item.type,expected_binding_name:item.binding,
  code:'configuration_unverified',status:'unverified'}));
}
function inspectStep(item:StepConfiguration,env:object):ConfigurationIssue[]{
 let problems;
 try{problems=runtimeConfigProblems(env,item.selection);}
 catch{
  // An unreadable binding is unknown, not ready and not proof of absence.
  return unverified(item.stepId,item.path,item.selection);
 }
 return problems.flatMap(problem=>{
  if(problem.code==='configuration_invalid')return unverified(item.stepId,item.path,item.selection);
  if(problem.code==='configuration_name_conflict'&&problem.name){
   return [{step_id:item.stepId,path:item.path,configuration_name:problem.name,
    configuration_type:'variable_and_secret',expected_binding_names:['VAR_'+problem.name,'SECRET_'+problem.name],
    code:problem.code}];
  }
  if(problem.code==='configuration_key_missing'&&problem.name&&problem.kind){
   const configurationType=problem.kind;
   return [{step_id:item.stepId,path:item.path,configuration_name:problem.name,
    configuration_type:configurationType,
    expected_binding_name:(configurationType==='variable'?'VAR_':'SECRET_')+problem.name,
    code:problem.code}];
  }
  return unverified(item.stepId,item.path,item.selection);
 });
}

export function inspectPlanConfiguration(plan:Plan,env:object):{
 required_configuration?:Record<string,RuntimeConfigSelection>;configuration_issues:ConfigurationIssue[];
}{
 const taskConfiguration:Record<string,RuntimeConfigSelection>={};
 for(const [stepId,action] of Object.entries(plan.github_dynamic_input_contracts??{}))
  if(action.type==='task'&&action.configuration)taskConfiguration[stepId]=action.configuration;
 const issues=stepConfigurations(plan).flatMap(item=>inspectStep(item,env));
 const unique=[...new Map(issues.map(issue=>[
  `${issue.step_id}:${issue.configuration_name}:${issue.configuration_type}:${issue.code}:${issue.path}`,issue,
 ])).values()];
 return {...(Object.keys(taskConfiguration).length?{required_configuration:taskConfiguration}:{}),
  configuration_issues:unique};
}
