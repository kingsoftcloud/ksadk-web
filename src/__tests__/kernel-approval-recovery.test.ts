import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { readFileSync } from 'node:fs';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { sharedInteractionStore } from '../core/interaction/index.js';
import { useSessionLifecycle } from '../hooks/useSessionLifecycle.js';
import { useBootstrapStore } from '../stores/bootstrap.js';
import { useSessionStore } from '../stores/session.js';
import { useMessageStore } from '../stores/message.js';
import { useStreamingStore } from '../stores/streaming.js';
import { dispatchRunEventToStores } from '../core/run/dispatcher.js';
import type { ApiFacade } from '../core/api/types.js';
import type { UiCapabilities } from '../types/capabilities.js';
import type { Interaction } from '../core/interaction/types.js';

const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl',import.meta.url),'utf8')
  .trim().split('\n').map(line=>JSON.parse(line)).filter(row=>row.kind==='runtime_event').map(row=>({...row.payload,family:'runtime',
    ...(row.payload.parent_scope_id && row.payload.item_kind==='message'?{item_kind:'artifact'}:{})}));
const caps = {KernelSessionEventsByCommand:true,RunLifecycle:{Enabled:true,Resume:true,Checkpoints:false},ConversationSurface:{
  apiVersion:'conversation.ksadk.io/v1',kind:'ConversationSurface',surfaceId:'surface',sessionId:'session',providerRef:'test',
  inputs:[{name:'ksadk.presentation',mode:'native'}],outputs:[{name:'agent.block',mode:'translated'}],
}} as UiCapabilities;

function lifecycle(api: Partial<ApiFacade>) {
  let actions!:ReturnType<typeof useSessionLifecycle>;
  function Probe() {actions=useSessionLifecycle({agentId:'agent',currentSessionId:'session',isMobile:false,uiCapabilities:caps,
    api:api as ApiFacade,resetCompaction:()=>{},restoreSession:false});return null}
  renderToString(createElement(Probe));return actions;
}
const wire = (items: typeof frames) => new TextEncoder().encode(items.map(f=>`data: ${JSON.stringify({
  EventId:f.event_id,SessionId:'session',InvocationId:f.run_id,SeqId:f.seq,
  EventType:f.event_type.startsWith('run.')?'run_status':f.event_type,
  Content:{runtime_event:f,...(f.event_type==='run.completed'?{status:'completed'}:{})},
})}\n\n`).join(''));

