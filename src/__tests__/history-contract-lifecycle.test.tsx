import { createElement } from 'react';
import { renderToString } from 'react-dom/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { useSessionLifecycle } from '../hooks/useSessionLifecycle.js';
import { ApiError } from '../api/client.js';
import { useSessionStore } from '../stores/session.js';
import { useMessageStore } from '../stores/message.js';
import { useBootstrapStore } from '../stores/bootstrap.js';
import type { ApiFacade } from '../core/api/types.js';
import type { UiCapabilities } from '../types/capabilities.js';

const first = {
  Messages: [{ MessageId: 'old', Role: 'assistant' as const, Content: { text: 'Old history' }, SeqId: 9 }],
  LatestSeqId: 12, HasMore: true, NextCursor: 8,
  DataSource: 'control_fallback', Degraded: true, CursorSource: 'control',
  CursorCompatibleWithRuntime: false, SessionContractVersion: 2,
  HistoryEpoch: 'epoch-1', PersistenceDegraded: true, SnapshotSeqId: 0,
};
const events = { Events: [], Total: 0 };
const reloadRequired = () => new ApiError(409, 'reload', { Code: 409, ReasonCode: 'HISTORY_RELOAD_REQUIRED', Data: null });

function mount(api: Partial<ApiFacade>) {
  let actions!: ReturnType<typeof useSessionLifecycle>;
  function Probe() {
    actions = useSessionLifecycle({ agentId: 'agent-a', currentSessionId: 's',
      isMobile: false, uiCapabilities: { RunLifecycle: { Enabled: false } } as UiCapabilities,
      api: api as ApiFacade, resetCompaction: () => {}, restoreSession: false });
    return null;
  }
  renderToString(createElement(Probe));
  return actions;
}

beforeEach(() => {
  useBootstrapStore.setState(useBootstrapStore.getInitialState());
  useSessionStore.getState().clearSessionMessageHistory();
  useSessionStore.getState().setCurrentSessionId('s');
  useMessageStore.getState().setMessages([]);
});

