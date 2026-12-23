/**
 * Provider-neutral conversation presentation contracts.
 *
 * These types mirror the frozen `conversation.ksadk.io/v1` wire contracts.
 * They contain no Studio state or provider-specific event names, so Hosted UI
 * and custom frontends can share the same decoding and replay semantics.
 */

export type ConversationCapabilityMode =
  | 'native'
  | 'translated'
  | 'degraded'
  | 'unavailable';

export type ConversationCapability = {
  name: string;
  mode: ConversationCapabilityMode;
  reason?: string | null;
};

export type ConversationSurface = {
  apiVersion: 'conversation.ksadk.io/v1';
  kind: 'ConversationSurface';
  surfaceId: string;
  sessionId: string;
  providerRef: string;
  inputs: ConversationCapability[];
  outputs: ConversationCapability[];
};

export type ConversationTextPart = {
  kind: 'text';
  text: string;
};

export type ConversationAttachmentPart = {
  kind: 'attachment';
  attachmentRef: string;
  mediaType: string;
  name?: string | null;
};

export type ConversationInputPart =
  | ConversationTextPart
  | ConversationAttachmentPart;

export type ConversationInput = {
  apiVersion: 'conversation.ksadk.io/v1';
  kind: 'ConversationInput';
  inputId: string;
  sessionId: string;
  idempotencyKey: string;
  parts: ConversationInputPart[];
  modelRef?: string | null;
  reasoning?: string | null;
  extensions?: Record<string, unknown>;
};

export type ConversationInputDraft = Omit<
  ConversationInput,
  'apiVersion' | 'kind'
> & {
  apiVersion?: 'conversation.ksadk.io/v1';
  kind?: 'ConversationInput';
};

export type ConversationSurfaceBootstrap = {
  buildId: string;
  surface: ConversationSurface;
};

export type ConversationItemKind =
  | 'user_message'
  | 'assistant_text'
  | 'reasoning'
  | 'agent'
  | 'tool_call'
  | 'approval'
  | 'progress'
  | 'plan'
  | 'goal'
  | 'artifact'
  | 'a2ui'
  | 'error'
  | 'unknown';

export type ConversationItemOperation = 'append' | 'replace' | 'completed';

export type ConversationItemLifecycle =
  | 'pending'
  | 'streaming'
  | 'completed'
  | 'failed';

export type ConversationItemVisibility = 'public' | 'internal' | 'hidden';

export type ConversationItem = {
  apiVersion: 'conversation.ksadk.io/v1';
  kindVersion: 1;
  itemId: string;
  parentItemId?: string | null;
  sourceEventIds: string[];
  sessionId: string;
  runId: string;
  kind: ConversationItemKind;
  operation: ConversationItemOperation;
  lifecycle: ConversationItemLifecycle;
  visibility: ConversationItemVisibility;
  payloadSchemaRef: string;
  payload: Record<string, unknown>;
  capabilityRef?: string | null;
  nativeRef: Record<string, unknown>;
};

export type ConversationItemReducerState = {
  /** Items remain in first-seen order. Equal text never collapses identities. */
  items: ConversationItem[];
  /** Serialized `(itemId, sourceEventId)` pairs used for reconnect replay. */
  appliedSources: string[];
  /** SDK-confirmed committed answer, present only on a successful runtime replay. */
  feedbackTarget?: { runId: string; eventId: string };
};

export type ConversationTextPresentation = {
  id: string;
  parentId: string | null;
  runId: string;
  kind: 'user_message' | 'assistant_text' | 'reasoning';
  text: string;
  lifecycle: ConversationItemLifecycle;
};

export type ConversationFallbackCard = {
  id: string;
  title: string;
  detail: string;
  failed: boolean;
};

