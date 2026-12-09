import test from 'node:test';
import assert from 'node:assert/strict';
import { isFixedUbuntuPlan, isOwnerUiId, ownerUiDuration, ownerUiSessionTargetMatches } from '../src/owner-ui-contract.ts';

const plan = (path: string, mode: string) => ({ steps: [{ uses: 'github.run', with: {
  capability: 'github.action', action: { type: 'session', workflowPath: path, inputs: { session_mode: mode } },
} }] });

test('selects only a published fixed Ubuntu session action', () => {
  assert.equal(isFixedUbuntuPlan(plan('.github/workflows/ubuntu.yml', 'fixed')), true);
  assert.equal(isFixedUbuntuPlan(plan('.github/workflows/windows.yml', 'fixed')), false);
  assert.equal(isFixedUbuntuPlan(plan('.github/workflows/ubuntu.yml', 'temporary')), false);
  assert.equal(isFixedUbuntuPlan({ steps: [] }), false);
  assert.equal(isFixedUbuntuPlan(null), false);
});

test('accepts only bounded duration values proven by the published interface', () => {
  assert.equal(ownerUiDuration(1), 1);
  assert.equal(ownerUiDuration(300), 300);
  for (const value of [0, 301, '30', null, NaN, 1.5]) assert.equal(ownerUiDuration(value), undefined);
});

test('validates stable operation identifiers without normalizing them', () => {
  assert.equal(isOwnerUiId('finish-work_7'), true);
  assert.equal(isOwnerUiId(''), false);
  assert.equal(isOwnerUiId('a b'), false);
  assert.equal(isOwnerUiId('x'.repeat(65)), false);
});

test('rejects an operation when the page-observed physical Attempt is no longer current',()=>{
  const pageTarget={attempt_id:'123e4567-e89b-42d3-a456-426614174002',github_run_id:42,
    github_run_attempt:1,device_id:'123e4567-e89b-42d3-a456-426614174001'};
  const current={attempt_id:pageTarget.attempt_id,github_run_id:42,github_run_attempt:1};
  assert.equal(ownerUiSessionTargetMatches(pageTarget,current),true);
  assert.equal(ownerUiSessionTargetMatches(pageTarget,{...current,attempt_id:'123e4567-e89b-42d3-a456-426614174099'}),false);
  assert.equal(ownerUiSessionTargetMatches(pageTarget,{...current,github_run_attempt:2}),false);
  assert.equal(ownerUiSessionTargetMatches({...pageTarget,device_id:'bad'},current),false);
});