describe('history continuation and recovery', () => {
  it.each(['timeline-v1', 'items-v1'])('restores only newly paged ratings across %s pages', async (view) => {
    const page = (turn: number) => {
      const run = 'run-' + turn;
      const item = (offset: number, type: string, text: string) => {
        const seq = turn * 10 + offset;
        return { SeqId: seq, ItemId: 'e' + seq, InvocationId: run, EventType: type,
          Event: { SessionId: 's', InvocationId: run, EventId: 'e' + seq, SeqId: seq, EventType: type,
            Content: { parts: [{ text }] }, Metadata: offset === 2 ? { response_id: run } : {} } };
      };
      return { HistoryView: view, HistoryEpoch: 'epoch', SnapshotSeqId: 32, CursorSource: 'runtime',
        LatestSeqId: 32, Messages: [], HasMore: turn > 1, NextCursor: null,
        NextItemCursor: turn > 1 ? 'before-' + turn : null,
        Items: [item(1, 'user_message', 'question-' + turn), item(2, 'assistant_message', 'answer-' + turn)] };
    };
    const read = vi.fn().mockResolvedValueOnce(page(3)).mockResolvedValueOnce(page(2)).mockResolvedValueOnce(page(1));
    const getResponseFeedback = vi.fn().mockResolvedValueOnce({ Feedback: { Rating: 'up' } })
      .mockResolvedValueOnce({ Feedback: { Rating: 'down' } }).mockResolvedValueOnce({ Feedback: null });
    const actions = mount({ listSessionMessages: read, getResponseFeedback });
    await actions.loadSession('s');
    const replies = () => useMessageStore.getState().messages.filter(row => row.role === 'model')
      .map(row => [row.content, row.feedback?.rating]);
    await vi.waitFor(() => expect(replies()).toEqual([['answer-3', 'up']]));
    await actions.loadOlderSessionMessages('s');
    expect(getResponseFeedback.mock.calls.map(([payload]) => payload.ResponseId)).toEqual(['run-3', 'run-2']);
    await vi.waitFor(() => expect(replies()).toEqual([['answer-2', 'down'], ['answer-3', 'up']]));
    await actions.loadOlderSessionMessages('s');
    expect(getResponseFeedback.mock.calls.map(([payload]) => payload.ResponseId)).toEqual(['run-3', 'run-2', 'run-1']);
    expect(replies()).toEqual([['answer-1', undefined], ['answer-2', 'down'], ['answer-3', 'up']]);
  });

  it('preserves a newer vote when feedback for a legacy Messages page arrives late', async () => {
    let resolve!: (value: unknown) => void;
    const getResponseFeedback = vi.fn().mockImplementation(() => new Promise(done => { resolve = done; }));
    const read = vi.fn().mockResolvedValueOnce({ Messages: first.Messages, HasMore: true, NextCursor: 8 })
      .mockResolvedValueOnce({ Messages: [{ MessageId: 'prior', Role: 'assistant', ResponseId: 'earlier',
        Content: { text: 'Earlier history' }, SeqId: 2 }], HasMore: false, NextCursor: null });
    const actions = mount({ listSessionMessages: read, listSessionEvents: vi.fn().mockResolvedValue(events),
      getResponseFeedback });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(getResponseFeedback).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      AgentId: 'agent-a', SessionId: 's', ResponseId: 'earlier',
    }));
    useMessageStore.getState().patchMessages(rows => rows.map(row => row.responseId === 'earlier'
      ? { ...row, feedback: { rating: 'up' } } : row));
    resolve({ Feedback: { Rating: 'down' } });
    await new Promise(done => setTimeout(done, 0));
    expect(useMessageStore.getState().messages.find(row => row.responseId === 'earlier')?.feedback?.rating).toBe('up');
  });

  it('discards a stale feedback read after reopening the same session', async () => {
    let resolve!: (value: unknown) => void;
    const getResponseFeedback = vi.fn().mockImplementationOnce(() => new Promise(done => { resolve = done; }))
      .mockResolvedValueOnce({ Feedback: null });
    const read = vi.fn().mockResolvedValue({ Messages: [{ ...first.Messages[0], ResponseId: 'same' }],
      HasMore: false, NextCursor: null });
    const actions = mount({ listSessionMessages: read, listSessionEvents: vi.fn().mockResolvedValue(events),
      getResponseFeedback });
    await actions.loadSession('s');
    await actions.loadSession('s');
    expect(getResponseFeedback).toHaveBeenCalledTimes(2);
    resolve({ Feedback: { Rating: 'up' } });
    await new Promise(done => setTimeout(done, 0));
    expect(useMessageStore.getState().messages[0].feedback).toBeUndefined();
  });

  it('reassembles repeated legacy text deltas across an opaque page boundary and replaces them with the final snapshot on refresh', async () => {
    const delta = (seq: number, type = 'assistant_stream_delta', text = '哈') => ({
      ItemId: 'e' + seq, SeqId: seq, EventType: type, InvocationId: 'r',
      Event: { SeqId: seq, EventId: 'e' + seq, SessionId: 's', InvocationId: 'r', EventType: type, Content: { text } },
    });
    const page = { HistoryView: 'items-v1', HistoryEpoch: 'epoch', SnapshotSeqId: 3,
      CursorSource: 'runtime', NextCursor: null, Messages: [], LatestSeqId: 3, HasMore: true,
      Items: [delta(3)], NextItemCursor: 'older/3' };
    const read = vi.fn().mockResolvedValueOnce(page).mockRejectedValueOnce(new ApiError(503, 'retry'))
      .mockResolvedValueOnce({ ...page, HasMore: false, NextItemCursor: null, Items: [delta(1), delta(2)] })
      .mockResolvedValueOnce({ ...page, HasMore: false, NextItemCursor: null, SnapshotSeqId: 4,
        Items: [delta(1), delta(2), delta(3), delta(4, 'assistant_message', '哈哈哈！')] });
    const listSessionEvents = vi.fn();
    const actions = mount({ listSessionMessages: read, listSessionEvents });
    await actions.loadSession('s');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['哈']);
    await actions.loadOlderSessionMessages('s');
    expect(useSessionStore.getState().messageHistory.s.nextItemCursor).toBe('older/3');
    await actions.loadOlderSessionMessages('s');
    expect(read.mock.calls[2][1]).toMatchObject({ historyView: 'items-v1', itemCursor: 'older/3', snapshotSeqId: 3 });
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['哈哈哈']);
    expect(useSessionStore.getState().messageHistory.s.hasMore).toBe(false);
    await actions.loadSession('s');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['哈哈哈！']);
    expect(listSessionEvents).toHaveBeenCalledTimes(1);
    expect(listSessionEvents).toHaveBeenCalledWith('s', expect.objectContaining({
      beforeSeqId: 3, eventTypes: ['user_message'], limit: 1, snapshotSeqId: 3,
    }));
  });

  it('prefetches through fragments with one pinned cursor chain and commits it once on demand', async () => {
    const item = (seq: number, type: string, text: string) => ({
      ItemId: 'item-' + seq, SeqId: seq, EventType: type, InvocationId: 'run',
      Event: { SeqId: seq, EventId: 'event-' + seq, SessionId: 's', InvocationId: 'run',
        EventType: type, Content: { text, parts: [{ text }] } },
    });
    const result = (items: ReturnType<typeof item>[], cursor: string | null) => ({
      HistoryView: 'items-v1', HistoryEpoch: 'epoch', SnapshotSeqId: 3, CursorSource: 'runtime',
      LatestSeqId: 3, NextCursor: null, Messages: [], Items: items, HasMore: Boolean(cursor),
      NextItemCursor: cursor,
    });
    const read = vi.fn()
      .mockResolvedValueOnce(result([item(3, 'assistant_stream_delta', 'world')], 'before-3'))
      .mockResolvedValueOnce(result([item(2, 'assistant_stream_delta', 'hello ')], 'before-2'))
      .mockResolvedValueOnce(result([item(1, 'user_message', 'question')], null));
    const actions = mount({ listSessionMessages: read });
    await actions.loadSession('s');
    actions.prefetchOlderSessionMessages('s');
    actions.prefetchOlderSessionMessages('s');
    await vi.waitFor(() => expect(read).toHaveBeenCalledTimes(3));
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({
      nextItemCursor: 'before-3', isLoadingOlder: false,
    });
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['world']);
    await actions.loadOlderSessionMessages('s');
    expect(read.mock.calls.slice(1).map(([, options]) => [options.itemCursor, options.historyEpoch, options.snapshotSeqId]))
      .toEqual([['before-3', 'epoch', 3], ['before-2', 'epoch', 3]]);
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['question', 'hello world']);
    expect(useSessionStore.getState().messageHistory.s.hasMore).toBe(false);
  });

  it('bridges an older giant invocation into a pinned Messages chain without replacing the rendered suffix', async () => {
    const pin = { CursorSource: 'runtime', HistoryEpoch: 'epoch', SnapshotSeqId: 100 };
    const legacy = { ...first, ...pin, DataSource: 'runtime', NextCursor: 9 };
    const page = (seq: number, cursor: string | null) => ({ ...pin, HistoryView: 'items-v1',
      LatestSeqId: seq, Messages: [], HasMore: Boolean(cursor), NextItemCursor: cursor, NextCursor: null,
      Items: [{ ItemId: 'source-' + seq, SeqId: seq, EventType: 'user_message',
        Event: { SeqId: seq, SessionId: 's', EventId: 'source-' + seq, EventType: 'user_message',
          Content: { parts: [{ text: 'entry-' + seq }] } } }] });
    const read = vi.fn().mockResolvedValueOnce(legacy).mockResolvedValueOnce(page(8, 'before-8'))
      .mockRejectedValueOnce(new ApiError(504, 'timeout')).mockResolvedValueOnce(page(1, null));
    const detail = vi.fn().mockResolvedValueOnce({ ...pin, Total: 60, Events: [{ SeqId: 9, EventType: 'progress' }] })
      .mockResolvedValueOnce({ ...pin, Total: 60, Events: [] });
    const actions = mount({ listSessionMessages: read, listSessionEvents: detail });
    const contents = () => useMessageStore.getState().messages.map(m => m.content);
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(read.mock.calls[1][1]).toMatchObject({ beforeSeqId: 9, historyView: 'items-v1', historyEpoch: 'epoch' });
    expect(contents()).toEqual(['entry-8', 'Old history']);
    await actions.loadOlderSessionMessages('s');
    expect(contents()).toEqual(['entry-8', 'Old history']);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({ retryOlderPage: true, nextItemCursor: 'before-8' });
    await actions.loadOlderSessionMessages('s');
    expect(read.mock.calls[3][1]).toMatchObject({ itemCursor: 'before-8', historyEpoch: 'epoch' });
    expect(contents()).toEqual(['entry-1', 'entry-8', 'Old history']);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({ retryOlderPage: false, hasMore: false });
    expect(detail).toHaveBeenCalledTimes(2);
  });

  it('paints a deferred item before fetching its unicode body and validates every chunk', async () => {
    const page = { HistoryView: 'items-v1', HistoryEpoch: 'epoch', CursorSource: 'runtime', SnapshotSeqId: 2,
      NextCursor: null, NextItemCursor: null, Messages: [], LatestSeqId: 2, HasMore: false };
    const event = { SessionId: 's', SeqId: 2, EventType: 'assistant_message', EventId: 'id' };
    const read = vi.fn().mockResolvedValueOnce({ ...page, Items: [
      { SeqId: 2, ItemId: 'id', EventType: event.EventType, ContentRef: { SeqId: 2 }, Event: event }] })
      .mockResolvedValueOnce({ ...page, ContentSeqId: 2, ContentChunk: '[{"text":"第一段', NextContentOffset: 12 })
      .mockResolvedValueOnce({ ...page, ContentSeqId: 2, ContentChunk: '🙂第二段"},{}]', NextContentOffset: null });
    const actions = mount({ listSessionMessages: read });
    await actions.loadSession('s');
    expect(read).toHaveBeenCalledTimes(1);
    await expect(useMessageStore.getState().messages[0].readHistoryContent!(new AbortController().signal))
      .resolves.toBe('第一段🙂第二段');
    expect(read.mock.calls.slice(1).map(([, options]) => options.contentOffset)).toEqual([0, 12]);
  });

  it('keeps the original user input and reply when refreshing history fails', async () => {
    const input = { MessageId: 'original-user', Role: 'user' as const,
      Content: { text: 'Original user question' }, SeqId: 8, InvocationId: 'turn-1' };
    const page = { ...first, HasMore: false, NextCursor: null,
      Messages: [input, { ...first.Messages[0], InvocationId: 'turn-1' }] };
    const read = vi.fn().mockResolvedValueOnce(page).mockRejectedValue(new ApiError(504, 'unavailable'));
    const actions = mount({ listSessionMessages: read, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    const original = structuredClone(useMessageStore.getState().messages);
    await actions.loadSession('s');
    expect(useMessageStore.getState().messages).toEqual(original);
    expect(original.filter(message => message.role === 'user').map(message => message.content))
      .toEqual(['Original user question']);
    expect(useSessionStore.getState().messageHistory.s.error).toBeTruthy();
  });

  it('loads bounded event detail pages through the exact total while retaining readable text', async () => {
    const page = { ...first, CursorSource: 'runtime', DataSource: 'runtime',
      HistoryEpoch: 'durable', SnapshotSeqId: 150, HasMore: false, NextCursor: null };
    const listSessionEvents = vi.fn(async (_session: string, options?: { offset?: number; limit?: number }) => {
      const offset = options?.offset || 0;
      const count = Math.min(options?.limit || 0, 150 - offset);
      return { Events: Array.from({ length: count }, (_, index) => ({
        EventId: `debug-${offset + index}`, SessionId: 's', EventType: 'diagnostic',
        SeqId: 150 - offset - index, Content: {},
      })), Total: 150, CursorSource: 'runtime', HistoryEpoch: 'durable', SnapshotSeqId: 150 };
    });
    const actions = mount({ listSessionMessages: vi.fn().mockResolvedValue(page), listSessionEvents });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    await actions.loadOlderSessionMessages('s');
    expect(listSessionEvents.mock.calls.map(([, options]) => options)).toEqual([
      expect.objectContaining({ offset: 0, limit: 64 }),
      expect.objectContaining({ offset: 64, limit: 64, historyEpoch: 'durable', snapshotSeqId: 150 }),
      expect.objectContaining({ offset: 128, limit: 64, historyEpoch: 'durable', snapshotSeqId: 150 }),
    ]);
    expect(useSessionStore.getState().messageHistory.s.hasMore).toBe(false);
    expect(useMessageStore.getState().messages.map(message => message.content)).toEqual(['Old history']);
  });

  it.each([429, 502, 503, 504])('keeps a successful message page on detail error %i and retries only the unchanged detail offset', async (code) => {
    const detail = { Events: [{ EventId: 'd1', SessionId: 's', EventType: 'diagnostic', SeqId: 12, Content: {} }],
      Total: 2, CursorSource: 'control', HistoryEpoch: 'epoch-1', SnapshotSeqId: 0 };
    const listSessionEvents = vi.fn().mockResolvedValueOnce(detail)
      .mockRejectedValueOnce(new ApiError(code, 'unavailable'))
      .mockResolvedValueOnce({ ...detail, Events: [{ ...detail.Events[0], EventId: 'd0', SeqId: 1 }] });
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first,
      Messages: [{ MessageId: 'older', Role: 'assistant', Content: { text: 'Older body' }, SeqId: 2 }],
      HasMore: false, NextCursor: null });
    const actions = mount({ listSessionMessages, listSessionEvents });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['Older body', 'Old history']);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({ nextCursor: null, hasMore: true,
      error: expect.stringContaining('部分事件详情') });
    expect(actions.historySearchSnapshot().error).toBeTruthy();
    await actions.loadOlderSessionMessages('s');
    expect(listSessionMessages).toHaveBeenCalledTimes(2);
    expect(listSessionEvents.mock.calls.slice(1).map(([, options]) => options.offset)).toEqual([1, 1]);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({ hasMore: false, error: undefined });
    expect(actions.historySearchSnapshot().error).toBeUndefined();
  });

  it.each([401, 403, 404, 409])('does not apply a message page when detail authorization/source fails with %i', async (code) => {
    const listSessionEvents = vi.fn().mockResolvedValueOnce({ Events: [{ EventId: 'd', EventType: 'diagnostic', Content: {} }],
      Total: 2, CursorSource: 'control', HistoryEpoch: 'epoch-1', SnapshotSeqId: 0 })
      .mockRejectedValueOnce(new ApiError(code, 'denied'));
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({ ...first,
      Messages: [{ MessageId: 'denied', Role: 'assistant', Content: { text: 'Must not merge' }, SeqId: 1 }] });
    const actions = mount({ listSessionMessages, listSessionEvents });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['Old history']);
    expect(useSessionStore.getState().messageHistory.s.nextCursor).toBe(8);
  });

  it('reloads once for a detail epoch conflict before applying the successful message page', async () => {
    const detail = { Events: [{ EventId: 'd', EventType: 'diagnostic', Content: {} }],
      Total: 2, CursorSource: 'control', HistoryEpoch: 'epoch-1', SnapshotSeqId: 0 };
    const listSessionEvents = vi.fn().mockResolvedValueOnce(detail)
      .mockRejectedValueOnce(reloadRequired()).mockResolvedValueOnce(events);
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first)
      .mockResolvedValueOnce({ ...first, Messages: [{ ...first.Messages[0], MessageId: 'stale',
        Content: { text: 'Stale page' } }] })
      .mockResolvedValueOnce({ ...first, HasMore: false, NextCursor: null,
        Messages: [{ ...first.Messages[0], MessageId: 'fresh', Content: { text: 'Fresh page' } }] });
    const actions = mount({ listSessionMessages, listSessionEvents });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(listSessionMessages).toHaveBeenCalledTimes(3);
    expect(listSessionMessages.mock.calls[2][1]).not.toHaveProperty('beforeSeqId');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['Fresh page']);
  });

  it('ignores delayed detail failures and successful pages after switching sessions', async () => {
    let fail!: (error: Error) => void;
    const listSessionEvents = vi.fn().mockResolvedValueOnce({ Events: [{ EventId: 'd', Content: {} }],
      Total: 2, CursorSource: 'control', HistoryEpoch: 'epoch-1', SnapshotSeqId: 0 })
      .mockImplementationOnce(() => new Promise((_, reject) => { fail = reject; }));
    const actions = mount({ listSessionMessages: vi.fn().mockResolvedValue(first), listSessionEvents });
    await actions.loadSession('s');
    const pending = actions.loadOlderSessionMessages('s');
    actions.startNewConversation();
    fail(new ApiError(504, 'late timeout'));
    await pending;
    expect(useMessageStore.getState().messages).toEqual([]);
    expect(actions.historySearchSnapshot().error).toBeUndefined();
  });

  it('records a cold history failure visibly without pretending the session is empty', async () => {
    const read = vi.fn().mockRejectedValue(new ApiError(504, 'timeout'));
    await mount({ listSessionMessages: read }).loadSession('s');
    expect(read).toHaveBeenCalledOnce();
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({
      isLoadingInitial: false, preparing: false, error: expect.stringContaining('读取失败'),
    });
  });

  it('carries source, epoch and zero snapshot through an empty visible continuation page', async () => {
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce({
      Messages: [], LatestSeqId: 12, HasMore: true, NextCursor: 4,
      CursorSource: 'control', HistoryEpoch: 'epoch-1',
    });
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(listSessionMessages).toHaveBeenNthCalledWith(2, 's', expect.objectContaining({
      beforeSeqId: 8, cursorSource: 'control', historyEpoch: 'epoch-1', snapshotSeqId: 0,
    }));
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({
      nextCursor: 4, hasMore: true, snapshotSeqId: 0, persistenceDegraded: true,
    });
    expect(useMessageStore.getState().messages.map(item => item.content)).toContain('Old history');
  });

  it('does not merge runtime events into a control-source message history', async () => {
    const listSessionEvents = vi.fn().mockResolvedValue({ Events: [], Total: 4,
      CursorSource: 'runtime', HistoryEpoch: 'runtime-epoch', SnapshotSeqId: 0 });
    const actions = mount({ listSessionMessages: vi.fn().mockResolvedValue({
      ...first, HasMore: false, NextCursor: null,
    }), listSessionEvents });
    await actions.loadSession('s');
    expect(useSessionStore.getState().messageHistory.s.hasMore).toBe(false);
    await actions.loadOlderSessionMessages('s');
    expect(listSessionEvents).toHaveBeenCalledTimes(1);
    expect(useMessageStore.getState().messages.map(item => item.content)).toEqual(['Old history']);
  });

  it('reloads the first page once after 409 and replaces the old transcript only on success', async () => {
    const replacement = { ...first, Messages: [{ MessageId: 'new', Role: 'assistant' as const,
      Content: { text: 'New history' }, SeqId: 2 }], NextCursor: null, HasMore: false,
      CursorSource: 'runtime', HistoryEpoch: 'epoch-2', SnapshotSeqId: 2, PersistenceDegraded: false };
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(reloadRequired())
      .mockResolvedValueOnce(replacement);
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(listSessionMessages).toHaveBeenCalledTimes(3);
    expect(listSessionMessages.mock.calls[2][1]).not.toHaveProperty('beforeSeqId');
    expect(listSessionMessages.mock.calls[2][1]).not.toHaveProperty('snapshotSeqId');
    expect(useMessageStore.getState().messages.map(item => item.content)).toEqual(['New history']);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({
      cursorSource: 'runtime', historyEpoch: 'epoch-2', snapshotSeqId: 2, persistenceDegraded: false,
    });
  });

  it('keeps the visible old transcript and clears the stale cursor if the one reload fails', async () => {
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(reloadRequired())
      .mockRejectedValueOnce(reloadRequired());
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(listSessionMessages).toHaveBeenCalledTimes(3);
    expect(useMessageStore.getState().messages.map(item => item.content)).toEqual(['Old history']);
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({
      nextCursor: null, hasMore: false, error: expect.stringContaining('原有消息已保留'),
    });
    expect(useSessionStore.getState().messageHistory.s.cursorSource).toBeUndefined();
    expect(useSessionStore.getState().messageHistory.s.snapshotSeqId).toBeUndefined();
  });

  it('does not commit a reload response that resolves after its caller aborts', async () => {
    let finish!: (value: typeof first) => void;
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(reloadRequired())
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    const controller = new AbortController();
    const pending = actions.loadOlderSessionMessages('s', controller.signal);
    await vi.waitFor(() => expect(listSessionMessages).toHaveBeenCalledTimes(3));
    controller.abort();
    finish({ ...first, Messages: [{ MessageId: 'late', Role: 'assistant',
      Content: { text: 'Late replacement' }, SeqId: 2 }] });
    await pending;
    expect(useMessageStore.getState().messages.map(item => item.content)).toEqual(['Old history']);
    expect(useSessionStore.getState().messageHistory.s.nextCursor).toBeNull();
  });

  it('does not retry a projection-budget failure with the same parameters', async () => {
    const listSessionMessages = vi.fn().mockRejectedValue(new ApiError(422, 'budget', {
      Code: 422, ReasonCode: 'HISTORY_PROJECTION_BUDGET_EXCEEDED', Data: null,
    }));
    const actions = mount({ listSessionMessages });
    await actions.loadSession('s');
    expect(listSessionMessages).toHaveBeenCalledTimes(1);
  });

  it('ignores an older page resolved after the selected session changes', async () => {
    let finish!: (value: typeof first) => void;
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    const pending = actions.loadOlderSessionMessages('s');
    actions.startNewConversation();
    finish({ ...first, Messages: [{ MessageId: 'stale', Role: 'assistant', Content: { text: 'Stale' }, SeqId: 1 }] });
    await pending;
    expect(useSessionStore.getState().currentSessionId).toBeNull();
    expect(useMessageStore.getState().messages).toEqual([]);
  });
  it('keeps streaming updates and a new turn when a delayed older page arrives', async () => {
    let finish!: (value: typeof first) => void;
    const latest = { ...first, Messages: [
      { MessageId: 'q2', Role: 'user' as const, Content: { text: 'Q2' }, SeqId: 8, InvocationId: 'r2', Timestamp: 10 },
      { MessageId: 'a2', Role: 'assistant' as const, Content: { text: 'partial' }, SeqId: 9, InvocationId: 'r2', Timestamp: 1 },
    ] };
    const api = { listSessionMessages: vi.fn().mockResolvedValueOnce(latest)
      .mockImplementationOnce(() => new Promise(resolve => { finish = resolve; })),
      listSessionEvents: vi.fn().mockResolvedValue(events) };
    const actions = mount(api);
    await actions.loadSession('s');
    // A live update before the page request is also newer than the fixed history snapshot.
    useMessageStore.getState().patchMessages(rows => rows.map(row => row.id === 'a2'
      ? { ...row, content: 'stream before request' } : row));
    const pending = actions.loadOlderSessionMessages('s');
    actions.adoptCreatedSession('s', true);
    expect(useSessionStore.getState().messageHistory.s.nextCursor).toBe(8);
    useMessageStore.getState().patchMessages(rows => [...rows.map(row => row.id === 'a2'
      ? { ...row, content: 'complete live answer' } : row),
      { id: 'q3', role: 'user', content: 'Q3', timestamp: 0, invocationId: 'r3' }]);
    finish({ ...first, HasMore: false, NextCursor: null, Messages: [
      { MessageId: 'q1', Role: 'user', Content: { text: 'Q1' }, SeqId: 1, Timestamp: 200 },
      { MessageId: 'a1', Role: 'assistant', Content: { text: 'A1' }, SeqId: 2, Timestamp: 300 },
    ] } as typeof first);
    await pending;
    expect(useMessageStore.getState().messages.map(row => row.content))
      .toEqual(['Q1', 'A1', 'Q2', 'complete live answer', 'Q3']);
  });

  it('keeps a live message arriving during the initial event-page read', async () => {
    let finish!: (value: typeof events) => void;
    const api = { listSessionMessages: vi.fn().mockResolvedValue(first),
      listSessionEvents: vi.fn().mockImplementation(() => new Promise(resolve => { finish = resolve; })) };
    const actions = mount(api);
    const pending = actions.loadSession('s');
    await vi.waitFor(() => expect(api.listSessionEvents).toHaveBeenCalled());
    useMessageStore.getState().patchMessages(rows => [...rows,
      { id: 'live', role: 'model', content: 'new live output', timestamp: 0, invocationId: 'live-run' }]);
    finish(events); await pending;
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['Old history', 'new live output']);
  });

  it('lets a fresh session read replace a previously streamed stale snapshot', async () => {
    const fresh = { ...first, Messages: [{ ...first.Messages[0], Content: { text: 'durable final answer' } }] };
    const actions = mount({ listSessionMessages: vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(fresh),
      listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    useMessageStore.getState().patchMessages(rows => rows.map(row => ({ ...row, content: 'old stream prefix' })));
    await actions.loadSession('s');
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['durable final answer']);
  });

});

