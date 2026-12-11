import type { ApiFacade } from '../core/api/types.js';
import type { Message } from '../components/chat/types.js';
import type { SessionHistoryItem } from '../api/messages.js';
import { hydrateKernelRunHistory } from './kernel-run-history.js';

type Page = Awaited<ReturnType<ApiFacade['listSessionMessages']>>;

/** Complete the visible remote run without changing the pinned older-page cursor. */
export async function hydrateRemoteItemHistory(
  api: ApiFacade, sessionId: string, page: Page, messages: readonly Message[],
  isCurrent: () => boolean, signal?: AbortSignal,
): Promise<SessionHistoryItem[] | undefined> {
  if (page.CursorSource !== 'runtime' || !page.Items?.length) return;
  const remote = [...messages].reverse().find(message =>
    message.agentBlock || Object.values(message.tools || {}).some(tool => tool.name === 'call_a2a_agent'));
  const runId = remote?.runId || remote?.invocationId;
  if (!runId || remote?.agentBlock) return;
  const events = await hydrateKernelRunHistory(api, sessionId, runId, {
    Events: page.Items.filter(item => !item.ContentRef && !item.ReasoningRef).map(item => item.Event),
    CursorSource: page.CursorSource, HistoryEpoch: page.HistoryEpoch, SnapshotSeqId: page.SnapshotSeqId,
  }, isCurrent, signal);
  if (!isCurrent() || signal?.aborted) return;
  const items = new Map<number, SessionHistoryItem>();
  for (const event of events) {
    if (!event.SeqId || !event.EventId || !event.EventType || event.SessionId !== sessionId) continue;
    items.set(event.SeqId, { ItemId: event.EventId, SeqId: event.SeqId, EventType: event.EventType,
      InvocationId: event.InvocationId, Event: event });
  }
  // Preserve lazy body references and inbox annotations from the semantic page.
  for (const item of page.Items) items.set(item.SeqId, item);
  return [...items.values()].sort((left, right) => left.SeqId - right.SeqId);
}
