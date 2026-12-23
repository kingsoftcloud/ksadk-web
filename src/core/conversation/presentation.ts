import { publicRunFailure } from '../../utils/error.js';
import type {
  ConversationArtifact,
  ConversationItem,
  ConversationItemKind,
  ConversationItemReducerState,
  ConversationPresentation,
  ConversationProjectionOptions,
  ConversationTextPresentation,
  ConversationTimelineEntry,
} from './types.js';
import { mergeA2uiMessages } from '../a2ui/history.js';
import { type LangGraphOutputRefs, langGraphOutputRefs, selectedLangGraphText } from './langgraph-output.js';
import { planSteps } from './plan.js';
import { findA2uiActivityOwner, type A2uiActivityOwner } from '../a2ui/transcript.js';

const SUPPORTED_SCHEMAS: Partial<Record<ConversationItemKind, string>> = {
  user_message: 'conversation.item.user_message/v1',
  assistant_text: 'conversation.item.assistant_text/v1',
  reasoning: 'conversation.item.reasoning/v1',
  plan: 'conversation.item.plan/v1',
  tool_call: 'conversation.item.tool-call/v1',
  agent: 'conversation.item.agent/v1',
  approval: 'conversation.item.approval/v1',
  artifact: 'conversation.item.artifact/v1',
  a2ui: 'conversation.item.a2ui/v1',
  error: 'conversation.item.error/v1',
};

function itemLifecycleTerminal(item: ConversationItem): boolean {
  return item.lifecycle === 'completed' || item.lifecycle === 'failed';
}

/**
 * Return a run-level terminal state only for an explicit run status.
 *
 * Item lifecycle is scoped to one item. A completed user message, tool call,
 * approval, usage report, or provider notification must never unlock the
 * composer while the containing run is still active.
 */
export function conversationTerminalReason(
  item: ConversationItem,
): ConversationPresentation['terminalReason'] {
  if (item.parentItemId || item.nativeRef.parentScopeId || item.nativeRef.parent_scope_id) return undefined;
  if ((item.kind !== 'progress' && item.kind !== 'error')
    || !itemLifecycleTerminal(item)) return undefined;
  // Structured input also uses the progress kind. Its completed response
  // must never settle the enclosing run.
  if (item.payloadSchemaRef && item.payloadSchemaRef !== `conversation.item.${item.kind}/v1`) return undefined;
  const status = typeof item.payload.status === 'string'
    ? item.payload.status.toLowerCase()
    : '';
  if (status === 'completed' || status === 'failed') return status;
  if (['aborted', 'canceled', 'cancelled'].includes(status)) return 'cancelled';
  if (status === 'incomplete' || status === 'interrupted') return 'interrupted';
  return undefined;
}

export function conversationTerminalStatus(
  item: ConversationItem,
): ConversationPresentation['terminalStatus'] {
  const reason = conversationTerminalReason(item);
  return reason && (reason === 'completed' ? 'completed' : 'failed');
}

function isStop(item: ConversationItem): boolean {
  const reason = conversationTerminalReason(item);
  return reason === 'cancelled' || reason === 'interrupted';
}

function schemaSupported(item: ConversationItem): boolean {
  const expected = SUPPORTED_SCHEMAS[item.kind];
  return expected === undefined || expected === item.payloadSchemaRef;
}

function safeArtifactUri(value: unknown): string | null {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    const parsed = new URL(value);
    if ((parsed.protocol !== 'http:' && parsed.protocol !== 'https:')
      || parsed.username
      || parsed.password) {
      return null;
    }
    return parsed.toString();
  } catch {
    return null;
  }
}

function projectTextItem(item: ConversationItem): ConversationTextPresentation {
  return {
    id: item.itemId,
    parentId: item.parentItemId || null,
    runId: item.runId,
    kind: item.kind as ConversationTextPresentation['kind'],
    text: typeof item.payload.text === 'string' ? item.payload.text : '',
    lifecycle: item.lifecycle,
  };
}

