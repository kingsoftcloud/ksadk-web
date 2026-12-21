import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  ingestSessionEventRecord as ingest,
  InteractionClientImpl,
  sharedInteractionStore as store,
} from '../core/interaction/index.js';
import { rememberAcceptedTarget } from '../core/interaction/submission-replay.js';

const session = 'admission-session';
const target = { run_id: 'run', interaction_id: 'wait', expected_revision: 1 };
const get = () => store.get(session, 'wait');

function event(type: string, payload: Record<string, unknown>, seq: number, sessionId = session) {
  return {
    EventType: type, SeqId: seq, SessionId: sessionId,
    Content: { session_event: {
      session_id: sessionId, seq, event_type: type,
      family: type.startsWith('interaction.') ? 'interaction' : 'control', payload,
    } },
  };
}

const request = event('interaction.requested', {
  interaction_id: 'wait', run_id: 'run', revision: 1, kind: 'approval', title: 'Write',
}, 1);
const admission = (seq = 2, values: Record<string, unknown> = {}) =>
  event('control.command_accepted', {
    command_type: 'submit_interaction', command_id: 'cmd-' + seq,
    message_id: 'msg-' + seq, accepted_seq: seq, status: 'accepted',
    interaction_submission: { ...target, ...values },
  }, seq);
const reject = event('control.command_rejected', {
  command_id: 'cmd-2', status: 'rejected', reason: 'input_response_invalid',
}, 4);
const done = event('interaction.resolved', {
  interaction_id: 'wait', run_id: 'run', revision: 2, outcome: 'approved',
}, 9);

afterEach(() => {
  store.clearSession(session);
  store.clearSession('other');
  vi.unstubAllGlobals();
});

