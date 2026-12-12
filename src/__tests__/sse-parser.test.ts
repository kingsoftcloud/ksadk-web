import { describe, it, expect } from 'vitest';
import { parseSseChunk, splitSseBuffer } from '../core/transport/sse-parser.js';

describe('splitSseBuffer', () => {
  it('splits on double newline', () => {
    const { chunks, remainder } = splitSseBuffer('event:a\ndata:1\n\nevent:b\ndata:2\n\n');
    expect(chunks).toEqual(['event:a\ndata:1', 'event:b\ndata:2']);
    expect(remainder).toBe('');
  });

  it('keeps incomplete chunk as remainder', () => {
    const { chunks, remainder } = splitSseBuffer('event:a\ndata:1\n\nevent:b\ndata:2');
    expect(chunks).toEqual(['event:a\ndata:1']);
    expect(remainder).toBe('event:b\ndata:2');
  });

  it('handles empty buffer', () => {
    const { chunks, remainder } = splitSseBuffer('');
    expect(chunks).toEqual([]);
    expect(remainder).toBe('');
  });

  it.each(['\n', '\r\n', '\r'])('decodes complete events across any byte boundary with %j', eol => {
    const bytes = new TextEncoder().encode([
      ': keepalive', '', 'event: response.output_text.delta', 'data: {', 'data: "delta":"半句🌙"}',
      '', 'data: [DONE]', '', 'data: incomplete',
    ].join(eol));
    for (let i = 0; i <= bytes.length; i++) {
      const decoder = new TextDecoder();
      const first = splitSseBuffer(decoder.decode(bytes.slice(0, i), { stream: true }));
      const rest = splitSseBuffer(first.remainder + decoder.decode(bytes.slice(i)));
      expect([...first.chunks, ...rest.chunks].flatMap(parseSseChunk)).toEqual([
        { eventName: '__ping__', data: null },
        { eventName: 'response.output_text.delta', data: { delta: '半句🌙' } },
        { eventName: '__done__', data: null },
      ]);
      expect(rest.remainder.trim()).toBe('data: incomplete');
    }
  });

  it('keeps a split CRLF as one line and permits mixed line endings', () => {
    const first = splitSseBuffer('event: first\r\ndata: one\r');
    expect(first.chunks).toEqual([]);
    const second = splitSseBuffer(first.remainder + '\ndata: two\r\n\rdata: 2\n\r\n');
    expect(second.chunks.flatMap(parseSseChunk)).toEqual([
      { eventName: 'first', data: 'one\ntwo' },
      { eventName: 'message', data: 2 },
    ]);
    expect(second.remainder).toBe('');
  });
});

describe('parseSseChunk', () => {
  it('parses event and data', () => {
    const events = parseSseChunk('event: response.output_text.delta\ndata: {"delta":"hello"}');
    expect(events).toHaveLength(1);
    expect(events[0].eventName).toBe('response.output_text.delta');
    expect(events[0].data).toEqual({ delta: 'hello' });
  });

  it('detects [DONE] signal', () => {
    const events = parseSseChunk('data: [DONE]');
    expect(events).toHaveLength(1);
    expect(events[0].eventName).toBe('__done__');
    expect(events[0].data).toBeNull();
  });

  it('handles multiline data', () => {
    const events = parseSseChunk('event: test\ndata: line1\ndata: line2');
    expect(events).toHaveLength(1);
    expect(events[0].eventName).toBe('test');
    expect(events[0].data).toBe('line1\nline2');
  });

  it('skips empty chunks', () => {
    const events = parseSseChunk('');
    expect(events).toHaveLength(0);
  });
});
