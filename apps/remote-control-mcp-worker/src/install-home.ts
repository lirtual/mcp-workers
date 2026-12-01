import { renderPage } from "@mcp-workers/ui";
/** Public onboarding page: it has no credential, live device list or remote operation. */
// Download must complete successfully before executing the HTTPS-origin script.
// Unlike `curl | sh`, this command cannot return success for an empty download.
const macosCommand = () => `sh -c 'set -eu; f=$(mktemp /tmp/rca-macos.XXXXXXXX); trap "rm -f $f" EXIT; code=$(curl -fSs --proto "=https" --tlsv1.2 --max-redirs 0 --max-time 30 -w "%{http_code}" https://rca.lirtual.dpdns.org/install-macos.sh -o "$f"); [ "$code" = 200 ] && [ -s "$f" ] || exit 1; sh "$f" < /dev/tty'`;
export function renderInstallHome(readiness: {windows: boolean; linux: boolean; macos?: boolean} = {windows:false,linux:false}): string {
  return renderPage({title:"Remote Control Agent · Install", label:"Remote Control Agent", heading:"Install your device", width:"wide",
    styles:`
[role=tablist]{display:flex;border-bottom:1px solid var(--border);gap:24px}
[role=tab]{font:inherit;cursor:pointer;min-height:44px;border:0;background:transparent;padding:12px 3px;color:var(--muted);border-bottom:2px solid transparent}
[role=tab][aria-selected=true]{color:var(--fg);border-bottom-color:var(--fg);font-weight:600}
[role=tabpanel]{padding:17px 0 0}
.command{background:var(--surface);border:1px solid var(--border);border-radius:calc(var(--radius) * 2);padding:22px 24px 25px;min-width:0}
.command-head{display:flex;align-items:center;justify-content:space-between;gap:12px;margin-bottom:20px}
.command-label{font-size:18px;font-weight:600;letter-spacing:-.02em;color:var(--fg)}
.command-scroll{max-width:100%;overflow-x:auto;overscroll-behavior-x:contain;scrollbar-width:thin}
.command-scroll code{display:block;width:max-content;max-width:none;font:clamp(14px,2.6vw,17px)/1.6 ui-monospace,SFMono-Regular,Consolas,monospace;white-space:pre;color:var(--fg);user-select:all}
button.copy{display:inline-flex;align-items:center;justify-content:center;width:44px;height:44px;flex:none;border:0;border-radius:10px;padding:8px;background:transparent;color:var(--fg);cursor:pointer}
button.copy:hover:not(:disabled){background:var(--icon-hover)}
button.copy svg{display:block;width:26px;height:26px;fill:none;stroke:currentColor;stroke-width:2.1;stroke-linecap:round;stroke-linejoin:round}
button.copy .icon-check{display:none}
button.copy[data-copied="true"] .icon-copy{display:none}
button.copy[data-copied="true"] .icon-check{display:block}
button.copy:disabled{opacity:.45;cursor:not-allowed}
@media(prefers-reduced-motion:no-preference){button.copy{transition:background-color .15s ease}}
#message{margin:8px 0 0;color:var(--muted);font-size:13px;line-height:1.4}
#message:empty{display:none}
ol{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:20px;list-style:none;padding:24px 0;margin:28px 0 23px;border-top:1px solid var(--border);border-bottom:1px solid var(--border)}
li{min-width:0;line-height:1.6;font-size:13px;color:var(--muted)}
li strong{color:var(--fg);display:block;font-size:14px;margin-bottom:3px}
@media(max-width:520px){
  .wide{min-height:100svh;display:flex;flex-direction:column}
  .wide main{margin:auto}
  [role=tablist]{gap:21px}
  [role=tab]{font-size:15px;padding:10px 2px}
  [role=tabpanel]{padding-top:14px}
  .command{border-radius:20px;padding:16px 17px 18px}
  .command-head{margin-bottom:12px}
  .command-label{font-size:15px}
  button.copy{width:44px;height:44px;padding:7px;border-radius:8px}
  button.copy svg{width:22px;height:22px}
  .command-scroll{overflow-x:visible}
  .command-scroll code{width:auto;max-width:100%;font-size:13px;line-height:1.6;white-space:normal;overflow-wrap:anywhere;word-break:normal}
  ol{grid-template-columns:1fr;gap:13px;margin:20px 0 12px;padding:18px 0}
  li{font-size:12.5px;line-height:1.5}
  li strong{font-size:13.5px;margin-bottom:2px}
}
`,
    content:`
<p>For a new installation, open the Agent authorization link in your browser. To update an existing Mac Agent, run <code>rca update</code> on that device; its identity and receipts stay in place.</p>
<div role="tablist" aria-label="Operating system"><button type="button" id="windows" role="tab" aria-controls="installer" aria-selected="false">Windows</button><button type="button" id="linux" role="tab" aria-controls="installer" aria-selected="false">Linux</button><button type="button" id="macos" role="tab" aria-controls="installer" aria-selected="false">macOS</button></div>
<section id="installer" role="tabpanel" aria-label="Install command"><div class="command"><div class="command-head"><span id="shell-label" class="command-label">PowerShell</span><button type="button" class="copy" id="copy" aria-label="Copy install command" title="Copy install command"><svg class="icon-copy" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><rect x="8" y="3" width="13" height="13" rx="2"></rect><rect x="3" y="8" width="13" height="13" rx="2"></rect></svg><svg class="icon-check" viewBox="0 0 24 24" aria-hidden="true" focusable="false"><path d="M4 12l5 5L20 6"></path></svg></button></div><div class="command-scroll"><code id="command"></code></div></div><div id="message" role="status" aria-live="polite"></div></section>
<ol role="list"><li><strong>1 · Install</strong>Choose permanent or temporary mode on macOS</li><li><strong>2 · Approve if new</strong>For first pairing, review the fingerprint and grant in your browser</li><li><strong>3 · Verify</strong>Confirm online status with a safe read</li></ol>
`,
    script:`
(()=>{'use strict';const cmds={windows:'& ([scriptblock]::Create((irm https://rca.lirtual.dpdns.org/install.ps1)))',linux:'curl -fsSL https://rca.lirtual.dpdns.org/install.sh | sh',macos:${JSON.stringify(macosCommand())}};
const ready={windows:${readiness.windows},linux:${readiness.linux},macos:${readiness.macos===true}};
const tabs={windows:document.getElementById('windows'),linux:document.getElementById('linux'),macos:document.getElementById('macos')};
const field=document.getElementById('command'),shellLabel=document.getElementById('shell-label'),message=document.getElementById('message'),copy=document.getElementById('copy');
let platform='windows';
let copyResetTimer;
function resetCopyFeedback(){
  clearTimeout(copyResetTimer);
  copy.removeAttribute('data-copied');
  copy.setAttribute('aria-label','Copy install command');
  copy.setAttribute('title','Copy install command');
}
function select(value){
  resetCopyFeedback();
  platform=value;
  shellLabel.textContent=value==='windows'?'PowerShell':'Shell';
  field.textContent=ready[value]?cmds[value]:'Not available';
  // Let narrow screens wrap at the URL path boundary, never inside .ps1/.sh.
  // Keep the command as plain text, with no inserted characters when copied.
  if(ready[value]){
    const boundary=cmds[value].indexOf('/install');
    const node=field.firstChild;
    if(boundary>=0&&node){
      field.insertBefore(document.createElement('wbr'),node.splitText(boundary+1));
    }
  }
  copy.disabled=!ready[value];
  for(const [name,tab] of Object.entries(tabs)){
    tab.setAttribute('aria-selected',String(name===value));
    tab.tabIndex=name===value?0:-1;
  }
  message.textContent=!ready[value]?'Installer not released.':'';
}
for(const [name,tab] of Object.entries(tabs)){
  tab.addEventListener('click',()=>select(name));
  tab.addEventListener('keydown',event=>{
    if(event.key==='ArrowLeft'||event.key==='ArrowRight'){
      event.preventDefault();
      const order=['windows','linux','macos']; const offset=event.key==='ArrowRight'?1:order.length-1; const other=order[(order.indexOf(name)+offset)%order.length];
      select(other);tabs[other].focus();
    }
  });
}
const detected=(navigator.userAgentData?.platform||navigator.platform||'').toLowerCase();
select(detected.includes('mac')?'macos':detected.includes('linux')?'linux':'windows');
copy.addEventListener('click',async()=>{
  if(!ready[platform])return;
  const requestedPlatform=platform;
  try{
    await navigator.clipboard.writeText(cmds[requestedPlatform]);
    if(platform!==requestedPlatform)return;
    resetCopyFeedback();
    copy.setAttribute('data-copied','true');
    copy.setAttribute('aria-label','Command copied');
    copy.setAttribute('title','Command copied');
    message.textContent='';
    copyResetTimer=setTimeout(resetCopyFeedback,1600);
  }catch{
    if(platform===requestedPlatform){
      resetCopyFeedback();
      message.textContent='Copy failed. Select the command manually.';
    }
  }
});
})();
`});
}
