import { HostedDrafts, hostedDraftKey } from './core/conversation/hosted-drafts.js';
import React, { Suspense, useCallback, useEffect, useRef, useState, useMemo } from 'react';
import { AgentAuthorizationBoundary, AgentAuthorizationLoading } from './components/AgentAuthorizationBoundary.js';
import { createScopedAgentBlockActions } from './core/conversation/scoped-cancel.js';
import { useMessageStore } from './stores/message.js';
import { useUIStore } from './stores/ui.js';
import { useBootstrapStore } from './stores/bootstrap.js';
import { useModelStore } from './stores/model.js';
import { usePermissionStore } from './stores/permission.js';
import { useStreamingStore } from './stores/streaming.js';
import { useSessionStore } from './stores/session.js';
import { useArtifactStore } from './stores/artifact.js';
import type { BootstrapStore } from './stores/bootstrap.js';
import type { SessionStore } from './stores/session.js';
import type { StreamingStore } from './stores/streaming.js';
import type { UIStore } from './stores/ui.js';
import type { ModelStore } from './stores/model.js';
import type { ArtifactStore } from './stores/artifact.js';

import { resolveComposerMaxHeight } from './utils/mobile-layout.js';
import {
  canAccessWorkspaceFiles,
  resolveWorkspacePanelPresentation,
} from './utils/workspace.js';
import { writePersistedSessionId } from './utils/session.js';
import { resolveNativeManagementLinkFromCapability } from './utils/native-platform.js';
import { isHostedChatEnabled } from './utils/capabilities.js';
import { normalizeThinkingMode } from './utils/model-options.js';
import { useResponsiveViewport } from './hooks/useResponsiveViewport';
import { useBootstrap } from './hooks/useBootstrap';
import { useRunAgent } from './hooks/useRunAgent';
import { useFeedback } from './hooks/useFeedback';
import { sharedInteractionStore } from './core/interaction/index.js';
import { useInteractions } from './hooks/useInteractions.js';
import { useSessionLifecycle } from './hooks/useSessionLifecycle';
import { ConnectedSidebar } from './components/chat/ConnectedSidebar';
import { ConnectedMessageList } from './components/chat/ConnectedMessageList';
import { ConnectedComposer } from './components/chat/ConnectedComposer';
import { ChatHeader } from './components/chat/ChatHeader';
import { NativeRuntimeLauncher } from './components/native/NativeRuntimeLauncher';
import { WorkspacePanelContainer } from './components/workspace/WorkspacePanelContainer';
import { ApiFacadeImpl } from './core/api/facade.js';
import type { UiCapabilities } from './types/capabilities.js';
import type { RuntimeExecutionMode } from './core/run/types.js';
import type { BootstrapWorkspaceFiles } from './types/bootstrap.js';
import type { RuntimeApiFormat } from './types/api.js';
import type { ThinkingMode } from './stores/model.js';
import { A2uiCatalogProvider } from './core/a2ui/provider.js';
import { defaultA2uiCatalogRegistry, type A2uiCatalogRegistry } from './core/a2ui/registry.js';
import {
  clampWorkspacePanelWidth,
  DESKTOP_SIDEBAR_WIDTH,
} from './utils/layout-constants.js';

const apiFacade = new ApiFacadeImpl();

const LazyArtifactsPanel = React.lazy(() =>
  import('./components/artifacts/ArtifactsPanel.js').then((m) => ({
    default: m.ArtifactsPanel,
  }))
);

const LazyNativeTerminalPanel = React.lazy(() =>
  import('./components/native/NativeTerminalPanel.js').then((module) => ({
    default: module.NativeTerminalPanel,
  })),
);

export type AgentWorkbenchFeatureFlags = Record<string, boolean>;
export type AgentWorkbenchInitialSurface = 'chat' | 'tui' | 'workspace';

