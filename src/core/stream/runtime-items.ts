/**
 * Identity-aware runtime item reducer (schema v2).
 *
 * This is the single canonical store for streaming output. It reduces
 * identity-addressed item operations into a per-run projection, replacing the
 * legacy v1 heuristic dedup (lastText / per-agent accumulator / startswith /
 * suffix overlap / text hash). Every mutation is keyed by
 * `runId / scopeId / itemId / partId`; nothing here inspects body text to
 * decide identity.
 *
 * Ingress adapters normalize three sources into the same item operations:
 *   - Responses SSE output item ids      -> {@link responsesEventToItemOperations}
 *   - Session events `Metadata.RuntimeItem` -> {@link sessionEventToItemOperation}
 *   - Legacy server events (no identity)  -> synthesized `${invocationId}:legacy-assistant`
 */

export type RuntimeItemKind =
  | 'message'
  | 'reasoning'
  | 'tool_call'
  | 'tool_result'
  | 'artifact'
  | 'data'
  | 'status';

export type RuntimeItemPhase = 'commentary' | 'final_answer';

export type RuntimeItemStatus = 'open' | 'completed' | 'failed';

export type RunStatus = 'running' | 'interrupted' | 'completed' | 'failed' | 'canceled';

/** A single content part, addressed by `partId` within an item. */
export type RuntimeItemPart = {
  partId: string;
  contentType: 'text' | 'json' | 'data' | 'artifact' | 'tool_call' | 'tool_result';
  text?: string;
  value?: unknown;
};

/**
 * Normalized item operation. This is the only input the reducer accepts; all
 * ingress adapters produce this shape.
 */
export type RuntimeItemOperation =
  | {
      type: 'run_started';
      runId: string;
      scopeId?: string;
      eventId?: string;
      seq?: number;
    }
  | {
      type: 'run_completed' | 'run_failed' | 'run_canceled' | 'run_interrupted';
      runId: string;
      scopeId?: string;
      eventId?: string;
      seq?: number;
    }
  | {
      type: 'item_started';
      runId: string;
      scopeId: string;
      itemId: string;
      itemKind: RuntimeItemKind;
      phase?: RuntimeItemPhase;
      eventId?: string;
      seq?: number;
      initialParts?: RuntimeItemPart[];
    }
  | {
      type: 'item_updated';
      runId: string;
      scopeId: string;
      itemId: string;
      itemKind?: RuntimeItemKind;
      partId: string;
      op: 'append' | 'replace';
      part: RuntimeItemPart;
      eventId?: string;
      seq?: number;
    }
  | {
      type: 'item_snapshot_replaced';
      runId: string;
      scopeId: string;
      itemId: string;
      itemKind?: RuntimeItemKind;
      parts: RuntimeItemPart[];
      eventId?: string;
      seq?: number;
    }
  | {
      type: 'item_completed' | 'item_failed';
      runId: string;
      scopeId: string;
      itemId: string;
      itemKind?: RuntimeItemKind;
      parts?: RuntimeItemPart[];
      eventId?: string;
      seq?: number;
    };

export type RuntimeItem = {
  runId: string;
  scopeId: string;
  itemId: string;
  itemKind: RuntimeItemKind;
  phase?: RuntimeItemPhase;
  status: RuntimeItemStatus;
  parts: RuntimeItemPart[];
};

export type RuntimeItemSnapshot = {
  runId: string | null;
  status: RunStatus | null;
  items: RuntimeItem[];
};

/** Flat, render-ready projection of one item, keyed by its full identity. */
export type RuntimeItemProjection = {
  runId: string;
  scopeId: string;
  itemId: string;
  partId: string;
  itemKind: RuntimeItemKind;
  phase?: RuntimeItemPhase;
  completed: boolean;
  text: string;
};

function itemKey(scopeId: string, itemId: string): string {
  return JSON.stringify([scopeId, itemId]);
}

function clonePart(part: RuntimeItemPart): RuntimeItemPart {
  return { ...part };
}

