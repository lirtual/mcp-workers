import {renderPage} from '@mcp-workers/ui';
import {CLERK_BROWSER_SDK,CLERK_PUBLISHABLE_KEY} from '@mcp-workers/portal-auth/clerk-public';

export function configurationPage(nonce:string,signIn:string){
 const config=JSON.stringify({sdk:CLERK_BROWSER_SDK,key:CLERK_PUBLISHABLE_KEY,signIn,api:'/owner-api/configuration/'});
 return renderPage({title:'Configuration',label:'Portal',heading:'Configuration',width:'wide',nonce,noReferrer:true,
 styles:`
 .nav,.toolbar,.scope-actions,.entry-row,.entry-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
 .nav{margin-bottom:20px}.nav a{text-decoration:none;color:var(--muted);padding:10px 12px}.nav [aria-current]{color:var(--fg);font-weight:600}
 .scope{display:grid;grid-template-columns:1fr 1fr;gap:12px}.scope label{display:grid;gap:6px;min-width:0}
 .toolbar{justify-content:space-between;margin:20px 0 12px}.toolbar h2{margin:0}
 .entry-row{justify-content:space-between;border-bottom:1px solid var(--border);padding:12px 0}.entry-copy{min-width:0;flex:1}.entry-value{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted);font-size:14px}
 .entry-actions .button{border:0}.entry-actions{flex:none}.entry-name{font-weight:600}.scope-actions{margin:12px 0}
 #editor label,#import-form label{display:grid;gap:6px;margin-top:12px}#editor textarea,#import-form textarea{min-height:108px}
 @media(max-width:520px){.scope{grid-template-columns:1fr}.entry-actions{gap:0}}
 `,
 content:`
 <nav class="nav" aria-label="Portal"><a href="/">Workflows</a><a href="/configuration" aria-current="page">Configuration</a></nav>
 <p id="status" class="status" role="status" aria-live="polite">Loading configuration…</p>
 <a id="signin" class="button primary" hidden>Sign in with Clerk</a>
 <button class="button primary" id="initialize" hidden>Initialize configuration</button>
 <section id="manager" hidden>
 <div class="scope"><label>Project<select id="project" class="field"></select></label><label>Environment<select id="environment" class="field"></select></label></div>
 <details><summary>Manage projects and environments</summary><div class="scope-actions">
 <button class="button" id="create-project">Add project</button><button class="button" id="rename-project">Rename project</button><button class="button" id="remove-project">Delete project</button>
 <button class="button" id="create-environment">Add environment</button><button class="button" id="rename-environment">Rename environment</button><button class="button" id="remove-environment">Delete environment</button>
 </div></details>
 <div class="toolbar"><h2>Configuration</h2><button class="button primary" id="add">Add entry</button></div>
 <input class="field" id="search" type="search" aria-label="Search configuration names" placeholder="Search configuration">
 <div id="entries"></div><p id="empty" hidden>No matching entries.</p>
 <form class="panel" id="editor" hidden autocomplete="off">
 <h2 id="editor-title">Add entry</h2><p id="editor-scope"></p>
 <label>Type<select id="kind" class="field"><option value="variable">Variable</option><option value="secret">Secret</option></select></label>
 <label>Name<input class="field" id="name" pattern="[A-Z_][A-Z0-9_]{0,127}" required autocomplete="off" autocapitalize="characters" spellcheck="false"></label>
 <label>Value<textarea class="field" id="value" autocomplete="off" spellcheck="false"></textarea></label>
 <p id="secret-hint" hidden>Enter a new value. The existing secret is not displayed.</p>
 <div class="actions"><button type="button" class="button" id="cancel">Cancel</button><button type="submit" class="button primary">Save</button></div>
 </form>
 <details><summary>Import and export</summary>
 <form id="import-form" autocomplete="off"><label>JSON entries<textarea id="import-value" class="field" spellcheck="false" autocomplete="off" placeholder='[{"kind":"variable","name":"REGION","value":"example"}]'></textarea></label>
 <button class="button" id="import" type="submit">Import into selected environment</button></form>
 <div class="actions"><button class="button" id="export">Export encrypted file</button><button class="button" id="reload">Reload</button></div>
 </details></section>`,
 script:`
 const config=${config};
 const $=id=>document.getElementById(id),status=$('status');
 let snapshot={etag:null,projects:[]},busy=false,available=false,editing=null;
 function say(s){status.textContent=s;}
 function node(tag,text,cls){const e=document.createElement(tag);if(text!==undefined)e.textContent=text;if(cls)e.className=cls;return e;}
 function scope(){return {project:$('project').value,environment:$('environment').value};}
 function fill(select,names,preferred){
  select.replaceChildren(...names.map(name=>{const o=node('option',name);o.value=name;return o;}));
  if(names.includes(preferred))select.value=preferred;
 }
 function controls(){
  const s=scope(),locked=busy||!available;
  for(const e of $('manager').querySelectorAll('button,input,select,textarea'))e.disabled=locked;
  for(const id of ['rename-project','remove-project','create-environment'])$(id).disabled=locked||!s.project;
  for(const id of ['rename-environment','remove-environment','add','import','search'])$(id).disabled=locked||!s.environment;
  $('export').disabled=locked||snapshot.etag===null;$('reload').disabled=busy;$('initialize').disabled=busy;
  if(editing){$('kind').disabled=true;$('name').disabled=true;}
 }
 function clearEditor(){$('editor').hidden=true;$('value').value='';$('name').value='';editing=null;controls();}
 function render(preferred=scope()){
  fill($('project'),snapshot.projects.map(p=>p.name),preferred.project);
  const project=snapshot.projects.find(p=>p.name===$('project').value);
  fill($('environment'),(project?.environments||[]).map(e=>e.name),preferred.environment);renderEntries();
 }
 function renderEntries(){
  const s=scope(),env=snapshot.projects.find(p=>p.name===s.project)?.environments.find(e=>e.name===s.environment);
  const entries=env?[...Object.entries(env.variables).map(([name,value])=>({name,value,kind:'variable'})),...env.secrets.map(name=>({name,kind:'secret'}))]:[];
  const q=$('search').value.toLowerCase();$('entries').replaceChildren();
  for(const item of entries.filter(e=>e.name.toLowerCase().includes(q)).sort((a,b)=>a.name.localeCompare(b.name))){
   const row=node('div',undefined,'entry-row'),copy=node('div',undefined,'entry-copy'),actions=node('div',undefined,'entry-actions');
   copy.append(node('div',item.name,'entry-name'),node('div',item.kind==='secret'?'Secret · ••••••':item.value,'entry-value'));
   const edit=node('button','Edit','button'),remove=node('button','Delete','button');edit.type=remove.type='button';
   edit.addEventListener('click',()=>openEditor(item));remove.addEventListener('click',()=>{if(confirm('Delete '+item.name+' from '+s.project+' / '+s.environment+'?'))mutate({operation:'remove_entry',...s,kind:item.kind,name:item.name});});
   actions.append(edit,remove);row.append(copy,actions);$('entries').append(row);
  }
  $('empty').hidden=$('entries').children.length>0;controls();
 }
 async function request(action,body={}){
  const token=await Clerk.session.getToken();
  const res=await fetch(config.api+action,{method:'POST',redirect:'manual',credentials:'omit',headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(20000)});
  if(!res.ok){let code='request_failed';try{code=(await res.json()).error||code;}catch{}throw Error(code);}
  return res;
 }
 async function load(preferred=scope(),message=''){
  busy=true;controls();try{
   snapshot=await (await request('inventory')).json();available=snapshot.state==='ready';
   $('initialize').hidden=snapshot.state!=='uninitialized';$('manager').hidden=!available;
   if(available){render(preferred);say(message);}else say('No configuration has been initialized.');
  }catch(error){available=false;$('initialize').hidden=true;$('manager').hidden=false;
   say(error.message==='configuration_lost'?'Configuration is missing. Restore the encrypted backup before making changes.':message?message+' Reload to verify.':'Configuration unavailable. Reload to try again.');}
  finally{busy=false;controls();}
 }
 async function mutate(change,preferred=scope()){
  if(busy||!available)return;busy=true;controls();
  try{await request('mutate',{etag:snapshot.etag,change});clearEditor();$('import-value').value='';await load(preferred,'Saved.');}
  catch(e){
   if(e.message==='configuration_name_conflict')say('That name already exists.');
   else if(e.message==='configuration_invalid')say('Invalid configuration. Check the name and value format.');
   else{available=false;say(e.message==='configuration_conflict'?'Configuration changed. Reload before saving again.':'Save not confirmed. Reload and check before trying again.');}
  }finally{busy=false;controls();}
 }
 function openEditor(item){
  editing=item||null;$('editor-title').textContent=item?'Edit '+item.name:'Add entry';
  $('editor-scope').textContent=scope().project+' / '+scope().environment;
  $('kind').value=item?.kind||'variable';$('name').value=item?.name||'';
  $('value').value=item?.kind==='variable'?item.value:'';valueRequirement();
  $('editor').hidden=false;controls();(item?$('value'):$('name')).focus();
 }
 function clearInputs(){clearEditor();$('import-value').value='';}
 $('project').addEventListener('change',()=>{clearInputs();render({project:$('project').value,environment:''});});
 $('environment').addEventListener('change',()=>{clearInputs();renderEntries();});
 $('search').addEventListener('input',renderEntries);
 $('add').addEventListener('click',()=>openEditor(null));$('cancel').addEventListener('click',clearEditor);
 function valueRequirement(){$('secret-hint').hidden=$('kind').value!=='secret';$('value').required=$('kind').value==='secret';}
 $('kind').addEventListener('change',valueRequirement);
 $('editor').addEventListener('submit',e=>{e.preventDefault();if($('kind').value==='secret'&&!$('value').value){say('Enter a new secret value.');return;}mutate({operation:'set_entry',...scope(),mode:editing?'replace':'create',entry:{kind:$('kind').value,name:$('name').value,value:$('value').value}});});
 function askName(label,current=''){
  const name=prompt(label,current)?.trim();
  if(!name)return null;
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)){say('Use letters, numbers, dots, underscores or hyphens.');return null;}
  return name;
 }
 $('create-project').onclick=()=>{const name=askName('Project name');if(name)mutate({operation:'create_project',project:name},{project:name,environment:''});};
 $('rename-project').onclick=()=>{const s=scope(),name=askName('Rename '+s.project,s.project);if(name&&name!==s.project&&confirm('Renaming may affect existing configuration references. Continue?'))mutate({operation:'rename_project',project:s.project,name},{project:name,environment:s.environment});};
 $('remove-project').onclick=()=>{const {project}=scope();if(confirm('Delete '+project+' and all of its environments?'))mutate({operation:'remove_project',project});};
 $('create-environment').onclick=()=>{const {project}=scope(),name=askName('Environment name');if(name)mutate({operation:'create_environment',project,environment:name},{project,environment:name});};
 $('rename-environment').onclick=()=>{const s=scope(),name=askName('Rename '+s.environment,s.environment);if(name&&name!==s.environment&&confirm('Renaming may affect existing configuration references. Continue?'))mutate({operation:'rename_environment',...s,name},{project:s.project,environment:name});};
 $('remove-environment').onclick=()=>{const s=scope();if(confirm('Delete '+s.project+' / '+s.environment+' and all of its entries?'))mutate({operation:'remove_environment',...s});};
 $('import-form').addEventListener('submit',e=>{
  e.preventDefault();let entries;try{entries=JSON.parse($('import-value').value);if(!Array.isArray(entries)||!entries.length)throw Error();}catch{say('Enter a JSON array of configuration entries.');return;}
  const s=scope();if(confirm('Import '+entries.length+' entries into '+s.project+' / '+s.environment+'? Existing entries of the same type and name will be replaced.'))mutate({operation:'import_entries',...s,entries});
 });
 $('export').onclick=async()=>{if(busy||!available)return;busy=true;controls();try{
  const blob=await (await request('export')).blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='configuration.age';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);say('Encrypted file exported.');
 }catch{say('Export failed.');}finally{busy=false;controls();}};
 $('reload').onclick=()=>{clearInputs();load();};
 $('initialize').onclick=async()=>{if(busy)return;busy=true;controls();try{await request('initialize');await load(scope(),'Initialized.');}catch{say('Initialization not confirmed. Reload and check configuration.');$('initialize').hidden=true;$('manager').hidden=false;}finally{busy=false;controls();}};
 $('signin').href=config.signIn;
 const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
 clerk.onerror=()=>say('Clerk is unavailable.');
 clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){$('signin').hidden=false;say('Sign in to manage configuration.');return;}$('manager').hidden=false;await load();}catch{say('Owner session could not be verified.');}};
 document.head.appendChild(clerk);
 `,
 });
}
