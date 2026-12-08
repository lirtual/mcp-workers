import test from 'node:test';
import assert from 'node:assert/strict';
import {reviewedPortalWriteTools} from '../src/portal-discovery.ts';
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