describe('native approval/reload recovery',()=>{
  beforeEach(()=>{
    useBootstrapStore.getState().setAgentId('agent');useBootstrapStore.getState().setCapabilities(caps);
    useSessionStore.getState().setCurrentSessionId('session');useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().resetRun();
  });
  it('renders remote text/tools from the wrapped recovery stream before root completion',async()=>{
    let controller!:ReadableStreamDefaultController<Uint8Array>;
    const subscribe=vi.fn(async()=>new ReadableStream<Uint8Array>({start(c){controller=c;c.enqueue(wire(frames.slice(0,13)))} }));
    const api={listSessionMessages:vi.fn().mockResolvedValue({Messages:[],LatestSeqId:900,HasMore:false,NextCursor:null}),
      listSessionEvents:vi.fn().mockResolvedValue({Events:[],Total:0}),
      getSession:vi.fn().mockResolvedValue({ActiveRunStatus:'running',ActiveInvocationId:'root-run-1'}),subscribeRunEvents:subscribe};
    const actions=lifecycle(api);await actions.loadSession('session');
    await vi.waitFor(()=>expect(JSON.stringify(useMessageStore.getState().messages)).toContain('first answer'));
    expect(useMessageStore.getState().messages.some(m=>m.agentBlock)).toBe(true);
    expect(JSON.stringify(useMessageStore.getState().messages)).toContain('query_metrics');
    expect(subscribe).toHaveBeenCalledWith({sessionId:'session',invocationId:'root-run-1',afterSeqId:0},expect.anything());
    controller.enqueue(wire(frames.slice(13)));controller.close();
    await vi.waitFor(()=>expect(JSON.stringify(useMessageStore.getState().messages)).toContain('Root final answer'));
    expect(useMessageStore.getState().messages.filter(m=>m.agentBlock)).toHaveLength(1);
    actions.runSubscriptionAbortRef.current?.abort();
  });
  it('does not open a competing recovery subscription while the native run owner is still streaming',()=>{
    const subscribe=vi.fn();const actions=lifecycle({subscribeRunEvents:subscribe});
    useStreamingStore.getState().setSessionStreaming('session',true);
    useStreamingStore.getState().updateActivity({sessionId:'session',runId:'root-run-1',source:'run',status:'running'});
    actions.followAcceptedInteraction({sessionId:'session',runId:'root-run-1'} as Interaction);
    expect(subscribe).not.toHaveBeenCalled();
  });
  it.each(['resolving', 'resolved', 'switched'] as const)(
    'hands off an accepted decision when the live stream closes (%s)', async status => {
      const subscribe = vi.fn(() => new Promise<ReadableStream<Uint8Array>>(() => {}));
      const actions = lifecycle({ subscribeRunEvents: subscribe });
      const record = { sessionId: 'session', interactionId: 'approval', runId: 'root-run-1',
        revision: 1, status: 'resolving', extensions: { submit_command_id: 'command' } } as Interaction;
      const read = vi.spyOn(sharedInteractionStore, 'get').mockReturnValue(record);
      try {
        const stream = useStreamingStore.getState();
        stream.setSessionStreaming('session', true);
        stream.updateActivity({ sessionId: 'session', runId: record.runId, source: 'run', status: 'waiting' });
        actions.followAcceptedInteraction(record);
        expect(subscribe).not.toHaveBeenCalled();
        if (status === 'resolved') read.mockReturnValue({ ...record, status: 'resolved' });
        if (status === 'switched') useSessionStore.getState().setCurrentSessionId('other');
        stream.setSessionStreaming('session', false);
        await Promise.resolve();
        expect(subscribe).toHaveBeenCalledTimes(status === 'resolving' ? 1 : 0);
      } finally {
        read.mockRestore();
        actions.runSubscriptionAbortRef.current?.abort();
      }
    },
  );
  it.each(['running', 'waiting', 'ended'] as const)('follows the bound approval run with exactly one output owner (%s)', status => {
    const subscribe = vi.fn(() => new Promise<ReadableStream<Uint8Array>>(() => {}));
    const actions = lifecycle({ subscribeRunEvents: subscribe });
    useStreamingStore.getState().setSessionStreaming('session', status !== 'ended');
    useStreamingStore.getState().updateActivity({sessionId:'session',runId:'wire',source:'run',
      status: status === 'ended' ? 'completed' : status});
    dispatchRunEventToStores({type:'run_identity_bound',sessionId:'session',
      previousInvocationId:'wire',invocationId:'root-run-1'});
    actions.followAcceptedInteraction({sessionId:'session',runId:'root-run-1'} as Interaction);
    expect(subscribe).toHaveBeenCalledTimes(status === 'ended' ? 1 : 0);
  });

});

