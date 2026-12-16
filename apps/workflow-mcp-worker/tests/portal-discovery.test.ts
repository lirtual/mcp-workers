import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewedPortalReadTools,reviewedPortalWriteTools} from '../src/portal-discovery.ts';
import {toolSchemaDigest} from '../src/plan.ts';
import {PRODUCTION_PORTAL_ENDPOINT} from '../src/mcp-public-fetch.ts';
import {REVIEWED_DISPATCH_TOOL} from '../src/mcp-write-contract.ts';

const dispatch={name:REVIEWED_DISPATCH_TOOL,inputSchema:{type:'object',
  properties:{repo:{type:'string',minLength:3,maxLength:150},
    workflow:{type:'string',minLength:1,maxLength:128},
    ref:{type:'string',minLength:1,maxLength:200},
    inputs:{type:'object',propertyNames:{type:'string'},additionalProperties:{type:'string'}}},
  required:['repo','workflow','ref'],additionalProperties:false},
  annotations:{readOnlyHint:false,idempotentHint:false,destructiveHint:false}};

test('Portal discovery returns only explicitly reviewed maintained operations',async()=>{
  const result=await reviewedPortalWriteTools([dispatch,
    {...dispatch,name:'arbitrary_write'},
    {name:'arbitrary_read',inputSchema:{type:'object'},annotations:{readOnlyHint:true}}]);
  assert.deepEqual(result.map(x=>x.tool),[REVIEWED_DISPATCH_TOOL]);
  assert.equal(result[0].scope,'write');
  assert.equal(result[0].availability,'discovered_not_executed');
  assert.deepEqual(await reviewedPortalWriteTools([dispatch,dispatch]),[]);
});

test('Portal read discovery exposes exact read contract without granting or executing it',async()=>{
 const read={name:'catalog_lookup',inputSchema:{type:'object',properties:{q:{type:'string'}}},
  outputSchema:{type:'object'},annotations:{readOnlyHint:true,destructiveHint:false}};
 const result=await reviewedPortalReadTools([read,
  {...read,name:'not_read',annotations:{readOnlyHint:false}},
  {...read,name:'destructive_read',annotations:{readOnlyHint:true,destructiveHint:true}},
  read]);
 assert.equal(result.length,0,'duplicate names remain unavailable instead of looking like two grantable tools');
 const exact=await reviewedPortalReadTools([read]);
 assert.equal(exact.length,1);assert.equal(exact[0].scope,'read');
 assert.equal(exact[0].endpoint,PRODUCTION_PORTAL_ENDPOINT);
 assert.equal(exact[0].availability,'discovered_not_executed');
 assert.equal(exact[0].schema_digest,await toolSchemaDigest(read.inputSchema,read.outputSchema));
 assert.deepEqual(exact[0].arguments,{});
});

test('Workflow discovery excludes owner-only Configuration tools even when inventory is read-only',async()=>{
 const inventory={name:'configuration_inventory',inputSchema:{type:'object',properties:{}},
  annotations:{readOnlyHint:true,destructiveHint:false}};
 const mutate={name:'configuration_mutate',inputSchema:{type:'object',properties:{}},
  annotations:{readOnlyHint:false,destructiveHint:false}};
 const imported={name:'configuration_import',inputSchema:{type:'object',properties:{}},
  annotations:{readOnlyHint:false,destructiveHint:false}};
 const ordinary={name:'database_lookup',inputSchema:{type:'object',properties:{}},
  annotations:{readOnlyHint:true,destructiveHint:false}};
 const read=await reviewedPortalReadTools([inventory,ordinary]);
 assert.deepEqual(read.map(x=>x.tool),['database_lookup']);
 const write=await reviewedPortalWriteTools([dispatch,mutate,imported]);
 assert.deepEqual(write.map(x=>x.tool),[REVIEWED_DISPATCH_TOOL]);
});
