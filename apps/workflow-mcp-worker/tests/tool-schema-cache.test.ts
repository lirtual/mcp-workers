import assert from 'node:assert/strict';
import test from 'node:test';
import {z} from 'zod';
import {cacheToolInputSchemaJson} from '../src/tools.ts';

test('Standard Schema JSON projection is cached without changing Zod validation',async()=>{
 const schema=z.object({value:z.string().min(1)}).strict();
 const standard=(schema as unknown as {"~standard":{jsonSchema:{input:(options:{target:string})=>unknown};validate:(value:unknown)=>unknown}})["~standard"];
 const original=standard.jsonSchema.input;
 let conversions=0;
 standard.jsonSchema.input=function(options){conversions++;return original.call(this,options);};
 cacheToolInputSchemaJson(schema,'draft-2020-12');
 assert.equal(conversions,1);
 const first=standard.jsonSchema.input({target:'draft-2020-12'});
 const second=standard.jsonSchema.input({target:'draft-2020-12'});
 assert.equal(conversions,1);
 assert.strictEqual(first,second);
 const other=standard.jsonSchema.input({target:'draft-7'});
 assert.ok(other);
 assert.equal(conversions,2);
 const invalid=await standard.validate({value:''}) as {issues?:unknown[]};
 assert.ok(invalid.issues?.length);
});
