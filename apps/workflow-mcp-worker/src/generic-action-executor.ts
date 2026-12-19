import {parseCloudflareExecutionClosure,type CloudflareExecutionClosure} from './cloudflare-execution-closure.ts';
import {evaluateCloudflareInput} from './cloudflare-public-inputs.ts';
import type {Env} from './store.ts';
import type {Plan,Step} from './plan.ts';
import {canonical,reviewedActionDeployment} from './cloudflare-action-contract.ts';
import {validateJsonActionInput} from './action-input-schema.ts';
import {evaluateArguments} from './basic-expressions.ts';

export type JsonActionResult={status:'succeeded'|'failed'|'indeterminate'|'skipped';error_code?:string;output?:{status:string;[key:string]:unknown};execution_closure?:CloudflareExecutionClosure};
const failed=(error_code:string):JsonActionResult=>({status:'failed',error_code});
const unknown=(error_code='cloudflare_outcome_unknown'):JsonActionResult=>({status:'indeterminate',error_code});
export function evaluateGenericActionInput(plan:Plan,step:Step,ctx?:Parameters<typeof evaluateArguments>[1],strict=false){
 const manifest=plan.cloudflare_action_contracts?.[step.id];
 if(!manifest)throw Error('cloudflare_action_not_reviewed');
 const input=evaluateCloudflareInput(step.with.input,ctx,plan.parameters!==undefined,strict);
 validateJsonActionInput(manifest.input_schema,input,undefined,false,manifest.max_input_bytes);
 return input;
}
/** One-shot normal JSON action. Never infer success from a lost Provider ACK. */
export async function runGenericJsonAction(env:Env,plan:Plan,step:Step,runId:string,
 ctx?:{inputs:Record<string,unknown>;steps:Record<string,{status:string;output?:unknown}>}):Promise<JsonActionResult>{
 const manifest=plan.cloudflare_action_contracts?.[step.id];
 const effect=String(manifest?.side_effect??'');
 const {contract_digest:declared,...sealed}=manifest??{};
 const sealedDigest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
   new TextEncoder().encode(JSON.stringify(canonical(sealed))))),b=>b.toString(16).padStart(2,'0')).join('');
 if(!manifest||manifest.source_repository!=='lirtual/actions'||
   manifest.executor!=='cloudflare'||!/^[a-z][a-z0-9_]{0,80}$/.test(effect)||
   manifest.action!==step.with.action||manifest.provider!==step.with.provider||
   declared!==step.with.contract_digest||sealedDigest!==declared||
   plan.cloudflare_execution_approved!==true)return failed('cloudflare_action_not_reviewed');
 const grant=plan.cloudflare_action_approvals?.some(g=>g.executor==='cloudflare'&&
   g.action===step.with.action&&g.provider===step.with.provider&&
   g.contract_digest===step.with.contract_digest);
 if(!grant)return failed('cloudflare_action_approval_required');
 let input:Record<string,unknown>;
 try{input=evaluateGenericActionInput(plan,step,ctx);}
 catch{return failed('invalid_json_action_input');}
 const provider=env.ACTIONS;if(!provider)return failed('cloudflare_provider_not_configured');
 const db=env.DB;
 const current=()=>db.prepare('SELECT invocation_id FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?')
   .bind(runId,step.id).first<{invocation_id:string}>();
 try{
   if(await current())return unknown('cloudflare_receipt_unavailable');
   const contracted=await provider.getContract(String(step.with.action),String(step.with.contract_digest));
   const deployment=reviewedActionDeployment(contracted,String(step.with.contract_digest));
   if(!deployment)return failed('cloudflare_provider_identity_mismatch');
   // Generic Provider manifests do not attest a reviewed synchronous lifetime.
   return await dispatchReviewedJsonAction(env,step,runId,manifest,input,deployment);
 }catch{return unknown('cloudflare_dispatch_unconfirmed');}
}

/** Shared one-shot reservation and Provider protocol. Callers supply reviewed
 * input and deployment; a trusted-source adapter may add its existing atomic
 * evidence predicate, never a caller-controlled SQL fragment. */
