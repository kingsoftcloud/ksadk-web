import { decodeCapabilityMatrixValue } from '../types/runtime-capability-matrix.js';

const DEFAULT_API_FORMATS = ['responses', 'chat_completions'];
const NATIVE_DASHBOARD_FRAMEWORKS = new Map([
  ['openclaw', 'OpenClaw'],
  ['hermes', 'Hermes'],
]);

function normalizeFramework(value) {
  return String(value || '').trim().toLowerCase();
}

function firstFramework(...values) {
  for (const value of values) {
    const framework = normalizeFramework(value);
    if (framework) {
      return framework;
    }
  }
  return '';
}

function asObject(value) {
  return value && typeof value === 'object' && !Array.isArray(value) ? value : {};
}

function normalizeApiFormats(value) {
  if (!Array.isArray(value)) {
    return DEFAULT_API_FORMATS;
  }
  const formats = value.filter((item) => item === 'responses' || item === 'chat_completions');
  return formats.length > 0 ? formats : DEFAULT_API_FORMATS;
}

function normalizeEnabled(value, fallback) {
  return typeof value === 'boolean' ? value : fallback;
}

function normalizeBuiltinTools(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value
    .map(item => asObject(item))
    .filter(item => typeof item.name === 'string' && item.name.trim())
    .map(item => {
      const normalized = {
        ...item,
        name: item.name.trim(),
        group: typeof item.group === 'string' ? item.group : '',
        risk_level: typeof item.risk_level === 'string' ? item.risk_level : 'low',
        requires_approval: Boolean(item.requires_approval),
        side_effects: Array.isArray(item.side_effects)
          ? item.side_effects.filter(sideEffect => typeof sideEffect === 'string')
          : [],
        enabled: normalizeEnabled(item.enabled, true),
      };
      if (typeof item.description === 'string') {
        normalized.description = item.description;
      }
      return normalized;
    });
}

function normalizeApprovalPolicy(value) {
  const policy = asObject(value);
  const supported = Array.isArray(policy.Modes)
    ? policy.Modes.filter((mode) => ['ask', 'risk', 'full'].includes(mode))
    : ['ask', 'risk', 'full'];
  const modes = supported.length > 0 ? [...new Set(supported)] : ['ask', 'risk', 'full'];
  const defaultMode = modes.includes(policy.DefaultMode) ? policy.DefaultMode : 'risk';
  return {
    Modes: modes,
    DefaultMode: defaultMode,
    RuntimeOverride: normalizeEnabled(policy.RuntimeOverride, true),
    Selectable: policy.Selectable !== false,
  };
}

function normalizeExecutionPolicy(value) {
  const policy = asObject(value);
  const declared = Array.isArray(policy.Modes) ? policy.Modes : [];
  const modes = [
    ...new Set(
      declared.filter((mode) =>
        ['read-only', 'workspace-write', 'danger-full-access'].includes(mode),
      ),
    ),
  ];
  if (modes.length === 0) return null;
  const defaultMode = modes.includes(policy.DefaultMode) ? policy.DefaultMode : modes[0];
  return { Modes: modes, DefaultMode: defaultMode };
}

function normalizeRuntimeCapabilityMatrix(value) {
  if (value === undefined || value === null) return undefined;
  try {
    return decodeCapabilityMatrixValue(value);
  } catch {
    // A malformed or legacy-shaped capability must never enable controls.
    return undefined;
  }
}

function legacyCodexRuntimeCapabilityMatrix(data, rawValue) {
  // A present but malformed matrix must still fail closed. Compatibility is
  // only for older Codex bootstraps that predate RuntimeCapabilityMatrix/v1.
  if (rawValue !== undefined && rawValue !== null) return undefined;
  const agent = asObject(data.Agent);
  if (firstFramework(agent.Framework, data.Framework) !== 'codex') return undefined;
  const unavailable = {
    supported: false,
    mode: 'unavailable',
    reason: 'legacy_bootstrap_not_advertised',
    extensions: {},
  };
  const emulated = { supported: true, mode: 'emulated', extensions: {} };
  return {
    schema_version: 1,
    cancel: { ...unavailable },
    pause: { ...unavailable },
    resume: { ...unavailable },
    submit_interaction: { ...unavailable },
    attach: { ...unavailable },
    steer: { ...unavailable },
    inject: { ...unavailable },
    checkpoint: { ...unavailable },
    durable_restore: { ...unavailable },
    goal: { ...emulated },
    plan: { ...emulated },
    extensions: { compatibility: 'legacy-codex' },
  };
}

