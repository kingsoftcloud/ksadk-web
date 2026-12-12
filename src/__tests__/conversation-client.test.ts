import { describe, expect, it, vi } from 'vitest';

import {
  ConversationClientError,
  HttpConversationClient,
  buildConversationInput,
  decodeConversationInput,
  preflightConversationInput,
  type ConversationSurface,
} from '../public/conversation.js';

const SURFACE: ConversationSurface = {
  apiVersion: 'conversation.ksadk.io/v1',
  kind: 'ConversationSurface',
  surfaceId: 'surface-1',
  sessionId: 'session-1',
  providerRef: 'provider-1',
  inputs: [
    { name: 'text', mode: 'native' },
    { name: 'attachment.image', mode: 'translated' },
    { name: 'model.select', mode: 'native' },
  ],
  outputs: [{ name: 'streaming', mode: 'native' }],
};

function input() {
  return buildConversationInput({
    inputId: 'input-1',
    sessionId: 'session-1',
    idempotencyKey: 'turn-1',
    parts: [{ kind: 'text', text: 'hello' }],
    modelRef: 'model:example',
    extensions: {},
  });
}

function item(
  sourceEventId: string,
  text: string,
  overrides: Record<string, unknown> = {},
) {
  return {
    apiVersion: 'conversation.ksadk.io/v1',
    kindVersion: 1,
    itemId: 'answer-1',
    sourceEventIds: [sourceEventId],
    sessionId: 'session-1',
    runId: 'run-1',
    kind: 'assistant_text',
    operation: 'append',
    lifecycle: 'streaming',
    visibility: 'public',
    payloadSchemaRef: 'conversation.item.assistant_text/v1',
    payload: { text },
    nativeRef: {},
    ...overrides,
  };
}

function frame(id: number, type: string, conversationItem: unknown): string {
  return `id: ${id}\nevent: ${type}\ndata: ${JSON.stringify({ conversationItem })}\n\n`;
}

function stream(body: string, status = 200): Response {
  return new Response(body, {
    status,
    headers: { 'Content-Type': 'text/event-stream' },
  });
}

function terminalFrame(id: number, overrides: Record<string, unknown> = {}) {
  return frame(id, 'run.completed', item('stop-' + id, '', {
    itemId: 'run-end-' + id, kind: 'progress', operation: 'completed', lifecycle: 'completed',
    payloadSchemaRef: 'conversation.item.progress/v1', payload: { status: 'completed' }, ...overrides,
  }));
}

describe('ConversationInput/v1', () => {
  it('builds and decodes the frozen provider-neutral input fixture', () => {
    const built = buildConversationInput({
      inputId: 'input-example',
      sessionId: 'session-example',
      idempotencyKey: 'turn-example',
      parts: [
        { kind: 'text', text: 'describe this image' },
        {
          kind: 'attachment',
          attachmentRef: 'attachment://image-example',
          mediaType: 'image/png',
          name: 'example.png',
        },
      ],
      modelRef: 'model:example',
      reasoning: 'high',
      extensions: {
        'ksadk.approval': 'risk',
        'ksadk.collaboration': 'plan',
        'ksadk.goal': 'finish the task',
        'vendor.preview': true,
      },
    });

    expect(built).toMatchObject({
      apiVersion: 'conversation.ksadk.io/v1',
      kind: 'ConversationInput',
      parts: expect.any(Array),
    });
    expect(decodeConversationInput(built)).toEqual(built);
  });

  it('rejects unknown or provider-specific fields instead of forwarding them', () => {
    expect(decodeConversationInput({
      ...input(),
      apiKey: 'must-not-pass',
    })).toBeNull();
    expect(() => buildConversationInput({
      inputId: 'bad',
      sessionId: 'session-1',
      idempotencyKey: 'bad',
      parts: [{ kind: 'text', text: 'hello' }],
      extensions: { unnamespaced: true },
    })).toThrowError(expect.objectContaining({ code: 'conversation_contract_mismatch' }));
  });

  it('preflights session and every optional input against the active surface', () => {
    expect(preflightConversationInput(SURFACE, input())).toEqual(input());
    expect(() => preflightConversationInput(
      { ...SURFACE, inputs: [{ name: 'text', mode: 'native' }] },
      input(),
    )).toThrowError(expect.objectContaining({
      code: 'conversation_input_unsupported',
      capability: 'model.select',
    }));
    expect(() => preflightConversationInput(
      SURFACE,
      { ...input(), sessionId: 'other-session' },
    )).toThrowError(expect.objectContaining({ code: 'conversation_session_mismatch' }));
  });
});

