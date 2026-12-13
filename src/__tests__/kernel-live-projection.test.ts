import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ApiFacade } from '../core/api/types.js';
import { mergeConversationRunMessages } from '../core/conversation/hosted.js';
import { dispatchRunEventToStores, resetDispatcherState } from '../core/run/dispatcher.js';
import { type ActiveResponsesStream, RunEngineImpl } from '../core/run/engine.js';
import { createRunReplay } from '../core/run/replay.js';
import type { RunEvent } from '../core/run/types.js';
import { KernelRunEventTranslator } from '../core/stream/kernel-events.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useStreamingStore } from '../stores/streaming.js';
import { sessionEventRunStatus } from '../utils/run-state.js';
import { restoreResponsesTranscript } from '../utils/transcript-order.js';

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

function encodeFrames(frames: Frame[]) {
  return frames.map(row => 'data: ' + JSON.stringify(row) + '\n\n').join('');
}

async function play(
  frames: Frame[],
  profile: 'agent-block-v1' | 'flat-v1' = 'flat-v1',
  stream?: ReadableStream<Uint8Array>,
) {
  const receipt = { ReceiptStatus: 'accepted', CommandId: 'admitted', PresentationProfile: profile };
  const api = {
    runAgent: async () => bytes(JSON.stringify({ Data: receipt })),
    subscribeSessionEvents: async () => stream ?? bytes(encodeFrames(frames)),
  } as unknown as ApiFacade;
  const engine = new RunEngineImpl(api);
  const settled = vi.fn();
  const snapshots: Snapshot[] = [];
  const events: string[] = [];
  const activity: number[] = [];
  const observedText = new Map<string, string[]>();
  useSessionStore.getState().setCurrentSessionId('s');
  engine.subscribe(event => {
    dispatchRunEventToStores(event);
    if (event.type === 'conversation_snapshot') snapshots.push(event.result);
    if (event.type === 'stream_event') {
      const id = String(event.event.EventId);
      events.push(id);
      activity.push(useStreamingStore.getState().getSessionActivity('s')?.eventCount ?? 0);
      if (event.event.EventType === 'interaction.requested') {
        observedText.set(id, useMessageStore.getState().messages.map(row => row.content));
      }
    }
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
  return { snapshots, events, activity, observedText, messages: useMessageStore.getState().messages };
}

afterEach(() => {
  useStreamingStore.getState().resetRun();
  useMessageStore.getState().setMessages([]);
  useSessionStore.getState().setCurrentSessionId(null);
  resetDispatcherState();
});

describe('reconnecting to a canonical run', () => {
  it.each(['flat-v1', 'agent-block-v1'] as const)('batches %s snapshots without skipping events, the first token or an approval boundary', async profile => {
    const rows = Array.from({ length: 40 }, (_, i) => message('row ' + i, { item_id: 'reply-' + i }));
    const frames: Frame[] = packet(rows.flat());
    const records = frames.map(frame => ({
      SessionId: 's', InvocationId: 'r', SeqId: Number(frame.seq), EventType: frame.event_type,
      Content: { runtime_event: frame },
    }));
    const approval = { SessionId: 's', InvocationId: 'r', SeqId: 62, EventType: 'interaction.requested',
      Content: { interaction_id: 'review', revision: 1 } };
    const snapshots: Snapshot[] = [];
    const events: number[] = [];
    let beforeRead: number | undefined;
    let beforeApproval: number | undefined;
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0) {
          controller.enqueue(new TextEncoder().encode(encodeFrames(records.slice(0, 31))));
          return;
        }
        beforeRead = snapshots.at(-1)?.cursor;
        const tail = records.slice(61).map(row => ({ ...row, SeqId: row.SeqId + 1 }));
        controller.enqueue(new TextEncoder().encode(encodeFrames([
          ...records.slice(30, 61), { ...approval, SessionId: 'other', SeqId: 9999 }, approval, ...tail,
        ])));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const engine = new RunEngineImpl({ subscribeRunEvents: async () => stream } as ApiFacade);
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', presentationProfile: profile });
    engine.subscribe(event => {
      if (event.type === 'conversation_snapshot') {
        snapshots.push(event.result);
      } else if (event.type === 'stream_event') {
        events.push(Number(event.event.SeqId));
        if (event.event.EventType === 'interaction.requested') beforeApproval = snapshots.at(-1)?.cursor;
      }
    });
    expect(await engine.resumeRun({ sessionId: 's', invocationId: 'r', afterSeqId: 0 })).toBe('completed');
    expect(events).toEqual(Array.from({ length: frames.length + 1 }, (_, i) => i + 1));
    expect(snapshots.find(row => row.state.items.some(item => item.payload.text))?.cursor).toBe(3);
    expect(beforeRead).toBe(31);
    expect(beforeApproval).toBe(61);
    expect(snapshots.at(-1)?.presentation.terminalStatus).toBe('completed');
    expect(snapshots.at(-1)?.state.items.filter(item => item.kind === 'assistant_text')
      .map(item => item.payload.text)).toEqual(rows.map((_, i) => 'row ' + i));
    expect(snapshots.length).toBeLessThanOrEqual(7);
  });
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

describe.each(['flat-v1', 'agent-block-v1'] as const)('live text delivery in %s', profile => {
  it('counts the same events across network splits and shows preceding text at an approval', async () => {
    const [start, delta, end] = message('step');
    const frames = packet([
      start, delta, delta, delta, end,
      { family: 'interaction', event_type: 'interaction.requested', interaction_id: 'approval', kind: 'approval' },
      { family: 'interaction', event_type: 'interaction.resolved', interaction_id: 'approval', outcome: 'rejected' },
      ...message('final', { item_id: 'finish' }),
    ]);
    const grouped = await play(frames, profile);
    expect(grouped.observedText.get('e-6')).toEqual(['step']);
    useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().clearSessionActivity('s');
    const split = await play(frames, profile, new ReadableStream<Uint8Array>({
      start(controller) {
        for (const frame of frames) controller.enqueue(new TextEncoder().encode(encodeFrames([frame])));
        controller.close();
      },
    }));
    expect(grouped.events).toEqual(split.events);
    expect(grouped.observedText).toEqual(split.observedText);
    expect(grouped.activity).toEqual(split.activity);
    expect(grouped.activity).toEqual(frames.map(row => row.seq));
  });

  it('delivers the first token and flushes a burst before the next network read', async () => {
    const [started, delta] = message('a');
    const prefix = 'a'.repeat(80);
    const frames = packet([started, ...Array(80).fill(delta), message(prefix + 'b')[2]]);
    const betweenReads: string[] = [];
    let reads = 0;
    const stream = new ReadableStream<Uint8Array>({
      pull(controller) {
        if (reads++ === 0) {
          controller.enqueue(new TextEncoder().encode(encodeFrames(frames.slice(0, -2))));
          return;
        }
        betweenReads.push(...useMessageStore.getState().messages.map(row => row.content));
        controller.enqueue(new TextEncoder().encode(encodeFrames(frames.slice(-2))));
        controller.close();
      },
    }, { highWaterMark: 0 });
    const { snapshots, messages, events } = await play(frames, profile, stream);
    expect(betweenReads).toEqual([prefix]);
    expect(messages.map(row => row.content)).toEqual([prefix + 'b']);
    expect(events).toEqual(frames.map(row => row.event_id));
    const first = snapshots.find(result => result.state.items.some(item => item.payload.text));
    expect(first?.cursor).toBe(3);
    expect(first?.state.items.find(item => item.kind === 'assistant_text')?.payload.text).toBe('a');
    expect(snapshots.length).toBeLessThanOrEqual(6);
  });

  it('retains each message identity and publishes pending text before non-text facts', async () => {
    const rows = Array.from({ length: 40 }, (_, i) => message('row ' + i, { item_id: 'reply-' + i }));
    const before = rows.slice(0, 20).flat();
    const frames = packet([...before, { event_type: 'run.progress', message: 'working' }, ...rows.slice(20).flat()]);
    const { snapshots, messages, events } = await play(frames, profile);
    const boundary = snapshots.find(result => result.cursor === 1 + before.length);
    expect(boundary?.state.items.filter(item => item.kind === 'assistant_text')).toHaveLength(20);
    expect(messages.map(row => row.content)).toEqual(rows.map((_, i) => 'row ' + i));
    expect(events).toEqual(frames.map(row => row.event_id));
    expect(snapshots.length).toBeLessThanOrEqual(7);
  });
});

describe.each(['flat-v1', 'agent-block-v1'] as const)('live reply withdrawal in %s', profile => {
  const child = { scope_id: 'branch', parent_scope_id: 'root' };
  const stale = { id: 'old', timestamp: 1, role: 'model' as const, runId: 'previous', content: 'draft' };
  const question = { id: 'query', timestamp: 2, role: 'user' as const, invocationId: 'r', content: 'go' };

  it('withdraws an unselected subgraph from the store without removing the question', async () => {
    useMessageStore.getState().setMessages([stale, question]);
    const { snapshots, messages } = await play(packet(message('draft', child), { output_refs: [] }), profile);
    expect(snapshots.at(-1)?.presentation.output).toBe('');
    expect(messages.map(row => [row.id, row.content])).toEqual([['old', 'draft'], ['query', 'go']]);
  });

  it('removes a public preview after its full replacement becomes private', async () => {
    const answer = message('draft');
    const hidden = { ...answer[2], source: privateSource };
    const { messages } = await play(packet([...answer, hidden], {
      output_refs: [{ scope_id: 'model', item_id: 'reply' }],
    }), profile);
    expect(messages).toEqual([]);
  });

  it('withdraws only the draft blocks of a mixed tool and text row', async () => {
    const { snapshots } = await play(packet(message('draft', child), { output_refs: [] }), profile);
    const tools = { check: { name: 'check', args: '{}', output: 'ok', status: 'completed' as const } };
    const text = { id: 'p', type: 'text' as const, content: 'draft', status: 'done' as const };
    const previous = { ...stale, runId: 'r', tools, blocks: [text] };
    const rows = mergeConversationRunMessages([question, previous], snapshots.at(-1)!);
    expect(rows).toEqual([question, { ...previous, content: '', blocks: [] }]);
    expect(previous.blocks).toEqual([text]);
  });

  it('leaves an unrelated private-only replay without public output refs out of a wire transcript', async () => {
    const { snapshots } = await play(packet(message('internal', { source: privateSource })), profile);
    const result = snapshots.at(-1)!;
    expect(mergeConversationRunMessages([stale], result, undefined, stale.runId)).toEqual([stale]);
  });

  it('retains the new answer if the root chose a child with the same item ID', async () => {
    const { messages } = await play(packet(message('draft', child), {
      output_refs: [{ scope_id: 'branch', item_id: 'reply' }],
    }), profile);
    expect(messages.map(row => row.content)).toEqual(['draft']);
  });

  it('reconciles an empty terminal on a background wire without resurrecting its prefix', async () => {
    const { snapshots } = await play(packet(message('draft', child), { output_refs: [] }), profile);
    const output = { ...stale, id: 'wire-text', runId: 'wire' };
    const wire: ActiveResponsesStream = { runId: 'wire', messageId: output.id, message: output };
    const replay = (result: Snapshot) => dispatchRunEventToStores({
      type: 'conversation_snapshot', result, sessionId: 's', replacesInvocationId: wire.runId,
    }, { visible: false, wire });
    replay(snapshots[0]);
    expect(wire.replay).toBeUndefined();
    replay(snapshots.at(-1)!);
    expect(wire.replay?.cursor).toBe(snapshots.at(-1)?.cursor);
    const rows = [stale, question, output];
    expect(restoreResponsesTranscript(rows, rows, wire)).toEqual([stale, question]);
  });

  it('permits an authoritative shorter answer but keeps a live prefix through a partial replay', async () => {
    const { snapshots } = await play(packet(message('revised')), profile);
    const output = { ...stale, id: 'wire-reply', runId: 'wire', content: 'revised draft' };
    const wire: ActiveResponsesStream = { runId: 'wire', messageId: output.id, message: output };
    useMessageStore.getState().setMessages([stale, output]);
    for (const result of snapshots) {
      dispatchRunEventToStores({
        type: 'conversation_snapshot', result, sessionId: 's', replacesInvocationId: wire.runId,
      }, { visible: true, wire });
      if (!result.presentation.terminalReason) expect(useMessageStore.getState().messages).toEqual([stale, output]);
    }
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['draft', 'revised']);
  });

  it('does not discard a wire answer on a completion with only progress facts', async () => {
    const { snapshots } = await play(packet([{ event_type: 'run.progress', message: 'running' }]), profile);
    const wire: ActiveResponsesStream = { runId: 'previous', messageId: stale.id, message: stale };
    useMessageStore.getState().setMessages([stale]);
    for (const result of snapshots) dispatchRunEventToStores({
      type: 'conversation_snapshot', result, sessionId: 's', replacesInvocationId: wire.runId,
    }, { visible: true, wire });
    expect(wire.replay).toBeUndefined();
    expect(useMessageStore.getState().messages).toEqual([stale]);
  });
});
