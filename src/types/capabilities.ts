import type {
  HostedChatTransport,
  HostedChatTransportProtocol,
  RuntimeApiFormat,
} from './api.js';
import type { RuntimeCapabilityMatrix } from './agent-control.js';

export type BuiltinToolCapability = {
  name: string;
  group: string;
  description?: string;
  risk_level: string;
  requires_approval: boolean;
  side_effects: string[];
  enabled: boolean;
  backend?: string;
  boundary?: string;
};

export type ApprovalPolicyCapability = {
  Modes: Array<'ask' | 'risk' | 'full'>;
  DefaultMode: 'ask' | 'risk' | 'full';
  RuntimeOverride: boolean;
  /** False when the deployment fixes the policy and the UI must not offer a selector. */
  Selectable?: boolean;
};

/** Execution sandbox tiers declared by the runtime (a different axis from approval). */
export type ExecutionPermissionMode = 'read-only' | 'workspace-write' | 'danger-full-access';

export type ExecutionPolicyCapability = {
  Modes: ExecutionPermissionMode[];
  DefaultMode?: ExecutionPermissionMode;
};

export type UiCapabilities = {
  /** Provider-declared presentation strategy; UI must not branch on engine names. */
  ConversationPresentation?: { Timeline?: 'standard' | 'compact' };
  /** Host may safely warm a provider binding without starting a run. */
  RuntimePrewarm?: boolean;
  Attachments?: boolean;
  Approval?: boolean;
  ApprovalPolicy?: ApprovalPolicyCapability;
  /** Present only when the runtime declares execution sandbox tiers. */
  ExecutionPolicy?: ExecutionPolicyCapability | null;
  Thinking?: boolean;
  ContextCompaction?: boolean;
  StopRun?: boolean;
  CancelSubmittedInteraction?: boolean;
  /** Explicit runtime support; absence never permits falling back to root cancellation. */
  scoped_cancel?: { supported: boolean };
  ResumeRun?: boolean;
  MCP?: boolean;
  HostedRuntime?: boolean;
  SessionRename?: boolean;
  HostedChat: {
    Enabled: boolean;
    ApiFormats: RuntimeApiFormat[];
    PreferredTransport: HostedChatTransportProtocol;
    Transports: HostedChatTransport[];
  };
  NativeDashboard: {
    Enabled: boolean;
    Href?: string | null;
    Label?: string | null;
  };
  NativeTerminal: {
    Enabled: boolean;
    Mode?: string | null;
    Protocol?: string | null;
    Path?: string | null;
  };
  RunLifecycle: {
    Enabled: boolean;
    Resume: boolean;
    Abort: boolean;
    Checkpoints: boolean;
    CheckpointResume: boolean;
    CheckpointResumePreview: boolean;
  };
  WorkspaceFiles?: boolean;
  BuiltinTools: BuiltinToolCapability[];
  /** agent-kernel/v1 Interaction capability (bootstrap `interaction_v1`). */
  InteractionV1?: boolean;
  McpAuthorization?: { schema: string; digest: string };
  KernelSessionEvents?: boolean;
  /** Server can bind a native subscription to its admitted CommandId. */
  KernelSessionEventsByCommand?: boolean;
  HistoryTimeline?: boolean;
  ConversationSurface?: unknown;
  /** Canonical agent-kernel/v1 projection. Absent means no execution-mode UI. */
  RuntimeCapabilityMatrix?: RuntimeCapabilityMatrix;
};

// agent-kernel/v1 runtime capability matrix, exposed alongside the legacy
// UI capability projection so consumers gate on canonical contracts.
export type {
  RuntimeCapability,
  RuntimeCapabilityMatrix,
  RuntimeCapabilityMode,
} from './agent-control.js';
export { decodeCapabilityMatrix } from './agent-control.js';
