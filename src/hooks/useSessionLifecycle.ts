import { hostedDraftKey, type HostedDrafts } from '../core/conversation/hosted-drafts.js';
import { bindSubmittedInput, localSubmittedTurns, mergeHistoryWithLive, orderTranscript, preserveRecoveredUserInput, restoreEarlierTurns, restoreResponsesTranscript } from '../utils/transcript-order.js';
import { isHistoryPreparing, readPreparedHistory } from '../utils/history-preparation.js';
import { bootstrapPresentationProfile } from '../core/conversation/agent.js';
import { agentBlockRendererCatalog } from '../core/conversation/renderer-registry.js';
import { createRunReplay } from '../core/run/replay.js';
import { hydrateKernelRunHistory } from '../utils/kernel-run-history.js';
import { hydrateRemoteItemHistory } from '../utils/remote-item-history.js';
import { hydrateVisibleInteractionHistory } from '../utils/interaction-history.js';
import { useCallback, useEffect, useRef } from 'react';
import { useSessionStore, type SessionMessageHistory } from '../stores/session.js';
import { useMessageStore } from '../stores/message.js';
import { useUIStore } from '../stores/ui.js';
import { useCheckpointStore } from '../stores/checkpoint.js';
import { useBootstrapStore } from '../stores/bootstrap.js';
import { ApiError, CancelledError } from '../api/client.js';
import {
  buildMessagesFromSessionEvents,
  eventHasTerminalRunStatus,
  maxSeqIdFromEvents,
  mergeSessionEventRecords,
  sessionEventRunStatus,
} from '../utils/session-events.js';
import { mapBackendMessages } from '../utils/messages.js';
import { isReplayableDshTransport, resolveHostedChatTransport } from '../utils/capabilities.js';
import { persistedRuntimeFrame, rebuildPersistedSessionHistory } from '../utils/persisted-session-history.js';
import { useStreamingStore } from '../stores/streaming.js';
import { shouldRenderFeedbackControls, normalizeFeedback } from '../utils/feedback.js';
import {
  mergePendingSessions,
  readPersistedSessionId,
  writePersistedSessionId,
  resolveSessionToRestore,
} from '../utils/session.js';
import { resolveNextSessionsPage } from '../utils/session-pagination.js';
import { prefetchHistoryCursor } from '../utils/session-message-history.js';
import type { Message, Session } from '../components/chat/types.js';
import type { SessionEventRecord } from '../types/session-events.js';
import type { UiCapabilities } from '../types/capabilities.js';
import type { ApiFacade } from '../core/api/types.js';
import { catchUpSessionItems, itemPageRecords, prependItemHistory, projectRemoteWindow } from '../utils/session-items.js';
import type { ListSessionMessagesOptions, ListSessionMessagesResponse } from '../api/messages.js';
import { dispatchRunEventToStores } from '../core/run/dispatcher.js';
import { cancelReaderOnAbort } from '../core/transport/abort-reader.js';
import { parseSseChunk, splitSseBuffer } from '../core/transport/sse-parser.js';
import {
  createSessionEventCursor,
  readDshRunStatus,
} from '../utils/session-event-history.js';
import { ingestLegacyApprovalHistory, ingestSessionEventRecord, sharedInteractionStore } from '../core/interaction/index.js';
import type { Interaction } from '../core/interaction/types.js';
import { decodeAgentStatusSnapshot } from '../types/agent-control.js';

const RESTORE_RECONNECT_DELAY_MS = 500;
const MAX_AGUI_STATUS_RETRY_DELAY_MS = 2_000;
const MAX_AGUI_INITIAL_STATUS_RETRIES = 3;
const SESSION_LIST_PAGE_SIZE = 30;
const SESSION_MESSAGES_PAGE_SIZE = 50;
// An item can be one model delta or tool argument fragment. Keep cold loads
// bounded, then read a wider window once the Runtime has negotiated item cursors.
const SESSION_INITIAL_HISTORY_ITEMS_PAGE_SIZE = 100;
const SESSION_OLDER_HISTORY_ITEMS_PAGE_SIZE = 200;
const SESSION_TIMELINE_PAGE_SIZE = 32;
const MAX_HISTORY_FRAGMENT_PAGES = 3;
// Tool-heavy runs can make 200 canonical events exceed half a MiB. The
// durable Messages projection paints the readable transcript first; hydrate
// a smaller newest-event window and page older runtime detail on upward scroll.
// A partial run keeps its complete Messages projection until enough canonical
// events arrive; smaller detail pages therefore do not truncate visible text.
const SESSION_EVENTS_PAGE_SIZE = 64;
const SESSION_TRANSCRIPT_CACHE_SIZE = 8;
const SESSION_METADATA_CACHE_SIZE = 128;
const EMPTY_STATUS_RECOVERY_WINDOW_MS = 30 * 60 * 1000;

// Retain already visited source pages for warm navigation. Opaque cursors
// still belong to the newly pinned snapshot, never to a cached prefix.
type ItemPage = NonNullable<ListSessionMessagesResponse['Items']>;
type VisitedItems = {
  agentId: string;
  source?: string;
  epoch?: string;
  view?: ListSessionMessagesResponse['HistoryView'];
  snapshot: number;
  pages: ItemPage[];
  profile: 'flat-v1' | 'agent-block-v1';
  continuation?: Pick<SessionMessageHistory, 'nextItemCursor' | 'nextCursor' | 'hasMore'>;
  earlierTurns: Message[];
  input?: Message;
};

function pagesBefore(pages: ItemPage[], boundary: number): ItemPage[] {
  const prefix: ItemPage[] = [];
  for (const page of pages) {
    if (!page.length || page[0].SeqId >= boundary) break;
    prefix.push(page.at(-1)!.SeqId < boundary ? page : page.filter(item => item.SeqId < boundary));
  }
  return prefix;
}

type SessionEventHistoryCache = {
  itemProjection?: ReturnType<typeof prependItemHistory>;
  legacySuffix?: { messages: Message[]; canonicalRunIds: string[]; boundary: number };
  hasMore?: boolean;
  events: SessionEventRecord[];
  loadedCount: number;
  total: number;
  cursorSource?: string;
  historyEpoch?: string;
  snapshotSeqId?: number;
};

type HistorySource = {
  CursorSource?: string;
  HistoryEpoch?: string;
  SnapshotSeqId?: number;
  CursorCompatibleWithRuntime?: boolean;
};

function compatibleHistorySource(left: HistorySource, right: HistorySource): boolean {
  // Missing provenance is compatible only with another legacy, untagged page.
  // A tagged control fallback must never absorb an untagged runtime page.
  if (left.CursorSource !== right.CursorSource) return false;
  if (left.HistoryEpoch !== right.HistoryEpoch) return false;
  if (left.SnapshotSeqId !== undefined && right.SnapshotSeqId !== undefined
    && left.SnapshotSeqId !== right.SnapshotSeqId) return false;
  if (!left.CursorSource && (left.CursorCompatibleWithRuntime === false
    || right.CursorCompatibleWithRuntime === false)) return false;
  return true;
}

function eventCacheSource(cache: SessionEventHistoryCache): HistorySource {
  return { CursorSource: cache.cursorSource, HistoryEpoch: cache.historyEpoch,
    SnapshotSeqId: cache.snapshotSeqId };
}

function historyErrorReason(error: unknown): string | undefined {
  if (!(error instanceof ApiError) || !error.detail || typeof error.detail !== 'object') return undefined;
  const detail = error.detail as { ReasonCode?: unknown };
  return typeof detail.ReasonCode === 'string' ? detail.ReasonCode : undefined;
}

function isHistoryReloadRequired(error: unknown): boolean {
  return error instanceof ApiError && error.code === 409
    && historyErrorReason(error) === 'HISTORY_RELOAD_REQUIRED';
}

function reloadRequiredError(): ApiError {
  return new ApiError(409, '历史来源已变化', {
    Code: 409, ReasonCode: 'HISTORY_RELOAD_REQUIRED', Data: null,
  });
}

function olderMessageOptions(history: SessionMessageHistory, signal?: AbortSignal): ListSessionMessagesOptions {
  return {
    signal,
    historyView: history.historyView ?? (history.cursorSource === 'runtime'
      && history.historyEpoch && history.snapshotSeqId !== undefined ? 'items-v1' : undefined),
    itemCursor: history.nextItemCursor ?? undefined,
    beforeSeqId: history.nextCursor ?? undefined,
    cursorSource: history.cursorSource,
    historyEpoch: history.historyEpoch,
    snapshotSeqId: history.snapshotSeqId,
    limit: history.historyView === 'timeline-v1' ? SESSION_TIMELINE_PAGE_SIZE
      : history.historyView === 'items-v1' ? SESSION_OLDER_HISTORY_ITEMS_PAGE_SIZE : SESSION_MESSAGES_PAGE_SIZE,
    includeReasoning: true,
    includeToolEvents: true,
    includeAttachments: true,
  };
}

type ItemProjection = ReturnType<typeof prependItemHistory>;
type MessageHistoryPage = Awaited<ReturnType<ApiFacade['listSessionMessages']>>;

async function readOlderItemBatch(
  api: ApiFacade, sessionId: string, options: ListSessionMessagesOptions,
  previous: ItemProjection, profile: 'flat-v1' | 'agent-block-v1',
  read: (options: ListSessionMessagesOptions) => Promise<MessageHistoryPage>,
  first: MessageHistoryPage,
) {
  const visibleIds = new Set(previous.messages.map(row => row.id));
  let cursor = options.itemCursor;
  let page = first;
  let boundary = previous.firstSeq;
  let projection = previous;
  let items: NonNullable<ListSessionMessagesResponse['Items']> = [];
  const requested = new Set([cursor]);
  for (let count = 1; ; count++) {
    if (!compatibleHistorySource({
      CursorSource: options.cursorSource, HistoryEpoch: options.historyEpoch, SnapshotSeqId: options.snapshotSeqId,
    }, page) || page.HistoryView !== (options.historyView ?? 'items-v1')) throw reloadRequiredError();
    const records = itemPageRecords(page, sessionId, cursor);
    if (records.length && boundary != null && records.at(-1)!.SeqId >= boundary) throw reloadRequiredError();
    boundary = records[0]?.SeqId ?? boundary;
    items = records.concat(items);
    projection = prependItemHistory(records, api, sessionId, page, profile, projection);
    if (!page.HasMore || count >= MAX_HISTORY_FRAGMENT_PAGES
      || projection.messages.some(row => row.role !== 'system' && !visibleIds.has(row.id))) {
      return { page, items, projection };
    }
    // The first window may only complete an existing row. Read through to the
    // next user-visible row before updating the transcript and cursor together.
    cursor = page.NextItemCursor!;
    if (requested.has(cursor)) throw reloadRequiredError();
    requested.add(cursor);
    page = await read({ ...options, itemCursor: cursor, beforeSeqId: undefined });
  }
}

type OlderItemBatch = Awaited<ReturnType<typeof readOlderItemBatch>>;
type OlderHistoryPrefetch = {
  sessionId: string;
  generation: number;
  cursor: string | number;
  projection?: ItemProjection;
  controller: AbortController;
  result: Promise<{ page: MessageHistoryPage; batch: OlderItemBatch | null } | null>;
};

function historyPageMetadata(page: Omit<ListSessionMessagesResponse, 'Messages'>) {
  return {
    historyView: page.HistoryView,
    nextItemCursor: page.NextItemCursor,
    retryOlderPage: false,
    dataSource: page.DataSource,
    degraded: page.Degraded,
    cursorSource: page.CursorSource,
    cursorCompatibleWithRuntime: page.CursorCompatibleWithRuntime,
    sessionContractVersion: page.SessionContractVersion,
    historyEpoch: page.HistoryEpoch,
    historyEpochSource: page.HistoryEpochSource,
    persistenceDegraded: page.PersistenceDegraded,
    snapshotSeqId: page.SnapshotSeqId,
    error: undefined,
    preparing: false,
  };
}

/** Keep per-session read caches bounded while retaining the currently visible session. */
function rememberSessionCache<T>(
  cache: Map<string, T>,
  sessionId: string,
  value: T,
  protectedSessionId: string | null,
  maxEntries = SESSION_METADATA_CACHE_SIZE,
): void {
  cache.delete(sessionId);
  cache.set(sessionId, value);
  while (cache.size > maxEntries) {
    const candidate = [...cache.keys()].find(key => key !== protectedSessionId);
    if (!candidate) break;
    cache.delete(candidate);
  }
}

function waitForRestoreRetry(signal?: AbortSignal, delay = RESTORE_RECONNECT_DELAY_MS): Promise<void> {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    const finish = () => {
      globalThis.clearTimeout(timer);
      signal?.removeEventListener('abort', finish);
      resolve();
    };
    const timer = globalThis.setTimeout(finish, delay);
    signal?.addEventListener('abort', finish, { once: true });
  });
}

// 重连判据:ActiveRunStatus 属于这些态时认为有活跃 run(对齐后端 RUN_STATUS_ACTIVE)。
const ACTIVE_RUN_STATUSES = new Set([
  'in_progress',
  'running',
  'resuming',
  'starting',
]);

