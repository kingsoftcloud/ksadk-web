import { expect, test } from '@playwright/test';

const SESSION_ID = 'session-active';
const OTHER_SESSION_ID = 'session-other';
const INVOCATION_ID = 'invocation-active';
const RESTORED_ANSWER = '这是一段已经恢复并继续增长的完整回复。';
const SKILL_TABLE_RESPONSE = [
  '当前 Skill Space 下共有 **4 个技能**：',
  '',
  '| # | 技能名称 | 说明 | 版本 |',
  '|---|---------|------|------|',
  '| 1 | **ppt-translator** | 保留原始排版。 | v1 |',
  '| 2 | **skill-creator** | 创建自定义技能。 | v1 |',
].join('\n');

function envelope(data) {
  return { Code: 0, Message: 'Success', Data: data };
}

function bootstrap(kernelAgui) {
  return {
    Agent: { AgentId: 'fixture-agent', Name: 'Reconnect Fixture', Framework: 'langgraph' },
    ApiFormats: ['responses'],
    Capabilities: {
      HostedChat: {
        Enabled: true,
        ApiFormats: ['responses'],
        PreferredTransport: kernelAgui ? 'ag-ui' : 'responses',
        Transports: [
          ...(kernelAgui ? [{
            Protocol: 'ag-ui',
            Runtime: 'copilotkit',
            Endpoint: '/agentengine/agui',
            Version: 'v1',
            Capabilities: { A2UI: true, Interrupt: true, Cancel: true, SessionEventReplay: true },
          }] : []),
          {
            Protocol: 'responses',
            Runtime: 'ksadk',
            Endpoint: '/v1/responses',
            Version: 'v1',
            Capabilities: { A2UI: false, Interrupt: true, Cancel: true },
          },
        ],
      },
      RunLifecycle: {
        Enabled: true,
        Resume: true,
        Abort: true,
        Checkpoints: false,
        CheckpointResume: false,
        CheckpointResumePreview: false,
      },
      Thinking: true,
      ...(kernelAgui ? { KernelSessionEventsByCommand: true } : {}),
      StopRun: true,
      ResumeRun: true,
    },
    Model: { id: 'fixture-model', display_name: 'Fixture Model' },
  };
}

function runtimeEvent(eventType, payload, seqId) {
  return {
    EventId: `runtime-${seqId}`,
    SessionId: SESSION_ID,
    InvocationId: INVOCATION_ID,
    EventType: eventType,
    Content: { phase: eventType.includes('.delta') ? 'commentary' : null, payload },
    SeqId: seqId,
    Timestamp: Date.now(),
    Metadata: { ksadk_runtime_event: true, schema_version: 1 },
  };
}

function assistantSnapshot(text, seqId) {
  return {
    EventId: `snapshot-${seqId}`,
    SessionId: SESSION_ID,
    InvocationId: INVOCATION_ID,
    EventType: 'assistant_stream_snapshot',
    Content: { role: 'assistant', parts: [{ text }] },
    SeqId: seqId,
    Timestamp: Date.now(),
    Metadata: { stream_snapshot: true, snapshot_index: seqId },
  };
}

