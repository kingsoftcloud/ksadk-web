import type { RuntimeApiFormat } from '../../types/api.js';
import type { AgentControlError, AgentControlReceipt } from '../../types/agent-control.js';
import type { HostedChatTransport } from '../../types/api.js';
import type { ModelCatalogItem } from '../../components/chat/types.js';
import type { UiCapabilities } from '../../types/capabilities.js';
import type { RuntimeCapabilityMatrix } from '../../types/agent-control.js';
import type {
  ConversationClient,
  ConversationStreamResult,
} from '../conversation/types.js';

export type RunStage =
  | 'idle' | 'creating-session' | 'uploading-files'
  | 'connecting' | 'streaming' | 'stopping'
  | 'completing' | 'recovering' | 'error'
  | 'cancelled';

/** Default approval policy applied to a newly started conversation run. */
export type PermissionMode = 'ask' | 'risk' | 'full';
/**
 * User-selectable execution controls.
 *
 * A runtime's agent loop is its internal execution machinery, not a turn mode.
 * Only Plan and Goal have distinct public request semantics.
 */
export type RuntimeExecutionMode = 'plan' | 'goal';

export type RunEvent =
  | { type: 'stage_changed'; stage: RunStage; sessionId?: string | null }
  | {
      type: 'activity';
      sessionId?: string | null;
      phase: string;
      source?: 'run' | 'restore';
      status?: 'connecting' | 'running' | 'waiting' | 'stopped' | 'completed' | 'failed';
      detail?: string;
      countEvent?: boolean;
    }
  | { type: 'user_message_added'; messageId: string; sessionId?: string | null }
  | { type: 'feedback_target'; sessionId: string; invocationId: string; messageId?: string; eventId?: string; responseId: string }
  | { type: 'assistant_message_created'; messageId: string; invocationId?: string; sessionId?: string | null }
  | { type: 'run_identity_bound'; sessionId: string; previousInvocationId: string; invocationId: string }
  | { type: 'text_delta'; messageId: string; delta: string; itemId?: string | number; sessionId?: string | null }
  | { type: 'text_replace'; messageId: string; text: string; itemId?: string | number; sessionId?: string | null }
  | { type: 'text_final'; messageId: string; text: string; itemId?: string | number; sessionId?: string | null }
  | { type: 'reasoning_delta'; messageId: string; delta: string; itemId?: string; sessionId?: string | null }
  | { type: 'reasoning_snapshot'; messageId: string; text: string; itemId: string; sessionId?: string | null }
  | { type: 'tool_upsert'; messageId: string; name: string; callId?: string; args: string; status: string; extra?: Record<string, unknown>; sessionId?: string | null }
  | { type: 'tool_result'; failed?: boolean; messageId: string; name: string; callId?: string; output: string; sessionId?: string | null }
  | {
      type: 'approval_requested';
      messageId: string;
      approvalRequestId: string;
      protocol: 'ag-ui' | 'responses';
      requestSchema?: Record<string, unknown> | null;
      name: string;
      args: string;
      message?: string;
      approvalLevel?: string;
      previousResponseId?: string;
      runId?: string;
      sessionId?: string | null;
    }
  | { type: 'interaction_submit_rejected'; interactionId: string; message: string; sessionId?: string | null }
  | {
      type: 'approval_resolved';
      approvalRequestId: string;
      decision: 'approved' | 'rejected' | 'cancelled';
      revision?: number;
      sessionId?: string | null;
    }
  | {
      type: 'question_requested';
      messageId: string;
      questionId: string;
      questions: Array<Record<string, unknown>>;
      runId?: string;
      sessionId?: string | null;
    }
  | {
      type: 'question_resolved';
      questionId: string;
      answers: Record<string, unknown>;
      revision?: number;
      sessionId?: string | null;
    }
  | { type: 'compaction'; phase: string; trigger?: string; compactedUntilSeqId?: number; sessionId?: string | null }
  | { type: 'system_message'; content: string; sessionId?: string | null }
  | { type: 'stream_ended'; sessionId?: string | null; runId?: string | null; notice?: string }
  | { type: 'error'; error: Error; sessionId?: string | null; unsentAttachments?: boolean;
      runId?: string; outcomeUnknown?: boolean; transcriptOwned?: boolean }
  | { type: 'rate_limited'; retryAfterSec?: number; message?: string; sessionId?: string | null }
  | { type: 'terminal'; status: string; sessionId?: string | null;
      runId?: string; messageId?: string; outcomeUnknown?: boolean }
  | { type: 'stream_event'; transcriptOwned?: boolean; event: import('../../types/session-events.js').SessionEventRecord; sessionId?: string | null }
  | { type: 'conversation_snapshot'; result: ConversationStreamResult; sessionId?: string | null; optimisticMessageId?: string; replacesInvocationId?: string; countEvent?: boolean }
  | { type: 'a2ui_surface_begin'; surfaceId: string; surface: import('../stream/types.js').A2UISurface; runId?: string; sessionId?: string | null }
  | { type: 'a2ui_surface_update'; surfaceId: string; surface: import('../stream/types.js').A2UISurface; runId?: string; sessionId?: string | null }
  | { type: 'a2ui_surface_end'; surfaceId: string; runId?: string; sessionId?: string | null }
  | { type: 'a2ui_interaction'; surfaceId: string; interactionId: string; kind: string; inputSchema: Record<string, unknown>; runId?: string; sessionId?: string | null }
  | {
      type: 'agui_activity';
      /** Original logical run, distinct from a resume request's wire run id. */
      runId?: string;
      batchId?: string;
      interactionId?: string;
      messageId: string;
      surfaceId: string;
      messages: Array<Record<string, unknown>>;
      sessionId?: string | null;
    };

