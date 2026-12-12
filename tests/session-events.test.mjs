import test from 'node:test';
import assert from 'node:assert/strict';

async function loadSessionEventUtils() {
  return import('../src/utils/session-events.js').catch(() => null);
}

test('session event utils restore persisted reasoning events', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      Content: { role: 'user', parts: [{ text: '你好' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-reasoning',
      EventType: 'reasoning',
      Content: { role: 'model', parts: [{ text: '先分析问题' }] },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      Content: { role: 'model', parts: [{ text: '你好，很高兴见到你。' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-status-start',
      EventType: 'run_status',
      InvocationId: 'inv-1',
      Content: { status: 'in_progress' },
      Timestamp: 4,
    },
    {
      EventId: 'evt-status-done',
      EventType: 'run_status',
      InvocationId: 'inv-1',
      Content: { status: 'completed' },
      Timestamp: 5,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '你好',
        reasoning: undefined,
        eventType: 'user_message',
      },
      {
        id: 'evt-assistant',
        role: 'model',
        content: '你好，很高兴见到你。',
        reasoning: '先分析问题',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils replay RuntimeEvent deltas emitted by LangGraph', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-run-start',
      EventType: 'run.started',
      InvocationId: 'run-runtime',
      SeqId: 1,
      Content: { phase: null, payload: { status: 'in_progress' } },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 1,
    },
    {
      EventId: 'evt-reasoning-1',
      EventType: 'reasoning.delta',
      InvocationId: 'run-runtime',
      SeqId: 2,
      Content: { phase: 'commentary', payload: { text: '先分析' } },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 2,
    },
    {
      EventId: 'evt-reasoning-2',
      EventType: 'reasoning.delta',
      InvocationId: 'run-runtime',
      SeqId: 3,
      Content: { phase: 'commentary', payload: { text: '可用工具。' } },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 3,
    },
    {
      EventId: 'evt-tool-begin',
      EventType: 'tool.call.begin',
      InvocationId: 'run-runtime',
      SeqId: 4,
      Content: {
        phase: null,
        payload: { call_id: 'call-1', name: 'list_skills', args: { include: 'skill' } },
      },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 4,
    },
    {
      EventId: 'evt-tool-end',
      EventType: 'tool.call.end',
      InvocationId: 'run-runtime',
      SeqId: 5,
      Content: {
        phase: null,
        payload: { call_id: 'call-1', name: 'list_skills', result: { ok: true } },
      },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 5,
    },
    {
      EventId: 'evt-text-1',
      EventType: 'text.delta',
      InvocationId: 'run-runtime',
      SeqId: 6,
      Content: { phase: 'final_answer', payload: { text: '可以使用' } },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 6,
    },
    {
      EventId: 'evt-text-2',
      EventType: 'text.delta',
      InvocationId: 'run-runtime',
      SeqId: 7,
      Content: { phase: 'final_answer', payload: { text: '这些技能。' } },
      Metadata: { ksadk_runtime_event: true },
      Timestamp: 7,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      tools: message.tools,
      invocationId: message.invocationId,
    })),
    [{
      role: 'model',
      content: '可以使用这些技能。',
      reasoning: '先分析可用工具。',
      tools: {
        list_skills: {
          callId: 'call-1',
          name: 'list_skills',
          args: '{\n  "include": "skill"\n}',
          output: '{\n  "ok": true\n}',
          status: 'completed',
        },
      },
      invocationId: 'run-runtime',
    }],
  );
});

test('session event utils merge replayed subscription events before rebuilding active runs', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const initialEvents = [
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-active',
      SeqId: 1,
      Content: { role: 'user', parts: [{ text: '分析这张图' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-reasoning-1',
      EventType: 'reasoning',
      InvocationId: 'inv-active',
      SeqId: 2,
      Content: { role: 'model', parts: [{ text: '先看图片。' }] },
      Timestamp: 2,
    },
  ];
  const mergedEvents = sessionEvents.mergeSessionEventRecords(initialEvents, [
    {
      EventId: 'evt-reasoning-2',
      EventType: 'reasoning',
      InvocationId: 'inv-active',
      SeqId: 3,
      Content: { role: 'model', parts: [{ text: '再总结需求。' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-active',
      SeqId: 4,
      Content: { role: 'model', parts: [{ text: '图片是在讨论 AgentEngine Demo。' }] },
      Timestamp: 4,
    },
  ]);

  const messages = sessionEvents.buildMessagesFromSessionEvents(mergedEvents);

  assert.deepEqual(
    messages.map((message) => ({
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      eventType: message.eventType,
    })),
    [
      {
        role: 'user',
        content: '分析这张图',
        reasoning: undefined,
        eventType: 'user_message',
      },
      {
        role: 'model',
        content: '图片是在讨论 AgentEngine Demo。',
        reasoning: '先看图片。再总结需求。',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils restore visible placeholder for active run without persisted output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user-active',
      EventType: 'user_message',
      InvocationId: 'inv-active',
      SeqId: 1,
      Content: { role: 'user', parts: [{ text: '查询当前工作区状态' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-run-active',
      EventType: 'run_status',
      InvocationId: 'inv-active',
      SeqId: 2,
      Content: { status: 'in_progress' },
      Timestamp: 2,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      status: message.status,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-user-active',
        role: 'user',
        content: '查询当前工作区状态',
        status: undefined,
        eventType: 'user_message',
      },
      {
        id: 'run-placeholder-inv-active',
        role: 'model',
        content: '',
        status: 'running',
        eventType: 'run_status',
      },
    ],
  );
});

test('session event utils restore latest streaming assistant snapshot for active run', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-streaming',
      SeqId: 1,
      Content: { role: 'user', parts: [{ text: '输出长文' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-status-start',
      EventType: 'run_status',
      InvocationId: 'inv-streaming',
      SeqId: 2,
      Content: { status: 'in_progress' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-tool',
      EventType: 'tool_call',
      InvocationId: 'inv-streaming',
      SeqId: 3,
      Content: { role: 'model', parts: [{ text: 'list_workspace_files' }] },
      Metadata: { tool_name: 'list_workspace_files', tool_args: {} },
      Timestamp: 3,
    },
    {
      EventId: 'evt-snapshot-1',
      EventType: 'assistant_stream_snapshot',
      InvocationId: 'inv-streaming',
      SeqId: 4,
      Content: { role: 'assistant', parts: [{ text: '第一段正在生成。' }] },
      Metadata: { stream_snapshot: true, snapshot_index: 1 },
      Timestamp: 4,
    },
    {
      EventId: 'evt-snapshot-2',
      EventType: 'assistant_stream_snapshot',
      InvocationId: 'inv-streaming',
      SeqId: 5,
      Content: { role: 'assistant', parts: [{ text: '第一段正在生成。第二段继续生成。' }] },
      Metadata: { stream_snapshot: true, snapshot_index: 2 },
      Timestamp: 5,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      eventType: message.eventType,
      tools: message.tools ? Object.keys(message.tools) : undefined,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '输出长文',
        eventType: 'user_message',
        tools: undefined,
      },
      {
        id: 'evt-snapshot-2',
        role: 'model',
        content: '第一段正在生成。第二段继续生成。',
        eventType: 'assistant_stream_snapshot',
        tools: ['list_workspace_files'],
      },
    ],
  );
});

test('session event utils hide streaming assistant snapshots after final assistant output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-streaming-final',
      SeqId: 1,
      Content: { role: 'user', parts: [{ text: '输出长文' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-snapshot',
      EventType: 'assistant_stream_snapshot',
      InvocationId: 'inv-streaming-final',
      SeqId: 2,
      Content: { role: 'assistant', parts: [{ text: '第一段正在生成。' }] },
      Metadata: { stream_snapshot: true, snapshot_index: 1 },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-streaming-final',
      SeqId: 3,
      Content: { role: 'assistant', parts: [{ text: '第一段最终完成。' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-status-done',
      EventType: 'run_status',
      InvocationId: 'inv-streaming-final',
      SeqId: 4,
      Content: { status: 'completed' },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '输出长文',
        eventType: 'user_message',
      },
      {
        id: 'evt-assistant',
        role: 'model',
        content: '第一段最终完成。',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils suppress stale running banners after assistant output exists', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-running',
      EventType: 'run_status',
      InvocationId: 'inv-legacy',
      Content: { status: 'in_progress' },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-legacy',
      Content: { role: 'model', parts: [{ text: '已经回复了' }] },
      Timestamp: 2,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-assistant',
        role: 'model',
        content: '已经回复了',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils settle orphaned tool rows when final assistant output exists', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-tool-start',
      EventType: 'tool_call',
      InvocationId: 'inv-final',
      Content: { role: 'model', parts: [{ text: 'legacy_tool' }] },
      Metadata: { tool_name: 'legacy_tool', tool_args: {} },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant-final',
      EventType: 'assistant_message',
      InvocationId: 'inv-final',
      Content: { role: 'model', parts: [{ text: '已经完成' }] },
      Timestamp: 2,
    },
  ]);

  assert.equal(messages.at(-1)?.tools?.legacy_tool?.status, 'completed');
});

test('session event utils preserve assistant identifiers for feedback binding', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      Content: { role: 'model', parts: [{ text: '已经回复了' }] },
      Metadata: {
        response_id: 'resp-123',
        trace_id: 'trace-123',
        root_span_id: 'span-123',
      },
      Timestamp: 1,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      eventId: message.eventId,
      responseId: message.responseId,
      traceId: message.traceId,
      rootSpanId: message.rootSpanId,
    })),
    [
      {
        id: 'evt-assistant',
        eventId: 'evt-assistant',
        responseId: 'resp-123',
        traceId: 'trace-123',
        rootSpanId: 'span-123',
      },
    ],
  );
});

test('session event utils restore persisted Responses input_image attachments', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-image',
      EventType: 'user_message',
      Content: {
        role: 'user',
        parts: [
          { type: 'input_text', text: '看看这个' },
          {
            type: 'input_image',
            image_url: 'data:image/png;base64,aW1hZ2U=',
          },
        ],
      },
      Timestamp: 1,
    },
  ]);

  assert.deepEqual(messages, [
    {
      id: 'evt-image',
      role: 'user',
      content: '看看这个',
      timestamp: 1,
      eventType: 'user_message',
      eventId: 'evt-image',
      responseId: undefined,
      traceId: undefined,
      rootSpanId: undefined,
      attachments: [
        {
          name: 'uploaded_image',
          url: 'data:image/png;base64,aW1hZ2U=',
          type: 'image/png',
        },
      ],
    },
  ]);
});

test('session event utils dedupe metadata attachments already represented by Responses input_image content', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-image',
      EventType: 'user_message',
      Content: {
        role: 'user',
        parts: [
          { type: 'input_text', text: '看看这个' },
          {
            type: 'input_image',
            image_url: 'data:image/png;base64,aW1hZ2U=',
          },
        ],
      },
      Metadata: {
        attachments: [
          {
            display_name: 'uploaded_image',
            mime_type: 'image/png',
            transport: 'inline',
            file_uri: '',
          },
        ],
      },
      Timestamp: 1,
    },
  ]);

  assert.deepEqual(messages[0].attachments, [
    {
      name: 'uploaded_image',
      url: 'data:image/png;base64,aW1hZ2U=',
      type: 'image/png',
    },
  ]);
});

