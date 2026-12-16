// Dependency-free Configuration Worker binding contract shared by release
// verification and the guarded MCP Portal admission preflight.
function invariant(value,message){
 if(!value)throw new Error(message);
}

export const CONFIGURATION_R2=Object.freeze({
 name:'CONFIGURATION_BUCKET',type:'r2_bucket',bucket_name:'mcp-workers-configuration',
});
export const CONFIGURATION_SECRET='CONFIGURATION_AGE_IDENTITY';
export const CONFIGURATION_RECIPIENT='CONFIGURATION_RECOVERY_RECIPIENT';

export function configurationStorageBindingGroup(bindings){
 const group=bindings.filter(b=>[
  CONFIGURATION_R2.name,CONFIGURATION_SECRET,CONFIGURATION_RECIPIENT,
 ].includes(b.name));
 if(!group.length)return false;
 invariant(group.length===3&&
  group.some(b=>b.name===CONFIGURATION_R2.name&&b.type==='r2_bucket'&&
   b.bucket_name===CONFIGURATION_R2.bucket_name)&&
  group.some(b=>b.name===CONFIGURATION_SECRET&&b.type==='secret_text')&&
  group.some(b=>b.name===CONFIGURATION_RECIPIENT&&b.type==='plain_text'&&
   /^age1[a-z0-9]+$/.test(b.text??'')),
  'Configuration runtime binding group incomplete or changed');
 return true;
}

// The exact pre-cutover Workflow copy is accepted only so one reviewed code
// Release can remove it; the Configuration Worker remains the sole owner.
export function legacyWorkflowConfigurationBindingGroup(bindings){
 invariant(Array.isArray(bindings),'Workflow active Version bindings unavailable');
 const group=bindings.filter(b=>[
  CONFIGURATION_R2.name,CONFIGURATION_SECRET,CONFIGURATION_RECIPIENT,
 ].includes(b.name));
 if(!group.length)return false;
 invariant(group.length===3&&configurationStorageBindingGroup(bindings),
  'Workflow legacy Configuration storage binding group incomplete or changed');
 return true;
}

export function verifyConfigurationWorkerBindings(settings,secrets,options={}){
 const bindings=settings?.bindings;
 invariant(Array.isArray(bindings),'Cloudflare bindings unavailable');
 invariant(Array.isArray(secrets),'Cloudflare secret inventory unavailable');
 const find=(name,type)=>bindings.find(x=>x.name===name&&x.type===type);
 const secretNames=new Set(secrets.map(x=>x.name));
 invariant(secretNames.size===secrets.length&&
  new Set(bindings.map(b=>b.name)).size===bindings.length,
  'Duplicate runtime binding or Secret name');
 if(options.mode!=='preflight'){
  invariant(secretNames.has(CONFIGURATION_SECRET),
   'Required runtime Secret missing: '+CONFIGURATION_SECRET);
  invariant(!!find(CONFIGURATION_SECRET,'secret_text'),
   'Required Secret binding missing: '+CONFIGURATION_SECRET);
  invariant(configurationStorageBindingGroup(bindings),
   'Configuration runtime binding group missing');
  const owner=find('CLERK_OWNER_USER_ID','plain_text')?.text;
  const accessNames=[
   'CONFIGURATION_ACCESS_ISSUER','CONFIGURATION_ACCESS_AUD',
   'CONFIGURATION_GATEWAY_CLIENT_ID',
  ];
  const present=accessNames.filter(name=>!!find(name,'plain_text'));
  invariant((present.length===0||present.length===3)&&
   bindings.length===4+present.length&&secretNames.size===1&&
   /^user_[A-Za-z0-9]+$/.test(owner??'')&&
   (options.expectedConfigurationOwner===undefined||
    owner===options.expectedConfigurationOwner),
   'Configuration runtime ownership or binding inventory drift');
  if(options.mode==='readback'){
   const expected=options.expectedConfigurationAccess;
   invariant((expected?3:0)===present.length&&
    (!expected||accessNames.every(name=>
     find(name,'plain_text')?.text===expected[name])),
    'Configuration Access application or Gateway machine identity differs from release source');
  }
  invariant(options.expectedConfigurationRecipient===undefined||
   find(CONFIGURATION_RECIPIENT,'plain_text')?.text===
    options.expectedConfigurationRecipient,
   'Configuration recovery recipient differs from release source');
 }
 invariant(settings.observability?.enabled===true&&
  settings.observability?.logs?.invocation_logs===true,
  'Unexpected Invocation Logs configuration');
 return true;
}