function cloneItem(item: RuntimeItem): RuntimeItem {
  return { ...item, parts: item.parts.map(clonePart) };
}

/**
 * Reduces identity-addressed operations into a run projection.
 *
 * Identity rules (no heuristics):
 *   - An item is uniquely `(scopeId, itemId)`; a part is uniquely `partId`
 *     within that item.
 *   - `item_updated` with `op: 'append'` concatenates text onto the existing
 *     part; `op: 'replace'` overwrites it.
 *   - `item_snapshot_replaced` / `item_completed` replace the item's parts
 *     wholesale, so a completed snapshot never double-appends.
 *   - Re-applying an event with an already-seen `eventId` is an idempotent
 *     no-op (event-id replay), never a text comparison.
 */
export class RuntimeItemReducer {
  private runId: string | null = null;
  private status: RunStatus | null = null;
  private readonly items = new Map<string, RuntimeItem>();
  private readonly seenEventIds = new Set<string>();

  apply(operation: RuntimeItemOperation): void {
    if (operation.eventId) {
      if (this.seenEventIds.has(operation.eventId)) {
        return;
      }
      this.seenEventIds.add(operation.eventId);
    }

    switch (operation.type) {
      case 'run_started':
        this.runId = operation.runId;
        this.status = 'running';
        return;
      case 'run_interrupted':
        this.status = 'interrupted';
        return;
      case 'run_completed':
        this.status = 'completed';
        return;
      case 'run_failed':
        this.status = 'failed';
        return;
      case 'run_canceled':
        this.status = 'canceled';
        return;
      case 'item_started':
        this.startItem(operation);
        return;
      case 'item_updated':
        this.updateItem(operation);
        return;
      case 'item_snapshot_replaced':
        this.replaceSnapshot(operation);
        return;
      case 'item_completed':
      case 'item_failed':
        this.closeItem(operation);
        return;
    }
  }

  /** Apply a full event log. Idempotent per `eventId`, so replay is safe. */
  applyAll(operations: Iterable<RuntimeItemOperation>): void {
    for (const operation of operations) {
      this.apply(operation);
    }
  }

  /** Read one scoped item with the same copy semantics as snapshot(). */
  getItem(scopeId: string, itemId: string): RuntimeItem | undefined {
    const item = this.items.get(itemKey(scopeId, itemId));
    return item && cloneItem(item);
  }

  snapshot(): RuntimeItemSnapshot {
    return {
      runId: this.runId,
      status: this.status,
      items: Array.from(this.items.values(), cloneItem),
    };
  }

  private ensureItem(
    operation: { runId: string; scopeId: string; itemId: string; itemKind?: RuntimeItemKind },
  ): RuntimeItem {
    if (this.runId === null) {
      this.runId = operation.runId;
    }
    const key = itemKey(operation.scopeId, operation.itemId);
    let item = this.items.get(key);
    if (!item) {
      item = {
        runId: operation.runId,
        scopeId: operation.scopeId,
        itemId: operation.itemId,
        itemKind: operation.itemKind || 'message',
        status: 'open',
        parts: [],
      };
      this.items.set(key, item);
    }
    return item;
  }

  private startItem(
    operation: Extract<RuntimeItemOperation, { type: 'item_started' }>,
  ): void {
    const key = itemKey(operation.scopeId, operation.itemId);
    const existing = this.items.get(key);
    if (existing) {
      if (operation.phase !== undefined) {
        existing.phase = operation.phase;
      }
      return;
    }
    const item = this.ensureItem(operation);
    item.phase = operation.phase;
    if (operation.initialParts) {
      item.parts = operation.initialParts.map(clonePart);
    }
  }

  private updateItem(
    operation: Extract<RuntimeItemOperation, { type: 'item_updated' }>,
  ): void {
    const item = this.ensureItem(operation);
    const index = item.parts.findIndex((part) => part.partId === operation.partId);
    if (index < 0) {
      item.parts.push(clonePart(operation.part));
      return;
    }
    const current = item.parts[index];
    if (operation.op === 'replace') {
      item.parts[index] = clonePart(operation.part);
      return;
    }
    item.parts[index] = {
      ...current,
      text: `${current.text || ''}${operation.part.text || ''}`,
    };
  }