function canonicalRuntimeRecord({
  seqId,
  eventType,
  itemId,
  itemKind,
  nativeKind,
  text = '',
  operation = 'replace',
}) {
  const runtimeEvent = {
    schema_version: 2,
    event_id: `canonical-${seqId}`,
    seq: seqId,
    timestamp: 1788180974 + seqId,
    run_id: INVOCATION_ID,
    scope_id: `scope-${INVOCATION_ID}`,
    source: {
      framework: 'codex',
      metadata: { native_item_kind: nativeKind },
    },
    event_type: eventType,
    item_id: itemId,
    item_kind: itemKind,
    ...(eventType === 'item.updated'
      ? {
          op: operation,
          update: {
            content_type: 'text',
            part_id: `${itemId}-part`,
            text,
          },
        }
      : {
          snapshot: {
            parts: [{
              content_type: 'text',
              part_id: `${itemId}-part`,
              text,
              data: nativeKind === 'userMessage'
                ? { type: 'userMessage', content: [{ text }] }
                : undefined,
            }],
          },
        }),
  };
  const sessionEvent = {
    schema_version: 1,
    event_id: `session-${seqId}`,
    session_id: SESSION_ID,
    seq: seqId,
    timestamp: new Date(1788180974000 + seqId * 1000).toISOString(),
    family: 'runtime',
    family_version: 2,
    event_type: eventType,
    payload: runtimeEvent,
    run_id: INVOCATION_ID,
  };
  return {
    EventId: `record-${seqId}`,
    SessionId: SESSION_ID,
    Author: 'codex',
    EventType: eventType,
    Content: { session_event: sessionEvent, runtime_event: runtimeEvent },
    Metadata: {
      ksadk_session_event_envelope: true,
      schema_version: 1,
      family: 'runtime',
      family_version: 2,
      canonical_event_id: sessionEvent.event_id,
      run_id: INVOCATION_ID,
    },
    SeqId: seqId,
    Timestamp: sessionEvent.timestamp,
  };
}

async function installReconnectFixture(page, options = {}) {
  let releaseSubscription;
  const subscriptionGate = options.holdSubscription
    ? new Promise((resolve) => { releaseSubscription = resolve; })
    : null;
  const state = {
    subscriptionRequests: [],
    releaseSubscription: () => releaseSubscription?.(),
  };
  const updatedAt = new Date().toISOString();
  let finalSeq;

  await page.route('**/agentengine/api/v1/**', async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const action = url.pathname.split('/').pop();

    if (action === 'SubscribeRunEvents') {
      state.subscriptionRequests.push(Object.fromEntries(url.searchParams.entries()));
      if (subscriptionGate) await subscriptionGate;
      const subscriptionEvents = options.subscriptionEvents ?? [
        runtimeEvent('text.delta', { text: RESTORED_ANSWER }, 3),
        runtimeEvent('run.completed', { status: 'completed' }, 4),
      ];
      if (options.finalAssistantText !== undefined) finalSeq = subscriptionEvents.at(-1).SeqId;
      await route.fulfill({
        status: 200,
        contentType: 'text/event-stream',
        body: subscriptionEvents
          .map((event) => `event: conversation.event\ndata: ${JSON.stringify(event)}\n\n`)
          .join(''),
      });
      return;
    }

    const body = request.method() === 'POST' ? request.postDataJSON() : {};
    const completedSession = options.completedSession || finalSeq !== undefined;
    const payloadByAction = {
      GetAgentUiBootstrap: bootstrap(options.kernelAgui),
      ListSessions: {
        Sessions: [
          {
            SessionId: SESSION_ID,
            AgentId: 'fixture-agent',
            Title: '正在生成的会话',
            UpdatedAt: updatedAt,
            ActiveRunStatus: completedSession ? 'completed' : '',
            ActiveInvocationId: completedSession ? '' : INVOCATION_ID,
          },
          {
            SessionId: OTHER_SESSION_ID,
            AgentId: 'fixture-agent',
            Title: '另一个会话',
            UpdatedAt: '2026-07-28T09:00:00Z',
          },
        ],
        Total: 2,
        Page: 1,
        PageSize: 30,
      },
      ListAgentModels: { Models: [{ id: 'fixture-model', display_name: 'Fixture Model' }] },
      GetResponseFeedback: null,
    };
    let payload = payloadByAction[action] ?? {};
    if (action === 'GetSession') {
      payload = {
        Session: body.SessionId === SESSION_ID
          ? {
              SessionId: SESSION_ID,
              AgentId: 'fixture-agent',
              ActiveRunStatus: completedSession ? 'completed' : '',
              ActiveInvocationId: completedSession ? '' : INVOCATION_ID,
              UpdatedAt: updatedAt,
            }
          : { SessionId: OTHER_SESSION_ID, AgentId: 'fixture-agent', ActiveRunStatus: 'completed' },
      };
    }
    if (action === 'ListSessionMessages') {
      if (options.delayListMessagesMs) {
        await new Promise((resolve) => setTimeout(resolve, options.delayListMessagesMs));
      }
      payload = body.SessionId === SESSION_ID && options.persistedSnapshots
        ? {
            Messages: options.persistedSnapshots,
            LatestSeqId: options.sessionEvents?.at(-1)?.SeqId ?? options.persistedSnapshots.length,
            HasMore: false,
            NextCursor: null,
          }
        : body.SessionId === SESSION_ID
        ? {
            Messages: [{
              MessageId: 'partial-runtime-message',
              Role: 'assistant',
              Content: { text: finalSeq === undefined ? options.initialAssistantText ?? '' : options.finalAssistantText },
              SeqId: finalSeq === undefined ? 1 : finalSeq - 1,
              InvocationId: INVOCATION_ID,
            }],
            LatestSeqId: finalSeq ?? 1,
            HasMore: false,
            NextCursor: null,
          }
        : {
            Messages: [{
              MessageId: 'other-message',
              Role: 'assistant',
              Content: { text: '另一个会话的历史回复。' },
              SeqId: 1,
            }],
            LatestSeqId: 1,
            HasMore: false,
            NextCursor: null,
          };
    }
    if (action === 'ListSessionEvents') {
      const sourceEvents = body.SessionId === SESSION_ID
        ? (options.sessionEvents ?? [])
        : [];
      const offset = Number(body.Offset ?? 0);
      const limit = Number(body.Limit ?? (sourceEvents.length || 1));
      const end = Math.max(sourceEvents.length - offset, 0);
      const start = Math.max(end - limit, 0);
      payload = {
        Events: sourceEvents.slice(start, end),
        Total: sourceEvents.length,
        Offset: offset,
        Limit: limit,
      };
    }
    await route.fulfill({
      status: 200,
      contentType: 'application/json',
      body: JSON.stringify(envelope(payload)),
    });
  });

  return state;
}

