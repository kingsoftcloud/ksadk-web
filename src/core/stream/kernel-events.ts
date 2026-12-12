/**
 * agent-kernel/v1 session event frames → legacy SessionEventRecord.
 *
 * RunAgent on a kernel-backed agent returns an AgentControl receipt (JSON)
 * instead of a Responses SSE stream. The engine then subscribes to
 * SubscribeSessionEvents (raw kernel envelopes) and translates each frame
 * into the legacy session-event read model so the existing dispatcher /
 * message merge / interaction ingestion paths keep working unchanged.
 *
 * Interaction/v1 frames are passed through verbatim: the interaction
 * adapter already understands the kernel envelope shape.
 */

import { runtimePlanKind } from '../conversation/plan.js';
import { isInputInterrupt, isNonPublicRunFrame, terminalControlStatus } from '../../utils/run-state.js';
import { cancelReaderOnAbort } from '../transport/abort-reader.js';

export type KernelSessionEventFrame = Record<string, unknown>;

export type LegacySessionEventRecord = {
  EventId?: string;
  EventType?: string;
  SessionId?: string;
  InvocationId?: string;
  Content?: Record<string, unknown>;
  Metadata?: Record<string, unknown>;
  SeqId?: number;
  Timestamp?: string;
  [key: string]: unknown;
};

const RUN_STATUS_BY_EVENT_TYPE: Record<string, string> = {
  'run.started': 'in_progress',
  'run.progress': 'in_progress',
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.canceled': 'cancelled',
  'run.cancelled': 'cancelled',
  'run.interrupted': 'interrupted',
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null;
}

function frameNativeKind(frame: KernelSessionEventFrame): string {
  const source = asRecord(frame.source);
  const metadata = source ? asRecord(source.metadata) : null;
  return String(metadata?.native_item_kind || '');
}

function frameParts(
  frame: KernelSessionEventFrame,
  key: 'initial' | 'update' | 'snapshot',
): unknown[] {
  const holder = asRecord(frame[key]);
  if (!holder) return [];
  const parts = holder?.parts;
  if (Array.isArray(parts)) return parts;
  // RuntimeEvent/v2 ContentUpdate is one named part, while initial/completed
  // values are ContentSnapshot objects. Keeping this compatibility branch
  // local to the wire translator prevents a real delta from being mistaken
  // for an empty terminal snapshot.
  return key === 'update' ? [holder] : [];
}

function partText(part: unknown): string {
  const record = asRecord(part);
  if (!record) return '';
  if (typeof record.text === 'string') return record.text;
  const data = asRecord(record.data);
  if (data) {
    const content = data.content;
    if (Array.isArray(content)) {
      return content
        .map((entry) => String(asRecord(entry)?.text || ''))
        .join('');
    }
    for (const key of ['text', 'output', 'stdout', 'stderr']) {
      if (data[key] != null) return String(data[key]);
    }
  }
  return '';
}

function partsText(parts: unknown[]): string {
  return parts.map(partText).join('');
}

function looksLikeUserMessage(parts: unknown[]): boolean {
  return parts.some((part) => asRecord(asRecord(part)?.data)?.type === 'userMessage');
}

function toolPayload(parts: unknown[]): unknown {
  if (parts.length === 1) {
    const data = asRecord(asRecord(parts[0])?.data);
    if (data) return data;
  }
  const text = partsText(parts);
  return text || null;
}

type ToolCallPart = {
  callId: string;
  name: string;
  arguments: unknown;
};

type ToolResultPart = {
  callId: string;
  result: unknown;
  isError: boolean;
};

function partPayload(part: unknown): Record<string, unknown> | null {
  const record = asRecord(part);
  if (!record) return null;
  return asRecord(record.data) || record;
}

function partContentType(part: unknown): string {
  const payload = partPayload(part);
  return String(payload?.content_type || payload?.type || '').trim().toLowerCase();
}

function toolCallPart(parts: unknown[]): ToolCallPart | null {
  for (const part of parts) {
    const payload = partPayload(part);
    if (!payload || partContentType(part) !== 'tool_call') continue;
    const callId = String(payload.call_id || '').trim();
    const name = String(payload.name || payload.tool_name || '').trim();
    if (!callId && !name) continue;
    return {
      callId,
      name,
      arguments: payload.arguments ?? payload.args ?? {},
    };
  }
  return null;
}