test('session event utils restore persisted Responses input_file data attachments', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-file',
      EventType: 'user_message',
      Content: {
        role: 'user',
        parts: [
          { type: 'input_text', text: '请总结附件' },
          {
            type: 'input_file',
            filename: 'resume.txt',
            file_data: 'aGVsbG8=',
            mime_type: 'text/plain',
          },
        ],
      },
      Timestamp: 1,
    },
  ]);

  assert.deepEqual(messages[0].attachments, [
    {
      name: 'resume.txt',
      url: 'data:text/plain;base64,aGVsbG8=',
      type: 'text/plain',
    },
  ]);
});

test('session event utils restore persisted Responses input_file references', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-file-ref',
      EventType: 'user_message',
      Content: {
        role: 'user',
        parts: [
          { type: 'input_text', text: '请总结附件' },
          {
            type: 'input_file',
            filename: 'resume.txt',
            file_url: 'file-abc',
            mime_type: 'text/plain',
          },
        ],
      },
      Timestamp: 1,
    },
  ]);

  assert.deepEqual(messages[0].attachments, [
    {
      name: 'resume.txt',
      url: '/agentengine/api/v1/AttachmentContent?FileUri=file-abc',
      type: 'text/plain',
      fileUri: 'file-abc',
    },
  ]);
});

