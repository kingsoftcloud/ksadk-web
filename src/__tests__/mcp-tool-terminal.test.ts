import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { ProcessingBlocksView } from '../components/chat/ProcessingBlocksView.js';
import { beforeEach, expect, it, vi } from 'vitest';
import type { ApiFacade } from '../core/api/types.js';
import { AguiRunClient } from '../core/run/agui.js';
import { sharedInteractionStore } from '../core/interaction/index.js';
import { interactionFromAguiInterrupt } from '../core/interaction/adapters/agui.js';
import { dispatchRunEventToStores, resetDispatcherState } from '../core/run/dispatcher.js';
import { RunEngineImpl } from '../core/run/engine.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useStreamingStore } from '../stores/streaming.js';
import { rebuildPersistedSessionHistory } from '../utils/persisted-session-history.js';
import { mcpUnknownMessage, mcpUnknownOutcome } from '../utils/error.js';

const code = 'MCP_TOOL_OUTCOME_UNKNOWN';
const hint = '工具可能已执行，暂未收到确认。请先查询执行记录，避免重复操作。';
const requestId = 'mcp-' + '0123456789abcdef'.repeat(2);
const message = hint + ' RequestId: ' + requestId;
const sessionId = 's';
const messages = () => useMessageStore.getState().messages;
const tools = () => messages().flatMap(row => Object.values(row.tools || {}));
const session = () => useStreamingStore.getState();
const bytes = (events: unknown[]) => new TextEncoder().encode(
  events.map(event => 'data: ' + JSON.stringify(event) + '\n\n').join(''),
);
const start = (runId: string) => ({ type: 'RUN_STARTED', threadId: sessionId, runId });
const call = (toolCallId: string) => [
  { type: 'TOOL_CALL_START', toolCallId, toolCallName: 'lookup' },
  { type: 'TOOL_CALL_ARGS', toolCallId, delta: '{}' },
  { type: 'TOOL_CALL_END', toolCallId },
];
function client(...streams: unknown[][]) {
  return new AguiRunClient({ agentId: 'a', threadId: sessionId, url: '/agui',
    onEvent: dispatchRunEventToStores,
    fetch: (async () => new Response(bytes(streams.shift()!), {
      headers: { 'content-type': 'text/event-stream' },
    })) as typeof fetch,
  });
}

beforeEach(() => {
  resetDispatcherState();
  sharedInteractionStore.clearSession(sessionId);
  session().resetRun();
  session().setBanner(null);
  useSessionStore.getState().setCurrentSessionId(sessionId);
  useMessageStore.getState().setMessages([]);
});

it.each([
  { error: { code, message }, expected: message, status: 'unknown' },
  { error: { code, message: hint }, expected: hint, status: 'unknown' },
  { error: { code, message: 'private diagnostic RequestId: ' + requestId }, expected: hint, status: 'unknown' },
  { error: { code: 'RUNTIME_ERROR', message: 'private diagnostic' }, expected: 'AG-UI 运行失败', status: 'error' },
])('settles only the failed AG-UI turn, then keeps its status through a successful turn ($status)', async ({error, expected, status}) => {
  dispatchRunEventToStores({ type: 'assistant_message_created', messageId: 'old', invocationId: 'other' });
  dispatchRunEventToStores({ type: 'tool_upsert', messageId: 'old', name: 'unrelated', status: 'running', args: '' });
  const c = client([
    start('first'), ...call('done'),
    { type: 'TOOL_CALL_RESULT', toolCallId: 'done', messageId: 'out', role: 'tool', content: 'ok' },
    ...call('unconfirmed'), { type: 'RUN_ERROR', ...error },
  ], [
    start('next'), { type: 'RUN_FINISHED', threadId: sessionId, runId: 'next', outcome: { type: 'success' } },
  ]);
  expect((await c.run('input', 'first')).status).toBe('failed');
  expect(tools().map(tool => tool.status)).toEqual(['running', 'completed', status]);
  expect(messages().find(row => row.invocationId === 'first')?.blocks?.map(block => block.status))
    .toEqual(['completed', status]);
  const markup = renderToStaticMarkup(createElement(ProcessingBlocksView, {
    message: messages().find(row => row.invocationId === 'first')!, isStreaming: false,
  }));
  expect(markup).toContain('已完成');
  expect(markup).toContain(status === 'unknown' ? '状态未知' : '执行失败');
  expect(markup).not.toContain('正在运行');
  if (status === 'unknown') {
    expect(session().banner).toBeNull();
    expect(messages().filter(row => row.content.includes(expected))).toHaveLength(1);
  } else {
    expect(session().banner?.message).toBe(expected);
  }
  expect(JSON.stringify(messages())).not.toContain('private diagnostic');
  dispatchRunEventToStores({ type: 'stage_changed', stage: 'connecting', sessionId });
  expect(session().banner).toBeNull();
  expect((await c.run('continue', 'next')).status).toBe('completed');
  expect(tools().map(tool => tool.status)).toEqual(['running', 'completed', status]);
});

