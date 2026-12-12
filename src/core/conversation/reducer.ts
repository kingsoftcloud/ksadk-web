import { validateAgentItem } from './agent.js';
import type {
  ConversationItem,
  ConversationItemReducerState,
} from './types.js';

export function createConversationItemState(): ConversationItemReducerState {
  return { items: [], appliedSources: [] };
}

function terminal(item: ConversationItem): boolean {
  return item.lifecycle === 'completed' || item.lifecycle === 'failed';
}

function appendPayload(
  previous: Record<string, unknown>,
  incoming: Record<string, unknown>,
): Record<string, unknown> {
  const payload = { ...previous, ...incoming };
  if (typeof previous.text === 'string' && typeof incoming.text === 'string') {
    payload.text = previous.text + incoming.text;
  }
  for (const key of ['data', 'operations'] as const) {
    if (Array.isArray(previous[key]) && Array.isArray(incoming[key])) {
      payload[key] = [...previous[key], ...incoming[key]];
    }
  }
  return payload;
}

function sourceKeys(incoming: ConversationItem): string[] {
  return incoming.sourceEventIds.map(
    // JSON encodes the tuple boundaries, unlike delimiter concatenation where
    // a valid identifier containing the delimiter can collide with another
    // `(itemId, sourceEventId)` pair.
    (source) => JSON.stringify([incoming.itemId, source]),
  );
}

// Both reducers use the same validation and content rules. They accumulate
// accepted source IDs separately so a stream need only copy them on read.
function mergeItem(
  previous: ConversationItem | undefined,
  incoming: ConversationItem,
): ConversationItem | undefined {
  validateAgentItem(incoming, previous);
  if (!previous) return incoming;
  if (previous.runId !== incoming.runId || previous.parentItemId !== incoming.parentItemId) {
    throw new Error('Conversation item locator changed');
  }
  if ((previous.nativeRef.scopeId || previous.nativeRef.scope_id)
    !== (incoming.nativeRef.scopeId || incoming.nativeRef.scope_id)) {
    throw new Error('Conversation item scope changed');
  }
  if (previous.payload.callId && incoming.payload.callId && previous.payload.callId !== incoming.payload.callId) {
    throw new Error('Conversation call identity changed');
  }
  if (terminal(previous) && !terminal(incoming)) return;
  if (previous.kind !== incoming.kind) {
    return {
      ...incoming,
      kind: 'unknown',
      operation: 'replace',
      payloadSchemaRef: 'conversation.item.unknown/v1',
      payload: { summary: 'The content type changed for the same item and was safely degraded.' },
    };
  }
  return incoming.operation === 'append'
    ? { ...incoming, payload: appendPayload(previous.payload, incoming.payload) }
    : incoming;
}

/**
 * Replays are idempotent per (itemId, sourceEventId). Different items with
 * identical content remain distinct and late deltas cannot reopen a terminal.
 */
export function reduceConversationItem(
  state: ConversationItemReducerState,
  incoming: ConversationItem,
): ConversationItemReducerState {
  const keys = sourceKeys(incoming);
  const seen = new Set(state.appliedSources);
  if (keys.every(key => seen.has(key))) return state;
  keys.forEach(key => seen.add(key));
  const index = state.items.findIndex(item => item.itemId === incoming.itemId);
  const previous = state.items[index];
  const next = mergeItem(previous, incoming);
  if (!next) return { ...state, appliedSources: [...seen] };
  const items = [...state.items];
  if (previous) {
    const ids = new Set([...previous.sourceEventIds, ...incoming.sourceEventIds]);
    items[index] = { ...next, sourceEventIds: [...ids] };
  } else {
    items.push(next);
  }
  return { items, appliedSources: [...seen] };
}

/** A run-local index for stream consumers that do not need intermediate snapshots. */
export class ConversationItemReducer {
  private readonly items = new Map<string, { item: ConversationItem; sources?: Set<string> }>();
  private readonly seen = new Set<string>();

  apply(item: ConversationItem): boolean {
    const keys = sourceKeys(item);
    if (keys.every(key => this.seen.has(key))) return false;
    const entry = this.items.get(item.itemId);
    const next = mergeItem(entry?.item, item);
    // A rejected locator must be retryable. A late delta is seen but does
    // not become one of the terminal item's contributing sources.
    keys.forEach(key => this.seen.add(key));
    if (!next) return false;
    const stored = { ...next, nativeRef: { ...next.nativeRef }, payload: { ...next.payload } };
    if (entry) {
      entry.sources ??= new Set(entry.item.sourceEventIds);
      for (const id of item.sourceEventIds) entry.sources.add(id);
      entry.item = stored;
    } else {
      stored.sourceEventIds = [...item.sourceEventIds];
      this.items.set(item.itemId, { item: stored });
    }
    return true;
  }

  applyAll(items: Iterable<ConversationItem>): void {
    for (const item of items) this.apply(item);
  }

  snapshot(): ConversationItemReducerState {
    return {
      items: Array.from(this.items.values(), ({ item, sources }) => ({
        ...item,
        sourceEventIds: [...(sources ?? item.sourceEventIds)],
        payload: { ...item.payload },
        nativeRef: { ...item.nativeRef },
      })),
      appliedSources: [...this.seen],
    };
  }
}