test('session event utils restore completed run with persisted reasoning before assistant output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-pre',
      Content: { role: 'user', parts: [{ text: '我只发了一次' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-running',
      EventType: 'run_status',
      InvocationId: 'inv-pre',
      Content: { status: 'in_progress' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-reasoning-1',
      EventType: 'reasoning',
      InvocationId: 'inv-pre',
      Content: { role: 'model', parts: [{ text: '检查历史消息。' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-reasoning-2',
      EventType: 'reasoning',
      InvocationId: 'inv-pre',
      Content: { role: 'model', parts: [{ text: '确认当前用户输入只出现一次。' }] },
      Timestamp: 4,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-pre',
      Content: {
        role: 'model',
        parts: [{ text: '好的，我确认只收到了您这一次发送。' }],
      },
      Timestamp: 5,
    },
    {
      EventId: 'evt-completed',
      EventType: 'run_status',
      InvocationId: 'inv-pre',
      Content: { status: 'completed' },
      Timestamp: 6,
    },
  ]);

  assert.equal(
    messages.some((message) => message.status === 'running'),
    false,
    'completed runs with persisted output must not show a stale running banner',
  );
  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '我只发了一次',
        reasoning: undefined,
        eventType: 'user_message',
      },
      {
        id: 'evt-assistant',
        role: 'model',
        content: '好的，我确认只收到了您这一次发送。',
        reasoning: '检查历史消息。确认当前用户输入只出现一次。',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils coalesce reasoning deltas for the same invocation', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-delta',
      Content: { role: 'user', parts: [{ text: '说一句话' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-running',
      EventType: 'run_status',
      InvocationId: 'inv-delta',
      Content: { status: 'in_progress' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-reasoning-1',
      EventType: 'reasoning',
      InvocationId: 'inv-delta',
      Content: { role: 'model', parts: [{ text: '先' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-reasoning-2',
      EventType: 'reasoning',
      InvocationId: 'inv-delta',
      Content: { role: 'model', parts: [{ text: '分析' }] },
      Timestamp: 4,
    },
    {
      EventId: 'evt-reasoning-3',
      EventType: 'reasoning',
      InvocationId: 'inv-delta',
      Content: { role: 'model', parts: [{ text: '。' }] },
      Timestamp: 5,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-delta',
      Content: { role: 'model', parts: [{ text: '完成。' }] },
      Timestamp: 6,
    },
    {
      EventId: 'evt-completed',
      EventType: 'run_status',
      InvocationId: 'inv-delta',
      Content: { status: 'completed' },
      Timestamp: 7,
    },
  ]);

  const reasoningMessages = messages.filter((message) => message.reasoning);
  assert.equal(reasoningMessages.length, 1);
  assert.equal(reasoningMessages[0].id, 'evt-assistant');
  assert.equal(reasoningMessages[0].reasoning, '先分析。');
  assert.deepEqual(
    messages.map((message) => ({
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      eventType: message.eventType,
    })),
    [
      {
        role: 'user',
        content: '说一句话',
        reasoning: undefined,
        eventType: 'user_message',
      },
      {
        role: 'model',
        content: '完成。',
        reasoning: '先分析。',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils do not duplicate persisted and response-output reasoning', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-reasoning-output',
      Content: { role: 'user', parts: [{ text: '写一个python快排的示例' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-reasoning',
      EventType: 'reasoning',
      InvocationId: 'inv-reasoning-output',
      Content: { role: 'model', parts: [{ text: '先分析问题' }] },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-reasoning-output',
      Content: { role: 'model', parts: [{ text: '最终答案' }] },
      Metadata: {
        responses_output: [
          {
            id: 'rs_1',
            type: 'reasoning',
            summary: [{ text: '先分析问题' }],
          },
          {
            id: 'msg_1',
            type: 'message',
            content: [{ type: 'output_text', text: '最终答案' }],
          },
        ],
      },
      Timestamp: 3,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      eventType: message.eventType,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '写一个python快排的示例',
        reasoning: undefined,
        eventType: 'user_message',
      },
      {
        id: 'evt-assistant',
        role: 'model',
        content: '最终答案',
        reasoning: '先分析问题',
        eventType: 'assistant_message',
      },
    ],
  );
});

test('session event utils dedupe duplicate assistant output for the same invocation', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-dup',
      Content: { role: 'user', parts: [{ text: '你好' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant-1',
      EventType: 'assistant_message',
      InvocationId: 'inv-dup',
      Content: { role: 'model', parts: [{ text: '你好，我在。' }] },
      Metadata: { response_id: 'resp-dup' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant-2',
      EventType: 'assistant_message',
      InvocationId: 'inv-dup',
      Content: { role: 'model', parts: [{ text: '你好，我在。' }] },
      Metadata: { response_id: 'resp-dup' },
      Timestamp: 3,
    },
    {
      EventId: 'evt-completed',
      EventType: 'run_status',
      InvocationId: 'inv-dup',
      Content: { status: 'completed' },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
    })),
    [
      { id: 'evt-user', role: 'user', content: '你好' },
      { id: 'evt-assistant-1', role: 'model', content: '你好，我在。' },
    ],
  );
});

test('session event utils dedupe same assistant output even when response ids differ', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-resp-dup',
      Content: { role: 'user', parts: [{ text: '你好' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant-1',
      EventType: 'assistant_message',
      InvocationId: 'inv-resp-dup',
      Content: { role: 'model', parts: [{ text: '你好，我在。' }] },
      Metadata: { response_id: 'resp-first' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant-2',
      EventType: 'assistant_message',
      InvocationId: 'inv-resp-dup',
      Content: { role: 'model', parts: [{ text: '你好，我在。' }] },
      Metadata: { response_id: 'resp-second' },
      Timestamp: 3,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      responseId: message.responseId,
      role: message.role,
      content: message.content,
    })),
    [
      { id: 'evt-user', responseId: undefined, role: 'user', content: '你好' },
      {
        id: 'evt-assistant-1',
        responseId: 'resp-first',
        role: 'model',
        content: '你好，我在。',
      },
    ],
  );
});

test('session event utils ignore duplicate persisted events with the same event id', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const duplicateUser = {
    EventId: 'evt-user-dup',
    EventType: 'user_message',
    Content: { role: 'user', parts: [{ text: '同一条持久化用户消息' }] },
    Timestamp: 1,
  };
  const duplicateAssistant = {
    EventId: 'evt-assistant-dup',
    EventType: 'assistant_message',
    Content: { role: 'model', parts: [{ text: '同一条持久化助手回复' }] },
    Timestamp: 2,
  };

  const messages = sessionEvents.buildMessagesFromSessionEvents([
    duplicateUser,
    duplicateUser,
    duplicateAssistant,
    duplicateAssistant,
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
    })),
    [
      { id: 'evt-user-dup', role: 'user', content: '同一条持久化用户消息' },
      { id: 'evt-assistant-dup', role: 'model', content: '同一条持久化助手回复' },
    ],
  );
});

test('session event utils keep repeated turns even when visible text is identical', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user-1',
      EventType: 'user_message',
      InvocationId: 'inv-repeat-1',
      Content: { role: 'user', parts: [{ text: '同一个问题' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant-1',
      EventType: 'assistant_message',
      InvocationId: 'inv-repeat-1',
      Content: { role: 'model', parts: [{ text: '同一个回答' }] },
      Metadata: { response_id: 'resp-1' },
      Timestamp: 2,
    },
    {
      EventId: 'evt-user-2',
      EventType: 'user_message',
      InvocationId: 'inv-repeat-2',
      Content: { role: 'user', parts: [{ text: '同一个问题' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-assistant-2',
      EventType: 'assistant_message',
      InvocationId: 'inv-repeat-2',
      Content: { role: 'model', parts: [{ text: '同一个回答' }] },
      Metadata: { response_id: 'resp-2' },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
    })),
    [
      { id: 'evt-user-1', role: 'user', content: '同一个问题' },
      { id: 'evt-assistant-1', role: 'model', content: '同一个回答' },
      { id: 'evt-user-2', role: 'user', content: '同一个问题' },
      { id: 'evt-assistant-2', role: 'model', content: '同一个回答' },
    ],
  );
});

test('session event utils merge responses mirror assistant with canonical assistant output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-mirror',
      Content: { role: 'user', parts: [{ text: '检查组件状态' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-mirror',
      EventType: 'assistant_message',
      Content: { role: 'assistant', parts: [{ text: '组件状态正常。' }] },
      Metadata: {
        responses_mirror: true,
        response_id: 'resp-123',
        responses_output: [
          {
            id: 'msg-mirror',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: '组件状态正常。' }],
          },
        ],
      },
      Timestamp: 2,
    },
    {
      EventId: 'evt-reasoning',
      EventType: 'reasoning',
      InvocationId: 'inv-mirror',
      Content: { role: 'assistant', parts: [{ text: '先检查绑定。' }] },
      Timestamp: 3,
    },
    {
      EventId: 'evt-canonical',
      EventType: 'assistant_message',
      InvocationId: 'inv-mirror',
      Content: { role: 'assistant', parts: [{ text: '组件状态正常。' }] },
      Metadata: {
        response_id: 'resp-123',
        responses_output: [
          {
            id: 'fc-1',
            type: 'function_call',
            status: 'completed',
            call_id: 'call-1',
            name: 'component_status',
            arguments: '{}',
          },
          {
            id: 'msg-1',
            type: 'message',
            status: 'completed',
            role: 'assistant',
            content: [{ type: 'output_text', text: '组件状态正常。' }],
          },
        ],
      },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      eventId: message.eventId,
      responseId: message.responseId,
      role: message.role,
      content: message.content,
      reasoning: message.reasoning,
      toolNames: message.tools ? Object.keys(message.tools) : [],
    })),
    [
      {
        id: 'evt-user',
        eventId: 'evt-user',
        responseId: undefined,
        role: 'user',
        content: '检查组件状态',
        reasoning: undefined,
        toolNames: [],
      },
      {
        id: 'evt-canonical',
        eventId: 'evt-canonical',
        responseId: 'resp-123',
        role: 'model',
        content: '组件状态正常。',
        reasoning: '先检查绑定。',
        toolNames: ['component_status'],
      },
    ],
  );
});

test('session event utils skip duplicated responses mirror user input after canonical user message', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-canonical-user',
      EventType: 'user_message',
      InvocationId: 'inv-mirror-user',
      Content: { role: 'user', parts: [{ text: '检查 workspace 状态' }] },
      Metadata: { agent_input: '检查 workspace 状态' },
      Timestamp: 1,
    },
    {
      EventId: 'evt-tool',
      EventType: 'tool_call',
      InvocationId: 'inv-mirror-user',
      Content: { role: 'model', parts: [{ text: 'workspace_status' }] },
      Metadata: { tool_name: 'workspace_status', tool_args: {} },
      Timestamp: 2,
    },
    {
      EventId: 'evt-mirror-user',
      EventType: 'user_message',
      Content: { role: 'user', parts: [{ text: '检查 workspace 状态' }] },
      Metadata: {
        agent_input: '检查 workspace 状态',
        responses_mirror: true,
      },
      Timestamp: 3,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-mirror-user',
      Content: { role: 'assistant', parts: [{ text: 'workspace 正常。' }] },
      Metadata: { response_id: 'resp-mirror-user' },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
    })),
    [
      { id: 'evt-canonical-user', role: 'user', content: '检查 workspace 状态' },
      { id: 'evt-assistant', role: 'model', content: 'workspace 正常。' },
    ],
  );
});