test('continues a LangGraph RuntimeEvent run after reload', async ({ page }) => {
  const fixture = await installReconnectFixture(page, { finalAssistantText: RESTORED_ANSWER });

  await page.goto('/');

  await expect(page.getByText(RESTORED_ANSWER, { exact: true })).toBeVisible();
  await expect(page.getByText('连接断开或生成出错，请重试')).toHaveCount(0);
  await expect.poll(() => fixture.subscriptionRequests.length).toBe(1);
  expect(fixture.subscriptionRequests[0]).toMatchObject({
    SessionId: SESSION_ID,
    InvocationId: INVOCATION_ID,
    AfterSeqId: '1',
  });

  await page.reload();
  await expect(page.getByText(RESTORED_ANSWER, { exact: true })).toBeVisible();
  await expect(page.getByText('连接断开或生成出错，请重试')).toHaveCount(0);
  expect(fixture.subscriptionRequests).toHaveLength(1);

  await page.getByText('另一个会话', { exact: true }).click();
  await expect(page.getByText('另一个会话的历史回复。')).toBeVisible();
  await page.getByText('正在生成的会话', { exact: true }).click();
  await expect(page.getByText(RESTORED_ANSWER, { exact: true })).toBeVisible();
  await expect(page.getByText('连接断开或生成出错，请重试')).toHaveCount(0);
  expect(fixture.subscriptionRequests).toHaveLength(1);
});

