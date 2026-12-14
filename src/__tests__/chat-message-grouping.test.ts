import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';

import { ChatMessageList } from '../components/chat/ChatMessageList.js';
import { continuesAssistantTurn, continuesAssistantTurnAt } from '../utils/chat-message-grouping.js';
import type { Message } from '../components/chat/types.js';

const message = (overrides: Partial<Message>): Message => ({
  id: String(overrides.id || 'message'),
  role: 'model',
  content: '',
  timestamp: 0,
  ...overrides,
});

describe('continuesAssistantTurn', () => {
  it('keeps the next visible heading and lets custom renderers own cleared blocks', () => {
    const cleared = message({
      id: 'cleared', invocationId: 'r', blocks: [{ id: 'text', type: 'text', content: '', status: 'done' }],
    });
    const answer = message({ id: 'answer', invocationId: 'r', content: 'Final answer' });
    const props = {
      agentName: 'Test agent', messages: [cleared, answer], isMobile: false, isStreaming: false,
      activity: null, contextIndicator: null, scrollRef: { current: null },
      onOpenAttachmentPreview() {}, onRespondToApproval() {}, onSubmitFeedback() {}, onDeleteFeedback() {},
    };
    const html = renderToStaticMarkup(createElement(ChatMessageList, props));
    expect(html).not.toContain('data-message-id="cleared"');
    expect(html).toContain('data-message-id="answer"');
    expect(html.match(/data-slot="assistant-header"/g)).toHaveLength(1);
    const custom = renderToStaticMarkup(createElement(ChatMessageList, {
      ...props, renderProcessingBlock: () => 'Custom annotation',
    }));
    expect(custom).toContain('Custom annotation');
  });

  it('groups reasoning, tools and answer rows from the same run under one agent header', () => {
    const reasoning = message({ id: 'reasoning', role: 'system', historyContentKind: 'reasoning', invocationId: 'run-1' });
    const tool = message({ id: 'tool', invocationId: 'run-1' });

    expect(continuesAssistantTurn(reasoning, tool)).toBe(true);
    expect(continuesAssistantTurn(tool, reasoning)).toBe(true);
  });

  it('starts a new group across user turns or distinct runs', () => {
    const previousRun = message({ id: 'answer-1', runId: 'run-1' });
    const nextRun = message({ id: 'answer-2', runId: 'run-2' });
    const user = message({ id: 'user', role: 'user', runId: 'run-1' });

    expect(continuesAssistantTurn(previousRun, nextRun)).toBe(false);
    expect(continuesAssistantTurn(user, previousRun)).toBe(false);
  });

  it.each([true, false])('preserves the history turn order with showAgentHeader=%s', showAgentHeader => {
    const invocationId = 'run-1';
    const messages = [
      message({ id: 'question', invocationId, role: 'user', content: '用户问题' }),
      message({ id: 'reasoning', invocationId, role: 'system', historyContentKind: 'reasoning',
        readHistoryContent: async () => '懒加载正文' }),
      message({ id: 'tool', invocationId, blocks: [
        { id: 'call', type: 'tool', toolName: 'lookup', args: '{}', status: 'completed' },
      ] }),
      message({ id: 'answer', invocationId, content: '模型正文' }),
    ];
    const html = renderToStaticMarkup(createElement(ChatMessageList, {
      agentName: 'Test agent', showAgentHeader, messages, isMobile: false, isStreaming: false,
      activity: null, contextIndicator: null, scrollRef: { current: null },
      onOpenAttachmentPreview: () => {}, onRespondToApproval: () => {},
      onSubmitFeedback: () => {}, onDeleteFeedback: () => {},
    }));
    const header = 'data-slot="assistant-header"';
    const ordered = ['用户问题', ...(showAgentHeader ? [header] : []), '已思考', 'lookup', '模型正文'];
    const positions = ordered.map(fragment => html.indexOf(fragment));
    expect(positions.every((index, i) => index >= 0 && (i === 0 || index > positions[i - 1]))).toBe(true);
    expect(html.split(header).length - 1).toBe(Number(showAgentHeader));
    expect(html).not.toContain('懒加载正文');
  });
});


it('keeps one assistant header across a same-run submitted A2UI card, while preserving user/run boundaries', () => {
  const first = message({ id: 'tool', runId: 'original-run', content: '正在生成表单' });
  const surface = message({ id: 'form', role: 'a2ui', runId: 'original-run',
    aguiActivity: { surfaceId: 'confirmed', messages: [] } });
  const answer = message({ id: 'resumed', runId: 'original-run', content: '已收到填写结果' });
  expect(continuesAssistantTurnAt([first, surface, answer], 2)).toBe(true);
  expect(continuesAssistantTurnAt([surface, answer], 1)).toBe(false);
  expect(continuesAssistantTurnAt([first, { ...surface, runId: 'other-run' }, answer], 2)).toBe(false);
  expect(continuesAssistantTurnAt([first, message({ role: 'user', runId: 'original-run' }), surface, answer], 3)).toBe(false);
  const html = renderToStaticMarkup(createElement(ChatMessageList, {
    agentName: 'Test agent', messages: [first, surface, answer], isMobile: false, isStreaming: false,
    activity: null, contextIndicator: null, scrollRef: { current: null },
    onOpenAttachmentPreview: () => {}, onRespondToApproval: () => {},
    onSubmitFeedback: () => {}, onDeleteFeedback: () => {},
  }));
  expect(html.split('data-slot="assistant-header"').length - 1).toBe(1);
  expect(html).toContain('正在生成表单');
  expect(html).toContain('已收到填写结果');
});