function toolResultPart(parts: unknown[]): ToolResultPart | null {
  for (const part of parts) {
    const payload = partPayload(part);
    if (!payload || partContentType(part) !== 'tool_result') continue;
    const callId = String(payload.call_id || payload.tool_call_id || '').trim();
    const isError = payload.is_error === true || payload.error != null;
    const result = payload.result ?? payload.output ?? payload.error ?? null;
    return { callId, result, isError };
  }
  return null;
}

function runtimeItemMetadata(
  frame: KernelSessionEventFrame,
  operation: 'append' | 'replace' | 'completed',
  partId?: string,
  logicalItemId?: string,
): Record<string, unknown> {
  const sourceItemId = String(frame.item_id || '');
  const itemId = String(logicalItemId || sourceItemId);
  return {
    RuntimeItem: {
      RunId: String(frame.run_id || ''),
      ScopeId: String(frame.scope_id || frame.run_id || ''),
      ItemId: itemId,
      ...(partId ? { PartId: partId } : {}),
      Operation: operation,
      SourceEventId: String(frame.event_id || ''),
      ...(sourceItemId && sourceItemId !== itemId ? { SourceItemId: sourceItemId } : {}),
    },
  };
}

/**
 * Stateful translator: accumulates item.updated text deltas per part so the
 * emitted assistant_stream_snapshot records are cumulative (the legacy read
 * model treats snapshots as full-text snapshots, not deltas).
 */
export class KernelRunEventTranslator {
  private readonly seen = new Set<string>();
  private readonly closedMessages = new Set<string>();
  private readonly textByPart = new Map<string, string>();
  private readonly toolNameByCallId = new Map<string, string>();
  private readonly toolCallByItemId = new Map<string, { callId: string; name: string }>();
  private readonly toolResultByItemId = new Map<string, unknown>();
  private readonly sessionId: string;

  constructor(sessionId: string) {
    this.sessionId = sessionId;
  }

