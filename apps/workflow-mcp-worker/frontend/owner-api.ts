/** Browser transport for the existing Owner API. Authorization stays on the Worker. */
export interface OwnerConfig {sdk:string;key:string;signIn:string;api:string;nonce?:string}
export interface ClerkClient {
  load:()=>Promise<void>;
  isSignedIn?:boolean;
  session?:{getToken:()=>Promise<string|null>};
}
export type OwnerCall = <T>(path:string,body?:Record<string,unknown>)=>Promise<T>;
export class OwnerApiError extends Error {
  readonly status:number;readonly code:string;readonly field?:string;
  constructor(status:number,code:string,field?:string){super(code);this.status=status;this.code=code;this.field=field;}
}
export function ownerCall(config:Pick<OwnerConfig,'api'>,getToken:()=>Promise<string|null>,request:typeof fetch=fetch):OwnerCall{
  return async <T>(path:string,body:Record<string,unknown>={}):Promise<T>=>{
    const token=await getToken();
    if(!token)throw new OwnerApiError(401,'unauthorized');
    const response=await request(config.api+path,{
      method:'POST',redirect:'manual',credentials:'omit',
      headers:{Authorization:'Bearer '+token,'Content-Type':'application/json'},
      body:JSON.stringify(body),signal:AbortSignal.timeout(15000),
    });
    if(response.type==='opaqueredirect'||response.status>=300&&response.status<400)throw new OwnerApiError(response.status,'unexpected_redirect');
    const result=await response.json();
    if(!response.ok){
      const error=result&&typeof result==='object'?result as Record<string,unknown>:{};
      throw new OwnerApiError(response.status,typeof error.error==='string'?error.error:'request_failed',typeof error.field==='string'?error.field:undefined);
    }
    return result as T;
  };
}