describe('preparing older history', () => {
  beforeEach(() => {
    useBootstrapStore.getState().setAgentId('agent-a');
    useSessionStore.getState().clearSessionMessageHistory();
    useSessionStore.getState().setCurrentSessionId('s');
    useMessageStore.getState().setMessages([]);
  });
  it('retains the current transcript and records pagination failure for retry', async () => {
    const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockRejectedValueOnce(new ApiError(504, 'timeout'));
    const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
    await actions.loadSession('s');
    await actions.loadOlderSessionMessages('s');
    expect(useSessionStore.getState().messageHistory.s).toMatchObject({error: 'timeout', nextCursor: 8, preparing: false});
    expect(useMessageStore.getState().messages.map(x => x.content)).toEqual(['Old history']);
    expect(listSessionMessages).toHaveBeenCalledTimes(2);
  });
  it('cancels pending preparation when another session is selected', async () => {
    vi.useFakeTimers();
    try {
      const listSessionMessages = vi.fn().mockResolvedValueOnce(first).mockRejectedValue(new ApiError(503, 'preparing', {
        ReasonCode: 'HISTORY_PREPARING', Code: 503,
      }));
      const actions = mount({ listSessionMessages, listSessionEvents: vi.fn().mockResolvedValue(events) });
      await actions.loadSession('s');
      const pending = actions.loadOlderSessionMessages('s');
      await vi.advanceTimersByTimeAsync(0);
      expect(useSessionStore.getState().messageHistory.s.preparing).toBe(true);
      actions.startNewConversation();
      await vi.advanceTimersByTimeAsync(2000);
      await pending;
      expect(listSessionMessages).toHaveBeenCalledTimes(2);
      expect(useMessageStore.getState().messages).toEqual([]);
    } finally { vi.useRealTimers(); }
  });
});

