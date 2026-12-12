import PostalMime from 'postal-mime';
import {convert} from 'html-to-text';
import {canonicalJsonString} from './plan.ts';
import {WorkflowService, StateError, limitResult, type Env} from './store.ts';

type InboundEmail=Pick<ForwardableEmailMessage,'from'|'to'|'raw'|'setReject'>;
type Route={id:string;active_version_id:string;trigger_json:string};
async function sha256(value:string):Promise<string>{
  const bytes=await crypto.subtle.digest('SHA-256',new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map(b=>b.toString(16).padStart(2,'0')).join('');
}

/** Envelope addresses, not the untrusted From/To headers, establish routing.
 * Persist only the decoded business event, never MIME or attachments. */
export async function normalizeEmail(message:InboundEmail){
  const parsed=await PostalMime.parse(message.raw);
  const fields={
    message_id:parsed.messageId?.trim()||null,
    from:message.from,
    to:message.to.toLowerCase(),
    header_from:parsed.from?.address??null,
    subject:parsed.subject??'',
    text:parsed.text??(parsed.html?convert(parsed.html,{wordwrap:false}):''),
  };
  // Received timestamps and transport headers vary on SMTP redelivery.
  // Missing Message-ID falls back to the normalized content fingerprint.
  const delivery_id=await sha256(canonicalJsonString(fields.message_id===null?
    fields:{message_id:fields.message_id,from:fields.from,to:fields.to}));
  return {...fields,delivery_id};
}

export async function handleWorkflowEmail(message:InboundEmail,env:Env):Promise<void>{
  if(!env.DB||!env.WORKFLOW)throw Error('workflow_bindings_missing');
  const {results}=await env.DB.prepare(
    "SELECT w.id,w.active_version_id,t.value AS trigger_json FROM workflows w "+
    "JOIN workflow_versions v ON v.id=w.active_version_id "+
    "JOIN json_each(v.plan,'$.triggers') t "+
    "WHERE w.state='active' AND w.deleted_at IS NULL AND "+
    "json_extract(t.value,'$.type')='email' AND json_extract(t.value,'$.address')=? LIMIT 2"
  ).bind(message.to.toLowerCase()).all<Route>();
  if(results.length!==1){
    message.setReject(results.length?'Ambiguous Workflow email route':'No active Workflow email route');
    return;
  }
  const route=results[0]!;
  let trigger:Record<string,unknown>;
  try{trigger=JSON.parse(route.trigger_json) as Record<string,unknown>;}catch{throw Error('workflow_email_route_changed');}
  const email=await normalizeEmail(message);
  try{limitResult({email});}
  catch(error){
    if(error instanceof StateError&&error.code==='result_too_large'){
      message.setReject('Workflow email event exceeds shared result budget');
      return;
    }
    throw error;
  }
  try{
    const admissionKey='email-'+(typeof trigger.id==='string'?await sha256(trigger.id+':'+email.delivery_id):email.delivery_id);
    const admission=await new WorkflowService(env).start(route.id,{email},admissionKey,route.active_version_id,false,undefined,
      typeof trigger.id==='string'?{type:'email',source_id:trigger.id,source_type:'email',event_id:email.delivery_id}:undefined);
    // D1's definite terminal disposition is also authoritative when the
    // native start ACK was lost. A reservation or an indeterminate outcome
    // without a confirmed start is not sufficient to acknowledge delivery.
    if(admission.start_state!=='started'&&!['succeeded','failed','cancelled'].includes(admission.status))
      throw Error('workflow_email_start_unconfirmed');
  }catch(error){
    if(error instanceof StateError&&error.code==='idempotency_conflict'){
      message.setReject('Conflicting Workflow email delivery identity');
      return;
    }
    // An uncaught handler failure yields SMTP 4xx, including a durable
    // reservation whose native start is still unconfirmed.
    throw error;
  }
}