function normalizeHostedChatTransports(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.flatMap((item) => {
    const transport = asObject(item);
    const protocol = String(transport.Protocol || '').trim().toLowerCase();
    const endpoint = String(transport.Endpoint || '').trim();
    if (!['ag-ui', 'responses'].includes(protocol) || !endpoint.startsWith('/')) {
      return [];
    }
    const capabilities = asObject(transport.Capabilities);
    return [{
      Protocol: protocol,
      Runtime: String(transport.Runtime || '').trim(),
      Endpoint: endpoint,
      Version: String(transport.Version || '').trim(),
      Capabilities: {
        A2UI: Boolean(capabilities.A2UI),
        Interrupt: Boolean(capabilities.Interrupt),
        Cancel: Boolean(capabilities.Cancel),
        ...(capabilities.InputImage === true ? { InputImage: true } : {}),
        ...(capabilities.InputDocument === true ? { InputDocument: true } : {}),
        ...(capabilities.InputFileReference === true ? { InputFileReference: true } : {}),
        ...(capabilities.SessionEventReplay === true ? { SessionEventReplay: true } : {}),
      },
    }];
  });
}

export function normalizeCapabilities(bootstrap) {
  const data = bootstrap?.Data || bootstrap || {};
  const rawCapabilities = asObject(data.Capabilities);
  const hostedRuntime = asObject(data.HostedRuntime);
  const framework = firstFramework(
    data.Agent?.Framework,
    hostedRuntime.Framework,
    hostedRuntime.Type,
  );
  const productName = NATIVE_DASHBOARD_FRAMEWORKS.get(framework) || '';
  const apiFormats = normalizeApiFormats(data.ApiFormats || rawCapabilities.HostedChat?.ApiFormats);
  const defaultHostedChat = framework !== 'openclaw';
  const defaultNativeDashboard = Boolean(productName);
  const defaultNativeTerminal = Boolean(productName);

  const hostedChat = asObject(rawCapabilities.HostedChat);
  const nativeDashboard = asObject(rawCapabilities.NativeDashboard);
  const nativeTerminal = asObject(rawCapabilities.NativeTerminal);
  const runLifecycle = asObject(rawCapabilities.RunLifecycle);
  const topLevelHostedChat = asObject(data.HostedChat);
  const transports = normalizeHostedChatTransports(
    hostedChat.Transports || topLevelHostedChat.Transports,
  );
  const preferredCandidate = String(
    hostedChat.PreferredTransport || topLevelHostedChat.PreferredTransport || 'responses',
  ).trim().toLowerCase();
  const preferredTransport = transports.some(
    (transport) => transport.Protocol === preferredCandidate,
  ) ? preferredCandidate : 'responses';

  const hostedChatEnabled = normalizeEnabled(hostedChat.Enabled, defaultHostedChat);
  const nativeDashboardEnabled = normalizeEnabled(
    nativeDashboard.Enabled,
    defaultNativeDashboard,
  );
  const nativeTerminalEnabled = normalizeEnabled(nativeTerminal.Enabled, defaultNativeTerminal);
  const runLifecycleEnabled = normalizeEnabled(runLifecycle.Enabled, hostedChatEnabled);
  const interactionV1 = Boolean(
    rawCapabilities.interaction_v1?.enabled
    ?? rawCapabilities.Interaction?.V1
    ?? rawCapabilities.InteractionV1
    ?? false,
  );
  const rawRuntimeCapabilityMatrix =
    rawCapabilities.RuntimeCapabilityMatrix ?? data.RuntimeCapabilityMatrix;
  const runtimeCapabilityMatrix = normalizeRuntimeCapabilityMatrix(rawRuntimeCapabilityMatrix)
    ?? legacyCodexRuntimeCapabilityMatrix(data, rawRuntimeCapabilityMatrix);
  const approvalPolicyAdvertised = rawCapabilities.ApprovalPolicy !== undefined
    && rawCapabilities.ApprovalPolicy !== null;

  return {
    ...rawCapabilities,
    HistoryTimeline: rawCapabilities.HistoryTimeline === true || rawCapabilities.HistoryRead?.Timeline === true,
    Approval: normalizeEnabled(rawCapabilities.Approval, approvalPolicyAdvertised),
    RuntimeCapabilityMatrix: runtimeCapabilityMatrix,
    InteractionV1: interactionV1,
    ContextCompaction: rawCapabilities.ContextCompaction === true,
    SessionRename: rawCapabilities.SessionRename === true,
    HostedChat: {
      Enabled: hostedChatEnabled,
      ApiFormats: normalizeApiFormats(hostedChat.ApiFormats || apiFormats),
      PreferredTransport: preferredTransport,
      Transports: transports,
    },
    NativeDashboard: {
      Enabled: nativeDashboardEnabled,
      Href:
        typeof nativeDashboard.Href === 'string'
          ? nativeDashboard.Href
          : nativeDashboardEnabled
            ? '/'
            : null,
      Label:
        typeof nativeDashboard.Label === 'string'
          ? nativeDashboard.Label
          : nativeDashboardEnabled
            ? '管理平台'
            : null,
    },
    NativeTerminal: {
      Enabled: nativeTerminalEnabled,
      Mode:
        typeof nativeTerminal.Mode === 'string'
          ? nativeTerminal.Mode
          : nativeTerminalEnabled
            ? 'tui'
            : null,
      Protocol:
        typeof nativeTerminal.Protocol === 'string'
          ? nativeTerminal.Protocol
          : 'ks-terminal.v1',
      Path:
        typeof nativeTerminal.Path === 'string'
          ? nativeTerminal.Path
          : '/_ksadk/terminal/ws',
    },
    RunLifecycle: {
      Enabled: runLifecycleEnabled,
      Resume: normalizeEnabled(runLifecycle.Resume, runLifecycleEnabled),
      Abort: normalizeEnabled(runLifecycle.Abort, runLifecycleEnabled),
      Checkpoints: normalizeEnabled(runLifecycle.Checkpoints, false),
      CheckpointResume: normalizeEnabled(runLifecycle.CheckpointResume, false),
      CheckpointResumePreview: normalizeEnabled(runLifecycle.CheckpointResumePreview, false),
    },
    ApprovalPolicy: normalizeApprovalPolicy(rawCapabilities.ApprovalPolicy),
    ExecutionPolicy: normalizeExecutionPolicy(rawCapabilities.ExecutionPolicy),
    BuiltinTools: normalizeBuiltinTools(rawCapabilities.BuiltinTools),
  };
}