async function expectOriginalAguiRunAfterReload(page, { queued = false, firstStatusFails = false } = {}) {
  const question = 'Keep this AG-UI turn after reload';
  const answer = 'The original Kernel run finished.';
  const fixture = await installReconnectFixture(page, {
    kernelAgui: true,
    completedSession: true,
    holdSubscription: true,
    subscriptionEvents: [
      runtimeEvent('text.delta', { text: answer }, 3),
      runtimeEvent('run.completed', { status: 'completed' }, 4),
    ],
  });
  const admissions = [];
  const legacySubmissions = [];
  page.on('request', request => {
    if (request.method() === 'POST' && new URL(request.url()).pathname.endsWith('/RunAgent')) {
      legacySubmissions.push(request.url());
    }
  });
  let releaseAgui;
  const aguiGate = new Promise(resolve => { releaseAgui = resolve; });
  await page.route('**/agentengine/agui', async route => {
    admissions.push(route.request().postDataJSON());
    await aguiGate;
    await route.abort().catch(() => {});
  });
  let admissionStatusReads = 0;
  await page.route('**/GetAgentStatus', async route => {
    const { SessionId } = route.request().postDataJSON();
    const admitted = SessionId === SESSION_ID && admissions.length === 1 && !fixture.subscriptionRequests.length;
    const attempt = admitted ? ++admissionStatusReads : 0;
    if (firstStatusFails && attempt === 1) {
      await route.fulfill({ status: 503, json: { Code: 503, Message: 'Temporary status failure' } });
      return;
    }
    const pending = admitted && queued && attempt <= 7;
    const running = admitted && !pending;
    if (pending && attempt === 3) {
      await route.abort('failed');
      return;
    }
    await route.fulfill({ json: envelope({
      schema_version: 1,
      agent_instance_id: 'fixture-instance',
      instance_state: 'ready',
      session_id: SessionId,
      active_run_id: running ? INVOCATION_ID : null,
      active_run_state: pending ? 'pending' : running ? 'running' : null,
      session_event_seq: fixture.subscriptionRequests.length ? 4 : admissions.length,
      inbox_depth: pending ? 1 : 0,
      capability: {
        schema_version: 1,
        ...Object.fromEntries(['cancel', 'pause', 'resume', 'submit_interaction', 'attach',
          'steer', 'inject', 'checkpoint', 'durable_restore'].map(key => [key, { supported: true, mode: 'native' }])),
      },
    }) });
  });
  await page.route('**/ListSessionMessages', async route => {
    const messages = admissions.length ? [{
      MessageId: 'persisted-user', Role: 'user', SeqId: 1, InvocationId: INVOCATION_ID, Content: { text: question },
    }] : [];
    if (fixture.subscriptionRequests.length) messages.push({
      MessageId: 'persisted-assistant', Role: 'assistant', SeqId: 3, InvocationId: INVOCATION_ID, Content: { text: answer },
    });
    await route.fulfill({ json: envelope({ Messages: messages, LatestSeqId: messages.at(-1)?.SeqId ?? 0, HasMore: false }) });
  });

  try {
    await page.goto('/');
    await page.getByRole('textbox', { name: '发送消息…' }).fill(question);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect.poll(() => admissions.length).toBe(1);
    await page.reload();
    await expect(page.getByText(question, { exact: true })).toBeVisible();
    await expect.poll(() => fixture.subscriptionRequests, { timeout: 17_000 }).toEqual([
      expect.objectContaining({ SessionId: SESSION_ID, InvocationId: INVOCATION_ID, AfterSeqId: '0' }),
    ]);
    fixture.releaseSubscription();
    await expect(page.getByText(answer, { exact: true })).toHaveCount(1);
    await expect(page.getByText(question, { exact: true })).toHaveCount(1);
    await expect(page.getByTestId('run-progress-indicator')).toHaveCount(0);
    expect(admissions).toHaveLength(1);
    expect(legacySubmissions).toHaveLength(0);
  } finally {
    releaseAgui();
    fixture.releaseSubscription();
  }
}

test('reloads an admitted AG-UI run through Kernel status when GetSession has no active pointer', async ({ page }) => {
  await expectOriginalAguiRunAfterReload(page);
});

test('recovers an AG-UI run that stays queued past the first status checks', async ({ page }) => {
  await expectOriginalAguiRunAfterReload(page, { queued: true });
});

test('recovers an AG-UI run after its first status read returns 503', async ({ page }) => {
  await expectOriginalAguiRunAfterReload(page, { firstStatusFails: true });
});