export type AgentWorkbenchProps = {
  /** Opaque cache scope from the authenticated host; changing it reloads the page. */
  authorizationScopeKey?: string;
  apiAdapter?: import('./core/api/types.js').ApiFacade;
  featureFlags?: AgentWorkbenchFeatureFlags;
  initialSurface?: AgentWorkbenchInitialSurface;
  routeShell?: React.ComponentType<{ children: React.ReactNode }>;
  a2uiCatalogRegistry?: A2uiCatalogRegistry;
};

export function AgentWorkbench(props: AgentWorkbenchProps = {}) {
  const api = props.apiAdapter || apiFacade;
  const [bootstrap, setBootstrap] = useState<{ api: typeof api; data: unknown } | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    void api.getAgentUiBootstrap(undefined, { signal: controller.signal }).then(data => {
      if (!controller.signal.aborted) setBootstrap({ api, data });
    }).catch(() => {
      // Preserve the existing bootstrap error/auth UI rather than guessing an
      // identity after an unsuccessful lookup. Its normal hook retries once.
      if (!controller.signal.aborted) setBootstrap({ api, data: undefined });
    });
    return () => controller.abort();
  }, [api]);
  if (!bootstrap || bootstrap.api !== api) return <AgentAuthorizationLoading />;
  const serverScope = (bootstrap.data as { AuthorizationScopeKey?: unknown } | undefined)?.AuthorizationScopeKey;
  const scope = props.authorizationScopeKey ?? (typeof serverScope === 'string' && serverScope ? serverScope : undefined);
  return <AgentAuthorizationBoundary authorizationScopeKey={scope}>
    <A2uiCatalogProvider registry={props.a2uiCatalogRegistry || defaultA2uiCatalogRegistry}>
      <AgentWorkbenchContent {...props} bootstrapData={bootstrap.data} />
    </A2uiCatalogProvider>
  </AgentAuthorizationBoundary>;
}

