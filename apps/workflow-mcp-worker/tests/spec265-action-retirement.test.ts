import assert from 'node:assert/strict';
import {test} from 'node:test';
import {isRetiredGitHubFileSource} from '../src/github-file-retirement.ts';
import {discoverCloudflareActionCatalog} from '../src/action-catalog.ts';

test('retired native declarations cannot be discovered from an older execution revision',()=>{
 for(const name of ['web-screenshot','web-screenshot-file','feishu-export','feishu-export-file','notion-backup','file-archive']){
  assert.equal(isRetiredGitHubFileSource('.github/workflows/'+name+'.yml'),true,name);
 }
 assert.equal(isRetiredGitHubFileSource('.github/workflows/media-download.yml'),false);
});

test('discovery skips the historical Bark ID when the Provider inventory still has it',async()=>{
 const ACTIONS={async listActions(){return [{action_id:'bark.send'}];},async getContract(){throw Error('unexpected fetch');}} as never;
 assert.deepEqual(await discoverCloudflareActionCatalog({ACTIONS}),{actions:[]});
});

test('old executable declarations are fenced without changing persisted plan bytes',async()=>{
 const {hasRetiredGitHubFileAction}=await import('../src/github-file-retirement.ts');
 const {publishedRunInterface}=await import('../src/published-run-interface.ts');
 const {runPublishedCloudflareAction}=await import('../src/cloudflare-action-executor.ts');
 const oldBark={id:'notify',uses:'action.run',needs:[],with:{executor:'cloudflare',provider:'bark',action:'bark.send'}};
 const retiredTask={id:'archive',uses:'github.run',with:{action:{workflowPath:'.github/workflows/file-archive.yml'}}};
 const persisted=JSON.stringify({version:1,name:'prior',steps:[{id:'each',uses:'flow.foreach',with:{templates:[retiredTask]}}]});
 assert.equal(hasRetiredGitHubFileAction(JSON.parse(persisted)),true);
 const oldPlan=JSON.parse(JSON.stringify({version:1,name:'prior',steps:[oldBark]}));
 assert.equal(publishedRunInterface(oldPlan,'version').kind,'retired_action');
 assert.deepEqual(await runPublishedCloudflareAction({} as never,oldPlan,oldPlan.steps[0],'run'),
  {status:'failed',error_code:'bark_action_retired'});
 assert.equal(oldPlan.steps[0].with.action,'bark.send');
});


test('compatibility candidate seals the deployed old Bark business contract unchanged',async()=>{
 const {cloudflareActionManifest}=await import('../src/cloudflare-action-contract.ts');
 const manifest=await cloudflareActionManifest('bark');
 assert.equal(manifest.action,'bark.send_notification');
 assert.equal(manifest.contract_digest,'fa46e6999531a309aeed2e3a3661332303c704932391d8973d03a4f574f00cc4');
});
