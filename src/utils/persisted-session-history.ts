import { orderTranscript } from './transcript-order.js';
import { isInputInterrupt, isNonPublicRunFrame } from './run-state.js';
import { mcpReceiptKey, mcpUnknownMessage, mcpUnknownOutcome } from './error.js';
import { runtimePlanKind } from '../core/conversation/plan.js';
import {
  type LangGraphOutputRefs, langGraphTerminalRefs, selectedLangGraphText, selectedPartIds, selectedParts,
} from '../core/conversation/langgraph-output.js';
import { langGraphToolResultCallId, RuntimeConversationIngress } from '../core/conversation/runtime-ingress.js';
import { interactionFromSessionEvent } from '../core/interaction/adapters/session-events.js';
import { projectConversationItems } from '../core/conversation/presentation.js';
import { projectConversationStreamForHostedUi } from '../core/conversation/hosted.js';
import type { Message } from '../components/chat/types.js';
import { buildBlocksFromHistory } from '../core/run/blocks.js';
import { coalesceHistoryToolCalls, mergeHistoryToolFacts } from './history-tool-facts.js';
import {
  KernelRunEventTranslator,
  type KernelSessionEventFrame,
} from '../core/stream/kernel-events.js';
import type { SessionEventRecord } from '../types/session-events.js';
import { buildMessageFromSessionEvent, buildMessagesFromSessionEvents } from './session-events.js';

export type PersistedSessionEventRecord = SessionEventRecord & {
  Content?: SessionEventRecord['Content'] & {
    runtime_event?: Record<string, unknown>;
    runtimeEvent?: Record<string, unknown>;
    session_event?: Record<string, unknown>;
    sessionEvent?: Record<string, unknown>;
  };
};

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

/** The public InvocationId can alias a native run. Nested native identities
 * must still agree before a row can bind a cursor or enter history. */
export function sessionEventIdentity(row: PersistedSessionEventRecord, sessionId: string) {
  const raw = row as Record<string, unknown>;
  const content = row.Content;
  const envelope = record(content?.session_event || content?.sessionEvent);
  const frame = record(content?.runtime_event || content?.runtimeEvent);
  const payload = record(envelope?.payload ?? raw.payload);
  if ([row.SessionId, raw.session_id, envelope?.session_id, frame?.session_id, payload?.session_id]
    .some(owner => owner && owner !== sessionId)) return null;
  const runs = [raw.run_id, envelope?.run_id, frame?.run_id, payload?.run_id].filter(Boolean);
  const runId = runs[0];
  if (!runId) return {};
  if (typeof runId !== 'string' || runs.some(candidate => candidate !== runId)) return null;
  return { runId };
}

/** For display, a native ToolNode result belongs to the call in its parent graph.
 * Leave sibling calls, calls owned by the child itself, and stored events intact. */
function toolHistoryFrames(records: PersistedSessionEventRecord[]): Array<KernelSessionEventFrame | null> {
  const frames = records.map(persistedRuntimeFrame);
  const calls = new Map<string, KernelSessionEventFrame | null>();
  const results = new Map<string, string>();
  const key = (run: unknown, scope: unknown, id: unknown) => JSON.stringify([run, scope, id]);
  for (const frame of frames) {
    if (!frame || record(frame.source)?.framework !== 'langgraph'
      || (frame.item_kind !== 'tool_call' && frame.item_kind !== 'tool_result')) continue;
    const parts = record(frame.snapshot ?? frame.initial)?.parts;
    const partId = Array.isArray(parts) ? parts.map(record).find(part => part?.content_type === frame.item_kind)?.call_id : undefined;
    const id = partId ?? langGraphToolResultCallId(frame);
    if (typeof id !== 'string' || !id) continue;
    if (frame.item_kind === 'tool_result') {
      results.set(key(frame.run_id, frame.scope_id, frame.item_id), id);
    } else {
      const owner = key(frame.run_id, frame.scope_id, id);
      if (!calls.has(owner)) calls.set(owner, frame);
      else if (calls.get(owner)?.item_id !== frame.item_id) calls.set(owner, null);
    }
  }
  return frames.map(frame => {
    if (!frame || frame.item_kind !== 'tool_result' || !frame.parent_scope_id) return frame;
    const id = results.get(key(frame.run_id, frame.scope_id, frame.item_id));
    if (!id || calls.has(key(frame.run_id, frame.scope_id, id))) return frame;
    const parent = calls.get(key(frame.run_id, frame.parent_scope_id, id));
    return parent ? { ...frame, scope_id: parent.scope_id, parent_scope_id: parent.parent_scope_id } : frame;
  });
}

function eventTimestamp(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) {
    // RuntimeEvent/v2 timestamps are Unix seconds while the legacy message
    // projection and JavaScript Date APIs use milliseconds. Normalise before
    // sorting or a refreshed run places every user row after all model items.
    return value > 0 && value < 100_000_000_000 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const numeric = Number(value.trim());
    if (Number.isFinite(numeric)) {
      return numeric > 0 && numeric < 100_000_000_000 ? numeric * 1000 : numeric;
    }
  }
  const parsed = Date.parse(String(value || ''));
  return Number.isFinite(parsed) ? parsed : Date.now();
}

