import { expect, it, vi } from 'vitest';
import { AguiRunClient } from '../core/run/agui.js';
import { dispatchRunEventToStores } from '../core/run/dispatcher.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import type { RunEvent } from '../core/run/types.js';

it.each(['PLANRESULT', 'P', ''])('replaces owned reasoning across text boundaries without losing text/tools: %j', async content => {
  useSessionStore.getState().setCurrentSessionId('s');
  useMessageStore.getState().setMessages([]);
  const events: RunEvent[] = [];
  const wire = [
    { type: 'RUN_STARTED', threadId: 's', runId: 'r' },
    { type: 'REASONING_MESSAGE_START', messageId: 'thought', role: 'reasoning' },
    { type: 'REASONING_MESSAGE_CONTENT', messageId: 'thought', delta: 'plan' },
    { type: 'TEXT_MESSAGE_START', messageId: 'answer', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'answer', delta: 'Kept answer' },
    { type: 'TOOL_CALL_START', toolCallId: 'call', toolCallName: 'calculate' },
    { type: 'TOOL_CALL_ARGS', toolCallId: 'call', delta: '{}' },
    { type: 'TOOL_CALL_END', toolCallId: 'call' },
    { type: 'TOOL_CALL_RESULT', toolCallId: 'call', messageId: 'result', role: 'tool', content: '42' },
    { type: 'REASONING_MESSAGE_CONTENT', messageId: 'thought', delta: 'result' },
    { type: 'CUSTOM', name: 'ksadk.reasoning_message_snapshot', value: {
      version: 1, threadId: 's', runId: 'r', messageId: 'thought', content,
    } },
    { type: 'TEXT_MESSAGE_END', messageId: 'answer' },
    { type: 'REASONING_MESSAGE_END', messageId: 'thought' },
    { type: 'RUN_FINISHED', threadId: 's', runId: 'r', outcome: { type: 'success' } },
  ];
  const client = new AguiRunClient({ url: '/agui', agentId: 'a', threadId: 's',
    onEvent: event => { events.push(event); dispatchRunEventToStores(event); },
    fetch: vi.fn(async () => new Response(wire.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })) });
  await client.run('ask', 'r');
  const rows = useMessageStore.getState().messages;
  expect(rows.flatMap(row => row.blocks || []).filter(block => block.type === 'thinking')
    .map(block => block.content).join('')).toBe(content);
  expect(rows.find(row => row.id === 'answer')?.content).toBe('Kept answer');
  expect(rows.find(row => row.id === 'answer')?.tools?.calculate.output).toBe('42');
  expect(events.filter(event => event.type === 'reasoning_snapshot')).toHaveLength(2);
});

it('ignores unowned, cross-session and malformed reasoning snapshots', async () => {
  const projected: RunEvent[] = [];
  const changes = [{ threadId: 'other' }, { runId: 'old' }, { messageId: 'unknown' }, { version: 2 }, { content: null }];
  const wire = [
    { type: 'RUN_STARTED', threadId: 's', runId: 'r' },
    { type: 'REASONING_MESSAGE_START', messageId: 'thought', role: 'reasoning' },
    ...changes.map(change => ({ type: 'CUSTOM', name: 'ksadk.reasoning_message_snapshot', value: {
      version: 1, threadId: 's', runId: 'r', messageId: 'thought', content: 'bad', ...change,
    } })),
    { type: 'REASONING_MESSAGE_END', messageId: 'thought' },
    { type: 'RUN_FINISHED', threadId: 's', runId: 'r', outcome: { type: 'success' } },
  ];
  const client = new AguiRunClient({ url: '/agui', agentId: 'a', threadId: 's', onEvent: event => projected.push(event),
    fetch: vi.fn(async () => new Response(wire.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
      headers: { 'content-type': 'text/event-stream' },
    })) });
  await client.run('ask', 'r');
  expect(projected.filter(event => event.type === 'reasoning_snapshot')).toEqual([]);
});

it('binds the AG-UI terminal to the elected item, even when a different message appears later', async () => {
  useSessionStore.getState().setCurrentSessionId('s');
  useMessageStore.getState().setMessages([]);
  const frames = [
    ['run.started'], ['item.started', 'first'], ['item.completed', 'first', 'chosen'],
    ['item.started', 'other'], ['item.completed', 'other', 'unrelated'], ['run.completed'],
  ].map(([type, item, text], i) => ({
    type: 'CUSTOM', name: 'ksadk.session_event',
    value: {
      session_id: 's', family: 'runtime', family_version: 2, run_id: 'durable', seq: i + 1,
      event_type: type, event_id: 'envelope-' + i, ...(i === 5 ? { response_item_seq: 3 } : {}),
      payload: { schema_version: 2, scope_id: 'root', run_id: 'durable', seq: i + 1, event_id: 'native-' + i,
        event_type: type, source: { framework: 'adk' }, ...(item ? { item_id: item, item_kind: 'message' } : {}),
        ...(text ? { snapshot: { parts: [{ content_type: 'text', part_id: 'text', text }] } } : {}) },
    },
  }));
  const events = [
    { type: 'RUN_STARTED', threadId: 's', runId: 'wire' }, ...frames,
    { type: 'RUN_FINISHED', threadId: 's', runId: 'wire', outcome: { type: 'success' },
      metadata: { response_id: 'durable' }, Metadata: { response_id: 'durable' } },
  ];
  const client = new AguiRunClient({ url: '/agui', threadId: 's', agentId: 'a',
    forwardedProps: { 'ksadk.presentation': { profile: 'agent-block-v1' } },
    onEvent: event => dispatchRunEventToStores(event),
    fetch: async () => new Response(events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } }),
  });
  await client.run('input', 'wire');
  const answers = useMessageStore.getState().messages.filter(row => row.responseId);
  expect(answers.map(row => [row.content, row.responseId])).toEqual([['chosen', 'durable']]);
});
