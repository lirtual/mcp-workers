import {configurationEntryNamePattern} from './contract.ts';
import {renderPage} from '@mcp-workers/ui';
import {CLERK_BROWSER_SDK,CLERK_PUBLISHABLE_KEY} from '@mcp-workers/portal-auth/clerk-public';

export function configurationPage(nonce:string,signIn:string,legacyNavigation?:{html:string;styles:string}){
 const config=JSON.stringify({sdk:CLERK_BROWSER_SDK,key:CLERK_PUBLISHABLE_KEY,signIn,api:'/owner-api/configuration/'});
 return renderPage({title:'Configuration',heading:'Configuration',width:'wide',nonce,noReferrer:true,
 styles:`
 ${legacyNavigation?.styles??''}
 body{padding-top:24px}.wide main{max-width:560px}${legacyNavigation?'body>main>header{display:none}':''}
 @media(max-width:760px){body{padding:16px var(--space) 32px;padding-top:max(16px,env(safe-area-inset-top))}}
 .toolbar,.scope-row,.entry-row,.entry-actions{display:flex;align-items:center;gap:8px}
 .scope{display:grid;gap:12px}.scope label{display:block;font-size:14px;margin-bottom:6px}.scope-row select{flex:1}
 .scope-menu{position:relative;flex:none}.scope-menu summary{list-style:none;background:var(--surface);font-size:20px}.scope-menu summary::-webkit-details-marker{display:none}
 .scope-menu .menu{position:absolute;z-index:2;right:0;top:48px;min-width:170px;padding:6px;background:var(--bg);border:1px solid var(--border);border-radius:var(--radius);box-shadow:0 6px 20px #0002}
 .menu button{display:block;min-height:44px;width:100%;text-align:left;background:transparent;border:0;border-radius:10px;padding:8px 12px;color:var(--fg);cursor:pointer}.menu button:hover{background:var(--surface)}
 .empty-state{text-align:center;padding:28px 12px}.empty-state h2{margin:0 0 8px}.empty-state p{margin:0 auto 16px}
 .toolbar{justify-content:space-between;margin:20px 0 12px}.toolbar .field{flex:1}.toolbar .button{flex:none}
 .entry-row{justify-content:space-between;border-bottom:1px solid var(--border);padding:12px 0}.entry-copy{min-width:0;flex:1}.entry-value{white-space:pre-wrap;overflow-wrap:anywhere;color:var(--muted);font-size:14px}.entry-actions{flex:none}.entry-actions .button{border:0}.entry-name{font-weight:600}
 dialog{width:min(500px,calc(100% - 32px));max-height:calc(100% - 32px);overflow:auto;padding:20px;border:1px solid var(--border);border-radius:24px;background:var(--bg);color:var(--fg)}
 dialog::backdrop{background:rgba(0,0,0,.48)}dialog:not([open]){display:none}dialog label,#import-form label{display:grid;gap:6px;margin-top:12px}dialog textarea,#import-form textarea{min-height:108px}
 #export-row{margin-top:24px;padding-top:12px;border-top:1px solid var(--border)}#export-row p{margin:8px 0 0}#empty{margin-top:12px}
 @media(max-width:520px){.entry-actions{gap:0}.entry-actions .button{padding:8px}}
 `,
 content:`
 ${legacyNavigation?.html??''}
 <p id="status" class="status" role="status" aria-live="polite">Loading configuration…</p>
 <a id="signin" class="button primary" hidden>Sign in with Clerk</a>
 <button class="button primary" id="initialize" hidden>Initialize configuration</button>
 <button class="button" id="reload" hidden>Reload</button>
 <section id="manager" hidden>
 <section id="no-project" class="empty-state" hidden><h2>Create your first project</h2><p>Manage variables and secrets for your projects.</p><button class="button primary" id="first-project">Create project</button></section>
 <div class="scope" id="scope" hidden>
 <div><label for="project">Project</label><div class="scope-row"><select id="project" class="field"></select><details class="scope-menu"><summary class="icon-button" aria-label="Manage project">⋯</summary><div class="menu"><button id="create-project">Add project</button><button id="rename-project">Rename</button><button id="remove-project">Delete</button></div></details></div></div>
 <div id="environment-row" hidden><label for="environment">Environment</label><div class="scope-row"><select id="environment" class="field"></select><details class="scope-menu"><summary class="icon-button" aria-label="Manage environment">⋯</summary><div class="menu"><button id="create-environment">Add environment</button><button id="rename-environment">Rename</button><button id="remove-environment">Delete</button></div></details></div></div>
 </div>
 <section id="no-environment" class="empty-state" hidden><h2>Create an environment</h2><p id="environment-hint"></p><button class="button primary" id="first-environment">Create environment</button></section>
 <section id="entry-manager" hidden>
 <section id="no-entries" class="empty-state" hidden><h2>No configuration yet</h2><p>Add a variable or secret to this environment.</p><button class="button primary" id="first-entry">Add entry</button></section>
 <div id="entry-list" hidden><div class="toolbar"><input class="field" id="search" type="search" aria-label="Search configuration names" placeholder="Search configuration"><button class="button primary" id="add">Add entry</button></div><div id="entries"></div><p id="empty" hidden>No matching entries.</p></div>
 <details><summary>Import entries</summary><form id="import-form" autocomplete="off"><label>JSON entries<textarea id="import-value" class="field" spellcheck="false" autocomplete="off" placeholder='[{"kind":"variable","name":"REGION","value":"example"}]'></textarea></label><button class="button" id="import" type="submit">Import into selected environment</button></form></details>
 </section>
 <div id="export-row"><button class="button" id="export">Export encrypted file</button><p>Includes all projects and environments.</p></div>
 <dialog id="scope-dialog" aria-labelledby="scope-title"><form id="scope-form"><h2 id="scope-title"></h2><p id="scope-context"></p><label>Name<input class="field" id="scope-name" required maxlength="64" autocomplete="off" autocapitalize="off" spellcheck="false"></label><p id="scope-feedback" role="status"></p><div class="actions"><button type="button" class="button" id="scope-cancel">Cancel</button><button type="submit" class="button primary" id="scope-submit">Create</button></div></form></dialog>
 <dialog id="editor" aria-labelledby="editor-title"><form id="entry-form" autocomplete="off"><h2 id="editor-title">Add entry</h2><p id="editor-scope"></p>
 <label>Type<select id="kind" class="field"><option value="variable">Variable</option><option value="secret">Secret</option></select></label>
 <label>Name<input class="field" id="name" pattern="${configurationEntryNamePattern.source.slice(1,-1)}" title="Use letters, digits or underscores; start with a letter or underscore." placeholder="e.g. apiKey" maxlength="128" required autocomplete="off" autocapitalize="off" spellcheck="false"></label>
 <label>Value<textarea class="field" id="value" autocomplete="off" spellcheck="false"></textarea></label><p id="secret-hint" hidden>Enter a new value. The existing secret is not displayed.</p><p id="entry-feedback" role="status"></p>
 <div class="actions"><button type="button" class="button" id="cancel">Cancel</button><button type="submit" class="button primary">Save</button></div></form></dialog>
 </section>`,
 script:`
 const config=${config};
 const $=id=>document.getElementById(id),status=$('status');
 let snapshot={etag:null,projects:[]},busy=false,available=false,editing=null,scopeEdit=null;
 function say(s){status.textContent=s;if($('scope-dialog').open)$('scope-feedback').textContent=s;if($('editor').open)$('entry-feedback').textContent=s;}
 function closeMenus(){for(const menu of document.querySelectorAll('.scope-menu'))menu.open=false;}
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
  for(const id of ['rename-environment','remove-environment','add','first-entry','import','search'])$(id).disabled=locked||!s.environment;
  $('export').disabled=locked||snapshot.etag===null;$('reload').disabled=busy;$('initialize').disabled=busy;
  if(editing){$('kind').disabled=true;$('name').disabled=true;}
 }
 function clearEditor(){if($('editor').open)$('editor').close();$('value').value='';$('name').value='';editing=null;controls();}
 function clearScopeEditor(){if($('scope-dialog').open)$('scope-dialog').close();scopeEdit=null;}
 function render(preferred=scope()){
  fill($('project'),snapshot.projects.map(p=>p.name),preferred.project);
  const project=snapshot.projects.find(p=>p.name===$('project').value);
  fill($('environment'),(project?.environments||[]).map(e=>e.name),preferred.environment);
  $('no-project').hidden=Boolean(project);$('scope').hidden=!project;
  $('environment-row').hidden=!$('environment').value;
  $('no-environment').hidden=!project||Boolean($('environment').value);
  $('environment-hint').textContent=project?'Organize configuration for '+project.name+'.':'';
  $('entry-manager').hidden=!$('environment').value;renderEntries();
 }
 function renderEntries(){
  const s=scope(),env=snapshot.projects.find(p=>p.name===s.project)?.environments.find(e=>e.name===s.environment);
  const entries=env?[...Object.entries(env.variables).map(([name,value])=>({name,value,kind:'variable'})),...env.secrets.map(name=>({name,kind:'secret'}))]:[];
  $('no-entries').hidden=entries.length>0;$('entry-list').hidden=entries.length===0;const q=$('search').value.toLowerCase();$('entries').replaceChildren();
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
   $('initialize').hidden=snapshot.state!=='uninitialized';$('manager').hidden=!available;$('reload').hidden=true;
   if(available){render(preferred);say(message);}else say('No configuration has been initialized.');
  }catch(error){available=false;$('initialize').hidden=true;$('manager').hidden=true;$('reload').hidden=false;
   say(error.message==='configuration_lost'?'Configuration is missing. Restore the encrypted backup before making changes.':message?message+' Reload to verify.':'Configuration unavailable. Reload to try again.');}
  finally{busy=false;controls();}
 }
 async function mutate(change,preferred=scope()){
  if(busy||!available)return;busy=true;controls();
  try{await request('mutate',{etag:snapshot.etag,change});clearEditor();clearScopeEditor();$('import-value').value='';await load(preferred,'Saved.');}
  catch(e){
   if(e.message==='configuration_name_conflict')say('That name already exists.');
   else if(e.message==='configuration_invalid')say('Invalid configuration. Check the name and value format.');
   else{available=false;clearEditor();clearScopeEditor();$('manager').hidden=true;$('reload').hidden=false;say(e.message==='configuration_conflict'?'Configuration changed. Reload before saving again.':'Save not confirmed. Reload and check before trying again.');}
  }finally{busy=false;controls();}
 }
 function openEditor(item){
  editing=item||null;$('editor-title').textContent=item?'Edit '+item.name:'Add entry';
  $('editor-scope').textContent=scope().project+' / '+scope().environment;
  $('kind').value=item?.kind||'variable';$('name').value=item?.name||'';
  $('value').value=item?.kind==='variable'?item.value:'';valueRequirement();
  $('entry-feedback').textContent='';$('editor').showModal();controls();(item?$('value'):$('name')).focus();
 }
 function clearInputs(){clearEditor();clearScopeEditor();closeMenus();$('import-value').value='';$('search').value='';}
 $('project').addEventListener('change',()=>{clearInputs();render({project:$('project').value,environment:''});});
 $('environment').addEventListener('change',()=>{clearInputs();renderEntries();});
 $('search').addEventListener('input',renderEntries);
 $('add').onclick=$('first-entry').onclick=()=>openEditor(null);$('cancel').onclick=clearEditor;$('editor').addEventListener('cancel',e=>{e.preventDefault();if(!busy)clearEditor();});
 function valueRequirement(){$('secret-hint').hidden=$('kind').value!=='secret';$('value').required=$('kind').value==='secret';}
 $('kind').addEventListener('change',valueRequirement);
 $('entry-form').addEventListener('submit',e=>{e.preventDefault();if($('kind').value==='secret'&&!$('value').value){say('Enter a new secret value.');return;}mutate({operation:'set_entry',...scope(),mode:editing?'replace':'create',entry:{kind:$('kind').value,name:$('name').value,value:$('value').value}});});
 function openScopeEditor(kind,rename=false){
  if(busy||!available)return;closeMenus();const target=scope();scopeEdit={kind,rename,target};
  $('scope-title').textContent=(rename?'Rename ':'Create ')+kind;
  $('scope-context').textContent=kind==='environment'?'Project: '+target.project:rename?'Project: '+target.project:'';
  $('scope-name').value=rename?target[kind]:'';$('scope-submit').textContent=rename?'Save':'Create';
  $('scope-feedback').textContent=rename?'Renaming may affect existing configuration references.':'';
  $('scope-dialog').showModal();$('scope-name').focus();
 }
 $('scope-cancel').onclick=clearScopeEditor;
 $('scope-dialog').addEventListener('cancel',e=>{e.preventDefault();if(!busy)clearScopeEditor();});
 $('scope-form').addEventListener('submit',e=>{
  e.preventDefault();if(!scopeEdit||busy)return;const {kind,rename,target}=scopeEdit,name=$('scope-name').value.trim();
  if(!/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/.test(name)){say('Use letters, numbers, dots, underscores or hyphens.');return;}
  if(rename&&name===target[kind]){clearScopeEditor();return;}
  if(kind==='project')mutate(rename?{operation:'rename_project',project:target.project,name}:{operation:'create_project',project:name},{project:name,environment:rename?target.environment:''});
  else mutate(rename?{operation:'rename_environment',...target,name}:{operation:'create_environment',project:target.project,environment:name},{project:target.project,environment:name});
 });
 $('create-project').onclick=$('first-project').onclick=()=>openScopeEditor('project');
 $('rename-project').onclick=()=>openScopeEditor('project',true);
 $('remove-project').onclick=()=>{closeMenus();const {project}=scope();if(confirm('Delete '+project+' and all of its environments?'))mutate({operation:'remove_project',project});};
 $('create-environment').onclick=$('first-environment').onclick=()=>openScopeEditor('environment');
 $('rename-environment').onclick=()=>openScopeEditor('environment',true);
 $('remove-environment').onclick=()=>{closeMenus();const s=scope();if(confirm('Delete '+s.project+' / '+s.environment+' and all of its entries?'))mutate({operation:'remove_environment',...s});};
 document.addEventListener('click',e=>{for(const menu of document.querySelectorAll('.scope-menu[open]'))if(!menu.contains(e.target))menu.open=false;});
 $('import-form').addEventListener('submit',e=>{
  e.preventDefault();let entries;try{entries=JSON.parse($('import-value').value);if(!Array.isArray(entries)||!entries.length)throw Error();}catch{say('Enter a JSON array of configuration entries.');return;}
  const s=scope();if(confirm('Import '+entries.length+' entries into '+s.project+' / '+s.environment+'? Existing entries of the same type and name will be replaced.'))mutate({operation:'import_entries',...s,entries});
 });
 $('export').onclick=async()=>{if(busy||!available)return;busy=true;controls();try{
  const blob=await (await request('export')).blob(),url=URL.createObjectURL(blob),a=document.createElement('a');a.href=url;a.download='configuration.age';a.click();setTimeout(()=>URL.revokeObjectURL(url),1000);say('Encrypted file exported.');
 }catch{say('Export failed.');}finally{busy=false;controls();}};
 $('reload').onclick=()=>{clearInputs();load();};
 $('initialize').onclick=async()=>{if(busy)return;busy=true;controls();try{await request('initialize');await load(scope(),'Initialized.');}catch{say('Initialization not confirmed. Reload and check configuration.');$('initialize').hidden=true;$('manager').hidden=true;$('reload').hidden=false;}finally{busy=false;controls();}};
 $('signin').href=config.signIn;
 const clerk=document.createElement('script');clerk.src=config.sdk;clerk.crossOrigin='anonymous';clerk.setAttribute('data-clerk-publishable-key',config.key);
 clerk.onerror=()=>say('Clerk is unavailable.');
 clerk.onload=async()=>{try{await Clerk.load();if(Clerk.isSignedIn!==true){$('signin').hidden=false;say('Sign in to manage configuration.');return;}await load();}catch{say('Owner session could not be verified.');}};
 document.head.appendChild(clerk);
 `,
 });
}
