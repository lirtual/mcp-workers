/**
 * Source-reviewed MCP write tools only. Upstream annotations never grant rights.
 * Portal namespacing identifies the reviewed upstream tool. Each write needs bounded reviewed arguments,
 * an exact pinned schema grant, owner write approval and a one-shot D1 fence.
 * No arbitrary write tools, folder routing or foreach writes; only the fixed release input binding may be dynamic.
 */
export const REVIEWED_DISPATCH_TOOL='github-actions_workflow_dispatch';
export const REVIEWED_WRITE_TOOLS=[REVIEWED_DISPATCH_TOOL] as const;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW=/^(?:[1-9][0-9]*|[A-Za-z0-9_.-]+\.ya?ml)$/;
const REF=/^[A-Za-z0-9_./-]+$/;

// The release Plan is the only reviewed dynamic GitHub dispatch: its identity
// remains fixed, and each value may only reference its own typed Run input.
const RELEASE_DISPATCH={repo:'ray-workspace/scrape_relay',workflow:'release.yml',ref:'main'} as const;
const RELEASE_KEYS=['sha','version','message'] as const;
const RELEASE_VERSION=/^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/;
const RELEASE_SHA=/^[0-9a-f]{40}$/;
const literalReleaseBinding=(value:unknown,key:string):boolean=>
  !!value&&typeof value==='object'&&!Array.isArray(value)&&
  Object.keys(value).length===1&&
  (value as {ref?:unknown}).ref==='inputs.'+key;
function releaseDispatchBindings(args:Record<string,unknown>):boolean{
  if(args.repo!==RELEASE_DISPATCH.repo||args.workflow!==RELEASE_DISPATCH.workflow||
     args.ref!==RELEASE_DISPATCH.ref||!args.inputs||typeof args.inputs!=='object'||
     Array.isArray(args.inputs))return false;
  const values=args.inputs as Record<string,unknown>;
  return (Object.keys(values).sort().join(',')=== [...RELEASE_KEYS].sort().join(',')&&
    RELEASE_KEYS.every(key=>literalReleaseBinding(values[key],key)))||
    (Object.keys(values).join(',')==='bump'&&literalReleaseBinding(values.bump,'bump'));
}
/** The runtime permits the legacy three-field binding or one bounded version level. */
export function reviewedReleaseDispatchRuntimeArgs(pinned:unknown,actual:unknown):boolean{
  if(!pinned||typeof pinned!=='object'||Array.isArray(pinned)||
     !releaseDispatchBindings(pinned as Record<string,unknown>)||
     !actual||typeof actual!=='object'||Array.isArray(actual))return false;
  const args=actual as Record<string,unknown>;
  if(args.repo!==RELEASE_DISPATCH.repo||args.workflow!==RELEASE_DISPATCH.workflow||
     args.ref!==RELEASE_DISPATCH.ref||!args.inputs||typeof args.inputs!=='object'||
     Array.isArray(args.inputs)||Object.keys(args).sort().join(',')!=='inputs,ref,repo,workflow')return false;
  const values=args.inputs as Record<string,unknown>;
  const pinnedValues=(pinned as {inputs:Record<string,unknown>}).inputs;
  if(Object.keys(pinnedValues).join(',')==='bump')
    return Object.keys(values).join(',')==='bump'&&
      (values.bump==='patch'||values.bump==='minor'||values.bump==='major');
  return Object.keys(values).sort().join(',')=== [...RELEASE_KEYS].sort().join(',')&&
    typeof values.sha==='string'&&RELEASE_SHA.test(values.sha)&&
    typeof values.version==='string'&&values.version.length<=1000&&RELEASE_VERSION.test(values.version)&&
    typeof values.message==='string'&&!!values.message.trim()&&values.message.length<=1000;
}

// Mirror the existing GitHub Actions MCP's bounded dispatch inputs.
// Reject expression-shaped inputs rather than interpreting them as runtime values.
function reviewedDispatchArguments(args:Record<string,unknown>):boolean {
  const {repo,workflow,ref,inputs}=args;
  if(Object.keys(args).some(k=>!['repo','workflow','ref','inputs'].includes(k))||
     typeof repo!=='string'||repo.length<3||repo.length>150||!REPO.test(repo)||repo.includes('..')||
     typeof workflow!=='string'||workflow.length>128||!WORKFLOW.test(workflow)||
     typeof ref!=='string'||ref.length>200||!REF.test(ref)||ref.includes('..'))return false;
  if(!Object.hasOwn(args,'inputs'))return true;
  if(!inputs||typeof inputs!=='object'||Array.isArray(inputs))return false;
  const entries=Object.entries(inputs);
  if(entries.length===1&&['ref','eq','ne','gt','lt','and','or','not','matches','extract','concat'].includes(entries[0][0]))return false;
  if(releaseDispatchBindings(args))return true;
  return entries.length<=25&&entries.every(([key,value])=>
    key.length<=100&&!['__proto__','prototype','constructor'].includes(key)&&
    typeof value==='string'&&value.length<=1000);
}