it('restores two same-name tool results, a resolved legacy approval, and an accepted user input exactly once', async () => {
  const make = (seq: number, type: string, metadata = {}, content = {}) => ({
    ItemId: 'e-' + seq, SeqId: seq, EventType: type, InvocationId: 'r',
    Event: { SeqId: seq, EventId: 'e-' + seq, EventType: type, InvocationId: 'r', SessionId: 's',
      Content: content, Metadata: metadata },
  });
  const page = { HistoryView: 'items-v1', SnapshotSeqId: 9, HistoryEpoch: 'epoch', CursorSource: 'runtime',
    NextCursor: null, Messages: [], LatestSeqId: 9 };
  const read = vi.fn().mockResolvedValueOnce({ ...page, HasMore: true, NextItemCursor: 'older', Items: [
    make(6, 'tool_result', { call_id: 'b', tool_name: 'search', tool_output: 'result-b' }),
    make(7, 'approval_response', { resume_input: { approval_request_id: 'approval', approve: true } }),
    make(8, 'tool_result', { call_id: 'a', tool_name: 'search', tool_output: 'result-a' }),
    make(9, 'assistant_message', {}, { text: 'answer' }),
  ] }).mockResolvedValueOnce({ ...page, HasMore: false, NextItemCursor: null, Items: [
    { ...make(1, 'control.accepted'), InboxInput: { CommandId: 'cmd', Text: 'question' } },
    { ...make(2, 'user_message', {}, { text: 'question' }), InputCommandId: 'cmd' },
    make(3, 'approval_request', { interrupt_info: { id: 'approval', tool_name: 'publish' } }),
    make(4, 'tool_call', { call_id: 'a', tool_name: 'search', tool_args: 'args-a' }),
    make(5, 'tool_call', { call_id: 'b', tool_name: 'search', tool_args: 'args-b' }),
  ] });
  const actions = mount({ listSessionMessages: read });
  await actions.loadSession('s');
  await actions.loadOlderSessionMessages('s');
  const transcript = useMessageStore.getState().messages;
  expect(transcript.filter(row => row.role === 'user').map(row => row.content)).toEqual(['question']);
  expect(transcript.filter(row => row.content === 'answer')).toHaveLength(1);
  const tools = transcript.flatMap(row => Object.values(row.tools || {}));
  expect(tools.filter(row => row.name === 'search')).toHaveLength(2);
  expect(tools).toEqual(expect.arrayContaining(['a', 'b'].map(id => expect.objectContaining({
    name: 'search', callId: id, args: 'args-' + id, output: 'result-' + id, status: 'completed',
  }))));
  expect(tools).toContainEqual(expect.objectContaining({ approvalRequestId: 'approval', approvalStatus: 'approved' }));
});

