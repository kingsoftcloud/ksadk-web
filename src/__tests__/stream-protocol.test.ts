import { describe, it, expect } from 'vitest';
import { createProtocol } from '../core/stream/index.js';

describe('StreamProtocol factory', () => {
  it('returns ResponsesProtocol for "responses"', () => {
    const protocol = createProtocol('responses');
    expect(protocol.id).toBe('responses');
  });

  it('returns ChatCompletionsProtocol for "chat_completions"', () => {
    const protocol = createProtocol('chat_completions');
    expect(protocol.id).toBe('chat_completions');
  });

  it('defaults to responses for unknown format', () => {
    const protocol = createProtocol('unknown');
    expect(protocol.id).toBe('responses');
  });

  it('createState returns object', () => {
    const protocol = createProtocol('responses');
    const state = protocol.createState();
    expect(typeof state).toBe('object');
  });

  it('normalizes response.cancelled as a terminal cancelled action', () => {
    const protocol = createProtocol('responses');
    const state = protocol.createState();

    expect(protocol.parse({ eventName: 'response.cancelled', data: { status: 'cancelled' } }, state)).toEqual([
      { type: 'terminal', status: 'cancelled' },
    ]);
  });

  it('keeps item identity when the index or ID is omitted on subsequent frames', () => {
    const protocol = createProtocol('responses');
    const state = protocol.createState();
    const parse = (eventName: string, data: Record<string, unknown>) => protocol.parse({ eventName, data }, state);
    expect(parse('response.output_item.added', { output_index: 0, item: { type: 'message', id: 'a' } })).toEqual([]);
    expect(parse('response.content_part.delta', { output_index: 0, delta: { text: 'part' } }))
      .toEqual([{ type: 'text_delta', itemId: 'a', text: 'part' }]);
    expect(parse('response.output_text.delta', { item_id: 'a', replace: true, delta: 'edit' }))
      .toEqual([{ type: 'text_replace', itemId: 'a', text: 'edit' }]);
    expect(parse('response.output_text.done', { output_index: 0, text: 'same' }))
      .toEqual([{ type: 'text_final', itemId: 'a', text: 'same' }]);
    expect(parse('response.output_text.delta', { item_id: 'a', delta: 'late' })).toEqual([]);
    expect(parse('response.output_text.delta', { output_index: 1, delta: 's' }))
      .toEqual([{ type: 'text_delta', itemId: 1, text: 's' }]);
    expect(parse('response.completed', { response: { id: 'resp', output: [
      { type: 'message', id: 'a', text: 'same' },
      { type: 'message', id: 'b', text: 'same' },
      { type: 'message', id: '1', text: 'same' },
      { type: 'message', id: 'b', text: 'revised' },
    ] } })).toEqual([
      { type: 'text_final', itemId: 1, text: 'same' },
      { type: 'text_final', itemId: '1', text: 'same' },
      { type: 'text_final', itemId: 1, text: 'revised' },
      { type: 'terminal', status: 'completed' },
    ]);
  });
});
