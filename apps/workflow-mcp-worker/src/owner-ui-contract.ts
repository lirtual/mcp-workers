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