describe('replay of a durable submission', () => {
  it('only selects a single admitted submission from the visible session for cancellation', () => {
    ingest(request, session);
    expect(store.submittedRunId(session)).toBeNull();
    ingest(admission(), session);
    expect(store.submittedRunId(session)).toBe('run');
    expect(store.submittedRunId('other')).toBeNull();
    ingest(event('interaction.requested', {
      interaction_id: 'next', run_id: 'run', revision: 1, kind: 'approval', title: 'Next',
    }, 3), session);
    expect(store.submittedRunId(session)).toBeNull();
    ingest(done, session);
    expect(store.submittedRunId(session)).toBeNull();
  });

  it.each([false, true])('blocks resubmission across page boundaries (newer first %s)', async newerFirst => {
    for (const row of newerFirst ? [admission(), request] : [request, admission()]) ingest(row, session);
    expect(get()).toMatchObject({ status: 'resolving', extensions: { submit_command_id: 'cmd-2' } });
    const submitInteraction = vi.fn();
    const client = new InteractionClientImpl({ agentId: 'agent', store, submitInteraction });
    expect((await client.respond({ sessionId: session, interactionId: 'wait', expectedRevision: 1,
      action: 'reject', response: null, idempotencyKey: 'retry' })).status).toBe('duplicate');
    expect(submitInteraction).not.toHaveBeenCalled();
    ingest(event('control.message_claimed', { message_id: 'msg-2' }, 3), session);
    expect(get()?.extensions.submit_processing).toBe(true);
    ingest(event('control.message_completed', { message_id: 'msg-2' }, 4), session);
    expect(get()?.status).toBe('resolving');
    ingest(done, session);
    for (const row of [request, admission(), reject]) ingest(row, session);
    expect(get()).toMatchObject({ status: 'resolved', outcome: 'approved' });
  });

  it('keeps unrelated sessions, runs, revisions and other parallel waits actionable', () => {
    ingest(request, session);
    ingest({ ...request, SessionId: 'other', Content: { session_event: {
      ...request.Content.session_event, session_id: 'other',
    } } }, 'other');
    for (const patch of [{ run_id: 'another' }, { expected_revision: 2 },
      { expected_revision: null }, { interaction_id: 'other-wait' }]) ingest(admission(2, patch), session);
    expect(get()?.status).toBe('pending');
    ingest(admission(), session);
    expect(get()?.status).toBe('resolving');
    expect(store.get('other', 'wait')?.status).toBe('pending');
    ingest(event('interaction.requested', { ...request.Content.session_event.payload, revision: 3 }, 5));
    expect(get()).toMatchObject({ status: 'pending', revision: 3 });
  });

  it.each([false, true])('restores a correctable rejection and never demotes a retry (early %s)', early => {
    for (const row of early ? [reject, admission(), request] : [request, admission(), reject]) ingest(row);
    expect(get()).toMatchObject({ status: 'failed', extensions: { rejected_command_id: 'cmd-2' } });
    for (const row of [admission(5), admission(), reject, request]) ingest(row);
    expect(get()).toMatchObject({ status: 'resolving', extensions: { submit_command_id: 'cmd-5' } });
    ingest(event('control.command_rejected', { ...reject.Content.session_event.payload, command_id: 'cmd-5' }, 7));
    expect(get()?.status).toBe('failed');
    ingest(admission(5));
    expect(get()?.status).toBe('failed');
  });

  it('uses an older host receipt only alongside its exact command and never stores answers', () => {
    const storage = new Map<string, string>();
    vi.stubGlobal('sessionStorage', {
      setItem: (key: string, value: string) => storage.set(key, value),
      getItem: (key: string) => storage.get(key),
    });
    ingest(request);
    rememberAcceptedTarget({ ...get()!, response: { note: 'do not persist' } }, 'cmd-2');
    expect([...storage.values()].join('')).not.toContain('do not persist');
    store.clearSession(session);
    ingest(request);
    expect(get()?.status).toBe('pending');
    const legacy = admission();
    delete legacy.Content.session_event.payload.interaction_submission;
    ingest({ ...legacy, SessionId: 'other' }, session);
    expect(get()?.status).toBe('pending');
    ingest(legacy);
    expect(get()?.status).toBe('resolving');
    ingest(reject);
    expect(get()?.status).toBe('failed');
  });

  it('does not reopen an admitted wait on a late network error or a stale click', async () => {
    ingest(request);
    const submitInteraction = vi.fn(async () => {
      ingest(admission());
      throw new Error('lost response');
    });
    const client = new InteractionClientImpl({ agentId: 'agent', store, submitInteraction });
    const input = { sessionId: session, interactionId: 'wait', expectedRevision: 1,
      action: 'approve' as const, response: null, idempotencyKey: 'key' };
    await expect(client.respond(input)).rejects.toThrow('lost response');
    expect(get()?.status).toBe('resolving');
    ingest(event('interaction.requested', { ...request.Content.session_event.payload, revision: 2 }, 5));
    expect((await client.respond(input)).status).toBe('rejected');
    expect(submitInteraction).toHaveBeenCalledTimes(1);
    expect(get()?.status).toBe('pending');
  });

  it('joins a newer processing page to an older admission and request', () => {
    ingest(event('control.message_claimed', { message_id: 'msg-2' }, 3));
    ingest(admission());
    ingest(request);
    expect(get()).toMatchObject({ status: 'resolving', extensions: { submit_processing: true } });
  });

  it.each([false, true])('keeps the outstanding decision when a competing tab is rejected (reversed %s)', reversed => {
    const conflict = event('control.command_rejected', {
      command_id: 'cmd-4', reason: 'interaction_submission_in_progress',
    }, 5);
    const rows = [request, admission(), event('control.message_claimed', { message_id: 'msg-2' }, 3),
      admission(4), conflict];
    for (const row of reversed ? rows.reverse() : rows) ingest(row);
    expect(get()).toMatchObject({ status: 'resolving', extensions: {
      submit_command_id: 'cmd-2', submit_processing: true,
    } });
    expect(get()?.extensions.submit_error).toBeUndefined();
    ingest(reject);
    expect(get()?.status).toBe('failed');
    ingest(admission(7));
    expect(get()).toMatchObject({ status: 'resolving', extensions: { submit_command_id: 'cmd-7' } });
    ingest(done);
    expect(get()?.status).toBe('resolved');
  });

  it.each(['queue_full', 'rejected'] as const)('ignores a late %s receipt after another tab won', async status => {
    ingest(request);
    const client = new InteractionClientImpl({ agentId: 'agent', store, submitInteraction: async () => {
      ingest(admission());
      return { schema_version: 1, command_id: 'competing', status,
        error: { code: status, message: 'competing attempt', retryable: status === 'queue_full' } };
    } });
    const result = await client.respond({ sessionId: session, interactionId: 'wait', expectedRevision: 1,
      action: 'approve', response: null, idempotencyKey: 'key' });
    expect(result.status).toBe(status);
    expect(get()).toMatchObject({ status: 'resolving', extensions: { submit_command_id: 'cmd-2' } });
  });
});
