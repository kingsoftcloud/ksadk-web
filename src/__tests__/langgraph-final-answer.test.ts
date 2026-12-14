import { describe, expect, it } from 'vitest';
import { projectConversationStreamForHostedUi } from '../core/conversation/hosted.js';
import { projectConversationItems } from '../core/conversation/presentation.js';
import { RuntimeConversationIngress } from '../core/conversation/runtime-ingress.js';
import { rebuildPersistedSessionHistory } from '../utils/persisted-session-history.js';

type Frame = Record<string, unknown>;
type Profile = 'flat-v1' | 'agent-block-v1';
const root = { scope_id: 'model', item_id: 'reply' };
const child = { scope_id: 'step', item_id: 'reply' };
const source = { framework: 'langgraph' };

function answer(scope: typeof root, text: string, options: { hidden?: boolean; failed?: boolean } = {}) {
  const base = {
    ...scope,
    item_kind: 'message',
    ...(scope.scope_id === child.scope_id ? { parent_scope_id: 'model' } : {}),
    ...(options.hidden ? { source: { ...source, metadata: { conversation_visibility: 'hidden' } } } : {}),
  };
  const part = { content_type: 'text', part_id: 'text', text };
  return [
    { ...base, event_type: 'item.started', phase: 'final_answer' },
    { ...base, event_type: 'item.updated', op: 'append', update: part },
    options.failed
      ? { ...base, event_type: 'item.failed', error: { code: 'langgraph_model_stream_canceled' } }
      : { ...base, event_type: 'item.completed', snapshot: { parts: [part] } },
  ];
}

function run(messages: Frame[], refs?: Frame[], runId = 'r'): Frame[] {
  return [
    { event_type: 'run.started' },
    ...messages,
    { event_type: 'run.completed', ...(refs ? { output_refs: refs } : {}) },
  ].map((frame, i) => ({
    schema_version: 2, scope_id: 'run', source, timestamp: i + 1,
    run_id: runId, event_id: runId + '-' + i, seq: i + 1, ...frame,
  }));
}

function project(frames: Frame[], profile: Profile) {
  const ingress = new RuntimeConversationIngress('s', undefined, profile);
  for (const frame of frames) ingress.apply(frame);
  const state = ingress.snapshot();
  const presentation = projectConversationItems(state, { profile });
  const hosted = projectConversationStreamForHostedUi({
    state, presentation, runId: 'r', cursor: frames.length,
  });
  return {
    output: presentation.output,
    texts: hosted.messages.filter(m => m.role === 'model' && m.content).map(m => m.content),
  };
}

function history(frames: Frame[], profile: Profile) {
  const records = frames.map(frame => ({
    SessionId: 's', EventId: String(frame.event_id), SeqId: Number(frame.seq),
    Content: { runtime_event: frame },
  }));
  const result = rebuildPersistedSessionHistory([], records, 's', profile);
  return result.messages.filter(m => m.role === 'model' && m.content).map(m => m.content);
}

