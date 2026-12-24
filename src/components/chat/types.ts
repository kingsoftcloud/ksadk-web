import type { ReadHistoryContent } from '../../utils/history-content.js';

export type MessageAttachment = {
  name: string;
  url: string;
  type: string;
  fileUri?: string;
  /** Optional provenance carried by generated conversation artifacts. */
  artifactId?: string;
  itemId?: string;
  runId?: string;
  sizeBytes?: number | null;
  status?: 'pending' | 'ready' | 'failed';
};

export type PreviewImageSize = {
  width: number;
  height: number;
};

type DeferredToolPayload = { key: string; read: ReadHistoryContent };

export type Message = {
  plan?: { steps?: import('../../core/conversation/plan.js').PlanStep[]; runEnded?: boolean };
  /** Fetch a body omitted from a bounded history page only when expanded. */
  readHistoryContent?: ReadHistoryContent;
  historyContentKey?: string;
  /** Latest segment in a joined history disclosure, stable when older pages arrive. */
  historyThinkingTailKey?: string;
  historyContentKind?: 'reasoning';
  historyDetails?: { seq: number; read: ReadHistoryContent }[];
  agentBlock?: {
    /** Sanitized excerpt of an explicitly public child text item, prepared by the shared projector. */
    summary?: string;
    item: import('../../core/conversation/types.js').ConversationItem;
    messages: Message[];
  };
  id: string;
  role: 'user' | 'model' | 'tool' | 'system' | 'a2ui';
  content: string;
  timestamp: number;
  /** Session event sequence; never a wall-clock timestamp or a run-local cursor. */
  historyOrder?: { seq: number; index?: number; group?: number };
  responseId?: string;
  invocationId?: string;
  commandId?: string;
  eventId?: string;
  traceId?: string;
  rootSpanId?: string;
  eventType?: string;
  /**
   * schema v2 runtime item identity. 存在时渲染/反馈按 runId/scopeId/itemId/partId
   * 归并,替代 v1 的文本启发式去重。
   */
  runId?: string;
  scopeId?: string;
  itemId?: string;
  partId?: string;
  status?: 'running' | 'completed' | 'failed' | 'cancelled';
  summary?: string;
  trigger?: string;
  compactedUntilSeqId?: number;
  historical?: boolean;
  reasoning?: string;
  reasoningSource?: import('../../core/run/blocks.js').ThinkingBlock['source'];
  /** Public compaction activity, never a private prompt or context snapshot. */
  contextActivity?: {
    status: 'running' | 'completed' | 'cancelled' | 'failed' | 'paused' | 'unknown';
    durationMs?: number;
    durationSource?: 'studio_observed';
  };
  /**
   * 有序 "思考-行动-思考-输出" 交错 blocks(照抄 Wegent wework)。
   * 存在时渲染层按数组顺序交错展示;为空则回退 reasoning/tools/content 旧渲染。
   */
  blocks?: import('../../core/run/blocks.js').ProcessingBlock[];
  a2ui?: {
    surfaceId: string;
    surface: import('../../core/stream/types.js').A2UISurface;
    pendingInteraction?: {
      interactionId: string;
      kind: string;
      inputSchema: Record<string, unknown>;
    };
    ended?: boolean;
  };
  aguiActivity?: {
    /** The actual source message, including while rendered as a standalone card. */
    originMessageId?: string;
    /** Original logical run, retained across a resumed transport attempt. */
    runId?: string;
    batchIds?: string[];
    interactionId?: string;
    surfaceId: string;
    messages: Array<Record<string, unknown>>;
  };
  aguiActivities?: Array<{
    originMessageId?: string;
    runId?: string;
    batchIds?: string[];
    interactionId?: string;
    surfaceId: string;
    messages: Array<Record<string, unknown>>;
  }>;
  tools?: {
    [name: string]: {
      name: string;
      /** Stable provider call identity used to join tool history to its approval. */
      callId?: string;
      args: string;
      output?: string;
      deferredArgs?: DeferredToolPayload;
      deferredOutput?: DeferredToolPayload;
      summary?: string;
      durationMs?: number;
      status: 'running' | 'completed' | 'error' | 'paused' | 'unknown';
      approvalRequestId?: string;
      previousResponseId?: string;
      serverLabel?: string;
      approvalStatus?: 'pending' | 'approved' | 'rejected' | 'cancelled';
      approvalProtocol?: 'responses' | 'ag-ui';
      approvalMessage?: string;
      approvalLevel?: string;
    };
  };
  attachments?: MessageAttachment[];
  feedbackWaiting?: boolean;
  feedbackRejected?: boolean;
  feedback?: {
    agentId?: string;
    sessionId?: string;
    responseId?: string;
    eventId?: string;
    rating: 'up' | 'down';
    comment?: string;
    traceId?: string;
    rootSpanId?: string;
    updatedAt?: string;
    pending?: boolean;
    error?: string;
  };
};

export type Session = {
  SessionId: string;
  Title?: string;
  TitleSource?: string;
  Summary?: string;
  FirstPrompt?: string;
  LastPrompt?: string;
  UpdatedAt?: string | number | null;
  ActiveRunStatus?: string;
  ActiveInvocationId?: string;
  Model?: {
    id?: string;
    display_name?: string;
    [key: string]: unknown;
  } | null;
  ContextUsage?: {
    used_tokens?: number;
    context_window_tokens?: number;
    percent?: number;
    [key: string]: unknown;
  } | null;
};

export type ModelCatalogItem = {
  id: string;
  display_name?: string;
  context_window_tokens?: number;
  max_output_tokens?: number;
  auto_compact_threshold_tokens?: number;
  auto_compact_threshold_percentage?: number;
  limits?: {
    context_window_tokens?: number;
    max_input_tokens?: number;
    max_output_tokens?: number;
    max_reasoning_tokens?: number;
    rpm?: number;
    tpm?: number;
  };
  capabilities?: {
    function_calling?: boolean;
    structured_output?: boolean;
    context_caching?: boolean;
    multimodal_input_image?: boolean;
    multimodal_input_video?: boolean;
    multimodal_input_file?: boolean;
  };
  pricing?: Record<string, string | number>;
  [key: string]: unknown;
};

export type ComposerContextIndicator = {
  label: string;
  phase?: 'default' | 'normal' | 'warning' | 'compressing';
  percent?: number;
  usedTokens?: number;
  contextWindowTokens?: number;
  contextWindowSource?: 'runtime' | 'model';
} | null;

export type WorkspaceFilesCapability = {
  Enabled: boolean;
  MaxUploadBytes: number;
  SupportsDelete: boolean;
  RootLabel: string;
  EntryAction?: string;
  UploadAction?: string;
  ContentPath?: string;
};

export type WorkspaceEntry = {
  Name: string;
  Path: string;
  Type: 'file' | 'directory';
  SizeBytes?: number | null;
  MimeType?: string | null;
  ModifiedAt?: string | null;
};
