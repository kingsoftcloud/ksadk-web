import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { mapBackendMessages } from '../utils/messages.js';
import { rebuildPersistedSessionHistory } from '../utils/persisted-session-history.js';
import { bindSubmittedInput, mergeHistoryWithLive, orderTranscript, preserveRecoveredUserInput } from '../utils/transcript-order.js';
import type { Message } from '../components/chat/types.js';
import type { ApiFacade } from '../core/api/types.js';
import { prependItemHistory } from '../utils/session-items.js';

const row = (id: string, seq: number, run: string, role = 'assistant') => ({
  MessageId: id, SeqId: seq, InvocationId: run, Role: role,
  Timestamp: 1_700_000_000_000 - seq * 1000, Content: { text: id },
});
const ids = (rows: Message[]) => rows.map(row => row.id);
const rounds = () => mapBackendMessages([
  row('q1', 1, 'r1', 'user'), row('a1', 4, 'r1'),
  row('q2', 5, 'r2', 'user'), row('a2', 8, 'r2'),
]) as Message[];

describe('transcript order independent of wall clocks', () => {
  it('keeps interleaved legacy outputs with their turn across pages and live updates', () => {
    const rows = mapBackendMessages([
      { ...row('q2', 2, 'r2', 'user'), StartSeqId: 2 },
      { ...row('a2', 8, 'r2'), StartSeqId: 2 },
      { ...row('q1', 1, 'r1', 'user'), StartSeqId: 1 },
      { ...row('a1', 7, 'r1'), StartSeqId: 1 },
    ]) as Message[];
    expect(ids(orderTranscript(rows))).toEqual(['q1', 'a1', 'q2', 'a2']);
    const baseline = orderTranscript(rows);
    const current = baseline.map(message => message.id === 'a1'
      ? { ...message, content: 'live', historyOrder: { seq: 9 } } : message);
    expect(ids(mergeHistoryWithLive(rows, baseline, current))).toEqual(['q1', 'a1', 'q2', 'a2']);
  });
  it.each(['backwards', 'equal', 'missing'])('keeps multiple rounds for %s timestamps', mode => {
    const input = rounds().map(message => ({ ...message,
      timestamp: mode === 'backwards' ? message.timestamp : mode === 'equal' ? 10 : 0 }));
    expect(ids(rebuildPersistedSessionHistory(input, [], 's').messages)).toEqual(['q1', 'a1', 'q2', 'a2']);
  });
  it('keeps the endpoint order for legacy rows without sequences', () => {
    const input = rounds().map(message => { const row = { ...message }; delete row.historyOrder; return row; });
    expect(ids(rebuildPersistedSessionHistory(input, [], 's').messages)).toEqual(ids(input));
  });
  it('places activities beside their owning row and keeps ordered tool blocks/call IDs', () => {
    const tools = { ...row('a1', 4, 'r1'), Blocks: [
      { Type: 'text', SeqId: 2, Content: 'before tool' },
      { Type: 'tool', SeqId: 3, Name: 'search', ToolCallId: 'call-1', Args: {}, Result: 'first' },
      { Type: 'text', SeqId: 4, Content: 'after tool' },
    ], Activities: [{ SurfaceId: 'view', Content: [{ createSurface: { surfaceId: 'view' } }] }] };
    const input = mapBackendMessages([row('q1', 1, 'r1', 'user'), tools, row('q2', 5, 'r2', 'user')]) as Message[];
    const output = rebuildPersistedSessionHistory(input, [], 's').messages;
    expect(output.map(x => x.role)).toEqual(['user', 'model', 'a2ui', 'user']);
    expect(output[1].blocks?.map(x => x.type)).toEqual(['text', 'tool', 'text']);
    expect(output[1].blocks?.[1]).toMatchObject({ extra: { previousResponseId: 'call-1' } });
  });
  it('keeps a terminal receipt after its run even if its timestamp is earlier', () => {
    const out = rebuildPersistedSessionHistory(rounds(), [{ SessionId: 's', EventId: 'failed', SeqId: 9,
      InvocationId: 'r2', Timestamp: 1, EventType: 'run_status', Content: { status: 'failed' } }], 's');
    expect(ids(out.messages)).toEqual(['q1', 'a1', 'q2', 'a2', 'failed']);
  });
  it('rejects foreign-session event rows before replay', () => {
    const out = rebuildPersistedSessionHistory(rounds(), [{ SessionId: 'other', EventId: 'foreign', SeqId: 2,
      InvocationId: 'r1', EventType: 'run_status', Content: { status: 'failed' } }], 's');
    expect(ids(out.messages)).toEqual(['q1', 'a1', 'q2', 'a2']);
  });
  it.each(['flat-v1', 'agent-block-v1'] as const)('keeps A2A rounds and child tools with reversed clocks (%s)', profile => {
    const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(x => x.kind === 'runtime_event').map(x => x.payload);
    const records = [0, 1].flatMap(round => frames.map((frame, i) => ({
      SeqId: round * 1000 + i + 1, SessionId: 's', Timestamp: 1_700_000_000 - round * 100,
      Content: { runtime_event: { ...frame, run_id: `round-${round}`, session_id: 's' } },
    })));
    const result = rebuildPersistedSessionHistory([], records.reverse(), 's', profile).messages;
    const runs = result.map(message => message.invocationId);
    expect(runs).toContain('round-0'); expect(runs).toContain('round-1');
    expect(runs.slice(0, runs.indexOf('round-1')).every(run => run === 'round-0')).toBe(true);
    expect(runs.slice(runs.indexOf('round-1')).every(run => run === 'round-1')).toBe(true);
    expect(new Set(result.map(m => m.id)).size).toBe(result.length);
  });
});