test('session event utils restore persisted tool calls and results around assistant output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user',
      EventType: 'user_message',
      InvocationId: 'inv-tools',
      Content: { role: 'user', parts: [{ text: '生成 html 到 workspace' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-tool-call',
      EventType: 'tool_call',
      InvocationId: 'inv-tools',
      Content: { role: 'model', parts: [{ text: 'create_workspace_ppt' }] },
      Metadata: {
        tool_name: 'create_workspace_ppt',
        tool_args: { filename: 'e2e-demo-workspace.html' },
      },
      Timestamp: 2,
    },
    {
      EventId: 'evt-tool-result',
      EventType: 'tool_result',
      InvocationId: 'inv-tools',
      Content: { role: 'tool', parts: [{ text: '{"ok":true}' }] },
      Metadata: {
        tool_name: 'create_workspace_ppt',
        tool_output: '{"ok":true,"workspace_path":"e2e-demo-workspace.html"}',
      },
      Timestamp: 3,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-tools',
      Content: { role: 'model', parts: [{ text: '已生成。' }] },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      tools: message.tools,
    })),
    [
      {
        id: 'evt-user',
        role: 'user',
        content: '生成 html 到 workspace',
        tools: undefined,
      },
      {
        id: 'evt-assistant',
        role: 'model',
        content: '已生成。',
        tools: {
          create_workspace_ppt: {
            name: 'create_workspace_ppt',
            args: JSON.stringify({ filename: 'e2e-demo-workspace.html' }, null, 2),
            output: '{"ok":true,"workspace_path":"e2e-demo-workspace.html"}',
            status: 'completed',
          },
        },
      },
    ],
  );
});

