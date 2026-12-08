/**
 * Source-reviewed MCP write tools only. Upstream annotations never grant rights.
 * Portal namespacing identifies the reviewed upstream tool. Each write needs literal bounded arguments,
 * an exact pinned schema grant, owner write approval and a one-shot D1 fence.
 * No arbitrary write tools, folder routing, dynamic refs or foreach writes.
 */
export const REVIEWED_DISPATCH_TOOL='github-actions_workflow_dispatch';
export const REVIEWED_WRITE_TOOLS=[REVIEWED_DISPATCH_TOOL] as const;
const REPO=/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const WORKFLOW=/^(?:[1-9][0-9]*|[A-Za-z0-9_.-]+\.ya?ml)$/;
const REF=/^[A-Za-z0-9_./-]+$/;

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
  if(entries.length===1&&['ref','eq','ne','gt','lt','and','or','not'].includes(entries[0][0]))return false;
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