test('Hosted chat reloads the original run history after its live Responses stream disconnects', async ({ page }) => {
  const previous = 'The previous answer remains visible.';
  const question = 'One new user turn';
  const answer = 'The complete answer persisted while the connection was down.';
  await installReconnectFixture(page, { completedSession: true, initialAssistantText: previous });
  const submissions = [];
  const subscriptions = [];
  let terminalReplayed = false;
  let recoveryHistoryReads = 0;
  let olderHistoryReads = 0;

  await page.route('**/RunAgent', async route => {
    submissions.push(route.request().postDataJSON());
    await route.fulfill({ status: 200, contentType: 'text/event-stream',
      body: 'event: response.in_progress\ndata: {}\n\n' });
  });
  await page.route('**/SubscribeRunEvents?**', async route => {
    subscriptions.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    terminalReplayed = true;
    const terminal = { SessionId: SESSION_ID, InvocationId: submissions[0].InvocationId,
      EventType: 'run.completed', SeqId: 4, Content: { status: 'completed' } };
    await route.fulfill({ status: 200, contentType: 'text/event-stream',
      body: `data: ${JSON.stringify(terminal)}\n\n` });
  });
  await page.route('**/GetSession', async route => {
    if (!terminalReplayed) return route.fallback();
    // The compatibility status update can lag behind the canonical terminal.
    await route.fulfill({json: envelope({Session:{SessionId:SESSION_ID, ActiveRunStatus:'in_progress',
      ActiveInvocationId:submissions[0].InvocationId}})});
  });
  await page.route('**/ListSessionMessages', async route => {
    if (!terminalReplayed) return route.fallback();
    const invocationId = submissions[0].InvocationId;
    if (route.request().postDataJSON().BeforeSeqId) {
      olderHistoryReads++;
      await route.fulfill({ json: envelope({ Messages: [
        { MessageId: 'durable-user', Role: 'user', Content: { text: question }, SeqId: 2, InvocationId: invocationId },
      ], LatestSeqId: 4, HasMore: false, NextCursor: null }) });
      return;
    }
    recoveryHistoryReads++;
    await route.fulfill({ json: envelope({ Messages: [
      { MessageId: 'partial-runtime-message', Role: 'assistant', Content: { text: previous }, SeqId: 1 },
      { MessageId: 'durable-assistant', Role: 'assistant', Content: { text: answer }, SeqId: 3, InvocationId: invocationId },
    ], LatestSeqId: 4, HasMore: true, NextCursor: 3 }) });
  });

  await page.goto('/');
  await expect(page.getByText(previous, { exact: true })).toBeVisible();
  await page.locator('textarea').first().fill(question);
  await page.getByTitle('发送消息', { exact: true }).click();
  await expect(page.getByText(answer, { exact: true })).toBeVisible();
  await expect(page.getByText(question, { exact: true })).toHaveCount(1);
  await page.getByTestId('history-load-older').click();
  await expect.poll(() => olderHistoryReads).toBe(1);
  await expect(page.locator('[data-message-id="durable-user"]')).toContainText(question);
  await expect(page.getByText(question, { exact: true })).toHaveCount(1);
  await expect(page.getByText(answer, { exact: true })).toHaveCount(1);
  expect(submissions).toHaveLength(1);
  expect(subscriptions).toMatchObject([{ SessionId: SESSION_ID, InvocationId: submissions[0].InvocationId, AfterSeqId: '0' }]);
  expect(recoveryHistoryReads).toBe(1);
});

test('keeps the recovered assistant snapshot visible until the next snapshot arrives', async ({ page }) => {
  const fixture = await installReconnectFixture(page, {
    holdSubscription: true,
    initialAssistantText: '第一段正在生成。',
    finalAssistantText: '第一段正在生成。第二段继续生成。',
    subscriptionEvents: [
      assistantSnapshot('第一段正在生成。第二段继续生成。', 4),
      runtimeEvent('run.completed', { status: 'completed' }, 5),
    ],
  });

  await page.goto('/');
  await expect(page.getByText('第一段正在生成。', { exact: true })).toBeVisible();
  await expect.poll(() => fixture.subscriptionRequests.length).toBe(1);
  expect(fixture.subscriptionRequests[0]).toMatchObject({
    SessionId: SESSION_ID,
    InvocationId: INVOCATION_ID,
    AfterSeqId: '1',
  });

  fixture.releaseSubscription();
  await expect(page.getByText('第一段正在生成。第二段继续生成。', { exact: true })).toBeVisible();
  await expect(page.getByText('连接断开或生成出错，请重试')).toHaveCount(0);
});

