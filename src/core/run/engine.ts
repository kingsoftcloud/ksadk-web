import { checkHostedAttachmentHeader } from './attachment-header.js';
import { shouldUseAguiForTurn } from './attachment-route.js';
import type { InputContent } from '@ag-ui/core';
import type {
  RunControlState,
  RunEngine,
  RunStage,
  RunEvent,
  RunEngineConfig,
  RuntimeExecutionMode,
  RunSettlement,
  SubmitControlCommand,
} from './types.js';
import {
  executionPermissionMetadata,
  useExecutionPermissionStore,
} from '../../stores/execution-permission.js';
import { ContractMismatchError, decodeReceipt } from '../../types/agent-control.js';
import type { ApiFacade } from '../api/types.js';
import { MCP_AUTHORIZATION_CAPABILITY } from '../mcp-authorization/contract.js';
import { createRunReplay } from './replay.js';
import type { StreamAction } from '../stream/types.js';
import { createProtocol } from '../stream/index.js';
import { shouldStopReadingRunStream } from '../../utils/stream-control.js';
import { sessionEventRunStatus } from '../../utils/session-events.js';
import { isInputInterrupt, isNonPublicRunFrame } from '../../utils/run-state.js';
import { parseSseChunk, splitSseBuffer } from '../transport/sse-parser.js';
import { cancelReaderOnAbort } from '../transport/abort-reader.js';
import type { SessionEventRecord } from '../../types/session-events.js';
import { ApiError, CancelledError } from '../../api/errors.js';
import { buildModelOptionsFromThinkingMode, normalizeThinkingMode } from '../../utils/model-options.js';
import { resolveRunAgentApiFormat } from '../../utils/layout-constants.js';
import { isReplayableDshTransport } from '../../utils/capabilities.js';
import { useSessionStore } from '../../stores/session.js';
import { useStreamingStore } from '../../stores/streaming.js';
import { KernelRunEventTranslator, peekKernelReceipt } from '../stream/kernel-events.js';
import type { StreamProtocol } from '../stream/types.js';
import type { RuntimeApiFormat } from '../../types/api.js';
import { AguiRunClient } from './agui.js';
import { sharedInteractionStore } from '../interaction/index.js';
import {
  ConversationClientError,
  buildConversationInput,
  preflightConversationInput,
  surfacePermitsInput,
  RuntimeConversationIngress,
  projectConversationItems,
} from '../conversation/index.js';
import type {
  ConversationInput,
  ConversationInputPart,
  ConversationSurfaceBootstrap,
  ConversationStreamResult,
} from '../conversation/types.js';

export type ActiveResponsesStream = {
  runId: string;
  messageId: string;
  message?: import('../../components/chat/types.js').Message;
  replay?: ConversationStreamResult;
};

type StreamConsumeResult = { terminalStatus?: string; awaitingInput?: boolean; outcomeUnknown?: boolean };

const TERMINAL_RUN_STATUSES = new Set(['completed', 'failed', 'error', 'cancelled', 'canceled', 'aborted', 'interrupted', 'resume_failed']);
const RUN_RECONNECT_DELAYS_MS = [0, 500, 1000, 2000, 4000, 8000];

function waitForRunReconnect(delay: number, signal: AbortSignal): Promise<void> {
  if (!delay || signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    const timer = setTimeout(finish, delay);
    signal.addEventListener('abort', finish, { once: true });
  });
}

function waitWhileOffline(signal: AbortSignal): Promise<void> {
  if (typeof window === 'undefined' || window.navigator.onLine !== false || signal.aborted) return Promise.resolve();
  const browser = window;
  return new Promise((resolve) => {
    const finish = () => {
      browser.removeEventListener('online', finish);
      signal.removeEventListener('abort', finish);
      resolve();
    };
    browser.addEventListener('online', finish, { once: true });
    signal.addEventListener('abort', finish, { once: true });
  });
}

function terminalStatusFromSessionEvent(event: SessionEventRecord): string | null {
  const frame = (event.Content as { runtime_event?: { parent_scope_id?: string } } | undefined)?.runtime_event;
  if (frame?.parent_scope_id) return null;
  const rawStatus = sessionEventRunStatus(event);
  return TERMINAL_RUN_STATUSES.has(rawStatus) ? rawStatus : null;
}

function activityForTransportEvent(eventName: string, data: unknown): { phase: string; status?: 'running' | 'waiting' | 'completed' | 'failed'; detail?: string } | null {
  const eventType = String((data as Record<string, unknown> | null)?.type || eventName || '').trim();
  if (eventType === 'response.created') {
    return { phase: '运行已创建', status: 'running' };
  }
  if (eventType === 'response.in_progress') {
    return { phase: '等待运行时输出', status: 'waiting' };
  }
  if (eventType === 'response.output_item.added') {
    const item = (data as { item?: { type?: string; name?: string } } | null)?.item;
    if (item?.type === 'function_call') {
      return { phase: `调用工具 ${item.name || 'tool'}`, status: 'running' };
    }
    if (String(item?.type || '').includes('reasoning')) {
      return { phase: '生成思考过程', status: 'running' };
    }
    return { phase: '生成回复内容', status: 'running' };
  }
  if (eventType.includes('reasoning')) {
    return { phase: '生成思考过程', status: 'running' };
  }
  if (eventType.includes('function_call') || eventType === 'response.tool_call') {
    return { phase: '调用工具', status: 'running' };
  }
  if (eventType.includes('tool_result')) {
    return { phase: '收到工具结果', status: 'running' };
  }
  if (eventType.includes('output_text') || eventType.includes('content_part')) {
    return { phase: '生成回复内容', status: 'running' };
  }
  // The caller emits one final activity after validating the response
  // identity and projecting every pending approval in the closing snapshot.
  return null;
}

function createInvocationId(): string {
  const cryptoApi = globalThis.crypto;
  if (cryptoApi && typeof cryptoApi.randomUUID === 'function') {
    return `run_${cryptoApi.randomUUID()}`;
  }
  return `run_${Date.now()}_${Math.random().toString(16).slice(2)}`;
}

const VALID_TRANSITIONS: Record<RunStage, RunStage[]> = {
  idle: ['creating-session', 'uploading-files', 'connecting', 'error'],
  'creating-session': ['uploading-files', 'connecting', 'stopping', 'error', 'idle'],
  'uploading-files': ['connecting', 'stopping', 'error', 'idle'],
  connecting: ['uploading-files', 'streaming', 'recovering', 'completing', 'stopping', 'error', 'idle'],
  streaming: ['completing', 'stopping', 'recovering', 'error'],
  stopping: ['cancelled', 'idle'],
  completing: ['idle'],
  recovering: ['connecting', 'streaming', 'completing', 'stopping', 'error', 'idle'],
  error: ['connecting', 'idle'],
  cancelled: ['idle'],
};

const HOSTED_UPLOAD = /^ae-upload:\/\/[a-f0-9]{32}(?:\.[\p{L}\p{N}_-]{1,32})?$/u;
const UPLOAD_RETRY_WINDOW_MS = 60_000;

type PartialUpload = {
  fileUri: string;
  displayName: string;
  uploadedAt: number;
};

export class RunEngineImpl implements RunEngine {
  // Only the next attempt after a partial failure can reuse a hosted upload.
  // Never persist references, retain File objects, or match files by metadata.
  private retryUploads?: {
    agentId: string;
    sessionId: string;
    agui: boolean;
    entries: WeakMap<File, PartialUpload>;
  };
  private _stage: RunStage = 'idle';
  private listeners = new Set<(event: RunEvent) => void>();
  private abortController: AbortController | null = null;
  private activeCompactionId: string | null = null;
  private activeSessionId: string | null = null;
  private invocationId = '';
  /** Monotonic owner epoch; disconnect invalidates late async finalizers. */
  private operationEpoch = 0;
  private lastSeqId = 0;
  private pendingConfig: RunEngineConfig | null = null;
  private readonly projection: { isVisible?: () => boolean; draftId?: string };
  private aguiClient: AguiRunClient | null = null;
  private aguiThreadSessionId: string | null = null;
  private api: ApiFacade;
  private controlStateValue: RunControlState = { phase: 'idle' };
  private lastControlCommand: SubmitControlCommand | null = null;
  private config: RunEngineConfig = {
    agentId: 'default-agent',
    apiFormats: ['responses'],
    agentFramework: '',
    selectedModel: '',
    thinkingMode: 'auto',
  };

  constructor(api: ApiFacade, projection: { isVisible?: () => boolean; draftId?: string } = {}) {
    this.api = api;
    this.projection = projection;
  }

  activeResponsesStream?: ActiveResponsesStream;

  get activeInvocationId(): string { return this.invocationId; }

  private get streamingKey(): string | null {
    return this.activeSessionId || this.projection.draftId || null;
  }

  private publishInvocation(invocationId: string): void {
    this.invocationId = invocationId;
    if (invocationId) useStreamingStore.getState().updateActivity({
      sessionId: this.streamingKey, runId: invocationId, countEvent: false, visible: this.projection.isVisible?.(),
    });
    if (this.projection.isVisible?.() === false) return;
    useStreamingStore.getState().setCurrentRunId(invocationId);
    useStreamingStore.getState().setActiveInvocationId(invocationId);
  }

  private recordCursor(seq: number): void {
    this.lastSeqId = seq === 0 ? 0 : Math.max(this.lastSeqId, seq);
    if (this.projection.isVisible?.() !== false) useStreamingStore.getState().setLastSeqId(this.lastSeqId);
  }

  private stopActivity(detail?: string): void {
    const store = useStreamingStore.getState();
    const visible = this.projection.isVisible?.() !== false;
    if (this.streamingKey) store.stopSessionActivity(this.streamingKey, detail, visible);
    else if (visible) store.stopActivity(detail);
  }

  get stage() { return this._stage; }

  get controlState(): RunControlState { return this.controlStateValue; }

