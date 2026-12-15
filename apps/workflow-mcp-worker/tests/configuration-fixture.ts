export class MemoryBucket {
 objects=new Map<string,{etag:string;bytes:Uint8Array}>();
 sequence=0; failRead=false; failBackup=false; failCurrent=false; failMarker=false; loseCurrentAck=false;
 async head(key:string){if(this.failRead)throw Error('private storage exception');return this.objects.get(key)??null;}
 async list(options:{prefix:string;limit:number}){if(this.failRead)throw Error('private storage exception');return {objects:[...this.objects.keys()].filter(k=>k.startsWith(options.prefix)).slice(0,options.limit)};}
 async get(key:string){
  if(this.failRead)throw Error('private storage exception');
  const item=this.objects.get(key);
  return item?{etag:item.etag,size:item.bytes.length,arrayBuffer:async()=>item.bytes.slice().buffer}:null;
 }
 async put(key:string,bytes:Uint8Array,options?:{onlyIf?:{etagMatches?:string;etagDoesNotMatch?:string}}){
  if(this.failMarker&&key.endsWith('/initialized'))throw Error('marker unavailable');
  if(this.failBackup&&key.includes('/previous/'))throw Error('private backup exception');
  if(this.failCurrent&&key.endsWith('/current.age'))throw Error('private current exception');
  const current=this.objects.get(key), condition=options?.onlyIf;
  if(condition?.etagMatches!==undefined&&current?.etag!==condition.etagMatches)return null;
  if(condition?.etagDoesNotMatch==='*'&&current)return null;
  const etag=(++this.sequence).toString(16).padStart(32,'0');
  this.objects.set(key,{etag,bytes:bytes.slice()});
  if(this.loseCurrentAck&&key.endsWith('/current.age'))throw Error('write acknowledgement lost');
  return {etag};
 }
}