  translate(frame: KernelSessionEventFrame): LegacySessionEventRecord | null {
    if (!asRecord(frame)) return null;
    const seq = Number(frame.seq);
    if (!Number.isFinite(seq) || seq <= 0) return null;
    const family = String(frame.family || '');
    const eventType = String(frame.event_type || '');
    const runId = String(frame.run_id || '');
    if (frame.session_id && frame.session_id !== this.sessionId) return null;
    if (eventType.startsWith('run.') && isNonPublicRunFrame(frame)) return null;
    if (isInputInterrupt(frame)) return null;
    if (frame.event_id) {
      const source = JSON.stringify([runId, family, frame.event_id]);
      if (this.seen.has(source)) return null;
      this.seen.add(source);
    }
    const scoped = (id: unknown) => JSON.stringify([runId, frame.scope_id, id]);
    const itemKey = scoped(frame.item_id);
    const partKey = (partId: string) => JSON.stringify([itemKey, partId]);

    const base = (): LegacySessionEventRecord => ({
      EventId: frame.event_id ? String(frame.event_id) : `kernel-${seq}`,
      SessionId: this.sessionId,
      InvocationId: runId || undefined,
      SeqId: seq,
    });

    if (family === 'interaction' || eventType.startsWith('mcp.authorization.')) {
      // The interaction adapter reads interaction facts from
      // envelope.payload; wrap the flattened kernel frame so the adapter's
      // payload/body fallbacks find interaction_id / kind / outcome.
      return {
        ...base(),
        EventType: eventType,
        payload: frame,
      } as LegacySessionEventRecord;
    }

    if (family === 'control') {
      if (eventType === 'control.command_rejected'
        || (eventType === 'control.command_accepted' && frame.command_type === 'submit_interaction')
        || eventType === 'control.message_claimed' || eventType === 'control.message_completed') {
        return { ...base(), EventType: eventType, Content: frame };
      }
      if (eventType === 'control.run_transition') {
        const state = terminalControlStatus(frame);
        if (state) {
          return { ...base(), EventType: 'run_status', Content: { status: state } };
        }
      }
      return null;
    }

    if (family !== 'runtime' || runtimePlanKind(frame)) return null;
    const nativeKind = frameNativeKind(frame);
    // Preserve closure even if the terminal itself is filtered out below.
    // New completed snapshots remain authoritative, including revisions.
    if (frame.item_id && (frame.item_kind === 'message' || nativeKind === 'agentMessage')) {
      if (eventType === 'item.completed' || eventType === 'item.failed') {
        this.closedMessages.add(itemKey);
      } else if (this.closedMessages.has(itemKey)) return null;
    }
    const metadata = asRecord(asRecord(frame.source)?.metadata);
    const visibility = metadata?.conversation_visibility ?? metadata?.visibility;
    if (eventType.startsWith('item.') && ['internal', 'hidden'].includes(String(visibility))) {
      return null;
    }

    const runStatus = RUN_STATUS_BY_EVENT_TYPE[eventType];
    if (runStatus) {
      return { ...base(), EventType: 'run_status', Content: { status: runStatus } };
    }

    if (eventType === 'item.started') {
      const parts = frameParts(frame, 'initial');
      if (frame.item_kind === 'tool_call') {
        const call = toolCallPart(parts);
        if (!call) return null;
        const callId = call?.callId || String(frame.item_id || '');
        const name = call?.name || 'tool';
        if (callId) this.toolNameByCallId.set(scoped(callId), name);
        if (frame.item_id) {
          this.toolCallByItemId.set(itemKey, { callId, name });
        }
        return {
          ...base(),
          EventType: 'tool_call',
          Metadata: {
            ...runtimeItemMetadata(frame, 'replace', undefined, callId),
            call_id: callId,
            tool_name: name,
            run_id: runId,
            tool_args: call?.arguments ?? toolPayload(parts),
          },
        };
      }
      if (frame.item_kind === 'tool_result') return null;
      if (nativeKind === 'userMessage' || looksLikeUserMessage(parts)) return null;
      if (nativeKind === 'reasoning' || frame.item_kind === 'reasoning') return null;
      if (nativeKind === 'agentMessage' || (!nativeKind && frame.item_kind === 'message')) {
        return {
          ...base(),
          EventType: 'assistant_stream_snapshot',
          Content: { parts: [{ text: '' }] },
          Metadata: runtimeItemMetadata(frame, 'replace'),
        };
      }
      if (nativeKind && nativeKind !== 'notification') {
        return {
          ...base(),
          EventType: 'tool_call',
          Metadata: {
            ...runtimeItemMetadata(frame, 'replace'),
            call_id: String(frame.item_id || ''),
            tool_name: nativeKind,
            run_id: runId,
            tool_args: toolPayload(parts),
          },
        };
      }
      return null;
    }

    if (eventType === 'item.updated') {
      const parts = frameParts(frame, 'update');
      if (frame.item_kind === 'tool_call') {
        const result = toolResultPart(parts);
        if (!result) return null;
        const remembered = this.toolCallByItemId.get(itemKey);
        const callId = result.callId || remembered?.callId || String(frame.item_id || '');
        const name = remembered?.name || this.toolNameByCallId.get(scoped(callId)) || 'tool';
        const output = result.isError
          ? { error: result.result }
          : result.result;
        if (frame.item_id) this.toolResultByItemId.set(itemKey, output);
        return {
          ...base(),
          EventType: 'tool_result',
          Metadata: {
            ...runtimeItemMetadata(frame, 'completed', undefined, callId),
            call_id: callId,
            tool_name: name,
            run_id: runId,
            tool_output: output,
          },
        };
      }
      const part = asRecord(parts[0]);
      const partId = String(part?.part_id || frame.item_id || seq);
      const op = String(frame.op || 'replace');
      const delta = partsText(parts);
      const current = this.textByPart.get(partKey(partId)) || '';
      const next = op === 'append' ? current + delta : delta;
      this.textByPart.set(partKey(partId), next);
      if (nativeKind === 'agentMessage' || (!nativeKind && frame.item_kind === 'message')) {
        return {
          ...base(),
          EventType: 'assistant_stream_snapshot',
          Content: { parts: [{ text: next }] },
          // The emitted legacy record is cumulative even when the source was
          // append, so downstream identity reducers must replace this part.
          Metadata: runtimeItemMetadata(frame, 'replace', partId),
        };
      }
      if (nativeKind === 'reasoning' || frame.item_kind === 'reasoning') {
        return {
          ...base(),
          EventType: 'reasoning',
          Content: { parts: [{ text: delta }] },
          Metadata: runtimeItemMetadata(
            frame,
            op === 'append' ? 'append' : 'replace',
            partId,
          ),
        };
      }
      return null;
    }

    if (eventType === 'item.snapshot_replaced') {
      const parts = frameParts(frame, 'snapshot');
      const partId = String(asRecord(parts[0])?.part_id || frame.item_id || seq);
      const text = partsText(parts);
      this.textByPart.set(partKey(partId), text);
      if (nativeKind === 'agentMessage' || (!nativeKind && frame.item_kind === 'message')) {
        return {
          ...base(),
          EventType: 'assistant_stream_snapshot',
          Content: { parts: [{ text }] },
          Metadata: runtimeItemMetadata(frame, 'replace', partId),
        };
      }
      if (nativeKind === 'reasoning' || frame.item_kind === 'reasoning') {
        return {
          ...base(),
          EventType: 'reasoning',
          Content: { parts: [{ text }] },
          Metadata: runtimeItemMetadata(frame, 'replace', partId),
        };
      }
      return null;
    }

    if (eventType === 'item.completed') {
      const parts = frameParts(frame, 'snapshot');
      if (frame.item_kind === 'tool_call') {
        const call = toolCallPart(parts);
        const result = toolResultPart(parts);
        const remembered = this.toolCallByItemId.get(itemKey);
        const callId = result?.callId || call?.callId || remembered?.callId || String(frame.item_id || '');
        const name = call?.name || remembered?.name || this.toolNameByCallId.get(scoped(callId)) || 'tool';
        if (callId) this.toolNameByCallId.set(scoped(callId), name);
        // Codex commandExecution completes one canonical tool_call item with
        // both the original call part and its terminal result part. Treat the
        // mixed snapshot as the result; replaying it as another tool_call left
        // completed commands permanently marked as running after refresh.
        if (result) {
          const output = result.isError ? { error: result.result } : result.result;
          return {
            ...base(),
            EventType: 'tool_result',
            Metadata: {
              ...runtimeItemMetadata(frame, 'completed', undefined, callId),
              call_id: callId,
              tool_name: name,
              run_id: runId,
              tool_output: output,
            },
          };
        }
        return {
          ...base(),
          EventType: 'tool_call',
          Metadata: {
            ...runtimeItemMetadata(frame, 'replace', undefined, callId),
            call_id: callId,
            tool_name: name,
            run_id: runId,
            tool_args: call?.arguments ?? toolPayload(parts),
          },
        };
      }
      if (frame.item_kind === 'tool_result') {
        const result = toolResultPart(parts);
        const callId = result?.callId || String(frame.item_id || '');
        const name = this.toolNameByCallId.get(scoped(callId)) || nativeKind || 'tool';
        const output = result?.isError
          ? { error: result.result }
          : result?.result ?? toolPayload(parts);
        return {
          ...base(),
          EventType: 'tool_result',
          Metadata: {
            ...runtimeItemMetadata(frame, 'completed', undefined, callId),
            call_id: callId,
            tool_name: name,
            run_id: runId,
            tool_output: output,
          },
        };
      }
      if (nativeKind === 'userMessage' || looksLikeUserMessage(parts)) {
        return {
          ...base(),
          EventType: 'user_message',
          Content: { parts: [{ text: partsText(parts) }] },
        };
      }
      if (nativeKind === 'agentMessage' || (!nativeKind && frame.item_kind === 'message')) {
        const text = partsText(parts);
        const partId = String(asRecord(parts[0])?.part_id || frame.item_id || seq);
        this.textByPart.set(partKey(partId), text);
        return {
          ...base(),
          EventType: 'assistant_message',
          Content: { parts: [{ text }] },
          Metadata: runtimeItemMetadata(frame, 'completed', partId),
        };
      }
      if (nativeKind === 'reasoning' || frame.item_kind === 'reasoning') {
        const partId = String(asRecord(parts[0])?.part_id || frame.item_id || seq);
        return {
          ...base(),
          EventType: 'reasoning',
          Content: { parts: [{ text: partsText(parts) }] },
          Metadata: runtimeItemMetadata(frame, 'completed', partId),
        };
      }
      if (nativeKind && nativeKind !== 'notification') {
        return {
          ...base(),
          EventType: 'tool_result',
          Metadata: {
            ...runtimeItemMetadata(frame, 'completed'),
            call_id: String(frame.item_id || ''),
            tool_name: nativeKind,
            run_id: runId,
            tool_output: toolPayload(parts),
          },
        };
      }
      return null;
    }

    if (eventType === 'item.failed') {
      if (frame.item_kind === 'tool_call') {
        const remembered = this.toolCallByItemId.get(itemKey);
        const callId = remembered?.callId || String(frame.item_id || '');
        const name = remembered?.name || this.toolNameByCallId.get(scoped(callId)) || 'tool';
        const detailedOutput = this.toolResultByItemId.get(itemKey);
        return {
          ...base(),
          EventType: 'tool_result',
          Metadata: {
            ...runtimeItemMetadata(frame, 'completed', undefined, callId),
            call_id: callId,
            tool_name: name,
            run_id: runId,
            tool_output: detailedOutput
              ?? { error: asRecord(frame.error) || frame.error || 'item failed' },
          },
        };
      }
      if (nativeKind && nativeKind !== 'notification' && nativeKind !== 'agentMessage' && nativeKind !== 'reasoning') {
        return {
          ...base(),
          EventType: 'tool_result',
          Metadata: {
            ...runtimeItemMetadata(frame, 'completed'),
            call_id: String(frame.item_id || ''),
            tool_name: nativeKind,
            run_id: runId,
            tool_output: { error: asRecord(frame.error) || frame.error || 'item failed' },
          },
        };
      }
      return null;
    }

    return null;
  }
}

