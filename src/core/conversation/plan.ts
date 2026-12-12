export type PlanStep = {
  step: string;
  status: 'pending' | 'inProgress' | 'completed';
};

export function planSteps(value: unknown): PlanStep[] | undefined {
  if (!Array.isArray(value)) return;
  const steps: PlanStep[] = [];
  for (const entry of value) {
    if (!entry || typeof entry !== 'object') return;
    const { step, status } = entry;
    if (typeof step !== 'string' || !step.trim()
      || (status !== 'pending' && status !== 'inProgress' && status !== 'completed')) return;
    steps.push({ step, status });
  }
  return steps;
}

/** Only the provider's typed plan events can create a plan. */
export function runtimePlanKind(frame: Record<string, unknown>): 'steps' | 'text' | undefined {
  if (frame.item_kind !== 'data') return;
  const source = frame.source as Record<string, unknown> | undefined;
  if (source?.framework !== 'codex') return;
  const metadata = source.metadata as Record<string, unknown> | undefined;
  if (metadata?.method === 'turn/plan/updated') return 'steps';
  if (metadata?.native_item_kind === 'plan') return 'text';
}