describe('history/live merge', () => {
  it('uses the AG-UI command identity when the wire and durable run IDs differ', () => {
    const history = prependItemHistory([{ ItemId: 'durable', SeqId: 1, InvocationId: 'kernel-run',
      EventType: 'user_message', Event: { SessionId: 's', EventId: 'durable', SeqId: 1, InvocationId: 'kernel-run',
        Timestamp: 1, EventType: 'user_message', Content: { text: 'repeat' },
        Metadata: { runtime_metadata: { command_id: 'accepted-command' } } } }],
    {} as ApiFacade, 's', { HistoryEpoch: 'epoch', SnapshotSeqId: 1, CursorSource: 'runtime' }, 'flat-v1').messages;
    const local: Message = { id: 'local', role: 'user', content: 'repeat', timestamp: 1,
      invocationId: 'wire-run', commandId: 'accepted-command', eventType: 'optimistic_user_message' };
    const other = { ...local, id: 'other', invocationId: 'other-wire', commandId: 'other-command' };
    expect(ids(mergeHistoryWithLive(history, [local, other], [local, other]))).toEqual(['durable', 'other']);
  });

  it('reconciles a Responses optimistic user with its admitted inbox row', () => {
    const history = prependItemHistory([{ ItemId: 'accepted-event', SeqId: 1, EventType: 'control.command_accepted',
      InboxInput: { CommandId: 'accepted-command', Text: 'repeat' },
      Event: { SessionId: 's', EventId: 'accepted-event', SeqId: 1,
        Timestamp: 1, EventType: 'control.command_accepted' } }],
    {} as ApiFacade, 's', { HistoryEpoch: 'epoch', SnapshotSeqId: 1, CursorSource: 'runtime' }, 'flat-v1').messages;
    const local: Message = { id: 'local', role: 'user', content: 'repeat', timestamp: 1,
      invocationId: 'wire-run', commandId: 'accepted-command', eventType: 'optimistic_user_message' };
    const equalPrompt = { ...local, id: 'other', invocationId: 'later-wire', commandId: 'later-command' };
    expect(ids(mergeHistoryWithLive(history, [local, equalPrompt], [local, equalPrompt]).filter(row => row.role === 'user')))
      .toEqual(['inbox:accepted-command', 'other']);
  });

  it('reconciles a late admission with the existing inbox row and leaves a repeated submission intact', () => {
    const input: Message = { id: 'local', role: 'user', content: 'repeat', timestamp: 1,
      eventType: 'optimistic_user_message' };
    const admitted = { ...input, id: 'inbox:accepted', eventType: 'user_message', commandId: 'accepted' };
    const queued = { ...input, id: 'queued', commandId: 'later' };
    expect(bindSubmittedInput([admitted, input, queued], input.id, { commandId: 'accepted' }))
      .toEqual([admitted, queued]);
  });

  it('keeps only the admitted question when a pending form restores its local input', () => {
    const input: Message = { id: 'local', role: 'user', content: 'repeat', timestamp: 1,
      commandId: 'accepted', invocationId: 'run', eventType: 'optimistic_user_message' };
    const admitted = { ...input, id: 'inbox:accepted', invocationId: undefined, eventType: 'user_message' };
    const form: Message = { id: 'form', role: 'a2ui', content: '', timestamp: 2, invocationId: 'run' };
    const history = [admitted, form];
    expect(preserveRecoveredUserInput(history, input)).toBe(history);
    expect(ids(preserveRecoveredUserInput([{ ...admitted, commandId: 'other' }, form], input)))
      .toEqual(['inbox:accepted', 'local', 'form']);
  });

  it('does not float an admitted wire input through a newer durable history window', () => {
    const [question, answer, nextQuestion, nextAnswer] = rounds();
    const local = { ...question, id: 'wire-input', invocationId: 'wire-run', commandId: 'accepted-1',
      eventType: 'optimistic_user_message', historyOrder: undefined };
    const following = { ...nextQuestion, commandId: 'accepted-2' };
    const current = [local, answer, following, nextAnswer];
    // The older answer enters before its owning durable user row is paged in.
    const partial = [answer, following, nextAnswer];
    expect(ids(mergeHistoryWithLive(partial, current, current))).toEqual(['a1', 'q2', 'a2']);
    // The admitted input is durable, and its own page restores the question.
    const complete = [{ ...question, commandId: 'accepted-1' }, ...partial];
    expect(ids(mergeHistoryWithLive(complete, current, current))).toEqual(['q1', 'a1', 'q2', 'a2']);
    // Never discard an input whose admission is still unknown.
    const unsent = { ...local, commandId: undefined };
    expect(mergeHistoryWithLive(partial, [unsent, ...current.slice(1)], [unsent, ...current.slice(1)]))
      .toContain(unsent);
  });

  it('keeps an earlier local input before a newer partial history window after resume', () => {
    const [first, firstAnswer, second, secondAnswer] = rounds();
    const local = { ...first, id: 'local-1', eventType: 'optimistic_user_message', historyOrder: undefined };
    const current = [local, firstAnswer, second, secondAnswer];
    const history = [second, secondAnswer];
    const merged = mergeHistoryWithLive(history, current, current);
    expect(ids(merged)).toEqual(['local-1', 'q2', 'a2']);
    expect(merged[0]).toBe(local);
    // Hydrating the earlier durable page replaces only its own local echo.
    expect(ids(mergeHistoryWithLive(rounds(), merged, merged))).toEqual(['q1', 'a1', 'q2', 'a2']);
  });

  it('keeps cached inputs across a stale session reload and replaces each with its own durable echo', () => {
    const [first, firstAnswer, second, secondAnswer] = rounds();
    const local = { ...second, id: 'local-2', eventType: 'optimistic_user_message', historyOrder: undefined };
    const queued = { ...local, id: 'local-3', invocationId: undefined };
    const cached = [first, firstAnswer, local, queued];
    expect(ids(mergeHistoryWithLive([first, firstAnswer], cached, cached))).toEqual(['q1', 'a1', 'local-2', 'local-3']);
    expect(ids(mergeHistoryWithLive([first, firstAnswer, secondAnswer], cached, cached)))
      .toEqual(['q1', 'a1', 'local-2', 'a2', 'local-3']);
    expect(ids(mergeHistoryWithLive(rounds(), cached, cached))).toEqual(['q1', 'a1', 'q2', 'a2', 'local-3']);
  });

  it('preserves the recovered run input until its durable row arrives without merging identical text from other turns', () => {
    const [previousInput, previousAnswer, durableInput, answer] = rounds();
    const optimisticInput = { ...durableInput, id: 'optimistic', content: previousInput.content };
    const partial = [previousInput, previousAnswer, answer];
    expect(ids(preserveRecoveredUserInput(partial, optimisticInput))).toEqual(['q1', 'a1', 'optimistic', 'a2']);
    const complete = [previousInput, previousAnswer, { ...durableInput, content: previousInput.content }, answer];
    expect(preserveRecoveredUserInput(complete, optimisticInput)).toBe(complete);
  });

  it('keeps a streamed update in its round when an older page arrives', () => {
    const baseline = rounds().slice(2);
    const current = baseline.map(m => m.id === 'a2' ? { ...m, content: 'new streamed answer' } : m);
    const merged = mergeHistoryWithLive(rounds(), baseline, current);
    expect(ids(merged)).toEqual(['q1', 'a1', 'q2', 'a2']);
    expect(merged.at(-1)?.content).toBe('new streamed answer');
  });
  it('keeps a sequenced user input above live output when warm history resolves', () => {
    const history = mapBackendMessages([
      { ...row('input', 10, 'run', 'user'), StartSeqId: 6 },
      { ...row('finished', 18, 'run'), StartSeqId: 6 },
    ]) as Message[];
    const [input] = history;
    const local = { ...input, id: 'local', eventType: 'optimistic_user_message', historyOrder: undefined };
    const partial: Message = { id: 'live', role: 'model', content: 'first chunk', timestamp: 1, invocationId: 'run' };
    const updated = { ...partial, content: 'first chunk and next chunk' };

    const restored = mergeHistoryWithLive([input], [local, partial], [local, updated]);
    expect(ids(restored)).toEqual(['input', 'live']);
    expect(restored[1]).toEqual(updated);
    expect(ids(mergeHistoryWithLive(history, restored, restored))).toEqual(['input', 'finished']);
  });

  it('preserves the order of live output around sequenced cards in the same run', () => {
    const history = mapBackendMessages([
      { ...row('previous', 3, 'previous-run'), StartSeqId: 1 },
      { ...row('input', 10, 'run', 'user'), StartSeqId: 6 },
      { ...row('form', 12, 'run', 'a2ui'), StartSeqId: 6 },
      { ...row('next-input', 20, 'next-run', 'user'), StartSeqId: 19 },
    ]) as Message[];
    const [previous, input, form, nextInput] = history;
    const beforeForm: Message = { id: 'before-form', role: 'model', content: 'before', timestamp: 1, invocationId: 'run' };
    const afterForm = { ...beforeForm, id: 'after-form', content: 'after' };
    const cached = [previous, input, beforeForm, form, afterForm, nextInput];
    const current = cached.map(message => message.id === afterForm.id
      ? { ...message, content: 'still streaming after the form' } : message);

    const restored = mergeHistoryWithLive(history, cached, current);
    expect(ids(restored)).toEqual(ids(current));
  });

  it('keeps live data newer than a fixed snapshot even when present before requesting a page', () => {
    const live = [...rounds(), { id: 'q3', role: 'user' as const, content: 'next', timestamp: 1, invocationId: 'r3' },
      { id: 'a3', role: 'model' as const, content: 'stream', timestamp: 0, invocationId: 'r3' }];
    expect(ids(mergeHistoryWithLive(rounds(), live.slice(0, 4), live))).toEqual(['q1', 'a1', 'q2', 'a2', 'q3', 'a3']);
  });
  it('uses current canonical run projection instead of adding duplicate historical output', () => {
    const baseline = rounds();
    const current = [...baseline.slice(0, 3), { id: 'canonical', role: 'model' as const, content: 'live', timestamp: 0, runId: 'r2' }];
    expect(ids(mergeHistoryWithLive(rounds(), baseline, current))).toEqual(['q1', 'a1', 'q2', 'canonical']);
  });
  it('keeps the authoritative position of an updated legacy row without a run ID', () => {
    const baseline = rounds().map(message => { const row = { ...message }; delete row.invocationId; return row; });
    const current = baseline.map(m => m.id === 'a1' ? { ...m, content: 'updated', historyOrder: undefined } : m);
    expect(ids(mergeHistoryWithLive(baseline, baseline, current))).toEqual(['q1', 'a1', 'q2', 'a2']);
  });
  it('keeps an unbound optimistic input before its streamed answer during paging', () => {
    const history = rounds();
    const current = [...history,
      { id: 'optimistic', role: 'user' as const, content: 'Q3', timestamp: 99, eventType: 'optimistic_user_message' },
      { id: 'stream', role: 'model' as const, content: 'A3', timestamp: 0, runId: 'r3' }];
    expect(ids(mergeHistoryWithLive(history, history, current)))
      .toEqual(['q1', 'a1', 'q2', 'a2', 'optimistic', 'stream']);
  });
  it('does not mutate the input arrays', () => {
    const input = rounds().reverse(); const before = JSON.stringify(input);
    orderTranscript(input); expect(JSON.stringify(input)).toBe(before);
  });
});

