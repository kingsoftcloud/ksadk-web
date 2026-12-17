import { describe, expect, it } from 'vitest';
import {
  appendTextBlock,
  appendThinkingBlock,
  finalizeTextBlock,
  updateTextItem,
} from './blocks.js';

describe('finalizeTextBlock', () => {
  it('preserves interleaved text blocks when done repeats the streamed aggregate', () => {
    let blocks = appendThinkingBlock(undefined, '阶段一思考');
    blocks = appendTextBlock(blocks, '【阶段 1/2】进度');
    blocks = appendThinkingBlock(blocks, '阶段二思考');
    blocks = appendTextBlock(blocks, '【阶段 2/2】答案');

    const finalized = finalizeTextBlock(
      blocks,
      '【阶段 1/2】进度【阶段 2/2】答案',
    );

    expect(finalized.map((block) => [block.type, block.content, block.status])).toEqual([
      ['thinking', '阶段一思考', 'done'],
      ['text', '【阶段 1/2】进度', 'done'],
      ['thinking', '阶段二思考', 'done'],
      ['text', '【阶段 2/2】答案', 'done'],
    ]);
  });
});


describe('one Responses message across tool calls', () => {
  it('retains the position of each fragment when sealing and correcting the item', () => {
    const first = updateTextItem(undefined, 'm', '核对。', 'text_delta');
    const tool = { id: 't', type: 'tool', status: 'completed', toolName: 'sum', args: '{}' } as const;
    const second = updateTextItem([...first.blocks, tool], 'm', '计算。', 'text_delta');
    const thought = appendThinkingBlock(second.blocks, '下一步');
    const third = updateTextItem(thought, 'm', '总价', 'text_delta');
    const full = updateTextItem(third.blocks, 'm', '1200', 'text_delta');
    expect(full.blocks.map(b => b.type === 'text' ? b.content : b.type))
      .toEqual(['核对。', 'tool', '计算。', 'thinking', '总价1200']);
    const sealed = updateTextItem(full.blocks, 'm', '核对。计算。总价1200', 'text_final');
    expect(sealed.content).toBe('核对。计算。总价1200');
    expect(sealed.blocks.map(b => b.id)).toEqual(full.blocks.map(b => b.id));
    const edit = updateTextItem(sealed.blocks, 'm', '核对。计算。总价1300', 'text_replace');
    expect(edit.blocks.map(b => b.type === 'text' ? b.content : b.type))
      .toEqual(['核对。', 'tool', '计算。', 'thinking', '总价1300']);
    expect(edit.blocks[1]).toBe(tool);
    expect(sealed.blocks.filter(b => b.type === 'text').every(b => b.status === 'done')).toBe(true);
  });
});
