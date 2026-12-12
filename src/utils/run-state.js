function parseSeqId(event) {
  const raw = Number(event?.SeqId ?? event?.seq_id ?? event?.seqId ?? 0);
  return Number.isFinite(raw) ? raw : 0;
}

function parseInvocationId(event) {
  return String(event?.InvocationId || event?.invocation_id || event?.invocationId || '').trim();
}

function parseTimestampMs(event) {
  const raw = event?.Timestamp ?? event?.timestamp ?? event?.created_at ?? event?.CreatedAt;
  if (typeof raw === 'number' && Number.isFinite(raw)) {
    return raw > 1e11 ? raw : raw * 1000;
  }
  if (typeof raw === 'string') {
    const parsed = Date.parse(raw);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

const ACTIVE_RUN_STATUSES = new Set(['in_progress', 'running', 'resuming', 'starting', 'queued', 'pending']);
export const RUN_TERMINAL_STATUSES = new Set([
  'completed',
  'failed',
  'error',
  'cancelled',
  'canceled',
  'aborted',
  'interrupted',
  'resume_failed',
]);

export const RUNTIME_RUN_STATUS_BY_EVENT_TYPE = {
  'run.started': 'in_progress',
  'run.progress': 'in_progress',
  'run.interrupted': 'interrupted',
  'run.completed': 'completed',
  'run.failed': 'failed',
  'run.canceled': 'cancelled',
  'run.cancelled': 'cancelled',
};

function eventType(event) {
  return String(event?.EventType || event?.event_type || '').trim();
}

// ADK can emit the interaction separately and omit its ID on the run frame.
// A backend timeout or an unqualified interruption is still a real stop.
export function isInputInterrupt(frame, type = frame?.event_type) {
  return type === 'run.interrupted' && (Boolean(frame?.interaction_id) || frame?.reason === 'input_required');
}

// Child and private runtime lifecycle facts cannot settle the public turn
// or clear its pending interaction. Durable control transitions are separate.
export function isNonPublicRunFrame(frame) {
  const metadata = frame?.source?.metadata;
  const visibility = metadata?.conversation_visibility ?? metadata?.visibility;
  return Boolean(frame?.parent_scope_id) || visibility === 'hidden' || visibility === 'internal';
}

// A committed transition ends a run even if its preceding runtime frame
// described a temporary wait. SSE flattens the payload, history retains it.
export function terminalControlStatus(frame) {
  if (frame?.family !== 'control' || frame.event_type !== 'control.run_transition'
    || frame.parent_scope_id || frame.payload?.parent_scope_id) return '';
  const state = String(frame.payload?.state ?? frame.state ?? '').toLowerCase();
  return RUN_TERMINAL_STATUSES.has(state) ? state : '';
}

export function sessionEventRunStatus(event) {
  const type = eventType(event);
  const content = event?.Content || event?.content || {};
  if (type === 'control.run_transition') {
    const transition = content.session_event ?? content.sessionEvent ?? event;
    if (transition.session_id && event.SessionId && transition.session_id !== event.SessionId) return '';
    return terminalControlStatus(transition);
  }
  if (type !== 'run_status' && !type.startsWith('run.')) return '';
  const payload = content?.payload || event?.payload || {};
  const frame = content.runtime_event ?? content.runtimeEvent
    ?? content.session_event?.payload ?? content.sessionEvent?.payload ?? payload;
  if (isNonPublicRunFrame(frame) || isNonPublicRunFrame(event)) return '';
  const kind = type === 'run_status' ? frame?.event_type : type;
  if (isInputInterrupt(frame, kind) || isInputInterrupt(event, kind)) return 'waiting_input';
  return String(
    content?.status
      || payload?.status
      || (type === 'run_status' && event?.Metadata?.status)
      || RUNTIME_RUN_STATUS_BY_EVENT_TYPE[type]
      || '',
  ).trim().toLowerCase();
}

export function findActiveRunIds(events = [], options = {}) {
  const latestStatusByInvocation = new Map();
  const latestTimestampByInvocation = new Map();
  const normalizedEvents = Array.isArray(events) ? events : [];
  const now = Number.isFinite(Number(options.now)) ? Number(options.now) : Date.now();
  const staleAfterMs = Number.isFinite(Number(options.staleAfterMs))
    ? Number(options.staleAfterMs)
    : 30 * 60 * 1000;
  for (const event of normalizedEvents) {
    const invocationId = parseInvocationId(event);
    if (!invocationId) {
      continue;
    }
    const timestamp = parseTimestampMs(event);
    if (timestamp) {
      latestTimestampByInvocation.set(
        invocationId,
        Math.max(latestTimestampByInvocation.get(invocationId) || 0, timestamp),
      );
    }
    const status = sessionEventRunStatus(event);
    if (!status || RUN_TERMINAL_STATUSES.has(latestStatusByInvocation.get(invocationId))) {
      continue;
    }
    latestStatusByInvocation.set(invocationId, status);
  }
  return Array.from(latestStatusByInvocation.entries())
    .filter(([invocationId, status]) => {
      const latestTimestamp = latestTimestampByInvocation.get(invocationId) || 0;
      const stale = latestTimestamp > 0 && now - latestTimestamp > staleAfterMs;
      return ACTIVE_RUN_STATUSES.has(status) && !stale;
    })
    .map(([invocationId]) => invocationId);
}

export function buildSubscribeRunEventsUrl({ sessionId, invocationId, afterSeqId } = {}) {
  const params = new URLSearchParams();
  const normalizedSessionId = String(sessionId || '').trim();
  const normalizedInvocationId = String(invocationId || '').trim();
  if (normalizedSessionId) {
    params.set('SessionId', normalizedSessionId);
  }
  if (normalizedInvocationId) {
    params.set('InvocationId', normalizedInvocationId);
  }
  const seqId = parseSeqId({ SeqId: afterSeqId });
  if (seqId > 0) {
    params.set('AfterSeqId', String(seqId));
  }
  return `/agentengine/api/v1/SubscribeRunEvents?${params.toString()}`;
}
