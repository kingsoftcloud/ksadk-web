import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError, CancelledError } from '../api/client.js';
import { useSessionLifecycle } from '../hooks/useSessionLifecycle.js';
import { useBootstrapStore } from '../stores/bootstrap.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useStreamingStore } from '../stores/streaming.js';
import { sharedInteractionStore } from '../core/interaction/index.js';
import type { ApiFacade } from '../core/api/types.js';
import type { UiCapabilities } from '../types/capabilities.js';

const capabilities = {
  RunLifecycle: { Enabled: true, Resume: true, Checkpoints: false },
} as UiCapabilities;

function lifecycle(api: Partial<ApiFacade>) {
  let actions!: ReturnType<typeof useSessionLifecycle>;
  function Probe() {
    actions = useSessionLifecycle({
      agentId: 'agent-a',
      currentSessionId: null,
      isMobile: false,
      uiCapabilities: capabilities,
      api: api as ApiFacade,
      resetCompaction: () => {},
      restoreSession: false,
    });
    return null;
  }
  renderToString(createElement(Probe));
  return actions;
}

function observeLiveRun(subscribeRunEvents: ApiFacade['subscribeRunEvents']) {
  return lifecycle({
    listSessionMessages: vi.fn().mockResolvedValue({
      Messages: [], LatestSeqId: 0, HasMore: false, NextCursor: null,
    }),
    listSessionEvents: vi.fn().mockResolvedValue({ Events: [], Total: 0 }),
    getSession: vi.fn().mockResolvedValue({ ActiveRunStatus: 'running', ActiveInvocationId: 'run' }),
    subscribeRunEvents,
  });
}

