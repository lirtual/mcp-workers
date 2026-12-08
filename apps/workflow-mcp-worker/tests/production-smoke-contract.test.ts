import test from 'node:test';
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';

const source=readFileSync(new URL('./production-smoke.mjs',import.meta.url),'utf8');

test('production GitHub smoke consumes only the unified Action contract',()=>{
  assert.match(source,/uses:'action\.run'/);
  assert.match(source,/required_action_approvals/);
  assert.match(source,/approved_actions:/);
  for(const retired of [
    'workflowPath',
    'contractDigest',
    'approve_heavy_execution',
    'requires_heavy_execution_approval',
    'github.workflow.check',
  ])assert.equal(source.includes(retired),false,retired);
  assert.doesNotMatch(source,/uses:'github\.run'/);
  assert.doesNotMatch(source,/\.inputs\.outcome\.options/);
  assert.doesNotMatch(source,/found\.ref/);
});
