import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { beforeEach, expect, it, vi } from 'vitest';
import { AguiRunClient } from '../core/run/agui.js';
import { dispatchRunEventToStores } from '../core/run/dispatcher.js';
import { ChatMessageList } from '../components/chat/ChatMessageList.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';

beforeEach(() => {
  useSessionStore.getState().setCurrentSessionId('session');
  useMessageStore.getState().setMessages([]);
});

function render() {
  return renderToStaticMarkup(createElement(ChatMessageList, {
    agentName: 'Assistant', messages: useMessageStore.getState().messages,
    isMobile: false, isStreaming: false, activity: null, contextIndicator: null,
    scrollRef: { current: null }, onOpenAttachmentPreview: () => {},
    onRespondToApproval: () => {}, onSubmitFeedback: () => {}, onDeleteFeedback: () => {},
  }));
}

function client(custom?: (runId: string) => Array<Record<string, unknown>>) {
  return new AguiRunClient({ url: '/agui', agentId: 'agent', threadId: 'session',
    onEvent: dispatchRunEventToStores,
    fetch: vi.fn(async (_url: string, init: RequestInit) => {
      const { runId } = JSON.parse(String(init.body));
      const events = custom ? custom(runId) : [
        { type: 'RUN_STARTED', threadId: 'session', runId },
        { type: 'REASONING_MESSAGE_START', messageId: `${runId}:thought`, role: 'reasoning' },
        { type: 'REASONING_MESSAGE_CONTENT', messageId: `${runId}:thought`, delta: 'Plan carefully' },
        { type: 'REASONING_MESSAGE_END', messageId: `${runId}:thought` },
        { type: 'TEXT_MESSAGE_START', messageId: `${runId}:answer`, role: 'assistant' },
        { type: 'TEXT_MESSAGE_CONTENT', messageId: `${runId}:answer`, delta: 'I will calculate.' },
        { type: 'TOOL_CALL_START', toolCallId: 'call', toolCallName: 'calculate' },
        { type: 'TOOL_CALL_ARGS', toolCallId: 'call', delta: '{}' },
        { type: 'TOOL_CALL_END', toolCallId: 'call' },
        { type: 'TOOL_CALL_RESULT', toolCallId: 'call', messageId: 'result', role: 'tool', content: '42' },
        { type: 'TEXT_MESSAGE_CONTENT', messageId: `${runId}:answer`, delta: 'The result is 42.' },
        { type: 'TEXT_MESSAGE_END', messageId: `${runId}:answer` },
        { type: 'RUN_FINISHED', threadId: 'session', runId, outcome: { type: 'success' } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    }) });
}

it('gives streamed reasoning, tools and text one logical run and one assistant heading', async () => {
  await client().run('budget', 'first');
  expect(useMessageStore.getState().messages.every(row => row.invocationId === 'first')).toBe(true);
  const html = render();
  expect(html.match(/data-slot="assistant-header"/g)).toHaveLength(1);
  expect(useMessageStore.getState().messages.map(row => row.reasoning || '').join('')).toBe('Plan carefully');
  expect(html).toContain('calculate');
  expect(html).toContain('The result is 42.');
});

it.each([false, true])('hides an empty corrected reply without losing tools (%s)', async withTool => {
  useMessageStore.getState().setMessages([{ id: 'user', role: 'user', content: 'Check status', timestamp: 1 }]);
  await client(runId => [
    { type: 'RUN_STARTED', threadId: 'session', runId },
    { type: 'TEXT_MESSAGE_START', messageId: 'answer', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'answer', delta: 'temporary reply' },
    { type: 'TEXT_MESSAGE_END', messageId: 'answer' },
    ...(withTool ? [
      { type: 'TOOL_CALL_START', toolCallId: 'tool', toolCallName: 'check_progress' },
      { type: 'TOOL_CALL_ARGS', toolCallId: 'tool', delta: '{}' },
      { type: 'TOOL_CALL_END', toolCallId: 'tool' },
      { type: 'TOOL_CALL_RESULT', toolCallId: 'tool', messageId: 'res', role: 'tool', content: 'done' },
    ] : []),
    { type: 'CUSTOM', name: 'ksadk.text_message_snapshot',
      value: { version: 1, threadId: 'session', runId, messageId: 'answer', content: '' } },
    { type: 'RUN_FINISHED', threadId: 'session', runId, outcome: { type: 'success' } },
  ]).run('check', 'run');
  const html = render();
  expect(html).toContain('Check status');
  expect(html).not.toContain('temporary reply');
  if (withTool) expect(html).toContain('check_progress');
  else expect(html).not.toContain('data-history-role="model"');
  expect(html.match(/data-slot="assistant-header"/g) ?? []).toHaveLength(withTool ? 1 : 0);
});

it('keeps a separate assistant heading for each new user turn', async () => {
  const agent = client();
  await agent.run('first', 'first');
  useMessageStore.getState().patchMessages(rows => [...rows, {
    id: 'next-user', role: 'user', content: 'Next question', timestamp: 2,
  }]);
  await agent.run('second', 'second');
  expect(render().match(/data-slot="assistant-header"/g)).toHaveLength(2);
});

it('keeps a result without a start event in the same assistant turn', async () => {
  const agent = client(runId => [
    { type: 'RUN_STARTED', threadId: 'session', runId },
    { type: 'TOOL_CALL_RESULT', toolCallId: 'external', messageId: 'result', role: 'tool', content: '42' },
    { type: 'TEXT_MESSAGE_START', messageId: 'answer', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'answer', delta: 'The result is 42.' },
    { type: 'TEXT_MESSAGE_END', messageId: 'answer' },
    { type: 'RUN_FINISHED', threadId: 'session', runId, outcome: { type: 'success' } },
  ]);
  await agent.run('budget', 'first');
  expect(useMessageStore.getState().messages.every(row => row.invocationId === 'first')).toBe(true);
  expect(render().match(/data-slot="assistant-header"/g)).toHaveLength(1);
});

it('keeps resumed approval, reasoning and text under the original logical turn', async () => {
  const agent = client(runId => runId === 'original' ? [
    { type: 'RUN_STARTED', threadId: 'session', runId },
    { type: 'RUN_FINISHED', threadId: 'session', runId, outcome: { type: 'interrupt',
      interrupts: [{ id: 'wait', reason: 'approval', metadata: { tool_name: 'calculate' } }],
    } },
  ] : [
    { type: 'RUN_STARTED', threadId: 'session', runId },
    { type: 'REASONING_MESSAGE_START', messageId: 'resumed-thought', role: 'reasoning' },
    { type: 'REASONING_MESSAGE_CONTENT', messageId: 'resumed-thought', delta: 'Continue safely' },
    { type: 'REASONING_MESSAGE_END', messageId: 'resumed-thought' },
    { type: 'TEXT_MESSAGE_START', messageId: 'resumed-answer', role: 'assistant' },
    { type: 'TEXT_MESSAGE_CONTENT', messageId: 'resumed-answer', delta: 'Approved calculation completed.' },
    { type: 'TEXT_MESSAGE_END', messageId: 'resumed-answer' },
    { type: 'RUN_FINISHED', threadId: 'session', runId, outcome: { type: 'success' } },
  ]);
  await agent.run('budget', 'original');
  await agent.resume('resume-wire', { interruptId: 'wait', status: 'resolved', payload: { approved: true }, logicalRunId: 'original' });
  expect(useMessageStore.getState().messages.every(row => row.invocationId === 'original')).toBe(true);
  expect(render().match(/data-slot="assistant-header"/g)).toHaveLength(1);
});
