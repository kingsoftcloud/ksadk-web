import { afterEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { RunEngineImpl } from '../core/run/engine.js';
import type { ApiFacade } from '../core/api/types.js';
import { ApiFacadeImpl } from '../core/api/facade.js';
import { ApiError } from '../api/errors.js';
import { MCP_AUTHORIZATION_CAPABILITY as oauth } from '../core/mcp-authorization/contract.js';
import type { RunEvent } from '../core/run/types.js';
import { useStreamingStore } from '../stores/streaming.js';
import { mergeHistoryWithLive, restoreResponsesTranscript } from '../utils/transcript-order.js';
import { useMessageStore } from '../stores/message.js';
import { useSessionStore } from '../stores/session.js';
import { useExecutionPermissionStore } from '../stores/execution-permission.js';
import { useCheckpointStore } from '../stores/checkpoint.js';
import { dispatchRunEventToStores, resetDispatcherState } from '../core/run/dispatcher.js';
import { sharedInteractionStore } from '../core/interaction/index.js';
import { interactionFromAguiInterrupt } from '../core/interaction/adapters/agui.js';
import { interactionFromSessionEvent } from '../core/interaction/adapters/session-events.js';
import {
  ConversationClientError,
  preflightConversationInput,
  projectConversationItems,
  type ConversationClient,
  type ConversationItem,
  type ConversationStreamResult,
  type ConversationSurface,
} from '../public/conversation.js';

function createApiFacade(calls: Record<string, unknown>[], uploadCalls: FormData[] = []): ApiFacade {
  return {
    async listSessions() { return []; },
    async createSession() { return { SessionId: 'session-1' }; },
    async deleteSession() { return {}; },
    async getSession() {
      return { SessionId: 'session-1', ActiveRunStatus: '' };
    },
    async listSessionEvents() { return { Events: [] }; },
    async listSessionMessages() {
      return { Messages: [], LatestSeqId: 0, HasMore: false, NextCursor: null };
    },
    async listSessionCheckpoints() { return { Checkpoints: [] }; },
    async listToolReceipts() { return { ToolReceipts: [] }; },
    async previewCheckpointResume(params) {
      calls.push({ preview: params });
      return { Preview: { Risk: { Level: 'medium', DuplicateSideEffectRisk: true } } };
    },
    async runAgent(body) {
      calls.push(body);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: [DONE]\n\n'));
          controller.close();
        },
      });
    },
    async resumeRun(params) {
      calls.push(params);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('event: response.completed\ndata: {"status":"completed","output_text":"resumed"}\n\n'));
          controller.close();
        },
      });
    },
    async subscribeRunEvents() {
      return new ReadableStream<Uint8Array>();
    },
    async cancelRun(agentId, sessionId, invocationId) {
      calls.push({ cancel: { agentId, sessionId, invocationId } });
      return { Cancelled: true, Found: true, Status: 'cancelling' };
    },
    async getResponseFeedback() { return null; },
    async upsertResponseFeedback() { return null; },
    async deleteResponseFeedback() {},
    async listWorkspaceFiles() { return {}; },
    async addWorkspaceFile() { return {}; },
    async deleteWorkspaceFile() {},
    async getWorkspaceFileContent() { return ''; },
    async listAgentModels() { return {}; },
    async getAgentUiBootstrap() { return {}; },
    async uploadFile(formData) {
      uploadCalls.push(formData);
      return { FileData: { fileUri: 'file-1', displayName: 'file.txt', mimeType: 'text/plain' } };
    },
  };
}

const activeEngines = new Set<RunEngineImpl>();

function createRunEngine(api: ApiFacade): RunEngineImpl {
  const engine = new RunEngineImpl(api);
  activeEngines.add(engine);
  return engine;
}

