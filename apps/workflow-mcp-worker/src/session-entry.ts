/** Public Web Session identity belongs to the reviewed Action, not its caller or Slot. */
export const WEB_SESSION_PATHS=new Set([
 '.github/workflows/chrome.yml','.github/workflows/code-server.yml','.github/workflows/openlist.yml',
]);
export const UBUNTU_SESSION_PATH='.github/workflows/ubuntu.yml';
export function sessionService(path:string):string|null{
 if(!WEB_SESSION_PATHS.has(path)&&path!==UBUNTU_SESSION_PATH)return null;
 return /^\.github\/workflows\/([a-z][a-z0-9-]*)\.yml$/.exec(path)?.[1]??null;
}
export function validSessionDomain(domain:unknown):domain is string{
 return typeof domain==='string'&&domain.length<=220&&
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/.test(domain);
}
export function sessionEntryOrigin(path:string,domain:unknown):string|null{
 const service=sessionService(path);
 return service&&validSessionDomain(domain)?'https://'+service+'.'+domain:null;
}

// Temporary migration compatibility: remove Quick Tunnel acceptance after
// the executor cutover and physical termination of remaining old Sessions.
const LEGACY_ORIGIN=/^https:\/\/[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.trycloudflare\.com$/;
export function validSessionLocator(value:unknown,domain:unknown,path?:string):value is string{
 if(typeof value!=='string'||value.length>180)return false;
 const origin=value.endsWith('/')?value.slice(0,-1):value;
 if(LEGACY_ORIGIN.test(origin))return true;
 if(path!==undefined)return origin===sessionEntryOrigin(path,domain);
 return [...WEB_SESSION_PATHS].some(p=>origin===sessionEntryOrigin(p,domain));
}
