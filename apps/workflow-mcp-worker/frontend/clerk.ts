import type {ClerkClient,OwnerConfig} from './owner-api.ts';
export function loadClerk(config:OwnerConfig):Promise<ClerkClient>{
  return new Promise((resolve,reject)=>{
    const script=document.createElement('script');
    script.src=config.sdk;
    script.crossOrigin='anonymous';
    script.setAttribute('data-clerk-publishable-key',config.key);
    if(config.nonce)script.nonce=config.nonce;
    script.onerror=()=>reject(Error('Clerk is unavailable.'));
    script.onload=async()=>{
      try{
        const clerk=(window as Window&{Clerk?:ClerkClient}).Clerk;
        if(!clerk)throw Error('Clerk is unavailable.');
        await clerk.load();resolve(clerk);
      }catch{reject(Error('Owner session could not be verified.'));}
    };
    document.head.append(script);
  });
}