async function waitForCalls(calls: Record<string, unknown>[], count = 1) {
  for (let i = 0; i < 20; i += 1) {
    if (calls.length >= count) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error(`expected ${count} runAgent call(s), got ${calls.length}`);
}

async function waitForEngineIdle(engine: RunEngineImpl) {
  for (let i = 0; i < 20 && engine.stage !== 'idle'; i += 1) {
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
}

const CANONICAL_SURFACE: ConversationSurface = {
  apiVersion: 'conversation.ksadk.io/v1',
  kind: 'ConversationSurface',
  surfaceId: 'surface-hosted',
  sessionId: 'session-canonical',
  providerRef: 'provider:test',
  inputs: [
    { name: 'text', mode: 'native' },
    { name: 'model.select', mode: 'native' },
    { name: 'approval', mode: 'native' },
    { name: 'plan', mode: 'native' },
    { name: 'goal', mode: 'native' },
  ],
  outputs: [{ name: 'text', mode: 'native' }],
};

function canonicalResult(): ConversationStreamResult {
  const items: ConversationItem[] = [
    {
      apiVersion: 'conversation.ksadk.io/v1',
      kindVersion: 1,
      itemId: 'canonical-answer',
      sourceEventIds: ['canonical-event-1'],
      sessionId: 'session-canonical',
      runId: 'run-canonical',
      kind: 'assistant_text',
      operation: 'completed',
      lifecycle: 'completed',
      visibility: 'public',
      payloadSchemaRef: 'conversation.item.assistant_text/v1',
      payload: { text: 'canonical answer' },
      nativeRef: {},
    },
    {
      apiVersion: 'conversation.ksadk.io/v1',
      kindVersion: 1,
      itemId: 'canonical-terminal',
      sourceEventIds: ['canonical-event-2'],
      sessionId: 'session-canonical',
      runId: 'run-canonical',
      kind: 'progress',
      operation: 'completed',
      lifecycle: 'completed',
      visibility: 'public',
      payloadSchemaRef: 'conversation.item.progress/v1',
      payload: { status: 'completed' },
      nativeRef: {},
    },
  ];
  const state = {
    items,
    appliedSources: [
      JSON.stringify(['canonical-answer', 'canonical-event-1']),
      JSON.stringify(['canonical-terminal', 'canonical-event-2']),
    ],
  };
  return {
    cursor: 2,
    runId: 'run-canonical',
    state,
    presentation: projectConversationItems(state),
  };
}

function canonicalResultWithUser(text: string): ConversationStreamResult {
  const base = canonicalResult();
  const user: ConversationItem = {
    apiVersion: 'conversation.ksadk.io/v1',
    kindVersion: 1,
    itemId: 'canonical-user',
    sourceEventIds: ['canonical-user-event'],
    sessionId: 'session-canonical',
    runId: 'run-canonical',
    kind: 'user_message',
    operation: 'completed',
    lifecycle: 'completed',
    visibility: 'public',
    payloadSchemaRef: 'conversation.item.user_message/v1',
    payload: { text },
    nativeRef: {},
  };
  const state = {
    items: [user, ...base.state.items],
    appliedSources: [JSON.stringify([user.itemId, user.sourceEventIds[0]]), ...base.state.appliedSources],
  };
  return { ...base, state, presentation: projectConversationItems(state) };
}

describe('RunEngineImpl', () => {
  it.each([
    ['langgraph', oauth, true], ['LangGraph', oauth, true], ['langgraph', undefined, false],
    ['langgraph', { ...oauth, digest: 'unknown' }, false],
    ['langgraph', { ...oauth, schema: 'future' }, false],
    ['codex', oauth, false], ['harness', undefined, false], ['dsh-native', undefined, false],
  ] as const)('negotiates MCP authorization on the %s RunAgent request (%j)', async (agentFramework, mcpAuthorization, supported) => {
    const calls: Record<string, unknown>[] = [];
    const facade = new ApiFacadeImpl({ fetch: async (_url, init) => {
      calls.push(JSON.parse(String(init?.body)));
      return new Response('data: [DONE]\n\n', { headers: { 'Content-Type': 'text/event-stream' } });
    } });
    const engine = createRunEngine(facade);
    engine.updateConfig({ agentId: 'agent-a', agentFramework, mcpAuthorization,
      apiFormats: ['responses'], selectedModel: '', thinkingMode: 'auto',
      hostedChatTransport: { Protocol: 'responses', Runtime: 'ksadk', Endpoint: '/v1/responses', Version: 'v1',
        Capabilities: { A2UI: false, Interrupt: true, Cancel: true } },
      aguiResumeTransport: { Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true } },
    });
    engine.start({ text: 'hello', sessionId: 'session-a', attachments: [] });
    await waitForCalls(calls);
    if (supported) expect(calls[0].Extensions).toEqual({ 'mcp.authorization': oauth });
    else expect(calls[0]).not.toHaveProperty('Extensions');
    await waitForEngineIdle(engine);
  });

  it.each([undefined, 'ask', 'risk'] as const)('uses the DSH deployment approval mode %s for a normal chat', async dshApprovalMode => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({ agentId: 'agent', agentFramework: 'codex', apiFormats: ['responses'], selectedModel: '',
      thinkingMode: 'auto', permissionMode: 'full', dshApprovalMode,
      hostedChatTransport: { Protocol: 'responses', Runtime: 'dsh', Version: 'v1', Endpoint: '/RunAgent',
        Capabilities: { A2UI: false, Interrupt: false, Cancel: true } } });
    engine.start({ text: 'hello', sessionId: 'session', attachments: [] });
    await waitForCalls(calls);
    expect(calls[0].Metadata).toEqual({ agentengine: dshApprovalMode ? { tool_approval_mode: dshApprovalMode } : {} });
    expect(calls[0]).not.toHaveProperty('ContinueOnDisconnect');
    await waitForEngineIdle(engine);
  });

  it.each(['dsh', 'ksadk'])('requests disconnect survival only for a replayable DSH transport (%s)', async runtime => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({ agentId: 'agent', agentFramework: 'codex', apiFormats: ['responses'],
      selectedModel: '', thinkingMode: 'auto', hostedChatTransport: {
        Protocol: 'responses', Runtime: runtime, Version: 'v1', Endpoint: '/RunAgent',
        Capabilities: { A2UI: false, Interrupt: false, Cancel: true, SessionEventReplay: true },
      } });
    engine.start({ text: 'hello', sessionId: 'session', attachments: [] });
    await waitForCalls(calls);
    expect(calls[0].ContinueOnDisconnect).toBe(runtime === 'dsh' ? true : undefined);
    expect(calls[0]).not.toHaveProperty('Background');
    await waitForEngineIdle(engine);
  });

  it('sends only the selected KSXC catalog ID as model information', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({ agentId: 'agent', agentFramework: 'ksxc', apiFormats: ['responses'],
      selectedModel: 'kscc', selectedModelMetadata: { model: 'kscc' }, thinkingMode: 'auto',
      hostedChatTransport: { Protocol: 'responses', Runtime: 'dsh', Version: 'v1', Endpoint: '/RunAgent',
        Capabilities: { A2UI: false, Interrupt: false, Cancel: true, SessionEventReplay: true } } });
    engine.start({ text: 'hello', sessionId: 'session', attachments: [] });
    await waitForCalls(calls);
    expect(calls[0].Model).toBe('kscc');
    expect(calls[0]).not.toHaveProperty('ModelMetadata');
    await waitForEngineIdle(engine);
  });

  it('keeps each tool call in place when same-name results complete out of order', () => {
    const ids = { sessionId: 'tools-session', messageId: 'tools-message' };
    useSessionStore.getState().setCurrentSessionId(ids.sessionId);
    for (const callId of ['one', 'two']) {
      dispatchRunEventToStores({ ...ids, type: 'tool_upsert', name: 'lookup', callId, args: '', status: 'running' });
      dispatchRunEventToStores({ ...ids, type: 'text_delta', delta: callId });
    }
    for (const callId of ['two', 'one']) {
      dispatchRunEventToStores({ ...ids, type: 'tool_result', name: 'lookup', callId, output: callId });
    }
    const message = useMessageStore.getState().messages[0];
    expect(message.blocks).toMatchObject([
      { type: 'tool', output: 'one' }, { type: 'text', content: 'one' },
      { type: 'tool', output: 'two' }, { type: 'text', content: 'two' },
    ]);
    expect(Object.values(message.tools ?? {}).map(tool => [tool.callId, tool.output])).toEqual([['one', 'one'], ['two', 'two']]);
  });

  it.each([false, true])('does not send revoked permissions in a request (resume=%s)', async resume => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({ agentId: 'permission-agent', agentFramework: 'codex', apiFormats: ['responses'], selectedModel: 'test', thinkingMode: 'auto' });
    const permissions = useExecutionPermissionStore.getState();
    permissions.configure('permission-agent', { Modes: ['read-only'] });
    permissions.configure('permission-agent', null);
    // An event handler from an already closed menu must not reintroduce it.
    permissions.select('permission-agent', 'danger-full-access');
    engine.start({ text: resume ? '' : 'hello', attachments: [], sessionId: 'permission-session',
      ...(resume ? { responsesInput: [{ type: 'mcp_approval_response', approval_request_id: 'approval-1', approve: true }], previousResponseId: 'response-1' } : {}) });
    await waitForCalls(calls);
    expect(calls[0]).toMatchObject({ Metadata: { agentengine: { tool_approval_mode: 'risk' } } });
    expect((calls[0].Metadata as { agentengine: object }).agentengine).not.toHaveProperty('permission_mode');
    await waitForEngineIdle(engine);
  });

  it.each(['disconnect', 'eof'] as const)('keeps partial output %s uncertain and publishes its invocation identity', async (ending) => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    api.subscribeRunEvents = async () => { throw new ApiError(409, 'Run does not belong to the session'); };
    let streamController!: ReadableStreamDefaultController<Uint8Array>;
    api.runAgent = async body => {
      calls.push(body);
      return new ReadableStream<Uint8Array>({ start(controller) {
        streamController = controller;
        controller.enqueue(new TextEncoder().encode('event: response.output_text.delta\ndata: {"delta":"partial"}\n\n'));
      } });
    };
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent-a', agentFramework: 'codex', apiFormats: ['responses'], selectedModel: 'test', thinkingMode: 'auto' });
    const invocation = vi.fn();
    const settled = vi.fn();
    const events: RunEvent[] = [];
    engine.subscribe(event => events.push(event));
    engine.start({ text: 'one action', attachments: [], onInvocationCreated: invocation, onSettled: settled });
    await vi.waitFor(() => expect(events.some(event => event.type === 'text_delta')).toBe(true));
    if (ending === 'disconnect') streamController.error(new TypeError('Connection lost'));
    else streamController.close();
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('session-1', 'unknown'));
    expect(invocation).toHaveBeenCalledWith(calls[0].InvocationId);
    expect(events.some(event => event.type === 'stream_ended')).toBe(false);
    expect(calls).toHaveLength(1);
  });

  it('retries a zero-cursor Responses disconnect against the original session and run without resending input', async () => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    const encoder = new TextEncoder();
    let original!: ReadableStreamDefaultController<Uint8Array>;
    api.runAgent = async body => {
      calls.push(body);
      return new ReadableStream({ start(controller) {
        original = controller;
        controller.enqueue(encoder.encode('event: response.output_text.delta\ndata: {"delta":"partial"}\n\n'));
      } });
    };
    const resume = vi.fn<ApiFacade['subscribeRunEvents']>()
      .mockRejectedValueOnce(new TypeError('Network unavailable'))
      .mockImplementation(async ({ sessionId, invocationId }) => {
        const identity = { SessionId: sessionId, InvocationId: invocationId };
        const terminal = { EventType: 'run_status', Content: { status: 'completed' } };
        const records = [
          { ...terminal, ...identity, SessionId: 'other-session', SeqId: 800 },
          { ...terminal, ...identity, InvocationId: 'other-run', SeqId: 900 },
          { ...identity, EventType: 'user_message', Author: 'user', Content: { parts: [{ text: 'one input' }] }, SeqId: 8 },
          { ...identity, EventType: 'assistant_message', Author: 'assistant', Content: { parts: [{ text: 'complete output' }] }, SeqId: 9 },
          { ...terminal, ...identity, SeqId: 10 },
        ];
        return new ReadableStream({ start(controller) {
          controller.enqueue(encoder.encode(records.map(record => `data: ${JSON.stringify(record)}\n\n`).join('')));
          controller.close();
        } });
      });
    api.subscribeRunEvents = resume;
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent-a', agentFramework: 'langgraph', apiFormats: ['responses'], selectedModel: '', thinkingMode: 'auto' });
    useSessionStore.getState().setCurrentSessionId('session-live');
    useMessageStore.getState().setMessages([{ id: 'optimistic-user', role: 'user', content: 'one input', timestamp: 1 }]);
    const events: RunEvent[] = [];
    engine.subscribe(event => { events.push(event); dispatchRunEventToStores(event); });
    const onRecovered = vi.fn();
    const onSettled = vi.fn();
    engine.start({ text: 'one input', sessionId: 'session-live', attachments: [], onRecovered, onSettled });
    await vi.waitFor(() => expect(events.some(event => event.type === 'text_delta')).toBe(true));
    original.error(new TypeError('Connection closed'));
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-live', 'completed'), { timeout: 3000 });
    expect(calls).toHaveLength(1);
    expect(resume.mock.calls.map(([params]) => params)).toEqual(Array.from({ length: 2 }, () => ({
      sessionId: 'session-live', invocationId: calls[0].InvocationId, afterSeqId: 0,
    })));
    expect(events.flatMap(event => event.type === 'stream_event' ? [event.event.SeqId] : [])).toEqual([8, 9, 10]);
    expect(useMessageStore.getState().messages.map(message => message.content)).toEqual(['one input', 'complete output']);
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith('session-live', calls[0].InvocationId);
  });

  it('reconciles an empty subscription only with a completed status for the submitted invocation', async () => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    api.runAgent = async body => {
      calls.push(body);
      return new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.in_progress\ndata: {}\n\n'));
        controller.close();
      } });
    };
    api.subscribeRunEvents = vi.fn(async () => new ReadableStream({ start(controller) { controller.close(); } }));
    api.getSession = vi.fn(async (sessionId) => ({ SessionId: sessionId, ActiveRunStatus: 'completed',
      ActiveInvocationId: String(calls[0].InvocationId) })).mockResolvedValueOnce({
      SessionId: 'session-live', ActiveRunStatus: 'completed', ActiveInvocationId: 'different-run',
    });
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent-a', agentFramework: 'langgraph', apiFormats: ['responses'], selectedModel: '', thinkingMode: 'auto' });
    const onRecovered = vi.fn();
    const onSettled = vi.fn();
    engine.start({ text: 'one input', sessionId: 'session-live', attachments: [], onRecovered, onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-live', 'completed'), { timeout: 3000 });
    expect(api.getSession).toHaveBeenCalledTimes(2);
    expect(calls).toHaveLength(1);
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith('session-live', calls[0].InvocationId);
  });

  it('keeps the original run recoverable while the browser is offline beyond its retry delays', async () => {
    vi.useFakeTimers();
    const browser = Object.assign(new EventTarget(), { navigator: { onLine: false } });
    vi.stubGlobal('window', browser);
    try {
      const calls: Record<string, unknown>[] = [];
      const api = createApiFacade(calls);
      api.runAgent = async body => {
        calls.push(body);
        return new ReadableStream({ start(controller) {
          controller.enqueue(new TextEncoder().encode('event: response.created\ndata: {}\n\n'));
          controller.close();
        } });
      };
      api.subscribeRunEvents = vi.fn(async () => new ReadableStream({ start(controller) { controller.close(); } }));
      api.getSession = vi.fn(async (sessionId) => ({ SessionId: sessionId, ActiveRunStatus: 'completed',
        ActiveInvocationId: String(calls[0].InvocationId) }));
      const engine = createRunEngine(api);
      engine.updateConfig({ agentId: 'agent-a', agentFramework: 'langgraph', apiFormats: ['responses'], selectedModel: '', thinkingMode: 'auto' });
      const onSettled = vi.fn();
      engine.start({ text: 'one input', sessionId: 'session-live', attachments: [], onSettled });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(calls).toHaveLength(1);
      expect(api.subscribeRunEvents).not.toHaveBeenCalled();
      expect(onSettled).not.toHaveBeenCalled();
      browser.navigator.onLine = true;
      browser.dispatchEvent(new Event('online'));
      await vi.advanceTimersByTimeAsync(0);
      expect(onSettled).toHaveBeenCalledExactlyOnceWith('session-live', 'completed');
      expect(api.subscribeRunEvents).toHaveBeenCalledExactlyOnceWith({ sessionId: 'session-live',
        invocationId: calls[0].InvocationId, afterSeqId: 0 }, expect.anything());
      expect(calls).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('uses terminal history for the original invocation when an older Runtime has no subscription route', async () => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    api.runAgent = async body => {
      calls.push(body);
      return new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: response.in_progress\ndata: {}\n\n'));
        controller.close();
      } });
    };
    api.subscribeRunEvents = vi.fn().mockRejectedValue(new ApiError(404, 'Unsupported'));
    api.getSession = vi.fn(async (sessionId) => ({ SessionId: sessionId, ActiveRunStatus: 'failed', ActiveInvocationId: 'other-run' }));
    api.listSessionEvents = vi.fn(async (sessionId) => ({ Events: [
      { SessionId: sessionId, InvocationId: 'other-run', EventType: 'run.failed', SeqId: 14 },
      { SessionId: sessionId, InvocationId: calls[0].InvocationId, EventType: 'run.failed', SeqId: 13,
        Content: { runtime_event: { parent_scope_id: 'downstream' } } },
      { SessionId: sessionId, InvocationId: calls[0].InvocationId, EventType: 'run.completed', SeqId: 12 },
    ] }));
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent-a', agentFramework: 'langgraph', apiFormats: ['responses'], selectedModel: '', thinkingMode: 'auto' });
    const onRecovered = vi.fn();
    const onSettled = vi.fn();
    engine.start({ text: 'one input', sessionId: 'session-live', attachments: [], onRecovered, onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-live', 'completed'));
    expect(calls).toHaveLength(1);
    expect(api.subscribeRunEvents).toHaveBeenCalledTimes(1);
    expect(api.listSessionEvents).toHaveBeenCalledExactlyOnceWith('session-live', expect.objectContaining({ limit: 20 }));
    expect(onRecovered).toHaveBeenCalledExactlyOnceWith('session-live', calls[0].InvocationId);
  });

  afterEach(async () => {
    await Promise.all([...activeEngines].map(waitForEngineIdle));
    activeEngines.clear();
    useStreamingStore.getState().resetRun();
    useMessageStore.getState().setMessages([]);
    useSessionStore.getState().setCurrentSessionId(null);
    useCheckpointStore.getState().clearSessionCheckpoints();
    resetDispatcherState();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(['cancelled', 'interrupted'] as const)('distinguishes %s from a failed canonical turn', async status => {
    const result = canonicalResult();
    result.state.items[1].payload.status = status;
    result.presentation = projectConversationItems(result.state);
    const engine = createRunEngine(createApiFacade([]));
    engine.updateConfig({
      agentId: 'agent-canonical', apiFormats: ['responses'], agentFramework: 'codex',
      selectedModel: '', thinkingMode: 'auto',
      conversationClient: {
        getSurface: async () => ({ buildId: 'build-canonical', surface: CANONICAL_SURFACE }),
        streamTurn: async options => { options.onUpdate?.(result); return result; },
      },
    });
    const events: RunEvent[] = [];
    const onSettled = vi.fn();
    engine.subscribe(event => events.push(event));
    engine.start({ sessionId: 'session-canonical', text: 'one input', attachments: [], onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-canonical',
      status === 'cancelled' ? 'cancelled' : 'unknown'));
    expect(events.filter(event => event.type === 'stream_ended')).toHaveLength(1);
    expect(events.some(event => event.type === 'activity' && event.status === 'failed')).toBe(false);
  });

  it('drains a completed unkeyed response without allowing late actions to reopen it', async () => {
    const api = createApiFacade([]);
    api.runAgent = async () => new ReadableStream({ start(controller) {
      for (const frame of [
        { type: 'response.completed', output_text: 'final' },
        { type: 'response.output_text.delta', delta: 'late' }, { type: 'response.failed' },
      ]) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
      controller.close();
    } });
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    const events: RunEvent[] = [];
    engine.subscribe(event => events.push(event));
    const onSettled = vi.fn();
    engine.start({ sessionId: 'session-live', text: 'one input', attachments: [], onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-live', 'completed'));
    expect(events.filter(event => event.type === 'terminal')).toHaveLength(1);
    expect(events.filter(event => event.type === 'activity' && event.status === 'completed')).toHaveLength(1);
    expect(events.some(event => event.type === 'text_delta' && event.text === 'late')).toBe(false);
  });

  it('keeps the terminal result if the connection drops while draining compaction', async () => {
    const api = createApiFacade([]);
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    api.runAgent = async () => new ReadableStream({ start(controller) {
      stream = controller;
      controller.enqueue(new TextEncoder().encode('data: {"type":"response.completed","output_text":"final"}\n\n'));
    } });
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    const events: RunEvent[] = [];
    engine.subscribe(event => events.push(event));
    const onSettled = vi.fn();
    engine.start({ sessionId: 'session-live', text: 'one input', attachments: [], onSettled });
    await vi.waitFor(() => expect(events.some(event => event.type === 'terminal')).toBe(true));
    stream.error(new TypeError('Connection closed'));
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-live', 'completed'));
    expect(events.filter(event => event.type === 'terminal')).toHaveLength(1);
    expect(events.filter(event => event.type === 'stream_ended')).toHaveLength(1);
  });

  it('settles a snapshot-only approval without counting a foreign failure or the wait as a failure', async () => {
    const api = createApiFacade([]);
    api.runAgent = async () => new ReadableStream({ start(controller) {
      for (const frame of [
        { type: 'response.created', response: { id: 'mine' } },
        { type: 'response.failed', response: { id: 'other' } },
        { type: 'response.incomplete', response: { id: 'mine', output: [
          { id: 'a', run_id: 'r', type: 'mcp_approval_request', name: 'review', arguments: '{"rows":12}' },
          { id: 'b', run_id: 'r', type: 'mcp_approval_request', name: 'review', arguments: '{"rows":24}' },
        ] } },
      ]) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
      controller.close();
    } });
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    const events: RunEvent[] = [];
    useSessionStore.getState().setCurrentSessionId('session-wait');
    engine.subscribe(event => events.push(event));
    engine.subscribe(dispatchRunEventToStores);
    const onSettled = vi.fn();
    engine.start({ sessionId: 'session-wait', text: 'review', attachments: [], onSettled });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledWith('session-wait', 'awaiting-input'));
    const message = useMessageStore.getState().messages.at(-1)!;
    expect(events.filter(event => event.type === 'activity' && event.status === 'failed')).toHaveLength(0);
    expect(Object.values(message.tools || {}).map(tool => tool.approvalRequestId)).toEqual(['a', 'b']);
    expect(message.blocks?.flatMap(block => block.type === 'tool' ? [block.extra?.approvalRequestId] : [])).toEqual(['a', 'b']);
    expect(sharedInteractionStore.get('session-wait', 'a')?.message).toContain('rows');
  });

  it.each([
    ['completed', false, 'completed'], ['completed', true, 'awaiting-input'],
    ['incomplete', false, 'failed'], ['incomplete', true, 'awaiting-input'],
  ] as const)(
    'keeps adjacent Responses message IDs and their revisions through %s (approval %s)', async (status, approval, outcome) => {
      const sessionId = 'consecutive-' + status + approval;
      const api = createApiFacade([]);
      const message = (id: string, text: string) => ({ id, type: 'message', role: 'assistant',
        content: [{ type: 'output_text', text }] });
      const output = [
        message('m1', '核对'), message('m2', '汇总'), message('m1', '核对'), message('m2', '汇总'),
        ...(!approval ? [] : ['a', 'b'].map(id => ({
          id, run_id: 'r', type: 'mcp_approval_request', name: 'review', arguments: '{"rows":12}',
        }))),
      ];
      api.runAgent = async () => new ReadableStream({ start(controller) {
        for (const frame of [
          { type: 'response.created', response: { id: 'mine' } },
          { type: 'response.output_text.delta', item_id: 'm1', output_index: 0, delta: '初' },
          { type: 'response.output_text.done', item_id: 'm1', output_index: 0, text: '初稿' },
          { type: 'response.' + status, response: { id: 'mine', output } },
          { type: 'response.output_text.delta', item_id: 'm1', delta: '迟到' },
        ]) controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(frame) + '\n\n'));
        controller.close();
      } });
      const engine = createRunEngine(api);
      engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
        selectedModel: '', thinkingMode: 'auto' });
      const events: RunEvent[] = [];
      useSessionStore.getState().setCurrentSessionId(sessionId);
      engine.subscribe(event => events.push(event));
      engine.subscribe(dispatchRunEventToStores);
      const onSettled = vi.fn();
      engine.start({ sessionId, text: 'review', attachments: [], onSettled });
      await waitForEngineIdle(engine);
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, outcome);
      expect(events.filter(event => event.type === 'text_final').map(event => [event.itemId, event.text]))
        .toEqual([['m1', '初稿'], ['m1', '核对'], ['m2', '汇总']]);
      const assistant = useMessageStore.getState().messages.at(-1)!;
      expect(assistant.content).toBe('核对汇总');
      expect(assistant.blocks?.filter(block => block.type === 'text')).toMatchObject([
        { itemId: 'm1', content: '核对', status: 'done' }, { itemId: 'm2', content: '汇总', status: 'done' },
      ]);
      expect(sharedInteractionStore.listPending(sessionId).map(item => item.interactionId))
        .toEqual(approval ? ['a', 'b'] : []);
      if (approval) {
        expect(events.filter(e => e.type === 'terminal' && e.status === 'completed')).toHaveLength(0);
        expect(sharedInteractionStore.get(sessionId, 'a')?.extensions.previous_response_id).toBe('mine');
      }
      sharedInteractionStore.clearSession(sessionId);
    },
  );

  it.each(['resolved', 'run completed', 'other session'] as const)(
    'honours existing decisions before settling a closing Responses snapshot (%s)', async disposition => {
      const sessionId = 'closing-' + disposition;
      const scope = disposition === 'other session' ? 'other' : sessionId;
      if (disposition === 'run completed') sharedInteractionStore.markRunTerminal(scope, 'r');
      else sharedInteractionStore.upsert(interactionFromSessionEvent({ family: 'interaction', session_id: scope,
        run_id: 'r', event_type: 'interaction.resolved', payload: { interaction_id: 'old', revision: 2 } })!);
      const api = createApiFacade([]);
      const output = [{ type: 'mcp_approval_request', id: 'old', name: 'review', run_id: 'r' }];
      api.runAgent = async () => new ReadableStream({ start(controller) {
        controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
          type: 'response.completed', response: { id: 'next', output },
        }) + '\n\n'));
        controller.close();
      } });
      const engine = createRunEngine(api);
      engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
        selectedModel: '', thinkingMode: 'auto' });
      useSessionStore.getState().setCurrentSessionId(sessionId);
      const events: RunEvent[] = [];
      engine.subscribe(event => events.push(event));
      engine.subscribe(dispatchRunEventToStores);
      const onSettled = vi.fn();
      engine.start({ sessionId, text: 'review', attachments: [], onSettled });
      await waitForEngineIdle(engine);
      const open = disposition === 'other session';
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, open ? 'awaiting-input' : 'completed');
      expect(sharedInteractionStore.listPending(sessionId)).toHaveLength(open ? 1 : 0);
      expect(events.filter(e => e.type === 'tool_upsert' && e.status === 'paused')).toHaveLength(open ? 1 : 0);
      sharedInteractionStore.clearSession(sessionId);
      sharedInteractionStore.clearSession(scope);
    },
  );

  it('updates an earlier text item in place across tools, preserving identical sibling text', () => {
    const messageId = 'msg-revisions';
    const read = () => useMessageStore.getState().messages.find(row => row.id === messageId)!;
    dispatchRunEventToStores({ type: 'text_delta', messageId, delta: 's' });
    dispatchRunEventToStores({ type: 'text_final', messageId, itemId: 0, text: 'same' });
    dispatchRunEventToStores({ type: 'tool_upsert', messageId, name: 'check', callId: 'c', args: '{}', status: 'running' });
    dispatchRunEventToStores({ type: 'text_delta', messageId, itemId: 'second', delta: 'x' });
    const ids = read().blocks!.map(block => block.id);
    dispatchRunEventToStores({ type: 'text_replace', messageId, itemId: 'second', text: 'same' });
    expect(read().content).toBe('samesame');
    dispatchRunEventToStores({ type: 'text_final', messageId, itemId: 0, text: 'updated' });
    dispatchRunEventToStores({ type: 'text_final', messageId, itemId: 'second', text: 'same' });
    expect(read().content).toBe('updatedsame');
    expect(read().blocks!.map(block => block.id)).toEqual(ids);
    expect(read().blocks).toMatchObject([
      { type: 'text', itemId: 0, content: 'updated', status: 'done' },
      { type: 'tool', toolName: 'check' },
      { type: 'text', itemId: 'second', content: 'same', status: 'done' },
    ]);
  });

  it('uses ConversationSurface as the canonical Hosted UI path without calling legacy RunAgent', async () => {
    const calls: Record<string, unknown>[] = [];
    const result = canonicalResult();
    const conversationClient: ConversationClient = {
      getSurface: vi.fn(async () => ({
        buildId: 'build-canonical',
        surface: CANONICAL_SURFACE,
      })),
      streamTurn: vi.fn(async (options) => {
        expect(options.input).toMatchObject({
          apiVersion: 'conversation.ksadk.io/v1',
          sessionId: 'session-canonical',
          parts: [{ kind: 'text', text: 'hello canonical' }],
          modelRef: 'model-canonical',
          extensions: { 'ksadk.approval': 'risk' },
        });
        options.onUpdate?.(result);
        return result;
      }),
    };
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({
      agentId: 'agent-canonical',
      apiFormats: ['responses'],
      agentFramework: 'codex',
      selectedModel: 'model-canonical',
      thinkingMode: 'auto',
      permissionMode: 'risk',
      conversationClient,
    });
    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-canonical');

    expect(engine.start({
      text: 'hello canonical',
      attachments: [],
      sessionId: 'session-canonical',
    })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForEngineIdle(engine);

    expect(conversationClient.getSurface).toHaveBeenCalledOnce();
    expect(conversationClient.streamTurn).toHaveBeenCalledOnce();
    expect(calls).toEqual([]);
    expect(useMessageStore.getState().messages).toContainEqual(expect.objectContaining({
      itemId: 'canonical-answer',
      content: 'canonical answer',
    }));
  });

  it('keeps one transcript owner when canonical and durable run projections overlap', () => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    const result = canonicalResult();

    dispatchRunEventToStores({
      type: 'stream_event',
      sessionId: 'session-canonical',
      event: {
        EventId: 'legacy-final-before-canonical',
        EventType: 'assistant_message',
        SessionId: 'session-canonical',
        InvocationId: 'run-canonical',
        SeqId: 10,
        Content: { parts: [{ text: 'canonical answer' }] },
      },
    });
    dispatchRunEventToStores({
      type: 'conversation_snapshot',
      sessionId: 'session-canonical',
      result,
    });
    dispatchRunEventToStores({
      type: 'stream_event',
      sessionId: 'session-canonical',
      event: {
        EventId: 'legacy-final-after-canonical',
        EventType: 'assistant_message',
        SessionId: 'session-canonical',
        InvocationId: 'run-canonical',
        SeqId: 11,
        Content: { parts: [{ text: 'canonical answer' }] },
      },
    });

    const answers = useMessageStore.getState().messages.filter(
      (message) => message.role === 'model' && message.content === 'canonical answer',
    );
    expect(answers).toHaveLength(1);
    expect(answers[0]).toMatchObject({
      eventType: 'conversation_item_v1',
      runId: 'run-canonical',
      itemId: 'canonical-answer',
    });
  });

  it('replaces only the optimistic user row when canonical input arrives', () => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    useMessageStore.getState().setMessages([
      { id: 'historical-user', role: 'user', content: 'older prompt', timestamp: 1 },
      { id: 'historical-answer', role: 'model', content: 'older answer', timestamp: 2 },
      {
        id: 'optimistic-user',
        role: 'user',
        content: 'new prompt',
        timestamp: 3,
        eventType: 'optimistic_user_message',
      },
      {
        id: 'optimistic-assistant',
        role: 'model',
        content: '',
        timestamp: 4,
        eventType: 'optimistic_assistant_placeholder',
      },
    ]);

    dispatchRunEventToStores({
      type: 'conversation_snapshot',
      sessionId: 'session-canonical',
      result: canonicalResultWithUser('new prompt'),
    });

    expect(useMessageStore.getState().messages.map((message) => message.content)).toEqual([
      'older prompt',
      'older answer',
      'new prompt',
      'canonical answer',
    ]);
  });

  it.each([true, false])('keeps queued user echoes when canonical snapshots repeat (input item: %s)', (hasInputItem) => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    useMessageStore.getState().setMessages([
      { id: 'first-input', role: 'user', content: 'first question', timestamp: 1, eventType: 'optimistic_user_message' },
      { id: 'second-input', role: 'user', content: 'second question', timestamp: 2, eventType: 'optimistic_user_message' },
      { id: 'third-input', role: 'user', content: 'third question', timestamp: 3, eventType: 'optimistic_user_message' },
    ]);
    const result = hasInputItem ? canonicalResultWithUser('first question') : canonicalResult();
    for (let update = 0; update < 3; update++) {
      dispatchRunEventToStores({ type: 'conversation_snapshot', sessionId: 'session-canonical',
        optimisticMessageId: 'first-input', result });
      expect(useMessageStore.getState().messages.map(message => message.content)).toEqual([
        'first question', 'canonical answer', 'second question', 'third question',
      ]);
    }
  });

  it('reconciles the live question with its inbox row when history returns after a stream snapshot', () => {
    const store = useMessageStore.getState();
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    const input = { id: 'local', role: 'user' as const, content: 'repeat', timestamp: 1,
      eventType: 'optimistic_user_message', commandId: 'accepted', invocationId: 'wire' };
    const queued = { ...input, id: 'queued', commandId: 'other', invocationId: undefined };
    store.setMessages([input, queued]);
    dispatchRunEventToStores({ type: 'conversation_snapshot', sessionId: 'session-canonical',
      optimisticMessageId: input.id, replacesInvocationId: 'wire', result: canonicalResult() });
    const admitted = { ...input, id: 'inbox:accepted', eventType: 'user_message', invocationId: undefined };
    const live = useMessageStore.getState().messages;
    const restored = mergeHistoryWithLive([admitted], [input, queued], live);
    expect(restored.filter(row => row.role === 'user').map(row => row.id)).toEqual([admitted.id, queued.id]);
    expect(restored.map(row => row.content)).toEqual(['repeat', 'canonical answer', 'repeat']);
  });

  it('keeps an earlier local question attached to its own run during another run replay', () => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    useMessageStore.getState().setMessages([{ id: 'prior', role: 'user', content: 'earlier turn',
      timestamp: 1, invocationId: 'prior-run', eventType: 'optimistic_user_message' }]);
    dispatchRunEventToStores({ type: 'conversation_snapshot', sessionId: 'session-canonical', result: canonicalResult() });
    expect(useMessageStore.getState().messages[0]).toMatchObject({ id: 'prior', invocationId: 'prior-run' });
  });

  it('preserves the restored question and queued turn when replay replaces the wire reply', () => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    useMessageStore.getState().setMessages([
      { id: 'prior-answer', role: 'model', content: 'canonical answer', timestamp: 1, runId: 'earlier' },
      { id: 'persisted-input', role: 'user', content: 'question', timestamp: 2, invocationId: 'run-canonical' },
      { id: 'runtime-partial', role: 'model', content: 'partial', timestamp: 3, runId: 'run-canonical' },
      { id: 'wire:assistant', role: 'model', content: 'longer partial', timestamp: 4, invocationId: 'wire' },
      { id: 'queued', role: 'user', content: 'another question', timestamp: 5, eventType: 'optimistic_user_message' },
    ]);
    for (let update = 0; update < 2; update++) {
      dispatchRunEventToStores({ type: 'conversation_snapshot', sessionId: 'session-canonical',
        optimisticMessageId: 'superseded-optimistic-input', replacesInvocationId: 'wire', result: canonicalResult() });
      expect(useMessageStore.getState().messages.map(message => message.id)).toEqual([
        'prior-answer', 'persisted-input', expect.stringContaining('canonical-answer'), 'queued',
      ]);
    }
  });

  it('reuses the pending assistant row for the first legacy stream event', () => {
    useSessionStore.getState().setCurrentSessionId('session-pending-assistant');
    useMessageStore.getState().setMessages([
      {
        id: 'optimistic-assistant',
        role: 'model',
        content: '',
        timestamp: 1,
        eventType: 'optimistic_assistant_placeholder',
      },
    ]);

    dispatchRunEventToStores({
      type: 'assistant_message_created',
      sessionId: 'session-pending-assistant',
      messageId: 'assistant-live',
      invocationId: 'run-live',
    });

    expect(useMessageStore.getState().messages).toEqual([
      expect.objectContaining({
        id: 'assistant-live',
        role: 'model',
        invocationId: 'run-live',
        eventType: undefined,
      }),
    ]);
  });

  it('does not erase historical user rows when a canonical snapshot has no optimistic row', () => {
    useSessionStore.getState().setCurrentSessionId('session-canonical');
    useMessageStore.getState().setMessages([
      { id: 'historical-user', role: 'user', content: 'older prompt', timestamp: 1 },
      { id: 'historical-answer', role: 'model', content: 'older answer', timestamp: 2 },
    ]);

    dispatchRunEventToStores({
      type: 'conversation_snapshot',
      sessionId: 'session-canonical',
      result: canonicalResultWithUser('new prompt'),
    });

    expect(useMessageStore.getState().messages.map((message) => message.content)).toEqual([
      'older prompt',
      'older answer',
      'new prompt',
      'canonical answer',
    ]);
  });

  it('keeps the existing Responses path only when the conversation surface endpoint is absent', async () => {
    const calls: Record<string, unknown>[] = [];
    const conversationClient: ConversationClient = {
      getSurface: vi.fn(async () => {
        throw new ConversationClientError(
          'conversation_http_error',
          'not found',
          { status: 404 },
        );
      }),
      streamTurn: vi.fn(),
    };
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({
      agentId: 'agent-legacy',
      apiFormats: ['responses'],
      agentFramework: 'codex',
      selectedModel: '',
      thinkingMode: 'auto',
      conversationClient,
    });

    expect(engine.start({
      text: 'legacy request',
      attachments: [],
      sessionId: 'session-canonical',
    })).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);

    expect(conversationClient.streamTurn).not.toHaveBeenCalled();
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ AgentId: 'agent-legacy' });
  });

  it('fails closed for a declared or unhealthy canonical path instead of bypassing it', async () => {
    const calls: Record<string, unknown>[] = [];
    const surface = {
      ...CANONICAL_SURFACE,
      inputs: [{ name: 'text', mode: 'native' as const }],
    };
    const conversationClient: ConversationClient = {
      getSurface: vi.fn(async () => ({ buildId: 'build-canonical', surface })),
      streamTurn: vi.fn(async (options) => {
        preflightConversationInput(surface, options.input);
        return canonicalResult();
      }),
    };
    const engine = createRunEngine(createApiFacade(calls));
    const errors: Error[] = [];
    engine.updateConfig({
      agentId: 'agent-canonical',
      apiFormats: ['responses'],
      agentFramework: 'codex',
      selectedModel: '',
      thinkingMode: 'auto',
      conversationClient,
    });
    engine.subscribe((event) => {
      if (event.type === 'error') errors.push(event.error);
    });

    expect(engine.start({
      text: 'make a plan',
      attachments: [],
      executionMode: 'plan',
      sessionId: 'session-canonical',
    })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForEngineIdle(engine);

    expect(calls).toEqual([]);
    expect(errors).toEqual([expect.objectContaining({
      code: 'conversation_input_unsupported',
      capability: 'plan',
    })]);

    const unhealthy: ConversationClient = {
      getSurface: vi.fn(async () => {
        throw new ConversationClientError(
          'conversation_http_error',
          'unavailable',
          { status: 503 },
        );
      }),
      streamTurn: vi.fn(),
    };
    const unhealthyEngine = createRunEngine(createApiFacade(calls));
    unhealthyEngine.updateConfig({
      agentId: 'agent-canonical',
      apiFormats: ['responses'],
      agentFramework: 'codex',
      selectedModel: '',
      thinkingMode: 'auto',
      conversationClient: unhealthy,
    });
    expect(unhealthyEngine.start({
      text: 'must not bypass',
      attachments: [],
      sessionId: 'session-canonical',
    })).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 0));
    await waitForEngineIdle(unhealthyEngine);
    expect(calls).toEqual([]);
    expect(unhealthy.streamTurn).not.toHaveBeenCalled();
  });

  it('projects AG-UI approval resolution without reviving the pending card', () => {
    useSessionStore.getState().setCurrentSessionId('session-1');

    dispatchRunEventToStores({
      type: 'approval_requested',
      sessionId: 'session-1',
      messageId: 'message-1',
      approvalRequestId: 'approval-1',
      protocol: 'ag-ui',
      name: 'write_file',
      args: '{"path":"/tmp/x.txt"}',
      message: 'Approve?',
    });
    dispatchRunEventToStores({
      type: 'approval_resolved',
      sessionId: 'session-1',
      approvalRequestId: 'approval-1',
      decision: 'approved',
    });
    dispatchRunEventToStores({
      type: 'approval_requested',
      sessionId: 'session-1',
      messageId: 'message-1',
      approvalRequestId: 'approval-1',
      protocol: 'ag-ui',
      name: 'write_file',
      args: '{"path":"/tmp/x.txt"}',
      message: 'Approve?',
    });

    expect(useMessageStore.getState().messages[0].tools?.['approval-1']).toMatchObject({
      approvalRequestId: 'approval-1',
      approvalProtocol: 'ag-ui',
      approvalStatus: 'approved',
      status: 'running',
    });
  });

  it('keeps an approval audit after the approved tool later reports an execution failure', () => {
    useSessionStore.getState().setCurrentSessionId('session-approval-error');

    dispatchRunEventToStores({
      type: 'tool_upsert',
      sessionId: 'session-approval-error',
      messageId: 'message-approval-error',
      name: 'web_search',
      args: '{"query":"latest AI news"}',
      status: 'paused',
      extra: {
        approvalRequestId: 'approval-web-search',
        approvalProtocol: 'responses',
      },
    });
    dispatchRunEventToStores({
      type: 'tool_result',
      sessionId: 'session-approval-error',
      messageId: 'message-approval-error',
      name: 'web_search',
      output: '{"ok":false,"error":"request rejected"}',
    });
    // AG-UI sends this audit event after its resumed turn has already emitted
    // tool output. The acknowledgement must not erase that real outcome.
    dispatchRunEventToStores({
      type: 'approval_resolved',
      sessionId: 'session-approval-error',
      approvalRequestId: 'approval-web-search',
      decision: 'approved',
    });

    const message = useMessageStore.getState().messages[0];
    expect(message.tools?.web_search).toMatchObject({
      approvalStatus: 'approved',
      status: 'error',
    });
    expect(message.blocks?.find((block) => block.type === 'tool')).toMatchObject({
      toolName: 'web_search',
      status: 'error',
      extra: expect.objectContaining({ approvalStatus: 'approved' }),
    });
  });

  it('keeps canonical structured input actionable when its Responses stream becomes incomplete', async () => {
    const calls: Record<string, unknown>[] = [];
    const frame = { family: 'interaction', event_type: 'interaction.requested', seq: 25,
      session_id: 'session-input', run_id: 'durable-run', payload: {
        interaction_id: 'input-1', kind: 'structured_input', revision: 1,
        request: { kind: 'structured_input', request_schema: {
          type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] } },
      } };
    const engine = createRunEngine({ ...createApiFacade(calls), async runAgent() {
      calls.push({ stream: 'canonical-input' });
      return new ReadableStream<Uint8Array>({ start(controller) {
        controller.enqueue(new TextEncoder().encode('event: interaction.requested\ndata: '
          + JSON.stringify(frame) + '\n\nevent: response.incomplete\ndata: {}\n\n'));
        controller.close();
      } });
    } });
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'],
      agentFramework: '', selectedModel: '', thinkingMode: 'auto' });
    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-input');
    expect(engine.start({ text: 'request input', attachments: [], sessionId: 'session-input' })).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);
    expect(sharedInteractionStore.get('session-input', 'input-1')).toMatchObject({
      source: 'interaction_v1', sessionId: 'session-input', runId: 'durable-run',
      kind: 'structured_input', status: 'pending', requestSchema: frame.payload.request.request_schema,
    });
    expect(useMessageStore.getState().messages.some(message => message.role === 'system')).toBe(false);
  });

  it('keeps a Responses approval in tool history and mirrors it into the composer interaction queue', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async runAgent() {
        calls.push({ stream: 'approval' });
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'event: response.output_item.done\n'
              + 'data: {"item":{"id":"approval-1","type":"mcp_approval_request","name":"web_search","arguments":"{\\"query\\":\\"AI news\\"}"}}\n\n'
              + 'event: response.incomplete\n'
              + 'data: {}\n\n',
            ));
            controller.close();
          },
        });
      },
    });
    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: '',
      selectedModel: '',
      thinkingMode: 'auto',
    });
    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-inline-approval');

    expect(engine.start({ text: 'search the web', attachments: [], sessionId: 'session-inline-approval' })).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);

    expect(useMessageStore.getState().messages.some((message) => message.role === 'system')).toBe(false);
    expect(useMessageStore.getState().messages.at(-1)?.tools?.web_search).toMatchObject({
      approvalStatus: 'pending',
      status: 'paused',
    });
    expect(Object.keys(useMessageStore.getState().messages.at(-1)?.tools || {})).toEqual(['web_search']);
    expect(sharedInteractionStore.get('session-inline-approval', 'approval-1')).toMatchObject({
      source: 'responses',
      interactionId: 'approval-1',
      sessionId: 'session-inline-approval',
      status: 'pending',
      title: '审批：web_search',
    });
  });

  it('projects a live AG-UI approval into a fresh assistant row after a session switch', () => {
    useSessionStore.getState().setCurrentSessionId('session-before');
    dispatchRunEventToStores({
      type: 'assistant_message_created',
      sessionId: 'session-before',
      messageId: 'assistant-before',
    });

    // Loading a different session clears the visible transcript but must not
    // leave a module-level assistant marker that drops its first live event.
    useMessageStore.getState().setMessages([]);
    useSessionStore.getState().setCurrentSessionId('session-live');
    dispatchRunEventToStores({
      type: 'approval_requested',
      sessionId: 'session-live',
      messageId: 'assistant-live',
      approvalRequestId: 'approval-live',
      protocol: 'ag-ui',
      name: 'run_command',
      args: '{"command":"pwd"}',
      message: 'Approval required',
    });

    expect(useMessageStore.getState().messages).toEqual([
      expect.objectContaining({
        id: 'assistant-live',
        tools: {
          'approval-live': expect.objectContaining({
            approvalStatus: 'pending',
            approvalProtocol: 'ag-ui',
          }),
        },
      }),
    ]);
  });

  it('publishes the durable AG-UI identity to the original owner and cached input before approval recovery', async () => {
    const api = createApiFacade([]);
    vi.stubGlobal('fetch', vi.fn(async (_url, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const events = [
        { type: 'RUN_STARTED', threadId: body.threadId, runId: body.runId },
        { type: 'CUSTOM', name: 'ksadk.session_event', value: { family: 'interaction', family_version: 1,
          session_id: body.threadId, run_id: 'durable-approval-run', seq: 1, event_id: 'wait-request',
          event_type: 'interaction.requested', payload: {} } },
        { type: 'RUN_FINISHED', threadId: body.threadId, runId: body.runId, outcome: { type: 'interrupt',
          interrupts: [{id:'wait', reason:'approval', metadata:{interaction_v1:true,run_id:'durable-approval-run'}}] } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
        {headers:{'content-type':'text/event-stream'}});
    }));
    const engine = createRunEngine(api);
    engine.updateConfig({agentId:'a',apiFormats:['responses'],agentFramework:'langgraph',selectedModel:'',thinkingMode:'auto',
      kernelCommandEventsEnabled:true,hostedChatTransport:{Protocol:'ag-ui',Runtime:'copilotkit',Endpoint:'/agui',Version:'1.0',
        Capabilities:{A2UI:true,Interrupt:true,Cancel:true}}});
    const onInvocationCreated = vi.fn();
    engine.start({sessionId:'session',text:'approve once',attachments:[],onInvocationCreated});
    await waitForEngineIdle(engine);
    expect(onInvocationCreated).toHaveBeenCalledTimes(2);
    expect(onInvocationCreated).toHaveBeenLastCalledWith('durable-approval-run');
    expect(engine.activeInvocationId).toBe('durable-approval-run');
  });

  it.each([
    ['empty', 'completed'], ['disconnect', 'completed'], ['early EOF', 'completed'],
    ['disconnect', 'awaiting-input'], ['early EOF', 'awaiting-input'], ['early EOF', 'cancelled'],
  ] as const)('replays the admitted AG-UI command after %s to %s', async (failure, outcome) => {
    const warn = vi.spyOn(console, 'warn');
    const sessionId = 'session-agui-replay';
    const commandId = 'admitted-agui-command';
    const runId = 'original-runtime-run';
    const encode = (event: Record<string, unknown>) =>
      new TextEncoder().encode(`data: ${JSON.stringify(event)}\n\n`);
    let stream: ReadableStreamDefaultController<Uint8Array>;
    const fetchMock = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { stream = controller; },
    }), {
      headers: { 'content-type': 'text/event-stream', 'X-AgentEngine-AGUI-Command-Id': commandId },
    }));
    vi.stubGlobal('fetch', fetchMock);
    const api = createApiFacade([]);
    api.subscribeSessionEvents = vi.fn(async () => new ReadableStream({
      start(controller) {
        controller.enqueue(encode({ seq: 4, family: 'runtime', event_type: 'run.started', run_id: runId, session_id: sessionId }));
        if (outcome === 'awaiting-input' && failure === 'early EOF') {
          // ADK can signal the wait before any Interaction/v1 record is available.
          controller.enqueue(encode({ seq: 8, family: 'runtime', event_type: 'run.interrupted',
            run_id: runId, session_id: sessionId, reason: 'input_required' }));
        } else if (outcome === 'awaiting-input') {
          controller.enqueue(encode({ seq: 6, family: 'interaction', event_type: 'interaction.requested',
            run_id: runId, session_id: sessionId, interaction_id: 'replayed-wait', kind: 'approval', revision: 1 }));
          controller.enqueue(encode({ seq: 8, family: 'runtime', event_type: 'run.interrupted',
            run_id: runId, session_id: sessionId, interaction_id: 'replayed-wait' }));
        } else {
          controller.enqueue(encode({ seq: 8, family: 'runtime', event_type: 'run.' + outcome,
            run_id: runId, session_id: sessionId }));
        }
        controller.close();
      },
    }));
    const engine = createRunEngine(api);
    engine.updateConfig({
      agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', kernelCommandEventsEnabled: true,
      hostedChatTransport: {
        Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      },
    });
    const onCommandAdmitted = vi.fn();
    const onRecovered = vi.fn();
    const onSettled = vi.fn();
    const onInvocationCreated = vi.fn();
    const events: RunEvent[] = [];
    engine.subscribe(event => events.push(event));
    engine.start({ sessionId, text: 'Keep the original run', attachments: [], onCommandAdmitted,
      onRecovered, onSettled, onInvocationCreated });
    await vi.waitFor(() => expect(onCommandAdmitted).toHaveBeenCalledWith(commandId));
    if (failure !== 'empty') {
      stream!.enqueue(encode({ type: 'RUN_STARTED', threadId: sessionId,
        runId: onInvocationCreated.mock.calls[0][0] }));
    }
    if (failure === 'disconnect') stream!.error(new TypeError('network lost'));
    else stream!.close();
    await waitForEngineIdle(engine);
    expect(events.filter(e => e.type === 'stream_ended' && e.notice)).toEqual([]);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(api.subscribeSessionEvents).toHaveBeenCalledExactlyOnceWith(
      sessionId, 0, { commandId, signal: expect.any(AbortSignal) },
    );
    expect(onInvocationCreated).toHaveBeenLastCalledWith(runId);
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('Invalid transition'));
    if (outcome === 'completed') expect(onRecovered).toHaveBeenCalledExactlyOnceWith(sessionId, runId);
    else expect(onRecovered).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, outcome);
    if (outcome === 'awaiting-input') {
      expect(events.filter(event => event.type === 'terminal')).toHaveLength(0);
      expect(events.filter(event => event.type === 'activity').at(-1)).toMatchObject({ status: 'waiting' });
      expect(events.filter(event => event.type === 'stream_ended')).toHaveLength(1);
    }
  });

  it('does not replace a durable AG-UI answer with an earlier command replay cursor', () => {
    const current = { ...canonicalResult(), cursor: 23 };
    const wire = { runId: current.runId, messageId: 'wire', replay: current };
    const rows = [{ id: 'answer', role: 'model' as const, content: 'already visible', timestamp: 1, runId: current.runId }];
    useMessageStore.getState().setMessages(rows);
    const apply = (cursor: number) => dispatchRunEventToStores({ type: 'conversation_snapshot',
      sessionId: 'session-canonical', result: { ...canonicalResult(), cursor }, replacesInvocationId: 'wire' },
    { visible: true, wire });
    apply(10);
    expect(wire.replay).toBe(current);
    expect(useMessageStore.getState().messages).toEqual(rows);
    apply(24);
    expect(wire.replay.cursor).toBe(24);
    expect(useMessageStore.getState().messages.map(row => row.content)).toEqual(['canonical answer']);
  });

  it.each(['completed', 'awaiting-input'] as const)('keeps one durable AG-UI reader across navigation until %s', async outcome => {
    const sessionId = 'session';
    const api = createApiFacade([]);
    api.subscribeSessionEvents = vi.fn();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const push = (event: object) => stream.enqueue(new TextEncoder().encode('data: ' + JSON.stringify(event) + '\n\n'));
    const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line)).filter(row => row.kind === 'runtime_event').map(row => row.payload);
    const publish = (start: number, end: number) => {
      for (const frame of frames.slice(start, end)) push({ type: 'CUSTOM', name: 'ksadk.session_event', value: {
        family: 'runtime', family_version: 2, session_id: sessionId, event_id: frame.event_id,
        event_type: frame.event_type, run_id: frame.run_id, seq: frame.seq, payload: frame,
      } });
    };
    const fetch = vi.fn(async () => new Response(new ReadableStream({ start(c) { stream = c; } }),
      { headers: { 'content-type': 'text/event-stream', 'X-AgentEngine-AGUI-Command-Id': 'admitted' } }));
    vi.stubGlobal('fetch', fetch);
    useSessionStore.getState().setCurrentSessionId(sessionId);
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', kernelCommandEventsEnabled: true, kernelSessionEventsEnabled: true,
      presentationProfile: 'agent-block-v1',
      hostedChatTransport: { Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true, SessionEventReplay: true } } });
    const onSettled = vi.fn();
    engine.start({ sessionId, text: 'Check the rollout', attachments: [], onSettled });
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledOnce());
    const runId = engine.activeInvocationId;
    push({ type: 'RUN_STARTED', threadId: sessionId, runId });
    publish(0, 9);
    await vi.waitFor(() => expect(engine.activeInvocationId).toBe('root-run-1'));
    useSessionStore.getState().setCurrentSessionId('other');
    publish(9, 13);
    await vi.waitFor(() => expect(engine.activeResponsesStream?.replay?.cursor).toBe(13));
    useSessionStore.getState().setCurrentSessionId(sessionId);
    const rows = restoreResponsesTranscript([], [], engine.activeResponsesStream);
    expect(rows.filter(row => row.agentBlock)).toHaveLength(1);
    expect(JSON.stringify(rows)).toContain('query_metrics');
    if (outcome === 'completed') {
      publish(13, frames.length);
      push({ type: 'RUN_FINISHED', threadId: sessionId, runId, outcome: { type: 'success' } });
    } else {
      push({ type: 'RUN_FINISHED', threadId: sessionId, runId, outcome: {
        type: 'interrupt', interrupts: [{ id: 'confirm', reason: 'approval',
          metadata: { interaction_v1: true, run_id: 'root-run-1' } }],
      } });
    }
    stream.close();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, outcome));
    expect(engine.activeResponsesStream).toBeUndefined();
    expect(api.subscribeSessionEvents).not.toHaveBeenCalled();
    expect(fetch).toHaveBeenCalledOnce();
  });

  it.each(['before admission', 'after admission', 'no replay capability'] as const)(
    'keeps one AG-UI observer across repeated navigation (%s)', async timing => {
      const sessionId = 'session-switch';
      const commandId = 'command-switch';
      const physicalRun = 'durable-run';
      const encode = (frame: object) => new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`);
      useSessionStore.getState().setCurrentSessionId(sessionId);
      let admit!: () => void;
      const responseGate = new Promise<void>(resolve => { admit = resolve; });
      let body!: ReadableStreamDefaultController<Uint8Array>;
      const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) => {
        await responseGate;
        return new Response(new ReadableStream({ start(controller) {
          body = controller;
          init?.signal?.addEventListener('abort', () => controller.error(new DOMException('Detached', 'AbortError')), { once: true });
        } }), { headers: { 'content-type': 'text/event-stream', 'X-AgentEngine-AGUI-Command-Id': commandId } });
      });
      vi.stubGlobal('fetch', fetchMock);
      const calls: Record<string, unknown>[] = [];
      const api = createApiFacade(calls);
      api.subscribeSessionEvents = vi.fn(async () => new ReadableStream({ start(controller) {
        controller.enqueue(encode({ seq: 7, family: 'runtime', event_type: 'run.completed', run_id: physicalRun, session_id: sessionId }));
        controller.close();
      } }));
      const engine = createRunEngine(api);
      engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
        selectedModel: '', thinkingMode: 'auto', kernelCommandEventsEnabled: true,
        hostedChatTransport: { Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
          Capabilities: { A2UI: true, Interrupt: true, Cancel: true, SessionEventReplay: timing !== 'no replay capability' } } });
      const onCommandAdmitted = vi.fn();
      const onInvocationCreated = vi.fn();
      const onSettled = vi.fn();
      engine.start({ sessionId, text: 'Check the rollout', attachments: [], onCommandAdmitted, onInvocationCreated, onSettled });
      await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
      const switchTwice = () => {
        for (let i = 0; i < 2; i++) {
          useSessionStore.getState().setCurrentSessionId('other');
          useSessionStore.getState().setCurrentSessionId(sessionId);
        }
      };
      if (timing === 'before admission') switchTwice();
      admit();
      await vi.waitFor(() => expect(onCommandAdmitted).toHaveBeenCalledWith(commandId));
      if (timing !== 'before admission') switchTwice();
      if (timing === 'no replay capability') {
        const runId = onInvocationCreated.mock.calls[0][0];
        body.enqueue(encode({ type: 'RUN_STARTED', threadId: sessionId, runId }));
        body.enqueue(encode({ type: 'RUN_FINISHED', threadId: sessionId, runId }));
        body.close();
        expect(api.subscribeSessionEvents).not.toHaveBeenCalled();
      } else {
        await vi.waitFor(() => expect(api.subscribeSessionEvents).toHaveBeenCalledExactlyOnceWith(
          sessionId, 0, { commandId, signal: expect.any(AbortSignal) }));
        expect(onInvocationCreated).toHaveBeenLastCalledWith(physicalRun);
      }
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, 'completed'));
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(calls).toEqual([]);
    },
  );

  it('settles session streaming when AG-UI finishes with an approval interrupt', async () => {
    const absentConversationClient: ConversationClient = {
      getSurface: vi.fn(async () => {
        throw new ConversationClientError(
          'conversation_http_error',
          'not found',
          { status: 404 },
        );
      }),
      streamTurn: vi.fn(),
    };
    const fetchMock = vi.fn(async () => new Response(
      [
        'data: {"type":"RUN_STARTED","threadId":"session-approval","runId":"run-approval"}',
        '',
        'data: {"type":"RUN_FINISHED","threadId":"session-approval","runId":"run-approval","outcome":{"type":"interrupt","interrupts":[{"id":"approval-1","reason":"tool","message":"Approval required","toolCallId":"approval-1"}]}}',
        '',
      ].join('\n'),
      { headers: { 'content-type': 'text/event-stream' } },
    ));
    vi.stubGlobal('fetch', fetchMock);
    useSessionStore.getState().setCurrentSessionId('session-approval');
    const engine = createRunEngine(createApiFacade([]));
    engine.subscribe(dispatchRunEventToStores);
    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
      conversationClient: absentConversationClient,
      hostedChatTransport: {
        Protocol: 'ag-ui',
        Runtime: 'copilotkit',
        Endpoint: '/agentengine/agui',
        Version: '0.1.19',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      },
    });

    const onSettled = vi.fn();
    expect(engine.start({ onSettled, text: 'run command', attachments: [], sessionId: 'session-approval' })).toBe(true);
    for (let attempt = 0; attempt < 20 && fetchMock.mock.calls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(absentConversationClient.getSurface).toHaveBeenCalledOnce();
    expect(absentConversationClient.streamTurn).not.toHaveBeenCalled();
    await waitForEngineIdle(engine);

    expect(useStreamingStore.getState().getSessionActivity('session-approval')).toMatchObject({
      status: 'waiting',
      phase: '等待人工确认',
    });
    expect(useStreamingStore.getState().isSessionStreaming('session-approval')).toBe(false);
    expect(useMessageStore.getState().messages[0].tools?.['approval-1']).toMatchObject({
      approvalStatus: 'pending',
      approvalProtocol: 'ag-ui',
    });
    expect(onSettled).toHaveBeenCalledExactlyOnceWith('session-approval', 'awaiting-input');
  });

  it('starts another AG-UI turn after SubmitInteraction resolves the original wait', async () => {
    const sessionId = 'session-canonical-next-turn';
    sharedInteractionStore.clearSession(sessionId);
    const fetchMock = vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      const events = [
        { type: 'RUN_STARTED', threadId: sessionId, runId: body.runId },
        { type: 'RUN_FINISHED', threadId: sessionId, runId: body.runId, outcome: fetchMock.mock.calls.length === 1
          ? { type: 'interrupt', interrupts: [{ id: 'canonical-wait', reason: 'structured_input',
            metadata: { interaction_v1: true, revision: 1, run_id: 'original-run' } }] }
          : { type: 'success' } },
      ];
      return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''),
        { headers: { 'content-type': 'text/event-stream' } });
    });
    vi.stubGlobal('fetch', fetchMock);
    useSessionStore.getState().setCurrentSessionId(sessionId);
    const engine = createRunEngine(createApiFacade([]));
    engine.subscribe(dispatchRunEventToStores);
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', hostedChatTransport: {
        Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      } });
    expect(engine.start({ text: 'first question', attachments: [], sessionId })).toBe(true);
    await waitForEngineIdle(engine);
    sharedInteractionStore.upsert(interactionFromSessionEvent({ family: 'interaction', session_id: sessionId,
      run_id: 'original-run', event_type: 'interaction.resolved',
      payload: { interaction_id: 'canonical-wait', revision: 2 } })!);
    expect(engine.start({ text: 'next question', attachments: [], sessionId })).toBe(true);
    await waitForEngineIdle(engine);
    expect(fetchMock).toHaveBeenCalledTimes(2);
    sharedInteractionStore.clearSession(sessionId);
  });

  it.each([false, true])('resumes a rehydrated AG-UI approval after preference changes: %s', async responsesPreferred => {
    const fetchCalls: Array<{ url: string; body: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit) => {
      fetchCalls.push({ url, body: JSON.parse(String(init.body)) as Record<string, unknown> });
      return new Response(
        [
          'data: {"type":"RUN_STARTED","threadId":"session-history","runId":"run-resume"}',
          '',
          'data: {"type":"RUN_FINISHED","threadId":"session-history","runId":"run-resume","outcome":{"type":"success"}}',
          '',
        ].join('\n'),
        { headers: { 'content-type': 'text/event-stream' } },
      );
    }));
    const engine = createRunEngine(createApiFacade([]));
    const resolved: string[] = [];
    engine.subscribe((event) => {
      if (event.type === 'approval_resolved') resolved.push(event.approvalRequestId);
    });
    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
      ...(responsesPreferred ? { hostedChatTransport: {
        Protocol: 'responses' as const, Runtime: 'ksadk', Endpoint: '/v1/responses', Version: 'v1',
        Capabilities: { A2UI: false, Interrupt: true, Cancel: true },
      } } : {}),
      [responsesPreferred ? 'aguiResumeTransport' : 'hostedChatTransport']: {
        Protocol: 'ag-ui',
        Runtime: 'copilotkit',
        Endpoint: '/agentengine/agui',
        Version: '0.1.19',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      },
    });

    const accepted = engine.resumeAguiInterrupt({
      sessionId: 'session-history',
      interruptId: 'approval-history-1',
      status: 'resolved',
      payload: { decision: 'approve' },
    });

    expect(accepted).toBe(true);
    for (let attempt = 0; attempt < 20 && fetchCalls.length === 0; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }
    await waitForEngineIdle(engine);

    expect(fetchCalls).toEqual([
      expect.objectContaining({
        url: '/agentengine/agui',
        body: expect.objectContaining({
          threadId: 'session-history',
          resume: [{
            interruptId: 'approval-history-1',
            status: 'resolved',
            payload: { decision: 'approve' },
          }],
        }),
      }),
    ]);
    expect(resolved).toEqual(['approval-history-1']);
  });

  it.each(['rejected', 'next-wait', 'incomplete', 'cancelled'] as const)('confirms native AG-UI submission from the stream: %s', async scenario => {
    const sessionId = 'typed-confirmation';
    sharedInteractionStore.clearSession(sessionId);
    sharedInteractionStore.upsert(interactionFromAguiInterrupt({
      interruptId: 'old-wait', sessionId, runId: 'original-run', requestSchema: { type: 'integer' },
    })!);
    sharedInteractionStore.markResolving(sessionId, 'old-wait');
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      expect(body.resume[0].payload).toBe(3);
      const frames: Array<Record<string, unknown>> = [{ type: 'RUN_STARTED', threadId: sessionId, runId: body.runId }];
      if (scenario === 'cancelled') frames.push({ type: 'RUN_FINISHED', threadId: sessionId, runId: body.runId,
        outcome: { type: 'cancelled' }, result: { status: 'cancelled' } });
      else if (scenario !== 'incomplete') frames.push({ type: 'RUN_FINISHED', threadId: sessionId, runId: body.runId,
        outcome: { type: 'interrupt', interrupts: [{
          id: scenario === 'rejected' ? 'old-wait' : 'new-wait', reason: 'structured_input',
          message: 'Enter an integer', responseSchema: { type: 'integer' },
        }] } });
      return new Response(frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join(''), {
        headers: { 'content-type': 'text/event-stream' },
      });
    }));
    const engine = createRunEngine(createApiFacade([]));
    const events: RunEvent[] = [];
    engine.subscribe(event => { events.push(event); dispatchRunEventToStores(event, { visible: true }); });
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', hostedChatTransport: {
        Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      } });
    const onSettled = vi.fn();
    expect(engine.resumeAguiInterrupt({ sessionId, interruptId: 'old-wait', status: 'resolved', payload: 3, onSettled })).toBe(true);
    await waitForEngineIdle(engine);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, scenario === 'incomplete' ? 'unknown'
      : scenario === 'cancelled' ? 'cancelled' : 'awaiting-input');
    const old = sharedInteractionStore.get(sessionId, 'old-wait')!;
    if (scenario === 'rejected') {
      expect(old.status).toBe('failed');
      expect(old.requestSchema).toEqual({ type: 'integer' });
    } else if (scenario === 'next-wait') {
      expect(old.status).toBe('resolved');
      expect(old.outcome).toBe('submitted');
      expect(sharedInteractionStore.get(sessionId, 'new-wait')?.kind).toBe('structured_input');
      expect(sharedInteractionStore.get(sessionId, 'new-wait')?.status).toBe('pending');
    } else if (scenario === 'cancelled') {
      expect(old.outcome).toBe('cancelled');
      expect(events.filter(e => e.type === 'terminal')).toMatchObject([{ status: 'cancelled' }]);
    } else {
      expect(old.status).toBe('resolving');
    }
    expect(events.filter(event => event.type === 'approval_resolved')).toHaveLength(
      scenario === 'next-wait' || scenario === 'cancelled' ? 1 : 0);
    sharedInteractionStore.clearSession(sessionId);
  });

  it.each([false, true])('stops an active AG-UI request without turning abort into a failure (resume %s)', async resume => {
    const api = createApiFacade([]);
    api.cancelRun = vi.fn(api.cancelRun);
    const sessionId = 'stop-agui';
    const fetchMock = vi.fn((_url: string, init: RequestInit) => new Promise<Response>((_, reject) => {
      init.signal?.addEventListener('abort', () => reject(new DOMException('stopped', 'AbortError')), { once: true });
    }));
    vi.stubGlobal('fetch', fetchMock);
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    engine.subscribe(e => events.push(e));
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', hostedChatTransport: {
        Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      } });
    const onSettled = vi.fn();
    if (resume) engine.resumeAguiInterrupt({ sessionId, interruptId: 'wait', status: 'resolved', payload: true, onSettled });
    else engine.start({ sessionId, text: 'continue', attachments: [], onSettled });
    await vi.waitFor(() => expect(fetchMock).toHaveBeenCalledOnce());
    const runId = JSON.parse(String(fetchMock.mock.calls[0][1].body)).runId;
    engine.stop();
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, 'cancelled'));
    expect(api.cancelRun).toHaveBeenCalledExactlyOnceWith('agent-live', sessionId, runId);
    expect(events.filter(e => ['terminal', 'approval_resolved', 'error'].includes(e.type))).toHaveLength(0);
    expect(engine.stage).toBe('idle');
  });

  it('uses the latest runtime config when starting a run', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'model-live',
      thinkingMode: 'disabled',
      checkpointResumePreviewEnabled: true,
    });

    engine.start({
      text: 'hello',
      attachments: [],
      sessionId: 'session-live',
    });

    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(calls[0]).toMatchObject({
      AgentId: 'agent-live',
      SessionId: 'session-live',
      Model: 'model-live',
      ModelOptions: { thinking: { type: 'disabled' } },
    });
  });

  it('skips checkpoint resume preview when the capability is disabled', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'model-live',
      thinkingMode: 'disabled',
      checkpointResumePreviewEnabled: false,
    });

    const accepted = engine.resumeCheckpoint({
      sessionId: 'session-live',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
    });

    expect(accepted).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);

    expect(calls).toHaveLength(1);
    expect(calls[0]).toEqual({
      agentId: 'agent-live',
      sessionId: 'session-live',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
      invocationId: expect.stringMatching(/^run_/),
    });
  });

  it('sends ordinary hosted chat runs as Responses input while keeping legacy Messages', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses', 'chat_completions'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'hello responses',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);

    const expectedContent = [{ type: 'input_text', text: 'hello responses' }];
    expect(calls[0]).toMatchObject({
      ApiFormat: 'responses',
      ResponsesInput: [{ role: 'user', content: expectedContent }],
      Messages: [{ role: 'user', content: expectedContent }],
    });
  });

  it('sends the selected conversation permission mode as runtime metadata', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
      permissionMode: 'full',
    });

    engine.start({ text: 'continue without default confirmations', attachments: [], sessionId: 'session-live' });
    await waitForCalls(calls);

    expect(calls[0]).toMatchObject({
      Metadata: { agentengine: { tool_approval_mode: 'full' } },
    });
  });

  it('maps advertised plan and goal controls to distinct runtime request metadata', async () => {
    const native = { supported: true, mode: 'native' as const, extensions: {} };
    const runtimeCapabilityMatrix = {
      schema_version: 1 as const,
      cancel: native,
      pause: native,
      resume: native,
      submit_interaction: native,
      attach: native,
      steer: native,
      inject: native,
      checkpoint: native,
      durable_restore: native,
      goal: native,
      loop: native,
      plan: native,
      extensions: {},
    };
    const cases = [
      {
        mode: 'plan' as const,
        expected: { collaboration_mode: 'plan' },
      },
      {
        mode: 'goal' as const,
        expected: { collaboration_mode: 'default', goal_objective: 'ship the goal' },
      },
    ];

    for (const testCase of cases) {
      const calls: Record<string, unknown>[] = [];
      const engine = createRunEngine(createApiFacade(calls));
      engine.updateConfig({
        agentId: 'agent-live',
        apiFormats: ['responses'],
        agentFramework: 'codex',
        selectedModel: '',
        thinkingMode: 'auto',
        runtimeCapabilityMatrix,
      });

      engine.start({
        text: 'ship the goal',
        attachments: [],
        sessionId: `session-${testCase.mode}`,
        executionMode: testCase.mode,
      });
      await waitForCalls(calls);
      expect(calls[0]).toMatchObject({
        Metadata: {
          agentengine: testCase.expected,
        },
      });
    }
  });

  it('does not send execution-mode metadata without an explicit typed capability', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'codex',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'legacy request',
      attachments: [],
      sessionId: 'session-live',
      executionMode: 'plan',
    });
    await waitForCalls(calls);
    expect(calls[0]).not.toMatchObject({
      Metadata: { agentengine: { collaboration_mode: 'plan' } },
    });
  });

  it('sends uploaded attachments as Responses input_file references', async () => {
    const calls: Record<string, unknown>[] = [];
    const uploadCalls: FormData[] = [];
    const engine = createRunEngine(createApiFacade(calls, uploadCalls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'minimax-m3',
      selectedModelMetadata: {
        id: 'minimax-m3',
        display_name: 'MiniMax M3',
        capabilities: { multimodal_input_image: true },
      },
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'read this',
      attachments: [new File(['hello'], 'local.txt', { type: 'text/plain' })],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);

    const expectedContent = [
      { type: 'input_text', text: 'read this' },
      { type: 'input_file', filename: 'file.txt', file_url: 'file-1' },
    ];
    expect(calls[0]).toMatchObject({
      ApiFormat: 'responses',
      Model: 'minimax-m3',
      ModelMetadata: {
        id: 'minimax-m3',
        capabilities: { multimodal_input_image: true },
      },
      ResponsesInput: [{ role: 'user', content: expectedContent }],
      Messages: [{ role: 'user', content: expectedContent }],
    });
    expect(uploadCalls).toHaveLength(1);
    expect(uploadCalls[0]?.get('AgentId')).toBe('agent-live');
  });

  it.each(['', '   '])('keeps file-only input ordered without an empty text prefix (%j)', async text => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });
    const image = new File(['png'], 'image.png', { type: 'image/png' });
    const file = new File(['notes'], 'file.txt', { type: 'text/plain' });
    engine.start({ text, attachments: [image, file], sessionId: 'session-live' });
    await waitForCalls(calls);

    const expected = [{ role: 'user', content: [
      { type: 'input_image', image_url: 'data:image/png;base64,cG5n' },
      { type: 'input_file', filename: 'file.txt', file_url: 'file-1' },
    ] }];
    expect(calls[0].Messages).toEqual(expected);
    expect(calls[0].ResponsesInput).toEqual(expected);
  });

  it('sends image attachments as Responses input_image data URLs', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'sample.png', {
      type: 'image/png',
    });
    const imageBase64 = Buffer.from(await image.arrayBuffer()).toString('base64');

    engine.start({
      text: 'look at this',
      attachments: [image],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);

    const expectedContent = [
      { type: 'input_text', text: 'look at this' },
      { type: 'input_image', image_url: `data:image/png;base64,${imageBase64}` },
    ];
    expect(calls[0]).toMatchObject({
      ApiFormat: 'responses',
      ResponsesInput: [{ role: 'user', content: expectedContent }],
      Messages: [{ role: 'user', content: expectedContent }],
    });
  });

  it('does not warn when uploading attachments for an existing session', async () => {
    const calls: Record<string, unknown>[] = [];
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'look at this',
      attachments: [new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'sample.png', { type: 'image/png' })],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);

    expect(warnSpy).not.toHaveBeenCalledWith('[RunEngine] Invalid transition: idle → uploading-files');
    warnSpy.mockRestore();
  });

  it('resumes from a checkpoint through the dedicated ResumeRun action', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    const activities: string[] = [];
    engine.subscribe((event) => {
      if (event.type === 'activity') {
        activities.push(event.phase);
      }
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'model-live',
      thinkingMode: 'disabled',
      checkpointResumePreviewEnabled: true,
    });

    const accepted = engine.resumeCheckpoint({
      sessionId: 'session-live',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
    });

    expect(accepted).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);

    expect(calls[0]).toEqual({
      preview: {
        agentId: 'agent-live',
        sessionId: 'session-live',
        runId: 'run-1',
        checkpointId: 'ckpt-1',
      },
    });
    expect(calls[1]).toEqual({
      agentId: 'agent-live',
      sessionId: 'session-live',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
      invocationId: expect.stringMatching(/^run_/),
    });
    expect(activities).toContain('恢复预览完成：medium 风险');
    expect(activities).toContain('从 checkpoint 恢复运行');
  });

  it('sets a cancellable invocation id while resuming from a checkpoint', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'model-live',
      thinkingMode: 'disabled',
    });

    const accepted = engine.resumeCheckpoint({
      sessionId: 'session-live',
      runId: 'run-1',
      checkpointId: 'ckpt-1',
    });

    expect(accepted).toBe(true);
    await waitForCalls(calls);
    const resumeCall = calls.find((call) => 'checkpointId' in call && 'invocationId' in call);
    const invocationId = String(resumeCall?.invocationId || '');
    expect(invocationId).toMatch(/^run_/);
    expect(useStreamingStore.getState().currentRunId).toBe(invocationId);

    await engine.cancelRemote(invocationId);
    expect(calls.filter(call => call.cancel)).toHaveLength(1);
    expect(calls.at(-1)).toEqual({
      cancel: { agentId: 'agent-live', sessionId: 'session-live', invocationId },
    });
  });

  it('creates a session and continues to run the first image message', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    const image = new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], 'first.png', {
      type: 'image/png',
    });
    const imageBase64 = Buffer.from(await image.arrayBuffer()).toString('base64');
    const createdSessions: string[] = [];

    engine.start({
      text: 'first image turn',
      attachments: [image],
      sessionId: null,
      onSessionCreated: (sessionId) => {
        createdSessions.push(sessionId);
      },
    });

    await waitForCalls(calls);

    expect(createdSessions).toEqual(['session-1']);
    expect(calls[0]).toMatchObject({
      SessionId: 'session-1',
      ApiFormat: 'responses',
      ResponsesInput: [
        {
          role: 'user',
          content: [
            { type: 'input_text', text: 'first image turn' },
            { type: 'input_image', image_url: `data:image/png;base64,${imageBase64}` },
          ],
        },
      ],
    });
  });

  it('updates run activity state when activity events are dispatched', () => {
    dispatchRunEventToStores({
      type: 'activity',
      phase: '等待首个输出',
      status: 'waiting',
      detail: '正在接收流式事件',
      countEvent: false,
    });

    const activity = useStreamingStore.getState().activity;
    expect(activity).toMatchObject({
      phase: '等待首个输出',
      status: 'waiting',
      detail: '正在接收流式事件',
    });
  });

  it('shows an actionable runtime admission error in the transcript', () => {
    useSessionStore.getState().setCurrentSessionId('session-runtime-not-ready');

    dispatchRunEventToStores({
      type: 'error',
      sessionId: 'session-runtime-not-ready',
      error: new Error('runtime agent kernel is not ready'),
    });

    expect(useStreamingStore.getState().banner).toMatchObject({
      kind: 'error',
      message: '云端运行时尚未就绪，请检查部署状态后重试',
    });
    expect(useMessageStore.getState().messages.at(-1)?.content)
      .toBe('运行失败：云端运行时尚未就绪，请检查部署状态后重试');
  });

  it.each(['check sources', 'verify sources'])('updates the original thought when its terminal snapshot says %s', async (summary) => {
    const calls: Record<string, unknown>[] = [];
    const frames = [
      ['response.reasoning.delta', { item_id: 'bridge-1', output_index: 0, delta: 'check' }],
      ['response.output_text.delta', { item_id: 'message-1', output_index: 1, delta: 'answer' }],
      ['response.completed', { response: { output: [
        { id: 'upstream-1', type: 'reasoning', summary: [{ text: summary }] },
        { id: 'message-1', type: 'message', content: [{ text: 'answer' }] },
      ] } }],
    ];
    const engine = createRunEngine({ ...createApiFacade(calls), async runAgent(body) {
      calls.push(body);
      const sse = frames.map(([name, data]) => `event: ${name}\ndata: ${JSON.stringify(data)}\n\n`).join('');
      return new Response(sse).body!;
    } });
    engine.updateConfig({ agentId: 'agent', agentFramework: 'langgraph', apiFormats: ['responses'],
      selectedModel: '', thinkingMode: 'auto' });
    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-1');
    engine.start({ text: 'question', attachments: [], sessionId: 'session-1' });
    await waitForCalls(calls);
    await waitForEngineIdle(engine);
    const message = useMessageStore.getState().messages.find(row => row.role === 'model');
    expect(message?.blocks).toEqual([
      expect.objectContaining({ type: 'thinking', content: summary }),
      expect.objectContaining({ type: 'text', content: 'answer' }),
    ]);
    expect(message?.reasoning).toBe(summary);
  });

  it('removes only a terminal answer mirrored at the tail of legacy reasoning', () => {
    dispatchRunEventToStores({
      type: 'reasoning_delta',
      messageId: 'assistant-legacy',
      delta: 'I will summarize. 最终答案',
    });
    dispatchRunEventToStores({
      type: 'text_final',
      messageId: 'assistant-legacy',
      text: '最终答案',
    });

    const message = useMessageStore.getState().messages[0];
    expect(message.reasoning).toBe('I will summarize. ');
    expect(message.content).toBe('最终答案');
    expect(message.blocks).toEqual([
      expect.objectContaining({ type: 'thinking', content: 'I will summarize. ', status: 'done' }),
      expect.objectContaining({ type: 'text', content: '最终答案', status: 'done' }),
    ]);
  });

  it('settles an offscreen session when its Responses stream ends after a session switch', () => {
    useSessionStore.getState().setCurrentSessionId('session-visible');
    useStreamingStore.getState().setSessionStreaming('session-background', true);
    useStreamingStore.getState().updateActivity({
      sessionId: 'session-background',
      status: 'completed',
      phase: '运行完成',
      countEvent: false,
    });

    dispatchRunEventToStores({
      type: 'stream_ended',
      sessionId: 'session-background',
    });

    expect(useStreamingStore.getState().isSessionStreaming('session-background')).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity('session-background')).toMatchObject({
      status: 'completed',
      phase: '运行完成',
    });
  });

  it('only finalizes streaming blocks owned by the completed canonical run', () => {
    useSessionStore.getState().setCurrentSessionId('session-live');
    useMessageStore.getState().setMessages([
      {
        id: 'assistant-run-a',
        role: 'model',
        content: '',
        timestamp: 1,
        runId: 'run-a',
        blocks: [
          { id: 'thinking-a', type: 'thinking', content: 'run a is thinking', status: 'streaming' },
        ],
      },
      {
        id: 'assistant-run-b',
        role: 'model',
        content: '',
        timestamp: 2,
        runId: 'run-b',
        blocks: [
          { id: 'thinking-b', type: 'thinking', content: 'run b is thinking', status: 'streaming' },
        ],
      },
    ]);

    dispatchRunEventToStores({
      type: 'stream_ended',
      sessionId: 'session-live',
      runId: 'run-a',
    });

    const [runA, runB] = useMessageStore.getState().messages;
    expect(runA.blocks?.[0]?.status).toBe('done');
    expect(runB.blocks?.[0]?.status).toBe('streaming');
  });

  it('settles running tools when a run reaches a terminal status', () => {
    useSessionStore.getState().setCurrentSessionId('session-live');
    dispatchRunEventToStores({
      type: 'tool_upsert',
      messageId: 'assistant-1',
      name: 'run_code',
      args: '{"code":"print(42)"}',
      status: 'running',
      sessionId: 'session-live',
    });

    dispatchRunEventToStores({
      type: 'terminal',
      status: 'completed',
      sessionId: 'session-live',
    });

    const messages = useMessageStore.getState().messages;
    expect(messages[0].tools?.run_code.status).toBe('completed');
  });

  it('marks explicit failed tool result payloads as tool errors', () => {
    useSessionStore.getState().setCurrentSessionId('session-live');
    dispatchRunEventToStores({
      type: 'tool_upsert',
      messageId: 'assistant-1',
      name: 'run_code',
      args: '{"code":"print(42)"}',
      status: 'running',
      sessionId: 'session-live',
    });

    dispatchRunEventToStores({
      type: 'tool_result',
      messageId: 'assistant-1',
      name: 'run_code',
      output: '{"ok":false,"error_type":"SandboxException","error_message":"404: template not found"}',
      sessionId: 'session-live',
    });

    const messages = useMessageStore.getState().messages;
    expect(messages[0].tools?.run_code.status).toBe('error');
  });

  it('stores checkpoint records delivered by a background run subscription', () => {
    useSessionStore.getState().setCurrentSessionId('session-live');

    dispatchRunEventToStores({
      type: 'stream_event',
      sessionId: 'session-live',
      event: {
        EventId: 'event-ckpt-1',
        SessionId: 'session-live',
        InvocationId: 'longtask_run-1',
        EventType: 'run_checkpoint',
        SeqId: 12,
        Timestamp: '2026-06-10T10:00:00Z',
        Content: {
          status: 'checkpointed',
          run_id: 'run-1',
          checkpoint_id: 'ckpt-1',
          framework: 'langgraph',
        },
        Metadata: {
          run_id: 'run-1',
          checkpoint_id: 'ckpt-1',
          framework: 'langgraph',
          framework_ref: {
            langgraph: {
              thread_id: 'session-live:run-1',
              checkpoint_id: 'ckpt-1',
            },
          },
          stage: '拉取业务数据',
          summary: '第一个业务安全点已保存',
          next_action: '继续清洗聚合指标',
          status: 'completed',
        },
      },
    });

    expect(useCheckpointStore.getState().getSessionCheckpoints('session-live')).toEqual([
      expect.objectContaining({
        checkpointId: 'ckpt-1',
        runId: 'run-1',
        sessionId: 'session-live',
        invocationId: 'longtask_run-1',
        stage: '拉取业务数据',
        nextAction: '继续清洗聚合指标',
      }),
    ]);
  });

  it('marks background run cancellation from subscribed run status without clearing checkpoints', () => {
    useSessionStore.getState().setCurrentSessionId('session-live');
    useStreamingStore.getState().updateActivity({
      sessionId: 'session-live',
      status: 'running',
      phase: '后台长任务运行中',
    });
    useCheckpointStore.getState().upsertSessionCheckpoint('session-live', {
      CheckpointId: 'ckpt-1',
      RunId: 'run-1',
      SessionId: 'session-live',
    });

    dispatchRunEventToStores({
      type: 'stream_event',
      sessionId: 'session-live',
      event: {
        EventId: 'event-status-1',
        SessionId: 'session-live',
        InvocationId: 'longtask_run-1',
        EventType: 'run_status',
        SeqId: 13,
        Timestamp: '2026-06-10T10:00:03Z',
        Content: { status: 'cancelled' },
        Metadata: { status: 'cancelled' },
      },
    });

    expect(useStreamingStore.getState().getSessionActivity('session-live')).toMatchObject({
      status: 'stopped',
      phase: '后台长任务已取消',
    });
    expect(useCheckpointStore.getState().getSessionCheckpoints('session-live')).toHaveLength(1);
  });

  it('reports the settled session id after a run finishes', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    const settledSessionIds: Array<string | null> = [];

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'hello',
      attachments: [],
      sessionId: 'session-live',
      onSettled: (sessionId) => {
        settledSessionIds.push(sessionId);
      },
    });

    await waitForCalls(calls);
    for (let i = 0; i < 20 && settledSessionIds.length === 0; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(settledSessionIds).toEqual(['session-live']);
  });

  it('requests remote cancellation when stopping an active run', async () => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    api.runAgent = async (body) => {
      calls.push(body);
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"working"}\n\n'));
        },
      });
    };
    const engine = createRunEngine(api);

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'long run',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);
    const invocationId = String(calls[0].InvocationId || '');
    engine.stop();
    await waitForCalls(calls, 2);

    expect(calls.at(-1)).toEqual({
      cancel: { agentId: 'agent-live', sessionId: 'session-live', invocationId },
    });
  });

  it.each([false, true])('settles a stalled reader once on explicit cancellation (first byte %s)', async sent => {
    const api = createApiFacade([]);
    const cancelled = vi.fn();
    api.cancelRun = vi.fn(api.cancelRun);
    api.runAgent = async () => new ReadableStream<Uint8Array>({
      start(controller) {
        if (sent) controller.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"working"}\n\n'));
      },
      cancel: cancelled,
    });
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    engine.subscribe(e => events.push(e));
    const onSettled = vi.fn();
    const onInvocationCreated = vi.fn();
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    engine.start({ text: 'work', sessionId: 'session-live', attachments: [], onSettled, onInvocationCreated });
    await vi.waitFor(() => expect(engine.stage).toBe('streaming'));
    const id = onInvocationCreated.mock.calls[0][0];
    await engine.cancelRemote(id);
    engine.stop();
    await waitForEngineIdle(engine);
    expect(api.cancelRun).toHaveBeenCalledExactlyOnceWith('agent-live', 'session-live', id);
    expect(cancelled).toHaveBeenCalledTimes(1);
    expect(onSettled).toHaveBeenCalledExactlyOnceWith('session-live', 'cancelled');
    expect(engine.stage).toBe('idle');
    expect(events.filter(e => e.type === 'error' || e.type === 'terminal')).toEqual([]);
  });

  it('does not start a checkpoint mutation after the reader was stopped during preview', async () => {
    const api = createApiFacade([]);
    let finishPreview!: () => void;
    api.previewCheckpointResume = vi.fn(() => new Promise<Awaited<ReturnType<ApiFacade['previewCheckpointResume']>>>(
      resolve => { finishPreview = () => resolve({ Preview: { Risk: { Level: 'medium' } } }); },
    ));
    api.resumeRun = vi.fn(api.resumeRun);
    const engine = createRunEngine(api);
    const onSettled = vi.fn();
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', checkpointResumePreviewEnabled: true });
    engine.resumeCheckpoint({ sessionId: 'session-live', runId: 'old', checkpointId: 'cp', onSettled });
    expect(api.previewCheckpointResume).toHaveBeenCalledOnce();
    engine.stop();
    finishPreview();
    await waitForEngineIdle(engine);
    expect(api.resumeRun).not.toHaveBeenCalled();
    expect(onSettled).toHaveBeenCalledExactlyOnceWith('session-live', 'cancelled');
  });

  it('releases an idle recovery reader without issuing another cancellation', async () => {
    const api = createApiFacade([]);
    const cancel = vi.fn();
    api.cancelRun = vi.fn(api.cancelRun);
    api.subscribeRunEvents = vi.fn(async () => new ReadableStream<Uint8Array>({ cancel }));
    const engine = createRunEngine(api);
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    const recovery = engine.resumeRun({ sessionId: 'session-live', invocationId: 'run', afterSeqId: 2 });
    await vi.waitFor(() => expect(engine.stage).toBe('streaming'));
    engine.stop();
    expect(cancel).toHaveBeenCalledOnce();
    expect(await recovery).toBe('cancelled');
    expect(api.cancelRun).toHaveBeenCalledExactlyOnceWith('agent-live', 'session-live', 'run');
  });

  it.each([
    [{ interaction_id: 'wait' }, false], [{ interaction_id: 'wait' }, true],
    [{ reason: 'input_required' }, false], [{ reason: 'input_required' }, true],
  ] as const)('reads past a historical wait %o on replay (completed %s)', async (wait, completed) => {
    const api = createApiFacade([]);
    const sessionId = 'session-replay-wait';
    const invocationId = 'active';
    api.subscribeRunEvents = async () => new ReadableStream({ start(controller) {
      const frames = [
        { EventType: 'run.interrupted', Content: { runtime_event: wait } },
        ...(completed ? [{ EventType: 'run.completed' }] : []),
      ];
      frames.forEach((frame, i) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
        SessionId: sessionId, InvocationId: invocationId, SeqId: i + 1, ...frame,
      }) + '\n\n')));
      controller.close();
    } });
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    engine.subscribe(e => events.push(e));
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    const result = await engine.resumeRun({ sessionId, invocationId, afterSeqId: 0 });
    expect(result).toBe(completed ? 'completed' : 'awaiting-input');
    expect(events.filter(e => e.type === 'activity').at(-1)).toMatchObject({ status: completed ? 'completed' : 'waiting' });
    expect(events.filter(e => e.type === 'terminal')).toHaveLength(0);
  });

  it.each([
    ['interrupted', 'unknown', 'stopped'],
    ['cancelled', 'cancelled', 'stopped'],
    ['failed', 'failed', 'failed'],
    ['waiting', 'completed', 'completed'],
  ])('respects the durable %s transition after a reason-only wait on replay', async (state, outcome, status) => {
    const sessionId = 'session-replay-transition';
    const invocationId = 'active';
    const api = createApiFacade([]);
    api.subscribeRunEvents = async () => new ReadableStream({ start(controller) {
      const frames = [
        { EventType: 'run.interrupted', Content: { runtime_event: { reason: 'input_required' } } },
        { EventType: 'control.run_transition', Content: { session_event: {
          family: 'control', event_type: 'control.run_transition', session_id: sessionId,
          run_id: invocationId, payload: { state },
        } } },
        { EventType: 'run.completed' },
      ];
      frames.forEach((frame, i) => controller.enqueue(new TextEncoder().encode('data: ' + JSON.stringify({
        SessionId: sessionId, InvocationId: invocationId, SeqId: i + 1, ...frame,
      }) + '\n\n')));
      controller.close();
    } });
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    engine.subscribe(e => events.push(e));
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto' });
    expect(await engine.resumeRun({ sessionId, invocationId, afterSeqId: 0 })).toBe(outcome);
    expect(events.filter(e => e.type === 'activity').at(-1)).toMatchObject({ status });
    expect(events.filter(e => e.type === 'stream_ended')).toHaveLength(1);
  });

  it('does not call an empty resume subscription completed without a terminal event', async () => {
    const api = createApiFacade([]);
    api.subscribeRunEvents = async () => new ReadableStream<Uint8Array>({ start(controller) { controller.close(); } });
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    engine.subscribe(event => { events.push(event); dispatchRunEventToStores(event); });
    engine.updateConfig({ agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph', selectedModel: '', thinkingMode: 'auto' });
    await engine.resumeRun({ sessionId: 'session-unknown', invocationId: 'run-unknown', afterSeqId: 12 });
    expect(events.some(event => event.type === 'activity' && event.phase === '后台长任务状态待确认')).toBe(true);
    expect(events.some(event => event.type === 'stream_ended')).toBe(false);
    expect(useStreamingStore.getState().getSessionActivity('session-unknown')?.status).toBe('waiting');
  });

  it.each([true, false])('reports an unconfirmed empty AG-UI response only to its owner (visible=%s)', async visible => {
    const sessionId = 'empty-agui';
    const fetchMock = vi.fn(async () => new Response('', { headers: { 'content-type': 'text/event-stream' } }));
    vi.stubGlobal('fetch', fetchMock);
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({
      agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto', kernelCommandEventsEnabled: true,
      hostedChatTransport: {
        Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agentengine/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
      },
    });
    const before = useSessionStore.getState().currentSessionId;
    useStreamingStore.getState().setBanner(null);
    useSessionStore.setState({ currentSessionId: visible ? sessionId : 'elsewhere' });
    try {
      const onSettled = vi.fn();
      engine.subscribe(event => dispatchRunEventToStores(event));
      engine.start({ sessionId, text: 'No response', attachments: [], onSettled });
      await waitForEngineIdle(engine);
      expect(onSettled).toHaveBeenCalledExactlyOnceWith(sessionId, 'unknown');
      expect(fetchMock).toHaveBeenCalledOnce();
      expect(calls).toEqual([]);
      const banner = useStreamingStore.getState().banner;
      if (visible) expect(banner).toMatchObject({ sessionId, message: expect.stringContaining('未收到响应') });
      else expect(banner).toBeNull();
    } finally {
      useStreamingStore.getState().setBanner(null);
      useSessionStore.setState({ currentSessionId: before });
    }
  });

  it('does not replace an existing session when the runtime returns an empty stream', async () => {
    const calls: Record<string, unknown>[] = [];
    const createdSessions: string[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async createSession() {
        createdSessions.push('session-created-after-empty-stream');
        return { SessionId: 'session-created-after-empty-stream' };
      },
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
      },
    });
    const settledSessionIds: Array<string | null> = [];
    const events: Array<{ type: string; error?: Error }> = [];
    engine.subscribe((event) => {
      events.push(event);
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'hermes',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'continue history',
      attachments: [],
      sessionId: 'session-history',
      onSettled: (sessionId) => {
        settledSessionIds.push(sessionId);
      },
    });

    await waitForCalls(calls);
    for (let i = 0; i < 20 && engine.stage !== 'idle'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ SessionId: 'session-history' });
    expect(createdSessions).toEqual([]);
    expect(settledSessionIds).toEqual(['session-history']);
    expect(events.some((event) => event.type === 'activity' && 'phase' in event && event.phase === '运行完成')).toBe(false);
    expect(events.find((event) => event.type === 'error')?.error?.message).toContain('空响应流');
  });

  it('does not create a second session or replay a prompt after an empty first stream', async () => {
    const calls: Record<string, unknown>[] = [];
    const createdSessions: string[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async createSession() {
        const sessionId = `session-${createdSessions.length + 1}`;
        createdSessions.push(sessionId);
        return { SessionId: sessionId };
      },
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.close();
          },
        });
      },
    });
    const events: Array<{ type: string; error?: Error }> = [];
    engine.subscribe((event) => {
      events.push(event);
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'hermes',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    expect(engine.start({ text: '你好', attachments: [] })).toBe(true);
    await waitForCalls(calls);
    await waitForEngineIdle(engine);

    expect(createdSessions).toEqual(['session-1']);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ SessionId: 'session-1' });
    expect(events.some((event) => event.type === 'activity' && 'phase' in event && event.phase === '运行完成')).toBe(false);
    expect(events.find((event) => event.type === 'error')?.error?.message).toContain('空响应流');
  });

  it('keeps response.failed as failed instead of overwriting it as completed', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'event: response.failed\n'
              + 'data: {"error":{"message":"image_url is only supported by certain models"}}\n\n',
            ));
            controller.close();
          },
        });
      },
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: 'glm-5.1',
      thinkingMode: 'auto',
    });

    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-live');
    engine.start({
      text: 'look at image',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);
    for (let i = 0; i < 20 && engine.stage !== 'idle'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const activity = useStreamingStore.getState().getSessionActivity('session-live');
    const messages = useMessageStore.getState().messages;
    expect(activity?.status).toBe('failed');
    expect(activity?.phase).toBe('运行失败');
    expect(messages.at(-1)?.content).toContain('image_url is only supported by certain models');
  });

  it('treats response.cancelled as a cancelled run instead of a failure', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode(
              'event: response.cancelled\n'
              + 'data: {"status":"cancelled"}\n\n',
            ));
          },
        });
      },
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.subscribe(dispatchRunEventToStores);
    useSessionStore.getState().setCurrentSessionId('session-live');
    engine.start({
      text: 'cancel me',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);
    for (let i = 0; i < 20 && engine.stage !== 'idle'; i += 1) {
      await new Promise((resolve) => setTimeout(resolve, 0));
    }

    const activity = useStreamingStore.getState().getSessionActivity('session-live');
    expect(activity?.status).toBe('stopped');
    expect(activity?.phase).toBe('运行已取消');
  });

  it('disconnects the frontend stream without adding a stopped system message', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.in_progress"}\n\n'));
          },
        });
      },
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'long run',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);
    engine.disconnect();
    await new Promise((resolve) => setTimeout(resolve, 0));

    expect(engine.stage).toBe('idle');
    expect(useStreamingStore.getState().isStreaming).toBe(false);
    expect(useMessageStore.getState().messages.some((message) => message.role === 'system')).toBe(false);
  });

  it('does not let a detached run finalizer clobber a replacement run', async () => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    let runCount = 0;
    api.runAgent = async (body, options) => {
      calls.push(body);
      const runNumber = ++runCount;
      return new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode('data: {"type":"response.in_progress"}\n\n'));
          if (runNumber === 1) {
            options?.signal?.addEventListener('abort', () => controller.close(), { once: true });
          }
        },
      });
    };
    const engine = createRunEngine(api);
    engine.updateConfig({
      agentId: 'agent-live', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto',
    });

    engine.start({ text: 'first', attachments: [], sessionId: 'session-first' });
    await waitForCalls(calls);
    engine.disconnect();
    expect(engine.start({ text: 'replacement', attachments: [], sessionId: 'session-second' })).toBe(true);
    await waitForCalls(calls, 2);
    await new Promise(resolve => setTimeout(resolve, 0));

    expect(engine.stage).toBe('streaming');
    expect(engine.activeInvocationId).toBeTruthy();
    expect(calls).toHaveLength(2);
  });

  it('passes a stable invocation id to RunAgent and uses it for remote cancel', async () => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine({
      ...createApiFacade(calls),
      async runAgent(body) {
        calls.push(body);
        return new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('data: {"type":"response.in_progress"}\n\n'));
          },
        });
      },
    });

    engine.updateConfig({
      agentId: 'agent-live',
      apiFormats: ['responses'],
      agentFramework: 'langgraph',
      selectedModel: '',
      thinkingMode: 'auto',
    });

    engine.start({
      text: 'long run',
      attachments: [],
      sessionId: 'session-live',
    });

    await waitForCalls(calls);
    const invocationId = String(calls[0].InvocationId || '');

    expect(invocationId).toMatch(/^run_/);
    expect(useStreamingStore.getState().currentRunId).toBe(invocationId);

    await engine.cancelRemote(invocationId);

    expect(calls.at(-1)).toEqual({
      cancel: { agentId: 'agent-live', sessionId: 'session-live', invocationId },
    });
  });
});

describe('RunEngineImpl agent control receipts', () => {
  it.each([false, true])('requests a durable receipt only when advertised: %s', async enabled => {
    const calls: Record<string, unknown>[] = [];
    const engine = createRunEngine(createApiFacade(calls));
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'adk',
      selectedModel: '', thinkingMode: 'auto', kernelSessionEventsEnabled: enabled });
    const settled = vi.fn();
    engine.start({ text: 'hello', attachments: [], onSettled: settled });
    await vi.waitFor(() => expect(settled).toHaveBeenCalled());
    expect(calls[0].Background).toBe(enabled ? true : undefined);
  });

  it.each([['flat-v1', 'flat-v1'], ['agent-block-v1', 'agent-block-v1'], ['agent-block-v1', undefined]] as const)('projects kernel output requested %s acknowledged %s', async (profile, acknowledged) => {
    const frames = readFileSync(new URL('./fixtures/a2a_remote_agent/v1/a2a_stream_tool_terminal.jsonl', import.meta.url), 'utf8')
      .trim().split('\n').map(line => JSON.parse(line))
      .filter(row => row.kind === 'runtime_event').map(row => row.payload);
    const bytes = (value: string) => new ReadableStream<Uint8Array>({ start(controller) {
      controller.enqueue(new TextEncoder().encode(value)); controller.close();
    } });
    const api = createApiFacade([]);
    api.runAgent = async () => bytes(JSON.stringify({ Data: {
      ReceiptStatus: 'accepted', CommandId: 'command-new', AcceptedSeq: 1, PresentationProfile: acknowledged,
    } }));
    const backlog = [
      { seq: 1, family: 'runtime', event_type: 'run.completed', run_id: 'old-run' },
      { seq: 2, family: 'control', event_type: 'control.command_accepted', command_id: 'command-new' },
      ...frames.map((frame, index) => ({ ...frame, family: 'runtime', seq: index + 3 })),
    ];
    api.subscribeSessionEvents = vi.fn(async () => bytes(backlog.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('')));
    const engine = createRunEngine(api);
    const events: RunEvent[] = [];
    const settled = vi.fn();
    engine.subscribe(event => events.push(event));
    engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'adk',
      selectedModel: '', thinkingMode: 'auto', kernelSessionEventsEnabled: true, presentationProfile: profile });
    engine.start({ text: 'remote task', sessionId: 'session-1', attachments: [], onSettled: settled });
    await vi.waitFor(() => expect(settled).toHaveBeenCalledWith('session-1', 'completed'));
    const snapshots = events.filter((event): event is Extract<RunEvent, {type: 'conversation_snapshot'}> => event.type === 'conversation_snapshot');
    expect(snapshots.at(-1)?.result.presentation.output).toBe('Root final answer');
    expect(snapshots.at(-1)?.result.presentation.timeline.filter(entry => entry.item.kind === 'agent')).toHaveLength(profile === 'agent-block-v1' && acknowledged === 'agent-block-v1' ? 1 : 0);
    if (profile === 'agent-block-v1' && acknowledged === 'agent-block-v1') expect(snapshots.some(event => event.result.presentation.timeline[0]?.children?.some(child => child.item.kind === 'tool_call') && !event.result.presentation.terminalStatus)).toBe(true);
    expect(events.filter(event => event.type === 'stream_event').some(event => event.event.InvocationId === 'old-run')).toBe(false);
  });

  function createControlFacade(receipt: unknown) {
    const api = createApiFacade([]) as ApiFacade & {
      submitControl?: (command: unknown) => Promise<unknown>;
      subscribeSessionEvents?: (sessionId: string, afterSeq: number) => Promise<ReadableStream<Uint8Array>>;
      getAgentStatus?: () => Promise<unknown>;
    };
    api.submitControl = vi.fn().mockResolvedValue(receipt);
    api.subscribeSessionEvents = vi.fn().mockResolvedValue(new ReadableStream<Uint8Array>());
    api.getAgentStatus = vi.fn().mockResolvedValue(null);
    return api;
  }

  function enqueueCommand(engine: RunEngineImpl, idempotencyKey = 'idem-1') {
    return engine.submitControl({
      command_type: 'enqueue',
      idempotency_key: idempotencyKey,
      payload: { content: 'hello' },
    });
  }

  it('does not show accepted as completed', async () => {
    const api = createControlFacade({
      schema_version: 1,
      command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
      status: 'accepted',
      message_id: '11111111-2222-3333-4444-555555555555',
    });
    const engine = createRunEngine(api);
    await enqueueCommand(engine);
    expect(engine.controlState.phase).toBe('queued');
    expect(engine.stage).not.toBe('idle-idle');
  });

  it('treats duplicate receipts as queued', async () => {
    const api = createControlFacade({
      schema_version: 1,
      command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
      status: 'duplicate',
      message_id: '11111111-2222-3333-4444-555555555555',
    });
    const engine = createRunEngine(api);
    await enqueueCommand(engine);
    expect(engine.controlState.phase).toBe('queued');
  });

  it('marks queue_full retryable and reuses the same idempotency key', async () => {
    const api = createControlFacade({
      schema_version: 1,
      command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
      status: 'queue_full',
      error: { code: 'queue_full', message: 'inbox depth reached limit', retryable: true, details: { limit: 128 } },
    });
    const engine = createRunEngine(api);
    await enqueueCommand(engine, 'idem-retry');
    expect(engine.controlState.phase).toBe('retryable');
    expect(engine.controlState.retryKey).toBe('idem-retry');
    await engine.retryControl();
    expect(api.submitControl).toHaveBeenCalledTimes(2);
    const first = (api.submitControl as ReturnType<typeof vi.fn>).mock.calls[0][0] as { idempotency_key: string };
    const second = (api.submitControl as ReturnType<typeof vi.fn>).mock.calls[1][0] as { idempotency_key: string };
    expect(second.idempotency_key).toBe(first.idempotency_key);
  });

  it('disables unsupported commands and surfaces the capability reason', async () => {
    const api = createControlFacade({
      schema_version: 1,
      command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
      status: 'unsupported',
      error: { code: 'unsupported', message: 'steer not supported by runtime', retryable: false, details: {} },
    });
    const engine = createRunEngine(api);
    await engine.submitControl({
      command_type: 'steer',
      idempotency_key: 'idem-steer',
      payload: { content: 'turn left' },
    });
    expect(engine.controlState.phase).toBe('unsupported');
    expect(engine.controlState.error?.message).toBe('steer not supported by runtime');
  });

  it('queries status before retrying after persistence_uncertain', async () => {
    const api = createControlFacade({
      schema_version: 1,
      command_id: '4bf84e1b-f4cd-4c55-907f-2dc5e676b119',
      status: 'persistence_uncertain',
      error: { code: 'persistence_uncertain', message: 'commit result unknown', retryable: true, details: {} },
    });
    const engine = createRunEngine(api);
    await enqueueCommand(engine, 'idem-uncertain');
    expect(engine.controlState.phase).toBe('confirming');
    await engine.retryControl();
    expect(api.getAgentStatus).toHaveBeenCalledTimes(1);
  });

  it('stops mutations on a contract mismatch receipt', async () => {
    const api = createControlFacade({ schema_version: 2, command_id: 'x', status: 'accepted' });
    const engine = createRunEngine(api);
    const state = await enqueueCommand(engine);
    expect(state.phase).toBe('contract_mismatch');
    // A malformed receipt must not mutate run state further.
    expect(state.receipt).toBeNull();
  });
});

it.each([
  { count: 17, bytes: 1, blocked: true },
  { count: 2, bytes: 10_000_001, blocked: true },
  { count: 16, bytes: 1_250_000, blocked: false },
  { count: 16, bytes: 1_250_000, image: true, blocked: false },
  { count: 17, bytes: 1, local: true, blocked: false },
  { count: 17, bytes: 1, legacy: true, blocked: false },
])('checks only hosted Kernel RunAgent references before upload (%j)', async test => {
  const calls: Record<string, unknown>[] = [];
  const api = createApiFacade(calls);
  const upload = vi.fn().mockRejectedValue(new Error('stop at first upload'));
  api.uploadFile = upload;
  const engine = createRunEngine(api);
  engine.updateConfig({
    agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
    selectedModel: '', thinkingMode: 'auto', hostedRuntime: !test.local,
    kernelSessionEventsEnabled: !test.legacy,
    hostedChatTransport: { Protocol: 'responses', Runtime: 'ksadk', Endpoint: '/RunAgent',
      Version: 'v1', Capabilities: { A2UI: true, Interrupt: true, Cancel: true } },
  });
  const attachments = Array.from({ length: test.count }, (_, i) => {
    const file = new File(['x'], i + '.txt', { type: 'text/plain' });
    Object.defineProperty(file, 'size', { value: test.bytes });
    return file;
  });
  if (test.image) attachments.push(new File(['x'], 'extra.png', { type: 'image/png' }));
  const onSettled = vi.fn();
  const onAttachmentFailure = vi.fn();
  engine.start({ sessionId: 'session', text: 'compare', attachments, onSettled, onAttachmentFailure });
  await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
  expect(upload).toHaveBeenCalledTimes(test.blocked ? 0 : 1);
  expect(onAttachmentFailure).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(0);
});

it.each(['sub/file', 'sub\\file', 'a\0b', 'a\nb', 'a\x1fb', 'a\x7fb'])(
  'rejects invalid names before uploading even the first file (%j)', async name => {
    const api = createApiFacade([]);
    const upload = vi.fn();
    api.uploadFile = upload;
    const fetch = vi.fn();
    vi.stubGlobal('fetch', fetch);
    const engine = createRunEngine(api);
    engine.updateConfig({
      agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
      selectedModel: '', thinkingMode: 'auto',
      hostedChatTransport: { Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agui', Version: '1.0',
        Capabilities: { A2UI: true, Interrupt: true, Cancel: true, InputDocument: true, InputFileReference: true } },
    });
    const onAttachmentFailure = vi.fn();
    const onSettled = vi.fn();
    engine.start({ sessionId: 'session', text: 'compare', onSettled, onAttachmentFailure,
      attachments: ['中文 明细.txt', name].map(n => new File(['data'], n, { type: 'text/plain' })) });
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalled());
    expect(onAttachmentFailure).toHaveBeenCalledOnce();
    expect(upload).not.toHaveBeenCalled();
    expect(fetch).not.toHaveBeenCalled();
  },
);

it.each(['inline', 'reference', 'failure'])('makes one attachment decision before dispatch (%s)', async mode => {
  const api = createApiFacade([]);
  const upload = vi.fn(async () => ({ FileData: { fileUri: 'ae-upload://' + 'a'.repeat(32),
    displayName: 'notes.txt', mimeType: 'text/plain' } }));
  if (mode === 'failure') upload.mockResolvedValueOnce(await upload()).mockRejectedValueOnce(new Error('failure'));
  upload.mockClear();
  api.uploadFile = upload;
  const fetch = vi.fn(async (_url: unknown, init?: RequestInit) => {
    const { runId, threadId } = JSON.parse(String(init?.body));
    return new Response(['RUN_STARTED', 'RUN_FINISHED'].map(type =>
      'data: ' + JSON.stringify({ type, runId, threadId }) + '\n\n').join(''),
      { headers: { 'content-type': 'text/event-stream' } });
  });
  vi.stubGlobal('fetch', fetch);
  const engine = createRunEngine(api);
  engine.updateConfig({ agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
    selectedModel: '', thinkingMode: 'auto',
    hostedChatTransport: { Protocol: 'ag-ui', Runtime: 'copilotkit', Endpoint: '/agui', Version: '1.0',
      Capabilities: { A2UI: true, Interrupt: true, Cancel: true, InputImage: true, InputDocument: true,
        InputFileReference: mode !== 'inline' } } });
  const onSettled = vi.fn();
  const onAttachmentFailure = vi.fn();
  engine.start({ sessionId: 'session', text: 'compare', onSettled, onAttachmentFailure,
    attachments: [new File(['data'], 'test.png', { type: 'image/png' }),
      new File(['notes'], 'notes.txt', { type: 'text/plain' })] });
  await vi.waitFor(() => expect(onSettled).toHaveBeenCalled());
  expect(upload).toHaveBeenCalledTimes(mode === 'inline' ? 0 : 2);
  if (mode === 'failure') {
    expect(onAttachmentFailure).toHaveBeenCalledOnce();
    expect(fetch).not.toHaveBeenCalled();
    return;
  }
  expect(fetch).toHaveBeenCalledOnce();
  const body = JSON.parse(String(fetch.mock.calls[0][1]?.body));
  expect(body.messages[0].content).toMatchObject([{ type: 'text', text: 'compare' },
    { type: 'image' }, { type: 'document', source: { type: mode === 'inline' ? 'data' : 'file' } }]);
});

it.each(['retry', 'remove', 'session', 'agent', 'replaced', 'expired', 'disconnect', 'legacy'])(
  'limits partial attachment reuse to the failed draft (%s)', async mode => {
    const calls: Record<string, unknown>[] = [];
    const api = createApiFacade(calls);
    const first = new File(['a'], '明细.txt', { type: 'text/plain', lastModified: 123 });
    const other = new File(['b'], first.name, { type: first.type, lastModified: 123 });
    const result = (id: string) => ({
      FileData: { fileUri: 'ae-upload://' + id.repeat(32), displayName: first.name, mimeType: first.type },
    });
    const upload = vi.fn(async () => result('b'))
      .mockResolvedValueOnce(mode === 'legacy'
        ? { FileData: { ...result('a').FileData, fileUri: 'ksadk-upload://legacy' } }
        : result('a'))
      .mockRejectedValueOnce(new Error('upload interrupted'));
    api.uploadFile = upload;
    const engine = createRunEngine(api);
    const now = vi.spyOn(Date, 'now').mockReturnValue(1000000);
    async function send(sessionId: string, attachments: File[]) {
      const onSettled = vi.fn();
      expect(engine.start({ sessionId, attachments, text: 'compare', onSettled })).toBe(true);
      await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    }
    try {
      await send('session', [first, other]);
      expect(calls).toHaveLength(0);
      if (mode === 'expired') now.mockReturnValue(2000000);
      if (mode === 'agent') engine.updateConfig({ agentId: 'other', apiFormats: ['responses'],
        agentFramework: '', selectedModel: '', thinkingMode: 'auto' });
      if (mode === 'disconnect') engine.disconnect();
      const files = mode === 'remove' ? [first] : mode === 'replaced' ? [other] : [first, other];
      await send(mode === 'session' ? 'another' : 'session', files);
      const reused = mode === 'retry' || mode === 'remove';
      expect(upload).toHaveBeenCalledTimes(2 + files.length - Number(reused));
      expect(calls).toHaveLength(1);
      expect(JSON.stringify(calls[0]).includes(result('a').FileData.fileUri)).toBe(reused);
      if (reused) {
        await send('session', [first]);
        expect(upload).toHaveBeenCalledTimes(2 + files.length);
        expect(JSON.stringify(calls[1])).not.toContain(result('a').FileData.fileUri);
      }
    } finally {
      now.mockRestore();
      engine.disconnect();
    }
  },
);

it('keeps unsubmitted file errors out of history and clears only the retrying session banner', async () => {
  const calls: Record<string, unknown>[] = [];
  const api = createApiFacade(calls);
  api.uploadFile = vi.fn().mockRejectedValue(new Error('interrupted'));
  const engine = createRunEngine(api);
  const prior = [{ id: 'old', role: 'model' as const, content: 'previous reply', timestamp: 1 }];
  useMessageStore.getState().setMessages(prior);
  const unsubscribe = engine.subscribe(event =>
    dispatchRunEventToStores(event, { visible: true }));
  try {
    const onSettled = vi.fn();
    const attachments = [new File(['test'], '记录.txt', { type: 'text/plain' })];
    expect(engine.start({ sessionId: 'files', text: 'compare', attachments, onSettled })).toBe(true);
    await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
    expect(calls).toHaveLength(0);
    expect(useMessageStore.getState().messages).toEqual(prior);
    const banner = useStreamingStore.getState().banner;
    expect(banner?.message).toContain('记录.txt');
    const connect = (sessionId: string) => dispatchRunEventToStores(
      { type: 'stage_changed', stage: 'connecting', sessionId }, { visible: true });
    connect('other');
    expect(useStreamingStore.getState().banner).toEqual(banner);
    connect('files');
    expect(useStreamingStore.getState().banner).toBeNull();
    dispatchRunEventToStores(
      { type: 'error', sessionId: 'files', error: new Error('runtime failure') }, { visible: true });
    expect(useMessageStore.getState().messages.at(-1)?.content).toContain('运行失败');
  } finally {
    unsubscribe();
    useMessageStore.getState().setMessages([]);
    useStreamingStore.getState().setBanner(null);
    useStreamingStore.getState().setSessionStreaming('other', false);
  }
});

it.each([
  { agui: true, type: 'application/pdf', prefix: 'text', reject: true },
  { agui: false, type: 'application/pdf', prefix: 'text', reject: true },
  { agui: true, type: 'application/pdf', prefix: ' '.repeat(1019) + '%PDF-', reject: false },
  { agui: false, type: 'application/pdf', prefix: ' '.repeat(1020) + '%PDF-', reject: true },
  { agui: true, type: 'image/png', prefix: 'unknown', reject: true },
  { agui: true, type: 'image/jpeg', prefix: 'unknown', reject: true },
  { agui: true, type: 'image/webp', prefix: 'RIFF1234oops', reject: true },
  { agui: true, type: 'image/webp', prefix: 'RIFF1234WEBP', reject: false },
  { agui: true, type: 'image/gif', prefix: 'GIF87a', reject: false },
  { agui: true, type: 'image/gif', prefix: 'GIF89a', reject: false },
  { agui: true, type: 'image/gif', prefix: 'GIF123', reject: true },
  { agui: true, type: 'application/pdf', prefix: 'text', local: true, reject: false },
  { agui: false, type: 'application/pdf', prefix: 'text', legacy: true, reject: false },
  { agui: false, type: 'image/png', prefix: 'keep inline', reject: false },
])('identifies malformed hosted references before any upload ($agui $type $#)', async test => {
  const calls: Record<string, unknown>[] = [];
  const api = createApiFacade(calls);
  const upload = vi.fn().mockRejectedValue(new Error('stop at first upload'));
  api.uploadFile = upload;
  const engine = createRunEngine(api);
  const events: RunEvent[] = [];
  engine.subscribe(event => events.push(event));
  engine.updateConfig({
    agentId: 'agent', apiFormats: ['responses'], agentFramework: 'langgraph',
    selectedModel: '', thinkingMode: 'auto', hostedRuntime: !test.local,
    kernelSessionEventsEnabled: !test.legacy,
    hostedChatTransport: {
      Protocol: test.agui ? 'ag-ui' : 'responses', Runtime: test.agui ? 'copilotkit' : 'ksadk',
      Endpoint: test.agui ? '/agui' : '/RunAgent', Version: 'v1',
      Capabilities: { A2UI: true, Interrupt: true, Cancel: true,
        InputImage: true, InputDocument: true, InputFileReference: true },
    },
  });
  const onSettled = vi.fn();
  const onAttachmentFailure = vi.fn();
  const attachments = [new File(['ok'], 'first.txt', { type: 'text/plain' }),
    new File([test.prefix], '报表.' + test.type.split('/')[1], { type: test.type })];
  engine.start({ sessionId: 'session', text: 'review', attachments, onSettled, onAttachmentFailure });
  await vi.waitFor(() => expect(onSettled).toHaveBeenCalledOnce());
  expect(upload).toHaveBeenCalledTimes(test.reject ? 0 : 1);
  expect(onAttachmentFailure).toHaveBeenCalledOnce();
  expect(calls).toHaveLength(0);
  if (test.reject) {
    const failure = events.find(event => event.type === 'error');
    expect(failure).toMatchObject({ unsentAttachments: true });
    expect(failure?.error.message).toContain(attachments[1].name);
  }
});
