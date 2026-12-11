import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ProcessingBlocksView } from '../components/chat/ProcessingBlocksView';
import type { Message } from '../components/chat/types';

describe('host processing presentation compatibility', () => {
  it('keeps canonical ordering, explicit suppression and shared fallback', () => {
    const message: Message = { id: 'message', role: 'model', content: '', timestamp: 1, blocks: [
      { id: 'thought', type: 'thinking', source: 'provider_reasoning', content: 'public reasoning', status: 'done' },
      { id: 'tool', type: 'tool', toolName: 'read_file', args: '', output: 'raw result', status: 'completed' },
      { id: 'text', type: 'text', content: 'Final answer', status: 'done' },
    ] };
    const html = renderToStaticMarkup(createElement(ProcessingBlocksView, {
      message, isStreaming: false,
      renderProcessingBlock: (block, owner) => {
        expect(owner).toBe(message);
        if (block.type === 'thinking') return null;
        if (block.type === 'tool') return createElement('span', {}, 'Host tool card');
        return undefined;
      },
    }));
    expect(html).toContain('Host tool card');
    expect(html).toContain('Final answer');
    expect(html.indexOf('Host tool card')).toBeLessThan(html.indexOf('Final answer'));
    expect(html).not.toContain('public reasoning');
    expect(html).not.toContain('raw result');
  });
});


it('omits empty finished reasoning while retaining the live thinking indicator and real reasoning', () => {
  const message: Message = { id: 'empty-thought', role: 'model', content: '', timestamp: 1, blocks: [
    { id: 'thought', type: 'thinking', source: 'provider_reasoning', content: '', status: 'done' },
    { id: 'text', type: 'text', content: 'Final answer', status: 'done' },
  ] };
  const done = renderToStaticMarkup(createElement(ProcessingBlocksView, { message, isStreaming: false }));
  expect(done).not.toContain('已思考');
  expect(done).toContain('Final answer');
  const live = { ...message, blocks: [{ ...message.blocks![0], status: 'streaming' as const }] };
  expect(renderToStaticMarkup(createElement(ProcessingBlocksView, { message: live, isStreaming: true }))).toContain('正在思考');
  const real = { ...message, blocks: [{ ...message.blocks![0], content: 'Actual provider reasoning' }] };
  expect(renderToStaticMarkup(createElement(ProcessingBlocksView, { message: real, isStreaming: false }))).toContain('已思考');
});