  /**
   * Submit an agent-kernel/v1 control command. Receipt semantics:
   * accepted/duplicate -> queued (never treated as completion), queue_full ->
   * retryable with the same idempotency key, unsupported -> surfaces the
   * capability reason, persistence_uncertain -> confirm status before retry.
   */
  async submitControl(command: SubmitControlCommand): Promise<RunControlState> {
    this.lastControlCommand = command;
    let receipt;
    try {
      receipt = decodeReceipt(await this.api.submitControl(command));
    } catch (error) {
      if (error instanceof ContractMismatchError) {
        this.controlStateValue = { phase: 'contract_mismatch', error: null, receipt: null };
        this.emit({ type: 'system_message', content: '【系统提示】控制指令响应不符合 agent-kernel/v1 合同，已停止变更本地状态。' });
        return this.controlStateValue;
      }
      throw error;
    }
    this.controlStateValue = this.controlStateFor(receipt, command);
    if (receipt.status === 'accepted' || receipt.status === 'duplicate') {
      this.emit({ type: 'activity', phase: '指令已入队，等待运行时处理', status: 'waiting', countEvent: false });
    } else if (receipt.status === 'queue_full') {
      this.emit({ type: 'system_message', content: '【系统提示】指令队列已满，可点击重试；重试将复用同一幂等键。' });
    } else if (receipt.status === 'unsupported') {
      this.emit({ type: 'system_message', content: `【系统提示】运行时不支持该操作：${receipt.error?.message || ''}` });
    } else if (receipt.status === 'persistence_uncertain') {
      this.emit({ type: 'system_message', content: '【系统提示】指令提交结果待确认，正在查询状态…' });
    } else if (receipt.status === 'rejected') {
      this.emit({ type: 'system_message', content: `【系统提示】指令被拒绝：${receipt.error?.message || ''}` });
    }
    return this.controlStateValue;
  }

  private controlStateFor(
    receipt: ReturnType<typeof decodeReceipt>,
    command: SubmitControlCommand,
  ): RunControlState {
    switch (receipt.status) {
      case 'accepted':
      case 'duplicate':
        return { phase: 'queued', receipt, error: null };
      case 'queue_full':
        return { phase: 'retryable', retryKey: command.idempotency_key, receipt, error: receipt.error };
      case 'unsupported':
        return { phase: 'unsupported', receipt, error: receipt.error };
      case 'persistence_uncertain':
        return { phase: 'confirming', retryKey: command.idempotency_key, receipt, error: receipt.error };
      case 'rejected':
      default:
        return { phase: 'rejected', receipt, error: receipt.error };
    }
  }

  /** Retry the last control command, reusing its idempotency key. */
  async retryControl(): Promise<RunControlState> {
    const previous = this.lastControlCommand;
    if (!previous || (this.controlStateValue.phase !== 'retryable' && this.controlStateValue.phase !== 'confirming')) {
      return this.controlStateValue;
    }
    if (this.controlStateValue.phase === 'confirming') {
      // persistence_uncertain: confirm via status query before deciding to retry.
      try {
        await this.api.getAgentStatus();
      } catch (error) {
        console.warn('[RunEngine] status query after persistence_uncertain failed:', error);
      }
    }
    return this.submitControl(previous);
  }

  updateConfig(config: RunEngineConfig): void {
    const snapshot = { ...config, apiFormats: [...config.apiFormats] };
    // Changes to the selected Agent/model apply to the next turn only.
    if (this._stage !== 'idle') this.pendingConfig = snapshot;
    else this.config = snapshot;
  }

  private emit(event: RunEvent) {
    if (event.type === 'stream_event' && typeof event.event.SeqId === 'number') this.recordCursor(event.event.SeqId);
    const scopedEvent = 'sessionId' in event
      ? event
      : { ...event, sessionId: this.activeSessionId };
    for (const listener of this.listeners) {
      listener(scopedEvent as RunEvent);
    }
  }

  private getAguiClient(sessionId: string): AguiRunClient | null {
    const transport = this.config.aguiResumeTransport || this.config.hostedChatTransport;
    if (transport?.Protocol !== 'ag-ui' || !transport.Endpoint) return null;
    if (!this.aguiClient || this.aguiThreadSessionId !== sessionId) {
      const client: AguiRunClient = new AguiRunClient({
        url: transport.Endpoint,
        agentId: this.config.agentId,
        threadId: sessionId,
        onEvent: (event) => {
          if (['text_replace', 'run_identity_bound', 'feedback_target'].includes(event.type) && (this.aguiClient !== client
            || this.aguiThreadSessionId !== sessionId || this.activeSessionId !== sessionId)) return;
          this.emit(event);
        },
      });
      this.aguiClient = client;
      this.aguiThreadSessionId = sessionId;
    }
    this.aguiClient.reconcileInteractions(sharedInteractionStore.listAll(sessionId));
    this.aguiClient.configure({
      model: this.config.selectedModel || undefined,
      modelMetadata: this.config.selectedModelMetadata || undefined,
      modelOptions: buildModelOptionsFromThinkingMode(normalizeThinkingMode(this.config.thinkingMode)),
      toolApprovalMode: this.config.permissionMode || 'risk',
      ...(this.config.kernelSessionEventsEnabled && this.config.presentationProfile === 'agent-block-v1'
        ? { 'ksadk.presentation': { profile: 'agent-block-v1' } } : {}),
    }, this.config.a2uiCatalogRegistry);
    return this.aguiClient;
  }

  private setStage(stage: RunStage) {
    if (this._stage === stage) return;
    const allowed = VALID_TRANSITIONS[this._stage];
    if (allowed && !allowed.includes(stage)) {
      console.warn(`[RunEngine] Invalid transition: ${this._stage} → ${stage}`);
    }
    this._stage = stage;
    if (stage === 'idle' && this.pendingConfig) {
      this.config = this.pendingConfig;
      this.pendingConfig = null;
    }
    this.emit({ type: 'stage_changed', stage });
  }