// LangGraph approvals can omit the call ID. The HITL middleware writes one
// ToolMessage per rejected call, in the scope that requested it.
function applyPersistedToolOutcomes(
  messages: Message[], records: PersistedSessionEventRecord[], frames: Array<KernelSessionEventFrame | null>,
  sessionId: string, terminalRunIds: Set<string>,
): Message[] {
  const rejectedRuns = new Set<string>();
  const interruptedRuns = new Set<string>();
  const unconfirmed = new Map<string, string>();
  const failedReceipts = new Map<string, { scope: string; key: string } | null>();
  const key = (run: string, id: string) => JSON.stringify([run, id]);
  const rejectedApprovals = new Set<string>();
  for (const row of records) {
    const interaction = interactionFromSessionEvent(row, sessionId);
    if (interaction?.kind === 'approval' && interaction.outcome === 'rejected' && interaction.runId) {
      rejectedRuns.add(interaction.runId);
      rejectedApprovals.add(key(interaction.runId, interaction.interactionId));
    }
  }
  const scopesByCall = new Map<string, Set<string>>();
  for (const frame of frames) {
    // Recovery can close the root under a different scope ID. A partial
    // page can also lack run.started. Do not settle resumable interrupts.
    if (frame && typeof frame.run_id === 'string' && !isNonPublicRunFrame(frame)
      && (frame.event_type === 'run.failed' || (frame.event_type === 'run.interrupted' && !frame.interaction_id
        && (frame.reason === 'runtime_backend_timeout' || frame.reason === 'runtime_stream_failed')))) {
      interruptedRuns.add(frame.run_id);
      const outcome = mcpUnknownOutcome(frame.error, record(record(frame.source)?.metadata)?.mcp);
      if (frame.event_type === 'run.failed' && outcome?.key !== undefined) unconfirmed.set(frame.run_id, outcome.key);
    }
    // Partial pages have no strict replay. Do not apply a later unknown
    // outcome to an unrelated failure from the same run.
    if (frame?.event_type === 'item.failed' && !isNonPublicRunFrame(frame) && typeof frame.run_id === 'string'
      && record(frame.error)?.code === 'langgraph_tool_error') {
      const call = langGraphToolResultCallId(frame);
      const receipt = mcpReceiptKey(record(frame.error)?.message);
      if (call && receipt !== undefined) {
        const id = key(frame.run_id, call);
        failedReceipts.set(id, failedReceipts.has(id) ? null : { scope: String(frame.scope_id), key: receipt });
      }
    }
    if (frame?.item_kind !== 'data' || frame.event_type !== 'item.completed'
      || typeof frame.run_id !== 'string' || typeof frame.scope_id !== 'string'
      || record(frame.source)?.framework !== 'langgraph') continue;
    const parts = record(frame.snapshot)?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const data = record(record(part)?.data);
      const update = record(data?.['HumanInTheLoopMiddleware.after_model']);
      if (!Array.isArray(update?.messages)) continue;
      for (const entry of update.messages.map(record)) {
        if (entry?.type !== 'tool' || entry.status !== 'error' || typeof entry.tool_call_id !== 'string') continue;
        rejectedRuns.add(frame.run_id);
        const id = key(frame.run_id, entry.tool_call_id);
        const scopes = scopesByCall.get(id) ?? new Set<string>();
        scopes.add(frame.scope_id);
        scopesByCall.set(id, scopes);
      }
    }
  }
  if (!rejectedRuns.size && !interruptedRuns.size) return messages;
  // After coalescing, an unscoped row left beside scoped owners is ambiguous.
  const scopedCalls = new Set<string>();
  for (const message of messages) {
    const run = message.invocationId || message.runId;
    if (!message.scopeId || !run || !rejectedRuns.has(run)) continue;
    for (const tool of Object.values(message.tools || {})) {
      if (tool.callId) scopedCalls.add(key(run, tool.callId));
    }
  }
  const settle = (message: Message): Message => {
    if (message.agentBlock) return { ...message, agentBlock: { ...message.agentBlock,
      messages: message.agentBlock.messages.map(settle) } };
    const run = message.invocationId || message.runId;
    if (!run || (!rejectedRuns.has(run) && !interruptedRuns.has(run)) || message.role !== 'model') return message;
    const statusFor = (id: unknown, approvalId: unknown, status: string, approval: unknown) => {
      if (!['running', 'paused', 'unknown'].includes(status)) return;
      const call = typeof id === 'string' ? key(run, id) : '';
      const scopes = scopesByCall.get(call);
      if ((typeof approvalId === 'string' && rejectedApprovals.has(key(run, approvalId)))
        || (scopes && (message.scopeId ? scopes.has(message.scopeId) : scopes.size === 1 && !scopedCalls.has(call)))) {
        return { status: 'completed' as const, approvalStatus: 'rejected' as const };
      }
      const receipt = failedReceipts.get(call);
      if (receipt && unconfirmed.has(run) && receipt.key !== unconfirmed.get(run)
        && (!message.scopeId || message.scopeId === receipt.scope) && approval !== 'pending' && status !== 'paused') {
        return { status: 'error' as const };
      }
      // A transport failure says nothing about a suspended form or approval.
      if (status === 'running' && approval !== 'pending' && interruptedRuns.has(run)) return { status: 'unknown' as const };
      if (status !== 'unknown' && rejectedRuns.has(run) && terminalRunIds.has(run)) return { status: 'unknown' as const };
    };
    return { ...message,
      tools: message.tools && Object.fromEntries(Object.entries(message.tools).map(([name, tool]) =>
        [name, { ...tool, ...statusFor(tool.callId, tool.approvalRequestId, tool.status, tool.approvalStatus) }])),
      blocks: message.blocks?.map(block => {
        if (block.type !== 'tool') return block;
        const fact = statusFor(block.extra?.callId, block.extra?.approvalRequestId, block.status, block.extra?.approvalStatus);
        return fact ? { ...block, status: fact.status, extra: { ...block.extra,
          ...(fact.approvalStatus ? { approvalStatus: fact.approvalStatus } : {}) } } : block;
      }),
    };
  };
  return messages.map(settle);
}