// Reduced from SubscribeRunEvents on the local LangGraph demo. Keep the real
// sequence gaps across the two waits, replace native ids and drop private data.
const localFrames = readFileSync(new URL('./fixtures/local-approval-replay.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line));

it('replays a local approval from zero before history negotiation and ignores unrelated terminals', async () => {
  const localCaps = { ...caps, KernelSessionEventsByCommand: false, ConversationSurface: undefined };
  useBootstrapStore.getState().setAgentId('agent');
  useBootstrapStore.getState().setCapabilities(localCaps);
  useSessionStore.getState().setCurrentSessionId('session');
  useMessageStore.getState().setMessages([{ id: 'wire', invocationId: 'local-run',
    role: 'model', content: '正在核对 12 行样例数据。', timestamp: 1 }]);
  useStreamingStore.getState().resetRun();
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const subscribeRunEvents = vi.fn(async () => new ReadableStream<Uint8Array>({ start(c) { controller = c; } }));
  const actions = lifecycle({ subscribeRunEvents });
  actions.followAcceptedInteraction({ sessionId: 'session', runId: 'local-run' } as Interaction);
  try {
    await vi.waitFor(() => expect(subscribeRunEvents).toHaveBeenCalledOnce());
    const waiting = localFrames.filter(frame => frame.seq < 50);
    controller.enqueue(wire(waiting));
    controller.enqueue(wire(waiting));
    const rows = () => useMessageStore.getState().messages;
    await vi.waitFor(() => expect(rows().filter(m => m.tools?.save_review?.status === 'completed')).toHaveLength(1));
    expect(rows().map(m => m.content).filter(Boolean)).toEqual([
      '正在核对 12 行样例数据。', '核对完成，等待确认是否生成摘要。',
    ]);
    controller.enqueue(new TextEncoder().encode('data: {"SessionId":"other","InvocationId":"local-run","SeqId":90,"EventType":"run.failed"}\n\n'));
    controller.enqueue(wire(localFrames.filter(frame => frame.seq >= 50)));
    controller.close();
    await vi.waitFor(() => expect(rows().filter(m => m.content === '已保留核对回执，未生成摘要。')).toHaveLength(1));
    expect(rows().filter(m => m.tools?.save_review)).toHaveLength(1);
  } finally {
    actions.runSubscriptionAbortRef.current?.abort();
  }
});

it.each(['run.canceled', 'run.cancelled'])('shows one root %s receipt on the last page and after prepending the run', async event_type => {
  const { rebuildPersistedSessionHistory } = await import('../utils/persisted-session-history.js');
  const terminal = { ...localFrames[0], event_type, event_id: 'stop', seq: 52, status: 'canceled' };
  const records = [...localFrames.filter(frame => frame.seq < 50), terminal,
    { ...terminal, event_id: 'stop-copy', seq: 53 }].map(frame => ({
      SessionId: 'session', InvocationId: frame.run_id, SeqId: frame.seq,
      EventId: frame.event_id, EventType: frame.event_type, Content: { runtime_event: frame },
    }));
  for (const page of [records.slice(-2), records]) {
    const { messages } = rebuildPersistedSessionHistory([], page, 'session');
    expect(messages.filter(m => m.role === 'system')).toMatchObject([
      { status: 'cancelled', content: '本次运行已取消', invocationId: 'local-run' },
    ]);
    if (page === records) expect(messages.filter(m => m.tools?.save_review?.status === 'completed')).toHaveLength(1);
  }
});

it('waits for a real root terminal and keeps it when a conflicting status arrives late', async () => {
  const { RuntimeConversationIngress } = await import('../core/conversation/runtime-ingress.js');
  const { projectConversationItems } = await import('../core/conversation/presentation.js');
  const ingress = new RuntimeConversationIngress('session');
  const apply = (event_type: string, fields = {}) => {
    ingress.apply({ ...localFrames[0], event_type, event_id: event_type, ...fields });
    return projectConversationItems(ingress.snapshot());
  };
  apply('run.started');
  expect(apply('run.interrupted', { interaction_id: 'next' }).terminalStatus).toBeUndefined();
  expect(apply('run.interrupted', { event_id: 'adk-wait', reason: 'input_required' }).terminalStatus).toBeUndefined();
  expect(apply('run.canceled')).toMatchObject({ terminalStatus: 'failed', terminalReason: 'cancelled' });
  expect(apply('run.completed').terminalReason).toBe('cancelled');
  expect(apply('run.failed').fallbacks).toHaveLength(0);
});

it('clears an ADK wait on resolution without losing a parallel interaction', async () => {
  const { createRunReplay } = await import('../core/run/replay.js');
  const replay = createRunReplay('session', 'run', 'flat-v1');
  const record = (EventType: string, frame: Record<string, string>) =>
    replay.observeWait({ EventType, SessionId: 'session', InvocationId: 'run', Content: { runtime_event: frame } });
  record('run.interrupted', { reason: 'input_required' });
  expect(replay.awaitingInput()).toBe(true);
  record('run.interrupted', { interaction_id: 'approval' });
  record('interaction.resolved', { interaction_id: 'other' });
  expect(replay.awaitingInput()).toBe(true);
  record('interaction.resolved', { interaction_id: 'approval' });
  expect(replay.awaitingInput()).toBe(false);
  record('run.interrupted', { reason: 'input_required' });
  record('run.resumed', {});
  expect(replay.awaitingInput()).toBe(false);
});

it('limits control terminals to root transitions for this session', async () => {
  const { sessionEventRunStatus } = await import('../utils/run-state.js');
  const status = (fields = {}) => sessionEventRunStatus({
    EventType: 'control.run_transition', SessionId: 'session', InvocationId: 'run',
    Content: { session_event: {
      session_id: 'session', family: 'control', event_type: 'control.run_transition',
      run_id: 'run', payload: { state: 'interrupted' }, ...fields,
    } },
  });
  expect(status()).toBe('interrupted');
  expect(status({ session_id: 'other' })).toBe('');
  expect(status({ parent_scope_id: 'child' })).toBe('');
  expect(status({ payload: { parent_scope_id: 'child', state: 'cancelled' } })).toBe('');
  expect(status({ family: 'runtime' })).toBe('');
  expect(status({ event_type: 'control.command_rejected' })).toBe('');
});

it('applies the same nested ownership checks to history pages and live recovery', async () => {
  const { createRunReplay } = await import('../core/run/replay.js');
  const { rebuildPersistedSessionHistory } = await import('../utils/persisted-session-history.js');
  const frame = { ...localFrames[0], event_type: 'run.canceled', status: 'canceled' };
  const record = {
    SessionId: 'session', InvocationId: 'public-request', SeqId: 52,
    EventId: frame.event_id, EventType: frame.event_type,
    Content: { session_event: { session_id: 'session', family: 'runtime', run_id: frame.run_id, payload: frame } },
  };
  const replay = createRunReplay('session', 'public-request', 'flat-v1');
  for (const patch of [{ session_id: 'another-session' }, { run_id: 'another-run' }]) {
    const bad = { ...record, Content: { session_event: {
      ...record.Content.session_event, payload: { ...frame, ...patch },
    } } };
    expect(replay.accepts(bad)).toBe(false);
    expect(rebuildPersistedSessionHistory([], [bad], 'session').messages).toEqual([]);
  }
  expect(replay.accepts(record)).toBe(true);
  expect(rebuildPersistedSessionHistory([], [record], 'session').messages)
    .toMatchObject([{ status: 'cancelled', invocationId: frame.run_id }]);
});

it('honors a server-bound invocation alias while keeping native identities stable across retries', async () => {
  const { createRunReplay } = await import('../core/run/replay.js');
  const { mergeConversationRunMessages } = await import('../core/conversation/hosted.js');
  const replay = createRunReplay('session', 'public-request', 'flat-v1');
  const record = (frame: typeof localFrames[number]) => ({
    EventId: frame.event_id, InvocationId: 'public-request', SessionId: 'session',
    EventType: frame.event_type, SeqId: frame.seq,
    Content: { session_event: { session_id: 'session', run_id: frame.run_id, family: 'runtime', payload: frame },
      runtime_event: frame },
  });
  let rows: ReturnType<typeof mergeConversationRunMessages> = [
    { id: 'wire', role: 'model', content: '正在核对', timestamp: 1, invocationId: 'public-request' },
  ];
  for (const frame of localFrames) {
    expect(replay(record(frame), result => {
      rows = mergeConversationRunMessages(rows, result, undefined, 'public-request');
    })).toBe(true);
    const wrong = record({ ...frame, seq: 900, event_id: 'invalid', run_id: 'another-run' });
    expect(replay(wrong)).toBe(false);
    const conflict = record(frame);
    conflict.Content.runtime_event = { ...frame, run_id: 'unrelated' };
    expect(replay(conflict)).toBe(false);
  }
  expect(rows.every(row => row.runId === 'local-run')).toBe(true);
  expect(rows.filter(row => row.tools?.save_review)).toHaveLength(1);
  expect(rows.at(-1)?.content).toBe('已保留核对回执，未生成摘要。');
});

it.each([true, false])('pages through remote details without losing an older vote (early click: %s)', async early => {
  useBootstrapStore.getState().setAgentId('agent');
  useBootstrapStore.getState().setCapabilities(caps);
  useSessionStore.getState().clearSessionMessageHistory();
  useSessionStore.getState().setCurrentSessionId('session');
  useStreamingStore.getState().resetRun();
  useMessageStore.getState().setMessages([]);
  const items = frames.map(frame => {
    const seq = frame.seq + 2;
    const Event = { EventId: frame.event_id, EventType: frame.event_type, SeqId: seq, SessionId: 'session',
      InvocationId: frame.run_id, Content: { runtime_event: { ...frame, seq } } };
    return { Event, ItemId: Event.EventId, SeqId: seq, InvocationId: frame.run_id, EventType: frame.event_type };
  });
  const earlier = ['user_message', 'assistant_message'].map((type, index) => ({
    ItemId: 'old-' + index, EventType: type, InvocationId: 'prior', SeqId: index + 1,
    Event: { EventId: 'old-' + index, EventType: type, SessionId: 'session', InvocationId: 'prior', SeqId: index + 1,
      Content: { parts: [{ text: index ? 'previous answer' : 'previous question' }] }, Metadata: index ? { response_id: 'prior' } : {} },
  }));
  const source = { HistoryEpoch: 'epoch', CursorSource: 'runtime', SnapshotSeqId: items.at(-1)!.SeqId };
  const head = { ...source, HistoryView: 'timeline-v1', LatestSeqId: source.SnapshotSeqId, Messages: [],
    Items: items.slice(13), HasMore: true, NextItemCursor: 'tail' };
  const read = vi.fn().mockResolvedValueOnce(head)
    .mockResolvedValueOnce({ ...head, Items: items.slice(7, 13), NextItemCursor: 'overlap' })
    .mockResolvedValueOnce({ ...head, Items: [...earlier, ...items.slice(0, 7)], HasMore: false, NextItemCursor: null });
  const gate = Promise.withResolvers<void>();
  const details = vi.fn().mockImplementationOnce(async () => {
    await gate.promise;
    return { ...source, Events: [items[0].Event] };
  }).mockResolvedValueOnce({ ...source, Events: items.slice(0, 13).reverse().map(row => row.Event) });
  const actions = lifecycle({ listSessionMessages: read, listSessionEvents: details,
    getSession: vi.fn().mockResolvedValue({}), getResponseFeedback: vi.fn().mockResolvedValue({ Feedback: { Rating: 'up' } }) });
  const loading = actions.loadSession('session');
  await vi.waitFor(() => expect(details).toHaveBeenCalled());
  const requested = early ? actions.loadOlderSessionMessages('session') : null;
  gate.resolve();
  await loading;
  await (requested ?? actions.loadOlderSessionMessages('session'));
  await vi.waitFor(() => expect(useMessageStore.getState().messages.find(row => row.role === 'model' && row.responseId === 'prior')?.feedback?.rating).toBe('up'));
  const rows = useMessageStore.getState().messages;
  expect(rows.filter(row => row.agentBlock)).toHaveLength(1);
  expect(rows.filter(row => row.content === 'Root final answer')).toHaveLength(1);
  expect(read.mock.calls.map(([, options]) => options.itemCursor)).toEqual([undefined, 'tail', 'overlap']);
});