it('does not close a suspended approval when a submission is rejected', async () => {
  dispatchRunEventToStores({ type: 'assistant_message_created', messageId: 'm', invocationId: 'r' });
  dispatchRunEventToStores({ type: 'tool_upsert', messageId: 'm', name: 'wait', status: 'paused', args: '' });
  const c = client([start('r'), { type: 'RUN_ERROR', code: 'INPUT_RESPONSE_INVALID', message: 'private' }]);
  expect((await c.run('input', 'r')).status).toBe('failed');
  expect(tools()[0].status).toBe('paused');
});

it('keeps another turn’s active approval on unconfirmed Responses and subsequent AG-UI success', () => {
  sharedInteractionStore.upsert(interactionFromAguiInterrupt({ sessionId, interruptId: 'approval', runId: 'other' })!);
  dispatchRunEventToStores({ type: 'terminal', sessionId, status: 'failed', messageId: 'receipt', outcomeUnknown: true });
  dispatchRunEventToStores({ type: 'terminal', sessionId, status: 'completed', runId: 'next' });
  expect(sharedInteractionStore.get(sessionId, 'approval')?.status).toBe('pending');
});

it('accepts only a bounded request ID and the exact machine code', () => {
  expect(mcpUnknownMessage({ code: 'OTHER', message })).toBeUndefined();
  for (const suffix of [' ', '\n', '.example', 'a']) {
    expect(mcpUnknownMessage({ code, message: message + suffix })).toBe(hint);
  }
  expect(mcpUnknownMessage({ code, message }, { code, outcome_unknown: 1, request_id: requestId })).toBe(hint);
});

function frames(withFailure = false) {
  const part = { content_type: 'tool_call', part_id: 'part', call_id: 'id', name: 'lookup', arguments: {} };
  return [
    { event_type: 'run.started' },
    { event_type: 'item.started', scope_id: 'node', item_id: 'call', item_kind: 'tool_call', initial: { parts: [part] } },
    { event_type: 'item.completed', scope_id: 'node', item_id: 'call', item_kind: 'tool_call', snapshot: { parts: [part] } },
    ...(withFailure ? ['item.started', 'item.failed'].map(event_type => ({
      event_type, scope_id: 'node', item_id: 'receipt', item_kind: 'tool_result',
      source: { framework: 'langgraph', native_item_id: part.call_id, metadata: { channel: 'tools', tool_name: part.name } },
      ...(event_type === 'item.failed' && { error: { code: 'langgraph_tool_error', message } }),
    })) : []),
    { event_type: 'run.failed', status: 'failed', error: { code, message: 'private diagnostic' },
      source: { framework: 'langgraph', metadata: { mcp: { code, outcome_unknown: true, request_id: requestId } } } },
  ].map((row, index) => ({ schema_version: 2, family: 'runtime', session_id: sessionId,
    scope_id: 'root', run_id: 'r', event_id: 'event' + index, seq: index + 1, source: { framework: 'langgraph' }, ...row }));
}