test('session event utils restore persisted stage tool events around assistant output', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-user-stage',
      EventType: 'user_message',
      InvocationId: 'inv-stage-tools',
      Content: { role: 'user', parts: [{ text: '调研 2026 年 AI 搜索趋势' }] },
      Timestamp: 1,
    },
    {
      EventId: 'evt-stage-tool-call',
      EventType: 'stage_tool_call',
      InvocationId: 'inv-stage-tools',
      Content: { role: 'model', parts: [{ text: '搜索来源' }] },
      Metadata: {
        tool_name: 'metaso.search',
        tool_args: { query: '2026 AI search trend' },
        display_title: '搜索来源',
        display_summary: '正在检索 2026 AI 搜索趋势。',
      },
      Timestamp: 2,
    },
    {
      EventId: 'evt-stage-tool-result',
      EventType: 'stage_tool_result',
      InvocationId: 'inv-stage-tools',
      Content: { role: 'user', parts: [{ text: '检索到 8 条来源，保留 5 条。' }] },
      Metadata: {
        tool_name: 'metaso.search',
        tool_output: {
          ok: true,
          kept: 5,
          total: 8,
        },
        display_title: '搜索来源',
        display_summary: '检索到 8 条来源，保留 5 条。',
      },
      Timestamp: 3,
    },
    {
      EventId: 'evt-assistant-stage',
      EventType: 'assistant_message',
      InvocationId: 'inv-stage-tools',
      Content: { role: 'model', parts: [{ text: '已完成搜索阶段。' }] },
      Timestamp: 4,
    },
  ]);

  assert.deepEqual(
    messages.map((message) => ({
      id: message.id,
      role: message.role,
      content: message.content,
      tools: message.tools,
    })),
    [
      {
        id: 'evt-user-stage',
        role: 'user',
        content: '调研 2026 年 AI 搜索趋势',
        tools: undefined,
      },
      {
        id: 'evt-assistant-stage',
        role: 'model',
        content: '已完成搜索阶段。',
        tools: {
          'metaso.search': {
            name: 'metaso.search',
            args: JSON.stringify({ query: '2026 AI search trend' }, null, 2),
            output: JSON.stringify({ ok: true, kept: 5, total: 8 }, null, 2),
            status: 'completed',
          },
        },
      },
    ],
  );
});