  private replaceSnapshot(
    operation: Extract<RuntimeItemOperation, { type: 'item_snapshot_replaced' }>,
  ): void {
    const item = this.ensureItem(operation);
    item.parts = operation.parts.map(clonePart);
  }

  private closeItem(
    operation: Extract<RuntimeItemOperation, { type: 'item_completed' | 'item_failed' }>,
  ): void {
    const item = this.ensureItem(operation);
    if (operation.parts) {
      item.parts = operation.parts.map(clonePart);
    }
    item.status = operation.type === 'item_completed' ? 'completed' : 'failed';
  }
}

/**
 * Project a reducer snapshot into flat, render-ready items. Distinct item ids
 * are always preserved, even when their text is identical.
 */
export function projectRuntimeItems(
  snapshot: RuntimeItemSnapshot,
): RuntimeItemProjection[] {
  const projections: RuntimeItemProjection[] = [];
  for (const item of snapshot.items) {
    for (const part of item.parts) {
      projections.push({
        runId: item.runId,
        scopeId: item.scopeId,
        itemId: item.itemId,
        partId: part.partId,
        itemKind: item.itemKind,
        phase: item.phase,
        completed: item.status === 'completed',
        text: part.text || '',
      });
    }
  }
  return projections;
}

/** The single synthesized identity path for legacy server ingress. */
export function legacyAssistantIdentity(invocationId: string): {
  scopeId: string;
  itemId: string;
} {
  return {
    scopeId: invocationId,
    itemId: `${invocationId}:legacy-assistant`,
  };
}

function textPart(partId: string, text: string): RuntimeItemPart {
  return { partId, contentType: 'text', text };
}

const LEGACY_ASSISTANT_PART_ID = 'text-0';

/**
 * Normalize one session event into a reducer operation.
 *
 * Canonical events carry `Metadata.RuntimeItem` with the full identity; legacy
 * `assistant_stream_snapshot` / `assistant_message` events fall back to the
 * synthesized `${invocationId}:legacy-assistant` identity. Identity is never
 * inferred from previous messages or body text.
 *
 * Returns `null` for events that do not mutate an item.
 */
export function sessionEventToItemOperation(event: {
  EventType?: string;
  InvocationId?: string;
  EventId?: string;
  SeqId?: number;
  Content?: { parts?: Array<{ text?: string }> };
  Metadata?: Record<string, unknown>;
}): RuntimeItemOperation | null {
  const eventType = String(event?.EventType || '');
  const invocationId = String(event?.InvocationId || '').trim();
  const eventId = event?.EventId ? String(event.EventId) : undefined;
  const seq = Number.isFinite(Number(event?.SeqId)) ? Number(event?.SeqId) : undefined;

  const runtimeItem = event?.Metadata?.RuntimeItem as
    | {
        RunId?: string;
        ScopeId?: string;
        ItemId?: string;
        PartId?: string;
        Operation?: string;
        SourceEventId?: string;
      }
    | undefined;

  const text = (event?.Content?.parts || [])
    .map((part) => String(part?.text || ''))
    .join('');

  // Canonical identity-aware path.
  if (runtimeItem && runtimeItem.ItemId) {
    const runId = String(runtimeItem.RunId || invocationId || 'run');
    const scopeId = String(runtimeItem.ScopeId || invocationId || 'scope');
    const itemId = String(runtimeItem.ItemId);
    const partId = String(runtimeItem.PartId || LEGACY_ASSISTANT_PART_ID);
    const operation = String(runtimeItem.Operation || '').toLowerCase();
    const itemKind: RuntimeItemKind = eventType === 'reasoning' ? 'reasoning' : 'message';
    const sourceEventId = runtimeItem.SourceEventId
      ? String(runtimeItem.SourceEventId)
      : eventId;

    if (eventType === 'assistant_message') {
      return {
        type: 'item_completed',
        runId,
        scopeId,
        itemId,
        itemKind,
        parts: [textPart(partId, text)],
        eventId: sourceEventId,
        seq,
      };
    }
    return {
      type: 'item_updated',
      runId,
      scopeId,
      itemId,
      itemKind,
      partId,
      op: operation === 'append' ? 'append' : 'replace',
      part: textPart(partId, text),
      eventId: sourceEventId,
      seq,
    };
  }

  // Legacy synthesized-identity path (the only place identity is synthesized).
  if (!invocationId) {
    return null;
  }
  const { scopeId, itemId } = legacyAssistantIdentity(invocationId);
  const runId = invocationId;

  if (eventType === 'assistant_stream_snapshot') {
    return {
      type: 'item_snapshot_replaced',
      runId,
      scopeId,
      itemId,
      itemKind: 'message',
      parts: [textPart(LEGACY_ASSISTANT_PART_ID, text)],
      eventId,
      seq,
    };
  }
  if (eventType === 'assistant_message') {
    return {
      type: 'item_completed',
      runId,
      scopeId,
      itemId,
      itemKind: 'message',
      parts: [textPart(LEGACY_ASSISTANT_PART_ID, text)],
      eventId,
      seq,
    };
  }
  return null;
}