/**
 * Extract the canonical RuntimeEvent/v2 frame persisted inside a
 * ListSessionEvents record. The server stores both the SessionEvent envelope
 * and a flattened runtime_event projection; the latter already carries the
 * unified Session seq used by replay cursors.
 */
export function persistedRuntimeFrame(
  raw: PersistedSessionEventRecord,
): KernelSessionEventFrame | null {
  const runtimeEvent = record(raw?.Content?.runtime_event || raw?.Content?.runtimeEvent);
  if (runtimeEvent && String(runtimeEvent.event_type || '')) {
    return {
      ...runtimeEvent,
      family: 'runtime',
      seq: Number(raw.SeqId || runtimeEvent.seq || 0),
      timestamp: raw.Timestamp || runtimeEvent.timestamp,
    };
  }

  const envelope = record(raw?.Content?.session_event || raw?.Content?.sessionEvent);
  if (!envelope || String(envelope.family || '') !== 'runtime') return null;
  const payload = record(envelope.payload);
  if (!payload || !String(payload.event_type || envelope.event_type || '')) return null;
  return {
    ...payload,
    family: 'runtime',
    event_type: payload.event_type || envelope.event_type,
    run_id: payload.run_id || envelope.run_id,
    seq: Number(raw.SeqId || envelope.seq || payload.seq || 0),
    timestamp: raw.Timestamp || envelope.timestamp || payload.timestamp,
  };
}

/** Legacy terminal receipts supplement Messages without re-projecting its text or tools. */
function applyLegacyTerminalReceipts(
  messages: Message[],
  records: PersistedSessionEventRecord[],
  authoritativeRunIds: Set<string>,
): Message[] {
  const latestStatuses = new Map<string, PersistedSessionEventRecord>();
  for (const persisted of records) {
    if (persisted.EventType !== 'run_status' || persistedRuntimeFrame(persisted)) continue;
    const runId = String(persisted.InvocationId || persisted.Metadata?.run_id || '').trim();
    // An actual canonical root terminal owns its terminal facts. Partial history may
    // lack that boundary and still needs a durable compatibility receipt.
    if (runId && !authoritativeRunIds.has(runId)) latestStatuses.set(runId, persisted);
  }
  let result = messages;
  for (const [runId, persisted] of latestStatuses) {
    const receipt = buildMessageFromSessionEvent({
      ...persisted,
      EventId: persisted.EventId || `legacy-terminal:${runId}:${persisted.SeqId || 0}`,
      Timestamp: eventTimestamp(persisted.Timestamp),
    }) as Message | null;
    if (!receipt) continue;
    const belongsToRun = (message: Message) => (message.invocationId || message.runId) === runId;
    result = result.filter(message => !(belongsToRun(message)
      && message.role === 'system' && message.eventType === 'run_status'))
      .map(message => {
        if (!belongsToRun(message) || message.role !== 'model') return message;
        const pending = (status: string) => status === 'running' || status === 'paused';
        const summary = '运行已结束，未记录此工具的最终结果。';
        return {
          ...message,
          tools: message.tools && Object.fromEntries(Object.entries(message.tools).map(([key, tool]) => [
            key, pending(tool.status) ? { ...tool, status: 'unknown' as const, summary: tool.summary || summary } : tool,
          ])),
          blocks: message.blocks?.map(block => {
            if (block.type === 'thinking' && block.status === 'streaming') return { ...block, status: 'done' as const };
            if (block.type !== 'tool' || !pending(block.status)) return block;
            return {
              ...block, status: 'unknown' as const, summary: block.summary || summary,
              extra: { ...block.extra, persistedToolStatus: block.status, terminalRunStatus: receipt.status },
            };
          }),
        };
      });
    result.push({ ...receipt, invocationId: runId, eventId: persisted.EventId });
  }
  return result === messages ? messages : orderTranscript(result);
}

function withHistoryBlocks(message: Message): Message {
  if (message.role !== 'model') return message;
  return {
    ...message,
    // Canonical blocks carry provider identities (for example callId) that
    // legacy reasoning/tools fields cannot reconstruct. Rebuild only when a
    // historical source truly has no ordered block projection.
    blocks: message.blocks?.length
      ? message.blocks
      : buildBlocksFromHistory({
          content: message.content,
          reasoning: message.reasoning,
        reasoningSource: message.reasoningSource,
          tools: message.tools,
        }),
  };
}

type HistoryReplayOperation = {
  itemId: string;
  scope: string;
  seq: number;
  eventId: string;
  toolCall?: boolean;
  text?: string;
  rewritesText?: boolean;
};