it('keeps both warm turns when a newer item window cuts through the first reply and then the second', async () => {
  const item = (seq: number, run: string, type: string, text: string) => ({
    ItemId: 'e' + seq, SeqId: seq, InvocationId: run, EventType: type,
    Event: { EventId: 'e' + seq, SeqId: seq, InvocationId: run, SessionId: 's', EventType: type,
      Content: { parts: [{ text }] } },
  });
  const rows = [item(1, 'r1', 'user_message', '再说一次'), item(2, 'r1', 'assistant_message', '第一次'),
    item(3, 'r2', 'user_message', '再说一次'), item(4, 'r2', 'assistant_stream_delta', '开头'),
    item(5, 'r2', 'assistant_stream_delta', '中段'), item(6, 'r2', 'assistant_message', '开头中段结尾')];
  const page = (start: number, end: number, epoch = 'epoch') => ({ HistoryView: 'items-v1',
    HistoryEpoch: epoch, SnapshotSeqId: end, CursorSource: 'runtime', NextCursor: null, LatestSeqId: end,
    HasMore: start > 1, NextItemCursor: start > 1 ? 'before-' + start : null, Items: rows.slice(start - 1, end), Messages: [] });
  const empty = { ...page(1, 0), Items: [] };
  const read = vi.fn().mockResolvedValueOnce(page(1, 4)).mockResolvedValueOnce(empty)
    .mockResolvedValueOnce(page(2, 5)).mockResolvedValueOnce(empty).mockResolvedValueOnce(page(5, 6))
    .mockResolvedValueOnce({ ...page(1, 4), SnapshotSeqId: 6 }).mockResolvedValueOnce(empty)
    .mockResolvedValueOnce(page(5, 6)).mockResolvedValueOnce(empty).mockResolvedValueOnce(page(5, 6, 'new-epoch'));
  const actions = mount({ listSessionMessages: read });
  const transcript = () => useMessageStore.getState().messages.map(row => row.content);
  await actions.loadSession('s');
  for (const answer of ['开头中段', '开头中段结尾']) {
    await actions.loadSession('other');
    await actions.loadSession('s');
    expect(transcript()).toEqual(['再说一次', '第一次', '再说一次', answer]);
  }
  await actions.loadOlderSessionMessages('s');
  expect(transcript()).toEqual(['再说一次', '第一次', '再说一次', '开头中段结尾']);
  await actions.loadSession('other');
  await actions.loadSession('s');
  expect(transcript()).toEqual(['再说一次', '第一次', '再说一次', '开头中段结尾']);
  expect(useSessionStore.getState().messageHistory.s.hasMore).toBe(false);
  await actions.loadSession('other');
  await actions.loadSession('s');
  expect(transcript()).toEqual(['开头中段结尾']);
});