  subscribe(listener: (event: RunEvent) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  start(draft: {
    text: string;
    attachments: File[];
    optimisticMessageId?: string;
    responsesInput?: unknown;
    previousResponseId?: string;
    executionMode?: RuntimeExecutionMode;
    sessionId?: string | null;
    onSessionCreated?: (sessionId: string) => void;
    onInvocationCreated?: (invocationId: string) => void;
    onCommandAdmitted?: (commandId: string) => void;
    onSessionUpsert?: (sessionId: string) => void;
    /** Legacy Responses HTTP admission, before the output stream finishes. */
    onAttachmentsPrepared?: () => void;
    onAttachmentFailure?: () => void;
    onDispatchResult?: (accepted: boolean) => void;
    onRecovered?: (sessionId: string, invocationId: string) => void;
    onSettled?: (sessionId: string | null, outcome?: RunSettlement) => void;
  }): boolean {
    if (this._stage !== 'idle') return false;

    const previousUploads = this.retryUploads;
    this.retryUploads = undefined;
    const operationEpoch = ++this.operationEpoch;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.activeSessionId = draft.sessionId || null;
    this.invocationId = '';
    this.recordCursor(0);
    this.setStage(this.activeSessionId ? 'connecting' : 'creating-session');
    this.emit({ type: 'activity', source: 'run', status: 'connecting',
      phase: this.activeSessionId ? '连接运行时' : '创建会话', countEvent: false });
    const isResponsesResume = draft.responsesInput !== undefined;
    let filesPending = !isResponsesResume && draft.attachments.length > 0;
    let dispatchReported = false;
    const reportDispatch = (accepted: boolean) => {
      if (dispatchReported) return;
      dispatchReported = true;
      draft.onDispatchResult?.(accepted);
    };

    (async () => {
      let sessionId: string | null = draft.sessionId || null;
      let settlement: RunSettlement = 'unknown';
      let admittedResponses = false;
      try {
        if (!sessionId) {
          sessionId = await this.createSession(draft);
        }
        signal.throwIfAborted();

        if (!sessionId) throw new Error('运行时未返回会话身份，请确认创建结果后重试。');
        this.activeSessionId = sessionId;

        const invocationId = createInvocationId();
        this.publishInvocation(invocationId);
        draft.onInvocationCreated?.(invocationId);
        this.recordCursor(0);

        const conversationBootstrap = !isResponsesResume
          ? await this.getConversationBootstrap(sessionId)
          : null;
        signal.throwIfAborted();
        if (conversationBootstrap && this.config.conversationClient) {
          const input = await this.buildCanonicalConversationInput(
            conversationBootstrap,
            sessionId,
            invocationId,
            draft,
          );
          signal.throwIfAborted();
          if (filesPending) draft.onAttachmentsPrepared?.();
          filesPending = false;
          this.setStage('connecting');
          this.emit({
            type: 'activity',
            phase: '连接会话运行时',
            status: 'connecting',
            countEvent: false,
          });
          this.setStage('streaming');
          this.emit({
            type: 'activity',
            phase: '等待会话输出',
            status: 'waiting',
            countEvent: false,
          });
          const result = await this.config.conversationClient.streamTurn({
            bootstrap: conversationBootstrap,
            input,
            signal: this.abortController?.signal,
            onUpdate: (snapshot) => {
              if (signal.aborted || this.operationEpoch !== operationEpoch) return;
              if (snapshot.runId) {
                this.publishInvocation(snapshot.runId);
                draft.onInvocationCreated?.(snapshot.runId);
              }
              this.emit({
                type: 'conversation_snapshot',
                result: snapshot,
                sessionId,
                optimisticMessageId: draft.optimisticMessageId,
              });
            },
          });
          if (this.operationEpoch !== operationEpoch) return;
          signal.throwIfAborted();
          const reason = result.presentation.terminalReason;
          if (reason === 'cancelled' || reason === 'interrupted') {
            settlement = reason === 'cancelled' ? 'cancelled' : 'unknown';
            if (reason === 'cancelled') {
              this.setStage('stopping');
              this.setStage('cancelled');
            } else {
              this.setStage('completing');
            }
            this.emit({ type: 'activity', phase: reason === 'cancelled' ? '运行已取消' : '运行已中断',
              status: 'stopped', countEvent: false });
            this.emit({ type: 'stream_ended', sessionId, runId: result.runId });
            return;
          }
          if (result.presentation.terminalStatus === 'failed') {
            settlement = 'failed';
            this.setStage('error');
            this.emit({
              type: 'activity',
              phase: '运行失败',
              status: 'failed',
              countEvent: false,
            });
            return;
          }
          this.setStage('completing');
          settlement = 'completed';
          this.emit({
            type: 'activity',
            phase: '运行完成',
            status: 'completed',
            countEvent: false,
          });
          this.emit({ type: 'stream_ended', sessionId, runId: result.runId });
          return;
        }

        const hostedTransport = this.config.hostedChatTransport;
        const useAgui = shouldUseAguiForTurn(hostedTransport, draft.attachments, draft.executionMode, isResponsesResume);
        const { fileParts, aguiParts } = await this.prepareFiles(
          isResponsesResume ? [] : draft.attachments, useAgui,
          hostedTransport?.Capabilities.InputFileReference === true, signal, sessionId,
          previousUploads?.sessionId === sessionId && previousUploads.agentId === this.config.agentId
            && previousUploads.agui === useAgui ? previousUploads.entries : undefined,
        );
        signal.throwIfAborted();

        if (useAgui && !hostedTransport?.Endpoint) throw new Error('当前 AG-UI 地址不可用，消息未发送。');
        if (filesPending) draft.onAttachmentsPrepared?.();
        filesPending = false;
        this.setStage('connecting');
        this.emit({ type: 'activity', phase: '连接运行时', status: 'connecting', countEvent: false });
        const apiFormat = isResponsesResume
          ? 'responses'
          : resolveRunAgentApiFormat({ agentFramework: this.config.agentFramework, apiFormats: this.config.apiFormats });

        const protocol = createProtocol(apiFormat);

        const aguiClient = useAgui ? this.getAguiClient(sessionId) : null;
        if (aguiClient && hostedTransport) {
          this.setStage('streaming');
          this.emit({ type: 'activity', phase: '等待 AG-UI 输出', status: 'waiting', countEvent: false });
          let commandId: string | undefined;
          // Durable AG-UI snapshots already use the history item IDs. Keep
          // that reader across navigation. Only wire-only turns need to
          // hand off to command replay to avoid appending a second lane.
          const canHandoff = this.config.kernelCommandEventsEnabled
            && hostedTransport.Capabilities.SessionEventReplay === true;
          const observer = new AbortController();
          let leftSession = this.projection.isVisible?.() === false;
          const unsubscribe = canHandoff && useSessionStore.subscribe((next, previous) => {
            if (previous.currentSessionId === sessionId && next.currentSessionId !== sessionId) {
              leftSession = true;
              if (commandId && !this.activeResponsesStream?.replay) observer.abort();
            }
          });
          const observerSignal = canHandoff && signal ? AbortSignal.any([signal, observer.signal]) : signal;
          const unsubscribeIdentity = this.subscribe(event => {
            if (this.operationEpoch !== operationEpoch || event.sessionId !== sessionId) return;
            if (canHandoff && event.type === 'conversation_snapshot' && event.result.runId === this.invocationId) {
              this.activeResponsesStream = {
                runId: event.result.runId, messageId: invocationId, replay: event.result,
              };
            }
            if (event.type === 'run_identity_bound' && this.invocationId === event.previousInvocationId) {
              this.publishInvocation(event.invocationId);
              draft.onInvocationCreated?.(event.invocationId);
            }
          });
          let status: string | undefined;
          let pendingInterrupt = false;
          let emptyStream = false;
          try {
            const content: string | InputContent[] = aguiParts.length
              ? [...(draft.text ? [{ type: 'text' as const, text: draft.text }] : []), ...aguiParts]
              : draft.text;
            const result = await aguiClient.run(content, invocationId, observerSignal, admitted => {
              commandId = admitted;
              draft.onCommandAdmitted?.(admitted);
              reportDispatch(true);
              if (canHandoff && leftSession) observer.abort();
            });
            status = observer.signal.aborted ? 'incomplete' : result.status;
            pendingInterrupt = result.pendingInterruptIds.some(id => Boolean(id));
            emptyStream = result.emptyStream === true;
          } catch (error) {
            if (!commandId || signal?.aborted || !this.config.kernelCommandEventsEnabled) throw error;
            status = 'incomplete';
          } finally {
            if (unsubscribe) unsubscribe();
            unsubscribeIdentity();
          }
          if (this.operationEpoch !== operationEpoch) return;
          signal.throwIfAborted();
          if (status === 'incomplete' && commandId && this.config.kernelCommandEventsEnabled) {
            this.setStage('recovering');
            this.emit({ type: 'activity', phase: observer.signal.aborted ? '正在同步任务进展' : '网络异常，尝试重连', status: 'waiting', countEvent: false });
            // AG-UI has no session cursor. The admission ID scopes the replay
            // to the original command without resending the user's input.
            this.recordCursor(0);
            const recovered = await this.consumeKernelRunEvents(
              sessionId,
              { commandId, status: 'accepted' },
              draft.onInvocationCreated,
              'flat-v1',
              { invocationId, optimisticMessageId: draft.optimisticMessageId },
            );
            if (this.operationEpoch !== operationEpoch) return;
            signal.throwIfAborted();
            if (recovered.awaitingInput || recovered.outcomeUnknown) {
              settlement = this.endObservation(Boolean(recovered.awaitingInput));
              return;
            }
            status = recovered.terminalStatus;
            if (status === 'interrupted') {
              settlement = this.endObservation(false);
              return;
            }
            if (status && status !== 'cancelled' && this.invocationId) {
              draft.onRecovered?.(sessionId, this.invocationId);
            }
          }
          if (status === 'interrupted' || status === 'incomplete') {
            // An empty 2xx cannot prove rejection. Never retry or replace a replayable admission.
            const notice = status === 'incomplete' && emptyStream && !commandId && !pendingInterrupt
              ? 'AG-UI 未收到响应，暂时无法确认请求是否已受理。请先刷新会话核对结果，避免重复提交。'
              : undefined;
            settlement = this.endObservation(status === 'interrupted' && pendingInterrupt, notice);
            return;
          }
          if (status === 'cancelled' || status === 'canceled') {
            settlement = 'cancelled';
            this.setStage('completing');
            this.emit({ type: 'activity', phase: '运行已取消', status: 'stopped', countEvent: false });
            this.emit({ type: 'stream_ended' });
            return;
          }
          if (status !== 'completed') {
            settlement = 'failed';
            this.setStage('error');
            this.emit({ type: 'activity', phase: 'AG-UI 运行失败', status: 'failed', countEvent: false });
            return;
          }
          this.setStage('completing');
          settlement = 'completed';
          this.emit({ type: 'activity', phase: '运行完成', status: 'completed', countEvent: false });
          this.emit({ type: 'stream_ended' });
          return;
        }

        const body = this.buildRequestBody(
          sessionId,
          apiFormat,
          isResponsesResume,
          draft,
          fileParts,
          invocationId,
        );

        const requestedProfile = this.config.kernelSessionEventsEnabled && this.config.presentationProfile === 'agent-block-v1'
          ? 'agent-block-v1' : 'flat-v1';
        const stream = await this.api.runAgent(body, {
          signal: this.abortController?.signal,
          onCommandAdmitted: draft.onCommandAdmitted,
        });
        if (this.operationEpoch !== operationEpoch || this.abortController?.signal.aborted) {
          reportDispatch(false);
          settlement = 'cancelled';
          void stream.cancel().catch(() => {});
          return;
        }
        admittedResponses = apiFormat === 'responses' && !this.config.kernelSessionEventsEnabled;
        if (!this.config.kernelSessionEventsEnabled) reportDispatch(true);
        this.setStage('streaming');
        this.emit({ type: 'activity', phase: '等待首个输出', status: 'waiting', countEvent: false });

        const assistantMessageId = `msg-${Date.now()}`;

        // AgentKernel path: RunAgent answers with a control receipt (JSON);
        // run output arrives on SubscribeSessionEvents as raw kernel frames.
        const peeked = await peekKernelReceipt(stream, signal);
        if (this.operationEpoch !== operationEpoch || this.abortController?.signal.aborted) {
          reportDispatch(false);
          settlement = 'cancelled';
          void peeked.stream.cancel().catch(() => {});
          return;
        }
        if (this.config.kernelSessionEventsEnabled) {
          reportDispatch(!peeked.receipt
            || peeked.receipt.status === 'accepted' || peeked.receipt.status === 'duplicate');
        }
        let streamResult: StreamConsumeResult;
        if (peeked.receipt) {
          if (peeked.receipt.commandId) draft.onCommandAdmitted?.(peeked.receipt.commandId);
          streamResult = await this.consumeKernelRunEvents(
            sessionId,
            peeked.receipt,
            draft.onInvocationCreated,
            requestedProfile,
          );
        } else {
          const wire = apiFormat === 'responses' ? { runId: invocationId, messageId: assistantMessageId } : undefined;
          this.activeResponsesStream = wire;
          streamResult = await this.consumeStream(peeked.stream, protocol, assistantMessageId, invocationId);
        }
        if (this.operationEpoch !== operationEpoch) return;
        signal.throwIfAborted();

        if (streamResult.awaitingInput) {
          settlement = 'awaiting-input';
          this.setStage('completing');
          this.emit({ type: 'activity', phase: '等待人工确认', status: 'waiting', countEvent: false });
          this.emit({ type: 'stream_ended' });
          return;
        }

        if (streamResult.outcomeUnknown) {
          settlement = 'unknown';
          this.setStage('recovering');
          this.emit({ type: 'activity', phase: '运行状态待确认', status: 'waiting',
            detail: '事件连接暂不可用，请查看原任务状态；不会自动重新执行。', countEvent: false });
          return;
        }

        if (streamResult.terminalStatus === 'interrupted') {
          settlement = 'unknown';
          this.setStage('completing');
          this.emit({ type: 'activity', phase: '运行已中断', status: 'stopped', countEvent: false });
          this.emit({ type: 'stream_ended' });
          return;
        }

        if (streamResult.terminalStatus === 'cancelled') {
          settlement = 'cancelled';
          this.setStage('stopping');
          this.stopActivity('运行时已取消本次执行。');
          this.emit({
            type: 'activity',
            phase: '运行已取消',
            status: 'stopped',
            countEvent: false,
          });
          this.setStage('cancelled');
          return;
        }

        if (streamResult.terminalStatus && streamResult.terminalStatus !== 'completed') {
          settlement = 'failed';
          this.setStage('error');
          this.emit({
            type: 'activity',
            phase: streamResult.terminalStatus === 'incomplete' ? '运行中断' : '运行失败',
            status: 'failed',
            countEvent: false,
          });
          return;
        }

        this.setStage('completing');
        settlement = 'completed';
        this.emit({ type: 'activity', phase: '运行完成', status: 'completed', countEvent: false });
        this.emit({ type: 'stream_ended' });
      } catch (error) {
        if (this.operationEpoch !== operationEpoch) return;
        if (filesPending) draft.onAttachmentFailure?.();
        this.failCompaction();
        const isAbort = this.abortController?.signal.aborted || error instanceof CancelledError
          || (error instanceof DOMException && error.name === 'AbortError')
          || (error instanceof ConversationClientError && error.code === 'conversation_aborted');
        if (!isAbort && filesPending && this.stage === 'uploading-files') {
          // No model request exists yet. Retain the draft for an explicit retry.
          settlement = 'failed';
          this.setStage('error');
          this.emit({ type: 'error', unsentAttachments: true,
            error: error instanceof Error ? error : new Error(String(error)) });
          return;
        }
        if (!isAbort) {
          const isNetwork = error instanceof TypeError;
          settlement = isNetwork ? 'unknown' : 'failed';
          console.error('[RunEngine] start() error:', error);
          if (isNetwork) {
            this.setStage('recovering');
            this.emit({ type: 'activity', phase: '网络异常，尝试重连', status: 'waiting', countEvent: false });
            // Ordinary Responses deltas need not have a session-event cursor.
            // Replay the admitted invocation from zero without sending its input again.
            const resumeInvocationId = this.invocationId;
            const recoverySessionId = this.activeSessionId;
            if ((admittedResponses || this.lastSeqId > 0) && resumeInvocationId
              && recoverySessionId && sessionId === recoverySessionId) {
              settlement = await this.resumeRun({
                sessionId: recoverySessionId,
                invocationId: resumeInvocationId,
                afterSeqId: admittedResponses ? 0 : this.lastSeqId,
                reconnect: true,
                onSessionReloadNeeded: () => draft.onRecovered?.(recoverySessionId, resumeInvocationId),
              });
              return;
            }
            this.setStage('error');
            this.emit({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
          } else if (error instanceof ApiError && error.code === 429) {
            // 限流:单独事件,前端显示友好提示而非"运行失败"白屏。
            this.setStage('error');
            this.emit({
              type: 'rate_limited',
              message: error.message || '请求过于频繁，请稍后重试',
              sessionId,
            });
          } else {
            this.setStage('error');
            this.emit({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
          }
        } else {
          settlement = 'cancelled';
        }
      } finally {
        reportDispatch(false);
        // A detached renderer may have started another owner before this
        // stream's promise settled. Do not let the old finalizer clear the
        // new owner's stage, invocation, activity, or outbox settlement.
        if (this.operationEpoch === operationEpoch) {
          this.activeResponsesStream = undefined;
          useStreamingStore.getState().setSessionStreaming(this.streamingKey, false);
          this.setStage('idle');
          this.activeCompactionId = null;
          this.activeSessionId = null;
          draft.onSettled?.(sessionId, settlement);
        }
      }
    })();
    return true;
  }

  stop(): void {
    void this.stopCurrentRun();
  }

  private async stopCurrentRun(): Promise<void> {
    if (['idle', 'stopping', 'cancelled', 'completing'].includes(this._stage)) return;
    const uploading = this._stage === 'uploading-files';
    this.setStage('stopping');
    const invocationId = uploading ? '' : this.invocationId;
    const sessionId = this.activeSessionId;
    const agentId = this.config.agentId;
    this.abortController?.abort();
    this.aguiClient?.abort();
    this.stopActivity(
      invocationId
        ? '已向运行时发送取消请求；如果当前框架只支持协作式取消，后台可能会在下一个安全点停止。'
        : undefined,
    );
    this.publishInvocation('');
    this.setStage('cancelled');
    this.emit({
      type: 'system_message',
      content: uploading ? '已停止准备附件，本轮未发送。' : invocationId
        ? '已请求取消本次运行。'
        : '已停止接收本次输出；如果运行时不支持取消，后台执行可能仍会继续。',
    });
    // All local teardown belongs to this owner. A slow CancelRun response
    // must never stop a newer invocation or issue another cancellation.
    if (invocationId && sessionId) {
      try {
        await this.api.cancelRun(agentId, sessionId, invocationId);
      } catch (error) {
        console.warn('[RunEngine] cancelRun on stop failed:', error);
      }
    }
  }

  disconnect(): void {
    this.retryUploads = undefined;
    if (this._stage === 'idle') return;
    this.operationEpoch += 1;
    this.activeResponsesStream = undefined;
    this.abortController?.abort();
    this.aguiClient?.abort();
    useStreamingStore.getState().setSessionStreaming(this.streamingKey, false);
    if (this.projection.isVisible?.() !== false) useStreamingStore.getState().clearActivity();
    this._stage = 'idle';
    this.activeCompactionId = null;
    this.activeSessionId = null;
  }

  async cancelRemote(invocationId: string): Promise<void> {
    if (!invocationId || invocationId !== this.invocationId) return;
    await this.stopCurrentRun();
  }

  async resumeRun(params: {
    sessionId: string;
    invocationId: string;
    afterSeqId: number;
    onSessionReloadNeeded?: () => void;
    reconnect?: boolean;
  }): Promise<RunSettlement> {
    this.abortController?.abort();
    const controller = new AbortController();
    this.abortController = controller;
    const operationEpoch = this.operationEpoch;
    const ownsRun = () => this.operationEpoch === operationEpoch && this.abortController === controller;
    this.activeSessionId = params.sessionId;
    this.publishInvocation(params.invocationId);
    this.setStage('connecting');
    this.emit({ type: 'activity', phase: '恢复运行事件订阅', status: 'connecting', countEvent: false });

    let terminalStatus: string | null = null;
    try {
      const delays = params.reconnect ? RUN_RECONNECT_DELAYS_MS : [0];
      let afterSeqId = params.afterSeqId;
      let subscriptionAvailable = true;
      // The original Responses stream has no item reducer. Replay its admitted
      // invocation from the beginning once, then keep both state and cursor.
      const replay = createRunReplay(params.sessionId, params.invocationId, this.config.presentationProfile ?? 'flat-v1');
      for (const delay of delays) {
        await waitForRunReconnect(delay, controller.signal);
        if (params.reconnect) await waitWhileOffline(controller.signal);
        if (!ownsRun() || controller.signal.aborted) return 'cancelled';
        try {
          if (subscriptionAvailable) {
            try {
              terminalStatus = await this.readRecoveredRunEvents(params, afterSeqId, controller.signal, ownsRun, replay, seq => {
                afterSeqId = Math.max(afterSeqId, seq);
              });
            } catch (error) {
              if (!params.reconnect || !(error instanceof ApiError) || error.code !== 404) throw error;
              subscriptionAvailable = false;
            }
          }
          if (!terminalStatus && params.reconnect && ownsRun() && !controller.signal.aborted) {
            terminalStatus = await this.readRecoveredRunStatus(params.sessionId, replay, controller.signal);
          }
          if (terminalStatus) break;
        } catch (error) {
          if (!ownsRun() || controller.signal.aborted || error instanceof CancelledError) return 'cancelled';
          const retryable = error instanceof TypeError || (error instanceof ApiError
            && (error.code >= 500 || error.code === 408 || error.code === 429));
          if (!params.reconnect || !retryable) throw error;
          this.emit({ type: 'activity', phase: '网络异常，尝试重连', status: 'waiting', countEvent: false });
        }
      }

      if (!ownsRun() || controller.signal.aborted) return 'cancelled';
      if (terminalStatus === 'waiting_input') {
        const outcome = this.endObservation(true);
        params.onSessionReloadNeeded?.();
        return outcome;
      }
      this.setStage(terminalStatus ? 'completing' : 'recovering');
      if (terminalStatus === 'cancelled' || terminalStatus === 'canceled' || terminalStatus === 'aborted') {
        this.emit({ type: 'activity', phase: '后台长任务已取消', status: 'stopped', countEvent: false });
      } else if (terminalStatus === 'interrupted') {
        this.emit({ type: 'activity', phase: '后台长任务已中断', status: 'stopped', countEvent: false });
      } else if (terminalStatus === 'failed' || terminalStatus === 'error') {
        this.emit({ type: 'activity', phase: '后台长任务失败', status: 'failed', countEvent: false });
      } else if (terminalStatus === 'resume_failed') {
        this.emit({ type: 'activity', phase: '后台长任务恢复失败', status: 'failed', countEvent: false });
      } else if (terminalStatus) {
        this.emit({ type: 'activity', phase: '后台长任务已完成', status: 'completed', countEvent: false });
      } else {
        // EOF without a durable terminal event only proves that this
        // subscription ended. It does not prove the remote run completed.
        // Leave a reconciliable waiting state for SessionLifecycle to query.
        this.emit({
          type: 'activity',
          phase: '后台长任务状态待确认',
          status: 'waiting',
          detail: '事件流已结束，但运行时尚未提供终态；正在等待会话状态对账。',
          countEvent: false,
        });
      }
      if (terminalStatus) this.emit({ type: 'stream_ended', runId: params.invocationId });
      if (terminalStatus || !params.reconnect) params.onSessionReloadNeeded?.();
      if (terminalStatus === 'completed') return 'completed';
      if (terminalStatus === 'interrupted') return 'unknown';
      if (terminalStatus === 'cancelled' || terminalStatus === 'canceled' || terminalStatus === 'aborted') return 'cancelled';
      return terminalStatus ? 'failed' : 'unknown';
    } catch (error) {
      const isAbort = error instanceof DOMException && error.name === 'AbortError';
      if (!isAbort) {
        console.error('Failed to subscribe to run events:', error);
      }
      return isAbort ? 'cancelled' : 'unknown';
    } finally {
      if (ownsRun()) {
        useStreamingStore.getState().setSessionStreaming(params.sessionId, false);
        this.publishInvocation('');
        this.setStage('idle');
        this.activeSessionId = null;
      }
    }
  }

  private async readRecoveredRunEvents(
    run: { sessionId: string; invocationId: string; afterSeqId: number; reconnect?: boolean },
    afterSeqId: number,
    signal: AbortSignal,
    ownsRun: () => boolean,
    replay: ReturnType<typeof createRunReplay>,
    updateCursor: (seq: number) => void,
  ): Promise<string | null> {
    const { sessionId, invocationId } = run;
    const stream = await this.api.subscribeRunEvents({ sessionId, invocationId, afterSeqId }, { signal });
    const reader = stream.getReader();
    const detach = cancelReaderOnAbort(reader, signal);
    const decoder = new TextDecoder();
    let buffer = '';
    try {
      if (!ownsRun() || signal.aborted) return null;
      this.setStage('streaming');
      this.emit({ type: 'activity', phase: '等待恢复事件', status: 'waiting', countEvent: false });
      while (ownsRun() && !signal.aborted) {
        const { value, done } = await reader.read();
        if (done || !ownsRun() || signal.aborted) break;
        buffer += decoder.decode(value, { stream: true });
        const { chunks, remainder } = splitSseBuffer(buffer);
        buffer = remainder;
        for (const chunk of chunks) {
          for (const { data } of parseSseChunk(chunk)) {
            if (!ownsRun() || signal.aborted) return null;
            if (!data || typeof data !== 'object') continue;
            const event = data as SessionEventRecord;
            if (run.reconnect && (!event.SessionId || !event.InvocationId)) continue;
            if (event.SeqId && event.SeqId <= afterSeqId) continue;
            if (!replay.accepts(event)) continue;
            replay.observeWait(event);
            const transcriptOwned = run.afterSeqId === 0 && replay(event, result => this.emit({
              type: 'conversation_snapshot', sessionId, result, countEvent: false,
              ...(result.runId !== invocationId ? { replacesInvocationId: invocationId } : {}),
            }), true);
            // Legacy producers recover through their own durable message projection.
            // Relinquish the Responses row when that producer starts publishing output.
            if (!transcriptOwned && this.activeResponsesStream?.runId === invocationId
              && !this.activeResponsesStream.replay && ['assistant_message', 'assistant_stream_snapshot',
                'text.delta', 'text.completed', 'message.delta', 'message.completed', 'tool_call', 'tool_result'].includes(event.EventType || '')) {
              this.activeResponsesStream = undefined;
            }
            // A legacy run_status often accompanies v2 item records in the
            // same subscription. Its empty assistant placeholder must never
            // replace the wire prefix or the canonical transcript.
            this.emit({ type: 'stream_event', event, sessionId,
              transcriptOwned: transcriptOwned || this.activeResponsesStream?.runId === invocationId });
            if (event.SeqId) {
              afterSeqId = event.SeqId;
              updateCursor(afterSeqId);
            }
            const status = terminalStatusFromSessionEvent(event);
            if (status) return status;
          }
        }
        if (ownsRun() && !signal.aborted) replay.flush();
      }
      return replay.awaitingInput() ? 'waiting_input' : null;
    } finally {
      detach();
      void reader.cancel().catch(() => {});
    }
  }

  private async readRecoveredRunStatus(
    sessionId: string, replay: ReturnType<typeof createRunReplay>,
    signal: AbortSignal,
  ): Promise<string | null> {
    const session = await this.api.getSession(sessionId, { signal });
    const status = String(session.ActiveRunStatus || '').trim().toLowerCase();
    if (session.SessionId === sessionId && replay.matches(session.ActiveInvocationId)
      && TERMINAL_RUN_STATUSES.has(status)) return status;
    if (signal.aborted) return null;
    const history = await this.api.listSessionEvents(sessionId, {
      eventTypes: ['run_status', 'run.completed', 'run.failed', 'run.canceled', 'run.cancelled',
        'run.interrupted', 'control.run_transition'], limit: 20, signal,
    });
    for (const event of history.Events as SessionEventRecord[]) {
      if (event.SessionId === sessionId && replay.matches(event.InvocationId) && replay.accepts(event)) {
        const terminal = terminalStatusFromSessionEvent(event);
        if (terminal) return terminal;
      }
    }
    return null;
  }

  resumeCheckpoint(params: {
    sessionId: string;
    runId: string;
    checkpointId: string;
    resumeAttemptId?: string;
    onSettled?: (sessionId: string | null, outcome?: RunSettlement) => void;
  }): boolean {
    if (this._stage !== 'idle') return false;

    const operationEpoch = ++this.operationEpoch;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.activeSessionId = params.sessionId;
    const invocationId = createInvocationId();
    this.publishInvocation(invocationId);

    (async () => {
      let settlement: RunSettlement = 'unknown';
      try {
        this.setStage('connecting');
        this.emit({
          type: 'activity',
          source: 'restore',
          phase: '从 checkpoint 恢复运行',
          status: 'connecting',
          countEvent: false,
        });
        if (this.config.checkpointResumePreviewEnabled) {
          try {
            const preview = await this.api.previewCheckpointResume(
              {
                agentId: this.config.agentId,
                sessionId: params.sessionId,
                runId: params.runId,
                checkpointId: params.checkpointId,
              },
              { signal },
            );
            signal.throwIfAborted();
            const risk = ((preview.Preview as { Risk?: { Level?: unknown } } | undefined)?.Risk?.Level || 'unknown');
            this.emit({
              type: 'activity',
              source: 'restore',
              phase: `恢复预览完成：${String(risk)} 风险`,
              status: 'waiting',
              countEvent: false,
            });
          } catch (error) {
            signal.throwIfAborted();
            console.warn('[RunEngine] checkpoint resume preview failed:', error);
          }
        }
        signal.throwIfAborted();
        const stream = await this.api.resumeRun(
          {
            agentId: this.config.agentId,
            sessionId: params.sessionId,
            runId: params.runId,
            checkpointId: params.checkpointId,
            resumeAttemptId: params.resumeAttemptId,
            invocationId,
          },
          { signal },
        );
        if (signal.aborted || this.operationEpoch !== operationEpoch) {
          settlement = 'cancelled';
          void stream.cancel().catch(() => {});
          return;
        }
        const protocol = createProtocol('responses');
        this.setStage('streaming');
        this.emit({
          type: 'activity',
          source: 'restore',
          phase: '等待恢复输出',
          status: 'waiting',
          countEvent: false,
        });
        const assistantMessageId = `msg-${Date.now()}`;
        const streamResult = await this.consumeStream(
          stream,
          protocol,
          assistantMessageId,
          invocationId,
        );
        if (this.operationEpoch !== operationEpoch) return;
        signal.throwIfAborted();
        if (streamResult.awaitingInput) {
          settlement = 'awaiting-input';
          this.setStage('completing');
          this.emit({ type: 'activity', source: 'restore', phase: '等待人工确认', status: 'waiting', countEvent: false });
          this.emit({ type: 'stream_ended' });
          return;
        }
        if (streamResult.terminalStatus && streamResult.terminalStatus !== 'completed') {
          if (streamResult.terminalStatus === 'cancelled') {
            settlement = 'cancelled';
            this.setStage('stopping');
            this.stopActivity('运行时已取消本次恢复。');
            this.emit({
              type: 'activity',
              source: 'restore',
              phase: '恢复已取消',
              status: 'stopped',
              countEvent: false,
            });
            this.setStage('cancelled');
            return;
          }
          this.setStage('error');
          settlement = 'failed';
          this.emit({
            type: 'activity',
            source: 'restore',
            phase: streamResult.terminalStatus === 'incomplete' ? '恢复中断' : '恢复失败',
            status: 'failed',
            countEvent: false,
          });
          return;
        }
        this.setStage('completing');
        settlement = 'completed';
        this.emit({ type: 'activity', source: 'restore', phase: '恢复完成', status: 'completed', countEvent: false });
        this.emit({ type: 'stream_ended' });
      } catch (error) {
        if (this.operationEpoch !== operationEpoch) return;
        const isAbort = signal.aborted || (error instanceof DOMException && error.name === 'AbortError');
        if (!isAbort) {
          settlement = 'failed';
          console.error('[RunEngine] resumeCheckpoint() error:', error);
          this.setStage('error');
          this.emit({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
        } else {
          settlement = 'cancelled';
        }
      } finally {
        if (this.operationEpoch === operationEpoch) {
          useStreamingStore.getState().setSessionStreaming(params.sessionId, false);
          this.publishInvocation('');
          this.setStage('idle');
          this.activeSessionId = null;
          params.onSettled?.(params.sessionId, settlement);
        }
      }
    })();

    return true;
  }

  /** Close this reader without emitting a terminal fact for the logical run. */
  private endObservation(awaitingInput: boolean, notice?: string): RunSettlement {
    this.setStage('completing');
    this.emit({ type: 'activity', phase: awaitingInput ? '等待人工确认' : '运行状态待确认',
      status: 'waiting', countEvent: false });
    this.emit({ type: 'stream_ended', ...(notice && { notice }) });
    return awaitingInput ? 'awaiting-input' : 'unknown';
  }

  resumeAguiInterrupt(params: {
    sessionId?: string | null;
    interruptId: string;
    status: 'resolved' | 'cancelled';
    payload?: unknown;
    onSettled?: (sessionId: string | null, outcome?: RunSettlement) => void;
  }): boolean {
    if (this._stage !== 'idle') return false;

    const sessionId = params.sessionId || this.aguiThreadSessionId;
    if (!sessionId) return false;
    const aguiClient = this.getAguiClient(sessionId);
    if (!aguiClient) return false;
    const operationEpoch = ++this.operationEpoch;
    this.abortController = new AbortController();
    const signal = this.abortController.signal;
    this.activeSessionId = sessionId;
    const invocationId = createInvocationId();
    this.publishInvocation(invocationId);
    this.setStage('connecting');
    this.emit({ type: 'activity', phase: '提交人工确认', status: 'connecting', countEvent: false });

    void (async () => {
      let settlement: RunSettlement = 'unknown';
      try {
        this.setStage('streaming');
        const result = await aguiClient.resume(invocationId, {
          interruptId: params.interruptId,
          logicalRunId: sharedInteractionStore.get(sessionId, params.interruptId)?.runId || undefined,
          status: params.status,
          payload: params.payload,
        }, signal);
        if (this.operationEpoch !== operationEpoch) return;
        signal.throwIfAborted();
        const payload = params.payload && typeof params.payload === 'object'
          ? params.payload as Record<string, unknown>
          : {};
        const rawDecision = String(payload.decision || payload.type || '').toLowerCase();
        const sameWait = result.pendingInterruptIds?.includes(params.interruptId);
        if (result.status === 'interrupted' && sameWait) {
          this.emit({ type: 'interaction_submit_rejected', interactionId: params.interruptId,
            message: '答案未通过 Agent 校验，请修改后重新提交。' });
        }
        const cancelled = result.status === 'cancelled'
          || (result.status === 'completed' && params.status === 'cancelled');
        const consumed = cancelled || result.status === 'completed' || (
          result.status === 'interrupted' && result.pendingInterruptIds?.length && !sameWait
        );
        if (consumed) {
          this.emit({
            type: 'approval_resolved',
            approvalRequestId: params.interruptId,
            decision: cancelled || params.status === 'cancelled'
              ? 'cancelled'
              : rawDecision === 'reject' || rawDecision === 'rejected'
                ? 'rejected'
              : 'approved',
          });
        }
        if (result.status === 'interrupted' || result.status === 'incomplete') {
          settlement = this.endObservation(result.status === 'interrupted'
            && result.pendingInterruptIds.some(id => Boolean(id)));
          return;
        }
        if (result.status !== 'completed' && !cancelled) {
          settlement = 'failed';
          this.setStage('error');
          this.emit({ type: 'activity', phase: '人工确认恢复失败', status: 'failed', countEvent: false });
          return;
        }
        this.setStage('completing');
        settlement = cancelled ? 'cancelled' : 'completed';
        this.emit({ type: 'terminal', status: settlement, runId: result.logicalRunId });
        this.emit({ type: 'activity', phase: cancelled ? '运行已取消' : '运行完成',
          status: cancelled ? 'stopped' : 'completed', countEvent: false });
        this.emit({ type: 'stream_ended' });
      } catch (error) {
        if (this.operationEpoch !== operationEpoch) return;
        if (signal.aborted) {
          settlement = 'cancelled';
          return;
        }
        settlement = 'failed';
        this.setStage('error');
        this.emit({ type: 'error', error: error instanceof Error ? error : new Error(String(error)) });
      } finally {
        if (this.operationEpoch === operationEpoch) {
          this.publishInvocation('');
          this.setStage('idle');
          this.activeSessionId = null;
          params.onSettled?.(sessionId, settlement);
        }
      }
    })();
    return true;
  }

  private async createSession(draft: {
    onSessionCreated?: (sessionId: string) => void;
    onSessionUpsert?: (sessionId: string) => void;
  }): Promise<string | null> {
    const session = await this.api.createSession(this.config.agentId, { signal: this.abortController?.signal });
    this.abortController?.signal.throwIfAborted();
    const sessionId = session.SessionId || null;
    if (!sessionId) throw new Error('运行时未返回会话身份，请确认创建结果后重试。');
    this.activeSessionId = sessionId;
    draft.onSessionCreated?.(sessionId);
    draft.onSessionUpsert?.(sessionId);
    return sessionId;
  }

  private async getConversationBootstrap(
    sessionId: string,
  ): Promise<ConversationSurfaceBootstrap | null> {
    const client = this.config.conversationClient;
    if (!client) return null;
    try {
      return await client.getSurface(this.config.agentId, sessionId, {
        signal: this.abortController?.signal,
      });
    } catch (error) {
      // Absence is the only compatibility signal. A malformed contract,
      // network failure or server error must not silently bypass admission by
      // falling through to a different protocol.
      if (error instanceof ConversationClientError
        && error.code === 'conversation_http_error'
        && error.status === 404) {
        return null;
      }
      throw error;
    }
  }

  private async buildCanonicalConversationInput(
    bootstrap: ConversationSurfaceBootstrap,
    sessionId: string,
    invocationId: string,
    draft: {
      text: string;
      attachments: File[];
      executionMode?: RuntimeExecutionMode;
    },
  ): Promise<ConversationInput> {
    const parts: ConversationInputPart[] = [];
    const text = draft.text.trim();
    if (text) parts.push({ kind: 'text', text });

    for (const file of draft.attachments) {
      const capability = file.type.startsWith('image/')
        ? 'attachment.image'
        : 'attachment.file';
      if (!surfacePermitsInput(bootstrap.surface, capability)) {
        throw new ConversationClientError(
          'conversation_input_unsupported',
          'Conversation attachment is not declared by the active surface.',
          { capability },
        );
      }
    }
    if (draft.attachments.length > 0) {
      parts.push(...await this.uploadCanonicalAttachments(draft.attachments));
    }

    const thinkingMode = normalizeThinkingMode(this.config.thinkingMode);
    const input = buildConversationInput({
      inputId: `input:${invocationId}`,
      sessionId,
      idempotencyKey: `conversation:${invocationId}`,
      parts,
      ...(this.config.selectedModel
        && surfacePermitsInput(bootstrap.surface, 'model.select')
        ? { modelRef: this.config.selectedModel }
        : {}),
      ...(thinkingMode !== 'auto'
        && surfacePermitsInput(bootstrap.surface, 'reasoning.effort')
        ? { reasoning: thinkingMode }
        : {}),
      extensions: {
        ...(this.config.permissionMode
          && surfacePermitsInput(bootstrap.surface, 'approval')
          ? { 'ksadk.approval': this.config.permissionMode }
          : {}),
        ...(draft.executionMode === 'plan'
          ? { 'ksadk.collaboration': 'plan' }
          : {}),
        ...(draft.executionMode === 'goal' && text
          ? { 'ksadk.goal': text }
          : {}),
      },
    });
    return preflightConversationInput(bootstrap.surface, input);
  }

  private async uploadCanonicalAttachments(
    attachments: File[],
  ): Promise<ConversationInputPart[]> {
    this.setStage('uploading-files');
    const parts: ConversationInputPart[] = [];
    for (const file of attachments) {
      if (file.size > 100 * 1024 * 1024) {
        throw new ConversationClientError(
          'conversation_input_unsupported',
          'Conversation attachment exceeds the Hosted UI upload limit.',
          {
            capability: file.type.startsWith('image/')
              ? 'attachment.image'
              : 'attachment.file',
          },
        );
      }
      const formData = new FormData();
      formData.append('file', file);
      formData.append('AgentId', this.config.agentId);
      let uploadData;
      try {
        uploadData = await this.api.uploadFile(formData, {
          signal: this.abortController?.signal,
        });
      } catch (cause) {
        throw new ConversationClientError(
          'conversation_http_error',
          'Conversation attachment upload failed.',
          { cause },
        );
      }
      const attachmentRef = uploadData?.FileData?.fileUri;
      if (!attachmentRef) {
        throw new ConversationClientError(
          'conversation_contract_mismatch',
          'Conversation attachment upload did not return an attachment reference.',
        );
      }
      parts.push({
        kind: 'attachment',
        attachmentRef,
        mediaType: uploadData.FileData.mimeType || file.type || 'application/octet-stream',
        name: uploadData.FileData.displayName || file.name,
      });
    }
    return parts;
  }

  private async prepareFiles(
    files: File[], agui: boolean, references: boolean, signal: AbortSignal,
    sessionId: string, previousUploads?: WeakMap<File, PartialUpload>,
  ) {
    const entries = new WeakMap<File, PartialUpload>();
    const fileParts: Array<Record<string, unknown>> = [];
    const aguiParts: InputContent[] = [];
    if (!files.length) return { fileParts, aguiParts };
    this.setStage('uploading-files');
    // Hosted Kernel RunAgent counts uploaded references only. Images on
    // that transport stay inline, and local/legacy servers have their own limits.
    const hostedKernel = this.config.hostedRuntime && this.config.kernelSessionEventsEnabled
      && this.config.hostedChatTransport?.Runtime === 'ksadk';
    const limited = agui ? files : hostedKernel ? files.filter(file => !file.type.startsWith('image/')) : [];
    if (limited.length > 16 || limited.reduce((n, file) => n + file.size, 0) > 20_000_000) {
      throw new Error(agui
        ? '本轮最多支持 16 个附件，合计不超过 20 MB。请调整后再发送。'
        : '本轮最多支持 16 个非图片文件，合计不超过 20 MB。请调整后再发送。');
    }
    for (const file of files) {
      const invalidName = /[/\\]/.test(file.name) || Array.from(file.name).some(char => {
        const code = char.charCodeAt(0);
        return code < 32 || code === 127;
      });
      if (!file.size || file.size > 100 * 1024 * 1024 || invalidName) {
        throw new Error(`附件 ${file.name} 为空、名称无效或超过 100 MB，本轮未发送。`);
      }
    }
    const hostedReferences = agui
      ? references && this.config.hostedRuntime && this.config.kernelSessionEventsEnabled
      : hostedKernel;
    if (hostedReferences) {
      for (const file of limited) {
        signal.throwIfAborted();
        await checkHostedAttachmentHeader(file);
      }
    }
    for (const file of files) {
      signal.throwIfAborted();
      const image = file.type.startsWith('image/');
      const type = image ? 'image' : 'document';
      const metadata = { filename: file.name };
      try {
        if (agui ? !references : image) {
          const url = await this.imageFileToDataUrl(file);
          signal.throwIfAborted();
          if (agui) {
            aguiParts.push({ type, metadata, source: {
              type: 'data', mimeType: file.type || 'application/octet-stream', value: url.slice(url.indexOf(',') + 1),
            } });
          } else fileParts.push({ type: 'input_image', image_url: url });
          continue;
        }
        const prior = previousUploads?.get(file);
        const age = prior ? Date.now() - prior.uploadedAt : 0;
        let uploaded = prior && age >= 0 && age < UPLOAD_RETRY_WINDOW_MS ? prior : undefined;
        if (!uploaded) {
          const data = new FormData();
          data.append('file', file);
          data.append('AgentId', this.config.agentId);
          const result = (await this.api.uploadFile(data, { signal }))?.FileData;
          signal.throwIfAborted();
          if (!result?.fileUri || (agui && !HOSTED_UPLOAD.test(result.fileUri))) {
            throw new Error('上传服务未返回有效引用。');
          }
          uploaded = { fileUri: result.fileUri, displayName: result.displayName, uploadedAt: Date.now() };
        }
        const uri = uploaded.fileUri;
        if (HOSTED_UPLOAD.test(uri)) entries.set(file, uploaded);
        if (agui) aguiParts.push({ type, metadata, source: { type: 'file', value: uri } });
        else fileParts.push({ type: 'input_file', filename: uploaded.displayName || file.name, file_url: uri });
      } catch {
        signal.throwIfAborted();
        this.retryUploads = { agentId: this.config.agentId, sessionId, agui, entries };
        throw new Error(`附件 ${file.name} 读取或上传失败，本轮未发送。请重试或移除该附件。`);
      }
    }
    return { fileParts, aguiParts };
  }

  private async imageFileToDataUrl(file: File): Promise<string> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let binary = '';
    const chunkSize = 0x8000;
    for (let offset = 0; offset < bytes.length; offset += chunkSize) {
      binary += String.fromCharCode(...bytes.subarray(offset, offset + chunkSize));
    }
    return `data:${file.type || 'application/octet-stream'};base64,${btoa(binary)}`;
  }

  private buildRequestBody(
    sessionId: string,
    apiFormat: RuntimeApiFormat,
    isResponsesResume: boolean,
    draft: {
      text: string;
      responsesInput?: unknown;
      previousResponseId?: string;
      executionMode?: RuntimeExecutionMode;
    },
    fileParts: Array<Record<string, unknown>>,
    invocationId: string,
  ): Record<string, unknown> {
    const executionMetadata = this.buildExecutionMetadata(draft);
    const framework = this.config.agentFramework.trim().toLowerCase();
    const approvalMode = this.config.hostedChatTransport?.Runtime === 'dsh'
      ? this.config.dshApprovalMode : this.config.permissionMode || 'risk';
    const extensions: Record<string, unknown> = {};
    if (this.config.kernelSessionEventsEnabled && this.config.presentationProfile === 'agent-block-v1') {
      extensions['ksadk.presentation'] = { profile: 'agent-block-v1' };
    }
    const declared = this.config.mcpAuthorization;
    if (framework === 'langgraph'
      && declared?.schema === MCP_AUTHORIZATION_CAPABILITY.schema
      && declared.digest === MCP_AUTHORIZATION_CAPABILITY.digest) {
      extensions['mcp.authorization'] = MCP_AUTHORIZATION_CAPABILITY;
    }
    const body: Record<string, unknown> = {
      AgentId: this.config.agentId,
      SessionId: sessionId,
      InvocationId: invocationId,
      Stream: true,
      ...(isReplayableDshTransport(this.config.hostedChatTransport) ? { ContinueOnDisconnect: true } : {}),
      ...(this.config.kernelSessionEventsEnabled ? { Background: true } : {}),
      ...(Object.keys(extensions).length ? { Extensions: extensions } : {}),
      ApiFormat: apiFormat,
      Model: this.config.selectedModel || undefined,
      // KSXC resolves the chosen ID from the caller's enterprise catalog.
      ...(framework !== 'ksxc' && this.config.selectedModelMetadata
        ? {ModelMetadata: this.config.selectedModelMetadata} : {}),
      ModelOptions: buildModelOptionsFromThinkingMode(normalizeThinkingMode(this.config.thinkingMode)),
      // Keep client-selected permission semantics namespaced as runtime controls;
      // the server can validate them and still apply a stricter deployment policy.
      Metadata: {
        agentengine: {
          ...(approvalMode ? { tool_approval_mode: approvalMode } : {}),
          // Execution sandbox tier: the runtime clamps it to its own declaration,
          // Server admission validates it, and the Gateway carries it as a
          // trusted header (never body metadata the runtime trusts directly).
          ...executionPermissionMetadata(
            useExecutionPermissionStore.getState().modeFor(this.config.agentId),
          ),
          ...executionMetadata,
        },
      },
    };

    if (!isResponsesResume) {
      const text = draft.text.trim();
      const parts = text || !fileParts.length ? [{ type: 'input_text', text }, ...fileParts] : fileParts;
      if (apiFormat === 'responses') {
        body.ResponsesInput = [{ role: 'user', content: parts }];
      }
      body.Messages = [{ role: 'user', content: parts }];
    } else {
      body.ResponsesInput = draft.responsesInput;
      body.PreviousResponseId = draft.previousResponseId;
    }
    return body;
  }

  private buildExecutionMetadata(
    draft: { text: string; executionMode?: RuntimeExecutionMode },
  ): Record<string, string> {
    const mode = draft.executionMode;
    if (!mode) return {};
    const capability = this.config.runtimeCapabilityMatrix?.[mode];
    if (!capability?.supported || capability.mode === 'unavailable') return {};
    if (mode === 'plan') return { collaboration_mode: 'plan' };
    if (mode === 'goal') {
      const objective = draft.text.trim();
      return objective
        ? { collaboration_mode: 'default', goal_objective: objective }
        : {};
    }
    return {};
  }

  /**
   * Consume an AgentKernel run: the receipt proved the durable enqueue; the
   * run output arrives on SubscribeSessionEvents as raw kernel frames which
   * are translated to legacy SessionEventRecords (dispatcher handles the
   * message merge + interaction ingestion). Reconnects resume from the last
   * observed kernel seq.
   */
  private async consumeKernelRunEvents(
    sessionId: string,
    receipt: import('../stream/kernel-events.js').KernelRunReceipt,
    onInvocationCreated?: (runId: string) => void,
    requestedProfile: 'flat-v1' | 'agent-block-v1' = 'flat-v1',
    replacingAgui?: { invocationId: string; optimisticMessageId?: string },
  ): Promise<StreamConsumeResult> {
    if (receipt.status === 'rejected' || receipt.status === 'unsupported') {
      this.setStage('error');
      this.emit({
        type: 'error',
        error: new Error(receipt.error?.message || `运行提交被拒绝（${receipt.status}）`),
      });
      return { terminalStatus: 'failed' };
    }
    if (receipt.status === 'queue_full') {
      this.setStage('error');
      this.emit({ type: 'rate_limited', message: '运行队列已满，请稍后重试' });
      return { terminalStatus: 'failed' };
    }
    // accepted / duplicate / persistence_uncertain: the run is (very likely)
    // durable on the kernel; watch the event stream for its outcome.
    if (receipt.status === 'persistence_uncertain') {
      this.emit({
        type: 'system_message',
        content: '提交结果未知，正在从事件流确认运行状态…',
      });
    }

    this.emit({ type: 'activity', phase: '已提交运行，订阅事件流', status: 'running', countEvent: false });

    const translator = new KernelRunEventTranslator(sessionId);
    const profile = requestedProfile === 'agent-block-v1' && receipt.presentationProfile === 'agent-block-v1'
      ? 'agent-block-v1' : 'flat-v1';
    const canonical = new RuntimeConversationIngress(sessionId, undefined, profile);
    // Inbox acceptedSeq is not a SessionEvent cursor. Scope replay to the
    // admitted command before considering any older run's terminal facts.
    const scopedCommand = this.config.kernelCommandEventsEnabled ? receipt.commandId || undefined : undefined;
    if (this.config.kernelCommandEventsEnabled && !scopedCommand) {
      this.emit({ type: 'error', error: new Error('运行回执缺少命令身份，无法安全订阅本轮输出。') });
      return { terminalStatus: 'failed' };
    }
    // Command-scoped admission starts at its committed run binding, including
    // duplicate receipts. acceptedSeq belongs to the Inbox, never this cursor.
    let commandSeen = Boolean(scopedCommand) || !receipt.commandId;
    let kernelRunId = receipt.runId || '';
    if (kernelRunId) {
      this.publishInvocation(kernelRunId);
      onInvocationCreated?.(kernelRunId);
    }
    let terminalStatus: string | undefined;
    let consecutiveErrors = 0;
    const maxConsecutiveErrors = 6;
    let waitingForStream = false;
    const pendingInteractions = new Set<string>();
    let waitingForInput = false;
    const signal = this.abortController?.signal;
    if (!signal) return { outcomeUnknown: true };

    // A read can contain hundreds of text events. Apply and forward every
    // event, but copy the accumulated transcript only at visible boundaries.
    let pendingCursor: number | undefined;
    let sentFirstText = false;
    const flushTranscript = (countEvent = false) => {
      if (pendingCursor === undefined) return;
      const cursor = pendingCursor;
      pendingCursor = undefined;
      const state = canonical.snapshot();
      this.emit({
        type: 'conversation_snapshot', sessionId, countEvent,
        result: { state, presentation: projectConversationItems(state, { profile }), runId: kernelRunId, cursor },
        replacesInvocationId: replacingAgui?.invocationId,
        optimisticMessageId: replacingAgui?.optimisticMessageId,
      });
    };

    while (terminalStatus === undefined && consecutiveErrors < maxConsecutiveErrors) {
      let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      let detach: (() => void) | undefined;
      try {
        if (replacingAgui) await waitWhileOffline(signal);
        if (signal.aborted) return { terminalStatus: 'cancelled' };
        const afterSeq = this.lastSeqId;
        const stream = await this.api.subscribeSessionEvents(
          sessionId,
          afterSeq,
          { signal, ...(scopedCommand ? { commandId: scopedCommand } : {}) },
        );
        consecutiveErrors = 0;
        reader = stream.getReader();
        detach = cancelReaderOnAbort(reader, signal);
        const decoder = new TextDecoder();
        let buffer = '';
        while (terminalStatus === undefined) {
          const { value, done } = await reader.read();
          if (signal.aborted) return { terminalStatus: 'cancelled' };
          if (done) break;
          buffer += decoder.decode(value, { stream: true });
          const split = splitSseBuffer(buffer);
          buffer = split.remainder;
          for (const chunk of split.chunks) {
            if (terminalStatus !== undefined) break;
            if (!chunk.trim()) continue;
            for (const transportEvent of parseSseChunk(chunk)) {
              const frame = transportEvent.data as Record<string, unknown> | undefined;
              if (frame?.session_id && frame.session_id !== sessionId) continue;
              if (frame?.run_id && kernelRunId && frame.run_id !== kernelRunId) continue;
              if (waitingForStream && (transportEvent.eventName === '__ping__'
                || (transportEvent.data && typeof transportEvent.data === 'object'))) {
                waitingForStream = false;
                this.emit({ type: 'activity', phase: '正在处理', status: 'running', countEvent: false });
              }
              if (!frame || typeof frame !== 'object') continue;
              const transcriptOwned = frame.schema_version === 2 && frame.family === 'runtime';
              const message = transcriptOwned && frame.item_kind === 'message'
                && String(frame.event_type).startsWith('item.');
              if (!message) flushTranscript();
              const seq = Number(frame.seq);
              if (Number.isFinite(seq) && seq > 0) {
                if (seq <= this.lastSeqId) continue;
                this.recordCursor(seq);
              }
              if (!commandSeen) {
                commandSeen = frame.event_type === 'control.command_accepted'
                  && frame.command_id === receipt.commandId;
                continue;
              }
              if (String(frame.event_type).startsWith('run.') && isNonPublicRunFrame(frame)) continue;
              const frameRunId = String(frame.run_id || '');
              if (!kernelRunId && frameRunId) {
                kernelRunId = frameRunId;
                this.publishInvocation(kernelRunId);
                onInvocationCreated?.(kernelRunId);
              }
              if (isInputInterrupt(frame) && !frame.interaction_id) waitingForInput = true;
              if (frame.event_type === 'run.resumed') waitingForInput = false;
              if (String(frame.event_type).startsWith('mcp.authorization.')) {
                const auth = (frame.payload ?? frame) as Record<string, unknown>;
                const id = String(auth.wait_id || '');
                if (id && ['resumed', 'cancelled', 'expired', 'failed'].includes(String(auth.status))) pendingInteractions.delete(id);
                else if (id) pendingInteractions.add(id);
              }
              if (frame.family === 'interaction'  && typeof frame.interaction_id === 'string') {
                if (frame.event_type === 'interaction.requested') pendingInteractions.add(frame.interaction_id);
                else if (['interaction.resolved', 'interaction.cancelled', 'interaction.expired']
                  .includes(String(frame.event_type))) {
                  pendingInteractions.delete(frame.interaction_id);
                  waitingForInput = false;
                }
              }
              const item = transcriptOwned ? canonical.apply(frame) : null;
              const record = translator.translate(frame);
              if (item) {
                pendingCursor = this.lastSeqId;
                // stream_event owns the activity count when there is a
                // translated record. Network chunking must not change it.
                if (!record || !message || item.kind !== 'assistant_text') {
                  flushTranscript(!record);
                } else if (!sentFirstText && item.visibility === 'public' && item.payload.text) {
                  sentFirstText = true;
                  flushTranscript();
                }
              }
              if (!record) continue;
              // Preserve every record for lifecycle, approval and cursor consumers.
              // Rebuilding v2 text through the legacy path can resurrect a draft
              // immediately after its canonical terminal snapshot removed it.
              this.emit({ type: 'stream_event', event: record as SessionEventRecord, sessionId, transcriptOwned });
              if (record.EventType === 'run_status') {
                const status = String(
                  (record.Content as { status?: unknown } | undefined)?.status || '',
                ).toLowerCase();
                // The translator filters companion interrupts. A real stop
                // owns the rest of this read, including batched SSE frames.
                if (TERMINAL_RUN_STATUSES.has(status)) {
                  terminalStatus = status === 'canceled' ? 'cancelled' : status;
                  break;
                }
              }
            }
          }
          flushTranscript();
        }
        if (terminalStatus === undefined) {
          if (waitingForInput || (replacingAgui && pendingInteractions.size)) return { awaitingInput: true };
          // Kernel subscriptions replay the backlog and close; poll until the
          // run reaches a terminal state (it may wait on an interaction).
          await waitForRunReconnect(3000, signal);
        }
      } catch (error) {
        flushTranscript();
        if (error instanceof CancelledError || signal.aborted
          || (error instanceof DOMException && error.name === 'AbortError')) {
          return { terminalStatus: 'cancelled' };
        }
        if (scopedCommand && error instanceof ApiError && error.code === 409
          && (error.detail as { Data?: { ReasonCode?: string } } | undefined)?.Data?.ReasonCode === 'KERNEL_COMMAND_PENDING') {
          waitingForStream = true;
          this.emit({ type: 'activity', phase: '运行已入队，等待执行', status: 'waiting', countEvent: false });
          await waitForRunReconnect(1000, signal);
          if (signal.aborted) return { terminalStatus: 'cancelled' };
          continue;
        }
        if (error instanceof ApiError && error.code >= 400 && error.code < 500 && error.code !== 429) {
          this.emit({ type: 'error', error });
          return { terminalStatus: 'failed' };
        }
        consecutiveErrors += 1;
        if (consecutiveErrors >= maxConsecutiveErrors) break;
        waitingForStream = true;
        this.emit({ type: 'activity', phase: '网络异常，尝试重连', status: 'waiting', countEvent: false });
        await waitForRunReconnect(800 * consecutiveErrors, signal);
      } finally {
        // A durable terminal or local disconnect must also release its HTTP
        // subscription, including when the upstream remains open for heartbeats.
        detach?.();
        void reader?.cancel().catch(() => {});
      }
    }
    if (terminalStatus !== undefined) return { terminalStatus };
    // Exhausting transport retries is not an authoritative run failure.
    // A saved actionable wait proves delivery; otherwise retain uncertainty.
    return waitingForInput || pendingInteractions.size ? { awaitingInput: true } : { outcomeUnknown: true };
  }

  private async consumeStream(
    stream: ReadableStream<Uint8Array>,
    protocol: StreamProtocol,
    messageId: string,
    invocationId?: string,
  ): Promise<StreamConsumeResult> {
    const sessionId = this.activeSessionId;
    const protocolState = protocol.createState((id, runId) =>
      Boolean(sessionId && sharedInteractionStore.isClosed(sessionId, id, runId)));
    const reader = stream.getReader();
    const signal = this.abortController?.signal;
    const detach = cancelReaderOnAbort(reader, signal);
    const decoder = new TextDecoder();
    let buffer = '';
    let messageCreated = false;
    let receivedByteCount = 0;
    let terminalStatus: string | undefined;
    const pendingApprovals = new Set<string>();
    const result = (): StreamConsumeResult => ({
      terminalStatus,
      awaitingInput: pendingApprovals.size > 0 && (!terminalStatus || terminalStatus === 'incomplete'),
    });

    try {
      while (true) {
        let packet: ReadableStreamReadResult<Uint8Array>;
        try {
          packet = await reader.read();
        } catch (error) {
          // A broken transport while draining optional compaction must
          // not discard the already committed answer.
          if (terminalStatus !== 'completed') throw error;
          this.failCompaction();
          return result();
        }
        signal?.throwIfAborted();
        const { value, done } = packet;
        if (done) break;
        receivedByteCount += value.byteLength;
        if (!messageCreated) {
          messageCreated = true;
          this.emit({ type: 'assistant_message_created', messageId, invocationId });
        }

        buffer += decoder.decode(value, { stream: true });
        const { chunks, remainder } = splitSseBuffer(buffer);
        buffer = remainder;

        for (const chunk of chunks) {
          if (!chunk.trim()) continue;

          if (this.isCompactionChunk(chunk)) {
            const events = parseSseChunk(chunk);
            for (const ev of events) {
              if (ev.eventName.startsWith('response.compaction')) {
                this.upsertCompactionMessage({ ...(ev.data as Record<string, unknown>), phase: ev.eventName.split('.').pop() });
              }
            }
            continue;
          }

          const events = parseSseChunk(chunk);
          let shouldStop = false;

          for (const event of events) {
            if (event.eventName === '__done__') {
              shouldStop = true;
              continue;
            }

            // Completion may be followed by compaction frames. Keep draining
            // the stream without letting a late delta change the settled turn.
            if (terminalStatus && protocol.id === 'responses') continue;
            const activity = activityForTransportEvent(event.eventName, event.data);
            if (activity) this.emit({ type: 'activity', ...activity });

            const actions = protocol.parse(event, protocolState);
            for (const action of actions) {
              if (action.type === 'approval_request') pendingApprovals.add(action.approvalRequestId);
              if (action.type === 'canonical_interaction') pendingApprovals.add(action.interactionId);
              if (action.type === 'approval_resolved') pendingApprovals.delete(action.approvalRequestId);
              // End this Response without closing the run or expiring its
              // approval. The user's next decision starts a new Response.
              if (action.type === 'terminal' && action.awaitingInput && pendingApprovals.size) {
                void reader.cancel().catch(() => {});
                return { awaitingInput: true };
              }
              this.dispatchAction(action, messageId);
              if (action.type === 'terminal') terminalStatus = action.status;
            }

            if (shouldStopReadingRunStream(actions as Array<{ type: string; status?: string }>)) {
              shouldStop = true;
              const terminalAction = actions.find((action) => action.type === 'terminal');
              terminalStatus = terminalAction && 'status' in terminalAction
                ? String(terminalAction.status || '')
                : undefined;
            }
          }

          if (shouldStop) {
            reader.cancel().catch(() => {});
            return result();
          }
        }
      }
    } finally {
      detach();
    }

    if (receivedByteCount === 0) {
      throw new Error('运行时返回了空响应流，请稍后重试；若问题持续，请检查运行时状态。');
    }

    if (terminalStatus || pendingApprovals.size > 0) return result();
    throw new TypeError('运行时连接已结束，但尚未收到执行终态；请查询原任务状态。');
  }

  private isCompactionChunk(chunk: string): boolean {
    return chunk.includes('response.compaction.start') || chunk.includes('response.compaction.done') || chunk.includes('response.compaction.failed');
  }

  private dispatchAction(action: StreamAction, messageId: string) {
    switch (action.type) {
      case 'canonical_interaction':
        this.emit({ type: 'stream_event', event: action.event, sessionId: action.event.SessionId });
        break;
      case 'text_delta':
        this.emit({ type: 'text_delta', messageId, delta: action.text, ...(action.itemId != null && { itemId: action.itemId }) });
        break;
      case 'text_replace':
      case 'text_final':
        this.emit({ ...action, messageId });
        break;
      case 'reasoning_delta':
        this.emit({ type: 'reasoning_delta', messageId, delta: action.text, ...(action.itemId && { itemId: action.itemId }) });
        break;
      case 'reasoning_snapshot':
      case 'tool_upsert':
      case 'tool_result':
        this.emit({ ...action, messageId });
        break;
      case 'approval_request':
        this.emit({
          type: 'approval_requested',
          messageId,
          approvalRequestId: action.approvalRequestId,
          previousResponseId: action.previousResponseId,
          protocol: 'responses',
          runId: action.runId,
          name: action.name || '人工确认',
          args: action.args || '',
          message: action.message,
        });
        break;
      case 'approval_resolved':
        this.emit({
          type: 'approval_resolved',
          approvalRequestId: action.approvalRequestId,
          decision: action.decision,
          revision: action.revision,
        });
        break;
      case 'question_request':
        this.emit({
          type: 'question_requested',
          messageId,
          questionId: action.questionId,
          questions: action.questions,
          runId: action.runId,
        });
        break;
      case 'question_resolved':
        this.emit({
          type: 'question_resolved',
          questionId: action.questionId,
          answers: action.answers,
          revision: action.revision,
        });
        break;
      case 'incomplete':
        // 审批暂停已由对应的 tool_upsert(status=paused) 呈现在工具行中。
        // 这里不再额外追加系统消息，以免把同一次审批拆成突兀的全宽提示卡。
        break;
      case 'failed':
        this.emit({ type: 'text_final', messageId, text: `生成失败：${action.message}` });
        break;
      case 'terminal':
        this.emit({ type: 'terminal', status: action.status, messageId,
          ...(action.outcomeUnknown && { outcomeUnknown: true }) });
        break;
      case 'compaction':
        this.emit({ type: 'compaction', phase: action.phase, trigger: action.trigger, compactedUntilSeqId: action.compactedUntilSeqId });
        break;
      case 'a2ui_surface_begin':
        this.emit({ type: 'a2ui_surface_begin', runId: this.invocationId || messageId, surfaceId: action.surfaceId, surface: action.surface });
        break;
      case 'a2ui_surface_update':
        this.emit({ type: 'a2ui_surface_update', runId: this.invocationId || messageId, surfaceId: action.surfaceId, surface: action.surface });
        break;
      case 'a2ui_surface_end':
        this.emit({ type: 'a2ui_surface_end', runId: this.invocationId || messageId, surfaceId: action.surfaceId });
        break;
      case 'a2ui_interaction':
        this.emit({ type: 'a2ui_interaction', runId: this.invocationId || messageId, surfaceId: action.surfaceId, interactionId: action.interactionId, kind: action.kind, inputSchema: action.inputSchema });
        break;
    }
  }

  private upsertCompactionMessage(payload: Record<string, unknown>) {
    const eventPhase =
      typeof payload.eventName === 'string'
        ? payload.eventName.split('.').pop()
        : undefined;
    const phase = String(payload.phase || eventPhase || 'start');
    this.emit({
      type: 'compaction',
      phase,
      trigger: payload.trigger ? String(payload.trigger) : undefined,
      compactedUntilSeqId: payload.compacted_until_seq_id ? Number(payload.compacted_until_seq_id) : undefined,
    });
    if (phase !== 'start') {
      this.activeCompactionId = null;
    }
  }

  private failCompaction() {
    if (this.activeCompactionId) {
      this.emit({ type: 'compaction', phase: 'failed' });
      this.activeCompactionId = null;
    }
  }
}