// The live upstream advertises a strict object and optional string map.
// The existing exact digest still pins the actual schema at runtime.
function reviewedDispatchSchema(value:unknown):boolean {
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const schema=value as {type?:unknown;properties?:Record<string,Record<string,unknown>>;required?:unknown;additionalProperties?:unknown};
  if(schema.type!=='object'||schema.additionalProperties!==false||
     !schema.properties||typeof schema.properties!=='object'||Array.isArray(schema.properties)||
     Object.keys(schema.properties).sort().join(',')!=='inputs,ref,repo,workflow'||
     !Array.isArray(schema.required)||[...schema.required].sort().join(',')!=='ref,repo,workflow')return false;
  const p=schema.properties;
  const bounded=(key:string,min:number,max:number)=>p[key]?.type==='string'&&p[key]?.minLength===min&&p[key]?.maxLength===max;
  return bounded('repo',3,150)&&bounded('workflow',1,128)&&bounded('ref',1,200)&&
    p.inputs?.type==='object'&&
    (p.inputs?.propertyNames as {type?:unknown}|undefined)?.type==='string'&&
    (p.inputs?.additionalProperties as {type?:unknown}|undefined)?.type==='string';
}

export function reviewedWriteArguments(value:unknown,tool:string):boolean{
  if(!value||typeof value!=='object'||Array.isArray(value))return false;
  const args=value as Record<string,unknown>;
  if(tool===REVIEWED_DISPATCH_TOOL)return reviewedDispatchArguments(args);
  return false;
}

export function reviewedWriteTool(tool:{
  name?:unknown;
  inputSchema?:unknown;
  annotations?:{readOnlyHint?:boolean;destructiveHint?:boolean;idempotentHint?:boolean};
}):boolean{
  if(tool.name===REVIEWED_DISPATCH_TOOL)return tool.annotations?.readOnlyHint===false&&
    tool.annotations.idempotentHint===false&&tool.annotations.destructiveHint!==true&&
    reviewedDispatchSchema(tool.inputSchema);
  return false;
}

/** Callback is a single explicit association in the immutable Plan. Parallel
 * waits must join the dispatch before a downstream effect; a wait cannot be
 * a prerequisite of its own dispatch. Historical Plans opt out by omission. */
export function reviewedDispatchCallback(
  step:import('./plan.ts').Step,steps:import('./plan.ts').Step[],
):boolean{
  const target=step.callback_step;
  if(typeof target!=='string'||!/^[A-Za-z][A-Za-z0-9_-]{0,63}$/.test(target)||
     step.uses!=='mcp.call'||step.with.scope!=='write'||step.with.tool!==REVIEWED_DISPATCH_TOOL||
     !reviewedWriteArguments(step.with.arguments,REVIEWED_DISPATCH_TOOL))return false;
  const args=step.with.arguments as {inputs?:Record<string,string>};
  if(args.inputs&&(Object.hasOwn(args.inputs,'workflow_event_path')||Object.keys(args.inputs).length>=25))return false;
  const waits=steps.filter(s=>s.uses==='flow.wait_event');
  if(waits.length!==1||waits[0].id!==target||
     steps.filter(s=>s.callback_step!==undefined).length!==1||
     steps.filter(s=>s.id===step.id).length!==1)return false;
  const reaches=(from:string,to:string,seen=new Set<string>()):boolean=>{
    if(from===to)return true;
    if(seen.has(from))return false;
    seen.add(from);
    return steps.find(s=>s.id===from)?.needs.some(n=>reaches(n,to,seen))??false;
  };
  return !reaches(step.id,target)&&
    (reaches(target,step.id)||steps.some(s=>reaches(s.id,step.id)&&reaches(s.id,target)));
}

/** Only the reviewed GitHub dispatch receipt is usable as an association.
 * Retain the existing MCP text shape for workflow_result and old consumers. */
export function reviewedDispatchReceipt(raw:unknown,repo:string):Record<string,unknown>|null{
  try{
    const body=(raw as {content?:unknown})?.content;
    if(!Array.isArray(body)||body.length!==1||body[0]?.type!=='text'||typeof body[0].text!=='string')return null;
    const parsed=JSON.parse(body[0].text);
    const id=parsed?.workflow_run_id;
    if(!Number.isSafeInteger(id)||id<=0)return null;
    const safe:Record<string,unknown>={workflow_run_id:id};
    if(parsed.run_url==='https://api.github.com/repos/'+repo+'/actions/runs/'+id)safe.run_url=parsed.run_url;
    if(parsed.html_url==='https://github.com/'+repo+'/actions/runs/'+id)safe.html_url=parsed.html_url;
    return safe;
  }catch{return null;}
}
