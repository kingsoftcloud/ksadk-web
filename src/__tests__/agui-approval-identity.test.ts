import { beforeEach, expect, it } from 'vitest';
import { AguiRunClient } from '../core/run/agui.js';
import { dispatchRunEventToStores, resetDispatcherState } from '../core/run/dispatcher.js';
import { useSessionStore } from '../stores/session.js';
import { useMessageStore } from '../stores/message.js';
import { useStreamingStore } from '../stores/streaming.js';
import { mergeConversationRunMessages } from '../core/conversation/hosted.js';
import type { RunEvent } from '../core/run/types.js';
import { readFileSync } from 'node:fs';
import { createRunReplay } from '../core/run/replay.js';

function sse(events: unknown[]) {
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
    { headers: { 'content-type': 'text/event-stream' } });
}
const start = { type: 'RUN_STARTED', threadId: 'session', runId: 'wire' };
const text = [
  { type: 'TEXT_MESSAGE_START', messageId: 'wire:text', role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'wire:text', delta: 'Waiting for approval' },
  { type: 'TEXT_MESSAGE_END', messageId: 'wire:text' },
];
function envelope(session = 'session', run = 'durable') {
  return { type: 'CUSTOM', name: 'ksadk.session_event', value: {
    family: 'interaction', family_version: 1, session_id: session, run_id: run,
    event_id: 'request', seq: 4, event_type: 'interaction.requested', payload: {},
  } };
}
const interrupted = { type: 'RUN_FINISHED', threadId: 'session', runId: 'wire', outcome: {
  type: 'interrupt', interrupts: [{ id: 'approve', reason: 'approval',
    metadata: { interaction_v1: true, run_id: 'durable', revision: 1 } }],
} };
beforeEach(() => {
  resetDispatcherState();
  useSessionStore.getState().setCurrentSessionId('session');
  useStreamingStore.getState().resetRun();
  useMessageStore.getState().setMessages([
    { id: 'old', role: 'model', content: 'Waiting for approval', timestamp: 1, invocationId: 'old-run' },
    { id: 'question', role: 'user', content: 'Question', timestamp: 2, invocationId: 'wire' },
  ]);
});
it.each(['envelope', 'barrier'])('atomically replaces the wire prefix on approval replay, binding via %s', async source => {
  const projected: RunEvent[] = [];
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => { projected.push(event); dispatchRunEventToStores(event); },
    fetch: (async () => sse([start, ...text, ...(source === 'envelope' ? [envelope()] : []), interrupted])) as typeof fetch });
  await client.run('Question', 'wire');
  expect(projected).toContainEqual({ type: 'run_identity_bound', sessionId: 'session',
    previousInvocationId: 'wire', invocationId: 'durable' });
  const replay = createRunReplay('session', 'durable', 'flat-v1');
  let merged = useMessageStore.getState().messages;
  const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
    .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'runtime_event' && !row.payload.parent_scope_id);
  for (const row of frames) {
    const frame = { ...row.payload, family: 'runtime', run_id: 'durable' };
    replay({ EventId: frame.event_id, EventType: frame.event_type, InvocationId: 'durable',
      SeqId: frame.seq, Content: { runtime_event: frame } }, result => {
      merged = mergeConversationRunMessages(merged, result);
      if (merged.some(message => message.eventType === 'conversation_item_v1')) {
        expect(merged.some(message => message.id === 'wire:text')).toBe(false);
      }
    });
  }
  expect(merged.some(row => row.id === 'wire:text')).toBe(false);
  expect(merged.find(row => row.id === 'old')?.content).toBe('Waiting for approval');
  expect(merged.filter(row => row.role === 'user')).toHaveLength(1);
});
it('updates subsequent text/tool ownership while keeping transport IDs unchanged', async () => {
  const projected: RunEvent[] = [];
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => projected.push(event), fetch: (async () => sse([start, envelope(), ...text, interrupted])) as typeof fetch });
  await client.run('Question', 'wire');
  expect(projected).toContainEqual({ type: 'assistant_message_created', messageId: 'wire:text', invocationId: 'durable' });
});
it('rejects foreign-session and conflicting durable identities', async () => {
  const projected: RunEvent[] = [];
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => projected.push(event), fetch: (async () => sse([start,
      envelope('foreign', 'wrong'), envelope(), envelope('session', 'other'), ...text, interrupted])) as typeof fetch });
  await client.run('Question', 'wire');
  expect(projected.filter(event => event.type === 'run_identity_bound')).toEqual([
    { type: 'run_identity_bound', sessionId: 'session', previousInvocationId: 'wire', invocationId: 'durable' },
  ]);
  expect(projected.filter(event => event.type === 'stream_event').map(event => event.event.InvocationId)).toEqual(['durable']);
});

it('keeps consecutive turns bound to their own durable executions', async () => {
  const projected: RunEvent[] = [];
  let count = 0;
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => projected.push(event), fetch: (async () => {
      const wire = ++count === 1 ? 'wire' : 'second';
      return sse([{ ...start, runId: wire }, envelope('session', `${wire}:durable`), ...text,
        { type:'RUN_FINISHED', threadId:'session', runId:wire, outcome:{type:'success'} }]);
    }) as typeof fetch });
  await client.run('first', 'wire');
  await client.run('second', 'second');
  expect(projected.filter(event => event.type === 'run_identity_bound')).toEqual([
    { type:'run_identity_bound',sessionId:'session',previousInvocationId:'wire',invocationId:'wire:durable' },
    { type:'run_identity_bound',sessionId:'session',previousInvocationId:'second',invocationId:'second:durable' },
  ]);
});
