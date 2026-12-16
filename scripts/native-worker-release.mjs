import {createHash} from 'node:crypto';

const runtimeTypes=new Set(['plain_text','json','secret_text']);
const canonical=value=>Array.isArray(value)?value.map(canonical):
  value&&typeof value==='object'?Object.fromEntries(Object.keys(value).sort().map(k=>[k,canonical(value[k])])):value;
const require=(value,message)=>{if(!value)throw Error(message);};
const digest=value=>createHash('sha256').update(JSON.stringify(canonical(value))).digest('hex');

function inventory(bindings){
  require(Array.isArray(bindings)&&bindings.every(b=>typeof b?.name==='string'&&b.name.length>0)&&
    new Set(bindings.map(b=>b.name)).size===bindings.length,'Native binding inventory missing or duplicated');
  return new Map(bindings.map(b=>[b.name,b]));
}

/** Secret identities are sufficient for name/type readback, not value proof. */
export function nativeRuntimeDigest(bindings,sourceVars={}){
  const known=inventory(bindings);
  const entries=new Map();
  for(const b of known.values()){
    if(b.type==='plain_text'){
      require(typeof b.text==='string','Native Variable value unavailable: '+b.name);
      entries.set(b.name,{name:b.name,type:b.type,text:b.text});
    }else if(b.type==='json'){
      require(Object.hasOwn(b,'json'),'Native JSON Variable unavailable: '+b.name);
      entries.set(b.name,{name:b.name,type:b.type,json:b.json});
    }else if(b.type==='secret_text')entries.set(b.name,{name:b.name,type:b.type});
  }
  for(const [name,text] of Object.entries(sourceVars)){
    require(typeof text==='string','Source Variable must be text: '+name);
    require(!known.has(name)||known.get(name).type==='plain_text','Source Variable conflicts with native binding type: '+name);
    entries.set(name,{name,type:'plain_text',text});
  }
  return digest([...entries.values()].sort((a,b)=>a.name.localeCompare(b.name)));
}

function sourceResources(conf){
  return [
    ...(conf.d1_databases??[]).map(b=>({name:b.binding,type:'d1',database_id:b.database_id})),
    ...(conf.durable_objects?.bindings??[]).map(b=>({name:b.name,type:'durable_object_namespace',class_name:b.class_name,script_name:b.script_name})),
    ...(conf.services??[]).map(b=>({name:b.binding,type:'service',service:b.service,entrypoint:b.entrypoint,environment:b.environment??'production'})),
    ...(conf.ratelimits??[]).map(b=>({name:b.name,type:'ratelimit',namespace_id:String(b.namespace_id),simple:b.simple})),
    ...(conf.hyperdrive??[]).map(b=>({name:b.binding,type:'hyperdrive',id:b.id})),
  ];
}
function matches(actual,wanted){
  if(!actual||actual.type!==wanted.type)return false;
  switch(wanted.type){
    case 'd1':return (actual.database_id||actual.id)===wanted.database_id;
    case 'durable_object_namespace':return actual.class_name===wanted.class_name&&
      (actual.script_name||undefined)===wanted.script_name&&typeof actual.namespace_id==='string'&&actual.namespace_id.length>0;
    case 'service':return actual.service===wanted.service&&actual.entrypoint===wanted.entrypoint&&
      (actual.environment??'production')===wanted.environment;
    case 'ratelimit':return String(actual.namespace_id)===wanted.namespace_id&&
      digest(actual.simple)===digest(wanted.simple);
    case 'hyperdrive':return actual.id===wanted.id;
  }
  return false;
}

/** Temporary #1431 cutover guard: existing native values must have their
 * new names provisioned before code changes consumers. Both names may exist
 * during the authorized migration window; no runtime fallback is provided.
 * Remove this guard after migration and old-name cleanup are verified. */
