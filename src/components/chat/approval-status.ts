import type { Interaction } from '../../core/interaction/types.js';
import type { ToolBlock } from '../../core/run/blocks.js';
import type { Message } from './types.js';

function interactionCallId(entry: Interaction) {
  const value = entry.extensions.call_id ?? entry.extensions.tool_call_id;
  return typeof value === 'string' || typeof value === 'number' ? String(value) : undefined;
}

/** Both the timeline and its missing-history pass must bind the same record.
 * An explicit interaction ID is authoritative. Provider call IDs can repeat
 * across runs, or even within one run after a second review. */
export function toolBlockBinding(message: Message, block: ToolBlock, interactions: readonly Interaction[] = []) {
  const extra = block.extra || {};
  const callId = String(extra.callId || extra.call_id || '');
  const named = message.tools?.[block.toolName];
  const tool = (callId && message.tools?.[callId])
    || Object.values(message.tools || {}).find(entry =>
      (extra.approvalRequestId && entry.approvalRequestId === extra.approvalRequestId)
      || (callId && entry.callId === callId))
    || (!callId || !named?.callId || named.callId === callId ? named : undefined);
  const approvalId = extra.approvalRequestId || tool?.approvalRequestId;
  if (approvalId) return { tool, record: interactions.find(entry => entry.interactionId === approvalId) };
  if (!callId) return { tool };
  const matches = interactions.filter(entry => interactionCallId(entry) === callId
    && (entry.runId ? entry.runId === message.runId || entry.runId === message.invocationId
      : !message.runId && !message.invocationId));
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
