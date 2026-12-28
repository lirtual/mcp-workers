import test from 'node:test';
import assert from 'node:assert/strict';
import {assertPublicActionSyntax, compilePublicPlan, compilePlan,draftEmailTriggers,previewEmailTriggers,emailDefinitionSuggestion} from '../src/plan-compiler.ts';
import {PlanError} from '../src/plan.ts';
import {resolvePublicActionDefinition} from '../src/public-action-definition.ts';

const options = {receivingDomain:'inbound.example.org'};
const draft = (triggers: unknown[])=>({version:1,name:'Mail workflow',triggers,
  steps:[{id:'emit',uses:'result.emit',with:{data:{ref:'inputs.email.subject'}}}]});
const write = (triggers: unknown[], emailOptions = options)=>assertPublicActionSyntax(JSON.stringify({triggers}),emailOptions);
const bad = (code:string,path:string) => (e:unknown) => e instanceof PlanError && e.code===code && e.path===path;

test('explicit alias derives a published recipient, independent of Workflow name and source ID',async()=>{
  const {plan,digest}=await compilePublicPlan(draft([{type:'email',alias:'daily-report'}]),{},options);
  assert.deepEqual(plan.triggers,[{type:'email',alias:'daily-report',address:'workflow+daily-report@inbound.example.org'}]);
  const same=await compilePublicPlan({...draft([{type:'email',id:'incoming',alias:'daily-report'}]),name:'Renamed'}, {},options);
  assert.equal(same.plan.triggers?.[0]?.type==='email'&&same.plan.triggers[0].address,'workflow+daily-report@inbound.example.org');
  const republish=await compilePublicPlan(draft([{type:'email',alias:'daily-report'}]),{},options);
  assert.equal(republish.digest,digest);
  const moved=await compilePublicPlan(draft([{type:'email',alias:'daily-report'}]),{},{receivingDomain:'new.example.org'});
  assert.notEqual(moved.digest,digest);
  assert.equal(moved.plan.triggers?.[0]?.type==='email'&&moved.plan.triggers[0].address,'workflow+daily-report@new.example.org');
});

test('draft and public compiler enforce aliases with exact paths, even before Steps exist',async()=>{
  const invalid: Array<[unknown,string]> = [
    [undefined,'email_alias_required'],[null,'invalid_email_alias_type'],[1,'invalid_email_alias_type'],
    ['', 'invalid_email_alias_length'],['a'.repeat(56),'invalid_email_alias_length'],
    ['A', 'invalid_email_alias_format'],['a_b','invalid_email_alias_format'],['a b','invalid_email_alias_format'],
    ['a--b','invalid_email_alias_format'],['-a','invalid_email_alias_format'],['a-','invalid_email_alias_format'],
    ['a@example.org','invalid_email_alias_format'],['邮件','invalid_email_alias_format'],
    ['a\n','invalid_email_alias_format']
  ];
  for (const [alias,code] of invalid) {
    const trigger={type:'email',...(alias===undefined?{}:{alias})};
    assert.throws(()=>write([trigger]),bad(code,'/triggers/0/alias'));
    await assert.rejects(compilePublicPlan(draft([trigger]),{},options),bad(code,'/triggers/0/alias'));
  }
  const triggers=[{type:'email',id:'first',alias:'a'},{type:'email',id:'second',alias:'0'.repeat(55)}];
  write(triggers);
  const {plan}=await compilePublicPlan(draft(triggers),{},options);
  assert.equal(plan.triggers?.[1]?.type==='email'&&plan.triggers[1].address, 'workflow+'+'0'.repeat(55)+'@inbound.example.org');
  triggers[1].alias='a';
  assert.throws(()=>write(triggers),bad('duplicate_email_alias','/triggers/1/alias'));
  await assert.rejects(compilePublicPlan(draft(triggers),{},options),bad('duplicate_email_alias','/triggers/1/alias'));
  assert.doesNotThrow(()=>assertPublicActionSyntax('{}',options));
  await assert.rejects(compilePublicPlan({version:1,name:'Incomplete',steps:[{id:'out',uses:'result.emit',with:{data:0}}]}, {},options),/invalid_triggers/);
});

test('receiver domain is required for email validation not draft saving or non-email compilation',async()=>{
  const triggers=[{type:'email',alias:'a'}];
  assert.doesNotThrow(()=>write(triggers,{} as typeof options));
  await assert.rejects(compilePublicPlan(draft(triggers)),bad('email_receiving_domain_not_configured','/triggers/0/alias'));
  for(const receivingDomain of ['https://inbound.example.org',' inbound.example.org','example.org\n','foo..bar','-foo.bar','foo.bar-','foo_bar.net','single','example.org:25','a'.repeat(64)+'.example','a'.repeat(63)+'.'+'a'.repeat(63)+'.'+'a'.repeat(63)+'.'+'a'.repeat(62)]) {
    assert.doesNotThrow(()=>write(triggers,{receivingDomain}));
    await assert.rejects(compilePublicPlan(draft(triggers),{},{receivingDomain}),bad('invalid_email_receiving_domain','/triggers/0/alias'));
  }
  const manual={version:1,name:'Manual only',triggers:[{type:'manual'}],steps:[{id:'emit',uses:'result.emit',with:{data:1}}]};
  assert.equal((await compilePublicPlan(manual)).digest,(await compilePublicPlan(manual,{},{receivingDomain:'bad'})).digest);
});