test('does not lose restored history when bootstrap state rerenders during a delayed load', async ({ page }) => {
  const fixture = await installReconnectFixture(page, {
    holdSubscription: true,
    delayListMessagesMs: 350,
    initialAssistantText: '刷新后仍应恢复的完整历史。',
  });

  await page.goto('/');
  await expect(page.getByText('刷新后仍应恢复的完整历史。', { exact: true })).toBeVisible();
  fixture.releaseSubscription();
});

test('rebuilds persisted canonical history once instead of rendering every cumulative message snapshot', async ({ page }) => {
  const sessionEvents = [
    canonicalRuntimeRecord({
      seqId: 1,
      eventType: 'item.completed',
      itemId: 'user-1',
      itemKind: 'message',
      nativeKind: 'userMessage',
      text: '请继续。',
    }),
    canonicalRuntimeRecord({
      seqId: 2,
      eventType: 'item.updated',
      itemId: 'reasoning-1',
      itemKind: 'reasoning',
      nativeKind: 'reasoning',
      text: '唯一思考过程',
      operation: 'append',
    }),
    canonicalRuntimeRecord({
      seqId: 3,
      eventType: 'item.completed',
      itemId: 'message-1',
      itemKind: 'message',
      nativeKind: 'agentMessage',
      text: '唯一最终答复',
    }),
  ];
  await installReconnectFixture(page, {
    completedSession: true,
    sessionEvents,
    persistedSnapshots: [
      {
        MessageId: 'snapshot-1',
        Role: 'assistant',
        Content: { text: '唯一最终答复' },
        InvocationId: INVOCATION_ID,
        Reasoning: [{ text: '唯一思考过程' }],
        SeqId: 2,
      },
      {
        MessageId: 'snapshot-2',
        Role: 'assistant',
        Content: { text: '唯一最终答复' },
        InvocationId: INVOCATION_ID,
        Reasoning: [{ text: '唯一思考过程' }],
        SeqId: 3,
      },
    ],
  });

  await page.goto('/');

  await expect(page.getByText('唯一最终答复', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: /已思考 · 6 字/ })).toHaveCount(1);
  await page.getByRole('button', { name: /已思考 · 6 字/ }).click();
  await expect(page.getByText('唯一思考过程', { exact: true })).toHaveCount(1);
  await page.reload();
  await expect(page.getByText('唯一最终答复', { exact: true })).toHaveCount(1);
  await expect(page.getByRole('button', { name: /已思考 · 6 字/ })).toHaveCount(1);
  await page.getByRole('button', { name: /已思考 · 6 字/ }).click();
  await expect(page.getByText('唯一思考过程', { exact: true })).toHaveCount(1);
});

test('renders a recovered numbered skill table as GFM instead of raw pipe text', async ({ page }) => {
  await installReconnectFixture(page, {
    finalAssistantText: SKILL_TABLE_RESPONSE,
    subscriptionEvents: [
      runtimeEvent('text.delta', { text: SKILL_TABLE_RESPONSE }, 3),
      runtimeEvent('run.completed', { status: 'completed' }, 4),
    ],
  });

  await page.goto('/');

  await expect(page.getByRole('table')).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '#' })).toBeVisible();
  await expect(page.getByRole('columnheader', { name: '技能名称' })).toBeVisible();
  await expect(page.getByRole('cell', { name: 'ppt-translator' })).toBeVisible();
  await expect(page.getByText('| # | 技能名称 | 说明 | 版本 |', { exact: true })).toHaveCount(0);
  await expect(page.getByText('当前 Skill Space 下共有', { exact: false })).toHaveCSS('font-size', '14px');
});
