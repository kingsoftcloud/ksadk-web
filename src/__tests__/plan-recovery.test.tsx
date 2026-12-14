import { readFileSync } from 'node:fs';
import { createRef } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import { ChatMessageList } from '../components/chat/ChatMessageList.js';
import { projectConversationStreamForHostedUi } from '../core/conversation/hosted.js';
import { projectConversationItems } from '../core/conversation/presentation.js';
import { ConversationItemReducer } from '../core/conversation/reducer.js';
import { RuntimeConversationIngress } from '../core/conversation/runtime-ingress.js';
import type { ConversationItem, ConversationItemReducerState } from '../core/conversation/types.js';
import { KernelRunEventTranslator } from '../core/stream/kernel-events.js';
import { rebuildPersistedSessionHistory } from '../utils/persisted-session-history.js';

// Synthetic inputs mapped by Python CodexEventAdapter and project_conversation_item.
const rows: {runtime: Record<string, unknown>; projected: ConversationItem}[] = readFileSync(
  new URL('./fixtures/plan-replay.jsonl', import.meta.url), 'utf8',
).trim().split('\n').map(line => JSON.parse(line));
const frames = rows.map(({runtime}, i) => ({ ...runtime, family: 'runtime', seq: i + 2 }));
const records = frames.map(frame => ({
  SeqId: frame.seq, SessionId: 'session', InvocationId: 'run', EventType: 'runtime_event',
  Content: {runtime_event: frame},
}));

function render(state: ConversationItemReducerState) {
  const presentation = projectConversationItems(state);
  const { messages } = projectConversationStreamForHostedUi({ state, presentation, runId: 'run', cursor: 10 });
  const html = renderToStaticMarkup(<ChatMessageList
    agentName="Agent" isMobile={false} activity={null} contextIndicator={null}
    scrollRef={createRef<HTMLDivElement>()} onDeleteFeedback={vi.fn()} onSubmitFeedback={vi.fn()}
    onOpenAttachmentPreview={vi.fn()} onRespondToApproval={vi.fn()}
    isStreaming messages={messages}
  />);
  return { presentation, messages, html };
}

describe('plan display during streaming and recovery', () => {
  it.each(['runtime', 'projected'])('keeps the latest turn plan separate from plan text, tools and final output (%s)', lane => {
    const ingress = new RuntimeConversationIngress('session');
    const reducer = new ConversationItemReducer();
    for (const {runtime, projected} of rows.slice(0, -1)) {
      for (let i = 0; i < 2; i++) {
        if (lane === 'runtime') ingress.apply(runtime);
        else reducer.apply(projected);
      }
    }
    const { presentation, messages, html } = render(lane === 'runtime' ? ingress.snapshot() : reducer.snapshot());
    expect(messages.map(m => m.role)).toEqual(['system', 'system']);
    expect(html).toContain('拟定执行方案');
    expect(html.match(/核对记录/g)).toHaveLength(1);
    expect(html).toContain('2 / 3');
    expect(html).toContain('进行中');
    expect(html).not.toContain('待执行');
    expect(presentation.output).toBe('');
    expect(presentation.terminalStatus).toBeUndefined();
    expect(presentation.toolItems).toHaveLength(0);
  });

  it.each(['completed', 'cancelled', 'failed'])('shows the last reported plan after a %s run', status => {
    const plan = rows[3].projected;
    const stop: ConversationItem = { ...plan, kind: 'progress', itemId: 'stop', nativeRef: {},
      lifecycle: 'completed', payloadSchemaRef: 'conversation.item.progress/v1', payload: { status } };
    const { html } = render({ items: [plan, stop], appliedSources: [] });
    expect(html).toContain('2 / 3');
    expect(html).toContain('运行结束前的最后进度');
    expect(html).toContain('未确认完成');
    expect(html).not.toContain('进行中');
    const next = { ...plan, itemId: 'new-plan', runId: 'another-run' };
    const both = render({ items: [plan, stop, next], appliedSources: [] });
    expect(both.html.match(/进行中/g)).toHaveLength(1);
    expect(both.html.match(/运行结束前的最后进度/g)).toHaveLength(1);
    expect(both.presentation.terminalStatus).toBeUndefined();
  });

  it('keeps a plan active after a structured input item closes', () => {
    const plan = rows[3].projected;
    const input: ConversationItem = { ...plan, kind: 'progress', itemId: 'input', nativeRef: {},
      lifecycle: 'completed', payloadSchemaRef: 'conversation.item.structured-input/v1',
      payload: { status: 'completed', interactionId: 'input', outcome: 'submitted' } };
    const { html, presentation } = render({ items: [plan, input], appliedSources: [] });
    expect(presentation.terminalStatus).toBeUndefined();
    expect(html).toContain('进行中');
  });

  it('does not turn native plans into legacy tools or assistant text', () => {
    const translator = new KernelRunEventTranslator('session');
    expect(frames.map(frame => translator.translate(frame)).filter(Boolean)).toEqual([]);
  });

  it('restores the latest plan even when a page starts at its completion and keeps the fallback reply', () => {
    const fallback = [{ id: 'answer', role: 'model' as const, invocationId: 'run', content: '保留回复', timestamp: 1 }];
    for (const page of [records.slice(3), records]) {
      const { messages } = rebuildPersistedSessionHistory(fallback, page, 'session');
      expect(messages.filter(m => m.role === 'system')).toHaveLength(2);
      expect(messages.filter(m => m.role === 'model').map(m => m.content)).toEqual(['保留回复']);
      expect(messages.filter(m => m.content.includes('整理输入'))).toHaveLength(1);
    }
  });

  it('clears only the addressed plan and ignores invisible, unsupported or malformed content', () => {
    const item = rows[1].projected;
    const other = { ...item, itemId: 'other', nativeRef: { ...item.nativeRef, scopeId: 'other' } };
    const clear = { ...rows[3].projected, payload: { steps: [] } };
    const { messages } = render({items: [item, other, clear], appliedSources: []});
    expect(messages).toHaveLength(1);
    expect(messages[0].itemId).toBe('other');
    const { html } = render({items: [
      { ...item, visibility: 'hidden' },
      { ...other, payloadSchemaRef: 'conversation.item.plan/v9' },
      { ...clear, payload: { steps: [{step: '私有', status: 'unknown'}] } },
    ], appliedSources: []});
    expect(html).not.toContain('整理输入');
    expect(html).not.toContain('私有');
  });
});
