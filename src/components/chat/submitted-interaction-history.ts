import { validatedApprovalA2ui } from '../../core/interaction/a2ui-validate.js';
import { batchApproval } from './batch-approval.js';
import { indexToolReviews, toolBlockBinding } from './approval-status.js';
import type { Interaction } from '../../core/interaction/types.js';
import { submittedResponse } from '../../core/interaction/response-snapshot.js';
import type { Message } from './types.js';
import { defaultA2uiCatalogRegistry, type A2uiCatalogRegistry } from '../../core/a2ui/registry.js';
import { a2uiSurfaceSnapshot } from '../../core/a2ui/snapshot.js';

export type MissingSubmittedInputHistory = {
  interaction: Interaction;
  anchor: boolean;
  surfaceIds: string[];
};

function presentationSurfaces(interaction: Interaction): string[] {
  const active = new Set<string>();
  for (const message of interaction.presentation?.a2ui?.messages || []) {
    const create = message.createSurface as { surfaceId?: string } | undefined;
    const remove = message.deleteSurface as { surfaceId?: string } | undefined;
    if (remove?.surfaceId) active.delete(remove.surfaceId);
    if (create?.surfaceId) active.add(create.surfaceId);
  }
  return [...active];
}

/** Missing transport ids may be recovered only from one same-run presentation. */
export function interactionForA2uiActivity(
  activity: { surfaceId: string; interactionId?: string }, message: Message,
  interactions: readonly Interaction[] = [],
): Interaction | undefined {
  if (activity.interactionId) return interactions.find(entry => entry.interactionId === activity.interactionId);
  const candidates = interactions.filter(entry => entry.runId
    && (entry.runId === message.runId || entry.runId === message.invocationId)
    && presentationSurfaces(entry).includes(activity.surfaceId));
  return candidates.length === 1 ? candidates[0] : undefined;
}

/** A native review may finish without ever producing a tool or A2UI message.
 * Require both the original decision schema and a matching terminal fact. */
export function hasRecordedDecision(interaction: Interaction): boolean {
  if (interaction.kind !== 'approval' || interaction.status !== 'resolved'
    || interaction.presentation?.a2ui || interaction.extensions.mcpAuthorization) return false;
  const action = interaction.outcome === 'approved' ? 'approve' : interaction.outcome === 'rejected' ? 'reject' : null;
  const properties = interaction.requestSchema?.properties;
  if (!action || !properties || typeof properties !== 'object' || !('decision' in properties)) return false;
  const { decision } = properties;
  return !!decision && typeof decision === 'object' && 'enum' in decision
    && Array.isArray(decision.enum) && decision.enum.includes(action);
}

function ownerPriority(message: Message): number {
  if (message.eventType === 'optimistic_assistant_placeholder') return 0;
  if (message.role === 'model') return message.content.trim() ? 4 : 3;
  if (message.role === 'user') return 2;
  return message.role === 'a2ui' ? 1 : 0;
}

function later(message: Message, previous: Message): boolean {
  const seq = message.historyOrder?.seq;
  const lastSeq = previous.historyOrder?.seq;
  if (seq !== undefined && lastSeq !== undefined && seq !== lastSeq) return seq > lastSeq;
  return message.timestamp >= previous.timestamp;
}

/** Attach unprojected metadata to its loaded run, independently of virtualization. */
export function missingSubmittedInputHistory(
  messages: readonly Message[], interactions: readonly Interaction[] = [],
  registry: A2uiCatalogRegistry = defaultA2uiCatalogRegistry,
): ReadonlyMap<string, MissingSubmittedInputHistory[]> {
  const byMessage = new Map<string, MissingSubmittedInputHistory[]>();
  if (!interactions.length) return byMessage;
  const owners = new Map<string, { message: Message; priority: number }>();
  const reviews = indexToolReviews(interactions);
  const anchors = new Set<string>();
  const surfaces = new Set<string>();
  const runSurfaces = new Set<string>();
  for (const message of messages) {
    const activities = [...(message.aguiActivities || []), ...(message.aguiActivity ? [message.aguiActivity] : [])];
    for (const activity of activities) {
      if (activity.interactionId) surfaces.add(`${activity.interactionId}\0${activity.surfaceId}`);
      for (const runId of [message.runId, message.invocationId]) {
        if (runId) runSurfaces.add(`${runId}\0${activity.surfaceId}`);
      }
    }
    if (message.agentBlock) continue;
    const priority = ownerPriority(message);
    if (priority) for (const runId of [message.runId, message.invocationId]) {
      if (!runId) continue;
      const previous = owners.get(runId);
      if (!previous || priority > previous.priority
        || (priority === previous.priority && later(message, previous.message))) {
        owners.set(runId, { message, priority });
      }
    }
    if (message.blocks?.length) {
      for (const block of message.blocks) {
        if (block.type !== 'tool') continue;
        const { record } = toolBlockBinding(message, block, reviews);
        if (record) anchors.add(record.interactionId);
      }
    } else for (const tool of Object.values(message.tools || {})) if (tool.approvalRequestId) anchors.add(tool.approvalRequestId);
  }
  const seen = new Set<string>();
  for (const interaction of interactions) {
    const cancelledReview = interaction.status === 'cancelled' && interaction.kind === 'approval'
      && !interaction.presentation?.a2ui && !interaction.extensions.mcpAuthorization;
    const approvalHistory = cancelledReview || (['resolved', 'expired'].includes(interaction.status)
      && (hasRecordedDecision(interaction) || validatedApprovalA2ui(interaction, registry) || batchApproval(interaction)));
    if (!interaction.runId || (!submittedResponse(interaction) && !approvalHistory) || seen.has(interaction.interactionId)) continue;
    seen.add(interaction.interactionId);
    const anchor = !anchors.has(interaction.interactionId);
    const surfaceIds = approvalHistory ? [] : presentationSurfaces(interaction).filter(id => {
      const represented = surfaces.has(`${interaction.interactionId}\0${id}`) || runSurfaces.has(`${interaction.runId}\0${id}`);
      if (!represented) return true;
      const original = a2uiSurfaceSnapshot(id, interaction.presentation!.a2ui!.messages, registry);
      if (original === undefined) return false;
      const snapshots = messages.flatMap(message => {
        const sameRun = message.runId === interaction.runId || message.invocationId === interaction.runId;
        return [...(message.aguiActivities || []), ...(message.aguiActivity ? [message.aguiActivity] : [])]
          .filter(activity => activity.surfaceId === id && (activity.interactionId === interaction.interactionId
            || !activity.interactionId && sameRun))
          .map(activity => a2uiSurfaceSnapshot(id, activity.messages, registry));
      });
      // An updated result is not the original input history. Incomplete old
      // activity records retain the conservative legacy duplicate guard.
      return snapshots.length > 0 && snapshots.every(snapshot => snapshot !== undefined && snapshot !== original);
    });
    if (!anchor && !surfaceIds.length) continue;
    const owner = owners.get(interaction.runId)?.message;
    if (!owner || (owner.role === 'a2ui' && !approvalHistory)) continue;
    const entry = { interaction, anchor, surfaceIds };
    const entries = byMessage.get(owner.id);
    if (entries) entries.push(entry);
    else byMessage.set(owner.id, [entry]);
  }
  return byMessage;
}