describe('paging across a partial runtime item', () => {
  const text: Message = {
    id: 'runtime:r:s:a', runId: 'r', itemId: 'a', scopeId: 's', role: 'model',
    content: 'answer', timestamp: 0, historyOrder: { seq: 15 },
    blocks: [{ id: 'paint', type: 'text', content: 'answer', status: 'done' }],
  };
  const tool: Message = {
    ...text, id: 'runtime:r:s:result', itemId: 'result', content: '', historyOrder: { seq: 14 },
    tools: { call: { name: 'tool', args: '', output: '42', status: 'completed' } },
    blocks: [{ id: 'first', type: 'tool', toolName: 'tool', args: '', output: '42', status: 'completed' }],
  };
  const baseline = [tool, text];
  const history = baseline.map(m => ({ ...m, id: 'conversation:r:' + m.itemId }));
  it('replaces reprojected fallback rows when paging reveals the complete run', () => {
    const visible = structuredClone(baseline);
    visible.forEach(row => { row.blocks![0].id = 'repaint'; });
    expect(ids(mergeHistoryWithLive(history, baseline, visible, true))).toEqual(ids(history));
  });
  it('keeps real streamed changes to a block or tool even with the same sequence', () => {
    for (const key of ['blocks', 'tools']) {
      const visible = structuredClone(baseline);
      if (key === 'blocks') visible[1].blocks![0] = { id: 'next', type: 'text', content: 'new', status: 'streaming' };
      else visible[0].tools!.call.output = '43';
      const result = mergeHistoryWithLive(history, baseline, visible, true);
      expect(result.find(row => row.id === visible[0].id)?.tools).toEqual(visible[0].tools);
      expect(result.find(row => row.id === visible[1].id)?.blocks).toEqual(visible[1].blocks);
    }
  });
});