function projectArtifact(item: ConversationItem): ConversationArtifact {
  const artifactId = typeof item.payload.artifactId === 'string' && item.payload.artifactId
    ? item.payload.artifactId
    : item.itemId;
  const rawSize = item.payload.sizeBytes ?? item.payload.size;
  const sizeBytes = typeof rawSize === 'number' && Number.isFinite(rawSize) && rawSize >= 0
    ? rawSize
    : null;
  const uri = safeArtifactUri(item.payload.uri);
  return {
    artifactId,
    itemId: item.itemId,
    runId: item.runId,
    sourceEventIds: [...item.sourceEventIds],
    id: item.itemId,
    name: typeof item.payload.name === 'string' && item.payload.name
      ? item.payload.name
      : 'Artifact',
    mimeType: typeof item.payload.mimeType === 'string' && item.payload.mimeType
      ? item.payload.mimeType
      : 'application/octet-stream',
    sizeBytes,
    status: item.lifecycle === 'failed' ? 'failed' : item.lifecycle === 'completed' ? (uri ? 'ready' : 'failed') : 'pending',
    uri,
  };
}

function payloadString(item: ConversationItem, field: string): string | null {
  const value = item.payload[field];
  return typeof value === 'string' && value ? value : null;
}

function presentationKey(item: ConversationItem, scopeOverride?: string): string {
  // Each turn/plan/updated snapshot has a fresh item ID. Keep the original
  // timeline position while replacing only this turn's step list.
  if (item.kind === 'plan' && planSteps(item.payload.steps)) {
    const scope = item.nativeRef.scopeId || item.nativeRef.scope_id || item.nativeRef.runId;
    if (scope) return `plan:${JSON.stringify([item.runId, scope])}`;
  }
  if (item.kind === 'tool_call') {
    const callId = payloadString(item, 'callId');
    if (callId) return `tool:${JSON.stringify([item.runId, scopeOverride ?? (item.nativeRef.scopeId || item.nativeRef.scope_id || ''), callId])}`;
  }
  if (item.kind === 'approval') {
    const interactionId = payloadString(item, 'interactionId');
    if (interactionId) return `approval:${interactionId}`;
  }
  if (item.kind === 'a2ui') {
    const surfaceId = payloadString(item, 'surfaceId');
    if (surfaceId) return `a2ui:${JSON.stringify([item.runId, surfaceId])}`;
  }
  return `item:${item.itemId}`;
}

function mergeTimelineItem(
  previous: ConversationItem,
  incoming: ConversationItem,
): ConversationItem {
  const preserveTerminal = itemLifecycleTerminal(previous) && !itemLifecycleTerminal(incoming);
  const a2ui = previous.kind === 'a2ui' && incoming.kind === 'a2ui'
    && Array.isArray(previous.payload.data) && Array.isArray(incoming.payload.data)
    ? { data: mergeA2uiMessages(previous.payload.data, incoming.payload.data) } : {};
  return {
    ...previous,
    ...incoming,
    itemId: previous.itemId,
    parentItemId: previous.parentItemId,
    sourceEventIds: [...new Set([...previous.sourceEventIds, ...incoming.sourceEventIds])],
    payload: { ...previous.payload, ...incoming.payload, ...a2ui, ...(previous.payload.sourceKind === 'tool_result' && incoming.payload.sourceKind === 'tool_call' ? {executionStatus:previous.payload.executionStatus, sourceKind:'tool_result'} : {}) },
    nativeRef: { ...previous.nativeRef, ...incoming.nativeRef },
    ...(preserveTerminal ? { lifecycle: previous.lifecycle, operation: previous.operation } : {}),
  };
}