test('legacy public address is restricted to preexisting source identities and can coexist for migration',async()=>{
  const legacy={type:'email' as const,id:'old',address:'alerts@example.org'};
  const triggers=[legacy,{type:'email',id:'new',alias:'daily-report'}];
  assert.throws(()=>write(triggers),bad('email_address_retired','/triggers/0/address'));
  await assert.rejects(compilePublicPlan(draft(triggers),{},options),bad('email_address_retired','/triggers/0/address'));
  const migration={...options,legacyTriggers:[legacy]};
  write(triggers,migration);
  const {plan}=await compilePublicPlan(draft(triggers),{},migration);
  assert.deepEqual(plan.triggers,[legacy,{type:'email',id:'new',alias:'daily-report',address:'workflow+daily-report@inbound.example.org'}]);
  for(const modified of [{...legacy,id:'changed'},{...legacy,address:'other@example.org'},{type:'email',address:legacy.address}])
    assert.throws(()=>write([modified],migration),bad('email_address_retired','/triggers/0/address'));
  assert.throws(()=>write([{...legacy,alias:'a'}],migration),bad('email_alias_address_exclusive','/triggers/0/address'));
  const colliding={...legacy,address:'workflow+daily-report@inbound.example.org'};
  const collisionOptions={...options,legacyTriggers:[colliding]};
  assert.throws(()=>write([colliding,triggers[1]],collisionOptions),bad('duplicate_email_alias','/triggers/1/alias'));
  await assert.rejects(compilePublicPlan(draft([colliding,triggers[1]]),{},collisionOptions),bad('duplicate_email_alias','/triggers/1/alias'));
  const migratedDomain={...options,receivingDomain:'other.example.org',legacyTriggers:[colliding]};
  assert.throws(()=>write([colliding,triggers[1]],migratedDomain),bad('duplicate_email_alias','/triggers/1/alias'));
  await assert.rejects(compilePublicPlan(draft([colliding,triggers[1]]),{},migratedDomain),bad('duplicate_email_alias','/triggers/1/alias'));
  const old=await compilePlan(draft([legacy]));
  assert.deepEqual(old.plan.triggers,[legacy]);
});

test('preview of unfinished draft shares validation and distinguishes historical addresses from aliases',()=>{
  const legacy={type:'email' as const,id:'old',address:'alerts@example.org'};
  const source=JSON.stringify({triggers:[legacy,{type:'email',id:'new',alias:'daily-report'}]});
  assert.deepEqual(draftEmailTriggers(source),[legacy]);
  assert.deepEqual(previewEmailTriggers(source,{...options,legacyTriggers:[legacy]}),[
    legacy,{type:'email',id:'new',alias:'daily-report',address:'workflow+daily-report@inbound.example.org'}]);
  assert.deepEqual(draftEmailTriggers(JSON.stringify({triggers:[{...legacy,alias:'a'}]})),[]);
  assert.match(emailDefinitionSuggestion('invalid_email_alias_format')??'',/alias: daily-report/);
});

test('declared email syntax cannot be saved by hiding invalid values behind duplicate keys',async()=>{
  for(const source of [
    '{"triggers":[{"type":"email","alias":"bad alias","alias":"legal"}]}',
    'triggers:\n  - type: email\n    alias: bad alias\n    alias: legal\n',
    'triggers:\n  - type: email\n    type: manual\n    alias: legal\n',
    'triggers:\n  - type: email\n    alias: legal\ntriggers: []\n',
  ]){
    assert.throws(()=>assertPublicActionSyntax(source,options),bad('invalid_email_definition','/triggers/0'));
    await assert.rejects(compilePublicPlan(source,{},options),bad('invalid_email_definition','/triggers/0'));
    await assert.rejects(resolvePublicActionDefinition(source,{}),bad('invalid_email_definition','/triggers/0'));
    assert.throws(()=>previewEmailTriggers(source,options),bad('invalid_email_definition','/triggers/0'));
    assert.deepEqual(draftEmailTriggers(source),[]);
  }
  // An unrelated unfinished Draft retains the previous editing behavior.
  for(const source of ['name: draft\nname: duplicate\n','steps:\n  - bad: [','triggers:\n  - type: cron\n    schedule: nope\n    schedule: duplicate\n'])
    assert.doesNotThrow(()=>assertPublicActionSyntax(source,options));
  const trigger={type:'email',alias:'legal',aliases:'unexpected'};
  assert.throws(()=>write([trigger]),bad('invalid_email_trigger_field','/triggers/0'));
  await assert.rejects(compilePublicPlan(draft([trigger]),{},options),bad('invalid_email_trigger_field','/triggers/0'));
  for (const code of ['invalid_email_trigger_field','invalid_email_definition'])
    assert.match(emailDefinitionSuggestion(code)??'',/alias: daily-report/);
});