/** Keep the canonical message and tool identities, but give append-only
 * text on either side of a visible tool its own position in the transcript. */
function interleaveHistoricalText(messages: Message[], operations: HistoryReplayOperation[]): Message[] {
  const visibleTools = new Set(messages.filter(row => row.tools && row.itemId).map(row => row.itemId));
  if (!visibleTools.size) return messages;

  type Segment = { afterTool?: number; seq: number; eventId: string; chunks: string[] };
  const segmentsByItem = new Map<string, Segment[]>();
  const rewritten = new Set<string>();
  const firstByItem = new Map<string, number>();
  const latestToolByScope = new Map<string, number>();
  for (const { itemId, scope, seq, eventId, toolCall, text, rewritesText } of operations) {
    if (!firstByItem.has(itemId)) {
      firstByItem.set(itemId, seq);
      if (toolCall && visibleTools.has(itemId)) latestToolByScope.set(scope, seq);
    }
    if (rewritesText) rewritten.add(itemId);
    if (!text) continue;
    const segments = segmentsByItem.get(itemId) || [];
    const afterTool = latestToolByScope.get(scope);
    const previous = segments.at(-1);
    if (previous && previous.afterTool === afterTool) previous.chunks.push(text);
    else segments.push({ afterTool, seq, eventId, chunks: [text] });
    segmentsByItem.set(itemId, segments);
  }

  const fragments = new Map<string, Message[]>();
  for (const row of messages) {
    const block = row.blocks?.length === 1 ? row.blocks[0] : undefined;
    if (!row.itemId || row.status !== 'completed' || block?.type !== 'text'
      || rewritten.has(row.itemId)) continue;
    const segments = segmentsByItem.get(row.itemId);
    const firstSeq = firstByItem.get(row.itemId);
    if (!segments || firstSeq === undefined) continue;
    if (segments.length === 1 && (segments[0].afterTool ?? -1) < firstSeq) continue;
    const contents = segments.map(segment => segment.chunks.join(''));
    // A missing delta or an authoritative snapshot that revises earlier text
    // leaves the exact boundaries unknown. Keep the complete canonical body.
    if (contents.join('') !== row.content) continue;
    fragments.set(row.id, segments.map(({ seq, eventId }, index) => {
      const last = index === segments.length - 1;
      const suffix = last ? '' : `:history-text:${seq}`;
      return { ...row, id: row.id + suffix, content: contents[index],
        eventId: last ? row.eventId : eventId,
        historyOrder: { ...row.historyOrder, seq },
        blocks: [{ ...block, id: block.id + suffix, content: contents[index] }] };
    }));
  }

  if (!fragments.size) return messages;
  return orderTranscript(messages.flatMap(row => {
    const split = fragments.get(row.id);
    if (split) return split;
    const seq = row.itemId ? firstByItem.get(row.itemId) : undefined;
    return seq === undefined ? [row] : [{ ...row, historyOrder: { ...row.historyOrder, seq } }];
  }));
}

function enrichCanonicalRun(
  canonical: Message[],
  fallback: Message[],
): Message[] {
  const fallbackUser = fallback.find((message) => message.role === 'user');
  const hasCanonicalUser = canonical.some((message) => message.role === 'user');
  const fallbackModels = fallback.filter((message) => message.role === 'model');
  const canonicalModels = canonical.filter((message) => message.role === 'model');
  const lastCanonicalModel = canonicalModels.at(-1);
  const lastFallbackModel = fallbackModels.at(-1);

  const enriched = canonical.map((message) => {
    if (message.role === 'user' && fallbackUser) {
      return {
        ...message,
        ...fallbackUser,
        invocationId: message.invocationId || fallbackUser.invocationId,
      };
    }
    if (message === lastCanonicalModel && lastFallbackModel) {
      return withHistoryBlocks({
        ...message,
        responseId: lastFallbackModel.responseId || message.responseId,
        traceId: lastFallbackModel.traceId || message.traceId,
        rootSpanId: lastFallbackModel.rootSpanId || message.rootSpanId,
      });
    }
    return withHistoryBlocks(message);
  });

  // Some RuntimeEvent/v2 producers persist only model-side activity. The
  // cumulative Messages row remains the durable source for that turn's user
  // input, so retain it when canonical replay has no user item of its own.
  return fallbackUser && !hasCanonicalUser
    ? [fallbackUser, ...enriched]
    : enriched;
}

/**
 * A newest-first event page can begin in the middle of a long run. Keep the
 * complete Messages projection for readable user/assistant text, but enrich
 * its last assistant row with any durable reasoning and tool facts already
 * present in the loaded event window. This lets upward pagination reveal old
 * tool calls page by page without waiting until the run.started boundary is
 * fetched.
 */
