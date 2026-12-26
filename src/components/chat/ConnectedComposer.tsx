import { shouldUseAguiForTurn } from '../../core/run/attachment-route.js';
import React, { useEffect, useLayoutEffect, useMemo, useRef, useCallback, useState } from 'react';
import { useBootstrapStore } from '../../stores/bootstrap.js';
import { resolveHostedChatTransport } from '../../utils/capabilities.js';
import { useUIStore } from '../../stores/ui.js';
import { useStreamingStore } from '../../stores/streaming.js';
import { useModelStore } from '../../stores/model.js';
import { useSessionStore } from '../../stores/session.js';
import { ChatComposer } from './ChatComposer';
import { InteractionTray } from './InteractionTray';
import type { InteractionTrayProps } from './InteractionTray';
import type { Interaction } from '../../core/interaction/types.js';
import { mergeAttachmentFiles, extractClipboardFiles } from '../../utils/attachment.js';
import { buildComposerContextIndicator } from '../../utils/context.js';
import type { ModelStore } from '../../stores/model.js';
import type { SessionStore } from '../../stores/session.js';
import type { StreamingStore } from '../../stores/streaming.js';
import type { UIStore } from '../../stores/ui.js';
import type { ComposerContextIndicator } from './types';
import type { ApprovalPolicyCapability, ExecutionPolicyCapability } from '../../types/capabilities.js';
import type { RuntimeCapabilityMatrix } from '../../types/agent-control.js';
import type { RuntimeExecutionMode } from '../../core/run/types.js';
import type { RuntimeExecutionModeSupport } from './ExecutionModeMenu';
import { HostedDrafts } from '../../core/conversation/hosted-drafts.js';
import { DraftStore, type ConversationId } from '../../core/conversation/studio-controller.js';

export type ConnectedComposerProps = {
  /** Stable Studio conversation identity. Keeps drafts independent from the runtime session id. */
  draftKey?: ConversationId;
  /** Scope storage to the Studio owner. Dispose it when identity changes. */
  draftStore?: DraftStore;
  /** Optional host controls inside the composer's single surface. */
  headerSlot?: React.ReactNode;
  onCompactContext?: () => Promise<void>;
  composerMaxHeight: number;
  submitDraft: (
    text: string,
    attachments: File[],
    responsesInput?: unknown,
    previousResponseId?: string,
    executionMode?: RuntimeExecutionMode,
  ) => Promise<boolean | void>;
  stopGeneration: () => void;
  cancelRemote?: () => void;
  isMobile: boolean;
  attachmentsEnabled?: boolean;
  approvalEnabled?: boolean;
  approvalPolicy?: ApprovalPolicyCapability;
  executionPolicy?: ExecutionPolicyCapability | null;
  thinkingEnabled?: boolean;
  runtimeCapabilityMatrix?: RuntimeCapabilityMatrix;
  /** Pending interactions rendered in the tray above the composer. */
  pendingInteractions?: readonly Interaction[];
  onRespondInteraction?: InteractionTrayProps['onRespond'];
  onCheckInteraction?: (sessionId: string) => void;
  localCatalog?: unknown;
  mcpAuthorization?: import('../../core/mcp-authorization/types.js').McpAuthorizationRequest;
  className?: string;
};