function AgentWorkbenchContent({ apiAdapter, initialSurface = 'chat', routeShell: RouteShell, bootstrapData }: AgentWorkbenchProps & { bootstrapData?: unknown }) {
  const api = apiAdapter || apiFacade;
  const agentId = useBootstrapStore((s: BootstrapStore) => s.agentId);
  const currentSessionId = useSessionStore((s: SessionStore) => s.currentSessionId);
  const [hostedDrafts] = useState(() => new HostedDrafts());
  const draftKey = hostedDraftKey(agentId, currentSessionId);
  const hasDraftFiles = useUIStore(s => s.attachments.length > 0);
  const isStreaming = useStreamingStore((s: StreamingStore) => s.isStreaming);
  const sidebarOpen = useUIStore((s: UIStore) => s.sidebarOpen);
  const mobileSidebarOpen = useUIStore((s: UIStore) => s.mobileSidebarOpen);
  const mobileActionsOpen = useUIStore((s: UIStore) => s.mobileActionsOpen);
  const agentName = useBootstrapStore((s: BootstrapStore) => s.agentName);
  const selectedModel = useModelStore((s: ModelStore) => s.selectedModel);
  const availableModels = useModelStore((s: ModelStore) => s.availableModels);
  const modelSource = useModelStore((s: ModelStore) => s.modelSource);
  const modelCatalogLoaded = useModelStore((s: ModelStore) => s.modelCatalogLoaded);
  const thinkingMode = useModelStore((s: ModelStore) => s.thinkingMode);
  const permissionMode = usePermissionStore((s) => s.permissionMode);
  const agentFramework = useBootstrapStore((s: BootstrapStore) => s.agentFramework);
  const workspaceFiles = useBootstrapStore((s: BootstrapStore) => s.workspaceFiles) as BootstrapWorkspaceFiles | null;
  const accessMode = useBootstrapStore((s: BootstrapStore) => s.accessMode);
  const bootstrapStatus = useBootstrapStore((s: BootstrapStore) => s.status);
  const bootstrapErrorMessage = useBootstrapStore((s: BootstrapStore) => s.errorMessage);
  const workspacePanelOpen = useUIStore((s: UIStore) => s.workspacePanelOpen);
  const workspacePanelWidth = useUIStore((s: UIStore) => s.workspacePanelWidth);
  const workspacePanelFullscreen = useUIStore((s: UIStore) => s.workspacePanelFullscreen);
  const apiFormats = useBootstrapStore((s: BootstrapStore) => s.apiFormats) as RuntimeApiFormat[];
  const uiCapabilities = useBootstrapStore((s: BootstrapStore) => s.capabilities) as UiCapabilities;
  const artifactVisible = useArtifactStore((s: ArtifactStore) => s.visible && Boolean(s.content));
  const [sidebarOverlayContainer, setSidebarOverlayContainer] = useState<HTMLDivElement | null>(null);
  const queuedDraftRef = useRef<Array<{
    text: string;
    attachments: File[];
    executionMode?: RuntimeExecutionMode;
  }>>([]);
  const responsesStreamRef = useRef<ReturnType<typeof useRunAgent>['getActiveResponsesStream'] | null>(null);
  const disconnectRunRef = useRef<(() => void) | null>(null);

  const { isMobile, viewportHeight } = useResponsiveViewport();
  const composerMaxHeight = resolveComposerMaxHeight({ isMobile, viewportHeight });

  const {
    fetchSessions,
    fetchInitialSessions,
    loadMoreSessions,
    retrySessionList,
    loadSession,
    recoverSessionRun,
    bindCachedUserInput,
    followAcceptedInteraction,
    loadOlderSessionMessages,
    prefetchOlderSessionMessages,
    createNewSession,
    adoptCreatedSession,
    waitForPendingSessionCreation,
    deleteSession,
    renameSession,
    currentSessionIdRef,
    agentIdRef,
    runSubscriptionAbortRef,
    cancelRestoredRunRef,
  } = useSessionLifecycle({
    hostedDrafts,
    agentId,
    currentSessionId,
    isMobile,
    uiCapabilities,
    api,
    resetCompaction: () => {},
    disconnectRun: () => disconnectRunRef.current?.(),
    responsesStreamRef,
  });

  const refreshSettledRun = useCallback(
    (sessionId: string | null) => {
      if (!sessionId) {
        return;
      }
      const refresh = () => {
        // Refresh directory metadata without discarding this session's fixed
        // history cursor. The live run already owns its new transcript rows.
        void fetchSessions(agentIdRef.current, sessionId);
      };
      queueMicrotask(refresh);
      window.setTimeout(refresh, 1800);
      window.setTimeout(refresh, 5000);
    },
    [agentIdRef, fetchSessions],
  );

  const selectedModelMetadata =
    availableModels.find((model) => model.id === selectedModel) || null;

  const {
    submitDraft,
    getActiveResponsesStream,
    stopGeneration,
    disconnectRun,
    resumeCheckpoint,
    submitAguiAction,
    respondToAguiApproval,
  } = useRunAgent({
    hostedDrafts,
    agentId,
    currentSessionId,
    agentFramework,
    apiFormats,
    selectedModel,
    selectedModelMetadata,
    thinkingMode,
    permissionMode,
    uiCapabilities,
    isMobile,
    api,
    currentSessionIdRef,
    agentIdRef,
    queuedDraftRef,
    onRunSettled: refreshSettledRun,
    onRunRecovered: recoverSessionRun,
    onUserInputBound: bindCachedUserInput,
    onSessionCreated: (sessionId) => adoptCreatedSession(sessionId, true),
    waitForPendingSessionCreation,
  });


  useEffect(() => {
    responsesStreamRef.current = getActiveResponsesStream;
    disconnectRunRef.current = disconnectRun;
  }, [disconnectRun, getActiveResponsesStream]);

  const agentBlockActions = useMemo(() => createScopedAgentBlockActions({
    api, agentId,
    getContext: () => ({
      sessionId: useSessionStore.getState().currentSessionId || '',
      supported: useBootstrapStore.getState().capabilities.scoped_cancel?.supported === true,
      items: useMessageStore.getState().messages.flatMap(message => message.agentBlock ? [message.agentBlock.item] : []),
    }),
  }), [api, agentId]);

  const handleCancelRemote = useCallback(async (submittedRunId?: string) => {
    const sessionId = currentSessionIdRef.current;
    const streamingState = useStreamingStore.getState();
    const invocationId = (typeof submittedRunId === 'string' && submittedRunId) || streamingState.getSessionActivity(sessionId)?.runId || streamingState.currentRunId || '';
    if (sessionId && invocationId) {
      try {
        await api.cancelRun(agentId, sessionId, invocationId);
        useStreamingStore.getState().stopSessionActivity(
          sessionId,
          '取消请求已发送，后台运行会停在最近 checkpoint。',
        );
      } catch (err) {
        console.warn('[App] cancelRun failed:', err);
        useStreamingStore.getState().updateActivity({
          sessionId,
          status: 'failed',
          phase: '取消请求失败',
          detail: err instanceof Error ? err.message : String(err),
          countEvent: false,
        });
      }
    }
    refreshSettledRun(sessionId);
  }, [api, agentId, currentSessionIdRef, refreshSettledRun]);


  const handleStopGeneration = useCallback(() => {
    const sessionId = currentSessionIdRef.current;
    if (sessionId && uiCapabilities.CancelSubmittedInteraction === true) {
      const runId = sharedInteractionStore.submittedRunId(sessionId);
      if (runId) {
        void handleCancelRemote(runId);
        return;
      }
    }
    if (cancelRestoredRunRef.current?.()) return;
    runSubscriptionAbortRef.current?.abort();
    useStreamingStore.getState().stopActivity();
    useStreamingStore.getState().stopSessionActivity(sessionId);
    stopGeneration();
  }, [currentSessionIdRef, runSubscriptionAbortRef, cancelRestoredRunRef, stopGeneration, uiCapabilities.CancelSubmittedInteraction, handleCancelRemote]);

  const { submitResponseFeedback, deleteResponseFeedback, respondToApproval } = useFeedback({
    agentId,
    currentSessionId,
    isStreaming,
    api,
    submitDraft,
  });
  // The 0.3.1 fallback callbacks are captured once inside useInteractions'
  // useState initializer; route them through refs so they always invoke the
  // latest engine/approval closures instead of the first render's.
  const respondToApprovalRef = useRef(respondToApproval);
  const respondToAguiApprovalRef = useRef(respondToAguiApproval);
  useEffect(() => {
    respondToApprovalRef.current = respondToApproval;
    respondToAguiApprovalRef.current = respondToAguiApproval;
  }, [respondToApproval, respondToAguiApproval]);


  const {
    pending: pendingInteractions,
    records: interactionRecords,
    respond: respondInteraction,
    localCatalog,
  } = useInteractions({
    agentId,
    getAgentId: () => agentIdRef.current,
    currentSessionId,
    api,
    interactionV1Enabled: Boolean(uiCapabilities.InteractionV1),
    reloadHistory: loadSession,
    onAcceptedInteraction: followAcceptedInteraction,
    legacyResponsesApproval: (approvalRequestId, approve, previousResponseId) => {
      return respondToApprovalRef.current({ approvalRequestId, approve, previousResponseId });
    },
    legacyAguiResume: (interruptId, status, payload) => {
      const engineAccepted = respondToAguiApprovalRef.current({
        interruptId,
        approve: status === 'resolved',
        status,
        payload,
      });
      void engineAccepted;
      return engineAccepted;
    },
  });

  useBootstrap({ fetchSessions: fetchInitialSessions }, undefined, api, bootstrapData);

  useEffect(() => {
    agentIdRef.current = agentId;
    if (currentSessionId) writePersistedSessionId(agentId, currentSessionId);
  }, [agentId, currentSessionId, agentIdRef]);

  useEffect(() => {
    if (!isMobile) {
      useUIStore.getState().setMobileSidebarOpen(false);
      useUIStore.getState().setMobileActionsOpen(false);
    } else {
      useUIStore.getState().setWorkspacePanelFullscreen(false);
    }
  }, [isMobile]);

  useEffect(() => {
    if (!workspacePanelOpen) {
      useUIStore.getState().setWorkspacePanelFullscreen(false);
    }
  }, [workspacePanelOpen]);

  useEffect(
    () => () => {
      runSubscriptionAbortRef.current?.abort();
    },
    [runSubscriptionAbortRef],
  );

  const hostedChatEnabled = isHostedChatEnabled(uiCapabilities);
  const thinkingEnabled = Boolean(uiCapabilities.Thinking);
  const workspaceEnabled = canAccessWorkspaceFiles({ workspaceFiles, accessMode });
  const workspacePanelPresentation = resolveWorkspacePanelPresentation({ isMobile });
  const nativeManagementLink = resolveNativeManagementLinkFromCapability({
    capability: uiCapabilities.NativeDashboard,
    agentFramework,
    accessMode,
    origin: window.location.origin,
  });
  const nativeLauncherMode = !hostedChatEnabled;
  const nativeRuntimeLabel =
    agentFramework === 'openclaw'
      ? 'OpenClaw'
      : agentFramework === 'hermes'
        ? 'Hermes'
        : '原生运行时';

  const selectedModelLabel = selectedModelMetadata?.display_name || selectedModel || '';
  const desktopSidebarVisible = !isMobile && sidebarOpen && hostedChatEnabled;
  const initialSurfaceAppliedRef = useRef(false);
  const [initialTuiPanelOpen, setInitialTuiPanelOpen] = useState(initialSurface === 'tui');
  const initialTuiOpen = initialTuiPanelOpen && Boolean(uiCapabilities.NativeTerminal?.Enabled);

  useEffect(() => {
    if (initialSurfaceAppliedRef.current) {
      return;
    }
    if (initialSurface !== 'workspace' || !workspaceEnabled) {
      return;
    }
    initialSurfaceAppliedRef.current = true;
    useUIStore.getState().setWorkspacePanelOpen(true);
    useUIStore.getState().setWorkspacePanelFullscreen(true);
  }, [initialSurface, workspaceEnabled]);

  const closeWorkspacePanel = () => {
    useUIStore.getState().setWorkspacePanelFullscreen(false);
    useUIStore.getState().setWorkspacePanelOpen(false);
  };

  if (bootstrapStatus !== 'ready') {
    const authRequired = bootstrapStatus === 'auth-required';
    const bootstrapContent = (
      <div className="ksadk-web">
        <div className="fixed inset-0 flex h-[var(--app-height)] min-h-[var(--app-height)] items-center justify-center bg-slate-50 px-6 font-sans text-slate-800 dark:bg-slate-950 dark:text-slate-100">
          <div className="w-full max-w-lg rounded-2xl border border-slate-200 bg-white p-8 text-center shadow-sm dark:border-slate-800 dark:bg-slate-900">
            <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-blue-50 text-xl text-blue-600 dark:bg-blue-950/50">
              {bootstrapStatus === 'loading' ? '…' : '↗'}
            </div>
            <h1 className="text-xl font-semibold">
              {bootstrapStatus === 'loading'
                ? '正在连接 Agent'
                : authRequired
                  ? '需要有效的访问链接'
                  : 'Agent 暂时无法连接'}
            </h1>
            {bootstrapStatus !== 'loading' ? (
              <>
                <p className="mt-3 text-sm leading-6 text-slate-500 dark:text-slate-400">
                  {bootstrapErrorMessage}
                  {authRequired
                    ? ' 请从 AgentEngine 控制台重新打开 Dashboard，或使用 agentengine dashboard open 获取临时链接。'
                    : ''}
                </p>
                <button
                  type="button"
                  className="mt-6 rounded-lg bg-blue-600 px-4 py-2 text-sm font-medium text-white transition hover:bg-blue-500"
                  onClick={() => window.location.reload()}
                >
                  重新加载
                </button>
              </>
            ) : null}
          </div>
        </div>
      </div>
    );
    return RouteShell ? <RouteShell>{bootstrapContent}</RouteShell> : bootstrapContent;
  }
  const handleWorkspacePanelResizeStart = (event: React.PointerEvent<HTMLDivElement>) => {
    if (workspacePanelFullscreen || isMobile) return;
    event.preventDefault();
    const startX = event.clientX;
    const startWidth = workspacePanelWidth;
    const sidebarWidth =
      hostedChatEnabled && desktopSidebarVisible ? DESKTOP_SIDEBAR_WIDTH : 0;
    const initialCursor = document.body.style.cursor;
    const initialUserSelect = document.body.style.userSelect;
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    const handlePointerMove = (moveEvent: PointerEvent) => {
      const nextWidth = startWidth + startX - moveEvent.clientX;
      useUIStore.getState().setWorkspacePanelWidth(
        clampWorkspacePanelWidth(nextWidth, window.innerWidth, sidebarWidth),
      );
    };
    const handlePointerEnd = () => {
      document.body.style.cursor = initialCursor;
      document.body.style.userSelect = initialUserSelect;
      window.removeEventListener('pointermove', handlePointerMove);
      window.removeEventListener('pointerup', handlePointerEnd);
      window.removeEventListener('pointercancel', handlePointerEnd);
    };
    window.addEventListener('pointermove', handlePointerMove);
    window.addEventListener('pointerup', handlePointerEnd);
    window.addEventListener('pointercancel', handlePointerEnd);
  };

  const content = (
    <div className="ksadk-web">
      <div className="fixed inset-0 flex h-[var(--app-height)] min-h-[var(--app-height)] overflow-hidden bg-white font-sans text-slate-800 dark:bg-slate-900 dark:text-slate-200">
      <ConnectedSidebar
        uiCapabilities={uiCapabilities}
        overlayContainer={sidebarOverlayContainer}
        createNewSession={createNewSession}
        deleteSession={deleteSession}
        renameSession={uiCapabilities.SessionRename ? renameSession : undefined}
        loadSession={loadSession}
        loadMoreSessions={loadMoreSessions}
        retrySessionList={retrySessionList}
      />

      <main className="relative flex min-w-0 flex-1 flex-col bg-white dark:bg-slate-900">
        <ChatHeader
          agentName={agentName}
          currentSessionId={currentSessionId}
          nativeLauncherMode={nativeLauncherMode}
          isMobile={isMobile}
          sidebarOpen={sidebarOpen}
          mobileSidebarOpen={mobileSidebarOpen}
          onToggleSidebar={() => {
            if (isMobile) {
              useUIStore.getState().toggleMobileSidebar();
            } else {
              useUIStore.getState().toggleSidebar();
            }
          }}
          availableModels={availableModels}
          selectedModel={selectedModel}
          onSelectModel={(modelId) => {
            useModelStore.getState().setSelectedModel(modelId);
            if (isMobile) {
              useUIStore.getState().setMobileActionsOpen(false);
            }
          }}
          selectedModelLabel={selectedModelLabel}
          modelCatalogLoaded={modelCatalogLoaded}
          modelSource={modelSource}
          thinkingEnabled={thinkingEnabled}
          thinkingMode={thinkingMode}
          onSelectThinkingMode={(mode) => useModelStore.getState().setThinkingMode(normalizeThinkingMode(mode) as ThinkingMode)}
          mobileActionsOpen={mobileActionsOpen}
          onMobileActionsOpenChange={(v) => useUIStore.getState().setMobileActionsOpen(v)}
          workspaceEnabled={workspaceEnabled}
          onOpenWorkspace={() => useUIStore.getState().setWorkspacePanelOpen(true)}
          nativeManagementLink={nativeManagementLink}
          nativeTerminal={uiCapabilities.NativeTerminal}
        />

        {nativeLauncherMode ? (
          <NativeRuntimeLauncher
            productLabel={nativeRuntimeLabel}
            nativeManagementLink={nativeManagementLink}
            nativeTerminal={uiCapabilities.NativeTerminal}
            workspaceEnabled={workspaceEnabled}
            onOpenWorkspace={() => useUIStore.getState().setWorkspacePanelOpen(true)}
          />
        ) : (
          <>
            <ConnectedMessageList
              agentName={agentName}
              isMobile={isMobile}
              onDeleteFeedback={deleteResponseFeedback}
              onSubmitFeedback={submitResponseFeedback}
              onRespondToApproval={respondToApproval}
              onRespondToAguiApproval={respondToAguiApproval}
              onSubmitAguiAction={submitAguiAction}
              onStopGeneration={handleStopGeneration}
              onCancelRemote={uiCapabilities.StopRun ? handleCancelRemote : undefined}
              agentBlockActions={uiCapabilities.scoped_cancel?.supported === true ? agentBlockActions : undefined}
              checkpointResumeEnabled={
                uiCapabilities.RunLifecycle.Enabled &&
                uiCapabilities.RunLifecycle.Checkpoints &&
                uiCapabilities.RunLifecycle.CheckpointResume
              }
              onResumeCheckpoint={resumeCheckpoint}
              onLoadOlderSessionMessages={loadOlderSessionMessages}
              onPrefetchOlderSessionMessages={prefetchOlderSessionMessages}
              onRetryHistory={loadSession}
              interactionRecords={interactionRecords}
            />
        <ConnectedComposer
          draftKey={draftKey}
          draftStore={hostedDrafts}
          headerSlot={!hasDraftFiles && hostedDrafts.needsFiles(draftKey) ? (
            <p role="status" className="text-xs leading-5 text-text-muted">
              本机文件无法恢复。请先核对发送记录，如需继续，请重新选择附件。
            </p>
          ) : undefined}
          onCompactContext={uiCapabilities.ContextCompaction && api.compactSession ? async () => {
            if (!currentSessionId || !api.compactSession) return;
            const result = await api.compactSession(agentId, currentSessionId);
            if (result.Status !== 'completed') throw new Error('运行时尚未确认压缩完成');
            await fetchSessions(agentId, currentSessionId);
          } : undefined}
          composerMaxHeight={composerMaxHeight}
          submitDraft={submitDraft}
          stopGeneration={handleStopGeneration}
          cancelRemote={uiCapabilities.StopRun ? handleCancelRemote : undefined}
          isMobile={isMobile}
          attachmentsEnabled={uiCapabilities.Attachments !== false}
          approvalEnabled={Boolean(uiCapabilities.Approval) && uiCapabilities.ApprovalPolicy?.RuntimeOverride !== false}
          approvalPolicy={uiCapabilities.ApprovalPolicy}
          executionPolicy={uiCapabilities.ExecutionPolicy}
          thinkingEnabled={thinkingEnabled}
          runtimeCapabilityMatrix={uiCapabilities.RuntimeCapabilityMatrix}
          pendingInteractions={pendingInteractions}
          onCheckInteraction={loadSession}
          mcpAuthorization={api.mcpAuthorization}
          onRespondInteraction={respondInteraction}
          localCatalog={localCatalog}
        />
          </>
        )}
      </main>

      <WorkspacePanelContainer
        agentId={agentId}
        capability={workspaceFiles!}
        workspacePanelOpen={workspacePanelOpen}
        workspacePanelWidth={workspacePanelWidth}
        workspacePanelFullscreen={workspacePanelFullscreen}
        isMobile={isMobile}
        workspaceEnabled={workspaceEnabled}
        workspaceFiles={workspaceFiles}
        workspacePanelPresentation={workspacePanelPresentation}
        closeWorkspacePanel={closeWorkspacePanel}
        handleWorkspacePanelResizeStart={handleWorkspacePanelResizeStart}
        api={api}
      />

      {artifactVisible && (
        <Suspense fallback={null}>
          <LazyArtifactsPanel />
        </Suspense>
      )}

      {initialTuiOpen ? (
        <Suspense fallback={null}>
          <LazyNativeTerminalPanel
            capability={uiCapabilities.NativeTerminal}
            open={true}
            sessionId={currentSessionId}
            onClose={() => setInitialTuiPanelOpen(false)}
          />
        </Suspense>
      ) : null}
      </div>
      {/* Keep portalled sidebar controls inside the embedded stylesheet scope. */}
      <div ref={setSidebarOverlayContainer} />
    </div>
  );

  return RouteShell ? <RouteShell>{content}</RouteShell> : content;
}

export default function App() {
  return <AgentWorkbench />;
}