export function verifyRenamedBindings(worker,bindings){
  const names=inventory(bindings);
  const pairs={
    'ssh-mcp-worker':[['SSH_ENCRYPTION_KEY','ENCRYPTION_KEY','secret_text']],
    'database-mcp-worker':[['DATABASE_CONNECTIONS','CONNECTIONS','plain_text']],
    'github-actions-mcp-worker':[['ACTIONS_GITHUB_DISPATCH_TOKENS','GITHUB_DISPATCH_TOKENS','secret_text']],
    'workflow-mcp-worker':[
      ['WORKFLOW_GITHUB_DISPATCH_TOKEN','GITHUB_DISPATCH_TOKEN','secret_text'],
      ['WORKFLOW_MCP_PORTAL_CLIENT_ID','MCP_PORTAL_CLIENT_ID','plain_text'],
      ['WORKFLOW_MCP_PORTAL_CLIENT_SECRET','MCP_PORTAL_CLIENT_SECRET','secret_text'],
    ],
  }[worker]??[];
  for(const [oldName,newName,type] of pairs){
    const old=names.get(oldName),next=names.get(newName);
    require(!old||next,'Native binding migration incomplete: '+oldName+' -> '+newName);
    require(!next||next.type===type,'Native binding type mismatch: '+newName);
    if(old&&next&&type==='plain_text')
      require(old.type===type&&old.text===next.text,'Native Variable migration value mismatch: '+newName);
  }
}

/** Wranglers preserve native Variables/Secrets, while code owns declared values
 * and resource bindings. Keep only digests and persistent resource identities. */
export function verifyOrdinaryNativeBindings(version,source,{mode='preflight',previous}={}){
  const bindings=version?.bindings;
  const names=inventory(bindings);
  verifyRenamedBindings(source.name,bindings);
  const expected=sourceResources(source);
  const sourceNames=[...Object.keys(source.vars??{}),...expected.map(b=>b.name),...(source.secrets?.required??[])];
  require(new Set(sourceNames).size===sourceNames.length,'Duplicate source binding');
  const desiredRuntimeDigest=nativeRuntimeDigest(bindings,source.vars);
  for(const name of source.secrets?.required??[])
    require(names.get(name)?.type==='secret_text','Required runtime Secret missing: '+name);
  for(const wanted of expected){
    const actual=names.get(wanted.name);
    require(!actual||!runtimeTypes.has(actual.type),'Source resource conflicts with native runtime binding: '+wanted.name);
  }
  const namespaceIds=Object.fromEntries(bindings.filter(b=>b.type==='durable_object_namespace'&&
    expected.some(r=>r.name===b.name&&r.class_name===b.class_name)).map(b=>[b.name,b.namespace_id]));
  require(Object.values(namespaceIds).every(id=>typeof id==='string'&&id.length>0),'Native Durable Object namespace unavailable');
  if(mode==='readback'){
    require(previous&&typeof previous.desiredRuntimeDigest==='string','Native release baseline missing');
    require(expected.every(w=>matches(names.get(w.name),w))&&
      bindings.filter(b=>!runtimeTypes.has(b.type)).every(b=>expected.some(w=>w.name===b.name)),
      'Native resource readback differs from source declaration');
    require(Object.entries(source.vars??{}).every(([name,text])=>names.get(name)?.type==='plain_text'&&
      names.get(name).text===text),'Source Variable readback mismatch');
    require(Object.entries(previous.namespaceIds??{}).every(([name,id])=>namespaceIds[name]===id),
      'Persistent Durable Object namespace changed');
    require(nativeRuntimeDigest(bindings)===previous.desiredRuntimeDigest,'Native runtime configuration changed during publication');
    require(version.compatibility_date===source.compatibility_date&&
      digest([...(version.compatibility_flags??[])].sort())===digest([...(source.compatibility_flags??[])].sort()),
      'Compatibility declaration readback mismatch');
  }
  return {runtimeDigest:nativeRuntimeDigest(bindings),desiredRuntimeDigest,namespaceIds};
}

/** Native latest is only a usable preservation baseline if it is active. */
export function verifyNativeBaseline(active,latest,previous){
  require(active?.version_id&&latest?.id===active.version_id,
    'Latest Worker Version differs from active deployment; resolve before native publication');
  if(previous)require(active.version_id===previous.version_id&&active.deployment_id===previous.deployment_id,
    'Native Worker publication baseline changed');
}