function projectFlatTimeline(items: ConversationItem[]): ConversationTimelineEntry[] {
  const entries: ConversationTimelineEntry[] = [];
  const indices = new Map<string, number>();
  const toolCalls = new Set<string>();
  const a2uiOwners = new Map<string, Array<A2uiActivityOwner & { index: number }>>();
  // A native ToolNode reports its result one graph scope below the model
  // call. Prefer exact matches. Join across that edge only when unambiguous.
  const calls = new Map<string, number>();
  const exactResults = new Set<string>();
  const childResults = new Map<string, number>();
  const parentKey = (item: ConversationItem) => {
    const parent = item.nativeRef.parentScopeId;
    return item.nativeRef.framework === 'langgraph' && item.kind === 'tool_call'
      && item.payload.sourceKind === 'tool_result' && item.payload.callId && typeof parent === 'string'
      ? presentationKey(item, parent) : undefined;
  };
  for (const item of items) {
    if (item.nativeRef.framework === 'langgraph' && item.payload.sourceKind === 'tool_call') {
      const key = presentationKey(item);
      calls.set(key, (calls.get(key) ?? 0) + 1);
    }
    if (item.kind === 'tool_call' && item.payload.sourceKind === 'tool_result') exactResults.add(presentationKey(item));
    const parent = parentKey(item);
    if (parent) childResults.set(parent, (childResults.get(parent) ?? 0) + 1);
  }
  for (const item of items) {
    const exact = presentationKey(item);
    const parent = parentKey(item);
    const key = parent && !calls.has(exact) && !exactResults.has(parent) && calls.get(parent) === 1 && childResults.get(parent) === 1
      ? parent : exact;
    // Bare item IDs can repeat in another turn. Use the same run/scope/call
    // identity as the merge, including when the result arrives first.
    if (item.kind === 'tool_call' && item.payload.sourceKind === 'tool_call') toolCalls.add(key);
    const activity = item.kind === 'a2ui' ? {
      surfaceId: payloadString(item, 'surfaceId') || '', messages: [],
      ...(payloadString(item, 'interactionId') ? { interactionId: payloadString(item, 'interactionId')! } : {}),
    } : null;
    const incoming = activity ? { message: { id: item.itemId, runId: item.runId }, activity } : null;
    const owners = a2uiOwners.get(key) || [];
    const owner = incoming ? findA2uiActivityOwner(owners, incoming) : undefined;
    const index = incoming ? owner?.index : indices.get(key);
    if (index === undefined) {
      if (incoming) a2uiOwners.set(key, [...owners, { ...incoming, index: entries.length }]);
      else indices.set(key, entries.length);
      entries.push({ key: incoming ? `${key}:${item.itemId}` : key, item, sourceItemIds: [item.itemId] });
      continue;
    }
    if (owner && activity?.interactionId) owner.activity.interactionId = activity.interactionId;
    const previous = entries[index];
    entries[index] = {
      key: previous.key,
      item: mergeTimelineItem(previous.item, item),
      sourceItemIds: [...new Set([...previous.sourceItemIds, item.itemId])],
    };
  }
  return entries.map(entry => {
    const { item } = entry;
    if (item.kind !== 'tool_call' || item.payload.sourceKind !== 'tool_result') return entry;
    return { ...entry, item: { ...item, payload: { ...item.payload, orphan: !toolCalls.has(entry.key) } } };
  });
}

function triggerFamily(agent: ConversationItem, items: ConversationItem[]): ConversationItem[] {
  const trigger = agent.payload.trigger_ref as Record<string, unknown> | undefined;
  if (!trigger) return [];
  return items.filter((item) => (
    item.kind === 'tool_call'
    && item.runId === agent.runId
    && (item.nativeRef.scopeId || item.nativeRef.scope_id) === trigger.scope_id
    && (
      item.payload.callId === trigger.call_id
      || item.itemId === agent.parentItemId
    )
  ));
}

type AgentOwner = (item: ConversationItem) => ConversationItem | undefined;

function indexAgentOwners(items: ConversationItem[]): AgentOwner | undefined {
  const owners = new Map<string, { ids: Map<string, ConversationItem>; scopes: Map<unknown, ConversationItem> }>();
  for (const item of items) {
    if (item.kind !== 'agent') continue;
    let run = owners.get(item.runId);
    if (!run) {
      run = { ids: new Map(), scopes: new Map() };
      owners.set(item.runId, run);
    }
    run.ids.set(item.itemId, item);
    const scope = item.payload.scope_id;
    if (scope && !run.scopes.has(scope)) run.scopes.set(scope, item);
  }
  if (!owners.size) return;
  return item => {
    const run = owners.get(item.runId);
    if (!run) return;
    const parentScope = item.kind === 'agent'
      ? item.payload.parent_scope_id : item.nativeRef.scopeId || item.nativeRef.scope_id;
    const owner = (item.parentItemId && run.ids.get(item.parentItemId)) || run.scopes.get(parentScope);
    return owner !== item ? owner : undefined;
  };
}