export type RunEngineConfig = {
  a2uiCatalogRegistry?: import('../a2ui/registry.js').A2uiCatalogRegistry;
  agentId: string;
  apiFormats: RuntimeApiFormat[];
  agentFramework: string;
  selectedModel: string;
  selectedModelMetadata?: ModelCatalogItem | null;
  thinkingMode: string;
  mcpAuthorization?: UiCapabilities['McpAuthorization'];
  dshApprovalMode?: PermissionMode;
  permissionMode?: PermissionMode;
  runtimeCapabilityMatrix?: RuntimeCapabilityMatrix;
  hostedRuntime?: boolean;
  hostedChatTransport?: HostedChatTransport;
  /** Retained independently of new-chat preference for pending AG-UI forms. */
  aguiResumeTransport?: HostedChatTransport;
  checkpointResumePreviewEnabled?: boolean;
  /** RunAgent receipt + canonical SubscribeSessionEvents supported by this endpoint. */
  kernelSessionEventsEnabled?: boolean;
  kernelCommandEventsEnabled?: boolean;
  presentationProfile?: 'flat-v1' | 'agent-block-v1';
  /** Optional headless ConversationSurface/Input/Item v1 transport. */
  conversationClient?: ConversationClient;
};

export interface RunEngine {
  readonly activeInvocationId: string;
  updateConfig(config: RunEngineConfig): void;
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
  }): boolean;
  disconnect(): void;
  stop(): void;
  cancelRemote(invocationId: string): Promise<void>;
  resumeRun(params: {
    sessionId: string;
    invocationId: string;
    afterSeqId: number;
    onSessionReloadNeeded?: () => void;
  }): void;
  resumeCheckpoint(params: {
    sessionId: string;
    runId: string;
    checkpointId: string;
    resumeAttemptId?: string;
    onSettled?: (sessionId: string | null, outcome?: RunSettlement) => void;
  }): boolean;
  resumeAguiInterrupt(params: {
    sessionId?: string | null;
    interruptId: string;
    status: 'resolved' | 'cancelled';
    payload?: unknown;
    onSettled?: (sessionId: string | null, outcome?: RunSettlement) => void;
  }): boolean;
  readonly stage: RunStage;
  readonly controlState: RunControlState;
  submitControl(command: SubmitControlCommand): Promise<RunControlState>;
  retryControl(): Promise<RunControlState>;
  subscribe(listener: (event: RunEvent) => void): () => void;
}

export type RunSettlement = 'completed' | 'awaiting-input' | 'failed' | 'cancelled' | 'unknown';

/**
 * agent-kernel/v1 control surface state. `accepted`/`duplicate` receipts move
 * the run to queued — they never imply completion.
 */
export type RunControlPhase =
  | 'idle' | 'queued' | 'retryable' | 'unsupported' | 'confirming'
  | 'contract_mismatch' | 'rejected';

export type RunControlState = {
  phase: RunControlPhase;
  /** Idempotency key to reuse when retrying (queue_full/confirming). */
  retryKey?: string;
  /** Populated for unsupported/rejected receipts. */
  error?: AgentControlError | null;
  receipt?: AgentControlReceipt | null;
};

export type SubmitControlCommand = {
  command_type: 'enqueue' | 'steer' | 'inject' | 'interrupt' | 'pause' | 'resume' | 'submit_interaction';
  idempotency_key: string;
  payload: Record<string, unknown>;
};
