import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiFacade } from '../core/api/types.js';
import { dispatchRunEventToStores, resetDispatcherState } from '../core/run/dispatcher.js';
import { RunEngineImpl } from '../core/run/engine.js';
import { createRunReplay } from '../core/run/replay.js';
import type { RunEvent } from '../core/run/types.js';
import { KernelRunEventTranslator } from '../core/stream/kernel-events.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useStreamingStore } from '../stores/streaming.js';
import { sessionEventRunStatus } from '../utils/run-state.js';

type Frame = Record<string, unknown>;
type Snapshot = Extract<RunEvent, { type: 'conversation_snapshot' }>['result'];
const source = { framework: 'langgraph' };
const privateSource = { ...source, metadata: { conversation_visibility: 'internal' } };

function packet(items: Frame[], terminal: Frame = {}) {
  return [
    { event_type: 'run.started' }, ...items, { event_type: 'run.completed', ...terminal },
  ].map((row, i) => ({
    schema_version: 2, family: 'runtime', session_id: 's', run_id: 'r', scope_id: 'root',
    source, event_id: 'e-' + i, seq: i + 1, ...row,
  }));
}

function message(text: string, fields: Frame = {}) {
  const part = { content_type: 'text', part_id: 'part', text };
  const item = { item_kind: 'message', item_id: 'reply', scope_id: 'model', ...fields };
  return [
    { ...item, event_type: 'item.started', phase: 'final_answer' },
    { ...item, event_type: 'item.updated', op: 'append', update: part },
    { ...item, event_type: 'item.completed', snapshot: { parts: [part] } },
  ];
}

function bytes(text: string) {
  return new ReadableStream({ start(controller) {
    controller.enqueue(new TextEncoder().encode(text));
    controller.close();
  } });
}

async function play(frames: Frame[], profile: 'agent-block-v1' | 'flat-v1' = 'flat-v1') {
  const receipt = { ReceiptStatus: 'accepted', CommandId: 'admitted', PresentationProfile: profile };
  const api = {
    runAgent: async () => bytes(JSON.stringify({ Data: receipt })),
    subscribeSessionEvents: async () => bytes(frames.map(row => 'data: ' + JSON.stringify(row) + '\n\n').join('')),
  } as unknown as ApiFacade;
  const engine = new RunEngineImpl(api);
  const settled = vi.fn();
  const snapshots: Snapshot[] = [];
  const events: string[] = [];
  useSessionStore.getState().setCurrentSessionId('s');
  engine.subscribe(event => {
    dispatchRunEventToStores(event);
    if (event.type === 'conversation_snapshot') snapshots.push(event.result);
    if (event.type === 'stream_event') events.push(String(event.event.EventId));
  });
  engine.updateConfig({
    agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
    selectedModel: '', thinkingMode: 'auto', kernelSessionEventsEnabled: true,
    kernelCommandEventsEnabled: true, presentationProfile: profile,
  });
  engine.start({ sessionId: 's', text: 'question', attachments: [], onSettled: settled });
  await vi.waitFor(() => expect(settled).toHaveBeenCalled());
  expect(settled).toHaveBeenCalledExactlyOnceWith('s', 'completed');
  expect(useStreamingStore.getState().lastSeqId).toBe(frames.at(-1)?.seq);
  return { snapshots, events, messages: useMessageStore.getState().messages };
}

afterEach(() => {
  useStreamingStore.getState().resetRun();
  useMessageStore.getState().setMessages([]);
  useSessionStore.getState().setCurrentSessionId(null);
  resetDispatcherState();
});

describe('public root lifecycle in a kernel stream', () => {
  it.each(['run.failed', 'run.completed', 'run.interrupted'])('ignores an internal %s', async event_type => {
    const frames = packet([{ event_type, source: privateSource }, ...message('public')]);
    const { snapshots, messages, events } = await play(frames);
    expect(events).not.toContain('e-1');
    expect(snapshots.at(-1)?.presentation.output).toBe('public');
    expect(messages.map(row => row.content)).toEqual(['public']);
  });

  it('applies identical visibility to translated and persisted lifecycle records', () => {
    const translator = new KernelRunEventTranslator('s');
    const replay = createRunReplay('s', 'r', 'flat-v1');
    for (const source of [privateSource, { framework: 'langgraph', metadata: { visibility: 'hidden' } }]) {
      const frame = packet([{ event_type: 'run.failed', source }])[1];
      expect(translator.translate(frame)).toBeNull();
      expect(sessionEventRunStatus({ EventType: 'run.failed', Content: { runtime_event: frame } })).toBe('');
      expect(sessionEventRunStatus({ EventType: 'run_status', Content: {
        status: 'failed', session_event: { payload: frame },
      } })).toBe('');
      replay.observeWait({ EventType: 'run.interrupted', Content: { runtime_event: {
        ...frame, event_type: 'run.interrupted', reason: 'input_required',
      } } });
      expect(replay.awaitingInput()).toBe(false);
    }
    replay.observeWait({ EventType: 'run.interrupted', Content: { runtime_event: {
      event_type: 'run.interrupted', interaction_id: 'real',
    } } });
    replay.observeWait({ EventType: 'run.resumed', Content: { runtime_event: {
      event_type: 'run.resumed', source: privateSource,
    } } });
    expect(replay.awaitingInput()).toBe(true);
    expect(sessionEventRunStatus({ EventType: 'control.run_transition', Content: { session_event: {
      family: 'control', event_type: 'control.run_transition', payload: { state: 'failed' },
    } } })).toBe('failed');
  });
});
