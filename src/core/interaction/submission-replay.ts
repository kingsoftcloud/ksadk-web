import type { InteractionStore } from './store.js';
import type { Interaction } from './types.js';

type Target = { run_id: string; interaction_id: string; expected_revision: number };
export type Admission = {
  target: Target;
  commandId: string;
  messageId: string;
  seq: number;
  processing: boolean;
};

function record(value: unknown): Record<string, unknown> | undefined {
  if (value && typeof value === 'object' && !Array.isArray(value)) return value as Record<string, unknown>;
}

function readTarget(value: unknown): Target | undefined {
  const row = record(value);
  if (typeof row?.run_id !== 'string' || !row.run_id
    || typeof row.interaction_id !== 'string' || !row.interaction_id
    || typeof row.expected_revision !== 'number' || !Number.isSafeInteger(row.expected_revision)
    || row.expected_revision < 1) return;
  return { run_id: row.run_id, interaction_id: row.interaction_id, expected_revision: row.expected_revision };
}

// Older hosts include the command ID but omit its wait identity. Keep a bounded,
// tab-local join table only. It is never read without the matching server fact.
const KEY = 'ksadk:interaction-receipts:v1';
function receipts(): Record<string, unknown> {
  return record(JSON.parse(sessionStorage.getItem(KEY) || '{}')) ?? {};
}

export function rememberAcceptedTarget(interaction: Interaction, commandId: string) {
  if (!interaction.runId || !commandId) return;
  try {
    const key = JSON.stringify([interaction.sessionId, commandId]);
    const rows = receipts();
    rows[key] = {
      run_id: interaction.runId, interaction_id: interaction.interactionId, expected_revision: interaction.revision,
    };
    sessionStorage.setItem(KEY, JSON.stringify(Object.fromEntries(Object.entries(rows).slice(-32))));
  } catch {
    // Storage may be disabled. Current hosts carry the target on the event.
  }
}

function legacyTarget(sessionId: string, commandId: string) {
  try {
    return readTarget(receipts()[JSON.stringify([sessionId, commandId])]);
  } catch {
    return undefined;
  }
}

/** Read canonical history, flattened stream frames and the legacy rejection projection. */
export function replaySubmission(store: InteractionStore, raw: unknown, fallbackSessionId?: string) {
  const outer = record(raw);
  if (!outer) return;
  const content = record(outer.Content);
  const frame = record(content?.session_event) ?? content ?? outer;
  const type = frame.event_type ?? outer.EventType;
  if (typeof type !== 'string' || !type.startsWith('control.')
    || (frame.family && frame.family !== 'control')) return;
  const sessionId = frame.session_id ?? outer.SessionId ?? fallbackSessionId;
  if (typeof sessionId !== 'string' || !sessionId || (outer.SessionId && sessionId !== outer.SessionId)
    || (fallbackSessionId && sessionId !== fallbackSessionId)) return;
  const payload = record(frame.payload) ?? frame;
  const messageId = payload.message_id;
  if (type === 'control.message_claimed' || type === 'control.message_completed') {
    if (typeof messageId === 'string' && messageId) store.markProcessing(sessionId, messageId);
    return;
  }
  const commandId = payload.command_id;
  if (typeof commandId !== 'string' || !commandId) return;
  if (type === 'control.command_rejected') {
    store.rejectCommand(sessionId, commandId, String(payload.reason || 'command_rejected'));
    return;
  }
  if (type !== 'control.command_accepted' || payload.command_type !== 'submit_interaction'
    || payload.status !== 'accepted') return;
  const target = Object.hasOwn(payload, 'interaction_submission')
    ? readTarget(payload.interaction_submission) : legacyTarget(sessionId, commandId);
  const seq = Number(frame.seq ?? outer.SeqId ?? payload.accepted_seq);
  if (target && Number.isSafeInteger(seq) && seq > 0) {
    store.recordAdmission(sessionId, {
      target, commandId, messageId: typeof messageId === 'string' ? messageId : '', seq, processing: false,
    });
  }
}
