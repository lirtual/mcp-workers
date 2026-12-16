// The release uploader accepts ordinary Worker modules, not a second asset deployment.
import {readFile,readdir,writeFile,rename} from 'node:fs/promises';
const dir=new URL('../.build/portal/',import.meta.url);
const files=await readdir(new URL('assets/',dir),{withFileTypes:true});
const types={js:'application/javascript; charset=utf-8',css:'text/css; charset=utf-8',woff2:'font/woff2'};
const assets=Object.create(null);
for(const file of files.sort((a,b)=>a.name.localeCompare(b.name))){
  if(!file.isFile()||!/^[-\w]+-[\w-]+\.(js|css|woff2)$/.test(file.name))throw Error('Unexpected Portal build output: '+file.name);
  const ext=file.name.split('.').at(-1);
  const body=await readFile(new URL('assets/'+file.name,dir));
  assets['/assets/'+file.name]={type:types[ext],body:ext==='woff2'?body.toString('base64'):body.toString('utf8'),binary:ext==='woff2'};
}
const html=await readFile(new URL('index.html',dir),'utf8');
const referenced=[...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(match=>match[1]);
if(!referenced.some(path=>assets[path]?.type===types.js)||!referenced.some(path=>assets[path]?.type===types.css)||referenced.some(path=>!Object.hasOwn(assets,path)))throw Error('Incomplete Portal entry resources');
const output=new URL('../.build/portal-assets.ts',import.meta.url);
const temp=new URL('portal-assets.tmp',output);
await writeFile(temp,'// Generated from the current Vite build; do not commit.\nexport const portalHtml='+JSON.stringify(html)+';\nexport const portalAssets:Record<string,{type:string;body:string;binary:boolean}>='+JSON.stringify(assets)+';\n');
await rename(temp,output);
