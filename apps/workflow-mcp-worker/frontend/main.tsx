import {createRoot} from 'react-dom/client';
import {CSPProvider} from '@base-ui/react/csp-provider';
import {Portal} from './Portal';
import {PortalController} from './portal-controller';
import {ownerCall,type OwnerConfig} from './owner-api';
import {loadClerk} from './clerk';
import {themeStyles} from '@mcp-workers/ui';
import './theme.css';
const root=createRoot(document.getElementById('root')!);
const status=(message:string)=>root.render(<main className="mx-auto max-w-md space-y-3 px-4 py-8"><p role="status">{message}</p></main>);
async function start(){
  try{
    const config=JSON.parse(document.getElementById('owner-config')?.textContent??'null') as OwnerConfig|null;
    if(!config)throw Error('Owner page configuration is unavailable.');
    const style=document.createElement('style');
    if(config.nonce)style.nonce=config.nonce;
    style.textContent=themeStyles;document.head.append(style);
    status('Loading workflows…');
    const clerk=await loadClerk(config);
    if(clerk.isSignedIn!==true){
      root.render(<main className="mx-auto max-w-md space-y-4 px-4 py-8"><p role="status">Sign in to manage workflows.</p><a className="inline-flex min-h-11 items-center rounded-lg bg-primary px-4 text-primary-foreground" href={config.signIn}>Sign in with Clerk</a></main>);return;
    }
    const call=ownerCall(config,async()=>clerk.session?.getToken()??null);
    root.render(<CSPProvider nonce={config.nonce}><Portal controller={new PortalController(call,sessionStorage)}/></CSPProvider>);
  }catch(e){status(e instanceof Error?e.message:'Owner session could not be verified.');}
}
if(document.documentElement.dataset.portalAssetsFailed!=='true')void start();