export type ConversationArtifact = {
  /** Stable artifact identity from the provider, or the item identity fallback. */
  artifactId: string;
  /** Source item/run identities are retained for inspection and audit. */
  itemId: string;
  runId: string;
  sourceEventIds: string[];
  id: string;
  name: string;
  mimeType: string;
  sizeBytes?: number | null;
  status: 'pending' | 'ready' | 'failed';
  /** Only an absolute HTTP(S) URI without embedded credentials is clickable. */
  uri: string | null;
};

/**
 * One ordered renderer node. `key` is a presentation identity only: raw
 * RuntimeEvent-derived items remain represented by `sourceItemIds` for replay
 * and audit. A tool result may enrich the earlier tool-call node by callId.
 */
export type ConversationTimelineEntry = {
  key: string;
  item: ConversationItem;
  sourceItemIds: string[];
  children?: ConversationTimelineEntry[];
};

/**
 * Headless, renderer-ready data. This projection never executes item payloads
 * and deliberately retains item identities for text and reasoning content.
 */
export type ConversationPresentation = {
  /** Canonical visible order; renderers must not reconstruct it from groups. */
  timeline: ConversationTimelineEntry[];
  /**
   * Compatibility summaries for consumers that have not yet moved to
   * `timeline` / `textItems`. They never participate in identity reduction.
   */
  output: string;
  reasoning: string;
  textItems: ConversationTextPresentation[];
  toolItems: ConversationItem[];
  approvalItems: ConversationItem[];
  structuredInputItems: ConversationItem[];
  a2uiItems: ConversationItem[];
  artifacts: ConversationArtifact[];
  fallbacks: ConversationFallbackCard[];
  runId: string;
  /** Run identities with a root stop in this snapshot, including earlier turns. */
  terminalRunIds?: readonly string[];
  /** Compatibility summary. Use terminalReason to distinguish stopped runs. */
  terminalStatus?: 'completed' | 'failed';
  terminalReason?: 'completed' | 'failed' | 'cancelled' | 'interrupted';
};

export type ConversationProjectionOptions = {
  profile?: 'agent-block-v1' | 'flat-v1';
  /** Internal items are omitted from customer-facing surfaces by default. */
  includeInternal?: boolean;
};

export type ConversationClientErrorCode =
  | 'conversation_contract_mismatch'
  | 'conversation_input_unsupported'
  | 'conversation_session_mismatch'
  | 'conversation_http_error'
  | 'conversation_stream_error'
  | 'conversation_run_identity_missing'
  | 'conversation_reconnect_exhausted'
  | 'conversation_aborted';

export type ConversationClientErrorDetails = {
  status?: number;
  capability?: string;
  runId?: string;
  cursor?: number;
  cause?: unknown;
};

export type ConversationStreamResult = {
  cursor: number;
  runId: string;
  state: ConversationItemReducerState;
  presentation: ConversationPresentation;
};

export type ConversationStreamObserver = {
  onItem?: (item: ConversationItem) => void;
  onUpdate?: (result: ConversationStreamResult) => void;
};

export type ConversationFetch = (
  url: string,
  init?: RequestInit,
) => Promise<Response>;

export type ConversationClientOptions = {
  /** Explicit legacy adapter authority; must agree with agent.block capability when declared. */
  ingressLane?: 'native' | 'runtime';
  rendererCatalog?: import('./renderer-registry.js').TrustedRendererCatalog;
  fetch?: ConversationFetch;
  baseUrl?: string;
  maxReconnects?: number;
  sleep?: (delayMilliseconds: number) => Promise<void>;
  retryDelayMs?: (attempt: number) => number;
};

export type ConversationStreamTurnOptions = ConversationStreamObserver & {
  bootstrap: ConversationSurfaceBootstrap;
  input: ConversationInput;
  signal?: AbortSignal;
};

/** Minimal injectable transport used by Hosted UI and custom frontends. */
export interface ConversationClient {
  getSurface(
    agentId: string,
    sessionId: string,
    options?: { signal?: AbortSignal },
  ): Promise<ConversationSurfaceBootstrap>;
  streamTurn(options: ConversationStreamTurnOptions): Promise<ConversationStreamResult>;
}
