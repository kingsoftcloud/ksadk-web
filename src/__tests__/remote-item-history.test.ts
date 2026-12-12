import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import type { ApiFacade } from '../core/api/types.js';
import { hydrateRemoteItemHistory } from '../utils/remote-item-history.js';
import { prependItemHistory } from '../utils/session-items.js';

const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
  .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'runtime_event').map(row => row.payload);
const records = frames.map(frame => ({ EventId: frame.event_id, EventType: frame.event_type,
  SessionId: 'session', InvocationId: frame.run_id, SeqId: frame.seq, Content: { runtime_event: frame } }));
const items = records.map(Event => ({ ItemId: Event.EventId, SeqId: Event.SeqId,
  InvocationId: Event.InvocationId, EventType: Event.EventType, Event }));
const scope = { CursorSource: 'runtime', HistoryEpoch: 'epoch', SnapshotSeqId: records.at(-1)!.SeqId };
const page = { ...scope, HistoryView: 'timeline-v1' as const, Items: items.slice(13), HasMore: true, NextItemCursor: 'opaque-original' };
const remote = [{ id: 'call', role: 'model' as const, content: '', timestamp: 0, invocationId: 'root-run-1',
  tools: { remote: { name: 'call_a2a_agent', args: '', status: 'completed' as const } } }];

it('restores a bounded semantic history page into one remote card and retains the root answer', async () => {
  const read = vi.fn().mockResolvedValueOnce({ ...scope, Events: records.slice(0, 1) })
    .mockResolvedValueOnce({ ...scope, Events: records.slice(0, 13).reverse() });
  const api = { listSessionEvents: read } as unknown as ApiFacade;
  const hydrated = await hydrateRemoteItemHistory(api, 'session', page, remote, () => true);
  expect(hydrated).toHaveLength(items.length);
  const projected = prependItemHistory(hydrated!, api, 'session', page, 'agent-block-v1');
  expect(projected.messages.filter(message => message.agentBlock)).toHaveLength(1);
  expect(projected.messages.filter(message => message.content === 'Root final answer')).toHaveLength(1);
  expect(JSON.stringify(projected.messages)).toContain('query_metrics');
  expect(page.NextItemCursor).toBe('opaque-original');
  expect(read).toHaveBeenCalledTimes(2);
  const older = prependItemHistory(items.slice(0, 13), api, 'session', page, 'agent-block-v1', projected);
  expect(older.messages.filter(message => message.agentBlock)).toHaveLength(1);
  await hydrateRemoteItemHistory(api, 'session', page, projected.messages, () => true);
  expect(read).toHaveBeenCalledTimes(2);
});

it('restores a remote card when the first page only includes child events and the final reply', async () => {
  const read = vi.fn().mockResolvedValueOnce({ ...scope, Events: records.slice(0, 1) })
    .mockResolvedValueOnce({ ...scope, Events: records.slice(0, 13).reverse() });
  const api = { listSessionEvents: read } as unknown as ApiFacade;
  const tail = prependItemHistory(page.Items, api, 'session', page, 'agent-block-v1');
  expect(tail.messages.some(row => row.agentBlock)).toBe(false);
  const hydrated = await hydrateRemoteItemHistory(api, 'session', page, tail.messages, () => true);
  expect(hydrated).toBeDefined();
  const restored = prependItemHistory(hydrated!, api, 'session', page, 'agent-block-v1');
  expect(restored.messages.filter(row => row.agentBlock)).toHaveLength(1);
  expect(restored.messages.at(-1)?.content).toBe('Root final answer');
});

it('does not hydrate ordinary chats, existing cards, control history or switched sessions', async () => {
  const read = vi.fn(); const api = { listSessionEvents: read } as unknown as ApiFacade;
  expect(await hydrateRemoteItemHistory(api, 'session', { ...page, Items: items.slice(-3) }, [], () => true)).toBeUndefined();
  expect(await hydrateRemoteItemHistory(api, 'session', { ...page, CursorSource: 'control' }, remote, () => true)).toBeUndefined();
  expect(await hydrateRemoteItemHistory(api, 'session', page, remote, () => false)).toBeUndefined();
  expect(read).not.toHaveBeenCalled();
});

it('rejects a mismatched snapshot and preserves semantic lazy content references', async () => {
  const bad = vi.fn().mockResolvedValue({ ...scope, HistoryEpoch: 'other', Events: records.slice(0, 1) });
  await expect(hydrateRemoteItemHistory({ listSessionEvents: bad } as unknown as ApiFacade, 'session', page, remote, () => true))
    .rejects.toThrow('snapshot changed');
  const first = { ...items[0], ContentRef: { SeqId: items[0].SeqId } };
  const full = { ...page, Items: [first, ...items.slice(1)] };
  const read = vi.fn().mockResolvedValueOnce({ ...scope, Events: records.slice(0, 1) })
    .mockResolvedValueOnce({ ...scope, Events: records.slice(0, 1) });
  const result = await hydrateRemoteItemHistory({ listSessionEvents: read } as unknown as ApiFacade, 'session', full, remote, () => true);
  expect(result![0]).toBe(first);
});