it.each([
  { withFailure: false, redacted: false },
  { withFailure: true, redacted: false },
  { withFailure: true, redacted: true },
])('renders one AG-UI warning live and after refresh (tool failure $withFailure, redacted $redacted)', async ({ withFailure, redacted }) => {
  const expected = redacted ? hint : message;
  const source = frames(withFailure).map(frame => ({
    ...frame,
    ...(redacted && frame.event_type === 'item.failed' && { error: { code: 'langgraph_tool_error', message: hint } }),
    ...(redacted && frame.event_type === 'run.failed' && { error: { code, message: hint },
      source: { framework: 'langgraph', metadata: { mcp: { code, outcome_unknown: true } } } }),
  }));
  const c = client([start('wire'), ...source.map(payload => ({ type: 'CUSTOM', name: 'ksadk.session_event',
    value: { family: 'runtime', family_version: 2, session_id: sessionId, seq: payload.seq,
      run_id: 'r', event_id: payload.event_id, event_type: payload.event_type, payload } })),
    { type: 'RUN_ERROR', code, message: expected },
  ]);
  c.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });
  expect((await c.run('input', 'wire')).status).toBe('failed');
  expect(session().banner).toBeNull();
  const records = source.map(frame => ({
    SeqId: frame.seq, SessionId: sessionId, InvocationId: 'r', EventType: frame.event_type,
    EventId: frame.event_id, Content: { runtime_event: frame },
  }));
  const histories = (['flat-v1', 'agent-block-v1'] as const).flatMap(profile =>
    [records, records.slice(1)].map(page => rebuildPersistedSessionHistory([], page, sessionId, profile).messages));
  for (const rows of [messages(), ...histories]) {
    expect(rows.flatMap(row => Object.values(row.tools || {}).map(tool => tool.status))).toEqual(['unknown']);
    expect(rows.filter(row => row.content.includes(expected))).toHaveLength(1);
    expect(JSON.stringify(rows)).not.toContain('private diagnostic');
  }
});

it('does not fabricate a receipt from an omitted request ID', () => {
  const fact = { code, outcome_unknown: true };
  expect(mcpUnknownOutcome({ code, message }, fact)?.key).toBeUndefined();
  expect(mcpUnknownOutcome({ code, message: 'private diagnostic' }, fact)?.key).toBeUndefined();
  expect(mcpUnknownOutcome({ code, message: hint }, { ...fact, outcome_unknown: 1 })?.key).toBeUndefined();
  expect(mcpUnknownOutcome({ code, message: hint }, { ...fact, request_id: 1 })?.key).toBeUndefined();
});

it.each([
  { toolError: 'failed', rootCode: code },
  { toolError: hint + ' RequestId: mcp-' + '1'.repeat(32), rootCode: code },
  { toolError: message, rootCode: 'RUNTIME_ERROR' },
])('keeps a separate or untyped tool error on replay ($rootCode)', ({toolError, rootCode}) => {
  const records = frames(true).map(frame => ({
    SeqId: frame.seq, SessionId: sessionId, InvocationId: 'r', EventType: frame.event_type,
    EventId: frame.event_id, Content: { runtime_event: {
      ...frame,
      ...(frame.event_type === 'item.failed' && { error: { code: 'langgraph_tool_error', message: toolError } }),
      ...(frame.event_type === 'run.failed' && { error: { code: rootCode, message } }),
    } },
  }));
  const { messages } = rebuildPersistedSessionHistory([], records, sessionId, 'agent-block-v1');
  expect(messages.flatMap(row => Object.values(row.tools || {}).map(tool => tool.status))).toEqual(['error']);
});

it.each(['flat-v1', 'agent-block-v1'] as const)('correlates custom IDs without showing them on %s', profile => {
  for (const id of ['caller.123', 'mcp-12345', 'e702accc-23ba-44f6-bc39-a702c5a34e85']) {
    for (const matches of [true, false]) {
      const records = frames(true).map(frame => ({
        SeqId: frame.seq, SessionId: sessionId, InvocationId: 'r', EventType: frame.event_type,
        EventId: frame.event_id, Content: { runtime_event: {
          ...frame,
          ...(frame.event_type === 'item.failed' && {
            error: { code: 'langgraph_tool_error', message: hint + ' RequestId: ' + id },
          }),
          ...(frame.event_type === 'run.failed' && {
            source: { framework: 'langgraph', metadata: { mcp: {
              code, outcome_unknown: true, request_id: matches ? id : id + 'x',
            } } },
          }),
        } },
      }));
      for (const page of [records, records.slice(1)]) {
        const rows = rebuildPersistedSessionHistory([], page, sessionId, profile).messages;
        const receipts = rows.flatMap(row => Object.values(row.tools || {}));
        expect(receipts.map(t => t.status)).toEqual([matches ? 'unknown' : 'error']);
        expect(JSON.stringify(receipts)).not.toContain(id);
        expect(rows.filter(row => row.content.includes(hint))).toHaveLength(1);
      }
    }
  }
});

