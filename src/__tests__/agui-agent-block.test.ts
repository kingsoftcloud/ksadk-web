import { readFileSync } from 'node:fs';
import { beforeEach, expect, it, vi } from 'vitest';
import { AguiRunClient } from '../core/run/agui.js';
import { dispatchRunEventToStores } from '../core/run/dispatcher.js';
import type { RunEvent } from '../core/run/types.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useStreamingStore } from '../stores/streaming.js';

const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'runtime_event').map(row => row.payload);
const custom = (frame: Record<string, unknown>, session = 'session') => ({ type: 'CUSTOM', name: 'ksadk.session_event', value: {
  family: 'runtime', family_version: 2, session_id: session, event_id: frame.event_id,
  event_type: frame.event_type, run_id: frame.run_id, seq: frame.seq, payload: frame,
} });
const bytes = (events: unknown[]) => new TextEncoder().encode(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''));
const start = { type: 'RUN_STARTED', threadId: 'session', runId: 'wire' };
const finish = { type: 'RUN_FINISHED', threadId: 'session', runId: 'wire', outcome: { type: 'success' } };
const duplicateWire = [
  { type: 'TEXT_MESSAGE_START', messageId: 'wire:text', role: 'assistant' },
  { type: 'TEXT_MESSAGE_CONTENT', messageId: 'wire:text', delta: 'Root final answer' },
  { type: 'TEXT_MESSAGE_END', messageId: 'wire:text' },
];

beforeEach(() => {
  useSessionStore.getState().setCurrentSessionId('session');
  useStreamingStore.getState().resetRun();
  useMessageStore.getState().setMessages([
    { id: 'old', role: 'model', content: 'Previous turn retained', timestamp: 1, invocationId: 'old-run' },
    { id: 'question', role: 'user', content: 'Question', timestamp: 2, invocationId: 'wire' },
  ]);
});

it('renders the remote card and child tools live on the original AG-UI stream without duplicating the wire lane', async () => {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const events: RunEvent[] = [];
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => { events.push(event); dispatchRunEventToStores(event); },
    fetch: (async () => new Response(new ReadableStream({ start(c) {
      controller = c; c.enqueue(bytes([start, ...frames.slice(0, 13).map(frame => custom(frame))]));
    } }), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch });
  client.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });
  const running = client.run('Question', 'wire');
  await vi.waitFor(() => expect(useMessageStore.getState().messages.some(m => m.agentBlock)).toBe(true));
  expect(JSON.stringify(useMessageStore.getState().messages)).toContain('query_metrics');
  expect(events.some(e => e.type === 'terminal')).toBe(false);
  controller.enqueue(bytes([...frames.slice(13).map(frame => custom(frame)), ...duplicateWire, finish]));
  controller.close();
  expect((await running).status).toBe('completed');
  const messages = useMessageStore.getState().messages;
  expect(messages.filter(m => m.agentBlock)).toHaveLength(1);
  expect(messages.filter(m => m.content === 'Root final answer')).toHaveLength(1);
  expect(messages.some(m => m.id === 'wire:text')).toBe(false);
  expect(messages.find(m => m.id === 'old')?.content).toBe('Previous turn retained');
  expect(messages.filter(m => m.role === 'user')).toHaveLength(1);
  expect(events.filter(e => e.type === 'run_identity_bound')).toEqual([
    { type: 'run_identity_bound', sessionId: 'session', previousInvocationId: 'wire', invocationId: 'root-run-1' },
  ]);
});

it.each([false, true])('keeps legacy AG-UI usable when canonical events are absent or not negotiated: %s', async requested => {
  const events: RunEvent[] = [];
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: event => events.push(event), fetch: (async () => new Response(bytes([
      start, ...(!requested ? frames.map(frame => custom(frame)) : []), ...duplicateWire, finish,
    ]), { headers: { 'content-type': 'text/event-stream' } })) as typeof fetch });
  if (requested) client.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });
  expect((await client.run('Question', 'wire')).status).toBe('completed');
  expect(events.some(e => e.type === 'conversation_snapshot')).toBe(false);
  expect(events).toContainEqual({ type: 'text_delta', messageId: 'wire:text', delta: 'Root final answer' });
});

it('retains the remote reducer across approval resume and ignores foreign session and run facts', async () => {
  let requests = 0;
  const client = new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: dispatchRunEventToStores, fetch: (async () => {
      const initial = ++requests === 1;
      return new Response(bytes(initial ? [start, custom(frames[0], 'foreign'),
        ...frames.slice(0, 13).map(frame => custom(frame)),
        custom({ ...frames[0], run_id: 'other-run' }),
        { ...finish, outcome: { type: 'interrupt', interrupts: [{ id: 'wait', reason: 'approval',
          metadata: { interaction_v1: true, revision: 1, run_id: 'root-run-1' } }] } },
      ] : [{ ...start, runId: 'resume' }, ...frames.slice(13).map(frame => custom(frame)),
        ...duplicateWire, { ...finish, runId: 'resume' }]),
      { headers: { 'content-type': 'text/event-stream' } });
    }) as typeof fetch });
  client.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });
  expect((await client.run('Question', 'wire')).status).toBe('interrupted');
  expect(useMessageStore.getState().messages.filter(m => m.agentBlock)).toHaveLength(1);
  expect((await client.resume('resume', { interruptId: 'wait', status: 'resolved', payload: true,
    logicalRunId: 'root-run-1' })).status).toBe('completed');
  const messages = useMessageStore.getState().messages;
  expect(messages.filter(m => m.agentBlock)).toHaveLength(1);
  expect(JSON.stringify(messages)).toContain('query_metrics');
  expect(messages.filter(m => m.content === 'Root final answer')).toHaveLength(1);
  expect(messages.some(m => m.runId === 'other-run')).toBe(false);
  expect(messages.filter(m => m.role === 'user')).toHaveLength(1);
});
