import {test} from 'node:test';
import assert from 'node:assert/strict';
import {Script} from 'node:vm';
import {handleConfigurationRequest,CONFIGURATION_ORIGIN} from '../src/owner.ts';
test('Configuration has an independent root page without Workflow navigation or credentials',async()=>{
 const response=await handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN),{});
 assert.equal(response.status,200);
 assert.equal(response.headers.get('cache-control'),'no-store');
 assert.match(response.headers.get('content-security-policy')??'',/frame-ancestors 'none'/);
 const html=await response.text();
 assert.match(html,/<header><h1>Configuration<\/h1><\/header>/);assert.doesNotMatch(html,/<span class="page-label">/);assert.match(html,/id="project"/);
 assert.match(html,/Export encrypted file/);assert.match(html,/Sign in with Clerk/);
 assert.doesNotMatch(html,/class="portal-nav"|workflow\.lirtual\.dpdns\.org/);
 const script=html.match(/<script[^>]*>([\s\S]*?)<\/script>/)?.[1];assert.ok(script);new Script(script);
});
test('HTTP management requires exact-origin Owner and does not expose the RPC read method',async()=>{
 const health=await handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN+'/health'),{});
 assert.equal(health.status,200);
 const api='/owner-api/configuration/inventory';
 const call=(origin:string)=>handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN+api,{method:'POST',headers:{origin,'content-type':'application/json'},body:'{}'}),{});
 assert.equal(CONFIGURATION_ORIGIN,'https://config.lirtual.dpdns.org');
 assert.equal((await call('https://configuration.lirtual.dpdns.org')).status,403);
 assert.equal((await call('https://workflow.lirtual.dpdns.org')).status,403);
 assert.equal((await call(CONFIGURATION_ORIGIN)).status,401);
 assert.equal((await handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN+'/mcp'),{})).status,503); // MCP defaults closed until separately configured
 for(const path of ['/read','/configuration'])assert.equal((await handleConfigurationRequest(new Request(CONFIGURATION_ORIGIN+path),{})).status,404);
 assert.equal((await handleConfigurationRequest(new Request('https://example.org/'),{})).status,404);
 assert.equal((await handleConfigurationRequest(new Request('https://configuration.lirtual.dpdns.org/'),{})).status,404);
});