it('keeps a locally completed turn when the very first read after sending begins inside the following run', async () => {
  const page = { HistoryView: 'items-v1', CursorSource: 'runtime', HistoryEpoch: 'e', NextCursor: null, Messages: [] };
  const empty = { ...page, SnapshotSeqId: 0, LatestSeqId: 0, HasMore: false, NextItemCursor: null, Items: [] };
  const event = { SessionId: 's', SeqId: 108, InvocationId: 'b', EventId: 'b-final', EventType: 'assistant_message',
    Content: { parts: [{ text: '第二轮回复' }] } };
  const tail = { ...page, SnapshotSeqId: 108, LatestSeqId: 108, HasMore: true, NextItemCursor: 'before-108',
    Items: [{ SeqId: 108, InvocationId: 'b', EventType: event.EventType, ItemId: event.EventId, Event: event }] };
  const read = vi.fn().mockResolvedValueOnce(empty).mockResolvedValueOnce(empty).mockResolvedValueOnce(tail);
  const actions = mount({ listSessionMessages: read, listSessionEvents: vi.fn().mockResolvedValue({ Events: [] }) });
  await actions.loadSession('s');
  useMessageStore.getState().setMessages([
    { id: 'local-a', role: 'user', content: '继续', invocationId: 'a', eventType: 'optimistic_user_message' },
    { id: 'wire-a', role: 'model', content: '第一轮回复', invocationId: 'a' },
    { id: 'local-b', role: 'user', content: '继续', invocationId: 'b', eventType: 'optimistic_user_message' },
    { id: 'wire-b', role: 'model', content: '第', invocationId: 'b' },
  ].map(row => ({ ...row, timestamp: 1 })) as import('../components/chat/types.js').Message[]);
  await actions.loadSession('other');
  await actions.loadSession('s');
  expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['继续', '第一轮回复', '继续', '第二轮回复']);
});