function enrichPartialCanonicalRun(
  fallback: Message[],
  canonical: Message[],
): Message[] {
  const partialModels = canonical.filter((message) => message.role === 'model');
  const partialTools = partialModels.flatMap(message => Object.values(message.tools || {})
    .map(tool => ({ tool, scope: message.scopeId })));
  const matching = (callId: string | undefined, scope: string | undefined) => {
    if (!callId) return undefined;
    const candidates = partialTools.filter(entry => entry.tool.callId === callId
      && (!scope || entry.scope === scope));
    // Legacy cumulative rows may omit scope. Match only an unambiguous call.
    return candidates.length === 1 ? candidates[0].tool : undefined;
  };
  const additionalTools = partialTools.filter(entry => !fallback.some(message =>
    Object.values(message.tools || {}).some(tool => tool.callId
      && matching(tool.callId, message.scopeId) === entry.tool)));
  const partialReasoning = partialModels
    .map((message) => String(message.reasoning || '').trim())
    .filter(Boolean)
    .join('\n\n');
  const target = [...fallback].reverse().find((message) => message.role === 'model');
  if (!target || (partialTools.length === 0 && !partialReasoning)) {
    return fallback;
  }
  return fallback.map(message => {
    const tools = Object.fromEntries(Object.entries(message.tools || {}).map(([key, tool]) => {
      const update = matching(tool.callId, message.scopeId);
      return [key, update ? { ...tool, ...update, ...mergeHistoryToolFacts(tool, update), name: tool.name } : tool];
    }));
    const added = message === target ? additionalTools : [];
    for (const { tool, scope } of added) {
      const key = !tools[tool.name] ? tool.name : JSON.stringify([scope || '', tool.callId || tool.name]);
      tools[key] = tool;
    }
    const blocks = message.blocks?.map(block => {
      if (block.type !== 'tool') return block;
      const id = block.extra?.callId;
      const update = typeof id === 'string' ? matching(id, message.scopeId) : undefined;
      return update ? { ...block, ...mergeHistoryToolFacts(block, update) } : block;
    });
    // Retain the persisted interleaving; only genuinely new calls need blocks.
    const addedBlocks = buildBlocksFromHistory({ tools: Object.fromEntries(added.map(({ tool, scope }) =>
      [JSON.stringify([scope || '', tool.callId || tool.name]), tool])) });
    const firstText = blocks?.findIndex(block => block.type === 'text') ?? -1;
    return withHistoryBlocks({
      ...message,
      ...(message === target ? { reasoning: message.reasoning || partialReasoning || undefined } : {}),
      tools: Object.keys(tools).length ? tools : message.tools,
      blocks: blocks && addedBlocks.length
        ? [...blocks.slice(0, firstText < 0 ? blocks.length : firstText), ...addedBlocks,
            ...blocks.slice(firstText < 0 ? blocks.length : firstText)] : blocks,
    });
  });
}

/**
 * A RuntimeEvent/v2 run only replaces the compatibility projection once its
 * terminal assistant output is present. A user item, run transition, or an
 * open stream snapshot alone proves that the run exists, but does not prove
 * that replay can render its reply. Treating that partial evidence as
 * authoritative used to erase a persisted assistant message after refresh.
 */
function completedCanonicalRunIds(messages: Message[]): Set<string> {
  return new Set(
    messages
      .filter((message) => (
        message.role === 'model'
        && message.eventType === 'assistant_message'
        && Boolean(String(message.content || '').trim())
        && Boolean(message.invocationId)
      ))
      .map((message) => String(message.invocationId)),
  );
}

const INTERACTION_RESOLUTION_EVENTS = new Set([
  'approval.resolved',
  'interaction.resolved',
  'interaction.cancelled',
  'interaction.canceled',
  'a2ui.action',
]);

function cancelledInteractionRunIds(
  records: PersistedSessionEventRecord[],
): Set<string> {
  const cancelled = new Set<string>();
  for (const persisted of records) {
    const content = record(persisted.Content) || {};
    const runtime = record(content.runtime_event || content.runtimeEvent) || {};
    const payload = record(content.payload) || record(runtime.payload) || {};
    const eventType = String(
      persisted.EventType
      || content.event_type
      || content.eventType
      || runtime.event_type
      || '',
    ).toLowerCase();
    if (!INTERACTION_RESOLUTION_EVENTS.has(eventType)) continue;
    const action = String(
      content.outcome
      || content.action
      || content.name
      || content.status
      || payload.outcome
      || payload.action
      || payload.name
      || payload.status
      || '',
    ).toLowerCase();
    if (!['cancel', 'cancelled', 'canceled'].includes(action)) continue;
    const runId = String(
      persisted.InvocationId
      || content.runId
      || content.run_id
      || payload.runId
      || payload.run_id
      || runtime.run_id
      || '',
    ).trim();
    if (runId) cancelled.add(runId);
  }
  return cancelled;
}

function langGraphHistorySelection(frames: (KernelSessionEventFrame | null)[]) {
  // Newest-first pages can lack run.started. Apply the same decision before
  // compatibility translation combines multiple items into a single string.
  const selections = new Map<string, LangGraphOutputRefs | null>();
  for (const frame of frames) {
    if (!frame || typeof frame.run_id !== 'string' || selections.has(frame.run_id)
      || !String(frame.event_type).startsWith('run.')) continue;
    const refs = langGraphTerminalRefs(frame);
    if (refs !== undefined) selections.set(frame.run_id, refs);
  }
  const excluded = new Set<string>();
  if (!selections.size) return { excluded, selections };
  for (const frame of frames) {
    if (!frame || frame.item_kind !== 'message' || record(frame.source)?.framework !== 'langgraph') continue;
    const refs = selections.get(String(frame.run_id));
    if (refs && !selectedLangGraphText(refs, frame.scope_id, frame.item_id,
      Boolean(frame.parent_scope_id), frame.event_type === 'item.failed')) {
      excluded.add(JSON.stringify([frame.run_id, frame.scope_id, frame.item_id]));
    }
  }
  return { excluded, selections };
}