describe('session lifecycle reconnect errors', () => {
  beforeEach(() => {
    useBootstrapStore.getState().setAgentId('agent-a');
    useBootstrapStore.getState().setCapabilities(capabilities);
    useSessionStore.getState().setCurrentSessionId(null);
    useStreamingStore.getState().resetRun();
    useStreamingStore.getState().setBanner(null);
  });

  it.each(['in_progress', 'completed', 'cancelled'])('restores a DSH observer from its native %s receipt', async status => {
    const dsh = { ...capabilities, RunLifecycle: { ...capabilities.RunLifecycle, Resume: false },
      HostedChat: { Enabled: true, PreferredTransport: 'responses', ApiFormats: ['responses'], Transports: [{
        Protocol: 'responses', Runtime: 'dsh', Endpoint: '/RunAgent', Version: 'v1',
        Capabilities: { SessionEventReplay: true, Cancel: true, Interrupt: false, A2UI: false },
      }] } } as UiCapabilities;
    useBootstrapStore.getState().setCapabilities(dsh);
    const source = { CursorSource: 'runtime', HistoryEpoch: 'native', SnapshotSeqId: 250 };
    const listSessionEvents = vi.fn(async (_sessionId: string, options?: { eventTypes?: string[] }) => options?.eventTypes
      ? { ...source, SnapshotSeqId: 251, Events: [{ SessionId: 'long-dsh-session', SeqId: 251,
        InvocationId: 'original', EventType: 'run_status', Metadata: { status } }] }
      : { ...source, Events: [{ SeqId: 248, InvocationId: 'original', EventType: 'assistant_message' }], Total: 100 });
    const subscribeRunEvents = vi.fn().mockRejectedValue(new CancelledError());
    const getSession = vi.fn();
    const actions = lifecycle({ listSessionMessages: vi.fn().mockResolvedValue({
      ...source, Messages: [], LatestSeqId: 250, NextCursor: null, HasMore: false,
    }), listSessionEvents, subscribeRunEvents, getSession });
    await actions.loadSession('long-dsh-session');
    expect(getSession).not.toHaveBeenCalled();
    expect(listSessionEvents).toHaveBeenCalledWith('long-dsh-session', expect.objectContaining({
      limit: 1, eventTypes: ['run_status'],
    }));
    if (status === 'in_progress') {
      expect(subscribeRunEvents).toHaveBeenCalledWith(expect.objectContaining({
        invocationId: 'original', sessionId: 'long-dsh-session', afterSeqId: 250,
      }), expect.anything());
    } else expect(subscribeRunEvents).not.toHaveBeenCalled();
  });

  it.each(['epoch', 'facade-seq:test'])('drains the %s item cursor before resuming the native subscription', async epoch => {
    const item = (seq: number) => ({ SeqId: seq, ItemId: String(seq), EventType: 'diagnostic',
      Event: { SessionId: 's', SeqId: seq, EventId: String(seq), EventType: 'diagnostic', InvocationId: 'r' } });
    const page = { HistoryView: 'items-v1', HistoryEpoch: epoch, CursorSource: 'runtime',
      ...(epoch.startsWith('facade-seq:') ? { HistoryEpochSource: 'server-event-anchor' } : {}),
      SnapshotSeqId: 10, Items: [item(10)], LatestSeqId: 10, Messages: [], HasMore: false, NextCursor: null };
    const read = vi.fn().mockResolvedValueOnce(page)
      .mockResolvedValueOnce({ ...page, Items: [item(11)], SnapshotSeqId: 12, HasMore: true, NextItemCursor: 'forward-11' })
      .mockResolvedValueOnce({ ...page, Items: [item(12)], SnapshotSeqId: 12, NextItemCursor: null });
    const subscribe = vi.fn().mockResolvedValueOnce(new ReadableStream({ start(controller) { controller.close(); } }))
      .mockRejectedValueOnce(new CancelledError());
    const actions = lifecycle({ listSessionMessages: read,
      getSession: vi.fn().mockResolvedValue({ ActiveRunStatus: 'running', ActiveInvocationId: 'r' }),
      subscribeRunEvents: subscribe });
    await actions.loadSession('s');
    await vi.waitFor(() => expect(subscribe).toHaveBeenCalledTimes(2), { timeout: 3000 });
    expect(read.mock.calls[1][1]).toMatchObject({ afterSeqId: 10, historyEpoch: epoch });
    expect(read.mock.calls[2][1]).toMatchObject({ itemCursor: 'forward-11', snapshotSeqId: 12 });
    expect(subscribe.mock.calls.map(([request]) => request.afterSeqId)).toEqual([10, 12]);
    for (const [request] of subscribe.mock.calls) expect(request).not.toHaveProperty('historyEpoch');
  });

  it('surfaces permanent subscription auth failures instead of retrying forever', async () => {
    const subscribeRunEvents = vi.fn().mockRejectedValue(new ApiError(401, 'Unauthorized'));
    const actions = lifecycle({
      listSessionMessages: vi.fn().mockResolvedValue({
        Messages: [], LatestSeqId: 0, HasMore: false, NextCursor: null,
      }),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: [], Total: 0 }),
      getSession: vi.fn().mockResolvedValue({
        ActiveRunStatus: 'running', ActiveInvocationId: 'run-1',
      }),
      subscribeRunEvents,
    });

    await actions.loadSession('session-auth-expired');
    // Longer than the old 500ms retry delay: a permanent 401 must still make
    // exactly one request and leave a visible failed state.
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(useStreamingStore.getState().isSessionStreaming('session-auth-expired')).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity('session-auth-expired')).toMatchObject({
      status: 'failed',
    });
    expect(useStreamingStore.getState().banner).toMatchObject({
      kind: 'error',
      message: expect.stringContaining('Unauthorized'),
      sessionId: 'session-auth-expired',
    });
  });

  it('does not retry an explicitly aborted subscription', async () => {
    const subscribeRunEvents = vi.fn().mockRejectedValue(new CancelledError());
    const actions = lifecycle({
      listSessionMessages: vi.fn().mockResolvedValue({
        Messages: [], LatestSeqId: 0, HasMore: false, NextCursor: null,
      }),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: [], Total: 0 }),
      getSession: vi.fn().mockResolvedValue({
        ActiveRunStatus: 'running', ActiveInvocationId: 'run-1',
      }),
      subscribeRunEvents,
    });

    await actions.loadSession('session-aborted');
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(useStreamingStore.getState().isSessionStreaming('session-aborted')).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity('session-aborted')).toMatchObject({
      status: 'stopped',
    });
    expect(useStreamingStore.getState().banner).toBeNull();
  });

  it.each(['running', 'waiting_input'])('checking progress replaces the %s observer without stopping the run', async status => {
    const sessionId = 'recheck-' + status;
    const signals: AbortSignal[] = [];
    const subscribeRunEvents = vi.fn((_params, options?: { signal?: AbortSignal }) =>
      new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
        const signal = options!.signal!;
        signals.push(signal);
        signal.addEventListener('abort', () => reject(new CancelledError()), { once: true });
      }));
    const events = [
      { EventType: 'interaction.requested', SessionId: sessionId, InvocationId: 'run',
        SeqId: 1, Content: { interaction_id: 'approval', kind: 'approval', revision: 1 } },
      { EventType: 'control.command_accepted', SessionId: sessionId, SeqId: 2, Content: {
        command_type: 'submit_interaction', status: 'accepted', command_id: 'cmd',
        interaction_submission: { run_id: 'run', interaction_id: 'approval', expected_revision: 1 },
      } },
    ];
    const actions = lifecycle({
      listSessionMessages: vi.fn().mockResolvedValue({
        Messages: [], LatestSeqId: 2, HasMore: false, NextCursor: null,
      }),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: events, Total: 2 }),
      getSession: vi.fn().mockResolvedValue({ ActiveRunStatus: status, ActiveInvocationId: 'run' }),
      subscribeRunEvents,
    });
    try {
      await actions.loadSession(sessionId);
      expect(sharedInteractionStore.get(sessionId, 'approval')?.status).toBe('resolving');
      expect(signals).toHaveLength(1);
      await actions.loadSession(sessionId);
      expect(signals[0].aborted).toBe(true);
      expect(signals).toHaveLength(2);
      expect(signals[1].aborted).toBe(false);
      expect(useStreamingStore.getState().getSessionActivity(sessionId)?.status).toBe('running');
    } finally {
      actions.runSubscriptionAbortRef.current?.abort();
      sharedInteractionStore.clearSession(sessionId);
    }
  });

  it('restores a burst once per read after the first token while counting all records', async () => {
    const sid = 'burst';
    const item = { item_id: 'reply', item_kind: 'message' };
    const text = '片'.repeat(40);
    const frames = [
      { event_type: 'run.started' },
      { ...item, event_type: 'item.started', phase: 'final_answer' },
      ...Array.from(text, token => ({ ...item, event_type: 'item.updated', op: 'append',
        update: { content_type: 'text', part_id: 'part', text: token } })),
    ];
    const chunk = frames.map((frame, index) => 'data: ' + JSON.stringify({
      SessionId: sid, InvocationId: 'run', SeqId: index + 1, EventType: frame.event_type,
      Content: { runtime_event: { ...frame, event_id: 'e' + index, schema_version: 2,
        session_id: sid, run_id: 'run', scope_id: 'root', source: { framework: 'langgraph' } } },
    }) + '\n\n').join('');
    const actions = observeLiveRun(async () => new ReadableStream({
      start(controller) { controller.enqueue(new TextEncoder().encode(chunk)); },
    }));
    const seen: string[] = [];
    const stop = useMessageStore.subscribe(state => {
      const value = state.messages.at(-1)?.content;
      if (value && value !== seen.at(-1)) seen.push(value);
    });
    try {
      await actions.loadSession(sid);
      await vi.waitFor(() => expect(seen.at(-1)).toBe(text));
      expect(seen).toEqual(['片', text]);
      expect(useStreamingStore.getState().lastSeqId).toBe(frames.length);
      expect(useStreamingStore.getState().getSessionActivity(sid)?.eventCount).toBe(frames.length);
    } finally {
      stop();
      actions.runSubscriptionAbortRef.current?.abort();
    }
  });

  it.each(['open', 'late'] as const)('releases the %s recovery stream even when the bridge ignores abort', async timing => {
    const sid = 'bridge-' + timing;
    const cancelled = vi.fn();
    const stream = new ReadableStream<Uint8Array>({ cancel: cancelled });
    let deliver!: (stream: ReadableStream<Uint8Array>) => void;
    const pending = new Promise<ReadableStream<Uint8Array>>(resolve => { deliver = resolve; });
    const subscribeRunEvents = vi.fn()
      .mockReturnValueOnce(pending)
      .mockRejectedValue(new CancelledError());
    const actions = observeLiveRun(subscribeRunEvents);
    await actions.loadSession(sid);
    await vi.waitFor(() => expect(subscribeRunEvents).toHaveBeenCalledTimes(1));
    if (timing === 'open') {
      deliver(stream);
      await vi.waitFor(() => expect(stream.locked).toBe(true));
    }
    actions.runSubscriptionAbortRef.current?.abort();
    if (timing === 'late') deliver(stream);
    await vi.waitFor(() => expect(cancelled).toHaveBeenCalledTimes(1));
    expect(stream.locked).toBe(false);
    expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(useStreamingStore.getState().isSessionStreaming(sid)).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity(sid)?.status).toBe('stopped');
  });

  it('disposes only the old reader when checking the same live run again', async () => {
    const sid = 'recheck-reader';
    const stopped = [vi.fn(), vi.fn()];
    const streams = stopped.map(cancel => new ReadableStream<Uint8Array>({ cancel }));
    const subscribeRunEvents = vi.fn()
      .mockResolvedValueOnce(streams[0])
      .mockResolvedValueOnce(streams[1])
      .mockRejectedValue(new CancelledError());
    const actions = observeLiveRun(subscribeRunEvents);
    try {
      await actions.loadSession(sid);
      await vi.waitFor(() => expect(streams[0].locked).toBe(true));
      await actions.loadSession(sid);
      await vi.waitFor(() => expect(streams[1].locked).toBe(true));
      expect(stopped[0]).toHaveBeenCalledTimes(1);
      expect(streams[0].locked).toBe(false);
      expect(stopped[1]).not.toHaveBeenCalled();
      expect(useStreamingStore.getState().getSessionActivity(sid)?.status).toBe('running');
    } finally {
      actions.runSubscriptionAbortRef.current?.abort();
    }
  });

  it('does not reconnect if the observer is cancelled during the retry delay after EOF', async () => {
    const sid = 'between-reads';
    const eof = vi.fn();
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        eof();
        controller.close();
      },
    }, { highWaterMark: 0 });
    const subscribeRunEvents = vi.fn()
      .mockResolvedValueOnce(stream)
      .mockRejectedValue(new CancelledError());
    const actions = observeLiveRun(subscribeRunEvents);
    await actions.loadSession(sid);
    await vi.waitFor(() => {
      expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
      expect(eof).toHaveBeenCalledTimes(1);
      expect(stream.locked).toBe(false);
    });
    actions.runSubscriptionAbortRef.current?.abort();
    await vi.waitFor(() => expect(actions.runSubscriptionAbortRef.current).toBeNull());
    expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(useStreamingStore.getState().getSessionActivity(sid)?.status).toBe('stopped');
  });

  it('stops a pending subscription when its abort signal is triggered', async () => {
    let signal: AbortSignal | undefined;
    const subscribeRunEvents = vi.fn((_params, options?: { signal?: AbortSignal }) => {
      signal = options?.signal;
      return new Promise<ReadableStream<Uint8Array>>((_resolve, reject) => {
        signal?.addEventListener('abort', () => reject(new CancelledError()), { once: true });
      });
    });
    const actions = lifecycle({
      listSessionMessages: vi.fn().mockResolvedValue({
        Messages: [], LatestSeqId: 0, HasMore: false, NextCursor: null,
      }),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: [], Total: 0 }),
      getSession: vi.fn().mockResolvedValue({
        ActiveRunStatus: 'running', ActiveInvocationId: 'run-1',
      }),
      subscribeRunEvents,
    });

    await actions.loadSession('session-unmount');
    await vi.waitFor(() => expect(signal).toBeDefined());
    actions.runSubscriptionAbortRef.current?.abort();
    await vi.waitFor(() => expect(
      useStreamingStore.getState().getSessionActivity('session-unmount')?.status,
    ).toBe('stopped'));
    await new Promise((resolve) => setTimeout(resolve, 1_100));

    expect(subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(useStreamingStore.getState().isSessionStreaming('session-unmount')).toBe(false);
  });
});