test('session event utils settle running tool calls when invocation completed', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-tool-call',
      EventType: 'tool_call',
      InvocationId: 'inv-tool-terminal',
      Content: { role: 'model', parts: [{ text: 'run_code' }] },
      Metadata: {
        tool_name: 'run_code',
        tool_args: { code: 'print(42)' },
      },
      Timestamp: 1,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-tool-terminal',
      Content: { role: 'model', parts: [{ text: 'done' }] },
      Timestamp: 2,
    },
    {
      EventId: 'evt-run-status',
      EventType: 'run_status',
      InvocationId: 'inv-tool-terminal',
      Content: { status: 'completed' },
      Timestamp: 3,
    },
  ]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].tools.run_code.status, 'completed');
});

test('session event utils restore explicit failed tool results as errors', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-tool-call',
      EventType: 'tool_call',
      InvocationId: 'inv-tool-error',
      Content: { role: 'model', parts: [{ text: 'run_command' }] },
      Metadata: {
        tool_name: 'run_command',
        tool_args: { command: 'python3 --version' },
      },
      Timestamp: 1,
    },
    {
      EventId: 'evt-tool-result',
      EventType: 'tool_result',
      InvocationId: 'inv-tool-error',
      Content: { role: 'tool', parts: [{ text: '{"ok":false}' }] },
      Metadata: {
        tool_name: 'run_command',
        tool_output: {
          ok: false,
          error_type: 'SandboxException',
          error_message: '404: template not found',
        },
      },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-tool-error',
      Content: { role: 'model', parts: [{ text: 'Sandbox 返回了 404。' }] },
      Timestamp: 3,
    },
  ]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].tools.run_command.status, 'error');
});

