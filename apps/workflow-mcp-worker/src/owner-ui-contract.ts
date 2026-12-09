import type { Plan } from './plan.ts';

/** The UI selects only the currently published fixed Ubuntu Session contract. */
export function isFixedUbuntuPlan(value: unknown): value is Plan {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const plan = value as Plan;
  if (!Array.isArray(plan.steps)) return false;
  return plan.steps.some(step => {
    if (!step || typeof step !== 'object' || !step.with || typeof step.with !== 'object' ||
        step.uses !== 'github.run' || step.with.capability !== 'github.action') return false;
    const action = step.with.action as { type?: unknown; workflowPath?: unknown; inputs?: unknown } | undefined;
    if (!action || action.type !== 'session' || action.workflowPath !== '.github/workflows/ubuntu.yml' ||
        !action.inputs || typeof action.inputs !== 'object' || Array.isArray(action.inputs)) return false;
    return (action.inputs as Record<string, unknown>).session_mode === 'fixed';
  });
}

export function ownerUiDuration(value: unknown): number | undefined {
  if (value === undefined) return undefined;
  if (!Number.isSafeInteger(value) || Number(value) < 1 || Number(value) > 300) return undefined;
  return Number(value);
}

export function isOwnerUiId(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(value);
}

/** A page must act only on the exact Session Attempt it last observed. */
export function ownerUiSessionTargetMatches(input:Record<string,unknown>,session:Record<string,unknown>):boolean {
  return typeof input.attempt_id==='string'&&input.attempt_id===session.attempt_id&&
    Number.isSafeInteger(input.github_run_id)&&input.github_run_id===session.github_run_id&&
    Number.isSafeInteger(input.github_run_attempt)&&input.github_run_attempt===session.github_run_attempt&&
    typeof input.device_id==='string'&&/^[a-f0-9]{8}(-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(input.device_id);
}
