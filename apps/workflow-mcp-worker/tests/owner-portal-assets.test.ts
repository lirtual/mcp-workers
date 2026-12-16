import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {isPortalAssetPath,WORKFLOW_OWNER_ORIGIN as origin} from '../src/owner-portal.ts';
import {handleOwnerUi} from '../src/owner-ui.ts';
import type {Env} from '../src/store.ts';
const get=(path:string,method='GET',host=origin)=>handleOwnerUi(new Request(host+path,{method}),{} as Env);
test('the generated entry and all same-version assets are served with the existing CSP and immutable hashed resources',async()=>{
 const page=await get('/'),html=await page.text(),csp=page.headers.get('content-security-policy')!;
 const nonce=html.match(/id="owner-config" nonce="([^"]+)"/)?.[1];
 assert.ok(nonce);assert.match(csp,new RegExp("'nonce-"+nonce+"'"));assert.match(csp,/frame-ancestors 'none'/);
 assert.doesNotMatch(csp,/unsafe-inline|unsafe-eval/);
 assert.equal(page.headers.get('cache-control'),'no-store');
 assert.match(html,/id="portal-assets-error"/);assert.match(html,/href="\/">Reload page/);
 assert.doesNotMatch(html,/MCP_ACCESS_TOKEN|WORKFLOW_GITHUB_DISPATCH_TOKEN|CLOUDFLARE_API_TOKEN/);
 const entries=[...html.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)].map(m=>m[1]!);
 assert.equal(entries.length,2);
 const css=entries.find(e=>e.endsWith('.css'))!;
 const cssResponse=await get(css);const cssBody=await cssResponse.text();
 const font=cssBody.match(/url\((?:["'])?(\/assets\/[^)"']+\.woff2)/)?.[1];
 assert.ok(font);
 for(const path of [...entries,font]){
  assert.equal(isPortalAssetPath(path),true);
  const asset=await get(path);assert.equal(asset.status,200);
  assert.equal(asset.headers.get('cache-control'),'public, max-age=31536000, immutable');
  assert.match(asset.headers.get('content-type')!,path.endsWith('.js')?/javascript/:path.endsWith('.css')?/css/:/font\/woff2/);
  assert.deepEqual(Buffer.from(await asset.arrayBuffer()),await readFile(new URL('../.build/portal'+path,import.meta.url)));
  const head=await get(path,'HEAD');assert.equal(head.status,200);assert.equal(await head.text(),'');
 }
 const second=await (await get('/')).text();assert.notEqual(second.match(/id="owner-config" nonce="([^"]+)"/)?.[1],nonce);
});
test('old or invalid asset paths never receive a different build, an API response or a cached error',async()=>{
 for(const path of ['/assets/index-old.js','/assets/index-old.css','/assets/toString','/assets/__proto__']){
  const response=await get(path);assert.equal(response.status,404);assert.equal(response.headers.get('cache-control'),'no-store');
 }
 assert.equal((await get('/favicon.ico')).status,204);
 assert.equal((await get('/assets/index-old.js','POST')).status,405);
 assert.equal((await get('/','GET','https://example.test')).status,404);
 assert.equal(isPortalAssetPath('/mcp'),false);assert.equal(isPortalAssetPath('/owner-api/inventory'),false);
});