export function isHostedChatEnabled(capabilities) {
  return normalizeCapabilities({ Data: { Capabilities: capabilities } }).HostedChat.Enabled;
}

export function isNativeDashboardEnabled(capabilities) {
  return normalizeCapabilities({ Data: { Capabilities: capabilities } }).NativeDashboard.Enabled;
}

export function isNativeTerminalEnabled(capabilities) {
  return normalizeCapabilities({ Data: { Capabilities: capabilities } }).NativeTerminal.Enabled;
}

export function isReplayableDshTransport(transport) {
  return transport?.Runtime === 'dsh' && transport.Protocol === 'responses'
    && transport.Capabilities?.SessionEventReplay === true;
}

export function resolveHostedChatTransport(capabilities, options = {}) {
  const hostedChat = normalizeCapabilities({ Data: { Capabilities: capabilities } }).HostedChat;
  const preferred = hostedChat.Transports.find(
    (transport) => transport.Protocol === hostedChat.PreferredTransport,
  );
  const responses = hostedChat.Transports.find(
    (transport) => transport.Protocol === 'responses',
  );
  // AG-UI's direct HTTP stream is tied to the browser request. A run that
  // must survive F5/session navigation needs the detached Responses stream,
  // which the server can replay through SubscribeRunEvents.
  if (options.requireResumableRun && responses
    && !(preferred?.Protocol === 'ag-ui' && preferred.Capabilities.SessionEventReplay === true)) {
    return responses;
  }
  return preferred || responses || {
    Protocol: 'responses',
    Runtime: 'ksadk',
    Endpoint: '/v1/responses',
    Version: 'v1',
    Capabilities: { A2UI: false, Interrupt: false, Cancel: false },
  };
}
