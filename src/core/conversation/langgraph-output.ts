import { isInputInterrupt } from '../../utils/run-state.js';

export type LangGraphOutputRefs = ReadonlyMap<string, readonly (string | null)[]>;

/** Only a successful root with an explicit list can confirm a subgraph reply. */
export function langGraphOutputRefs(refs: unknown): LangGraphOutputRefs | undefined {
  if (!Array.isArray(refs)) return;
  const keys = new Map<string, (string | null)[]>();
  for (const ref of refs) {
    const scope = ref?.scope_id ?? ref?.scopeId;
    const item = ref?.item_id ?? ref?.itemId;
    if (typeof scope !== 'string' || !scope || typeof item !== 'string' || !item) return;
    const part = ref?.part_id ?? ref?.partId ?? null;
    if (part !== null && (typeof part !== 'string' || !part)) return;
    const key = JSON.stringify([scope, item]);
    const parts = keys.get(key) ?? [];
    parts.push(part);
    keys.set(key, parts);
  }
  return keys;
}

/** An item-level reference selects the full message. Resolve part references
 * in their declared order, including a missing part as an empty selection. */
export function selectedPartIds(refs: LangGraphOutputRefs, scope: unknown, item: unknown) {
  const ids = refs.get(JSON.stringify([scope, item]));
  return ids?.some(id => id !== null) ? ids : undefined;
}

export function selectedParts<T>(ids: readonly (string | null)[], parts: ReadonlyMap<string, T>): T[] {
  return ids.flatMap(id => {
    if (id === null) return [...parts.values()];
    const part = parts.get(id);
    return part === undefined ? [] : [part];
  });
}

/** Undefined leaves the run open. Null settles it without selecting parts. */
export function langGraphTerminalRefs(frame: Record<string, unknown>): LangGraphOutputRefs | null | undefined {
  const source = frame.source as { framework?: string; metadata?: Record<string, unknown> } | undefined;
  if (frame.parent_scope_id || source?.framework !== 'langgraph' || isInputInterrupt(frame)) return;
  const visibility = source.metadata?.conversation_visibility ?? source.metadata?.visibility;
  if (visibility === 'internal' || visibility === 'hidden') return;
  if (frame.event_type === 'run.completed') return langGraphOutputRefs(frame.output_refs) ?? null;
  if (['run.failed', 'run.canceled', 'run.cancelled', 'run.interrupted'].includes(String(frame.event_type))) return null;
}

export function selectedLangGraphText(
  refs: LangGraphOutputRefs, scope: unknown, item: unknown, child: boolean, failed: boolean,
): boolean {
  // Other root messages can carry narrative around tool calls. Preserve their
  // distinct identities even when the final answer points at the last one.
  return !failed && (!child || refs.has(JSON.stringify([scope, item])));
}