describe('HttpConversationClient', () => {
  it('gets a typed surface without adding credential-bearing request options', async () => {
    const fetcher = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(init?.credentials).toBeUndefined();
      expect(init?.headers).toBeUndefined();
      return new Response(JSON.stringify({ buildId: 'build-1', surface: SURFACE }), {
        headers: { 'Content-Type': 'application/json' },
      });
    });
    const client = new HttpConversationClient({ fetch: fetcher });

    await expect(client.getSurface('agent-1', 'session-1')).resolves.toEqual({
      buildId: 'build-1',
      surface: SURFACE,
    });
  });

  it('rejects a foreign session in the surface response', async () => {
    const fetch = vi.fn(async () => Response.json({ buildId: 'b', surface: SURFACE }));
    const client = new HttpConversationClient({ fetch });
    await expect(client.getSurface('agent', 'other')).rejects.toMatchObject({
      code: 'conversation_session_mismatch',
    });
  });

  it.each([false, true])('refuses a different session before notifying observers (retry: %s)', async retry => {
    const foreign = frame(2, 'message.delta', item('foreign', 'private', {
      itemId: 'unrelated', sessionId: 'other',
    }));
    const fetch = vi.fn(async (url: string) => stream(retry && url.includes('conversation:stream')
      ? frame(1, 'message.delta', item('public', 'original')) : foreign + terminalFrame(3)));
    const client = new HttpConversationClient({ fetch, sleep: async () => {} });
    const onItem = vi.fn(), onUpdate = vi.fn();
    await expect(client.streamTurn({
      bootstrap: { buildId: 'b', surface: SURFACE }, input: input(), onItem, onUpdate,
    })).rejects.toMatchObject({ code: 'conversation_session_mismatch', cursor: retry ? 1 : 0 });
    expect(fetch).toHaveBeenCalledTimes(retry ? 2 : 1);
    expect(onItem).toHaveBeenCalledTimes(retry ? 1 : 0);
    expect(onUpdate).toHaveBeenCalledTimes(retry ? 1 : 0);
  });

  it.each(['session_id', 'sessionId'])('checks %s before projecting a native runtime event', async field => {
    const runtime = {
      schema_version: 2, source: { framework: 'langgraph' }, event_type: 'run.completed',
      run_id: 'r', scope_id: 'scope', event_id: 'end', [field]: 'other',
    };
    const fetch = vi.fn(async () => stream('id: 1\ndata: ' + JSON.stringify({ runtimeEvent: runtime }) + '\n\n'));
    const client = new HttpConversationClient({ fetch, ingressLane: 'runtime', maxReconnects: 0 });
    const onUpdate = vi.fn();
    await expect(client.streamTurn({
      bootstrap: { buildId: 'b', surface: SURFACE }, input: input(), onUpdate,
    })).rejects.toMatchObject({ code: 'conversation_session_mismatch', cursor: 0 });
    expect(onUpdate).not.toHaveBeenCalled();
  });

  it('ignores a private terminal and still fetches the public result', async () => {
    const fetch = vi.fn(async (url: string) => stream(url.includes('conversation:stream')
      ? frame(1, 'message.delta', item('a', 'first')) + terminalFrame(2, { visibility: 'internal' })
      : frame(3, 'message.delta', item('b', ' second')) + terminalFrame(4)));
    const client = new HttpConversationClient({ fetch, sleep: async () => {} });
    const result = await client.streamTurn({ bootstrap: { buildId: 'b', surface: SURFACE }, input: input() });
    expect(fetch.mock.calls[1]?.[0]).toContain('after=2');
    expect(result.presentation.output).toBe('first second');
    expect(result.presentation.terminalStatus).toBe('completed');
  });

  it('holds the first public root outcome against a late reply in the same read', async () => {
    const fetch = vi.fn(async () => stream(
      frame(1, 'message.delta', item('s1', 'kept')) + terminalFrame(2)
      + frame(3, 'message.delta', item('s3', 'late', { itemId: 'after-stop' })),
    ));
    const client = new HttpConversationClient({ fetch });
    const replies: string[] = [];
    const result = await client.streamTurn({
      bootstrap: { buildId: 'b', surface: SURFACE }, input: input(),
      onUpdate: current => replies.push(current.presentation.output),
    });
    expect(replies).toEqual(['kept', 'kept']);
    expect(result.presentation.output).toBe('kept');
    expect(result.cursor).toBe(2);
  });

  it('skips the already consumed replay prefix even if its producer reissued a source ID', async () => {
    const fetch = vi.fn(async (url: string) => stream(url.includes('conversation:stream')
      ? frame(1, 'message.delta', item('a', 'first'))
      : frame(1, 'message.delta', item('reissued', 'first'))
        + frame(2, 'message.delta', item('b', ' second')) + terminalFrame(3)));
    const client = new HttpConversationClient({ fetch, sleep: async () => {} });
    const onItem = vi.fn();
    const result = await client.streamTurn({
      bootstrap: { buildId: 'b', surface: SURFACE }, input: input(), onItem,
    });
    expect(result.presentation.output).toBe('first second');
    expect(onItem).toHaveBeenCalledTimes(3);
  });

  it.each(['terminal', 'abort'])('releases an open reader on %s without waiting for EOF', async reason => {
    const cancel = vi.fn();
    const controller = new AbortController();
    let release!: () => void;
    const stream = new ReadableStream<Uint8Array>({
      start(streamController) {
        release = () => streamController.close();
        const body = frame(1, 'message.delta', item('a', 'answer'))
          + (reason === 'terminal' ? terminalFrame(2) : '');
        streamController.enqueue(new TextEncoder().encode(body));
      },
      cancel,
    });
    const fetch = vi.fn(async () => new Response(stream));
    const client = new HttpConversationClient({ fetch, maxReconnects: 0 });
    const pending = client.streamTurn({
      bootstrap: { buildId: 'b', surface: SURFACE }, input: input(), signal: controller.signal,
      onItem: () => { if (reason === 'abort') controller.abort(); },
    });
    const settled = vi.fn();
    void pending.then(settled, settled);
    try {
      await vi.waitFor(() => expect(settled).toHaveBeenCalledOnce(), { timeout: 500 });
      if (reason === 'abort') await expect(pending).rejects.toMatchObject({ code: 'conversation_aborted' });
      else expect((await pending).presentation.terminalStatus).toBe('completed');
      expect(cancel).toHaveBeenCalledTimes(1);
      expect(fetch).toHaveBeenCalledTimes(1);
    } finally {
      if (!cancel.mock.calls.length) release();
    }
  });

  it.each(['\r\n', '\r', '\n'])('uses blank lines for %j streams', async eol => {
    const body = (frame(1, 'message.delta', item('s1', '🌙')) + terminalFrame(2)).replaceAll('\n', eol);
    const fetch = vi.fn(async () => stream(body));
    const client = new HttpConversationClient({ fetch, maxReconnects: 0 });
    const result = await client.streamTurn({ bootstrap: { buildId: 'b', surface: SURFACE }, input: input() });
    expect(result.presentation.output).toBe('🌙');
    expect(result.cursor).toBe(2);
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([terminalFrame(2).trimEnd(), terminalFrame(2).slice(0, -11)])(
    'resumes after the last complete event when EOF cuts a terminal frame',
    async cut => {
      const fetch = vi.fn(async (url: string) => url.includes('conversation:stream')
        ? stream(frame(1, 'message.delta', item('s1', 'before')) + cut)
        : stream(frame(2, 'message.delta', item('s2', ' after')) + terminalFrame(3)));
      const client = new HttpConversationClient({ fetch, sleep: async () => {} });
      const result = await client.streamTurn({ bootstrap: { buildId: 'b', surface: SURFACE }, input: input() });
      expect(fetch.mock.calls.map(([url]) => url)).toEqual([
        '/api/v1/builds/b/conversation:stream', '/api/v1/runs/run-1/events?after=1',
      ]);
      expect(result.presentation.output).toBe('before after');
      expect(result.cursor).toBe(3);
    },
  );

  it('POSTs once, then resumes by cursor and canonical item run id', async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fetcher = vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, init });
      if (url === '/api/v1/builds/build-1/conversation:stream') {
        return stream(frame(1, 'message.delta', item('source-1', 'hello')));
      }
      if (url === '/api/v1/runs/run-1/events?after=1') {
        return stream([
          frame(1, 'message.delta', item('source-1', 'hello')),
          frame(2, 'message.delta', item('source-2', ' world')),
          frame(3, 'run.completed', item('source-3', '', {
            itemId: 'run-end',
            kind: 'progress',
            operation: 'completed',
            lifecycle: 'completed',
            payloadSchemaRef: 'conversation.item.progress/v1',
            payload: { status: 'completed' },
          })),
        ].join(''));
      }
      throw new Error(`unexpected URL: ${url}`);
    });
    const client = new HttpConversationClient({
      fetch: fetcher,
      maxReconnects: 2,
      sleep: async () => {},
    });

    const result = await client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
    });

    expect(calls.filter((call) => call.init?.method === 'POST')).toHaveLength(1);
    expect(calls.map((call) => call.url)).toEqual([
      '/api/v1/builds/build-1/conversation:stream',
      '/api/v1/runs/run-1/events?after=1',
    ]);
    expect(calls[0]?.init).toMatchObject({
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Idempotency-Key': 'turn-1',
      },
    });
    expect(calls[0]?.init?.credentials).toBeUndefined();
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({ input: input() });
    expect(calls[1]?.init).toMatchObject({
      method: 'GET',
      headers: { 'Last-Event-ID': '1' },
    });
    expect(result.cursor).toBe(3);
    expect(result.runId).toBe('run-1');
    expect(result.presentation.textItems[0]?.text).toBe('hello world');
    expect(result.presentation.terminalStatus).toBe('completed');
  });

  it('does not treat a completed progress item as a completed run', async () => {
    const calls: string[] = [];
    const completedNotification = item('source-notification', '', {
      itemId: 'notification-1',
      kind: 'progress',
      operation: 'completed',
      lifecycle: 'completed',
      payloadSchemaRef: 'conversation.item.progress/v1',
      payload: { message: 'autoApprovalReview' },
    });
    const fetcher = vi.fn(async (url: string) => {
      calls.push(url);
      if (url.includes('conversation:stream')) {
        return stream(frame(1, 'item.completed', completedNotification));
      }
      return stream(frame(2, 'run.completed', item('source-terminal', '', {
        itemId: 'run-end',
        kind: 'progress',
        operation: 'completed',
        lifecycle: 'completed',
        payloadSchemaRef: 'conversation.item.progress/v1',
        payload: { status: 'completed' },
      })));
    });
    const client = new HttpConversationClient({
      fetch: fetcher,
      maxReconnects: 1,
      sleep: async () => {},
    });

    const result = await client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
    });

    expect(calls).toEqual([
      '/api/v1/builds/build-1/conversation:stream',
      '/api/v1/runs/run-1/events?after=1',
    ]);
    expect(result.presentation.terminalStatus).toBe('completed');
  });

  it('fails typed when a stream ends before a canonical item supplies run identity', async () => {
    const fetcher = vi.fn(async () => stream(
      'id: 1\nevent: run.created\ndata: {"runId":"not-authoritative-here"}\n\n',
    ));
    const client = new HttpConversationClient({ fetch: fetcher, sleep: async () => {} });

    await expect(client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
    })).rejects.toMatchObject({ code: 'conversation_run_identity_missing' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it('stops at the retry limit without ever repeating the POST', async () => {
    const fetcher = vi.fn(async (url: string) => (
      url.includes('conversation:stream')
        ? stream(frame(1, 'message.delta', item('source-1', 'partial')))
        : stream('')
    ));
    const client = new HttpConversationClient({
      fetch: fetcher,
      maxReconnects: 2,
      sleep: async () => {},
    });

    await expect(client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
    })).rejects.toMatchObject({
      code: 'conversation_reconnect_exhausted',
      runId: 'run-1',
      cursor: 1,
    });
    expect(fetcher.mock.calls.filter(([, init]) => init?.method === 'POST')).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it('reports abort and HTTP failures as typed errors', async () => {
    const controller = new AbortController();
    controller.abort();
    const client = new HttpConversationClient({ fetch: vi.fn(), sleep: async () => {} });
    await expect(client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
      signal: controller.signal,
    })).rejects.toMatchObject({ code: 'conversation_aborted' });

    const failed = new HttpConversationClient({
      fetch: vi.fn(async () => new Response('unavailable', { status: 503 })),
    });
    await expect(failed.getSurface('agent-1', 'session-1')).rejects.toEqual(
      expect.objectContaining<Partial<ConversationClientError>>({
        code: 'conversation_http_error',
        status: 503,
      }),
    );
  });

  it('aborts while waiting to reconnect instead of starting another request', async () => {
    const controller = new AbortController();
    let notifySleepStarted = () => {};
    const sleepStarted = new Promise<void>((resolve) => {
      notifySleepStarted = resolve;
    });
    const fetcher = vi.fn(async () => stream(
      frame(1, 'message.delta', item('source-1', 'partial')),
    ));
    const client = new HttpConversationClient({
      fetch: fetcher,
      sleep: async () => {
        notifySleepStarted();
        await new Promise<void>(() => {});
      },
    });
    const turn = client.streamTurn({
      bootstrap: { buildId: 'build-1', surface: SURFACE },
      input: input(),
      signal: controller.signal,
    });
    await sleepStarted;
    controller.abort();

    await expect(turn).rejects.toMatchObject({ code: 'conversation_aborted' });
    expect(fetcher).toHaveBeenCalledTimes(1);
  });
});
