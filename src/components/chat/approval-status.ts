import type { Interaction } from '../../core/interaction/types.js';
import type { ToolBlock } from '../../core/run/blocks.js';
import type { Message } from './types.js';

function interactionCallId(entry: Interaction) {
  const value = entry.extensions.call_id ?? entry.extensions.tool_call_id;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** One lookup for a full history pass. Single visible blocks can still pass
 * their array directly without building another index per component. */
export function indexToolReviews(interactions: readonly Interaction[]) {
  const byId = new Map<string, Interaction>();
  const byCall = new Map<string, Interaction[]>();
  for (const entry of interactions) {
    if (!byId.has(entry.interactionId)) byId.set(entry.interactionId, entry);
    const callId = interactionCallId(entry);
    if (!callId) continue;
    const key = JSON.stringify([entry.runId || null, callId]);
    const matches = byCall.get(key);
    if (matches) matches.push(entry);
    else byCall.set(key, [entry]);
  }
  return { byId, byCall };
}

/** Both the timeline and its missing-history pass must bind the same record.
 * An explicit interaction ID is authoritative. Provider call IDs can repeat
 * across runs, or even within one run after a second review. */
export function toolBlockBinding(
  message: Message, block: ToolBlock,
  interactions: readonly Interaction[] | ReturnType<typeof indexToolReviews> = [],
) {
  const extra = block.extra || {};
  const callId = String(extra.callId || extra.call_id || '');
  const named = message.tools?.[block.toolName];
  const tool = (callId && message.tools?.[callId])
    || Object.values(message.tools || {}).find(entry =>
      (extra.approvalRequestId && entry.approvalRequestId === extra.approvalRequestId)
      || (callId && entry.callId === callId))
    || (!callId || !named?.callId || named.callId === callId ? named : undefined);
  const approvalId = extra.approvalRequestId || tool?.approvalRequestId;
  if (approvalId) {
    if (typeof approvalId !== 'string') return { tool };
    const record = 'byId' in interactions
      ? interactions.byId.get(approvalId)
      : interactions.find(entry => entry.interactionId === approvalId);
    return { tool, record };
  }
  if (!callId) return { tool };
  const primary = message.runId || message.invocationId || null;
  const alias = message.invocationId;
  const runs = alias && alias !== primary ? [primary, alias] : [primary];
  const matches = 'byCall' in interactions
    ? runs.flatMap(run => interactions.byCall.get(JSON.stringify([run, callId])) || [])
    : interactions.filter(entry => interactionCallId(entry) === callId && runs.includes(entry.runId || null));
  return { tool, record: matches.length === 1 ? matches[0] : undefined };
}

/** A consumed form answer is not an approval decision. */
export function interactionInputOutcome(
  record?: Interaction,
): 'submitted' | 'cancelled' | 'expired' | undefined {
  if (record?.kind !== 'structured_input') return undefined;
  if (record.status === 'cancelled' || record.outcome === 'cancelled') return 'cancelled';
  if (record.status === 'expired' || record.outcome === 'expired') return 'expired';
  return record.status === 'resolved' ? 'submitted' : undefined;
}

/** Durable decisions override stale tool snapshots in both timeline renderers. */
export function interactionApprovalStatus(
  record?: Interaction,
): NonNullable<Message['tools']>[string]['approvalStatus'] {
  if (record?.status === 'cancelled' || record?.status === 'expired'
    || record?.outcome === 'cancelled' || record?.outcome === 'expired') return 'cancelled';
  if (record?.outcome === 'approved' || record?.outcome === 'rejected') return record.outcome;
  return undefined;
}