it.each(['different epoch', 'different snapshot', 'different run', 'different session', 'late navigation'])(
  'ignores an unrelated boundary question on %s', async mismatch => {
    const event = { SeqId: 108, SessionId: 's', EventId: 'answer', InvocationId: 'turn',
      EventType: 'assistant_message', Content: { parts: [{ text: 'answer' }] } };
    const scope = { HistoryEpoch: 'epoch', SnapshotSeqId: 108, CursorSource: 'runtime' };
    const tail = { ...scope, HistoryView: 'items-v1', LatestSeqId: 108, Messages: [], NextCursor: null,
      Items: [{ ItemId: event.EventId, InvocationId: event.InvocationId, SeqId: event.SeqId, EventType: event.EventType, Event: event }],
      HasMore: true, NextItemCursor: 'older' };
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const lookup = vi.fn(async () => {
      await gate;
      return { ...scope, HistoryEpoch: mismatch === 'different epoch' ? 'other' : scope.HistoryEpoch,
        SnapshotSeqId: mismatch === 'different snapshot' ? 107 : 108, Events: [{ ...event, EventType: 'user_message',
          SeqId: 2, EventId: 'question', Content: { parts: [{ text: 'unrelated question' }] },
          InvocationId: mismatch === 'different run' ? 'other' : 'turn', SessionId: mismatch === 'different session' ? 'other' : 's' }] };
    });
    const actions = mount({ listSessionMessages: vi.fn().mockResolvedValueOnce(tail)
      .mockResolvedValueOnce({ ...tail, Items: [], NextItemCursor: null, HasMore: false }), listSessionEvents: lookup });
    await actions.loadSession('s');
    expect(lookup).toHaveBeenCalledTimes(1);
    if (mismatch === 'late navigation') await actions.loadSession('other');
    release();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(useMessageStore.getState().messages.filter(row => row.role === 'user')).toHaveLength(0);
  });