function selectedMessageFrame(frame: KernelSessionEventFrame, refs?: LangGraphOutputRefs | null) {
  if (!refs || frame.item_kind !== 'message' || record(frame.source)?.framework !== 'langgraph') return frame;
  const ids = selectedPartIds(refs, frame.scope_id, frame.item_id);
  if (!ids) return frame;
  // Only the authoritative snapshot can replace a partial page's missing deltas.
  if (frame.event_type !== 'item.completed') return null;
  const snapshot = record(frame.snapshot);
  if (!Array.isArray(snapshot?.parts)) return null;
  const parts = new Map<string, Record<string, unknown>>();
  for (const entry of snapshot.parts) {
    const part = record(entry);
    if (part?.content_type === 'text' && typeof part.part_id === 'string'
      && typeof part.text === 'string') parts.set(part.part_id, part);
  }
  return { ...frame, snapshot: { ...snapshot, parts: selectedParts(ids, parts) } };
}

/**
 * Rebuild the transcript for runs that have canonical RuntimeEvent/v2
 * history. Cumulative ListSessionMessages rows remain only a compatibility
 * fallback for legacy runs; they never co-own a canonical run.
 */
export function rebuildPersistedSessionHistory(
  fallbackMessages: Message[],
  records: PersistedSessionEventRecord[],
  sessionId: string,
  profile: 'flat-v1' | 'agent-block-v1' = 'flat-v1',
  firstSourceSeqId?: number,
): {
  messages: Message[];
  canonicalRunIds: string[];
  translatedEvents: SessionEventRecord[];
} {
  // Older message pages are mapped separately before joining this cache.
  // Reconcile their cumulative snapshots again without mutating cached rows.
  fallbackMessages = coalesceHistoryToolCalls(fallbackMessages);
  const translator = new KernelRunEventTranslator(sessionId);
  const translatedEvents: SessionEventRecord[] = [];
  const canonicalRunIds = new Set<string>();
  const canonicalTerminalRunIds = new Set<string>();
  const fullyObservedRunIds = new Set<string>();

  const orderedRecords = (records || []).filter(row => sessionEventIdentity(row, sessionId)).sort(
    (left, right) => Number(left.SeqId || 0) - Number(right.SeqId || 0),
  );
  const startsAtSessionBeginning = Number(firstSourceSeqId ?? orderedRecords[0]?.SeqId ?? 0) <= 1;
  const historyFrames = toolHistoryFrames(orderedRecords);
  const { excluded: excludedText, selections } = langGraphHistorySelection(historyFrames);
  // A partial page may contain the message start but not the root run start.
  // The compatibility translator emits its text after the tool has completed.
  // Match full replay order without changing the event sequence used by cursors.
  const feedback = new Map<string, KernelSessionEventFrame>();
  const messageStarts = new Map<string, number>();
  for (const [index, persisted] of orderedRecords.entries()) {
    const frame = historyFrames[index];
    if (!frame) continue;
    const runId = String(frame.run_id || '').trim();
    if (runId) {
      if (frame.event_type === 'item.completed' && frame.item_kind === 'message'
        && persisted.Metadata?.response_id === runId && persisted.InvocationId === runId) feedback.set(runId, frame);
      canonicalRunIds.add(runId);
      if (!frame.parent_scope_id && ['run.completed', 'run.failed', 'run.cancelled', 'run.canceled'].includes(String(frame.event_type))) {
        canonicalTerminalRunIds.add(runId);
      }
      const source = record(frame.source);
      const sourceMetadata = record(source?.metadata);
      const containsRunStart = String(frame.event_type || '') === 'run.started';
      const containsUserItem = sourceMetadata?.native_item_kind === 'userMessage';
      if (startsAtSessionBeginning || containsRunStart || containsUserItem) {
        fullyObservedRunIds.add(runId);
      }
    }
    if (frame.item_kind === 'message' && frame.item_id
      && (frame.event_type === 'item.started' || frame.event_type === 'item.updated')) {
      const key = JSON.stringify([runId, frame.scope_id || runId, frame.item_id]);
      if (!messageStarts.has(key)) messageStarts.set(key, Number(persisted.SeqId || frame.seq));
    }
    if (excludedText.size && frame.item_kind === 'message'
      && excludedText.has(JSON.stringify([runId, frame.scope_id, frame.item_id]))) continue;
    const selected = selectedMessageFrame(frame, selections.get(runId));
    if (!selected) continue;
    const translated = translator.translate(selected);
    if (!translated) continue;
    translatedEvents.push({
      ...translated,
      SeqId: Number(persisted.SeqId || translated.SeqId || 0),
      Timestamp: eventTimestamp(persisted.Timestamp || translated.Timestamp),
    } as SessionEventRecord);
  }

  const projected = (buildMessagesFromSessionEvents(translatedEvents) as Message[])
    .filter((message) => message.invocationId && canonicalRunIds.has(message.invocationId));
  const fallbackByRun = new Map<string, Message[]>();
  for (const message of fallbackMessages) {
    const runId = String(message.invocationId || '');
    if (!runId) continue;
    const list = fallbackByRun.get(runId);
    if (list) list.push(message);
    else fallbackByRun.set(runId, [message]);
  }

  // A partially persisted canonical run must never make the older Server
  // projection disappear. This matters during upgrade: a historical runtime
  // may have written the user item but not a terminal agentMessage item.
  const completeCanonicalRunIds = new Set(
    [...completedCanonicalRunIds(projected)].filter((runId) => fullyObservedRunIds.has(runId)),
  );
  // Strict replay is authoritative only after the actual root start and
  // descriptor item starts have been loaded. Newest-first pages commonly
  // begin inside a child scope, even when its terminal descriptor is present.
  const framesByRun = new Map<string, KernelSessionEventFrame[]>();
  for (const frame of historyFrames) {
    if (frame?.schema_version !== 2 || !frame.run_id) continue;
    const runId = String(frame.run_id);
    const frames = framesByRun.get(runId) || [];
    frames.push(frame);
    framesByRun.set(runId, frames);
  }
  const hasDescriptor = (frame: KernelSessionEventFrame) =>
    [record(frame.initial), record(frame.snapshot), record(frame.update)].some(holder =>
      record(holder?.data)?.schema === 'execution.scope/v1'
      || Array.isArray(holder?.parts) && holder.parts.some(part =>
        record(record(part)?.data)?.schema === 'execution.scope/v1'));
  const remoteRuns = new Set([...framesByRun].filter(([, frames]) =>
    frames.some(hasDescriptor)).map(([runId]) => runId));
  const replayedRuns = new Map<string, Message[]>();
  const failedStrictRuns = new Set<string>();
  const supplementalMessages: Message[] = [];
  for (const [runId, frames] of framesByRun) {
    const hasRootStart = frames.some(frame => frame.event_type === 'run.started' && !frame.parent_scope_id);
    const terminal = frames.find(frame => !frame.parent_scope_id && !isInputInterrupt(frame)
      && ['run.completed', 'run.failed', 'run.canceled', 'run.cancelled', 'run.interrupted'].includes(String(frame.event_type)));
    // The newest page may include only the final receipt. Show the bounded
    // MCP warning immediately without replaying a partial tool transcript.
    const stopped = terminal && (['run.canceled', 'run.cancelled', 'run.interrupted'].includes(String(terminal.event_type))
      || (terminal.event_type === 'run.failed' && !isNonPublicRunFrame(terminal) && mcpUnknownMessage(terminal.error)));
    const canReplay = remoteRuns.has(runId) || completeCanonicalRunIds.has(runId) || stopped
      || frames.some(frame => ['item.failed', 'run.failed'].includes(String(frame.event_type)));
    const starts = new Set<string>();
    const descriptorStartsLoaded = frames.every(frame => {
      const key = JSON.stringify([frame.scope_id, frame.item_id]);
      if (frame.event_type === 'item.started') starts.add(key);
      return !hasDescriptor(frame) || starts.has(key);
    });
    // A newest-only page may contain a plan or root stop without the reply.
    // These rows supplement the fallback until a complete run can replace it.
    const partial = !canReplay || !hasRootStart || !descriptorStartsLoaded;
    const replayFrames = partial
      ? frames.filter(frame => (stopped && frame === terminal) || (!frame.parent_scope_id && runtimePlanKind(frame)))
      : frames;
    if (!replayFrames.length) continue;
    // One malformed run must not prevent other runs or independent
    // Interaction/v1 records on this page from being hydrated.
    try {
      const ingress = new RuntimeConversationIngress(sessionId, undefined, profile);
      const operations: HistoryReplayOperation[] = [];
      const mayInterleave = frames.some(frame => frame.item_kind === 'tool_call')
        && frames.some(frame => frame.event_type === 'run.completed' && !frame.parent_scope_id);
      for (const frame of replayFrames) {
        const item = ingress.apply(frame);
        if (!item || !mayInterleave) continue;
        const assistantText = item.kind === 'assistant_text' && item.visibility === 'public';
        const writesText = assistantText && item.operation === 'append' && typeof item.payload.text === 'string';
        operations.push({
          itemId: item.itemId, scope: String(frame.scope_id), seq: Number(frame.seq), eventId: String(frame.event_id),
          toolCall: item.payload.sourceKind === 'tool_call',
          text: writesText ? String(item.payload.text) : undefined,
          rewritesText: assistantText && (frame.event_type === 'item.snapshot_replaced'
            || (frame.event_type === 'item.updated' && item.operation !== 'append')),
        });
      }
      const state = ingress.snapshot();
      const presentation = projectConversationItems(state, { profile });
      const timestamp = eventTimestamp(frames[0].timestamp);
      const messages = projectConversationStreamForHostedUi({
        state, presentation, runId,
        cursor: Math.max(...frames.map(frame => Number(frame.seq || 0))),
      }).messages.map((message, index) => {
        // Agent-block rows use a qualified [run, scope, item] identity. Both
        // profiles must retain the item's position, not the root run's start.
        const first = frames.find(frame => (frame.event_id === message.eventId || frame.item_id === message.itemId
          || JSON.stringify([frame.run_id, frame.scope_id, frame.item_id]) === message.itemId)
          && (!message.scopeId || frame.scope_id === message.scopeId)) || frames[0];
        return { ...message, invocationId: runId, timestamp: timestamp + index,
          historyOrder: { seq: Number(first.seq), index } };
      });
      if (partial) {
        supplementalMessages.push(...messages);
        continue;
      }
      replayedRuns.set(runId, presentation.terminalStatus === 'completed'
        ? interleaveHistoricalText(messages, operations) : messages);
    } catch (error) {
      failedStrictRuns.add(runId);
      console.warn(`[SessionHistory] strict replay skipped for run ${runId}:`, error instanceof Error ? error.message : 'invalid runtime history');
    }
  }
  for (const runId of new Set([...remoteRuns, ...failedStrictRuns])) {
    if (!replayedRuns.has(runId)) completeCanonicalRunIds.delete(runId);
  }
  const cancelledRunIds = cancelledInteractionRunIds(orderedRecords);
  const canonicalMessages = [...completeCanonicalRunIds].flatMap((runId) => enrichCanonicalRun(
    projected.filter((message) => message.invocationId === runId),
    fallbackByRun.get(runId) || [],
  ));
  const partialFallbackByRun = new Map<string, Message[]>();
  const partialCanonicalMessages: Message[] = [];
  for (const [runId, fallback] of fallbackByRun) {
    if (completeCanonicalRunIds.has(runId) || !canonicalRunIds.has(runId)) continue;
    const canonical = projected.filter((message) => message.invocationId === runId);
    // During an active run the compatibility endpoint can legitimately have
    // only the user row. Keep any streamed canonical assistant text visible
    // after refresh; once a legacy model row exists it remains the fallback
    // source and canonical facts are merged into it above.
    const hasVisibleFallbackModel = fallback.some(
      (message) => message.role === 'model' && String(message.content || '').trim(),
    );
    // An empty compatibility row may own a card, but not a second copy of
    // the canonical tool facts rendered below. Enrich only the legacy text
    // projection that actually replaces those canonical model rows.
    partialFallbackByRun.set(runId, hasVisibleFallbackModel
      ? enrichPartialCanonicalRun(fallback, canonical) : fallback);
    if (!hasVisibleFallbackModel) {
      partialCanonicalMessages.push(...canonical.map(withHistoryBlocks));
    }
  }
  for (const runId of canonicalRunIds) {
    if (completeCanonicalRunIds.has(runId) || fallbackByRun.has(runId)) continue;
    partialCanonicalMessages.push(
      ...projected
        .filter((message) => message.invocationId === runId)
        .map(withHistoryBlocks),
    );
  }
  const partialFallbackMessageById = new Map(
    [...partialFallbackByRun.values()].flat().map((message) => [message.id, message]),
  );
  const retainedFallback = fallbackMessages.filter((message) => (
    !(message.role === 'model'
      && message.invocationId
      && cancelledRunIds.has(message.invocationId))
    && (
      message.role === 'a2ui'
      || !message.invocationId
      || !completeCanonicalRunIds.has(message.invocationId)
    )
  )).map((message) => partialFallbackMessageById.get(message.id) || message);
  const orderedPartial = partialCanonicalMessages.map(message => {
    if (!message.itemId || message.role !== 'model' || !message.content) return message;
    const seq = messageStarts.get(JSON.stringify([message.runId, message.scopeId, message.itemId]));
    return seq && Number.isSafeInteger(seq)
      ? { ...message, historyOrder: { ...message.historyOrder, seq } } : message;
  });
  let messages = orderTranscript([...retainedFallback, ...canonicalMessages, ...orderedPartial, ...supplementalMessages]);

  for (const [runId, projectedRemote] of replayedRuns) {
    if (!projectedRemote.length) continue;
    const belongsToRun = (message: Message) => message.invocationId === runId || message.runId === runId;
    const index = messages.findIndex(belongsToRun);
    const fallback = messages.filter(belongsToRun);
    const input = fallback.find(message => message.role === 'user');
    const replacement = remoteRuns.has(runId)
      ? input && !projectedRemote.some(message => message.role === 'user')
        ? [input, ...projectedRemote] : projectedRemote
      : enrichCanonicalRun(projectedRemote, fallback);
    const retained = messages.filter(message => !belongsToRun(message));
    const insertion = index < 0 ? retained.length : index;
    messages = [...retained.slice(0, insertion), ...replacement, ...retained.slice(insertion)];
    completeCanonicalRunIds.add(runId);
  }

  const transcript = coalesceHistoryToolCalls(orderTranscript(
    applyLegacyTerminalReceipts(messages, orderedRecords, canonicalTerminalRunIds),
  ));
  // A stream may interleave an answer with tools. Attach the rating to
  // exactly one selected text row, even if an item spans several pages.
  for (const [run, target] of feedback) {
    const row = transcript.findLastIndex(message => (message.runId || message.invocationId) === run
      && message.role === 'model' && message.content.trim() && (message.eventId === target.event_id
        || message.itemId === JSON.stringify([run, target.scope_id, target.item_id])
        || (message.itemId === target.item_id && message.scopeId === target.scope_id)));
    if (row >= 0 && !transcript[row].responseId) transcript[row] = { ...transcript[row], responseId: run };
  }
  return {
    messages: applyPersistedToolOutcomes(transcript, orderedRecords, historyFrames, sessionId, canonicalTerminalRunIds),
    canonicalRunIds: [...completeCanonicalRunIds],
    translatedEvents,
  };
}