it('keeps a custom receipt private across the live AG-UI failure and continuation', async () => {
  const id = 'caller.123';
  const text = hint + ' RequestId: ' + id;
  const events = JSON.parse(JSON.stringify(frames(true)).replaceAll(requestId, id)) as ReturnType<typeof frames>;
  const c = client([start('wire'), ...events.map(payload => ({ type: 'CUSTOM', name: 'ksadk.session_event',
    value: { family: 'runtime', family_version: 2, session_id: sessionId, seq: payload.seq,
      run_id: 'r', event_id: payload.event_id, event_type: payload.event_type, payload } })),
    { type: 'RUN_ERROR', code, message: text },
  ], [start('next'), { type: 'RUN_FINISHED', threadId: sessionId, runId: 'next', outcome: { type: 'success' } }]);
  c.configure({ 'ksadk.presentation': { profile: 'agent-block-v1' } });
  expect((await c.run('input', 'wire')).status).toBe('failed');
  expect((await c.run('continue', 'next')).status).toBe('completed');
  expect(tools().map(tool => tool.status)).toEqual(['unknown']);
  expect(messages().filter(row => row.content.includes(hint))).toHaveLength(1);
  expect(JSON.stringify(messages())).not.toContain(id);
});

it.each(['responses', 'flat-v1', 'agent-block-v1'] as const)('preserves unconfirmed RunAgent calls on %s', async profile => {
  const response = [
    { type: 'response.tool_call', call_id: 'id', name: 'lookup', args: '{}' },
    { type: 'response.output_item.done', item: { type: 'function_call', id: 'item',
      call_id: 'id', name: 'lookup', arguments: '{}', status: 'completed' } },
    { type: 'response.failed', error: { code, message } },
  ];
  const api = {
    runAgent: async () => new Response(profile === 'responses' ? bytes(response) :
      JSON.stringify({ Data: { ReceiptStatus: 'accepted', CommandId: 'cmd', PresentationProfile: profile } })).body,
    subscribeSessionEvents: async () => new Response(bytes(frames(true))).body,
  } as unknown as ApiFacade;
  const engine = new RunEngineImpl(api);
  engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
    selectedModel: '', thinkingMode: 'auto', ...(profile !== 'responses' && {
      kernelSessionEventsEnabled: true, kernelCommandEventsEnabled: true, presentationProfile: profile,
    }) });
  engine.subscribe(dispatchRunEventToStores);
  const settled = vi.fn();
  engine.start({ sessionId, text: 'question', attachments: [], onSettled: settled });
  await vi.waitFor(() => expect(settled).toHaveBeenCalledWith(sessionId, 'failed'));
  expect(tools().map(tool => tool.status)).toEqual(['unknown']);
  expect(messages().filter(row => row.content.includes(message))).toHaveLength(1);
  expect(JSON.stringify(messages())).not.toContain('private diagnostic');
});

it('honors only explicit top-level MCP failure receipts in AG-UI tool output', async () => {
  const error = { isError: true, content: [{ type: 'text', text: 'unavailable' }] };
  const receipts = [
    JSON.stringify(error), JSON.stringify(JSON.stringify(error)),
    JSON.stringify({ ...error, isError: false }),
    JSON.stringify({ ...error, isError: false, structuredContent: { ok: false, error: 'example' } }),
    JSON.stringify({ ...error, isError: false, success: false }),
    JSON.stringify({ ...error, isError: 'true' }),
    JSON.stringify({ content: [error] }), JSON.stringify({ isError: true, value: 42 }),
  ];
  const c = client([start('wire'), ...receipts.flatMap((content, index) => [
    ...call('call' + index), { type: 'TOOL_CALL_RESULT', toolCallId: 'call' + index,
      messageId: 'out' + index, role: 'tool', content },
  ]), { type: 'RUN_FINISHED', threadId: sessionId, runId: 'wire', outcome: { type: 'success' } }]);
  expect((await c.run('input', 'wire')).status).toBe('completed');
  const statuses = ['error', 'error', ...receipts.slice(2).map(() => 'completed')];
  expect(tools().map(tool => tool.status)).toEqual(statuses);
  expect(messages().flatMap(row => row.blocks?.map(block => block.status) ?? [])).toEqual(statuses);
});
