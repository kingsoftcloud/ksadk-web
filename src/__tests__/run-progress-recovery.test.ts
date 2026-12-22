import { sharedInteractionStore } from '../core/interaction/index.js';
import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ApiError } from '../api/client.js';
import { useSessionLifecycle } from '../hooks/useSessionLifecycle.js';
import { useBootstrapStore } from '../stores/bootstrap.js';
import { useSessionStore } from '../stores/session.js';
import { useMessageStore } from '../stores/message.js';
import { useStreamingStore } from '../stores/streaming.js';
import type { ApiFacade } from '../core/api/types.js';
import type { Interaction } from '../core/interaction/types.js';
import type { UiCapabilities } from '../types/capabilities.js';

const caps = { KernelSessionEventsByCommand: true,
  RunLifecycle: { Enabled: true, Resume: true, Checkpoints: false } } as UiCapabilities;
function lifecycle(overrides: Partial<ApiFacade>, capabilities = caps) {
  const api = {
    listSessionMessages: vi.fn().mockResolvedValue({ Messages: [], LatestSeqId: 0, HasMore: false }),
    listSessionEvents: vi.fn().mockResolvedValue({ Events: [], Total: 0 }),
    subscribeRunEvents: vi.fn(),
    runAgent: vi.fn(),
    ...overrides,
  };
  let actions!: ReturnType<typeof useSessionLifecycle>;
  function Probe() {
    actions = useSessionLifecycle({ agentId: 'agent', currentSessionId: 'a', isMobile: false,
      uiCapabilities: capabilities, api: api as unknown as ApiFacade, restoreSession: false, resetCompaction: () => {} });
    return null;
  }
  renderToString(createElement(Probe));
  return { actions, api };
}
const start = (runId = 'run-a', source: 'run' | 'restore' = 'restore') => {
  useStreamingStore.getState().setSessionStreaming('a', true);
  useStreamingStore.getState().updateActivity({ sessionId: 'a', runId, source, status: 'running', phase: '正在处理' });
};

describe('trailing feedback reconciles with durable session state', () => {
  beforeEach(() => {
    useBootstrapStore.getState().setAgentId('agent');
    useBootstrapStore.getState().setCapabilities(caps);
    useSessionStore.getState().setCurrentSessionId('a');
    useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().resetRun();
  });

  it.each(['completed', 'failed', 'cancelled'])('settles a background %s run on returning to its session', async status => {
    start();
    const { actions, api } = lifecycle({ getSession: vi.fn().mockResolvedValue({ ActiveInvocationId: 'run-a', ActiveRunStatus: status }) });
    await actions.loadSession('a');
    expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity('a')?.status).toBe(status === 'cancelled' ? 'stopped' : status);
    expect(api.subscribeRunEvents).not.toHaveBeenCalled();
  });

  it('settles from terminal history when the active pointer has already been cleared', async () => {
    start();
    const { actions } = lifecycle({ getSession: vi.fn().mockResolvedValue({}),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: [{ InvocationId: 'run-a', SeqId: 3,
        EventType: 'run_status', Content: { status: 'completed' } }], Total: 1 }) });
    await actions.loadSession('a');
    expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(false);
  });

  it('does not let stale terminal metadata settle a newer native run', async () => {
    start('new-run', 'run');
    const { actions } = lifecycle({ getSession: vi.fn().mockResolvedValue({ ActiveInvocationId: 'old-run', ActiveRunStatus: 'completed' }) });
    await actions.loadSession('a');
    expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(true);
    expect(useStreamingStore.getState().getSessionActivity('a')?.runId).toBe('new-run');
  });

  it('does not settle the root run from a child scope terminal', async () => {
    start();
    const { actions } = lifecycle({ getSession: vi.fn().mockResolvedValue({}),
      listSessionEvents: vi.fn().mockResolvedValue({ Events: [{ InvocationId: 'run-a', SeqId: 3,
        EventType: 'run.completed', Content: { runtime_event: { parent_scope_id: 'root' } } }], Total: 1 }) });
    await actions.loadSession('a');
    expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(true);
  });

  it('keeps the native owner on session return instead of opening another stream', async () => {
    start('run-a', 'run');
    const { actions, api } = lifecycle({ getSession: vi.fn().mockResolvedValue({ ActiveInvocationId: 'run-a', ActiveRunStatus: 'running' }) });
    await actions.loadSession('a');
    expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().getSessionActivity('a')).toMatchObject({ source: 'run', phase: '正在处理' });
  });

  it('clears completed progress while supplementary history is still loading', async () => {
    start();
    let release!: (page: Awaited<ReturnType<ApiFacade['listSessionEvents']>>) => void;
    const detail = new Promise<Awaited<ReturnType<ApiFacade['listSessionEvents']>>>(resolve => { release = resolve; });
    const { actions } = lifecycle({ getSession: vi.fn().mockResolvedValue({ ActiveInvocationId: 'run-a', ActiveRunStatus: 'completed' }),
      listSessionEvents: vi.fn().mockReturnValue(detail) });
    const loading = actions.loadSession('a');
    try {
      await vi.waitFor(() => expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(false));
    } finally {
      release({ Events: [], Total: 0 } as Awaited<ReturnType<ApiFacade['listSessionEvents']>>);
      await loading;
    }
  });

  it('does not reattach a completed local run in response to a stale active projection', async () => {
    start('run-a', 'run');
    useStreamingStore.getState().setSessionStreaming('a', false);
    useStreamingStore.getState().updateActivity({ sessionId: 'a', status: 'completed', phase: '运行完成' });
    const { actions, api } = lifecycle({ getSession: vi.fn().mockResolvedValue({ ActiveInvocationId: 'run-a', ActiveRunStatus: 'running' }) });
    await actions.loadSession('a');
    expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(false);
  });

  it('reports an unconfirmed state when the session query fails', async () => {
    start();
    const warning = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const { actions } = lifecycle({ getSession: vi.fn().mockRejectedValue(new TypeError('offline')) });
      await actions.loadSession('a');
      expect(useStreamingStore.getState().getSessionActivity('a')?.phase).toBe('正在确认任务状态');
      expect(useStreamingStore.getState().isSessionStreaming('a')).toBe(true);
    } finally { warning.mockRestore(); }
  });
});