function isRecentlyUpdatedSession(session: { UpdatedAt?: string; ActiveRunUpdatedAt?: string }): boolean {
  const rawTimestamp = session.ActiveRunUpdatedAt || session.UpdatedAt;
  const timestamp = typeof rawTimestamp === 'number'
    ? (rawTimestamp > 1e11 ? rawTimestamp : rawTimestamp * 1000)
    : Date.parse(String(rawTimestamp || ''));
  return Number.isFinite(timestamp)
    && timestamp <= Date.now() + EMPTY_STATUS_RECOVERY_WINDOW_MS
    && Date.now() - timestamp <= EMPTY_STATUS_RECOVERY_WINDOW_MS;
}

function terminalActivityForRunEvent(event: SessionEventRecord): {
  status: 'completed' | 'failed' | 'stopped';
  phase: string;
} | null {
  const rawStatus = sessionEventRunStatus(event);
  if (!rawStatus) return null;
  if (rawStatus === 'completed') {
    return { status: 'completed', phase: '后台长任务已完成' };
  }
  if (rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'aborted') {
    return { status: 'stopped', phase: '后台长任务已取消' };
  }
  if (rawStatus === 'interrupted') {
    return { status: 'stopped', phase: '后台长任务已中断' };
  }
  if (rawStatus === 'failed' || rawStatus === 'error') {
    return { status: 'failed', phase: '后台长任务失败' };
  }
  if (rawStatus === 'resume_failed') {
    return { status: 'failed', phase: '后台长任务恢复失败' };
  }
  return null;
}

type SessionLifecycleContext = {
  hostedDrafts?: HostedDrafts;
  agentId: string;
  currentSessionId: string | null;
  isMobile: boolean;
  uiCapabilities: UiCapabilities;
  api: ApiFacade;
  resetCompaction: () => void;
  disconnectRun?: () => void;
  responsesStreamRef?: React.RefObject<((sessionId: string) => import('../core/run/engine.js').ActiveResponsesStream | undefined) | null>;
  restoreSession?: boolean;
};