test('session event utils restore accepted memory saves as completed tools', async () => {
  const sessionEvents = await loadSessionEventUtils();

  assert.ok(sessionEvents, 'expected session event helpers to exist');
  const messages = sessionEvents.buildMessagesFromSessionEvents([
    {
      EventId: 'evt-tool-call',
      EventType: 'tool_call',
      InvocationId: 'inv-memory-accepted',
      Content: { role: 'model', parts: [{ text: 'save_memory' }] },
      Metadata: {
        tool_name: 'save_memory',
        tool_args: { content: 'favorite_breakfast: 武汉热干面' },
      },
      Timestamp: 1,
    },
    {
      EventId: 'evt-tool-result',
      EventType: 'tool_result',
      InvocationId: 'inv-memory-accepted',
      Content: { role: 'tool', parts: [{ text: '{"ok":false}' }] },
      Metadata: {
        tool_name: 'save_memory',
        tool_output: {
          ok: false,
          status: 'accepted_not_extracted',
          message: '记忆保存请求已被后端受理，但尚未抽取成可检索记忆。',
          session_state: 0,
          session_id: '337abed10c4147ab',
        },
      },
      Timestamp: 2,
    },
    {
      EventId: 'evt-assistant',
      EventType: 'assistant_message',
      InvocationId: 'inv-memory-accepted',
      Content: { role: 'model', parts: [{ text: '已经提交了记忆保存请求。' }] },
      Timestamp: 3,
    },
  ]);

  assert.equal(messages.length, 1);
  assert.equal(messages[0].tools.save_memory.status, 'completed');
});

test('session event reducer maps canonical Metadata.RuntimeItem by identity', async () => {
  const sessionEvents = await loadSessionEventUtils();
  assert.ok(sessionEvents, 'expected session event helpers to exist');
  assert.equal(typeof sessionEvents.buildRuntimeItemsFromSessionEvents, 'function');

  const snapshot = sessionEvents.buildRuntimeItemsFromSessionEvents([
    {
      EventId: 'evt-1',
      EventType: 'assistant_stream_delta',
      InvocationId: 'inv-1',
      Content: { role: 'model', parts: [{ text: 'hel' }] },
      Metadata: {
        RuntimeItem: {
          RunId: 'run-1',
          ScopeId: 'scope-1',
          ItemId: 'item-1',
          PartId: 'text-0',
          Operation: 'append',
          SourceEventId: 'native-1',
        },
      },
    },
    {
      EventId: 'evt-2',
      EventType: 'assistant_message',
      InvocationId: 'inv-1',
      Content: { role: 'model', parts: [{ text: 'hello' }] },
      Metadata: {
        RuntimeItem: {
          RunId: 'run-1',
          ScopeId: 'scope-1',
          ItemId: 'item-1',
          PartId: 'text-0',
          Operation: 'replace',
          SourceEventId: 'native-2',
        },
      },
    },
  ]);

  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].itemId, 'item-1');
  assert.equal(snapshot.items[0].parts[0].text, 'hello');
  assert.equal(snapshot.items[0].status, 'completed');
});