const aguiCaps = {
  ...caps,
  HostedChat: {
    Enabled: true,
    PreferredTransport: 'ag-ui',
    Transports: [{ Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui',
      Version: 'v1', Capabilities: { SessionEventReplay: true } }],
  },
} as UiCapabilities;

const responsesCaps = {
  ...caps,
  HostedChat: {
    Enabled: true, PreferredTransport: 'responses',
    Transports: [{ Protocol: 'responses', Runtime: 'ksadk', Endpoint: '/v1/responses',
      Version: 'v1', Capabilities: { Interrupt: true, Cancel: false } }],
  },
} as UiCapabilities;

function kernelStatus(fields: Record<string, unknown>) {
  return {
    schema_version: 1,
    agent_instance_id: 'instance',
    instance_state: 'ready',
    session_id: 'a',
    inbox_depth: 0,
    capability: {
      schema_version: 1, ...Object.fromEntries([
        'cancel', 'pause', 'resume', 'submit_interaction', 'attach',
        'steer', 'inject', 'checkpoint', 'durable_restore',
      ].map(key => [key, { supported: true, mode: 'native' }])),
    },
    ...fields,
  };
}

function terminalStream() {
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
      controller.close();
    },
  });
}

describe.each([['AG-UI', aguiCaps], ['Responses', responsesCaps]] as const)('Kernel %s restore after a page reload', (_, transportCaps) => {
  beforeEach(() => {
    useBootstrapStore.getState().setAgentId('agent');
    useBootstrapStore.getState().setCapabilities(transportCaps);
    useSessionStore.getState().setCurrentSessionId('a');
    useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().resetRun();
  });

  it('subscribes to the original Kernel Run even when GetSession has no active invocation', async () => {
    const getSession = vi.fn().mockResolvedValue({});
    const getAgentStatus = vi.fn().mockResolvedValue(kernelStatus({
      active_run_state: 'running', active_run_id: 'kernel-run', session_event_seq: 20,
    }));
    const { actions, api } = lifecycle({ getSession, getAgentStatus,
      subscribeRunEvents: vi.fn().mockImplementation(async () => terminalStream()) }, transportCaps);
    await actions.loadSession('a');
    expect(getAgentStatus).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ agentId: 'agent', sessionId: 'a' }));
    expect(api.subscribeRunEvents).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'a', invocationId: 'kernel-run', afterSeqId: 0,
    }, expect.anything());
    expect(getSession).not.toHaveBeenCalled();
    expect(api.runAgent).not.toHaveBeenCalled();
  });

  it('waits for a queued command to acquire its Run identity', async () => {
    const getAgentStatus = vi.fn()
      .mockResolvedValueOnce(kernelStatus({ active_run_state: 'pending', inbox_depth: 1 }))
      .mockResolvedValue(kernelStatus({ active_run_state: 'running', active_run_id: 'kernel-run' }));
    const { actions, api } = lifecycle({ getAgentStatus,
      subscribeRunEvents: vi.fn().mockImplementation(async () => terminalStream()) }, transportCaps);
    await actions.loadSession('a');
    await vi.waitFor(() => expect(getAgentStatus).toHaveBeenCalledTimes(2), { timeout: 2_000 });
    expect(api.subscribeRunEvents).toHaveBeenCalledExactlyOnceWith({
      sessionId: 'a', invocationId: 'kernel-run', afterSeqId: 0,
    }, expect.anything());
    expect(api.runAgent).not.toHaveBeenCalled();
  });

  it('returns the history while queued and stops polling when the session changes', async () => {
    vi.useFakeTimers();
    try {
      const getAgentStatus = vi.fn(({ sessionId }: { sessionId?: string; signal?: AbortSignal }) => Promise.resolve(
        kernelStatus(sessionId === 'a' ? { active_run_state: 'pending', inbox_depth: 1 } : { session_id: sessionId }),
      ));
      const { actions, api } = lifecycle({ getAgentStatus }, transportCaps);
      await actions.loadSession('a');
      expect(getAgentStatus).toHaveBeenCalledTimes(1);
      const [initialRequest] = getAgentStatus.mock.calls[0];
      expect(useSessionStore.getState().messageHistory.a?.isLoadingInitial).toBe(false);
      await actions.loadSession('b');
      expect(initialRequest.signal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getAgentStatus.mock.calls.map(([request]) => request.sessionId)).toEqual(['a', 'b']);
      expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops watching once Kernel reports that the queue is idle', async () => {
    vi.useFakeTimers();
    try {
      const getAgentStatus = vi.fn()
        .mockResolvedValueOnce(kernelStatus({ active_run_state: 'pending', inbox_depth: 1 }))
        .mockResolvedValue(kernelStatus({ inbox_depth: 0 }));
      const { actions, api } = lifecycle({ getAgentStatus }, transportCaps);
      await actions.loadSession('a');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getAgentStatus).toHaveBeenCalledTimes(2);
      expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('falls back after a bounded number of transient errors before the first status', async () => {
    vi.useFakeTimers();
    try {
      const getAgentStatus = vi.fn().mockRejectedValue(new ApiError(503, 'unavailable'));
      const getSession = vi.fn().mockResolvedValue({});
      const { actions, api } = lifecycle({ getAgentStatus, getSession }, transportCaps);
      await actions.loadSession('a');
      expect(getAgentStatus).toHaveBeenCalledTimes(1);
      expect(getSession).not.toHaveBeenCalled();
      expect(useSessionStore.getState().messageHistory.a?.isLoadingInitial).toBe(false);
      await vi.advanceTimersByTimeAsync(10_000);
      expect(getAgentStatus).toHaveBeenCalledTimes(4);
      expect(getSession).toHaveBeenCalledExactlyOnceWith('a');
      expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([403, 404, 409, 501])('uses the legacy session status without retrying HTTP %i', async code => {
    const getAgentStatus = vi.fn().mockRejectedValue(new ApiError(code, 'Kernel status unavailable'));
    const getSession = vi.fn().mockResolvedValue({});
    const { actions } = lifecycle({ getAgentStatus, getSession }, transportCaps);
    await actions.loadSession('a');
    expect(getAgentStatus).toHaveBeenCalledTimes(1);
    expect(getSession).toHaveBeenCalledExactlyOnceWith('a');
  });

  it('rereads the history head once when the Run finished during hydration', async () => {
    const answer = { MessageId: 'assistant', Role: 'assistant', Content: { text: 'The answer' }, SeqId: 22 };
    const user = { MessageId: 'user', Role: 'user', Content: { text: 'The question' }, SeqId: 20 };
    const history = { CursorSource: 'runtime', HasMore: false };
    const listSessionMessages = vi.fn()
      .mockResolvedValueOnce({ ...history, Messages: [user], LatestSeqId: 20, SnapshotSeqId: 20 })
      .mockResolvedValue({ ...history, Messages: [user, answer], LatestSeqId: 22, SnapshotSeqId: 22 });
    const { actions, api } = lifecycle({ listSessionMessages,
      getAgentStatus: vi.fn().mockResolvedValue(kernelStatus({ session_event_seq: 23 })) }, transportCaps);
    await actions.loadSession('a');
    expect(listSessionMessages).toHaveBeenCalledTimes(2);
    expect(useMessageStore.getState().messages.map(message => message.id)).toEqual(['user', 'assistant']);
    expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    expect(api.runAgent).not.toHaveBeenCalled();
  });

  it.each([
    { accepted: true, currentRun: 'wait-run', observe: true },
    { accepted: false, currentRun: 'wait-run', observe: false },
    { accepted: true, currentRun: 'another-run', observe: false },
  ])('only follows an admitted answer on the matching waiting run ($accepted, $currentRun)',
    async ({ accepted, currentRun, observe }) => {
      const sessionId = 'a';
      const events = [
        { EventType: 'interaction.requested', SessionId: sessionId, InvocationId: 'wait-run',
          SeqId: 1, Content: { interaction_id: 'approval', kind: 'approval', revision: 1 } },
        ...(accepted ? [{ EventType: 'control.command_accepted', SessionId: sessionId, SeqId: 2, Content: {
          command_type: 'submit_interaction', status: 'accepted', command_id: 'cmd',
          interaction_submission: { run_id: 'wait-run', interaction_id: 'approval', expected_revision: 1 },
        } }] : []),
      ];
      const { actions, api } = lifecycle({
        listSessionEvents: vi.fn().mockResolvedValue({ Events: events, Total: events.length }),
        getAgentStatus: vi.fn().mockResolvedValue(kernelStatus({
          active_run_state: 'waiting', active_run_id: currentRun,
        })),
        subscribeRunEvents: vi.fn(() => new Promise<ReadableStream<Uint8Array>>(() => {})),
      }, transportCaps);
      try {
        await actions.loadSession(sessionId);
        if (accepted) expect(sharedInteractionStore.get(sessionId, 'approval')?.status).toBe('resolving');
        expect(api.subscribeRunEvents).toHaveBeenCalledTimes(observe ? 1 : 0);
        expect(api.runAgent).not.toHaveBeenCalled();
      } finally {
        actions.runSubscriptionAbortRef.current?.abort();
        sharedInteractionStore.clearSession(sessionId);
      }
    });

  it('keeps the accepted interaction subscription when an earlier status read returns waiting', async () => {
    let resolveStatus!: (value: unknown) => void;
    const getAgentStatus = vi.fn(() => new Promise(resolve => { resolveStatus = resolve; }));
    const listSessionMessages = vi.fn().mockResolvedValue({
      Messages: [], LatestSeqId: 13, SnapshotSeqId: 13, CursorSource: 'runtime', HasMore: false,
    });
    const subscribeRunEvents = vi.fn(() => new Promise<ReadableStream<Uint8Array>>(() => {}));
    const { actions } = lifecycle({ listSessionMessages, getAgentStatus, subscribeRunEvents }, transportCaps);
    const loading = actions.loadSession('a');
    await vi.waitFor(() => expect(getAgentStatus).toHaveBeenCalledOnce());
    actions.followAcceptedInteraction({ sessionId: 'a', runId: 'resumed' } as Interaction);
    const observer = actions.runSubscriptionAbortRef.current;
    expect(observer).toBeTruthy();
    getAgentStatus.mockResolvedValue(kernelStatus({ active_run_state: 'running', active_run_id: 'resumed' }));
    resolveStatus(kernelStatus({ active_run_state: 'waiting', active_run_id: 'resumed', inbox_depth: 1, session_event_seq: 14 }));
    await loading;
    expect(observer?.signal.aborted).toBe(false);
    expect(listSessionMessages).toHaveBeenCalledOnce();
    expect(subscribeRunEvents).toHaveBeenCalledOnce();
    observer?.abort();
  });

  it('does not open a second stream when the original browser run still owns the session', async () => {
    start('agui-wire-run', 'run');
    const { actions, api } = lifecycle({
      getAgentStatus: vi.fn().mockResolvedValue(kernelStatus({ active_run_state: 'running', active_run_id: 'kernel-run' })),
    }, transportCaps);
    await actions.loadSession('a');
    expect(api.subscribeRunEvents).not.toHaveBeenCalled();
    expect(useStreamingStore.getState().getSessionActivity('a')?.runId).toBe('agui-wire-run');
  });
});