function projectTimeline(items: ConversationItem[], ownerOf?: AgentOwner): ConversationTimelineEntry[] {
  if (!ownerOf) return projectFlatTimeline(items);
  const tools = new Map<string, ConversationItem[]>();
  const positions = new Map<ConversationItem, number>();
  const byId = new Map<string, number>();
  items.forEach((item, index) => {
    positions.set(item, index);
    byId.set(JSON.stringify([item.runId, item.itemId]), index);
    if (item.kind !== 'tool_call') return;
    const run = tools.get(item.runId);
    if (run) run.push(item);
    else tools.set(item.runId, [item]);
  });

  const hidden = new Set<ConversationItem>();
  const triggers = new Map<ConversationItem, string[]>();
  for (const item of items) {
    if (item.kind !== 'agent') continue;
    const family = triggerFamily(item, tools.get(item.runId) ?? []);
    family.forEach(tool => hidden.add(tool));
    triggers.set(item, family.map(tool => tool.itemId));
    // The trigger controls ordering even when the descriptor arrived first.
    const position = byId.get(JSON.stringify([item.runId, item.parentItemId]));
    if (position !== undefined) positions.set(item, position);
  }

  const root: ConversationItem[] = [];
  const children = new Map<ConversationItem, ConversationItem[]>();
  for (const item of items) {
    if (hidden.has(item)) continue;
    const owner = ownerOf(item);
    if (!owner) root.push(item);
    else {
      const group = children.get(owner);
      if (group) group.push(item);
      else children.set(owner, [item]);
    }
  }
  root.sort((a, b) => positions.get(a)! - positions.get(b)!);
  return projectFlatTimeline(root).map(entry => {
    if (entry.item.kind !== 'agent') return entry;
    return {
      ...entry,
      sourceItemIds: [...new Set([...(triggers.get(entry.item) ?? []), ...entry.sourceItemIds])],
      children: projectFlatTimeline(children.get(entry.item) ?? []),
    };
  });
}

function flattenAgentRuns(items: ConversationItem[]): ConversationItem[] {
  // Native scope IDs and output refs are local to a run. Keep the original
  // order even when a live turn is interleaved with a replayed delegation.
  const runs = new Map<string, ConversationItem[]>();
  for (const item of items) {
    if (item.kind === 'agent') runs.set(item.runId, []);
  }
  if (!runs.size) return items;
  for (const item of items) runs.get(item.runId)?.push(item);
  const omitted = new Set<ConversationItem>();
  const delegated = new Map<ConversationItem, ConversationItem>();
  for (const run of runs.values()) {
    const agents = run.filter(item => item.kind === 'agent');
    const triggers = new Set(agents.flatMap(agent => triggerFamily(agent, run)));
    const owners = new Set(agents.map(agent => agent.itemId));
    const scopes = new Set(agents.map(agent => agent.payload.scope_id).filter(Boolean));
    const terminal = run.find(item => conversationTerminalStatus(item));
    const refs = terminal?.payload.outputRefs ?? terminal?.payload.output_refs;
    const matches = (item: ConversationItem, ref: Record<string, unknown>) => (
      typeof ref?.scope_id === 'string' && typeof ref.item_id === 'string'
      && item.nativeRef.scopeId === ref.scope_id && item.nativeRef.runtimeItemId === ref.item_id
    );
    let hasReply = false;
    for (const item of run) {
      // Even flat clients must keep public warnings about unknown outcomes.
      if (item.kind === 'error') continue;
      if (item.kind === 'agent' || triggers.has(item)
        || (item.parentItemId && owners.has(item.parentItemId))
        || scopes.has(item.nativeRef.scopeId || item.nativeRef.scope_id)) {
        omitted.add(item);
      } else if (item.kind === 'assistant_text') {
        if (!terminal || (Array.isArray(refs) && refs.length && !refs.some(ref => matches(item, ref)))) {
          omitted.add(item);
        } else if (item.payload.text) hasReply = true;
      }
    }
    if (!terminal || hasReply || !Array.isArray(refs)) continue;
    const sources = refs.flatMap(ref => run.filter(item => item.kind === 'assistant_text'
      && item.visibility === 'public' && item.lifecycle === 'completed' && matches(item, ref)));
    if (sources.length) delegated.set(terminal, {
      ...sources[0], itemId: `${terminal.runId}:delegated-final`, parentItemId: null, nativeRef: {},
      payload: { text: sources.map(item => item.payload.text).join('') },
    });
  }
  return items.flatMap(item => {
    const answer = delegated.get(item);
    if (answer) return [answer, item];
    return omitted.has(item) ? [] : [item];
  });
}