export function useSessionLifecycle(ctx: SessionLifecycleContext) {
  const {
    hostedDrafts,
    agentId,
    api,
    isMobile,
    resetCompaction,
    uiCapabilities,
    disconnectRun,
    responsesStreamRef,
    restoreSession = true,
  } = ctx;
  const currentSessionIdRef = useRef<string | null>(ctx.currentSessionId);
  const agentIdRef = useRef(ctx.agentId);
  const uiCapabilitiesRef = useRef(uiCapabilities);
  uiCapabilitiesRef.current = uiCapabilities;
  const runSubscriptionAbortRef = useRef<AbortController | null>(null);
  const cancelRestoredRunRef = useRef<(() => boolean) | null>(null);
  const loadSessionGenerationRef = useRef(0);
  const kernelStatusAbortRef = useRef<AbortController | null>(null);
  useEffect(() => () => {
    loadSessionGenerationRef.current += 1;
    kernelStatusAbortRef.current?.abort();
  }, [api]);
  // The readable fallback can paint before RuntimeEvent hydration finishes.
  // Search must wait for stable canonical message identities, independently
  // of the loading skeleton (which should disappear as soon as text is ready).
  const historyHydrationGenerationRef = useRef<number | null>(null);
  const remoteHistoryRef = useRef<{ generation: number; ready: ReturnType<typeof hydrateRemoteItemHistory> } | null>(null);
  const historyReadFailureRef = useRef<{ generation: number; message: string } | null>(null);
  const olderMessageRequestRef = useRef(new Map<string, symbol>());
  const olderPrefetchRef = useRef<OlderHistoryPrefetch | null>(null);
  useEffect(() => () => {
    if (olderPrefetchRef.current?.sessionId !== ctx.currentSessionId) return;
    olderPrefetchRef.current?.controller.abort();
    olderPrefetchRef.current = null;
  }, [ctx.currentSessionId, api]);
  const canonicalRunIdsBySessionRef = useRef(new Map<string, Set<string>>());
  const persistedTranscriptBySessionRef = useRef(new Map<string, Message[]>());
  const visitedItemsRef = useRef(new Map<string, VisitedItems>());
  const recoveredInputBySessionRef = useRef(new Map<string, Message>());
  const sessionTranscriptCacheRef = useRef(new Map<string, Message[]>());
  const historyProfileBySessionRef = useRef(new Map<string, 'flat-v1' | 'agent-block-v1'>());
  const fallbackHistoryBySessionRef = useRef(new Map<string, Message[]>());
  const eventHistoryBySessionRef = useRef(new Map<string, SessionEventHistoryCache>());
  // CreateSession can become usable before ListSessions' projection catches up.
  // Keep those optimistic rows until the server returns them so a settled-run
  // refresh cannot evict the active transcript in that short window.
  const pendingCreatedSessionAgentsRef = useRef(new Map<string, string>());
  const initialDirectoryRef = useRef<{ targetAgentId: string; ready: Promise<void>; cancelled: boolean } | null>(null);
  const sessionCreationPromiseRef = useRef<Promise<string | null> | null>(null);
  const localDraftAgentRef = useRef<string | null>(null);
  const loadSessionRef = useRef<((sessionId: string, historyReload?: boolean, signal?: AbortSignal) => Promise<void>) | null>(null);
  const fetchSessionsRef = useRef<
    ((
      targetAgentId?: string,
      preferredSessionId?: string | null,
    ) => Promise<void>) | null
  >(null);

  const loadFeedbackForMessages = useCallback(
    async (targetAgentId: string, sessionId: string, history: Message[]) => {
      const generation = loadSessionGenerationRef.current;
      const targets = history.filter((message) =>
        !message.feedback?.pending && shouldRenderFeedbackControls(message, false, false),
      );
      if (!targets.length) {
        return;
      }

      const entries = await Promise.all(
        targets.map(async (message) => {
          try {
            const data = await api.getResponseFeedback({
              AgentId: targetAgentId,
              SessionId: sessionId,
              ResponseId: message.responseId,
              EventId: message.eventId,
            });
            const rawData = data as Record<string, unknown> | null;
            const feedbackData = rawData?.Feedback
              ? normalizeFeedback(rawData.Feedback)
              : null;
            return feedbackData
              ? { responseId: message.responseId, previous: message.feedback, feedback: feedbackData }
              : null;
          } catch (error) {
            console.error('Failed to load response feedback:', error);
            return null;
          }
        }),
      );

      if (currentSessionIdRef.current !== sessionId || agentIdRef.current !== targetAgentId
        || generation !== loadSessionGenerationRef.current) return;
      const feedbackByResponse = new Map(entries.flatMap(entry =>
        entry ? [[entry.responseId, entry] as const] : [],
      ));
      if (!feedbackByResponse.size) return;
      useMessageStore.getState().patchMessages((prev) =>
        prev.map((message) => {
          const entry = message.role === 'model' && feedbackByResponse.get(message.responseId);
          // A later page may rebuild the row. Never overwrite a vote made during the read.
          return entry && entry.previous === message.feedback
            ? { ...message, feedback: entry.feedback } : message;
        }),
      );
    },
    [api],
  );

  const subscribeRunEvents = useCallback(
    async (options: {
      sessionId: string;
      invocationId: string;
      afterSeqId: number;
      canCancel?: boolean;
    }) => {
      runSubscriptionAbortRef.current?.abort();
      const controller = new AbortController();
      runSubscriptionAbortRef.current = controller;
      let shouldReloadSession = false;
      let terminalStatusSeen = false;
      let cancelledByCaller = false;
      const bootstrap = useBootstrapStore.getState();
      const capabilities = bootstrap.agentId === agentIdRef.current ? bootstrap.capabilities : uiCapabilitiesRef.current;
      const nativeRecovery = capabilities.KernelSessionEventsByCommand === true;
      const profile = bootstrapPresentationProfile(capabilities.ConversationSurface, agentBlockRendererCatalog);
      const replay = createRunReplay(options.sessionId, options.invocationId, profile);
      const history = useSessionStore.getState().messageHistory[options.sessionId];
      const itemsHistory = history?.historyView === 'items-v1';
      // Kernel replay needs the run descriptor from sequence zero, but its
      // early snapshots must not replace a newer, already painted item page.
      // Control-plane cursors and server anchors have a different sequence.
      const pinnedRuntime = (itemsHistory || history?.historyView === 'timeline-v1')
        && history.cursorSource === 'runtime' && history.cursorCompatibleWithRuntime !== false
        && history.historyEpochSource !== 'server-event-anchor';
      const visibleThrough = nativeRecovery
        ? (pinnedRuntime ? history.snapshotSeqId ?? 0 : 0)
        : options.afterSeqId;
      const cache = eventHistoryBySessionRef.current.get(options.sessionId);
      const frames = itemsHistory && !nativeRecovery
        ? (cache?.events || []).filter(event => event.InvocationId === options.invocationId
          && event.SeqId && event.SeqId <= options.afterSeqId && persistedRuntimeFrame(event)?.schema_version === 2)
        : [];
      const includesRunStart = frames.some(event => {
        const frame = persistedRuntimeFrame(event);
        return frame?.event_type === 'run.started' && !frame.parent_scope_id;
      });
      // The loaded item pages already contain the beginning of this invocation.
      // Seed the incremental reducer without rereading or repainting the prefix.
      if (includesRunStart) {
        for (const event of frames) replay(event);
      }
      // This endpoint is explicitly bound to InvocationId by Server. Start
      // from that run's boundary so its descriptor precedes remote children;
      // reconnects then keep the last observed cursor and the same reducer.
      let afterSeqId = nativeRecovery || (frames.length > 0 && !includesRunStart) ? 0 : options.afterSeqId;
      // The first local approval can precede any history read. A subscription
      // from zero already contains the complete canonical prefix in that case.
      const replayFromStart = afterSeqId === 0;
      const isCurrentSubscription = () => (
        responsesStreamRef?.current?.(options.sessionId)?.runId !== options.invocationId &&
        runSubscriptionAbortRef.current === controller
        && currentSessionIdRef.current === options.sessionId
      );

      // A restored stream has no local engine to cancel. Use only the run and
      // cancel capability confirmed together by this session's status read.
      const owner = agentIdRef.current;
      let cancelling = false;
      cancelRestoredRunRef.current = options.canCancel ? () => {
        if (!isCurrentSubscription() || controller.signal.aborted || terminalStatusSeen
          || owner !== agentIdRef.current) return false;
        if (cancelling) return true;
        cancelling = true;
        const { sessionId, invocationId } = options;
        useStreamingStore.getState().updateActivity({ sessionId, phase: '正在取消…', countEvent: false });
        // Keep observing until the runtime confirms termination. A failed
        // request must leave the active run visible and allow another try.
        void api.cancelRun(owner, sessionId, invocationId).catch(() => {
          cancelling = false;
          if (isCurrentSubscription() && !controller.signal.aborted && !terminalStatusSeen
            && owner === agentIdRef.current) {
            useStreamingStore.getState().updateActivity({
              sessionId, phase: '取消请求失败，请重试', countEvent: false,
            });
          }
        });
        return true;
      } : null;

      // Envelope identity belongs to this subscription, including its session and epoch.
      const sessionCursor = createSessionEventCursor();
      let reconnecting = false;
      const applyEvent = (event: SessionEventRecord, batchText = false) => {
        // A stale wrapped row cannot establish a new public/native alias.
        if (terminalStatusSeen || (event.SeqId && event.SeqId <= afterSeqId) || !replay.accepts(event)) return;
        const envelopeSeq = (event as { seq?: unknown }).seq;
        if (typeof envelopeSeq === 'number') sessionCursor.accept(event);
        const seq = typeof envelopeSeq === 'number' ? envelopeSeq : Number(event.SeqId || 0);
        if (seq > 0 && seq <= afterSeqId) return;

        useStreamingStore.getState().updateActivity({
          sessionId: options.sessionId, status: 'running', phase: '正在处理', countEvent: false,
        });
        const transcriptOwned = (replayFromStart || itemsHistory) && replay(event, seq < visibleThrough ? undefined : result => {
          dispatchRunEventToStores({
            type: 'conversation_snapshot', sessionId: options.sessionId, result, countEvent: false,
            ...(result.runId !== options.invocationId ? { replacesInvocationId: options.invocationId } : {}),
          });
        }, batchText);
        dispatchRunEventToStores({ type: 'stream_event', sessionId: options.sessionId, event, transcriptOwned });
        if (eventHasTerminalRunStatus(event)) {
          terminalStatusSeen = true;
          shouldReloadSession = true;
          const terminalActivity = terminalActivityForRunEvent(event);
          if (terminalActivity) useStreamingStore.getState().updateActivity({
            sessionId: options.sessionId, status: terminalActivity.status, phase: terminalActivity.phase, detail: options.invocationId, countEvent: false,
          });
        }
        if (seq > 0) afterSeqId = seq;
      };
      try {
        useStreamingStore.getState().setCurrentRunId(options.invocationId);
        useStreamingStore.getState().setActiveInvocationId(options.invocationId);
        useStreamingStore.getState().setSessionStreaming(options.sessionId, true);
        useStreamingStore.getState().updateActivity({
          sessionId: options.sessionId,
          runId: options.invocationId,
          source: 'restore',
          status: 'running',
          phase: '正在同步任务进展',
          detail: options.invocationId,
          countEvent: false,
        });

        while (!terminalStatusSeen && isCurrentSubscription()) {
          let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
          let detach: (() => void) | undefined;
          try {
            controller.signal.throwIfAborted();
            const scope = useSessionStore.getState().messageHistory[options.sessionId];
            if (reconnecting && scope?.historyView === 'items-v1' && scope.historyEpoch) {
              afterSeqId = await catchUpSessionItems(api, options.sessionId, afterSeqId,
                scope.historyEpoch, controller.signal, event => {
                  if (isCurrentSubscription() && !controller.signal.aborted) applyEvent(event);
                });
              controller.signal.throwIfAborted();
              if (terminalStatusSeen || !isCurrentSubscription()) break;
            }
            reconnecting = true;
            const stream = await api.subscribeRunEvents(
              {
                sessionId: options.sessionId,
                invocationId: options.invocationId,
                afterSeqId,
              },
              { signal: controller.signal },
            );
            // An adapter can resolve after cancellation or leave read()
            // pending. Own its reader before checking for a replacement.
            reader = stream.getReader();
            detach = cancelReaderOnAbort(reader, controller.signal);
            controller.signal.throwIfAborted();
            if (!isCurrentSubscription()) {
              controller.abort();
              return;
            }
            const decoder = new TextDecoder();
            let buffer = '';

            while (!terminalStatusSeen && isCurrentSubscription()) {
              const { value, done } = await reader.read();
              controller.signal.throwIfAborted();
              if (done || !isCurrentSubscription()) break;
              buffer += decoder.decode(value, { stream: true });
              const split = splitSseBuffer(buffer);
              buffer = split.remainder;

              for (const chunk of split.chunks) {
                if (!chunk.trim()) continue;
                for (const transportEvent of parseSseChunk(chunk)) {
                  if (transportEvent.eventName === '__ping__') {
                    // SubscribeRunEvents heartbeats mean the recovery stream is still
                    // open even when the runtime has not produced a new durable event.
                    useStreamingStore.getState().updateActivity({
                      sessionId: options.sessionId,
                      status: 'running',
                      phase: '正在处理',
                      countEvent: false,
                    });
                    continue;
                  }
                  if (transportEvent.eventName === '__done__') {
                    terminalStatusSeen = true;
                    shouldReloadSession = true;
                    break;
                  }
                  if (!transportEvent.data || typeof transportEvent.data !== 'object') continue;
                  const event = transportEvent.data as SessionEventRecord;
                  if (!isCurrentSubscription()) break;
                  applyEvent(event, true);
                  if (terminalStatusSeen) break;
                }
                if (terminalStatusSeen) break;
              }
              if (isCurrentSubscription() && !controller.signal.aborted) replay.flush();
            }
          } catch (error) {
            const isAbortError = error instanceof DOMException && error.name === 'AbortError';
            const isCancelledSubscription = isAbortError
              || error instanceof CancelledError
              || controller.signal.aborted;
            if (isCancelledSubscription) {
              // AgentEngineClient maps an aborted fetch to CancelledError.
              // Treat that as explicit lifecycle cleanup, rather than a
              // transient disconnect: otherwise the already-aborted signal
              // is retried immediately forever (waitForRestoreRetry resolves
              // synchronously for an aborted signal).
              terminalStatusSeen = true;
              cancelledByCaller = true;
              if (isCurrentSubscription()) {
                useStreamingStore.getState().stopSessionActivity(
                  options.sessionId,
                  '恢复事件订阅已取消。',
                );
              }
              break;
            }
            if (!isCurrentSubscription()) break;
            // Authentication, authorization, and invalid-session responses
            // cannot be repaired by replaying the same subscription. Retrying
            // them forever left the UI in a permanent "恢复连接中" state and
            // generated a request every 500ms after a session expired. Surface
            // the existing run error/banner path and stop this subscription;
            // transient network failures and server errors still reconnect.
            const isPermanentClientError = error instanceof ApiError
              && error.code >= 400
              && error.code < 500
              && error.code !== 408
              && error.code !== 429;
            if (isPermanentClientError) {
              terminalStatusSeen = true;
              shouldReloadSession = isHistoryReloadRequired(error);
              dispatchRunEventToStores({
                type: 'error',
                sessionId: options.sessionId,
                error,
              });
              break;
            }
            console.warn('Run event subscription disconnected; retrying:', error);
            useStreamingStore.getState().updateActivity({
              sessionId: options.sessionId,
              status: 'waiting',
              phase: '恢复连接中',
              detail: options.invocationId,
              countEvent: false,
            });
          } finally {
            detach?.();
            if (reader) {
              if (!controller.signal.aborted) void reader.cancel().catch(() => {});
              reader.releaseLock();
            }
          }

          if (!terminalStatusSeen && isCurrentSubscription()) {
            await waitForRestoreRetry(controller.signal);
          }
        }

        if (terminalStatusSeen && !cancelledByCaller && isCurrentSubscription()) {
          dispatchRunEventToStores({ type: 'stream_ended', sessionId: options.sessionId });
        }
      } catch (error) {
        const isAbortError = error instanceof DOMException && error.name === 'AbortError';
        if (!isAbortError) {
          console.error('Failed to subscribe run events:', error);
        }
      } finally {
        const ownedCurrentSubscription = runSubscriptionAbortRef.current === controller;
        if (ownedCurrentSubscription) {
          cancelRestoredRunRef.current = null;
          runSubscriptionAbortRef.current = null;
        }
        if (ownedCurrentSubscription && currentSessionIdRef.current === options.sessionId
          && responsesStreamRef?.current?.(options.sessionId)?.runId !== options.invocationId) {
          useStreamingStore.getState().setCurrentRunId('');
          useStreamingStore.getState().setActiveInvocationId('');
          if (shouldReloadSession) {
            void loadSessionRef.current?.(options.sessionId);
          }
          void fetchSessionsRef.current?.(agentIdRef.current, options.sessionId);
        }
      }
    },
    [api, responsesStreamRef],
  );

  const releasePendingFollow = useRef<(() => void) | null>(null);
  useEffect(() => () => {
    releasePendingFollow.current?.();
    releasePendingFollow.current = null;
  }, [agentId, api, ctx.currentSessionId]);

  const followAcceptedInteraction = useCallback((interaction: Interaction) => {
    // The inbox receipt does not mean the run has finished resuming. Follow
    // its durable identity even while GetSession still projects waiting_input.
    if (!uiCapabilitiesRef.current.RunLifecycle.Enabled || !interaction.runId
      || agentIdRef.current !== agentId
      || currentSessionIdRef.current !== interaction.sessionId
      || runSubscriptionAbortRef.current) return;
    // Loading an older page also restores OAuth completion records. A known
    // terminal root run must not be subscribed again as if it just resumed.
    // Child completion and interrupt/wait boundaries are not root completion.
    const history = eventHistoryBySessionRef.current.get(interaction.sessionId)?.events || [];
    if (history.some(event => {
      const frame = (event.Content as { runtime_event?: Record<string, unknown> } | undefined)?.runtime_event;
      return event.InvocationId === interaction.runId && !frame?.parent_scope_id
        && ['completed', 'failed', 'error', 'cancelled', 'canceled', 'aborted']
          .includes(sessionEventRunStatus(event));
    })) return;
    const activity = useStreamingStore.getState().getSessionActivity(interaction.sessionId);
    const ownsLiveStream = useStreamingStore.getState().isSessionStreaming(interaction.sessionId)
      && activity?.source === 'run'
      && ['connecting', 'running', 'waiting'].includes(activity.status);
    // OAuth resumes inside the original AG-UI stream too. Its wire run id can
    // differ from the persisted Kernel id on the authorization record. Opening
    // a second observer here renders both projections as separate assistants.
    // After reload/disconnect there is no live owner and recovery still follows.
    if (ownsLiveStream && (Boolean(interaction.extensions?.mcpAuthorization)
      || (uiCapabilitiesRef.current.KernelSessionEventsByCommand === true
        && activity.runId === interaction.runId))) {
      // An approval receipt can beat the final interrupt frame. Let the live
      // owner finish first, then follow only an unresolved admitted command.
      const { sessionId, interactionId, runId, revision } = interaction;
      const pending = () => {
        const current = sharedInteractionStore.get(sessionId, interactionId);
        return current?.status === 'resolving' && current.runId === runId
          && current.revision === revision && current.extensions.submit_command_id;
      };
      const command = pending();
      if (!command) return;
      releasePendingFollow.current?.();
      const release = useStreamingStore.subscribe(state => {
        if (state.isSessionStreaming(sessionId)) return;
        release();
        queueMicrotask(() => {
          if (releasePendingFollow.current !== release) return;
          releasePendingFollow.current = null;
          if (useSessionStore.getState().currentSessionId === sessionId && pending() === command) {
            followAcceptedInteraction(interaction);
          }
        });
      });
      releasePendingFollow.current = release;
      return;
    }
    void subscribeRunEvents({
      sessionId: interaction.sessionId,
      invocationId: interaction.runId,
      afterSeqId: maxSeqIdFromEvents(
        eventHistoryBySessionRef.current.get(interaction.sessionId)?.events || [],
      ),
    });
  }, [agentId, subscribeRunEvents]);

  const loadSession = useCallback(
    async function loadSession(sessionId: string, historyReload = false, signal?: AbortSignal, recoveredInvocationId?: string,
      refreshAfterKernelAdvance = true) {
      if (signal?.aborted) return;
      kernelStatusAbortRef.current?.abort();
      localDraftAgentRef.current = null;
      // Bootstrap can invoke the initial list callback before React replaces
      // its closure. Read the committed capabilities for this Agent, then
      // freeze the selected profile for this history read and its pages.
      const bootstrap = useBootstrapStore.getState();
      const capabilities = bootstrap.agentId === agentIdRef.current ? bootstrap.capabilities : uiCapabilitiesRef.current;
      const profile = bootstrapPresentationProfile(capabilities.ConversationSurface, agentBlockRendererCatalog);
      historyProfileBySessionRef.current.set(sessionId, profile);
      const previousSessionId = currentSessionIdRef.current;
      olderPrefetchRef.current?.controller.abort();
      olderPrefetchRef.current = null;
      const generation = ++loadSessionGenerationRef.current;
      historyHydrationGenerationRef.current = generation;
      historyReadFailureRef.current = null;
      const cacheTranscript = (targetSessionId: string, transcript: Message[]) => {
        rememberSessionCache(
          sessionTranscriptCacheRef.current,
          targetSessionId,
          transcript,
          currentSessionIdRef.current,
          SESSION_TRANSCRIPT_CACHE_SIZE,
        );
      };
      const cachedHistory = sessionTranscriptCacheRef.current.get(sessionId);
      const recoveredInput = recoveredInputBySessionRef.current.get(sessionId);
      // 只切换可见 transcript；每个 session 的 RunEngine 独立运行。
      // 切回时用历史快照和 afterSeqId 订阅追平遗漏内容。
      if (previousSessionId !== sessionId && (previousSessionId || hostedDrafts)) {
        if (previousSessionId) cacheTranscript(previousSessionId, useMessageStore.getState().messages);
        useMessageStore.getState().setMessages(restoreResponsesTranscript(cachedHistory || [], cachedHistory || [],
          responsesStreamRef?.current?.(sessionId)));
        useSessionStore.getState().clearSessionMessageHistory(sessionId);
        useCheckpointStore.getState().setSessionCheckpoints(sessionId, []);
        useCheckpointStore.getState().setSessionToolReceipts(sessionId, []);
        useStreamingStore.getState().setCurrentRunId('');
        useStreamingStore.getState().clearActivity();
      }
      currentSessionIdRef.current = sessionId;
      const isStillCurrentSession = () => (
        currentSessionIdRef.current === sessionId
        && loadSessionGenerationRef.current === generation
        && !signal?.aborted
      );
      useSessionStore.getState().setCurrentSessionId(sessionId);
      useSessionStore
        .getState()
        .setSessionInitialMessageHistoryLoading(sessionId, !cachedHistory);
      const streaming = useStreamingStore.getState();
      if (streaming.isSessionStreaming(sessionId)) {
        streaming.updateActivity({ sessionId, phase: '正在同步任务进展', countEvent: false });
      }
      resetCompaction();
      let visibleBaseline = useMessageStore.getState().messages;
      // Relinquish ownership before aborting. A refresh supersedes the old
      // observer and its cancellation callback must not stop the live run.
      const previousSubscription = runSubscriptionAbortRef.current;
      runSubscriptionAbortRef.current = null;
      previousSubscription?.abort();
      const canResume = capabilities.RunLifecycle.Enabled && capabilities.RunLifecycle.Resume;
      const transport = resolveHostedChatTransport(capabilities);
      const dshReplay = isReplayableDshTransport(transport);
      // A kernel-owned Responses command can still be running when GetSession
      // has no active invocation. Follow the same run identity as AG-UI.
      const kernelRestore = capabilities.KernelSessionEventsByCommand === true && (
        (transport?.Protocol === 'ag-ui' && transport.Capabilities.SessionEventReplay === true)
        || (canResume && transport?.Protocol === 'responses' && transport.Runtime === 'ksadk'
          && capabilities.HostedChat?.Transports?.some(t => t.Protocol === 'responses' && t.Runtime === 'ksadk'))
      );
      type SessionRunState = Partial<Awaited<ReturnType<ApiFacade['getSession']>>>;
      const settleCurrentRun = (session: SessionRunState) => {
        if (!isStillCurrentSession() || !session.ActiveInvocationId) return;
        const store = useStreamingStore.getState();
        if (store.getSessionActivity(sessionId)?.runId !== session.ActiveInvocationId) return;
        const terminal = terminalActivityForRunEvent({
          EventType: 'run_status', Content: { status: session.ActiveRunStatus },
        });
        if (!terminal) return;
        store.setSessionStreaming(sessionId, false);
        store.updateActivity({ sessionId, ...terminal, countEvent: false });
      };
      try {
        const timeline = capabilities.HistoryTimeline === true;
        const messageOptions: ListSessionMessagesOptions = {
          historyView: timeline ? 'timeline-v1' : 'items-v1',
          limit: SESSION_INITIAL_HISTORY_ITEMS_PAGE_SIZE,
          includeReasoning: true,
          includeToolEvents: true,
          includeAttachments: true,
          signal,
        };
        let messagesData = await readPreparedHistory(
          () => api.listSessionMessages(sessionId, messageOptions),
          { isCurrent: isStillCurrentSession, signal, onPreparing: () => {
            const previous = useSessionStore.getState().messageHistory[sessionId];
            useSessionStore.getState().setSessionMessageHistory(sessionId, {
              ...previous, nextCursor: previous?.nextCursor ?? null, hasMore: previous?.hasMore ?? false,
              preparing: true, error: undefined,
            });
            useSessionStore.getState().setSessionInitialMessageHistoryLoading(sessionId, !cachedHistory);
          } },
        );
        if (!isStillCurrentSession()) {
          return;
        }
        // Display a known terminal as soon as the live state returns. The
        // history page stays pinned while its optional event details load.
        const freshDshStatus = dshReplay && messagesData.CursorSource === 'runtime'
          && !!messagesData.HistoryEpoch && messagesData.HistoryEpochSource !== 'server-event-anchor';
        let onDeferredKernelStatus: (() => void) | undefined;
        const deferredKernelStatus = kernelRestore ? new Promise<void>(resolve => { onDeferredKernelStatus = resolve; }) : undefined;
        const liveRunState = (dshReplay || canResume || kernelRestore) ? (async (): Promise<{
          session: SessionRunState; kernelSeq?: number; canCancel?: boolean;
        }> => {
          if (kernelRestore) {
            const statusController = new AbortController();
            kernelStatusAbortRef.current = statusController;
            const cancelStatus = () => statusController.abort();
            signal?.addEventListener('abort', cancelStatus, { once: true });
            try {
              const readStatus = async () => {
                const status = decodeAgentStatusSnapshot(await api.getAgentStatus({
                  agentId: agentIdRef.current, sessionId, signal: statusController.signal,
                }));
                if (status.session_id !== sessionId || status.instance_state === 'unavailable') {
                  throw new Error('Kernel status is unavailable for this session');
                }
                return status;
              };
              let status: Awaited<ReturnType<typeof readStatus>> | undefined;
              let retryDelay = RESTORE_RECONNECT_DELAY_MS;
              let initialRetries = 0;
              while (!statusController.signal.aborted && isStillCurrentSession()) {
                try {
                  status = await readStatus();
                  if (status.active_run_id || (status.active_run_state !== 'pending' && status.inbox_depth === 0)) break;
                } catch (error) {
                  if (statusController.signal.aborted) return { session: {} };
                  const retryable = error instanceof TypeError || (error instanceof ApiError
                    && [408, 429, 500, 502, 503, 504].includes(error.code));
                  if (!retryable || (!status && initialRetries >= MAX_AGUI_INITIAL_STATUS_RETRIES)) throw error;
                  if (!status) initialRetries += 1;
                }
                // A known queued command may outlast a transient status failure.
                // Before we see evidence of a queue, bound the initial retries.
                onDeferredKernelStatus?.();
                await waitForRestoreRetry(statusController.signal, retryDelay);
                retryDelay = Math.min(retryDelay * 2, MAX_AGUI_STATUS_RETRY_DELAY_MS);
              }
              if (!status || statusController.signal.aborted || !isStillCurrentSession()) return { session: {} };
              const state = status.active_run_state;
              // A submitted approval can still be waiting when the user switches back.
              // Preserve its run ID so followingSubmission can match the durable receipt.
              const active = state === 'running' || state === 'pending' || state === 'waiting';
              const seq = status.extensions.session_event_seq;
              return {
                session: active && status.active_run_id ? {
                  ActiveInvocationId: status.active_run_id,
                  ActiveRunStatus: state === 'pending' ? 'starting' : state,
                } : {},
                canCancel: status.capability.cancel.supported,
                kernelSeq: typeof seq === 'number' && Number.isSafeInteger(seq) && seq >= 0 ? seq : undefined,
              };
            } catch (error) {
              if (statusController.signal.aborted) return { session: {} };
              if (!canResume || !isStillCurrentSession() || error instanceof CancelledError) throw error;
            } finally {
              signal?.removeEventListener('abort', cancelStatus);
              if (kernelStatusAbortRef.current === statusController) kernelStatusAbortRef.current = null;
            }
          }
          let session: SessionRunState = canResume ? await api.getSession(sessionId) : {};
          settleCurrentRun(session);
          if (freshDshStatus && isStillCurrentSession()) {
            const event = await readDshRunStatus(api, sessionId, messagesData, undefined, signal, true);
            if (event) {
              session = { ActiveInvocationId: event.InvocationId, ActiveRunStatus: sessionEventRunStatus(event) };
              settleCurrentRun(session);
            }
          }
          return { session };
        })().catch(error => ({ error })) : undefined;
        let items = messagesData.HistoryView === 'items-v1' || messagesData.HistoryView === 'timeline-v1'
          ? itemPageRecords(messagesData, sessionId) : undefined;
        const prior = visitedItemsRef.current.get(sessionId);
        const sameLog = !historyReload && cachedHistory && prior && prior.agentId === agentIdRef.current
          && prior.profile === profile && prior.source === messagesData.CursorSource && prior.epoch === messagesData.HistoryEpoch
          && prior.view === messagesData.HistoryView
          && prior.snapshot <= (messagesData.SnapshotSeqId ?? -1);
        const pinned = sameLog && prior.snapshot === messagesData.SnapshotSeqId && prior.continuation
          ? eventHistoryBySessionRef.current.get(sessionId) : undefined;
        let itemTranscript = pinned?.itemProjection ?? (items && prependItemHistory(items, api, sessionId, messagesData, profile));
        // A byte-limited tail can contain only terminal or internal records.
        // Keep the initial loading state until the pinned history yields a row.
        while (!pinned && items && itemTranscript && !itemTranscript.messages.length && messagesData.HasMore) {
          const options = { ...messageOptions, historyView: messagesData.HistoryView,
            itemCursor: messagesData.NextItemCursor!, historyEpoch: messagesData.HistoryEpoch,
            snapshotSeqId: messagesData.SnapshotSeqId, cursorSource: messagesData.CursorSource };
          const read = (request: ListSessionMessagesOptions) => readPreparedHistory(
            () => api.listSessionMessages(sessionId, request), { isCurrent: isStillCurrentSession, signal });
          const older = await readOlderItemBatch(api, sessionId, options, itemTranscript, profile, read, await read(options));
          if (!isStillCurrentSession()) return;
          items = older.items.concat(items);
          itemTranscript = older.projection;
          messagesData = { ...messagesData, Items: items, HasMore: older.page.HasMore,
            NextItemCursor: older.page.NextItemCursor, NextCursor: older.page.NextCursor };
        }
        // Joining raw deltas across an unobserved interval could manufacture
        // an incomplete canonical snapshot. Keep those older turns as rows
        // until the newer snapshot's opaque cursor actually fills the gap.
        const prefix = !pinned && sameLog && items?.length && messagesData.HasMore && items[0].SeqId <= prior.snapshot + 1
          ? pagesBefore(prior.pages, items[0].SeqId) : [];
        const earlierTurns = !cachedHistory || !messagesData.HasMore || historyReload ? []
          : sameLog ? cachedHistory : !prior ? localSubmittedTurns(cachedHistory) : [];
        const visited: VisitedItems | undefined = pinned ? prior : items && { profile, agentId: agentIdRef.current, source: messagesData.CursorSource,
          view: messagesData.HistoryView,
          epoch: messagesData.HistoryEpoch, snapshot: messagesData.SnapshotSeqId!, pages: [...prefix, items], earlierTurns,
          input: sameLog ? prior.input : undefined };
        if (visited) rememberSessionCache(visitedItemsRef.current, sessionId, visited, sessionId, SESSION_TRANSCRIPT_CACHE_SIZE);
        else visitedItemsRef.current.delete(sessionId);
        let visibleItems = prefix.length && itemTranscript
          ? prependItemHistory(prefix.flat(), api, sessionId, messagesData, profile, itemTranscript) : itemTranscript;
        const fallbackHistory = mapBackendMessages(messagesData.Messages) as Message[];
        rememberSessionCache(
          fallbackHistoryBySessionRef.current,
          sessionId,
          fallbackHistory,
          currentSessionIdRef.current,
        );
        const pinnedRows = pinned && persistedTranscriptBySessionRef.current.get(sessionId);
        let history = pinnedRows ?? (visibleItems ? restoreEarlierTurns(visibleItems.messages, earlierTurns, items?.[0]?.InvocationId) : fallbackHistory);
        history = preserveRecoveredUserInput(preserveRecoveredUserInput(history, visited?.input), recoveredInput);
        let latestEventSeqId = 0;
        let canonicalRunIds: string[] = pinned ? [...(canonicalRunIdsBySessionRef.current.get(sessionId) || [])]
          : visibleItems?.canonicalRunIds ?? [];

        // Durable message rows are small and sufficient for the readable
        // transcript. Paint them immediately on a cold switch instead of
        // holding the entire conversation behind RuntimeEvent hydration,
        // which can be hundreds of kilobytes for tool-heavy runs. A warm
        // switch keeps the cached canonical transcript visible until the
        // background refresh is complete.
        if (!cachedHistory) {
          const painted = mergeHistoryWithLive(
            history, visibleBaseline, useMessageStore.getState().messages);
          useMessageStore.getState().setMessages(painted);
          visibleBaseline = history;
          cacheTranscript(sessionId, painted);
        }
        useSessionStore.getState().setSessionMessageHistory(sessionId, {
          nextCursor: messagesData.NextCursor,
          hasMore: messagesData.HasMore,
          ...historyPageMetadata(messagesData),
          ...visited?.continuation,
        });
        useSessionStore.getState().setSessionInitialMessageHistoryLoading(sessionId, false);

        // RuntimeEvent/v2 is the transcript source of truth. Persisted
        // ListSessionMessages rows are cumulative snapshots and therefore only
        // a compatibility fallback for runs without canonical item identity.
        if (items) {
          if (!pinned && profile === 'agent-block-v1' && capabilities.KernelSessionEventsByCommand === true) {
            const ready = hydrateRemoteItemHistory(api, sessionId, messagesData, history, isStillCurrentSession, signal);
            remoteHistoryRef.current = { generation, ready };
            let hydrated;
            try {
              hydrated = await ready;
            } finally {
              if (remoteHistoryRef.current?.ready === ready) remoteHistoryRef.current = null;
            }
            if (!isStillCurrentSession()) return;
            if (hydrated) {
              itemTranscript = projectRemoteWindow(hydrated, items[0].SeqId, api, sessionId, messagesData, profile);
              items = hydrated;
              visibleItems = itemTranscript;
              history = preserveRecoveredUserInput(restoreEarlierTurns(itemTranscript.messages, earlierTurns, items[0]?.InvocationId), recoveredInput);
              canonicalRunIds = itemTranscript.canonicalRunIds;
            }
          }
          const records = items.filter(item => !item.ContentRef).map(item => item.Event);
          rememberSessionCache(eventHistoryBySessionRef.current, sessionId, pinned ?? {
            itemProjection: itemTranscript, events: records, hasMore: messagesData.HasMore, loadedCount: items.length, total: items.length,
            cursorSource: messagesData.CursorSource, historyEpoch: messagesData.HistoryEpoch,
            snapshotSeqId: messagesData.SnapshotSeqId,
          }, currentSessionIdRef.current);
          for (const event of records) ingestSessionEventRecord(event, sessionId);
        } else try {
          const eventPage = await api.listSessionEvents(sessionId, {
            offset: 0,
            limit: SESSION_EVENTS_PAGE_SIZE,
            signal,
            // A control message page can coexist with a recovered Runtime.
            // Probe events independently and merge only after their returned
            // source/epoch agrees; a control epoch must not constrain Runtime.
            historyEpoch: messagesData.CursorSource === 'runtime' ? messagesData.HistoryEpoch : undefined,
            snapshotSeqId: messagesData.CursorSource === 'runtime' ? messagesData.SnapshotSeqId : undefined,
          });
          if (!isStillCurrentSession()) return;
          const compatible = compatibleHistorySource(messagesData, eventPage);
          let hydratedEvents = eventPage.Events as SessionEventRecord[];
          const remoteRun = [...fallbackHistory].reverse().find(message => message.invocationId
            && Object.values(message.tools || {}).some(tool => tool.name === 'call_a2a_agent'))?.invocationId;
          if (compatible && capabilities.KernelSessionEventsByCommand === true
            && eventPage.CursorSource === 'runtime' && remoteRun) {
            hydratedEvents = await hydrateKernelRunHistory(api, sessionId, remoteRun, eventPage, isStillCurrentSession, signal);
            if (!isStillCurrentSession()) return;
          }
          const eventHistory = {
            events: compatible ? hydratedEvents : [],
            // Offset belongs to the original time-ordered page. Extra A2A
            // events were read by sequence and may overlap its next page.
            loadedCount: compatible ? eventPage.Events.length : 0,
            total: compatible ? Math.max(0, Number(eventPage.Total ?? eventPage.Events?.length ?? 0) || 0) : 0,
            cursorSource: compatible ? eventPage.CursorSource : undefined,
            historyEpoch: compatible ? eventPage.HistoryEpoch : undefined,
            snapshotSeqId: compatible ? eventPage.SnapshotSeqId : undefined,
          };
          rememberSessionCache(
            eventHistoryBySessionRef.current,
            sessionId,
            eventHistory,
            currentSessionIdRef.current,
          );
          useSessionStore.getState().setSessionMessageHistory(sessionId, {
            nextCursor: messagesData.NextCursor,
            hasMore: Boolean(messagesData.HasMore || eventHistory.loadedCount < eventHistory.total),
          });
          if (eventHistory.events.length > 0) {
            latestEventSeqId = maxSeqIdFromEvents(eventHistory.events);
            for (const record of eventHistory.events) {
              ingestSessionEventRecord(record, sessionId);
            }
            const rebuilt = rebuildPersistedSessionHistory(
              fallbackHistory,
              eventHistory.events,
              sessionId,
              profile,
            );
            canonicalRunIds = rebuilt.canonicalRunIds;
            history = preserveRecoveredUserInput(rebuilt.messages, recoveredInput);
          }
          if (compatible) {
            const interactionHistory = await hydrateVisibleInteractionHistory(
              api, sessionId, fallbackHistory, eventPage, isStillCurrentSession, signal,
            );
            if (!isStillCurrentSession()) return;
            for (const record of interactionHistory.events) ingestSessionEventRecord(record, sessionId);
            if (interactionHistory.incomplete) {
              historyReadFailureRef.current = {
                generation, message: '部分交互历史尚未恢复完整，旧卡片保持只读。请加载较早消息后重试。',
              };
              useSessionStore.getState().setSessionMessageHistory(sessionId, {
                ...useSessionStore.getState().messageHistory[sessionId],
                nextCursor: messagesData.NextCursor, hasMore: Boolean(messagesData.HasMore
                  || eventHistory.loadedCount < eventHistory.total),
                error: '部分交互历史尚未恢复完整，旧卡片保持只读。请加载较早消息后重试。',
              });
            }
          }
        } catch (error) {
          if (isHistoryReloadRequired(error)) throw error;
          if (isStillCurrentSession()) historyReadFailureRef.current = {
            generation, message: '完整事件历史读取失败，请刷新会话后重新查找。当前结果只包含已读取的正文。',
          };
          console.warn('[SessionLifecycle] canonical history replay failed:', error);
        }
        if (!isStillCurrentSession()) return;
        ingestLegacyApprovalHistory(history, sessionId);
        rememberSessionCache(
          canonicalRunIdsBySessionRef.current,
          sessionId,
          new Set(canonicalRunIds),
          currentSessionIdRef.current,
        );
        rememberSessionCache(persistedTranscriptBySessionRef.current, sessionId, history, currentSessionIdRef.current);
        const current = useMessageStore.getState().messages;
        history = restoreResponsesTranscript(mergeHistoryWithLive(history, visibleBaseline, current), current,
          responsesStreamRef?.current?.(sessionId));
        useMessageStore.getState().setMessages(history);
        cacheTranscript(sessionId, history);
        historyHydrationGenerationRef.current = null;
        void loadFeedbackForMessages(agentIdRef.current, sessionId, history);
        // A newest-first page can consist entirely of one reply. Restore its
        // question independently of first paint, without walking every delta.
        const boundary = items?.[0];
        const run = boundary?.InvocationId;
        if (visited && boundary && run && messagesData.HasMore && messagesData.CursorSource === 'runtime'
          && history.some(row => row.role === 'model' && (row.runId || row.invocationId) === run)
          && !history.some(row => row.role === 'user' && (row.runId || row.invocationId) === run)) {
          void Promise.resolve().then(() => api.listSessionEvents(sessionId, { beforeSeqId: boundary.SeqId, eventTypes: ['user_message'],
            limit: 1, cursorSource: messagesData.CursorSource, historyEpoch: messagesData.HistoryEpoch,
            snapshotSeqId: messagesData.SnapshotSeqId, signal })).then(page => {
            if (!isStillCurrentSession() || !compatibleHistorySource(messagesData, page)
              || page.SnapshotSeqId !== messagesData.SnapshotSeqId) return;
            const event = page.Events[0] as SessionEventRecord | undefined;
            if (event?.SessionId !== sessionId || event.EventType !== 'user_message' || event.InvocationId !== run
              || !event.SeqId || event.SeqId >= boundary.SeqId) return;
            const input = buildMessagesFromSessionEvents([event])[0] as Message | undefined;
            if (input?.role !== 'user') return;
            visited.input = input;
            const persisted = persistedTranscriptBySessionRef.current.get(sessionId);
            if (persisted) rememberSessionCache(persistedTranscriptBySessionRef.current, sessionId,
              preserveRecoveredUserInput(persisted, input), sessionId);
            useMessageStore.getState().patchMessages(rows => preserveRecoveredUserInput(rows, input));
            cacheTranscript(sessionId, useMessageStore.getState().messages);
          }).catch(() => { /* The pinned older-page cursor remains available. */ });
        }
        const lastSeqId = Math.max(messagesData.LatestSeqId || 0, latestEventSeqId);

        const runtimeCapabilities = useBootstrapStore.getState().capabilities || uiCapabilities;
        if (runtimeCapabilities.RunLifecycle.Enabled && runtimeCapabilities.RunLifecycle.Checkpoints) {
          void api.listSessionCheckpoints({
            agentId: agentIdRef.current,
            sessionId,
          }).then((checkpointData) => {
            if (!isStillCurrentSession()) return;
            useCheckpointStore
              .getState()
              .setSessionCheckpoints(sessionId, checkpointData.Checkpoints || []);
          }).catch((error) => {
            if (!isStillCurrentSession()) return;
            console.warn('[SessionLifecycle] checkpoint load failed:', error);
            useCheckpointStore.getState().setSessionCheckpoints(sessionId, []);
          });
          void api.listToolReceipts({
            agentId: agentIdRef.current,
            sessionId,
          }).then((receiptData) => {
            if (!isStillCurrentSession()) return;
            useCheckpointStore
              .getState()
              .setSessionToolReceipts(sessionId, receiptData.ToolReceipts || []);
          }).catch((error) => {
            if (!isStillCurrentSession()) return;
            console.warn('[SessionLifecycle] tool receipt load failed:', error);
            useCheckpointStore.getState().setSessionToolReceipts(sessionId, []);
          });
        } else {
          useCheckpointStore.getState().clearSessionCheckpoints(sessionId);
        }

        // 正式判据是后端的 ActiveRunStatus。旧本地 runtime 会漏投该字段，
        // 此时仅对近期更新、仍带 invocation 的会话做一次兼容恢复。
        const reconciledRun = liveRunState && (async () => {
          try {
            const result = await liveRunState;
            if ('error' in result) throw result.error;
            let session = result.session;
            if (dshReplay && !freshDshStatus && !session.ActiveInvocationId && isStillCurrentSession()) {
              const cache = eventHistoryBySessionRef.current.get(sessionId);
              const statusEvent = await readDshRunStatus(api, sessionId, messagesData,
                cache && compatibleHistorySource(messagesData, eventCacheSource(cache)) ? cache : undefined, signal);
              if (statusEvent) session = { ActiveInvocationId: statusEvent.InvocationId, ActiveRunStatus: sessionEventRunStatus(statusEvent) };
            }
            if (!isStillCurrentSession()) {
              return;
            }
            // The approval can be accepted while the initial status read is in
            // flight. A newly attached observer owns subsequent progress. A
            // stale waiting snapshot must not reload history and abort it.
            const observer = runSubscriptionAbortRef.current;
            if (observer && !observer.signal.aborted) return;
            const status = String(session.ActiveRunStatus || '').toLowerCase();
            const followingSubmission = (status === 'waiting_input' || status === 'waiting')
              && sharedInteractionStore.listAll(sessionId).some(record =>
                record.runId === session.ActiveInvocationId && record.status === 'resolving'
                && Boolean(record.extensions.submit_command_id));
            const isActive = !!session.ActiveInvocationId && (
              ACTIVE_RUN_STATUSES.has(status)
              || followingSubmission
              || (status === '' && isRecentlyUpdatedSession(session))
            );
            if (!isActive && refreshAfterKernelAdvance && result.kernelSeq !== undefined
              && messagesData.CursorSource === 'runtime' && messagesData.CursorCompatibleWithRuntime !== false
              && messagesData.HistoryEpochSource !== 'server-event-anchor'
              && result.kernelSeq > (messagesData.SnapshotSeqId ?? lastSeqId)) {
              // The Run can finish between the first history page and the
              // status read. Re-read the head once to show its durable output.
              await loadSession(sessionId, historyReload, signal, recoveredInvocationId, false);
              return;
            }
            if (isActive && session.ActiveInvocationId !== recoveredInvocationId) {
              const store = useStreamingStore.getState();
              const activity = store.getSessionActivity(sessionId);
              const localStreaming = store.isSessionStreaming(sessionId);
              // A snapshot or repeat subscription must not revive the same
              // run after its owner observed completion, or replace a new run.
              if (activity?.runId && (activity.runId === session.ActiveInvocationId
                ? ['completed', 'failed', 'stopped'].includes(activity.status)
                : localStreaming && activity.source === 'run')) return;
              const nativeOwner = (capabilities.KernelSessionEventsByCommand === true || dshReplay)
                && localStreaming
                && activity?.source === 'run' && activity.runId === session.ActiveInvocationId
                && ['connecting', 'running', 'waiting'].includes(activity.status);
              if (nativeOwner) {
                useStreamingStore.getState().updateActivity({
                  sessionId, phase: '正在处理', countEvent: false,
                });
              }
              if (!nativeOwner && responsesStreamRef?.current?.(sessionId)?.runId !== session.ActiveInvocationId) void subscribeRunEvents({
                sessionId, invocationId: session.ActiveInvocationId!, afterSeqId: lastSeqId,
                canCancel: result.canCancel,
              });
            } else {
              const store = useStreamingStore.getState();
              const activity = store.getSessionActivity(sessionId);
              // An older session projection must not settle a newly submitted
              // turn. A matching durable terminal (including history when the
              // active pointer has already cleared) can settle its observer.
              const terminal = session.ActiveInvocationId && activity?.runId === session.ActiveInvocationId
                ? terminalActivityForRunEvent({ EventType: 'run_status', Content: { status } })
                : null;
              const historyTerminal = activity?.runId
                ? [...(eventHistoryBySessionRef.current.get(sessionId)?.events || [])].reverse()
                  .find(event => {
                    const frame = (event.Content as { runtime_event?: Record<string, unknown> } | undefined)?.runtime_event;
                    return event.InvocationId === activity.runId && !frame?.parent_scope_id && eventHasTerminalRunStatus(event);
                  })
                : undefined;
              const settled = terminal || (historyTerminal && terminalActivityForRunEvent(historyTerminal));
              if (settled) {
                store.setSessionStreaming(sessionId, false);
                store.updateActivity({ sessionId, ...settled, countEvent: false });
              }
            }
          } catch (error) {
            console.warn('[SessionLifecycle] getSession for reconnect failed:', error);
            if (isStillCurrentSession()) {
              const store = useStreamingStore.getState();
              if (store.isSessionStreaming(sessionId) && store.getSessionActivity(sessionId)?.phase === '正在同步任务进展') {
                store.updateActivity({ sessionId, phase: '正在确认任务状态', countEvent: false });
              }
            }
          }
        })();
        // Keep the transcript usable while status is briefly unavailable or
        // a queued command is waiting for a worker.
        if (reconciledRun) await (deferredKernelStatus ? Promise.race([reconciledRun, deferredKernelStatus]) : reconciledRun);
      } catch (error) {
        if (isHistoryReloadRequired(error) && !historyReload && isStillCurrentSession()) {
          useSessionStore.getState().setSessionMessageHistory(sessionId, {
            nextItemCursor: null, historyView: undefined, nextCursor: null, hasMore: false, cursorSource: undefined,
            historyEpoch: undefined, historyEpochSource: undefined, snapshotSeqId: undefined,
            dataSource: undefined, degraded: undefined,
            cursorCompatibleWithRuntime: undefined,
            sessionContractVersion: undefined,
          });
          queueMicrotask(() => {
            if (isStillCurrentSession()) void loadSessionRef.current?.(sessionId, true);
          });
          return;
        }
        if (isStillCurrentSession() && !(error instanceof CancelledError)) {
          const message = historyReload
            ? '历史来源已变化，重新加载失败。原有消息已保留，请手动刷新会话。'
            : isHistoryPreparing(error) ? '历史仍在准备，请稍后重试。'
              : '会话历史读取失败，请重试。已有消息已保留。';
          historyReadFailureRef.current = { generation, message };
            const previous = useSessionStore.getState().messageHistory[sessionId];
            useSessionStore.getState().setSessionMessageHistory(sessionId, {
              ...previous,
              nextCursor: previous?.nextCursor ?? null, hasMore: previous?.hasMore ?? false,
              ...(historyReload ? { nextCursor: null, hasMore: false,
                cursorSource: undefined, historyEpoch: undefined, historyEpochSource: undefined, snapshotSeqId: undefined } : {}),
              preparing: false,
              error: message, retryOlderPage: false,
            });
          if (historyReload) useUIStore.getState().pushToast(message, 'error');
        }
        if (!(error instanceof CancelledError)) console.error('Failed to load session messages:', error);
      } finally {
        if (historyHydrationGenerationRef.current === generation) historyHydrationGenerationRef.current = null;
        if (isStillCurrentSession()) {
          useSessionStore.getState().setSessionInitialMessageHistoryLoading(sessionId, false);
        }
      }
    },
    [
      api,
      hostedDrafts,
      loadFeedbackForMessages,
      resetCompaction,
      responsesStreamRef,
      subscribeRunEvents,
      uiCapabilities,
    ],
  );

  const recoverSessionRun = useCallback((sessionId: string, invocationId: string) => {
    if (currentSessionIdRef.current !== sessionId) return;
    const input = useMessageStore.getState().messages.find(message => message.role === 'user'
      && (message.runId || message.invocationId) === invocationId);
    if (input) rememberSessionCache(recoveredInputBySessionRef.current, sessionId, input, sessionId);
    void loadSession(sessionId, false, undefined, invocationId);
  }, [loadSession]);

  const bindCachedUserInput = useCallback((sessionId: string, messageId: string,
    binding: Pick<Message, 'commandId' | 'invocationId'>, firstInput?: Message) => {
    const cache = sessionTranscriptCacheRef.current;
    const transcript = cache.get(sessionId);
    if (transcript) {
      cache.set(sessionId, bindSubmittedInput(transcript, messageId, binding));
    } else if (firstInput?.id === messageId) {
      // Navigation before either kind of CreateSession has no session key
      // to cache under yet. Seed only the submitted row, never another view.
      rememberSessionCache(cache, sessionId, [{ ...firstInput, ...binding }],
        currentSessionIdRef.current, SESSION_TRANSCRIPT_CACHE_SIZE);
    }
  }, []);

  // A completion refresh and a manual retry can overlap, even for the same
  // Agent. An older failure must not replace a more recent, successful page.
  const listRequestRef = useRef(0);
  const beginListRead = useCallback((targetAgentId: string) => {
    const request = ++listRequestRef.current;
    const store = useSessionStore.getState();
    store.setLoadingSessions(true);
    return () => request === listRequestRef.current
      && useBootstrapStore.getState().agentId === targetAgentId
      && useSessionStore.getState().sessionsGeneration === store.sessionsGeneration;
  }, []);

  const fetchSessions = useCallback(
    async (
      targetAgentId = 'default-agent',
      preferredSessionId: string | null = null,
      directoryOnly = false,
    ) => {
      const store = useSessionStore.getState();
      if (store.sessionsAgentId && store.sessionsAgentId !== targetAgentId) {
        store.resetSessionPagination(targetAgentId);
      }
      const isCurrentList = beginListRead(targetAgentId);
      let failed = false;
      try {
        const data = await api.listSessions(targetAgentId, {
          page: 1,
          pageSize: SESSION_LIST_PAGE_SIZE,
        });
        if (!isCurrentList()) return;
        const listedSessions = (data.Sessions || []) as Session[];
        for (const listedSession of listedSessions) {
          pendingCreatedSessionAgentsRef.current.delete(listedSession.SessionId);
        }
        const pendingSessionIds = new Set(
          Array.from(pendingCreatedSessionAgentsRef.current.entries())
            .filter(([, pendingAgentId]) => pendingAgentId === targetAgentId)
            .map(([sessionId]) => sessionId),
        );
        const refreshedSessions = mergePendingSessions(
          listedSessions,
          useSessionStore.getState().sessions,
          pendingSessionIds,
        ) as Session[];
        useSessionStore.getState().upsertSessions(refreshedSessions, {
          agentId: targetAgentId,
          total: Number(data.Total ?? data.Sessions?.length ?? 0),
          page: Number(data.Page ?? 1),
          pageSize: Number(data.PageSize ?? SESSION_LIST_PAGE_SIZE),
          replace: true,
        });
        // Retrying a failed read must not navigate away from a blank draft,
        // change a pending send's target, or rehydrate the current history.
        if (directoryOnly) return;
        // A manual “new conversation” can overlap the initial ListSessions
        // request. Do not let that older response restore a previous session
        // while CreateSession is resolving or a local draft is selected: a
        // draft intentionally has no server session until its first send.
        if (sessionCreationPromiseRef.current || localDraftAgentRef.current === targetAgentId) {
          return;
        }
        const sorted = useSessionStore.getState().sessions;
        const activeSessionId = currentSessionIdRef.current;
        // The hosted composer may already be in use when the first page arrives.
        // Keep its unbound draft instead of hydrating another session over it.
        if (!activeSessionId && hostedDrafts && initialDirectoryRef.current?.targetAgentId === targetAgentId) {
          const draft = hostedDrafts.get(hostedDraftKey(targetAgentId, null));
          if (draft.text || draft.attachments.length) {
            localDraftAgentRef.current = targetAgentId;
            return;
          }
        }
        // Page 1 is not an existence check. An older selected session (or a
        // newly-created one still awaiting indexing) may be absent from it.
        const restoredSessionId = activeSessionId || (restoreSession
          ? resolveSessionToRestore(sorted, preferredSessionId || readPersistedSessionId(targetAgentId))
          : null);
        if (restoredSessionId && restoredSessionId !== activeSessionId) {
          void loadSession(restoredSessionId);
        }
      } catch (error) {
        if (error instanceof CancelledError) return;
        failed = true;
        console.error('Failed to fetch sessions:', error);
      } finally {
        if (isCurrentList()) useSessionStore.getState().setLoadingSessions(false, failed ? 'initial' : null);
      }
    },
    [api, beginListRead, hostedDrafts, loadSession, restoreSession],
  );

  const fetchInitialSessions = useCallback((targetAgentId: string, preferredSessionId: string | null) => {
    // The selection belongs to this authorized Agent scope. Page one of the
    // directory may omit it, and neither that page nor transcript hydration
    // should choose the destination of a send made immediately after refresh.
    if (restoreSession && preferredSessionId && !currentSessionIdRef.current
      && !sessionCreationPromiseRef.current && localDraftAgentRef.current !== targetAgentId) {
      agentIdRef.current = targetAgentId;
      void loadSession(preferredSessionId);
    }
    const ready = fetchSessions(targetAgentId, preferredSessionId);
    if (restoreSession && !currentSessionIdRef.current && localDraftAgentRef.current !== targetAgentId) {
      const initial = { targetAgentId, ready, cancelled: false };
      initialDirectoryRef.current = initial;
      void ready.finally(() => {
        if (initialDirectoryRef.current === initial) initialDirectoryRef.current = null;
      });
    }
    return ready;
  }, [fetchSessions, loadSession, restoreSession]);

  const selectSession = useCallback((...args: Parameters<typeof loadSession>) => {
    if (initialDirectoryRef.current) initialDirectoryRef.current.cancelled = true;
    return loadSession(...args);
  }, [loadSession]);

  const loadMoreSessions = useCallback(async () => {
    const store = useSessionStore.getState();
    if (store.isLoadingSessions || !store.hasMoreSessions) {
      return;
    }
    const nextPage = resolveNextSessionsPage({
      total: store.sessionsTotal,
      pageSize: store.sessionsPageSize || SESSION_LIST_PAGE_SIZE,
      loadedPages: store.loadedPages,
    });
    if (!nextPage) {
      return;
    }
    const pageSize = store.sessionsPageSize || SESSION_LIST_PAGE_SIZE;
    const targetAgentId = store.sessionsAgentId || agentIdRef.current || 'default-agent';
    const isCurrentList = beginListRead(targetAgentId);
    let failed = false;
    try {
      const data = await api.listSessions(targetAgentId, {
        page: nextPage,
        pageSize,
      });
      // Pagination can finish after navigation, just like the first page.
      // Keep the former Agent's rows and pagination out of the selected list.
      if (!isCurrentList()) return;
      useSessionStore.getState().upsertSessions((data.Sessions || []) as Session[], {
        agentId: targetAgentId,
        total: Number(data.Total ?? store.sessionsTotal),
        page: Number(data.Page ?? nextPage),
        pageSize: Number(data.PageSize ?? pageSize),
      });
    } catch (error) {
      if (error instanceof CancelledError) return;
      failed = true;
      console.error('Failed to load more sessions:', error);
    } finally {
      if (isCurrentList()) useSessionStore.getState().setLoadingSessions(false, failed ? 'more' : null);
    }
  }, [api, beginListRead]);

  const retrySessionList = useCallback(async () => {
    const { isLoadingSessions, sessionListError } = useSessionStore.getState();
    if (isLoadingSessions || !sessionListError) return;
    if (sessionListError === 'more') return loadMoreSessions();
    await fetchSessions(agentIdRef.current, null, true);
  }, [fetchSessions, loadMoreSessions]);

  useEffect(() => {
    loadSessionRef.current = loadSession;
  }, [loadSession]);

  useEffect(() => {
    fetchSessionsRef.current = fetchSessions;
  }, [fetchSessions]);

  const adoptCreatedSession = useCallback((newId: string, preserveMessages = false) => {
    // A late hosted creation belongs to its original draft. Keep it in
    // the directory, but leave the user's newer selection and history alone.
    const selected = currentSessionIdRef.current;
    const background = hostedDrafts && selected && selected !== newId;
    if (!selected || background) hostedDrafts?.bind(agentIdRef.current, newId);
    if (background) pendingCreatedSessionAgentsRef.current.set(newId, agentIdRef.current);
    else localDraftAgentRef.current = null;
    // Responses can announce the existing session on every turn. That is an
    // acknowledgement, not navigation: keep its fixed snapshot and in-flight
    // older page so another turn cannot strand the remaining history.
    if (background || (preserveMessages && selected === newId)) {
      useSessionStore.getState().upsertSessions([
        { SessionId: newId, UpdatedAt: new Date().toISOString() } as unknown as Session,
      ]);
      return;
    }
    loadSessionGenerationRef.current += 1;
    kernelStatusAbortRef.current?.abort();
    runSubscriptionAbortRef.current?.abort();
    pendingCreatedSessionAgentsRef.current.set(newId, agentIdRef.current);
    useSessionStore
      .getState()
      .upsertSessions([{ SessionId: newId, UpdatedAt: new Date().toISOString() } as unknown as Session]);
    currentSessionIdRef.current = newId;
    useSessionStore.getState().setCurrentSessionId(newId);
    if (!preserveMessages) {
      useMessageStore.getState().setMessages([]);
      useStreamingStore.getState().setCurrentRunId('');
      useStreamingStore.getState().clearActivity();
    }
    useSessionStore.getState().clearSessionMessageHistory(newId);
    useCheckpointStore.getState().setSessionCheckpoints(newId, []);
    useCheckpointStore.getState().setSessionToolReceipts(newId, []);
    if (isMobile) {
      useUIStore.getState().setMobileSidebarOpen(false);
      useUIStore.getState().setMobileActionsOpen(false);
    }
  }, [hostedDrafts, isMobile]);

  const startNewConversation = useCallback(() => {
    if (initialDirectoryRef.current) initialDirectoryRef.current.cancelled = true;
    writePersistedSessionId(agentIdRef.current, null);
    localDraftAgentRef.current = agentIdRef.current;
    loadSessionGenerationRef.current += 1;
    kernelStatusAbortRef.current?.abort();
    runSubscriptionAbortRef.current?.abort();
    // Navigation creates a local draft; it must not disconnect an execution
    // that belongs to the previous conversation. The broker/engine keeps that
    // run alive offscreen and its terminal state is reconciled on return.
    currentSessionIdRef.current = null;
    useSessionStore.getState().setCurrentSessionId(null);
    useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().setCurrentRunId('');
    useStreamingStore.getState().clearActivity();
    if (isMobile) useUIStore.getState().setMobileSidebarOpen(false);
  }, [isMobile]);

  const createNewSession = useCallback(async () => {
    if (hostedDrafts && (sessionCreationPromiseRef.current || useStreamingStore.getState().isSessionStreaming(null))) {
      useUIStore.getState().pushToast('正在创建会话，请稍后再新建。');
      return;
    }
    if (sessionCreationPromiseRef.current) {
      await sessionCreationPromiseRef.current;
      return;
    }
    if (initialDirectoryRef.current) initialDirectoryRef.current.cancelled = true;
    writePersistedSessionId(agentId, null);
    // Invalidate an older session hydrate immediately. A fast user can type
    // and send while CreateSession is in flight; submitDraft waits on this
    // exact promise instead of starting a second session or using the prior one.
    loadSessionGenerationRef.current += 1;
    kernelStatusAbortRef.current?.abort();
    runSubscriptionAbortRef.current?.abort();
    currentSessionIdRef.current = null;
    useSessionStore.getState().setCurrentSessionId(null);
    useMessageStore.getState().setMessages([]);
    const creation = api.createSession(agentId)
      .then((session) => {
        const newId = session.SessionId || null;
        if (newId && useBootstrapStore.getState().agentId === agentId) {
          const preserveMessages = useMessageStore.getState().messages.some((message) => (
            message.eventType === 'optimistic_user_message'
            || message.eventType === 'optimistic_assistant_placeholder'
          ));
          adoptCreatedSession(newId, preserveMessages);
        }
        return newId;
      })
      .catch((error) => {
        if (!(error instanceof CancelledError)) {
          console.error('Failed to create session:', error);
        }
        return null;
      });
    sessionCreationPromiseRef.current = creation;
    try {
      await creation;
    } finally {
      if (sessionCreationPromiseRef.current === creation) {
        sessionCreationPromiseRef.current = null;
      }
    }
  }, [adoptCreatedSession, agentId, api, hostedDrafts]);

  const waitForPendingSessionCreation = useCallback(async () => {
    const pending = sessionCreationPromiseRef.current;
    if (pending && !currentSessionIdRef.current) return await pending;
    const initial = initialDirectoryRef.current;
    if (!currentSessionIdRef.current && initial && !initial.cancelled) {
      // Submit clears the editor before this call. With no selected session,
      // an early hosted send belongs to a new conversation, never the first list row.
      if (hostedDrafts) {
        localDraftAgentRef.current = initial.targetAgentId;
        return null;
      }
      await initial.ready;
      if (initial.cancelled) throw new CancelledError();
    }
    return currentSessionIdRef.current;
  }, [hostedDrafts]);

  const renameSession = useCallback(async (sessionId: string, title: string) => {
    if (!api.renameSession) throw new Error('当前连接不支持修改会话名称');
    const renamed = await api.renameSession(agentId, sessionId, title);
    if (useBootstrapStore.getState().agentId !== agentId) return;
    const store = useSessionStore.getState();
    const current = store.sessions.find(session => session.SessionId === sessionId);
    if (current) {
      // Only replace title fields. The response may contain older run state.
      store.upsertSessions([{ ...current, Title: renamed.Title, TitleSource: renamed.TitleSource }]);
    }
  }, [agentId, api]);

  const deleteSession = useCallback(
    async (sessionId: string) => {
      try {
        const result = await api.deleteSession(sessionId);
        if (useBootstrapStore.getState().agentId !== agentId) return result.Deleted !== false;
        if (result.Deleted === false) {
          useUIStore.getState().pushToast(
            '会话暂未删除，云端运行时仍在同步，请稍后重试。',
            'error',
          );
          void fetchSessions(agentId, currentSessionIdRef.current ?? undefined);
          return false;
        }
        useSessionStore.getState().removeSession(sessionId);
        useSessionStore.getState().clearSessionMessageHistory(sessionId);
        sessionTranscriptCacheRef.current.delete(sessionId);
        fallbackHistoryBySessionRef.current.delete(sessionId);
        historyProfileBySessionRef.current.delete(sessionId);
        eventHistoryBySessionRef.current.delete(sessionId);
        canonicalRunIdsBySessionRef.current.delete(sessionId);
        persistedTranscriptBySessionRef.current.delete(sessionId);
        recoveredInputBySessionRef.current.delete(sessionId);
        visitedItemsRef.current.delete(sessionId);
        pendingCreatedSessionAgentsRef.current.delete(sessionId);
        if (currentSessionIdRef.current === sessionId) {
          writePersistedSessionId(agentId, null);
          loadSessionGenerationRef.current += 1;
          kernelStatusAbortRef.current?.abort();
          runSubscriptionAbortRef.current?.abort();
          disconnectRun?.();
          currentSessionIdRef.current = null;
          useMessageStore.getState().setMessages([]);
          useCheckpointStore.getState().clearSessionCheckpoints(sessionId);
          useSessionStore.getState().setCurrentSessionId(null);
          useStreamingStore.getState().setCurrentRunId('');
          useStreamingStore.getState().clearActivity();
          void fetchSessions(agentId);
        }
        return true;
      } catch (error) {
        if (error instanceof CancelledError) return false;
        console.error('Failed to delete session', error);
        useUIStore.getState().pushToast('删除会话失败，请稍后重试。', 'error');
        return false;
      }
    },
    [agentId, api, disconnectRun, fetchSessions],
  );

  const prefetchOlderSessionMessages = useCallback((sessionId: string) => {
    const history = useSessionStore.getState().messageHistory[sessionId];
    const projection = eventHistoryBySessionRef.current.get(sessionId)?.itemProjection;
    const cursor = prefetchHistoryCursor(history);
    if (currentSessionIdRef.current !== sessionId || !history || cursor === null
      || remoteHistoryRef.current?.generation === loadSessionGenerationRef.current
      || history.isLoadingInitial || history.isLoadingOlder
      || (history.historyView === 'items-v1' && !projection)) return;
    const generation = loadSessionGenerationRef.current;
    const outstanding = olderPrefetchRef.current;
    if (outstanding?.sessionId === sessionId && outstanding.generation === generation
      && outstanding.cursor === cursor && outstanding.projection === projection) return;
    outstanding?.controller.abort();
    const controller = new AbortController();
    const options = olderMessageOptions(history, controller.signal);
    const profile = historyProfileBySessionRef.current.get(sessionId) || 'flat-v1';
    const read = (pageOptions: ListSessionMessagesOptions) => {
      controller.signal.throwIfAborted();
      return api.listSessionMessages(sessionId, pageOptions);
    };
    const result = read(options).then(async page => {
      const batch = projection && options.itemCursor
        ? await readOlderItemBatch(api, sessionId, options, projection, profile, read, page) : null;
      return { page: batch?.page ?? page, batch };
    }).catch(() => null);
    olderPrefetchRef.current = { sessionId, generation, cursor, projection, controller, result };
  }, [api]);

  const loadOlderSessionMessages = useCallback(async (sessionId: string, signal?: AbortSignal) => {
    signal?.throwIfAborted();
    // First paint precedes the remote projection. An early click must not
    // compare an older page with an absent or previous-generation boundary.
    const hydration = remoteHistoryRef.current;
    if (hydration?.generation === loadSessionGenerationRef.current) {
      try { await hydration.ready; } catch { return; } // initial load owns the error
      signal?.throwIfAborted();
      if (hydration.generation !== loadSessionGenerationRef.current || currentSessionIdRef.current !== sessionId) return;
    }
    const historyState = useSessionStore.getState().messageHistory[sessionId];
    const cachedEvents = eventHistoryBySessionRef.current.get(sessionId);
    const canLoadOlderMessages = Boolean(historyState?.hasMore && (historyState.nextCursor !== null || historyState.nextItemCursor));
    const canLoadOlderEvents = Boolean(
      cachedEvents && cachedEvents.loadedCount < cachedEvents.total,
    );
    if (!historyState || historyState.isLoadingOlder || (!canLoadOlderMessages && !canLoadOlderEvents)) {
      return;
    }
    const generation = loadSessionGenerationRef.current;
    const visibleBaseline = persistedTranscriptBySessionRef.current.get(sessionId)
      || useMessageStore.getState().messages;
    const requestToken = Symbol(sessionId);
    olderMessageRequestRef.current.set(sessionId, requestToken);
    const isCurrent = () => currentSessionIdRef.current === sessionId
      && loadSessionGenerationRef.current === generation
      && olderMessageRequestRef.current.get(sessionId) === requestToken
      && !signal?.aborted;
    const preparation = { isCurrent, signal, onPreparing: () => {
      useSessionStore.getState().setSessionMessageHistory(sessionId, {
        ...historyState, preparing: true, error: undefined, isLoadingOlder: true,
      });
    } };
    try {
      useSessionStore.getState().setSessionMessageHistoryLoading(sessionId, true);
      const options = olderMessageOptions(historyState, signal);
      const read = (pageOptions: ListSessionMessagesOptions) =>
        readPreparedHistory(() => api.listSessionMessages(sessionId, pageOptions), preparation);
      const readMessages = async () => {
        const pending = olderPrefetchRef.current;
        if (!signal && pending?.sessionId === sessionId && pending.generation === generation
          && pending.cursor === (options.itemCursor ?? options.beforeSeqId)
          && pending.projection === cachedEvents?.itemProjection) {
          const prefetched = await pending.result;
          if (olderPrefetchRef.current === pending) olderPrefetchRef.current = null;
          if (prefetched) return prefetched;
        }
        return { page: await read(options), batch: null };
      };
      const [messageResult, eventResult] = await Promise.allSettled([
        canLoadOlderMessages ? readMessages() : Promise.resolve(null),
        canLoadOlderEvents && cachedEvents
          ? readPreparedHistory(() => api.listSessionEvents(sessionId, {
              signal,
              offset: cachedEvents.loadedCount,
              limit: SESSION_EVENTS_PAGE_SIZE,
              cursorSource: cachedEvents.cursorSource,
              historyEpoch: cachedEvents.historyEpoch,
              snapshotSeqId: cachedEvents.snapshotSeqId,
            }), preparation)
          : Promise.resolve(null),
      ]);
      signal?.throwIfAborted();
      if (
        currentSessionIdRef.current !== sessionId
        || loadSessionGenerationRef.current !== generation
        || olderMessageRequestRef.current.get(sessionId) !== requestToken
      ) {
        return;
      }
      // A transient failure of supplemental canonical detail must not discard
      // a successfully authorized Messages page. Keep its detail offset for a
      // later explicit read. Authorization, source changes and cancellation
      // still fail the operation before either result is applied.
      const detailUnavailable = eventResult.status === 'rejected'
        && eventResult.reason instanceof ApiError
        && [429, 502, 503, 504].includes(eventResult.reason.code);
      if (eventResult.status === 'rejected' && !detailUnavailable) throw eventResult.reason;
      if (messageResult.status === 'rejected') throw messageResult.reason;
      let messagePage = messageResult.value?.page ?? null;
      const eventPage = eventResult.status === 'fulfilled' ? eventResult.value : null;
      let detailWarning = detailUnavailable
        ? '消息正文已加载，部分事件详情暂时读取失败，请重试加载更早记录。'
        : undefined;
      if (messagePage && !compatibleHistorySource({
        CursorSource: historyState.cursorSource,
        HistoryEpoch: historyState.historyEpoch,
        SnapshotSeqId: historyState.snapshotSeqId,
        CursorCompatibleWithRuntime: historyState.cursorCompatibleWithRuntime,
      }, messagePage)) throw reloadRequiredError();
      if (eventPage && cachedEvents && !compatibleHistorySource(eventCacheSource(cachedEvents), eventPage)) {
        throw reloadRequiredError();
      }
      if (detailWarning) historyReadFailureRef.current = { generation, message: detailWarning };
      else if (eventPage) historyReadFailureRef.current = null;
      if (historyState.historyView && messagePage?.HistoryView !== historyState.historyView) {
        throw reloadRequiredError();
      }
      let itemTranscript: { messages: Message[]; canonicalRunIds: string[] } | undefined;
      let nextItemCache: SessionEventHistoryCache | undefined;
      if (messagePage?.HistoryView === 'items-v1' || messagePage?.HistoryView === 'timeline-v1') {
        const previous = cachedEvents?.itemProjection;
        const profile = historyProfileBySessionRef.current.get(sessionId) || 'flat-v1';
        const batch = messageResult.value?.batch ?? (!signal && previous && options.itemCursor
          ? await readOlderItemBatch(api, sessionId, options, previous, profile, read, messagePage) : null);
        if (!isCurrent()) return;
        const itemPage = batch?.page ?? messagePage;
        messagePage = itemPage;
        const incoming = batch?.items ?? itemPageRecords(itemPage, sessionId, historyState.nextItemCursor);
        const boundary = previous?.firstSeq ?? historyState.nextCursor;
        if (!previous && (historyState.historyView || historyState.cursorSource !== 'runtime'
          || !historyState.historyEpoch || historyState.snapshotSeqId !== itemPage.SnapshotSeqId
          || boundary == null)) throw reloadRequiredError();
        if (incoming.length && boundary != null && incoming.at(-1)!.SeqId >= boundary) throw reloadRequiredError();
        // The old Messages projection covered whole newer invocations. Keep
        // that suffix when a pinned numeric continuation meets a giant run.
        const legacySuffix = previous ? cachedEvents?.legacySuffix : {
          messages: visibleBaseline, boundary: boundary!,
          canonicalRunIds: [...(canonicalRunIdsBySessionRef.current.get(sessionId) || [])],
        };
        const projection = batch?.projection ?? prependItemHistory(incoming, api, sessionId, itemPage, profile, previous);
        itemTranscript = projection;
        if (legacySuffix) {
          const suffix = legacySuffix.messages.filter(row => {
            const seq = row.historyOrder?.seq;
            return seq == null || seq >= legacySuffix.boundary
              || (itemPage.HasMore && projection.firstSeq != null && seq < projection.firstSeq);
          });
          const suffixIds = new Set(suffix.map(message => message.id));
          itemTranscript = { messages: orderTranscript([...projection.messages.filter(row => !suffixIds.has(row.id)), ...suffix]),
            canonicalRunIds: [...new Set([...projection.canonicalRunIds, ...legacySuffix.canonicalRunIds])] };
        }
        const visited = visitedItemsRef.current.get(sessionId);
        if (visited && visited.snapshot === itemPage.SnapshotSeqId && visited.epoch === itemPage.HistoryEpoch
          && visited.view === itemPage.HistoryView
          && visited.source === itemPage.CursorSource && previous?.firstSeq !== undefined && incoming.length) {
          const prefix = itemPage.HasMore ? pagesBefore(visited.pages, incoming[0].SeqId) : [];
          visited.continuation = { hasMore: itemPage.HasMore, nextItemCursor: itemPage.NextItemCursor, nextCursor: itemPage.NextCursor };
          visited.pages = [...prefix, incoming, ...visited.pages.filter(page => page[0]?.SeqId >= previous.firstSeq!)];
          if (prefix.length) itemTranscript = prependItemHistory(prefix.flat(), api, sessionId, itemPage, profile, projection);
          if (itemPage.HasMore) itemTranscript = { ...itemTranscript,
            messages: restoreEarlierTurns(itemTranscript.messages, visited.earlierTurns, incoming[0].InvocationId) };
          else visited.earlierTurns = [];
          if (visited.input) itemTranscript = { ...itemTranscript, messages: preserveRecoveredUserInput(itemTranscript.messages, visited.input) };
        }
        const records = incoming.filter(item => !item.ContentRef).map(item => item.Event);
        const count = (previous ? cachedEvents!.loadedCount : 0) + incoming.length;
        nextItemCache = { itemProjection: projection, legacySuffix, hasMore: itemPage.HasMore,
          events: [...records.filter(event => event.EventType === 'run_status' || eventHasTerminalRunStatus(event)),
            ...(cachedEvents?.events || [])],
          loadedCount: count, total: count, historyEpoch: itemPage.HistoryEpoch,
          snapshotSeqId: itemPage.SnapshotSeqId, cursorSource: itemPage.CursorSource };
        for (const event of records) ingestSessionEventRecord(event, sessionId);
        historyReadFailureRef.current = null;
        detailWarning = undefined;
      }
      const olderMessages = messagePage
        ? mapBackendMessages(messagePage.Messages) as Message[]
        : [];
      const olderIds = new Set(olderMessages.map((message) => message.id));
      const fallbackHistory = [
        ...olderMessages,
        ...(fallbackHistoryBySessionRef.current.get(sessionId) || [])
          .filter((message) => !olderIds.has(message.id)),
      ];
      rememberSessionCache(
        fallbackHistoryBySessionRef.current,
        sessionId,
        fallbackHistory,
        currentSessionIdRef.current,
      );

      let mergedEvents = cachedEvents?.events || [];
      let loadedEventCount = cachedEvents?.loadedCount || 0;
      let totalEventCount = cachedEvents?.total || 0;
      if (nextItemCache) {
        loadedEventCount = totalEventCount = nextItemCache.loadedCount;
      } else if (eventPage) {
        const olderEvents = (eventPage.Events || []) as SessionEventRecord[];
        mergedEvents = mergeSessionEventRecords(olderEvents, mergedEvents) as SessionEventRecord[];
        totalEventCount = Math.max(totalEventCount, Number(eventPage.Total ?? 0) || 0);
        loadedEventCount = olderEvents.length > 0
          ? Math.min(totalEventCount, loadedEventCount + olderEvents.length)
          : totalEventCount;
        rememberSessionCache(
          eventHistoryBySessionRef.current,
          sessionId,
          {
            events: mergedEvents,
            loadedCount: loadedEventCount,
            total: totalEventCount,
            cursorSource: eventPage.CursorSource ?? cachedEvents?.cursorSource,
            historyEpoch: eventPage.HistoryEpoch ?? cachedEvents?.historyEpoch,
            snapshotSeqId: eventPage.SnapshotSeqId ?? cachedEvents?.snapshotSeqId,
          },
          currentSessionIdRef.current,
        );
        for (const record of olderEvents) {
          ingestSessionEventRecord(record, sessionId);
        }
      }
      if (olderMessages.length && cachedEvents) {
        const interactionHistory = await hydrateVisibleInteractionHistory(api, sessionId, olderMessages, {
          Events: mergedEvents, CursorSource: cachedEvents.cursorSource,
          HistoryEpoch: cachedEvents.historyEpoch, SnapshotSeqId: cachedEvents.snapshotSeqId,
        }, isCurrent, signal);
        if (!isCurrent()) return;
        for (const record of interactionHistory.events) ingestSessionEventRecord(record, sessionId);
        if (interactionHistory.incomplete) {
          detailWarning = '部分交互历史尚未恢复完整，旧卡片保持只读。请加载较早消息后重试。';
          historyReadFailureRef.current = { generation, message: detailWarning };
        }
      }

      const rebuilt = itemTranscript ?? rebuildPersistedSessionHistory(fallbackHistory, mergedEvents, sessionId,
        historyProfileBySessionRef.current.get(sessionId) || 'flat-v1');
      const rebuiltMessages = preserveRecoveredUserInput(rebuilt.messages, recoveredInputBySessionRef.current.get(sessionId));
      if (nextItemCache) rememberSessionCache(eventHistoryBySessionRef.current, sessionId, nextItemCache, currentSessionIdRef.current);
      ingestLegacyApprovalHistory(rebuiltMessages, sessionId);
      rememberSessionCache(persistedTranscriptBySessionRef.current, sessionId, rebuiltMessages, currentSessionIdRef.current);
      const current = useMessageStore.getState().messages;
      // The filtered question may have arrived while this page was in
      // flight. It is persisted history and must not claim the live run.
      const baseline = preserveRecoveredUserInput(visibleBaseline, visitedItemsRef.current.get(sessionId)?.input);
      const mergedHistory = restoreResponsesTranscript(mergeHistoryWithLive(
        rebuiltMessages, baseline, current, Boolean(itemTranscript)), current, responsesStreamRef?.current?.(sessionId));
      rememberSessionCache(
        canonicalRunIdsBySessionRef.current,
        sessionId,
        new Set(rebuilt.canonicalRunIds),
        currentSessionIdRef.current,
      );
      useMessageStore.getState().setMessages(mergedHistory);
      rememberSessionCache(
        sessionTranscriptCacheRef.current,
        sessionId,
        mergedHistory,
        currentSessionIdRef.current,
        SESSION_TRANSCRIPT_CACHE_SIZE,
      );
      useSessionStore.getState().setSessionMessageHistory(sessionId, {
        nextCursor: messagePage ? messagePage.NextCursor : historyState.nextCursor,
        hasMore: Boolean(
          (messagePage ? messagePage.HasMore : false)
          || loadedEventCount < totalEventCount
        ),
        ...(messagePage ? historyPageMetadata(messagePage) : {}),
        ...(messagePage ? {
          dataSource: messagePage.DataSource ?? historyState.dataSource,
          degraded: messagePage.Degraded ?? historyState.degraded,
          cursorSource: messagePage.CursorSource ?? historyState.cursorSource,
          cursorCompatibleWithRuntime: messagePage.CursorCompatibleWithRuntime ?? historyState.cursorCompatibleWithRuntime,
          sessionContractVersion: messagePage.SessionContractVersion ?? historyState.sessionContractVersion,
          historyEpoch: messagePage.HistoryEpoch ?? historyState.historyEpoch,
          persistenceDegraded: messagePage.PersistenceDegraded ?? historyState.persistenceDegraded,
          snapshotSeqId: messagePage.SnapshotSeqId ?? historyState.snapshotSeqId,
        } : {}),
        preparing: false,
        error: detailWarning, retryOlderPage: Boolean(detailWarning),
      });
      // Item pages rebuild the transcript from Items and can have no Messages.
      // Only fetch ratings for newly visible replies, including a split turn.
      const visibleResponses = new Set(current.filter(row => row.role === 'model').map(row => row.responseId));
      void loadFeedbackForMessages(agentIdRef.current, sessionId,
        mergedHistory.filter(row => row.responseId && !visibleResponses.has(row.responseId)));
    } catch (error) {
      if (isHistoryReloadRequired(error)
        && currentSessionIdRef.current === sessionId
        && loadSessionGenerationRef.current === generation
        && olderMessageRequestRef.current.get(sessionId) === requestToken
        && !signal?.aborted) {
        // Invalidate every part of the old pagination contract before a single
        // fresh first-page read. loadSession does not recursively reload 409s.
        useSessionStore.getState().setSessionMessageHistory(sessionId, {
          nextCursor: null,
          nextItemCursor: null,
          historyView: undefined,
          hasMore: false,
          cursorSource: undefined,
          historyEpoch: undefined,
          historyEpochSource: undefined,
          snapshotSeqId: undefined,
          dataSource: undefined,
          degraded: undefined,
          cursorCompatibleWithRuntime: undefined,
          sessionContractVersion: undefined,
          persistenceDegraded: undefined,
          error: undefined,
        });
        await loadSession(sessionId, true, signal);
        return;
      }
      if (isCurrent() && !(error instanceof CancelledError)) {
        useSessionStore.getState().setSessionMessageHistory(sessionId, {
          ...historyState, preparing: false, retryOlderPage: true,
          error: error instanceof Error ? error.message : '历史加载失败，请重试',
        });
      }
      if (signal) throw error;
      if (!(error instanceof CancelledError)) {
        console.error('Failed to load older session messages:', error);
      }
    } finally {
      if (olderMessageRequestRef.current.get(sessionId) === requestToken) {
        olderMessageRequestRef.current.delete(sessionId);
        if (loadSessionGenerationRef.current === generation) {
          const current = useSessionStore.getState().messageHistory[sessionId];
          useSessionStore.getState().setSessionMessageHistory(sessionId, {
            ...current, nextCursor: current?.nextCursor ?? null,
            hasMore: current?.hasMore ?? false, preparing: false, isLoadingOlder: false,
          });
        } else {
          useSessionStore.getState().setSessionMessageHistoryLoading(sessionId, false);
        }
      }
    }
  }, [api, loadFeedbackForMessages, loadSession, responsesStreamRef]);

  const historySearchSnapshot = useCallback(() => {
    const sessionId = currentSessionIdRef.current || '';
    const history = useSessionStore.getState().messageHistory[sessionId];
    const events = eventHistoryBySessionRef.current.get(sessionId);
    return {
      owner: JSON.stringify([agentIdRef.current, sessionId, loadSessionGenerationRef.current]),
      messages: useMessageStore.getState().messages as Message[],
      hasMore: Boolean(history?.hasMore),
      loading: Boolean(historyHydrationGenerationRef.current === loadSessionGenerationRef.current
        || useSessionStore.getState().isLoadingSessions || history?.isLoadingInitial || history?.isLoadingOlder),
      checkpoint: `${history?.nextItemCursor ?? history?.nextCursor}:${events?.loadedCount}`,
      error: historyReadFailureRef.current?.generation === loadSessionGenerationRef.current
        ? historyReadFailureRef.current.message : undefined,
    };
  }, []);

  return {
    historySearchSnapshot,
    followAcceptedInteraction,
    fetchSessions,
    fetchInitialSessions,
    retrySessionList,
    loadMoreSessions,
    loadSession: selectSession,
    recoverSessionRun,
    bindCachedUserInput,
    loadOlderSessionMessages,
    prefetchOlderSessionMessages,
    createNewSession,
    startNewConversation,
    adoptCreatedSession,
    waitForPendingSessionCreation,
    deleteSession,
    renameSession,
    currentSessionIdRef,
    agentIdRef,
    runSubscriptionAbortRef,
    cancelRestoredRunRef,
  };
}
