import test from 'node:test';
import assert from 'node:assert/strict';
import {arrayChoices,describeRunForm,initialValues,collectRunInputs,fieldChoices,fieldPlaceholder,selectedArrayValues} from '../frontend/run-form.ts';
const form=describeRunForm({inputs:{
 urls:{type:'array',items:{type:'string'},required:true,minItems:1},
 media:{type:'array',items:{type:'string',enum:['video','audio','subtitles']},minItems:1,default:['video']},
 path:{type:'string',required:true,minLength:1,examples:['/Storage/Folder']},
 tool:{type:'string',enum:['aria2','PikPak','115 Open'],default:'aria2'},
 choice:{type:'string',enum:['','TCP']},
 minutes:{type:'integer',minimum:1,maximum:300,default:60},
 ratio:{type:'number',default:0},
 enabled:{type:'boolean',default:false},date:{type:'string',format:'date'},
 note:{type:'string'},consent:{type:'boolean',const:true}
}});
test('Published form preserves original enum values and presence, not label or placeholder values',()=>{
 const values=initialValues(form);
 assert.equal(values.path?.text,'');assert.equal(values.path?.supplied,false);
 assert.equal(fieldPlaceholder(form.fields.find(f=>f.key==='path')!.shape),'/Storage/Folder');
 assert.equal(fieldPlaceholder(form.fields.find(f=>f.key==='minutes')!.shape),'1–300');
 assert.deepEqual(fieldChoices(form.fields.find(f=>f.key==='tool')!.shape).map(c=>c.label),['Aria2','PikPak','115 Open']);
 assert.deepEqual(fieldChoices(form.fields.find(f=>f.key==='choice')!.shape).map(c=>c.label),['Not supplied','Empty string','TCP']);
 Object.assign(values,{urls:{text:'a\nb',supplied:true},path:{text:'/download',supplied:true},
 tool:{text:'2',supplied:true},choice:{text:'1',supplied:true},date:{text:'2028-02-29',supplied:true},note:{text:'',supplied:true}});
 assert.deepEqual(collectRunInputs(form,values),{urls:['a','b'],media:['video'],path:'/download',tool:'PikPak',choice:'',minutes:60,ratio:0,enabled:false,date:'2028-02-29',note:'',consent:true});
});
test('restore original inputs without injecting unrelated optional values',()=>{
 const values=initialValues(form,{urls:['a'],path:'/download',tool:'aria2',note:'',enabled:false});
 assert.equal(values.note?.supplied,true);assert.equal(values.ratio?.text,'');
 assert.deepEqual(collectRunInputs(form,values),{urls:['a'],path:'/download',tool:'aria2',note:'',enabled:false,consent:true});
});
test('unsupported or file-capable contracts cannot fall through to an empty admission',()=>{
 for(const iface of [{inputs:{opaque:{type:'object'}}},{top_level_file:{required:true},inputs:{}},{available:false,reason:'unsupported'}]){
  const f=describeRunForm(iface);assert.ok(f.unavailableReason);assert.throws(()=>collectRunInputs(f,{}));
 }
 const f=describeRunForm({inputs:{array:{type:'array',items:{type:'string'},default:['a\nb']}}});
 assert.ok(f.unavailableReason);
});

test('enum arrays preserve default, explicit empty, and received machine values',()=>{
 const defaults=initialValues(form);
 assert.deepEqual(collectRunInputs(form,defaults).media,['video']);
 defaults.media={text:'[]',supplied:true};
 assert.deepEqual(collectRunInputs(form,defaults).media,[]);
 const omitted=initialValues(form,{});
 assert.deepEqual(selectedArrayValues(omitted.media),['video']);
 assert.equal(Object.hasOwn(collectRunInputs(form,omitted),'media'),false);
 const recovered=initialValues(form,{media:['subtitles','audio','audio'],urls:['b','a','a']});
 assert.deepEqual(collectRunInputs(form,recovered).media,['subtitles','audio','audio']);
 assert.deepEqual(collectRunInputs(form,recovered).urls,['b','a','a']);
 const unusual=describeRunForm({inputs:{pick:{type:'array',items:{type:'string',enum:['','with\nnewline']},default:['']}}});
 assert.deepEqual(collectRunInputs(unusual,initialValues(unusual)),{pick:['']});
});

test('enum arrays that need repeated selections retain the multiline control',()=>{
 const f=describeRunForm({inputs:{
  picks:{type:'array',items:{type:'string',enum:['item']},minItems:2,required:true},
  preset:{type:'array',items:{type:'string',enum:['a','b']},default:['a','a']},
 }});
 assert.equal(f.unavailableReason,'');
 assert.deepEqual(f.fields.map(({shape})=>arrayChoices(shape)),[undefined,undefined]);
 const values=initialValues(f);
 values.picks={text:'item\nitem',supplied:true};
 assert.deepEqual(collectRunInputs(f,values),{picks:['item','item'],preset:['a','a']});
 const unrepresentable=describeRunForm({inputs:{picks:{type:'array',items:{type:'string',enum:['']},minItems:2}}});
 assert.match(unrepresentable.unavailableReason,/Workflow MCP/);
});
