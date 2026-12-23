import { expect, it } from 'vitest';
import { RuntimeConversationIngress } from '../core/conversation/runtime-ingress.js';
import { projectConversationItems } from '../core/conversation/presentation.js';
import { projectConversationStreamForHostedUi } from '../core/conversation/hosted.js';

const frame = (seq: number, event_type: string, fields = {}) => ({
  family: 'runtime', schema_version: 2, seq, event_id: 'event-' + seq,
  run_id: 'run', scope_id: 'root', event_type, timestamp: 1700000000,
  source: { framework: 'langgraph' }, ...fields,
});
const answer = (seq: number) => frame(seq, 'item.completed', {
  item_id: 'item-' + seq, item_kind: 'message',
  snapshot: { parts: [{ part_id: 'text', content_type: 'text', text: 'same reply' }] },
});
function replay(marker: unknown, fields = {}, profile: 'flat-v1' | 'agent-block-v1' = 'flat-v1') {
  const ingress = new RuntimeConversationIngress('session', undefined, profile);
  const stream = [frame(1, 'run.started'), answer(2), answer(3), frame(4, 'run.completed', {
    status: 'completed', source: { framework: 'langgraph', metadata: { ksadk_feedback: marker } },
    ...fields,
  })];
  for (const event of [...stream, ...stream]) ingress.apply(event);
  const state = ingress.snapshot();
  const presentation = projectConversationItems(state, { profile });
  return projectConversationStreamForHostedUi({ state, presentation, runId: 'run', cursor: 4 })
    .messages.filter(row => row.responseId);
}
const valid = { version: 1, assistant_seq: 2 };
it.each(['flat-v1', 'agent-block-v1'] as const)('binds only the committed public answer in %s', profile => {
  expect(replay(valid, {}, profile)).toMatchObject([{ eventId: 'event-2', responseId: 'run' }]);
});
it.each([undefined, { ...valid, version: 2 }, { ...valid, assistant_seq: '2' },
  { ...valid, assistant_seq: 1 }, { ...valid, assistant_seq: 4 }])('rejects absent or invalid targets %j', marker => {
  expect(replay(marker)).toEqual([]);
});
it('requires a successful root terminal for this session', () => {
  expect(replay(valid, { status: 'failed' })).toEqual([]);
  expect(replay(valid, { event_type: 'run.interrupted' })).toEqual([]);
  expect(replay(valid, { session_id: 'elsewhere' })).toEqual([]);
});