export async function dispatchReviewedJsonAction(env:Env,step:Step,runId:string,
 manifest:Record<string,unknown>,input:Record<string,unknown>,deployment:string,
 source?:{attemptId:string;predicate:string;bindings:unknown[]},synchronousClosure=false):Promise<JsonActionResult>{
 const db=env.DB,provider=env.ACTIONS!;
 const current=()=>db.prepare('SELECT invocation_id FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?')
   .bind(runId,step.id).first<{invocation_id:string}>();
 try{
   const input_digest=Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256',
     new TextEncoder().encode(JSON.stringify(canonical(input))))),b=>b.toString(16).padStart(2,'0')).join('');
   const invocation_id=crypto.randomUUID();
   const fence=await db.prepare(`INSERT OR IGNORE INTO cloudflare_action_invocations
    (run_id,step_id,invocation_id,source_attempt_id,input_digest,binding_generation,
     contract_digest,deployment_id,created_at)
    SELECT ?,?,?,?,?,0,?,?,? WHERE EXISTS(SELECT 1 FROM runs WHERE id=? AND outcome='running' AND COALESCE(error_code,'')!='cloudflare_action_cancel_requested')
     ${source?.predicate??''}
     AND EXISTS(SELECT 1 FROM cloudflare_action_gate WHERE id=1 AND state='open')
     AND NOT EXISTS(SELECT 1 FROM cloudflare_action_cancellations WHERE run_id=? AND step_id=?)`)
     .bind(runId,step.id,invocation_id,source?.attemptId??invocation_id,input_digest,
       step.with.contract_digest,deployment,Date.now(),runId,...(source?.bindings??[]),runId,step.id).run();
   if(fence.meta.changes!==1){
     // A cancelled, never-reserved Step did not execute. A persisted
     // Invocation still owns an unknown receipt, regardless of cancellation.
     const state=await db.prepare(`SELECT
       EXISTS(SELECT 1 FROM cloudflare_action_invocations WHERE run_id=? AND step_id=?) AS reserved,
       EXISTS(SELECT 1 FROM runs WHERE id=? AND error_code='cloudflare_action_cancel_requested') AS cancelled`)
       .bind(runId,step.id,runId).first<{reserved:number;cancelled:number}>();
     if(state?.reserved)return unknown('cloudflare_receipt_unavailable');
     if(state?.cancelled)return {status:'skipped',error_code:'run_cancelled'};
     return failed('cloudflare_dispatch_not_admitted');
   }
   try{
     const {execution_closure:rawClosure,...output}=await provider.execute(String(step.with.action),{...input,invocation_id,
       deployment_id:deployment,contract_digest:step.with.contract_digest,input_digest,
       ...(synchronousClosure?{execution_context:{run_id:runId,step_id:step.id}}:{})});
     if(rawClosure!==undefined&&!synchronousClosure)return unknown();
     // The complete private fact carries its own identity. The old business
     // envelope need not repeat invocation/deployment; if present they must
     // still match below. Known outcomes need no extra lifecycle evidence.
     const entry=output.status==='unknown'?parseCloudflareExecutionClosure(rawClosure):null;
     const closed=entry&&
       entry.run_id===runId&&entry.step_id===step.id&&entry.invocation_id===invocation_id&&
       entry.deployment_id===deployment&&entry.input_digest===input_digest&&
       entry.contract_digest===step.with.contract_digest ? entry : undefined;
     const attach=(result:JsonActionResult):JsonActionResult=>closed?{...result,execution_closure:closed}:result;
     if(output.input_digest!==input_digest)return unknown('cloudflare_digest_conflict');
     const receipt=output as Record<string,unknown>;
     if((receipt.invocation_id!==undefined&&receipt.invocation_id!==invocation_id)||
        (receipt.deployment_id!==undefined&&receipt.deployment_id!==deployment))
       return unknown('cloudflare_digest_conflict');
     if(output.status==='rejected'||output.status==='unknown'){
       // Old contracts retain their generic status codes. New structured receipts
       // must match the exact sealed declaration and the complete invocation identity.
       if(Array.isArray(manifest.error_codes)){
         if(Object.keys(receipt).some(k=>!['status','input_digest','invocation_id','deployment_id','error_code'].includes(k)))
           return unknown();
         if(receipt.error_code!==undefined){
           if(receipt.invocation_id!==invocation_id||receipt.deployment_id!==deployment||
              typeof receipt.error_code!=='string'||!manifest.error_codes.includes(receipt.error_code))
             return unknown();
           return attach(output.status==='rejected'?failed(receipt.error_code):unknown(receipt.error_code));
         }
       }
     }
     if(output.status==='accepted'){
       const schema=manifest.output_schema;
       if(schema===undefined)return {status:'succeeded',output:{status:'accepted'}};
       if(!schema||typeof schema!=='object'||Array.isArray(schema)||
          !('properties' in schema)||!schema.properties||typeof schema.properties!=='object')
          return unknown('cloudflare_output_unreviewed');
       const props=schema.properties as Record<string,unknown>,allowed=new Set(Object.keys(props));
       const metadata=new Set(['input_digest','deployment_id','invocation_id']);
       if(Object.keys(output).some(k=>!allowed.has(k)&&!metadata.has(k)))
         return unknown('cloudflare_output_unreviewed');
       const projected=Object.fromEntries(Object.entries(output).filter(([k])=>allowed.has(k)));
       try{validateJsonActionInput(schema,projected);}
       catch{return unknown('cloudflare_output_unreviewed');}
       return {status:'succeeded',output:projected as {status:string}};
     }
     if(output.status==='rejected')return failed('cloudflare_provider_rejected');
     return attach(unknown());
   }catch{return unknown();}
 }catch{return unknown('cloudflare_dispatch_unconfirmed');}
}
