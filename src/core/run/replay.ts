import type { SessionEventRecord } from '../../types/session-events.js';
import { isNonPublicRunFrame, sessionEventRunStatus } from '../../utils/run-state.js';
import { persistedRuntimeFrame, sessionEventIdentity, type PersistedSessionEventRecord } from '../../utils/persisted-session-history.js';
import { RuntimeConversationIngress } from '../conversation/runtime-ingress.js';
import { projectConversationItems } from '../conversation/presentation.js';
import type { ConversationStreamResult } from '../conversation/types.js';

/** One reducer and one identity binding per subscription, retained across cursor retries. */
export function createRunReplay(
  sessionId: string, invocationId: string, profile: 'flat-v1' | 'agent-block-v1',
) {
  const ingress = new RuntimeConversationIngress(sessionId, undefined, profile);
  let nativeId: string | undefined;
  const waits = new Set<string | undefined>();
  const matches = (id: unknown) => id === invocationId || (nativeId !== undefined && id === nativeId);

  // Only the server-bound outer InvocationId can be an alias. The canonical
  // session envelope and RuntimeEvent keep the durable Kernel run id. Validate
  // both before allowing even a non-rendered event to advance the cursor.
  function accepts(event: PersistedSessionEventRecord): boolean {
    const content = event.Content;
    const envelope = content?.session_event ?? content?.sessionEvent;
    if (event.InvocationId && !matches(event.InvocationId)) return false;
    const identity = sessionEventIdentity(event, sessionId);
    if (!identity) return false;
    const id = identity.runId;
    if (!id) return true;
    if (nativeId) return nativeId === id;
    if (id !== invocationId && !(event.InvocationId === invocationId && event.SessionId === sessionId
      && envelope?.session_id === sessionId && envelope?.run_id === id)) return false;
    nativeId = id;
    return true;
  }

  // An interrupt is a boundary only if still open at the end of this
  // subscription. Cursor replay may also contain its resolution and answer.
  function observeWait(event: PersistedSessionEventRecord) {
    const content = event.Content;
    const envelope = content?.session_event ?? content?.sessionEvent;
    const frame = content?.runtime_event ?? content?.runtimeEvent ?? envelope?.payload ?? content?.payload;
    if (event.EventType?.startsWith('run.') && isNonPublicRunFrame(frame)) return;
    const id = (frame as Record<string, unknown> | undefined)?.interaction_id;
    const status = sessionEventRunStatus(event);
    if (status === 'running' || event.EventType === 'run.resumed') waits.clear();
    // A reason-only interrupt can end this page before the interaction
    // arrives. Track the wait without inventing a submittable identity.
    if (status === 'waiting_input') {
      if (typeof id === 'string' && id) waits.add(id);
      else if (!waits.size) waits.add(undefined);
    }
    if (['interaction.resolved', 'interaction.cancelled', 'interaction.expired'].includes(event.EventType ?? '')) {
      waits.delete(undefined);
      if (typeof id === 'string') waits.delete(id);
    }
  }

  type Publish = (result: ConversationStreamResult) => void;
  let pending: { publish: Publish; cursor: number; runId: string } | undefined;
  let sentFirstText = false;

  function flush() {
    if (!pending) return;
    const { publish, cursor, runId } = pending;
    pending = undefined;
    const state = ingress.snapshot();
    publish({ state, presentation: projectConversationItems(state, { profile }), runId, cursor });
  }

  function replay(event: SessionEventRecord, publish?: Publish, batchText = false): boolean {
    const frame = persistedRuntimeFrame(event);
    // Only readers with an explicit end-of-read flush may group text.
    // Legacy records (including approvals) also form visible boundaries.
    const message = batchText && publish && frame?.item_kind === 'message'
      && String(frame.event_type).startsWith('item.');
    if (!message) flush();
    if (frame?.schema_version !== 2 || !frame.run_id || !accepts(event)) return false;
    if (String(frame.event_type).startsWith('run.') && isNonPublicRunFrame(frame)) return true;
    const item = ingress.apply(frame);
    if (item && publish) {
      pending = { publish, runId: String(frame.run_id), cursor: event.SeqId ?? 0 };
      if (!message || item.kind !== 'assistant_text') {
        flush();
      } else if (!sentFirstText && item.visibility === 'public' && item.payload.text) {
        sentFirstText = true;
        flush();
      }
    }
    return true;
  }
  return Object.assign(replay, { accepts, matches, observeWait, flush, awaitingInput: () => waits.size > 0 });
}
