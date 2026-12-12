import { describe, it, expect, vi } from 'vitest';
import { ApiFacadeImpl } from '../core/api/facade.js';
import type { ApiFacade } from '../core/api/types.js';

describe('ApiFacadeImpl', () => {
  it('recovers a truncated successful history response with the same session and cursor', async () => {
    const broken = new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('incomplete response body')); },
    }));
    const fetch = vi.fn().mockResolvedValueOnce(broken).mockResolvedValueOnce(
      new Response(JSON.stringify({ Code: 0, Data: { Messages: [{ Id: 'answer' }], HasMore: false } })),
    );
    const facade = new ApiFacadeImpl({ fetch });
    const page = await facade.listSessionMessages('saved', { historyView: 'items-v1', itemCursor: 'cursor',
      historyEpoch: 'epoch', snapshotSeqId: 27 });
    expect(page.Messages).toEqual([{ Id: 'answer' }]);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(fetch.mock.calls[0][1].body).toBe(fetch.mock.calls[1][1].body);
  });

  it('stops after one repeated incomplete history response', async () => {
    const fetch = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new TypeError('incomplete response body')); },
    })));
    await expect(new ApiFacadeImpl({ fetch }).listSessionMessages('saved')).rejects.toThrow();
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it('exposes all required methods', () => {
    const facade = new ApiFacadeImpl();
    const methods: (keyof ApiFacade)[] = [
      'listSessions', 'createSession', 'deleteSession', 'getSession',
      'listSessionEvents', 'listSessionMessages', 'listSessionCheckpoints', 'listToolReceipts', 'previewCheckpointResume', 'runAgent', 'resumeRun', 'subscribeRunEvents', 'cancelRun',
      'getResponseFeedback', 'upsertResponseFeedback', 'deleteResponseFeedback',
      'listWorkspaceFiles', 'addWorkspaceFile', 'deleteWorkspaceFile', 'getWorkspaceFileContent',
      'listAgentModels', 'getAgentUiBootstrap', 'uploadFile',
    ];
    for (const method of methods) {
      expect(typeof facade[method]).toBe('function');
    }
  });

  it('sends feedback payloads without rebuilding them as Message objects', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        Code: 0,
        Data: {
          Feedback: {
            ResponseId: 'resp-1',
            EventId: 'evt-1',
            Rating: 'up',
          },
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      await facade.upsertResponseFeedback({
        AgentId: 'agent-1',
        SessionId: 'session-1',
        ResponseId: 'resp-1',
        EventId: 'evt-1',
        Rating: 'up',
        Comment: '',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toEqual([
      {
        url: '/agentengine/api/v1/UpsertResponseFeedback',
        body: {
          AgentId: 'agent-1',
          SessionId: 'session-1',
          ResponseId: 'resp-1',
          EventId: 'evt-1',
          Rating: 'up',
          Comment: '',
        },
      },
    ]);
  });

  it('sends session pagination fields and returns list metadata', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        Code: 0,
        Data: {
          Sessions: [{ SessionId: 'sess-1' }],
          Total: 12,
          Page: 2,
          PageSize: 5,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const data = await facade.listSessions('agent-1', { page: 2, pageSize: 5 });
      expect(data.Total).toBe(12);
      expect(data.Sessions).toEqual([{ SessionId: 'sess-1' }]);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toEqual([
      {
        url: '/agentengine/api/v1/ListSessions',
        body: {
          AgentId: 'agent-1',
          Page: 2,
          PageSize: 5,
        },
      },
    ]);
  });

  it('sends session event pagination fields and returns total metadata', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        Code: 0,
        Data: {
          Events: [{ SeqId: 3 }],
          Total: 9,
          Offset: 2,
          Limit: 1,
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;

    try {
      const data = await facade.listSessionEvents('sess-1', { offset: 2, limit: 1 });
      expect(data.Total).toBe(9);
      expect(data.Events).toEqual([{ SeqId: 3 }]);
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toEqual([
      {
        url: '/agentengine/api/v1/ListSessionEvents',
        body: {
          SessionId: 'sess-1',
          Offset: 2,
          Limit: 1,
        },
      },
    ]);
  });

  it('uses message cursors for older history and scopes cancellation to the session', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      const data = String(url).endsWith('/ListSessionMessages')
        ? { Messages: [{ MessageId: 'evt-2', Role: 'assistant', SeqId: 2 }], LatestSeqId: 2, HasMore: false, NextCursor: null }
        : { Cancelled: true };
      return new Response(JSON.stringify({ Code: 0, Data: data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      const messagePage = await facade.listSessionMessages('session-1', {
        beforeSeqId: 6,
        limit: 50,
        includeReasoning: true,
        includeToolEvents: true,
        includeAttachments: true,
      });
      expect(messagePage.NextCursor).toBeNull();
      await facade.cancelRun('agent-1', 'session-1', 'run-1');
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toEqual([
      {
        url: '/agentengine/api/v1/ListSessionMessages',
        body: {
          SessionId: 'session-1',
          BeforeSeqId: 6,
          Limit: 50,
          IncludeReasoning: true,
          IncludeToolEvents: true,
          IncludeAttachments: true,
        },
      },
      {
        url: '/agentengine/api/v1/CancelRun',
        body: {
          AgentId: 'agent-1',
          SessionId: 'session-1',
          InvocationId: 'run-1',
        },
      },
    ]);
  });

  it('maps checkpoint actions to backend action payloads', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const originalFetch = globalThis.fetch;

    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      const data = String(url).endsWith('/ResumeRun')
        ? {}
        : String(url).endsWith('/GetCheckpointResumePreview')
          ? { Preview: { Risk: { Level: 'medium' } } }
          : String(url).endsWith('/ListToolReceipts')
            ? { ToolReceipts: [{ ReceiptId: 'tr-1' }] }
          : { Checkpoints: [{ CheckpointId: 'ckpt-1', RunId: 'run-1' }] };
      return new Response(JSON.stringify({ Code: 0, Data: data }), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }) as typeof fetch;

    try {
      await facade.listSessionCheckpoints({
        agentId: 'agent-1',
        sessionId: 'session-1',
        runId: 'run-1',
      });
      await facade.previewCheckpointResume({
        agentId: 'agent-1',
        sessionId: 'session-1',
        runId: 'run-1',
        checkpointId: 'ckpt-1',
      });
      await facade.listToolReceipts({
        agentId: 'agent-1',
        sessionId: 'session-1',
        runId: 'run-1',
        checkpointId: 'ckpt-1',
      });
      await facade.resumeRun({
        agentId: 'agent-1',
        sessionId: 'session-1',
        runId: 'run-1',
        checkpointId: 'ckpt-1',
        invocationId: 'run-resume-1',
      });
    } finally {
      globalThis.fetch = originalFetch;
    }

    expect(calls).toEqual([
      {
        url: '/agentengine/api/v1/ListSessionCheckpoints',
        body: { AgentId: 'agent-1', SessionId: 'session-1', RunId: 'run-1' },
      },
      {
        url: '/agentengine/api/v1/GetCheckpointResumePreview',
        body: {
          AgentId: 'agent-1',
          SessionId: 'session-1',
          RunId: 'run-1',
          CheckpointId: 'ckpt-1',
        },
      },
      {
        url: '/agentengine/api/v1/ListToolReceipts',
        body: {
          AgentId: 'agent-1',
          SessionId: 'session-1',
          RunId: 'run-1',
          CheckpointId: 'ckpt-1',
        },
      },
      {
        url: '/agentengine/api/v1/ResumeRun',
        body: {
          AgentId: 'agent-1',
          SessionId: 'session-1',
          RunId: 'run-1',
          CheckpointId: 'ckpt-1',
          Stream: true,
          InvocationId: 'run-resume-1',
        },
      },
    ]);
  });
});

describe('ApiFacadeImpl agent-kernel/v1 control surface', () => {
  function stubFetch(calls: Array<{ url: string; body: Record<string, unknown> }>) {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url, init) => {
      calls.push({
        url: String(url),
        body: JSON.parse(String(init?.body || '{}')) as Record<string, unknown>,
      });
      return new Response(JSON.stringify({
        Code: 0,
        Data: {
          schema_version: 1,
          command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
          status: 'accepted',
          message_id: '11111111-2222-3333-4444-555555555555',
        },
      }), { status: 200, headers: { 'content-type': 'application/json' } });
    }) as typeof fetch;
    return () => { globalThis.fetch = originalFetch; };
  }

  it('submits agent control commands and returns a decoded receipt', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const restore = stubFetch(calls);
    try {
      const receipt = await facade.submitControl({
        command_type: 'enqueue',
        idempotency_key: 'idem-1',
        payload: { content: 'hello' },
      });
      expect(receipt.status).toBe('accepted');
      expect(calls[0].url).toBe('/agentengine/api/v1/SubmitAgentControl');
      expect(calls[0].body.CommandType).toBe('enqueue');
      expect(calls[0].body.IdempotencyKey).toBe('idem-1');
    } finally {
      restore();
    }
  });

  it('subscribes session events with the after_seq cursor', async () => {
    const facade = new ApiFacadeImpl();
    const urls: string[] = [];
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async (url) => {
      urls.push(String(url));
      return new Response('');
    }) as typeof fetch;
    try {
      await facade.subscribeSessionEvents('s1', 42);
    } catch {
      // transport errors are not the concern of this assertion
    } finally {
      globalThis.fetch = originalFetch;
    }
    // gateway 统一读取 after_seq（app/lifecycle.py resolve_after_seq），web 侧必须对齐。
    expect(urls[0]).toBe('/agentengine/api/v1/SubscribeSessionEvents?SessionId=s1&after_seq=42');
  });

  it('requests Kernel status for the authorized agent and restored session', async () => {
    const facade = new ApiFacadeImpl();
    const calls: Array<{ url: string; body: Record<string, unknown> }> = [];
    const restore = stubFetch(calls);
    try {
      await facade.getAgentStatus({ agentId: 'agent-1', sessionId: 'session-1' });
      expect(calls).toEqual([{
        url: '/agentengine/api/v1/GetAgentStatus',
        body: { AgentId: 'agent-1', SessionId: 'session-1' },
      }]);
    } finally {
      restore();
    }
  });
});