it('continues the original Offset window after hydrating overlapping A2A events by sequence', async () => {
  useBootstrapStore.setState({ agentId: 'agent-a', capabilities: {
    KernelSessionEventsByCommand: true, RunLifecycle: { Enabled: false },
  } as UiCapabilities });
  const source = { CursorSource: 'runtime', HistoryEpoch: 'epoch', SnapshotSeqId: 6 };
  const event = (seq: number) => ({ EventId: 'e' + seq, SessionId: 's', SeqId: seq,
    InvocationId: 'target', EventType: seq === 3 ? 'run.started' : 'item.updated' });
  const listSessionEvents = vi.fn()
    .mockResolvedValueOnce({ ...source, Events: [event(6), event(5), event(3)], Total: 6, HasMore: true })
    .mockResolvedValueOnce({ ...source, Events: [event(6), event(5), event(4), event(3)], HasMore: false })
    .mockResolvedValueOnce({ ...source, Events: [event(4), event(2), event(1)], Total: 6, HasMore: false });
  const actions = mount({ listSessionEvents, listSessionMessages: vi.fn().mockResolvedValue({
    ...source, LatestSeqId: 6, HasMore: false, NextCursor: null,
    Messages: [{ MessageId: 'answer', Role: 'assistant', InvocationId: 'target', SeqId: 6,
      ToolEvents: [{ Name: 'call_a2a_agent', ToolCallId: 'call', Status: 'completed', Result: 1 }],
      Content: { text: 'Done' } }],
  }) });
  await actions.loadSession('s');
  expect(listSessionEvents).toHaveBeenNthCalledWith(2, 's', expect.objectContaining({
    beforeSeqId: 7, afterSeqId: 2, snapshotSeqId: 6,
  }));
  await actions.loadOlderSessionMessages('s');
  expect(listSessionEvents).toHaveBeenNthCalledWith(3, 's', expect.objectContaining({ offset: 3, snapshotSeqId: 6 }));
});