describe.each(['flat-v1', 'agent-block-v1'] as const)('LangGraph final answers in %s', profile => {
  it.each([
    { name: 'root', rows: [...answer(child, 'trace'), ...answer(root, 'final')], refs: [root], expected: ['final'] },
    { name: 'delegation', rows: answer(child, 'delegated'), refs: [child], expected: ['delegated'] },
    { name: 'unselected child', rows: answer(child, 'trace'), refs: [], expected: [] },
    { name: 'unavailable target', rows: answer(child, 'trace'), refs: [root], expected: [] },
    { name: 'private target', rows: answer(child, 'hidden', { hidden: true }), refs: [child], expected: [] },
    { name: 'recovery', rows: [
      ...answer({ ...root, item_id: 'attempt' }, 'draft', { failed: true }),
      ...answer(root, 'recovered'),
    ], refs: [root], expected: ['recovered'] },
  ])('keeps the same $name in the summary, Hosted UI and reopened history', ({ rows, refs, expected }) => {
    const frames = run(rows, refs);
    expect(project(frames, profile)).toEqual({ output: expected.join(''), texts: expected });
    expect(history(frames, profile)).toEqual(expected);
  });

  it.each(['append', 'replace', 'snapshot', 'started'])(
    'keeps a terminal reply when a late %s arrives with a new event ID',
    kind => {
      const [started, updated, completed] = answer(root, 'final');
      const [, late, stale] = answer(root, 'draft');
      const replay = kind === 'started' ? started : kind === 'snapshot'
        ? { ...stale, event_type: 'item.snapshot_replaced' }
        : { ...late, op: kind };
      const frames = run([started, updated, completed, replay], [root]);
      expect.soft(project(frames, profile)).toEqual({ output: 'final', texts: ['final'] });
      expect.soft(history(frames, profile)).toEqual(['final']);
      expect(history(frames.slice(1), profile)).toEqual(['final']);
    },
  );

  it('allows a new completed revision but never reopens a hidden terminal with a public delta', () => {
    const [, update, revised] = answer(root, 'revision');
    const corrected = run([...answer(root, 'original'), revised], [root]);
    expect(project(corrected, profile).texts).toEqual(['revision']);
    expect(history(corrected, profile)).toEqual(['revision']);
    const hidden = run([...answer(root, 'hidden', { hidden: true }), update], [root]);
    expect(project(hidden, profile).texts).toEqual([]);
    expect(history(hidden, profile)).toEqual([]);
  });

  it('does not restore a failed draft or unselected child on a newest-only page', () => {
    const frames = run([
      ...answer(child, 'trace'),
      ...answer({ ...root, item_id: 'attempt' }, 'draft', { failed: true }),
      ...answer(root, 'recovered'),
    ], [root]);
    expect(history(frames.slice(1), profile)).toEqual(['recovered']);
    expect(history(frames, profile)).toEqual(['recovered']);
  });

  it.each([root, child])('selects $scope_id message parts in output reference order', scope => {
    const [start, , done] = answer(scope, 'unused');
    const parts = [
      { part_id: 'first', content_type: 'text', text: 'A🌙' },
      { part_id: 'second', content_type: 'text', text: 'B' },
      { part_id: 'third', content_type: 'text', text: 'discard' },
    ];
    const frames = run([
      start,
      ...parts.map(update => ({ ...start, event_type: 'item.updated', op: 'append', update })),
      { ...done, snapshot: { parts } },
    ], [{ ...scope, part_id: 'second' }, { ...scope, part_id: 'first' }]);
    const before = JSON.stringify(frames);
    expect.soft(project(frames, profile)).toEqual({ output: 'BA🌙', texts: ['BA🌙'] });
    expect.soft(history(frames, profile)).toEqual(['BA🌙']);
    expect.soft(history(frames.slice(-2), profile)).toEqual(['BA🌙']);
    expect(JSON.stringify(frames)).toBe(before);
  });

  it('does not fall back to the entire message when the selected part is missing', () => {
    const frames = run(answer(root, 'unselected'), [{ ...root, part_id: 'absent' }]);
    expect.soft(project(frames, profile)).toEqual({ output: '', texts: [] });
    expect.soft(history(frames, profile)).toEqual([]);
    expect(history(frames.slice(-2), profile)).toEqual([]);
  });

  it.each([
    { name: 'real interruption', stop: { event_type: 'run.interrupted', reason: 'manual' }, expected: ['kept'] },
    { name: 'cancellation', stop: { event_type: 'run.canceled' }, expected: ['kept'] },
    { name: 'approval wait', stop: { event_type: 'run.interrupted', reason: 'input_required' }, expected: [] },
    { name: 'interaction wait', stop: { event_type: 'run.interrupted', interaction_id: 'i' }, expected: [] },
  ])('applies part selection only after a real success following $name', ({ stop, expected }) => {
    const frames = run([...answer(root, 'kept'), stop], [{ ...root, part_id: 'absent' }]);
    expect.soft(project(frames, profile).texts).toEqual(expected);
    expect(history(frames, profile)).toEqual(expected);
  });

  it('ignores a hidden terminal selection before the public terminal', () => {
    const frames = run([...answer(root, 'kept'), {
      source: { ...source, metadata: { conversation_visibility: 'internal' } },
      event_type: 'run.completed', output_refs: [{ ...root, part_id: 'absent' }],
    }], [root]);
    expect.soft(project(frames, profile).texts).toEqual(['kept']);
    expect.soft(history(frames, profile)).toEqual(['kept']);
    expect(history(frames.slice(-3), profile)).toEqual(['kept']);
  });

  it('retains distinct public root items and compatible older runs without output refs', () => {
    const first = { ...root, item_id: 'first' };
    const frames = run([...answer(first, 'a'), ...answer(root, 'b')], [first, root]);
    expect(project(frames, profile)).toEqual({ output: 'ab', texts: ['a', 'b'] });
    expect(project(run(answer(child, 'legacy')), profile).texts).toEqual(['legacy']);
    expect(history(run(answer(child, 'legacy')), profile)).toEqual(['legacy']);
  });
});