test('session event reducer preserves identical text from distinct RuntimeItem ids', async () => {
  const sessionEvents = await loadSessionEventUtils();
  assert.ok(sessionEvents, 'expected session event helpers to exist');

  const makeItem = (itemId, eventId) => ({
    EventId: eventId,
    EventType: 'assistant_message',
    InvocationId: 'inv-1',
    Content: { role: 'model', parts: [{ text: 'same' }] },
    Metadata: {
      RuntimeItem: {
        RunId: 'run-1',
        ScopeId: 'scope-1',
        ItemId: itemId,
        PartId: 'text-0',
        Operation: 'replace',
        SourceEventId: eventId,
      },
    },
  });
  const snapshot = sessionEvents.buildRuntimeItemsFromSessionEvents([
    makeItem('item-1', 'evt-1'),
    makeItem('item-2', 'evt-2'),
  ]);
  assert.deepEqual(
    snapshot.items.map((item) => item.parts[0].text),
    ['same', 'same'],
  );
});

test('session event reducer collapses legacy snapshot then final onto one synthesized item', async () => {
  const sessionEvents = await loadSessionEventUtils();
  assert.ok(sessionEvents, 'expected session event helpers to exist');

  const snapshot = sessionEvents.buildRuntimeItemsFromSessionEvents([
    {
      EventId: 'evt-snap-1',
      EventType: 'assistant_stream_snapshot',
      InvocationId: 'inv-1',
      Content: { role: 'model', parts: [{ text: 'hel' }] },
    },
    {
      EventId: 'evt-snap-2',
      EventType: 'assistant_stream_snapshot',
      InvocationId: 'inv-1',
      Content: { role: 'model', parts: [{ text: 'hello' }] },
    },
    {
      EventId: 'evt-final',
      EventType: 'assistant_message',
      InvocationId: 'inv-1',
      Content: { role: 'model', parts: [{ text: 'hello' }] },
    },
  ]);

  assert.equal(snapshot.items.length, 1);
  assert.equal(snapshot.items[0].itemId, 'inv-1:legacy-assistant');
  assert.equal(snapshot.items[0].parts[0].text, 'hello');
  assert.equal(snapshot.items[0].status, 'completed');
});

test('inline files with inferred MIME metadata keep one card per distinct file', async () => {
  const sessionEvents = await loadSessionEventUtils();
  const [message] = sessionEvents.buildMessagesFromSessionEvents([{
    EventId: 'inline-files',
    EventType: 'user_message',
    Content: {
      role: 'user',
      parts: [
        { type: 'input_file', filename: 'note.txt', file_data: 'YWJj' },
        { type: 'input_file', filename: 'note.txt', file_data: 'ZGVm' },
      ],
    },
    Metadata: {
      attachments: [
        { display_name: 'note.txt', mime_type: 'text/plain' },
        { display_name: 'note.txt', mime_type: 'text/plain', file_uri: 'file-other' },
        { display_name: 'offline.txt', mime_type: 'text/plain' },
      ],
    },
    Timestamp: 1,
  }]);
  assert.deepEqual(message.attachments.map(a => [a.name, a.url]), [
    ['note.txt', 'data:application/octet-stream;base64,YWJj'],
    ['note.txt', 'data:application/octet-stream;base64,ZGVm'],
    ['note.txt', '/agentengine/api/v1/AttachmentContent?FileUri=file-other'],
    ['offline.txt', ''],
  ]);
});

test('history preserves two same-name Responses calls and the authoritative failed status', async () => {
  const { buildMessageFromSessionEvent } = await loadSessionEventUtils();
  const message = buildMessageFromSessionEvent({
    EventId: 'answer', EventType: 'assistant_message', InvocationId: 'run', Timestamp: 2,
    Content: { role: 'model', parts: [{ text: 'Summary' }] },
    Metadata: { responses_output: [
      { type: 'function_call', call_id: 'first', name: 'review', arguments: '{"row":1}', output: 'ok' },
      { type: 'function_call', call_id: 'second', name: 'review', arguments: '{"row":2}', status: 'failed', output: '拒绝写入' },
    ] },
  });
  assert.deepEqual(Object.values(message.tools).map(t => [t.callId, t.output, t.status]), [
    ['first', 'ok', 'completed'], ['second', '拒绝写入', 'error'],
  ]);
});