/** Parsed RunAgent receipt on the kernel control path (ActionResponse.Data). */
export type KernelRunReceipt = {
  status: string;
  commandId?: string | null;
  presentationProfile?: 'flat-v1' | 'agent-block-v1';
  messageId?: string | null;
  runId?: string | null;
  acceptedSeq?: number | null;
  error?: { code?: string; message?: string } | null;
};

/**
 * Detect the kernel receipt JSON body on a RunAgent response stream. Returns
 * the receipt, or a stream with the already-read bytes prepended when the
 * body is an SSE stream (legacy runtime path).
 */
export async function peekKernelReceipt(
  stream: ReadableStream<Uint8Array>,
  signal?: AbortSignal,
): Promise<{ receipt: KernelRunReceipt | null; stream: ReadableStream<Uint8Array> }> {
  const reader = stream.getReader();
  const detach = cancelReaderOnAbort(reader, signal);
  const decoder = new TextDecoder();
  let buffer = '';
  let receipt: KernelRunReceipt | null = null;
  let readDone = false;

  const looksLikeSse = (text: string): boolean =>
    text.includes('data:') || text.includes('event:') || text.includes(':');

  try {
    while (true) {
      const { value, done } = await reader.read();
      signal?.throwIfAborted();
      if (value) buffer += decoder.decode(value, { stream: true });
      if (done) {
        readDone = true;
        break;
      }
      const trimmed = buffer.trimStart();
      if (trimmed.startsWith('{')) {
        if (isCompleteJson(buffer)) {
          receipt = parseReceipt(buffer);
          break;
        }
      } else if (looksLikeSse(buffer)) {
        break;
      }
    }
  } catch (error) {
    reader.releaseLock();
    throw error;
  } finally {
    detach();
  }

  const prefix = new TextEncoder().encode(buffer);
  const replay = new ReadableStream<Uint8Array>({
    start(controller) {
      if (prefix.length > 0) controller.enqueue(prefix);
      if (readDone || receipt) {
        controller.close();
        return;
      }
      const pump = (): Promise<void> =>
        reader
          .read()
          .then(({ value: chunk, done }) => {
            if (chunk) controller.enqueue(chunk);
            if (done) {
              controller.close();
              return undefined;
            }
            return pump();
          })
          .catch((error) => {
            try {
              controller.error(error);
            } catch {
              // already closed (abort/cancel): nothing to do
            }
          });
      void pump();
    },
    cancel() {
      void reader.cancel().catch(() => {});
    },
  });

  return { receipt, stream: replay };
}

function isCompleteJson(text: string): boolean {
  const trimmed = text.trim();
  if (!trimmed.endsWith('}')) return false;
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (const char of trimmed) {
    if (escaped) {
      escaped = false;
      continue;
    }
    if (char === '\\') {
      escaped = true;
      continue;
    }
    if (char === '"') inString = !inString;
    if (inString) continue;
    if (char === '{' || char === '[') depth += 1;
    if (char === '}' || char === ']') depth -= 1;
  }
  return depth === 0;
}

function parseReceipt(text: string): KernelRunReceipt | null {
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    const data = asRecord(parsed.Data);
    const status = String(data?.ReceiptStatus || '');
    if (!status) return null;
    const error = asRecord(data?.Error);
    return {
      status,
      presentationProfile: data?.PresentationProfile === 'agent-block-v1' ? 'agent-block-v1' : 'flat-v1',
      commandId: (data?.CommandId as string | null) ?? null,
      messageId: (data?.MessageId as string | null) ?? null,
      runId: (data?.RunId as string | null) ?? null,
      acceptedSeq: (data?.AcceptedSeq as number | null) ?? null,
      error: error
        ? { code: String(error.code || ''), message: String(error.message || '') }
        : null,
    };
  } catch {
    return null;
  }
}