export function ConnectedComposer({
  draftKey,
  draftStore,
  headerSlot,
  onCompactContext,
  composerMaxHeight,
  submitDraft,
  stopGeneration,
  cancelRemote,
  isMobile,
  attachmentsEnabled = true,
  approvalEnabled = false,
  approvalPolicy,
  executionPolicy,
  thinkingEnabled = false,
  runtimeCapabilityMatrix,
  pendingInteractions,
  onRespondInteraction,
  onCheckInteraction,
  localCatalog,
  mcpAuthorization,
  className,
}: ConnectedComposerProps) {
  const [activeInteractionIndex, setActiveInteractionIndex] = useState(0);
  const [selectedExecutionMode, setSelectedExecutionMode] = useState<RuntimeExecutionMode | undefined>();
  const input = useUIStore((s: UIStore) => s.input);
  const attachments = useUIStore((s: UIStore) => s.attachments);
  const currentSessionId = useSessionStore((s: SessionStore) => s.currentSessionId);
  const isStreaming = useStreamingStore((s: StreamingStore) => s.isSessionStreaming(currentSessionId || draftKey));
  // An unbound submission has no run to stop yet. Leave the editor usable,
  // but prevent a second Enter/click from clearing or queuing its draft.
  const unbound = !currentSessionId && draftStore instanceof HostedDrafts;
  const creating = useStreamingStore(s => unbound && s.isSessionStreaming(null));
  const queuedDrafts = useUIStore((s: UIStore) => s.queuedDrafts);
  const contextUsage = useSessionStore(s => s.sessions.find(item => item.SessionId === currentSessionId)?.ContextUsage);
  const availableModels = useModelStore((s: ModelStore) => s.availableModels);
  const selectedModel = useModelStore((s: ModelStore) => s.selectedModel);
  const setThinkingMode = useModelStore((s: ModelStore) => s.setThinkingMode);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const [localDrafts] = useState(() => new DraftStore());
  const drafts = draftStore || localDrafts;
  const hydratedDraftKeyRef = useRef<ConversationId | undefined>(undefined);

  useLayoutEffect(() => {
    if (!draftKey) return;
    const keyChanged = hydratedDraftKeyRef.current !== draftKey;
    hydratedDraftKeyRef.current = draftKey;
    const draft = drafts.get(draftKey);
    const currentInput = useUIStore.getState().input;
    // 同一会话的快照重建（drafts 身份变化）不得覆盖用户已输入的内容：
    // 只有真正切换会话（key 变化）或本地草稿为空时才水合。
    if (!keyChanged && currentInput.trim()) return;
    useUIStore.setState({ input: draft.text, attachments: draft.attachments });
    // Save synchronously so typing then switching in the same frame cannot
    // race a passive hydration effect or overwrite the next conversation.
    return useUIStore.subscribe((state, previous) => {
      if (state.input !== previous.input || state.attachments !== previous.attachments) {
        drafts.set(draftKey, state.input, state.attachments);
      }
    });
  }, [draftKey, drafts]);
  useEffect(() => {
    if (!draftKey || !draftStore) return;
    const syncExternalDraft = () => {
      // Keep divergent edits untouched until the host asks the user which
      // side to keep. A newer, non-conflicting revision can hydrate directly.
      if (drafts.getConflict(draftKey)) return;
      const latest = drafts.get(draftKey);
      const current = useUIStore.getState();
      const sameAttachments = latest.attachments.length === current.attachments.length
        && latest.attachments.every((file, index) => file === current.attachments[index]);
      if (latest.text !== current.input || !sameAttachments) {
        useUIStore.setState({ input: latest.text, attachments: latest.attachments });
      }
    };
    return drafts.subscribe(syncExternalDraft);
  }, [draftKey, draftStore, drafts]);
  const selectedModelMetadata = useMemo(
    () => availableModels.find((model) => model.id === selectedModel) || null,
    [availableModels, selectedModel],
  );
  const composerContextIndicator = useMemo<ComposerContextIndicator>(
    () =>
      buildComposerContextIndicator({
        selectedModel: selectedModelMetadata,
        contextUsage,
      }) as ComposerContextIndicator,
    [selectedModelMetadata, contextUsage],
  );
  const executionModeSupport = useMemo<RuntimeExecutionModeSupport>(() => ({
    plan: Boolean(runtimeCapabilityMatrix?.plan?.supported),
    goal: Boolean(runtimeCapabilityMatrix?.goal?.supported),
  }), [runtimeCapabilityMatrix]);
  const executionMode = selectedExecutionMode && executionModeSupport[selectedExecutionMode]
    ? selectedExecutionMode
    : undefined;

  const capabilities = useBootstrapStore(s => s.capabilities);
  const reason = attachments.length > 0 ? '本条消息含附件'
    : executionMode === 'plan' ? '已选择计划模式' : executionMode === 'goal' ? '已设定目标' : '';
  const transport = resolveHostedChatTransport(capabilities, {
    requireResumableRun: Boolean(capabilities.RunLifecycle?.Enabled && capabilities.RunLifecycle.Resume),
  });
  const showTransportNotice = reason && transport.Protocol === 'ag-ui'
    && !shouldUseAguiForTurn(transport, attachments, executionMode);

  const authorizationPending = Boolean(pendingInteractions?.some(item => item.extensions.mcpAuthorization));
  const handleSubmit = useCallback((draftText: string, draftAttachments: File[]) => {
    if (authorizationPending || (!draftText && draftAttachments.length === 0)) return;
    if (unbound && useStreamingStore.getState().isSessionStreaming(null)) return;
    useUIStore.getState().setInput('');
    useUIStore.getState().setAttachments([]);
    void submitDraft(draftText, draftAttachments, undefined, undefined, executionMode);
    if (executionMode === 'goal') {
      setSelectedExecutionMode(undefined);
    }
  }, [authorizationPending, executionMode, submitDraft, unbound]);

  useEffect(() => {
    if (!textareaRef.current) return;
    textareaRef.current.style.height = 'auto';
    textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, composerMaxHeight)}px`;
  }, [input, composerMaxHeight]);

  const handleInputChange = (event: React.ChangeEvent<HTMLTextAreaElement>) => {
    useUIStore.getState().setInput(event.target.value);
    event.target.style.height = 'auto';
    event.target.style.height = `${Math.min(event.target.scrollHeight, composerMaxHeight)}px`;
  };

  const appendAttachments = (incoming: File[]) => {
    if (!attachmentsEnabled || !incoming.length) return;
    useUIStore.getState().setAttachments((prev: File[]) => mergeAttachmentFiles(prev, incoming));
  };

  const handleComposerPaste = (event: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (!attachmentsEnabled) return;
    const pastedFiles = extractClipboardFiles(event);
    if (!pastedFiles.length) return;
    event.preventDefault();
    event.stopPropagation();
    appendAttachments(pastedFiles);
  };

  const trayInteractions = pendingInteractions || [];
  const trayIndex = Math.min(activeInteractionIndex, Math.max(trayInteractions.length - 1, 0));

  useEffect(() => {
    if (!thinkingEnabled) setThinkingMode('auto');
  }, [setThinkingMode, thinkingEnabled]);

  return (
    <div className="flex min-h-0 w-full flex-col justify-center">
      {trayInteractions.length > 0 && onRespondInteraction ? (
        <InteractionTray
          interactions={trayInteractions}
          activeIndex={trayIndex}
          onSelectIndex={setActiveInteractionIndex}
          onRespond={onRespondInteraction}
          onCheckStatus={onCheckInteraction}
          localCatalog={localCatalog}
          mcpAuthorization={mcpAuthorization}
        />
      ) : null}
      <ChatComposer
      submissionBlocked={authorizationPending || creating}
      headerSlot={showTransportNotice ? (
        <>
          {headerSlot}
          <p role="status" className="text-xs leading-5 text-text-muted">
            {reason}，将通过 RunAgent 发送。后续普通消息仍使用 AG-UI。
          </p>
        </>
      ) : headerSlot}
      onCompactContext={currentSessionId ? onCompactContext : undefined}
      attachments={attachments}
      composerContextIndicator={composerContextIndicator}
      composerMaxHeight={composerMaxHeight}
      fileInputRef={fileInputRef}
      input={input}
      isMobile={isMobile}
      isStreaming={isStreaming}
      attachmentsEnabled={attachmentsEnabled}
      approvalEnabled={approvalEnabled}
      approvalPolicy={approvalPolicy}
      executionPolicy={executionPolicy}
      thinkingEnabled={thinkingEnabled}
      executionMode={executionMode}
      executionModeSupport={executionModeSupport}
      queuedDrafts={queuedDrafts}
      onAppendAttachments={appendAttachments}
      onInputChange={handleInputChange}
      onSelectExecutionMode={setSelectedExecutionMode}
      onPaste={handleComposerPaste}
      onRemoveAttachment={(index) =>
        useUIStore.getState().setAttachments((prev: File[]) =>
          prev.filter((_, attachmentIndex) => attachmentIndex !== index),
        )
      }
      onStopGeneration={stopGeneration}
      onCancelRemote={cancelRemote}
      onSubmit={handleSubmit}
      textareaRef={textareaRef}
      className={className}
      />
    </div>
  );
}
