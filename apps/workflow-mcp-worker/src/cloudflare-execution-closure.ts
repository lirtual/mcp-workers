// Private evidence returned over the pinned first-party Actions binding.
// synchronous-v1 attest that no further local work for this invocation remains;
// it says nothing about the third party's business outcome or delivery.
export type CloudflareExecutionClosure={
 kind:'synchronous-v1';run_id:string;step_id:string;invocation_id:string;
 deployment_id:string;input_digest:string;contract_digest:string;
};
export type CompletedCloudflareExecutions={
 kind:'cloudflare-execution-closures-v1';run_id:string;version_id:string;
 closures:CloudflareExecutionClosure[];
};
const uuid=/^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const sha256=/^[a-f0-9]{64}$/;
const exact=(value:unknown,fields:readonly string[])=>value!==null&&typeof value==='object'&&!Array.isArray(value)&&
 Object.keys(value).length===fields.length&&fields.every(key=>Object.hasOwn(value,key));
const is=(value:unknown,regex:RegExp):value is string=>typeof value==='string'&&regex.test(value);
const fields=['kind','run_id','step_id','invocation_id','deployment_id','input_digest','contract_digest'] as const;
export function parseCloudflareExecutionClosure(value:unknown):CloudflareExecutionClosure|null{
 if(!exact(value,fields))return null;
 const v=value as Record<string,unknown>;
 if(v.kind!=='synchronous-v1'||!is(v.run_id,uuid)||!is(v.invocation_id,uuid)||
  !is(v.deployment_id,uuid)||!is(v.input_digest,sha256)||!is(v.contract_digest,sha256)||
  typeof v.step_id!=='string'||v.step_id.length>256||v.step_id.trim().length===0||
  /[\u0000-\u001f\u007f]/.test(v.step_id))return null;
 return {kind:v.kind,run_id:v.run_id,step_id:v.step_id,invocation_id:v.invocation_id,
  deployment_id:v.deployment_id,input_digest:v.input_digest,contract_digest:v.contract_digest};
}
export function parseCompletedCloudflareExecutions(value:unknown):CompletedCloudflareExecutions|null{
 if(!exact(value,['kind','run_id','version_id','closures']))return null;
 const v=value as Record<string,unknown>;
 if(v.kind!=='cloudflare-execution-closures-v1'||!is(v.run_id,uuid)||!is(v.version_id,uuid)||
  !Array.isArray(v.closures)||v.closures.length===0||v.closures.length>8)return null;
 const closures:CloudflareExecutionClosure[]=[];
 const steps=new Set<string>(),invocations=new Set<string>();
 for(const row of v.closures){
  const fact=parseCloudflareExecutionClosure(row);
  if(!fact||fact.run_id!==v.run_id||steps.has(fact.step_id)||invocations.has(fact.invocation_id))return null;
  steps.add(fact.step_id);invocations.add(fact.invocation_id);closures.push(fact);
 }
 const proof={kind:v.kind,run_id:v.run_id,version_id:v.version_id,closures} as const;
 // Keep the existing bounded Run proof and leave room for its native/Task facts.
 return new TextEncoder().encode(JSON.stringify(proof)).byteLength<=3072?proof:null;
}