function selectLangGraphReplies(items: ConversationItem[]): ConversationItem[] {
  const selections = new Map<string, LangGraphOutputRefs | undefined>();
  for (const item of items) {
    if (item.nativeRef.framework !== 'langgraph' || selections.has(item.runId)) continue;
    const reason = conversationTerminalReason(item);
    if (reason) selections.set(item.runId, reason === 'completed'
      ? langGraphOutputRefs(item.payload.outputRefs ?? item.payload.output_refs) : undefined);
  }
  if (!selections.size) return items;
  return items.flatMap(item => {
    const refs = selections.get(item.runId);
    if (!refs || item.kind !== 'assistant_text' || item.nativeRef.framework !== 'langgraph'
      || item.parentItemId) return [item];
    const native = item.nativeRef;
    const child = Boolean(native.parentScopeId || native.parent_scope_id);
    if (!selectedLangGraphText(refs, native.scopeId ?? native.scope_id,
      native.runtimeItemId ?? native.runtime_item_id, child, item.lifecycle === 'failed')) return [];
    if (!child) return [item];
    if (item.lifecycle !== 'completed' || item.visibility !== 'public') return [];
    // Use the selected snapshot in the root summary without changing the
    // reducer's child identity, which remains necessary for replay.
    const nativeRef = { ...native };
    delete nativeRef.parentScopeId;
    delete nativeRef.parent_scope_id;
    return [{ ...item, nativeRef }];
  });
}

/**
 * Produce passive renderer data. Unknown kinds or payload schema versions are
 * converted to fallback cards; A2UI and approvals remain typed data and are
 * never executed by this projection.
 */
export function projectConversationItems(
  state: ConversationItemReducerState,
  options: ConversationProjectionOptions = {},
): ConversationPresentation {
  let visible = state.items.filter((item) => (
    item.visibility === 'public'
    || (options.includeInternal === true && item.visibility === 'internal')
  ));
  visible = selectLangGraphReplies(visible);
  if (options.profile === 'flat-v1') visible = flattenAgentRuns(visible);
  // A retry may append another receipt with a new event id. A second
  // root status for the same run must not replace its first terminal fact.
  const settled = new Set<string>();
  const supported = visible.filter(schemaSupported).filter(item => {
    if (!conversationTerminalReason(item)) return true;
    if (settled.has(item.runId)) return false;
    settled.add(item.runId);
    return true;
  });
  const unsupported = visible.filter((item) => !schemaSupported(item));
  const textKinds: ReadonlySet<ConversationItemKind> = new Set([
    'user_message',
    'assistant_text',
    'reasoning',
  ]);
  const textItems = supported
    .filter((item) => textKinds.has(item.kind))
    .map(projectTextItem);
  const ownerOf = indexAgentOwners(supported);
  const isChild = (item: ConversationItem) => item.nativeRef.parentScopeId
    || item.nativeRef.parent_scope_id || ownerOf?.(item);
  const textSummary = (kind: ConversationItemKind): string => supported
    .filter((item) => item.kind === kind && !isChild(item))
    .map((item) => typeof item.payload.text === 'string' ? item.payload.text : '')
    .join('');
  const fallbackItems = [
    ...supported.filter((item) => item.kind === 'unknown'),
    ...unsupported,
  ];
  const failures = supported.filter(item => item.kind === 'error' && !isStop(item));
  const runId = visible.at(-1)?.runId || '';
  const terminalItem = [...supported].reverse().find((item) => (
    item.runId === runId && conversationTerminalStatus(item) !== undefined
  ));

  return {
    timeline: projectTimeline(supported.filter((item) => item.kind !== 'progress' || isStop(item)), ownerOf),
    output: textSummary('assistant_text'),
    reasoning: textSummary('reasoning'),
    textItems,
    toolItems: supported.filter((item) => item.kind === 'tool_call'),
    approvalItems: supported.filter((item) => item.kind === 'approval'),
    structuredInputItems: supported.filter((item) => (
      item.kind === 'progress'
      && item.payloadSchemaRef === 'conversation.item.structured-input/v1'
    )),
    a2uiItems: supported.filter((item) => item.kind === 'a2ui'),
    artifacts: supported
      .filter((item) => item.kind === 'artifact')
      .map(projectArtifact),
    fallbacks: [
      ...fallbackItems.map((item) => ({
        id: item.itemId,
        title: 'Unsupported content',
        detail: String(
          item.payload.summary
          || item.payload.originalKind
          || item.payloadSchemaRef,
        ),
        failed: item.lifecycle === 'failed',
      })),
      ...failures.map((item) => ({
        id: item.itemId,
        title: 'Run failed',
        detail: publicRunFailure(String(item.payload.error || 'The agent run failed.')),
        failed: true,
      })),
    ],
    runId,
    ...(settled.size ? { terminalRunIds: [...settled] } : {}),
    terminalReason: terminalItem ? conversationTerminalReason(terminalItem) : undefined,
    terminalStatus: terminalItem ? conversationTerminalStatus(terminalItem) : undefined,
  };
}