describe('workspace preview request contract', () => {
  it('uses FilePath for content reads through the hosted facade', async () => {
    const originalFetch = globalThis.fetch;
    const path = 'skills/排障手册 #1.md';
    globalThis.fetch = (async (input) => {
      const url = new URL(String(input), 'https://example.test');
      if (url.searchParams.get('FilePath') !== path) {
        return new Response(JSON.stringify({ Code: 422, Message: 'FilePath is required' }), {
          status: 422, headers: { 'content-type': 'application/json' },
        });
      }
      expect(url.searchParams.get('AgentId')).toBe('agent-old');
      expect(url.searchParams.has('Path')).toBe(false);
      return new Response('# Preview works', { headers: { 'content-type': 'text/markdown' } });
    }) as typeof fetch;
    try {
      expect(await new ApiFacadeImpl().getWorkspaceFileContent('agent-old', path, { asText: true }))
        .toBe('# Preview works');
    } finally {
      globalThis.fetch = originalFetch;
    }
  });
});

it('sends scope and stable client token on CancelRun without changing root-only callers', async () => {
  const calls: unknown[] = [];
  const facade = new ApiFacadeImpl({ fetch: async (_url, init) => {
    calls.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ Code: 0, Data: { ScopeId: 'child', CancelRequestState: 'cancel_requested' } }));
  } });
  await facade.cancelRun('agent', 'session', 'run', { scopeId: 'child', clientToken: 'stable-token' });
  expect(calls).toEqual([{ AgentId: 'agent', SessionId: 'session', InvocationId: 'run', ScopeId: 'child', ClientToken: 'stable-token' }]);
  await expect(facade.cancelRun('agent', 'session', 'run', { scopeId: '', clientToken: 'stable-token' })).rejects.toThrow('Scoped cancellation requires');
  expect(calls).toHaveLength(1);
});
