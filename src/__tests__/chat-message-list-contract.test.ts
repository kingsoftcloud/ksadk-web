import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '../..');

describe('chat message list contracts', () => {
  it('only auto-scrolls when the user is already near the bottom', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');

    expect(source).toContain('stickToBottomRef');
    expect(source).toContain('userDetachedFromBottomRef');
    expect(source).toContain('scroller.scrollTop < historyLoadDistance');
    expect(source).toContain('!needsInitialScrollRef.current');
    expect(source).toContain('scrolledUp &&');
    expect(source).toContain('const keepAttachedToBottom');
    expect(source).toContain('isStreamingRef.current && scrolledUp');
    expect(source).toContain('distanceFromBottom <= 12');
    expect(source).toContain('distanceFromBottom < 96');
    expect(source).not.toMatch(/scrollRef\.current\.scrollTop\s*=\s*scrollRef\.current\.scrollHeight/);
  });

  it('shows the jump control only when content remains below the viewport', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain('distanceFromBottom');
    expect(source).toContain('shouldShowScrollToBottom');
    expect(source).toContain('animate-bounce');
    expect(source).toContain('animationDelay');
    expect(source).toContain('data-scroll-indicator="streaming"');
    expect(source).toContain('data-scroll-indicator="idle"');
    expect(source).toContain('<ChevronDown');
    expect(source).not.toContain('scrollTop > 320');
  });

  it('returns to the live edge after the user sends a new turn', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');

    expect(source).toContain('previousLastMessageIdRef');
    expect(source).toContain("lastMessage?.role === 'user'");
    expect(source).toContain('scrollToBottom();');
  });

  it('keeps runtime diagnostics out of the conversation viewport', () => {
    const listSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');
    const composerSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatComposer.tsx'), 'utf8');

    expect(listSource).not.toContain('RunActivityBanner');
    expect(listSource).not.toContain('activity.eventCount');
    expect(listSource).not.toContain('估算 token');
    expect(composerSource).toContain('<ContextUsageIndicator');
  });

  it('uses the available conversation width for assistant content', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain('max-w-[60rem] px-2 sm:px-4');
    expect(source).not.toContain('group mx-auto mb-3 w-full max-w-3xl px-6');
  });

  it('bypasses the stickiness gate to pin to the bottom on initial session load', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');

    // Reset hook: switching sessions re-arms the initial-scroll intent and
    // restores stickiness defaults so the gate does not start in a "detached"
    // state carried over from the previous session.
    expect(source).toContain('needsInitialScrollRef');
    expect(source).toMatch(/needsInitialScrollRef\.current\s*=\s*true/);
    expect(source).toMatch(/\},\s*\[currentSessionId\]\);/);

    // Force branch bypasses the gate and pins to bottom. Virtualization
    // settles scrollHeight across frames; we rAF-loop until stable (3
    // consecutive unchanged checks) with a 2s timeout backstop.
    expect(source).toContain('needsInitialScrollRef.current) {');
    expect(source).toContain("el.dispatchEvent(new Event('scroll'))");
    expect(source).toContain('Keep the initial-pin intent');
    expect(source).toContain('requestAnimationFrame(pin)');
    expect(source).toMatch(/stableCount\s*>=\s*3/);
    expect(source).toMatch(/setTimeout\(finish,\s*2000\)/);

    // Stale-session guard: a pending rAF must not scroll a session we no
    // longer own (fast session switching).
    expect(source).toContain('sessionAtStart');
    expect(source).toContain('useSessionStore.getState().currentSessionId !== sessionAtStart');

    // Cleanup cancels the pending rAF so an unmounted/changed session does
    // not receive a deferred scroll.
    expect(source).toContain('cancelAnimationFrame(pendingRaf)');

    // The forbidden inline pattern stays forbidden (also asserted by the test
    // above); the force branch must use a local node reference instead.
    expect(source).not.toMatch(/scrollRef\.current\.scrollTop\s*=\s*scrollRef\.current\.scrollHeight/);
  });

  it('anchors the scroll position when loading older session events', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');

    // Preload trigger near the top of the transcript.
    expect(source).toContain('scroller.scrollTop < historyLoadDistance');
    expect(source).toContain('loadingOlderRef');
    const listSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');
    const anchorSource = readFileSync(resolve(repoRoot, 'src/components/chat/HistoryAnchoredRows.tsx'), 'utf8');
    expect(listSource).toContain('scroller.scrollTop + delta');
    expect(anchorSource).toContain('getSnapshotBeforeUpdate');
    expect(anchorSource).toContain('readingAnchorDelta(scroller, snapshot.anchors)');
  });

  it('preloads additional session pages before the sidebar reaches the bottom', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatSidebar.tsx'), 'utf8');

    expect(source).toContain('distanceFromBottom < 200');
    expect(source).toContain('onLoadMoreSessions()');
  });

  it('keeps each session selection control separate from pin and delete actions', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatSidebar.tsx'), 'utf8');

    // A role=button wrapper containing real action buttons creates an invalid
    // interactive nesting tree.  Browsers then route the delete click to the
    // session selector instead of the delete handler.
    expect(source).not.toContain('role="button"');
    expect(source).toContain('onClick={() => onSelectSession(session.SessionId)}');
    expect(source).toContain('onDeleteSession(session.SessionId, event)');
    expect(source).toContain('group-focus-within:opacity-100');
  });

  it('keeps hosted session activity as compact visual state instead of status copy', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatSidebar.tsx'), 'utf8');

    expect(source).toContain('aria-label="\u8fd0\u884c\u4e2d"');
    expect(source).toContain('aria-label="\u8fd0\u884c\u5931\u8d25"');
    expect(source).toContain('h-1.5 w-1.5');
    expect(source).toContain('border-t-transparent');
    expect(source).toContain('bg-primary/[0.035]');
    expect(source).not.toContain('bg-primary/8');
    expect(source).not.toContain('\u6b63\u5728\u8fd0\u884c');
    expect(source).not.toContain('completed');
  });

  it('keeps reasoning panels scrollable and lightweight', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain('group-open/details:rotate-180');
    expect(source).toContain('max-h-[min(46vh,28rem)]');
    expect(source).toContain('custom-scrollbar');
    expect(source).toContain('border-slate-200/80');
    expect(source).toContain('正在思考…');
    expect(source).toContain('leading-7');
    expect(source).toContain("message.eventType === 'optimistic_assistant_placeholder'");
    expect(source).toContain('aria-label="正在生成"');
    expect(source).toContain('waiting-generation-breathe');
    expect(source).not.toContain('正在连接…');
  });

  it('uses the same non-spinning shimmer for legacy reasoning rows', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain("className={cn('truncate', reasoningStreaming && 'waiting-thinking-text')}");
    expect(source).toContain("reasoningStreaming ? '正在思考…' : '思考过程'");
    const reasoningSection = source.slice(
      source.indexOf('{message.reasoning ? ('),
      source.indexOf('{message.tools', source.indexOf('{message.reasoning ? (')),
    );
    expect(reasoningSection).not.toContain('animate-spin');
  });

  it('remeasures virtual rows when expandable content changes height', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain('new ResizeObserver(measure)');
    expect(source).toContain('observer.observe(node)');
    expect(source).toContain('observer.disconnect()');
    expect(source).toContain('pendingHeightsRef');
  });

  it('virtualizes long message transcripts instead of mapping the full list directly', () => {
    const source = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(source).toContain('calculateVirtualMessageWindow');
    expect(source).toContain('window={virtualWindow}');
    const rows = readFileSync(resolve(repoRoot, 'src/components/chat/HistoryAnchoredRows.tsx'), 'utf8');
    expect(rows).toContain('window.visibleItems');
    expect(rows).toContain('const gap = layout.offsets[row.index] - layout.offsets[end]');
    expect(rows).toContain('const tail = window.totalHeight - layout.offsets[end]');
    expect(source).not.toContain('messages.map((message, index) =>');
  });

  it('keeps checkpoint resume outside message replay state', () => {
    const connectedSource = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');
    const listSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');
    const sessionEventsSource = readFileSync(resolve(repoRoot, 'src/utils/session-events.js'), 'utf8');

    expect(connectedSource).toContain('useCheckpointStore');
    expect(listSource).toContain('CheckpointPanel');
    expect(listSource).toContain('onResumeCheckpoint');
    expect(lifecycleSource).toContain('api.listSessionCheckpoints');
    expect(sessionEventsSource).not.toContain('run_checkpoint');
    expect(sessionEventsSource).not.toContain('run_resume');
  });

  it('renders all checkpoint resume entries instead of truncating the visible list', () => {
    const listSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(listSource).not.toContain('checkpoints.slice(0, 3)');
    expect(listSource).not.toContain('个可恢复点');
    expect(listSource).toContain('会话恢复区');
    expect(listSource).toContain('选择 LangGraph 状态快照，从对应图状态继续');
    expect(listSource).toContain('checkpoints.map((checkpoint, index)');
    expect(listSource).toContain('checkpointStageBadge(index, checkpoints.length)');
    expect(listSource).toContain('第 ${current}/${Math.max(1, total)} 阶段');
    expect(listSource).toContain('checkpointStepLabel');
    expect(listSource).toContain('恢复后阶段：{checkpoint.nextAction}');
    expect(listSource).toContain('custom-scrollbar');
  });

  it('labels the streaming stop button as runtime cancel when available', () => {
    const composerSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatComposer.tsx'), 'utf8');

    expect(composerSource).toContain('保留恢复点并结束本次执行');
    expect(composerSource).toContain("onCancelRemote ? '保留恢复点并结束本次执行' : '停止生成'");
    expect(composerSource).toContain('onCancelRemote();');
  });

  it('uses canonical event history as the transcript owner with projected messages as fallback', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');

    expect(lifecycleSource).toContain('loadOlderSessionMessages');
    expect(lifecycleSource).toContain('beforeSeqId: history.nextCursor');
    expect(lifecycleSource).toContain('SESSION_MESSAGES_PAGE_SIZE');
    // Canonical RuntimeEvent/v2 replay owns new-run transcripts. The latest
    // event page hydrates after the readable message projection, and older
    // event pages follow the same upward-scroll pagination as old messages.
    const listSessionEventsCalls = lifecycleSource
      .split('\n')
      .filter((line) => line.includes('api.listSessionEvents(sessionId'));
    // A third, filtered read restores the question when a raw item page
    // starts mid-reply; the older-page cursor still owns all transcript data.
    expect(listSessionEventsCalls).toHaveLength(3);
    expect(listSessionEventsCalls.filter(line => line.includes("eventTypes: ['user_message']"))).toHaveLength(1);
    expect(lifecycleSource).not.toContain('loadCompleteSessionEventHistory(');
    expect(lifecycleSource).toContain('offset: cachedEvents.loadedCount');
    expect(lifecycleSource).toContain('loadedEventCount < totalEventCount');
    expect(lifecycleSource).toContain('rebuildPersistedSessionHistory(');
    expect(lifecycleSource).toContain('SESSION_EVENTS_PAGE_SIZE = 64');
    expect(lifecycleSource).toContain('SESSION_TRANSCRIPT_CACHE_SIZE = 8');
    expect(lifecycleSource).toContain('if (!cachedHistory) {');
    expect(lifecycleSource).toContain('setSessionInitialMessageHistoryLoading(sessionId, false)');
    expect(lifecycleSource.indexOf('setMessages(fallbackHistory)')).toBeLessThan(
      lifecycleSource.indexOf('const eventPage = await api.listSessionEvents(sessionId'),
    );
    expect(lifecycleSource).toContain('canonicalRunIdsBySessionRef');
    expect(lifecycleSource).toContain("console.warn('[SessionLifecycle] checkpoint load failed:'");
    expect(lifecycleSource).toContain("console.warn('[SessionLifecycle] tool receipt load failed:'");
  });

  it('uses current bootstrap capabilities when loading restored sessions', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');

    expect(lifecycleSource).toContain('useBootstrapStore.getState().capabilities');
    expect(lifecycleSource).toContain('runtimeCapabilities.RunLifecycle.Enabled');
    expect(lifecycleSource).toContain('runtimeCapabilities.RunLifecycle.Checkpoints');
  });

  it('updates checkpoint panel while subscribing to a background run', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');
    const dispatcherSource = readFileSync(resolve(repoRoot, 'src/core/run/dispatcher.ts'), 'utf8');

    expect(lifecycleSource).toContain('dispatchRunEventToStores({');
    expect(dispatcherSource).toContain("event.event.EventType === 'run_checkpoint'");
    expect(dispatcherSource).toContain('upsertSessionCheckpoint(streamSessionId, event.event)');
    expect(lifecycleSource).toContain('setCurrentRunId(options.invocationId)');
    expect(lifecycleSource).toContain('正在同步任务进展');
  });

  it('marks background run activity terminal when subscription sees terminal status', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');

    expect(lifecycleSource).toContain('terminalActivityForRunEvent');
    expect(lifecycleSource).toContain('后台长任务已完成');
    expect(lifecycleSource).toContain('后台长任务已取消');
    expect(lifecycleSource).toContain('后台长任务失败');
    expect(lifecycleSource).toContain('status: terminalActivity.status');
  });

  it('does not let a stale detached subscription clear the active run', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');

    expect(lifecycleSource).toContain('const isCurrentSubscription = () =>');
    expect(lifecycleSource).toContain('runSubscriptionAbortRef.current === controller');
    expect(lifecycleSource).toContain('const ownedCurrentSubscription =');
    expect(lifecycleSource).toMatch(/if \(ownedCurrentSubscription && currentSessionIdRef\.current === options\.sessionId\s+&& responsesStreamRef/);
    expect(lifecycleSource).not.toContain('let mergedEvents: SessionEventRecord[]');
  });

  it('does not let stale session history overwrite the active transcript', () => {
    const appSource = readFileSync(resolve(repoRoot, 'src/App.tsx'), 'utf8');
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');
    const dispatcherSource = readFileSync(resolve(repoRoot, 'src/core/run/dispatcher.ts'), 'utf8');

    expect(appSource).not.toContain('void loadSession(sessionId);');
    // The lifecycle hook owns this imperative ref. Mirroring a stale React
    // render back into it can invalidate the in-flight restored-history load:
    // the header keeps the selected session while the transcript stays empty
    // until the user clicks the same session again.
    expect(appSource).not.toContain('currentSessionIdRef.current = currentSessionId;');
    expect(appSource).not.toContain('clearSessionMessageHistory(sessionId)');
    expect(lifecycleSource).toContain('const isStillCurrentSession = () => (');
    expect(lifecycleSource).toContain('loadSessionGenerationRef.current === generation');
    expect(lifecycleSource).toContain('if (!isStillCurrentSession()) {');
    expect(lifecycleSource).toContain('currentSessionIdRef.current === options.sessionId');
    expect(lifecycleSource).toContain('dispatchRunEventToStores({');
    expect(dispatcherSource).toContain('mergeRecoveredRunMessages');
  });

  it('keeps a newly-created session local until its first turn is durable', () => {
    const lifecycleSource = readFileSync(resolve(repoRoot, 'src/hooks/useSessionLifecycle.ts'), 'utf8');
    const createSessionSource = lifecycleSource.slice(
      lifecycleSource.indexOf('const createNewSession = useCallback'),
      lifecycleSource.indexOf('const deleteSession = useCallback'),
    );
    const adoptSessionSource = lifecycleSource.slice(
      lifecycleSource.indexOf('const adoptCreatedSession = useCallback'),
      lifecycleSource.indexOf('const createNewSession = useCallback'),
    );
    const runAgentSource = readFileSync(resolve(repoRoot, 'src/hooks/useRunAgent.ts'), 'utf8');

    expect(adoptSessionSource).toContain('upsertSessions');
    expect(createSessionSource).not.toContain('fetchSessions(');
    expect(createSessionSource).toContain('sessionCreationPromiseRef.current = creation');
    expect(lifecycleSource).toContain('if (sessionCreationPromiseRef.current) {');
    expect(runAgentSource).toContain('await waitForPendingSessionCreation?.();');
    expect(runAgentSource.indexOf('optimisticMessageId: appendOptimisticMessage')).toBeLessThan(
      runAgentSource.indexOf('await waitForPendingSessionCreation?.();'),
    );
  });

  it('keeps an initial transcript load distinct from an actually empty session', () => {
    const connectedSource = readFileSync(resolve(repoRoot, 'src/components/chat/ConnectedMessageList.tsx'), 'utf8');
    const listSource = readFileSync(resolve(repoRoot, 'src/components/chat/ChatMessageList.tsx'), 'utf8');

    expect(connectedSource).toContain('isLoadingSessions');
    expect(connectedSource).toContain('isLoadingInitialHistory');
    expect(listSource).toContain('InitialHistorySkeleton');
    expect(listSource).toContain('messages.length === 0 && isLoadingInitialHistory');
  });
});