function responsesItemId(item: Record<string, unknown>, data: Record<string, unknown>): string {
  return String(
    item?.id ||
      item?.item_id ||
      data?.item_id ||
      data?.output_index ||
      '',
  );
}

function responsesItemText(item: Record<string, unknown>): string {
  const content = item?.content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (typeof part === 'string' ? part : String(part?.text || '')))
      .join('');
  }
  return String(item?.output_text || item?.text || '');
}

/**
 * Normalize one Responses SSE event into reducer operations, keyed by the
 * Responses output item id. Returns an empty array for events that do not
 * mutate an item.
 */
export function responsesEventToItemOperations(
  eventName: string,
  data: Record<string, unknown>,
  runId: string,
  scopeId: string,
): RuntimeItemOperation[] {
  const eventType = String(data?.type || eventName || '').trim();
  const eventId = data?.id ? String(data.id) : undefined;
  const item = (data?.item || data?.output_item || {}) as Record<string, unknown>;
  const itemId = responsesItemId(item, data);
  const itemType = String(item?.type || '');
  const itemKind: RuntimeItemKind = itemType.includes('reasoning') ? 'reasoning' : 'message';

  if (eventType === 'response.output_item.added') {
    if (!itemId || (itemType !== 'message' && !itemType.includes('reasoning'))) {
      return [];
    }
    return [
      {
        type: 'item_started',
        runId,
        scopeId,
        itemId,
        itemKind,
        phase: 'final_answer',
        eventId,
      },
    ];
  }

  if (eventType === 'response.output_text.delta' || eventType === 'response.content_part.delta') {
    if (!itemId) {
      return [];
    }
    const delta = String(data?.delta || data?.text || '');
    if (!delta) {
      return [];
    }
    return [
      {
        type: 'item_updated',
        runId,
        scopeId,
        itemId,
        itemKind,
        partId: LEGACY_ASSISTANT_PART_ID,
        op: data?.replace === true ? 'replace' : 'append',
        part: textPart(LEGACY_ASSISTANT_PART_ID, delta),
        eventId,
      },
    ];
  }

  if (eventType === 'response.output_item.done' || eventType === 'response.output_text.done') {
    if (!itemId) {
      return [];
    }
    const text = responsesItemText(item) || String(data?.text || '');
    return [
      {
        type: 'item_completed',
        runId,
        scopeId,
        itemId,
        itemKind,
        parts: [textPart(LEGACY_ASSISTANT_PART_ID, text)],
        eventId,
      },
    ];
  }

  if (eventType === 'response.completed') {
    return [{ type: 'run_completed', runId, scopeId, eventId }];
  }

  return [];
}
