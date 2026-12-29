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
  frame = {},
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
      : eventType === 'item.completed' ? {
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
        } : {}),
    ...frame,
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

    if (action === 'ListSessions' && options.directoryGate) await options.directoryGate;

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

test('a slow startup restore keeps the mobile drawer open until the user switches sessions', async ({ page }) => {
  await page.setViewportSize({ width: 390, height: 844 });
  let release;
  const directoryGate = new Promise(resolve => { release = resolve; });
  await installReconnectFixture(page, { directoryGate, completedSession: true, initialAssistantText: '自动恢复' });
  const pending = page.waitForRequest('**/ListSessions');
  await page.goto('/');
  await pending;
  const drawer = page.getByRole('dialog');
  try {
    await page.getByRole('button', { name: '打开历史记录' }).click();
    await expect(drawer).toBeVisible();
  } finally {
    release();
  }
  await expect(drawer.locator('[aria-current="page"]')).toContainText('正在生成的会话');
  await drawer.getByText('另一个会话', { exact: true }).click();
  await expect(drawer).toBeHidden();
  await expect(page.getByText('另一个会话的历史回复。')).toBeVisible();
});

test('the right edge of New conversation is separate from the mobile close button', async ({ page }) => {
  await page.setViewportSize({ width: 320, height: 700 });
  await installReconnectFixture(page, { completedSession: true });
  let creates = 0;
  await page.route('**/CreateSession', route => {
    creates++;
    return route.fulfill({ json: envelope({ Session: { SessionId: 'fresh-session' } }) });
  });
  await page.goto('/');
  const open = page.getByRole('button', { name: '打开历史记录' });
  const drawer = page.getByRole('dialog');
  const create = drawer.getByRole('button', { name: /^新对话/ });
  await open.click();
  await drawer.getByRole('button', { name: /^(Close|关闭历史记录)$/ }).click();
  await expect(drawer).toBeHidden();
  expect(creates).toBe(0);
  await open.click();
  await expect(create).toBeVisible();
  const width = await create.evaluate(button => button.clientWidth);
  await create.click({ position: { x: width - 9, y: 10 }, timeout: 3000 });
  await expect(drawer).toBeHidden();
  expect(creates).toBe(1);
});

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

test('switching twice during one AG-UI reply keeps one question and one complete reply', async ({ page }) => {
  const question = '请汇总这次发布检查。';
  const prefix = '发布检查已完成';
  const answer = prefix + '，两个区域的健康检查均已通过。';
  const commandId = 'admitted-switch-command';
  const subscriptions = [];
  let submitted = 0;
  let complete = false;
  let release;
  const gate = new Promise(resolve => { release = resolve; });
  await installReconnectFixture(page, { kernelAgui: true, completedSession: true });
  await page.exposeFunction('recordSubmission', () => { submitted++; });
  // Playwright route.fulfill buffers a whole body. Keep the wire stream open
  // so that navigating really races its next delta against history hydration.
  await page.addInitScript(({ prefix, commandId }) => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (new URL(request.url).pathname !== '/agentengine/agui') return fetch(input, init);
      const { runId, threadId } = await request.json();
      await window.recordSubmission();
      return new Response(new ReadableStream({ start(controller) {
        const messageId = runId + ':assistant';
        const send = frame => controller.enqueue(new TextEncoder().encode(`data: ${JSON.stringify(frame)}\n\n`));
        request.signal.addEventListener('abort', () => controller.error(new DOMException('Detached', 'AbortError')), { once: true });
        send({ type: 'RUN_STARTED', runId, threadId });
        send({ type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' });
        send({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: prefix });
        window.sendLateWireDelta = () => {
          if (!request.signal.aborted) send({ type: 'TEXT_MESSAGE_CONTENT', messageId, delta: '，后续实时内容' });
        };
      } }), { headers: { 'content-type': 'text/event-stream', 'X-AgentEngine-AGUI-Command-Id': commandId } });
    };
  }, { prefix, commandId });
  await page.route('**/ListSessionMessages', async route => {
    if (route.request().postDataJSON().SessionId !== SESSION_ID) return route.fallback();
    const record = (id, seq, type, text) => ({ ItemId: id, SeqId: seq, EventType: type, InvocationId: INVOCATION_ID,
      Event: { EventId: id, SeqId: seq, EventType: type, SessionId: SESSION_ID, InvocationId: INVOCATION_ID, Content: { text } } });
    const seq = complete ? 5 : 2;
    const items = submitted ? [
      { ...record('accepted', 1, 'control.accepted', ''), InboxInput: { CommandId: commandId, Text: question } },
      record('stored-answer', seq, 'assistant_message', complete ? answer : prefix),
    ] : [];
    await route.fulfill({ json: envelope({ HistoryView: 'items-v1', HistoryEpoch: 'epoch', CursorSource: 'runtime',
      Items: items, Messages: [], LatestSeqId: submitted ? seq : 0, SnapshotSeqId: submitted ? seq : 0,
      NextItemCursor: null, NextCursor: null, HasMore: false }) });
  });
  await page.route('**/SubscribeSessionEvents?**', async route => {
    subscriptions.push(Object.fromEntries(new URL(route.request().url()).searchParams));
    await gate;
    const message = canonicalRuntimeRecord({ seqId: 5, eventType: 'item.completed', itemId: 'canonical-answer',
      itemKind: 'message', nativeKind: 'agentMessage', text: answer }).Content.runtime_event;
    const frames = [{ ...message, family: 'runtime' }, { seq: 6, family: 'runtime', event_type: 'run.completed', run_id: INVOCATION_ID }];
    await route.fulfill({ contentType: 'text/event-stream', body: frames.map(frame => `data: ${JSON.stringify(frame)}\n\n`).join('') });
  });

  const rows = page.locator('[data-message-id]');
  try {
    await page.goto('/');
    await page.getByRole('textbox', { name: '发送消息…' }).fill(question);
    await page.getByRole('button', { name: '发送消息', exact: true }).click();
    await expect(rows.filter({ hasText: prefix })).toHaveCount(1);
    for (let i = 0; i < 2; i++) {
      await page.getByText('另一个会话', { exact: true }).click();
      await expect(page.getByText('另一个会话的历史回复。')).toBeVisible();
      await page.getByText('正在生成的会话', { exact: true }).click();
      await expect(rows.filter({ hasText: prefix })).toHaveCount(1);
      await expect(rows.filter({ hasText: prefix })).not.toHaveAttribute('data-message-id', /^run_.*:assistant$/);
      await page.evaluate(async () => {
        window.sendLateWireDelta();
        await new Promise(requestAnimationFrame);
        await new Promise(requestAnimationFrame);
      });
      await expect(page.locator('[data-history-role="model"]')).toHaveCount(1);
      await expect(rows.filter({ hasText: question })).toHaveCount(1);
    }
    expect(subscriptions).toEqual([{ SessionId: SESSION_ID, CommandId: commandId, after_seq: '0' }]);
    complete = true;
    release();
    await expect(rows.filter({ hasText: answer })).toHaveCount(1);
    await expect(page.getByTestId('run-progress-indicator')).toHaveCount(0);
    await page.reload();
    await expect(rows.filter({ hasText: answer })).toHaveCount(1);
    await expect(rows.filter({ hasText: question })).toHaveCount(1);
    expect(submitted).toBe(1);
  } finally { release(); }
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

test('opens the latest visible reply when terminal-only pages fill the initial history window', async ({ page }) => {
  await installReconnectFixture(page, { completedSession: true });
  const answer = '最新预算已核对。';
  const cursors = [];
  await page.route('**/ListSessionMessages', async route => {
    const req = route.request().postDataJSON();
    if (req.SessionId !== SESSION_ID) return route.fallback();
    const seq = req.ItemCursor === undefined ? 6 : Number(req.ItemCursor);
    cursors.push(seq);
    if (req.ItemCursor) {
      expect(req.HistoryEpoch).toBe('pinned');
      expect(req.SnapshotSeqId).toBe(6);
    }
    const Event = canonicalRuntimeRecord(seq === 1
      ? { seqId: seq, eventType: 'item.completed', itemId: 'answer', itemKind: 'message', nativeKind: 'agentMessage', text: answer }
      : { seqId: seq, eventType: 'run.completed', frame: { scope_id: 'root' } });
    await route.fulfill({ json: envelope({ HistoryView: 'items-v1', HistoryEpoch: 'pinned',
      SnapshotSeqId: 6, LatestSeqId: seq, CursorSource: 'runtime', Messages: [],
      Items: [{ ItemId: Event.EventId, SeqId: seq, EventType: Event.EventType, Event }],
      HasMore: seq > 1, NextItemCursor: seq > 1 ? String(seq - 1) : null }) });
  });
  await page.goto('/');
  await expect(page.getByText(answer, { exact: true })).toHaveCount(1);
  expect(cursors).toEqual([6, 5, 4, 3, 2, 1]);
});

test('paging through one assistant item preserves both tool boundaries and results', async ({ page }) => {
  await installReconnectFixture(page, { completedSession: true });
  const input = '请检查备份并确认恢复点。';
  const parts = ['先检查备份。', '然后核对恢复点。', '两个检查均已完成。'];
  const textPart = text => ({ content_type: 'text', part_id: 'body', text });
  const record = (seqId, eventType, frame) => canonicalRuntimeRecord({
    seqId, eventType, itemId: 'answer', itemKind: 'message', frame: { source: { framework: 'langgraph' }, ...frame },
  });
  const append = (seq, text) => record(seq, 'item.updated', { op: 'append', update: textPart(text) });
  const tool = (seq, name, answer) => [
    record(seq, 'item.started', { item_kind: 'tool_call', item_id: 'call-' + name,
      initial: { parts: [{ content_type: 'tool_call', part_id: 'call', call_id: name, name, arguments: { region: 'test-region' } }] } }),
    record(seq + 1, 'item.completed', { item_kind: 'tool_result', item_id: 'result-' + name,
      snapshot: { parts: [{ content_type: 'tool_result', part_id: 'result', call_id: name, result: { output: answer } }] } }),
  ];
  const events = [
    record(1, 'run.started', { item_id: undefined, item_kind: undefined, scope_id: 'root' }),
    canonicalRuntimeRecord({ seqId: 2, eventType: 'item.completed', itemId: 'input', itemKind: 'message', nativeKind: 'userMessage', text: input }),
    record(3, 'item.started', { initial: { parts: [] } }),
    append(4, parts[0]), ...tool(5, 'check_backup', 'backup-ready'),
    append(7, parts[1]), ...tool(8, 'check_restore', 'restore-ready'), append(10, parts[2]),
    record(11, 'item.completed', { snapshot: { parts: [textPart(parts.join(''))] },
      source: { framework: 'langgraph', metadata: { native_item_kind: 'agentMessage' } } }),
    record(12, 'run.completed', { item_id: undefined, item_kind: undefined, scope_id: 'root' }),
  ];
  const observed = [];
  await page.route('**/ListSessionMessages', async route => {
    const req = route.request().postDataJSON();
    if (req.SessionId !== SESSION_ID) return route.fallback();
    const older = req.ItemCursor === 'before-middle';
    observed.push(req.ItemCursor ?? null);
    const items = (older ? events.slice(0, 6) : events.slice(6)).map(Event => ({
      ItemId: Event.EventId, SeqId: Event.SeqId, EventType: Event.EventType, Event, InvocationId: INVOCATION_ID,
    }));
    await route.fulfill({ json: envelope({ HistoryView: 'items-v1', HistoryEpoch: 'epoch', SnapshotSeqId: 12,
      LatestSeqId: 12, CursorSource: 'runtime', Items: items, Messages: [], NextCursor: null,
      HasMore: !older, NextItemCursor: older ? null : 'before-middle' }) });
  });
  await page.goto('/');
  await page.getByRole('button', { name: '加载更早的消息', exact: true }).click();
  const rows = page.locator('[data-message-id]');
  await expect(rows.filter({ hasText: input })).toHaveCount(1);
  const labels = [input, parts[0], 'check_backup', parts[1], 'check_restore', parts[2]];
  const timeline = await rows.allInnerTexts();
  expect(timeline.flatMap(row => labels.filter(label => row.includes(label)))).toEqual(labels);
  for (const [name, result] of [['check_backup', 'backup-ready'], ['check_restore', 'restore-ready']]) {
    const card = rows.filter({ hasText: name });
    await expect(card).toHaveCount(1);
    await card.getByRole('button').filter({ hasText: name }).click();
    await expect(card).toContainText('test-region');
    await expect(card).toContainText(result);
  }
  expect(observed).toContain('before-middle');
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

test('Responses keeps both question bubbles and one avatar per turn when the head moves during navigation', async ({ page }) => {
  const first = '检查东区发布窗口';
  const second = '请补充西区的回滚步骤';
  const fragments = ['先保存快照。', '切换到备用节点。', '最后复核读写。'];
  let run, start = 0, complete = false, restores = 0, reads = 0;
  await installReconnectFixture(page, { completedSession: true });
  await page.exposeFunction('admitResponse', id => { run = id; });
  await page.addInitScript(({ fragments }) => {
    const fetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      if (!new URL(request.url).pathname.endsWith('/RunAgent')) return fetch(input, init);
      await window.admitResponse((await request.json()).InvocationId);
      return new Response(new ReadableStream({ start(controller) {
        const send = (type, data) => controller.enqueue(new TextEncoder().encode(
          'event: ' + type + '\ndata: ' + JSON.stringify({ type, ...data }) + '\n\n'));
        window.appendResponse = i => send('response.output_text.delta', { delta: fragments[i] });
        window.finishResponse = () => {
          send('response.output_text.done', { text: fragments.join('') });
          send('response.completed', { response: { status: 'completed' } });
          controller.close();
        };
        window.appendResponse(0);
      } }), { headers: { 'content-type': 'text/event-stream' } });
    };
  }, { fragments });
  const event = (seq, invocation, type, text) => ({ SeqId: seq, EventId: 'e' + seq, SessionId: SESSION_ID,
    InvocationId: invocation, EventType: type, Content: type === 'run_status' ? { status: 'in_progress' } : { parts: [{ text }] } });
  await page.route('**/ListSessionMessages', async route => {
    if (route.request().postDataJSON().SessionId !== SESSION_ID) return route.fallback();
    const records = [event(1, 'first', 'user_message', first), event(2, 'first', 'assistant_message', '东区窗口已确认。')];
    if (run) records.push(event(3, run, 'user_message', second), event(4, run, 'run_status'));
    if (complete) records.push(event(106, run, 'assistant_message', fragments.join('')));
    const items = records.slice(start).map(Event => ({ ItemId: Event.EventId, InvocationId: Event.InvocationId,
      SeqId: Event.SeqId, EventType: Event.EventType, Event }));
    reads++;
    await route.fulfill({ json: envelope({ HistoryView: 'items-v1', CursorSource: 'runtime', HistoryEpoch: 'switch',
      SnapshotSeqId: records.at(-1).SeqId, LatestSeqId: records.at(-1).SeqId, HasMore: start > 0,
      NextItemCursor: start ? 'before-' + items[0].SeqId : null, NextCursor: null, Messages: [], Items: items }) });
  });
  await page.route('**/ListSessionEvents', async route => {
    const body = route.request().postDataJSON();
    if (!body.EventTypes) return route.fallback();
    await route.fulfill({ json: envelope({ Events: [event(3, run, 'user_message', second)], CursorSource: 'runtime',
      HistoryEpoch: 'switch', SnapshotSeqId: body.SnapshotSeqId }) });
  });
  await page.route('**/GetSession', async route => {
    if (!run || complete || route.request().postDataJSON().SessionId !== SESSION_ID) return route.fallback();
    await route.fulfill({ json: envelope({ Session: { SessionId: SESSION_ID, ActiveInvocationId: run, ActiveRunStatus: 'in_progress' } }) });
  });
  await page.route('**/SubscribeRunEvents?**', async route => { restores++; await route.abort(); });
  const turns = page.locator('[data-history-role="user"] [data-slot="user-message"]');
  const avatars = page.locator('[data-slot="assistant-message"] .lucide-bot');
  await page.goto('/');
  await expect(turns).toHaveText([first]);
  await page.getByRole('textbox', { name: '发送消息…' }).fill(second);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(page.getByText(fragments[0], { exact: true })).toBeVisible();
  for (let i = 1; i <= 2; i++) {
    await page.getByText('另一个会话', { exact: true }).click();
    await expect(page.getByText('另一个会话的历史回复。')).toBeVisible();
    await page.evaluate(index => window.appendResponse(index), i);
    start = i;
    const before = reads;
    await page.getByText('正在生成的会话', { exact: true }).click();
    await expect.poll(() => reads).toBeGreaterThan(before);
    await expect(turns).toHaveText([first, second]);
    await expect(page.getByText(fragments.slice(0, i + 1).join(''), { exact: true })).toBeVisible();
    await expect(avatars).toHaveCount(2);
  }
  complete = true;
  await page.evaluate(() => window.finishResponse());
  await expect(page.getByTestId('run-progress-indicator')).toHaveCount(0);
  start = 4;
  await page.reload();
  await expect(turns).toHaveText([second]);
  await expect(page.getByText(fragments.join(''), { exact: true })).toBeVisible();
  await expect(avatars).toHaveCount(1);
  expect(restores).toBe(0);
});

test('a question recovered on cold load does not retain a second copy of the reply when older items arrive', async ({ page }) => {
  const question = '复核回滚结果';
  const answer = '备用节点读写均正常。';
  const event = (seq, eventType, text, extra = {}) => ({ EventId: 'e-' + seq, SeqId: seq, SessionId: SESSION_ID,
    InvocationId: INVOCATION_ID, EventType: eventType, Content: { parts: [{ text }] }, ...extra });
  const frame = (seq, type, text) => event(seq, type, '', { Content: { runtime_event: {
    schema_version: 2, seq, event_type: type, event_id: 'f' + seq, timestamp: 1788180974 + seq,
    run_id: INVOCATION_ID, scope_id: 'root', source: { framework: 'langgraph', metadata: {} },
    ...(type.startsWith('run.') ? { status: type === 'run.started' ? 'running' : 'completed' }
      : { item_kind: 'message', item_id: 'check', ...(type === 'item.started' ? { phase: 'final_answer' }
        : { snapshot: { parts: [{ content_type: 'text', part_id: 'text', text }] } }) }),
  } } });
  const input = event(3, 'user_message', question);
  const older = [event(1, 'user_message', '先查东区', { InvocationId: 'old' }),
    event(2, 'assistant_message', '东区正常。', { InvocationId: 'old' }), input,
    frame(4, 'run.started'), frame(5, 'item.started')];
  const latest = [frame(105, 'item.completed', answer), frame(106, 'run.completed')];
  await installReconnectFixture(page, { completedSession: true });
  await page.route('**/ListSessionMessages', async route => {
    const more = !route.request().postDataJSON().ItemCursor;
    const Items = (more ? latest : older).map(Event => ({ ItemId: Event.EventId, SeqId: Event.SeqId,
      InvocationId: Event.InvocationId, EventType: Event.EventType, Event }));
    await route.fulfill({ json: envelope({ Items, Messages: [], HistoryView: 'items-v1', HistoryEpoch: 'scope',
      SnapshotSeqId: 106, LatestSeqId: 106, CursorSource: 'runtime', HasMore: more, NextItemCursor: more ? 'before105' : null }) });
  });
  await page.route('**/ListSessionEvents', route => route.fulfill({ json: envelope({
    Events: [input], CursorSource: 'runtime', HistoryEpoch: 'scope', SnapshotSeqId: 106 }) }));
  await page.goto('/');
  const questions = page.locator('[data-slot="user-message"]');
  const models = page.locator('[data-history-role="model"]');
  await expect(questions).toHaveText([question]);
  await expect(models).toHaveCount(1);
  await expect(models).toHaveAttribute('data-message-id', /^runtime:/);
  await page.getByTestId('history-load-older').click();
  await expect(questions).toHaveText(['先查东区', question]);
  await expect(models.filter({ hasText: answer })).toHaveCount(1);
  await expect(models.filter({ hasText: answer })).toHaveAttribute('data-message-id', /^conversation:/);
  await expect(models).toHaveCount(2);
  await expect(models.locator('.lucide-bot')).toHaveCount(2);
});

test('Responses resumes visible RuntimeEvent text before completion without resubmitting the question', async ({ page, context }) => {
  const question = '请检查备份和恢复点。';
  const prefixParts = ['备份快照已保存，', '正在核对恢复点。'];
  const prefix = prefixParts.join('');
  const updates = ['恢复点与清单一致。', '备用节点读写正常。', '可以开始演练。', '演练后再核对告警。'];
  const answer = prefix + updates.join('');
  const admissions = [];
  const subscriptions = [];
  const records = [];
  let completed = false;
  await installReconnectFixture(page, { completedSession: true });
  await page.exposeFunction('admitInterruptedResponse', body => admissions.push(body));
  await page.exposeFunction('subscribeInterruptedResponse', query => {
    subscriptions.push(query);
    return records.filter(record => record.SeqId > Number(query.AfterSeqId || 0));
  });

  await page.addInitScript(({ prefix }) => {
    const fetch = window.fetch.bind(window);
    const encoder = new TextEncoder();
    const subscribers = new Set();
    const streamResponse = body => new Response(body, { headers: { 'content-type': 'text/event-stream' } });
    const frame = (name, value) => encoder.encode(`event: ${name}\ndata: ${JSON.stringify(value)}\n\n`);
    window.publishRecoveredResponse = record => {
      for (const subscriber of subscribers) subscriber(record);
    };
    window.fetch = async (input, init) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.pathname.endsWith('/RunAgent')) {
        const body = await request.json();
        await window.admitInterruptedResponse(body);
        return streamResponse(new ReadableStream({ start(controller) {
          const response = { id: 'responses-stream', status: 'in_progress' };
          controller.enqueue(frame('response.created', { type: 'response.created', response }));
          controller.enqueue(frame('response.in_progress', { type: 'response.in_progress', response }));
          controller.enqueue(frame('response.output_item.added', {
            type: 'response.output_item.added', output_index: 0,
            item: { id: 'responses-output', type: 'message', role: 'assistant', content: [] },
          }));
          controller.enqueue(frame('response.content_part.added', {
            type: 'response.content_part.added', item_id: 'responses-output', output_index: 0, content_index: 0,
            part: { type: 'output_text', text: '' },
          }));
          controller.enqueue(frame('response.output_text.delta', {
            type: 'response.output_text.delta', item_id: 'responses-output', output_index: 0, content_index: 0, delta: prefix,
          }));
          window.breakInterruptedResponse = () => controller.error(new TypeError('Network connection was lost'));
        } }));
      }
      if (url.pathname.endsWith('/SubscribeRunEvents')) {
        const query = Object.fromEntries(url.searchParams.entries());
        const replay = await window.subscribeInterruptedResponse(query);
        let cursor = Number(query.AfterSeqId || 0);
        let subscriber;
        return streamResponse(new ReadableStream({
          start(controller) {
            subscriber = record => {
              if (record.SeqId <= cursor) return;
              cursor = record.SeqId;
              controller.enqueue(frame('conversation.event', record));
              if (record.EventType === 'run.completed') {
                subscribers.delete(subscriber);
                controller.close();
              }
            };
            request.signal.addEventListener('abort', () => {
              if (subscribers.delete(subscriber)) controller.error(new DOMException('Detached', 'AbortError'));
            }, { once: true });
            subscribers.add(subscriber);
            replay.forEach(subscriber);
          },
          cancel() { subscribers.delete(subscriber); },
        }));
      }
      return fetch(input, init);
    };
  }, { prefix });

  const runtimeRecord = (seqId, eventType, runtimeFields = {}) => {
    const { InvocationId: run } = admissions[0];
    const event = canonicalRuntimeRecord({
      seqId, eventType, itemId: 'runtime-reconnect-answer', itemKind: 'message',
      frame: {
        source: { framework: 'langgraph', metadata: {} },
        run_id: run, scope_id: 'langgraph-reconnect-scope', phase: 'final_answer',
        ...runtimeFields,
      },
    });
    event.InvocationId = run;
    event.Author = 'langgraph';
    event.Content.session_event.run_id = run;
    event.Metadata.run_id = run;
    return event;
  };
  const part = text => ({ content_type: 'text', part_id: 'langgraph-reconnect-answer-text', text });
  const append = (seq, text) => runtimeRecord(seq, 'item.updated', { op: 'append', update: part(text) });
  const compatibilityStatus = (seq, invocation) => ({
    EventId: 'reconnect-status-' + seq, SessionId: SESSION_ID, InvocationId: invocation, EventType: 'run_status',
    SeqId: seq, Timestamp: new Date(1788180974000 + seq * 1000).toISOString(),
    Content: { status: 'in_progress' },
  });
  const publish = async record => {
    records.push(record);
    await page.evaluate(event => window.publishRecoveredResponse(event), record);
  };
  await page.route('**/ListSessionMessages', async route => {
    if (route.request().postDataJSON().SessionId !== SESSION_ID) return route.fallback();
    const Items = records.map(Event => ({
      ItemId: Event.EventId, SeqId: Event.SeqId, EventType: Event.EventType, InvocationId: Event.InvocationId, Event,
    }));
    const seq = records.at(-1)?.SeqId ?? 0;
    await route.fulfill({ json: envelope({
      Messages: [], Items, HistoryView: 'items-v1', CursorSource: 'runtime', HistoryEpoch: 'responses-reconnect',
      LatestSeqId: seq, SnapshotSeqId: seq, HasMore: false, NextItemCursor: null,
    }) });
  });
  await page.route('**/GetSession', async route => {
    if (route.request().postDataJSON().SessionId !== SESSION_ID || !admissions.length || completed) return route.fallback();
    await route.fulfill({ json: envelope({ Session: {
      SessionId: SESSION_ID, ActiveInvocationId: admissions[0].InvocationId, ActiveRunStatus: 'in_progress',
    } }) });
  });

  const userRows = page.locator('[data-slot="message-list"] [data-slot="user-message"]');
  const models = page.locator('[data-slot="message-list"] [data-history-role="model"]');
  const avatars = page.locator('[data-slot="message-list"] [data-slot="assistant-message"] .lucide-bot');
  const expectTurn = async text => {
    await expect(userRows).toHaveText([question]);
    await expect(models).toHaveCount(1);
    await expect(models.getByText(text, { exact: true })).toBeVisible();
    await expect(avatars).toHaveCount(1);
  };
  await page.goto('/');
  await page.getByRole('textbox', { name: '发送消息…' }).fill(question);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expectTurn(prefix);
  expect(admissions).toHaveLength(1);
  const run = admissions[0].InvocationId;
  expect(admissions[0]).toMatchObject({ SessionId: SESSION_ID, ApiFormat: 'responses' });
  expect(run).toBeTruthy();
  await page.evaluate(() => {
    const transcript = document.querySelector('[data-slot="message-list"]');
    const samples = [];
    const sample = () => {
      const models = [...transcript.querySelectorAll('[data-history-role="model"]')];
      samples.push(models.map(row => [...row.querySelectorAll(
        '[data-slot="assistant-content"], [data-slot="processing-blocks"] > div.break-words',
      )].map(part => part.innerText).join('').trim()));
    };
    const observer = new MutationObserver(sample);
    observer.observe(transcript, { subtree: true, childList: true, attributes: true, characterData: true });
    sample();
    window.finishResponsesHandoffObservation = () => {
      observer.disconnect();
      sample();
      return samples;
    };
  });
  records.push(
    {
      EventId: 'reconnect-input', SessionId: SESSION_ID, InvocationId: run, EventType: 'user_message', SeqId: 1,
      Content: { role: 'user', parts: [{ content_type: 'text', text: question }] },
    },
    runtimeRecord(2, 'run.started', { status: 'running', item_id: undefined, item_kind: undefined }),
    compatibilityStatus(3, run),
  );
  await context.setOffline(true);
  try {
    await expect.poll(() => page.evaluate(() => navigator.onLine)).toBe(false);
    await page.evaluate(() => window.breakInterruptedResponse());
  } finally {
    await context.setOffline(false);
  }
  await expect.poll(() => subscriptions.length).toBeGreaterThan(0);
  expect(subscriptions[0]).toMatchObject({ SessionId: SESSION_ID, InvocationId: run, AfterSeqId: '0' });
  const waitForRender = () => page.evaluate(() => new Promise(resolve =>
    requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await waitForRender();
  await expectTurn(prefix);

  // Deliver the item lifecycle separately from the compatibility start
  // records. The replay begins behind the already-rendered wire prefix.
  await publish(runtimeRecord(4, 'item.started', { initial: { parts: [] } }));
  await publish(append(5, prefixParts[0]));
  await waitForRender();
  await expectTurn(prefix);
  await publish(compatibilityStatus(6, run));
  await waitForRender();
  await expectTurn(prefix);
  await publish(append(7, prefixParts[1]));
  await publish(append(8, updates[0]));
  await expectTurn(prefix + updates[0]);
  await waitForRender();
  const handoffSamples = await page.evaluate(() => window.finishResponsesHandoffObservation());
  expect(handoffSamples.length).toBeGreaterThan(1);
  expect(handoffSamples.filter(sample => sample.length !== 1 || !sample[0].startsWith(prefix))).toEqual([]);

  await page.getByText('另一个会话', { exact: true }).click();
  await expect(page.getByText('另一个会话的历史回复。')).toBeVisible();
  await publish(append(9, updates[1]));
  await expect(page.getByText(updates[1], { exact: false })).toHaveCount(0);
  await page.getByText('正在生成的会话', { exact: true }).click();
  await expectTurn(prefix + updates.slice(0, 2).join(''));

  await publish(append(10, updates[2]));
  const beforeReload = prefix + updates.slice(0, 3).join('');
  await expectTurn(beforeReload);
  const subscriptionsBeforeReload = subscriptions.length;
  await page.reload();
  await expectTurn(beforeReload);
  await expect.poll(() => subscriptions.length).toBeGreaterThan(subscriptionsBeforeReload);

  await publish(append(11, updates[3]));
  await expectTurn(answer);
  expect(records.every(record => record.EventType !== 'run.completed')).toBe(true);
  expect(admissions).toHaveLength(1);
  expect(subscriptions.every(query => query.SessionId === SESSION_ID && query.InvocationId === run)).toBe(true);

  completed = true;
  await publish(runtimeRecord(12, 'item.completed', { snapshot: { parts: [part(answer)] } }));
  await publish(runtimeRecord(13, 'run.completed', { status: 'completed', item_id: undefined, item_kind: undefined }));
  await expect(page.getByTestId('run-progress-indicator')).toHaveCount(0);
  await expectTurn(answer);
});

test('copies the complete Markdown answer when a Runtime supplies no feedback response ID', async ({ page, context }) => {
  const answer = '已核对 **两处** 配置。\n\n- 主节点\n- 备用节点';
  await installReconnectFixture(page, { completedSession: true });
  await page.route('**/ListSessionMessages', route => route.fulfill({ json: envelope({
    Messages: [{ MessageId: 'answer-without-feedback', Role: 'assistant', SeqId: 1, Content: { text: answer } }],
    LatestSeqId: 1, HasMore: false, NextCursor: null,
  }) }));
  await context.grantPermissions(['clipboard-read', 'clipboard-write']);
  await page.goto('/');
  const reply = page.locator('[data-message-id="answer-without-feedback"]');
  await expect(reply).toContainText('备用节点');
  await reply.hover();
  await reply.getByRole('button', { name: '复制', exact: true }).click({ timeout: 2500 });
  await expect.poll(() => page.evaluate(() => navigator.clipboard.readText())).toBe(answer);
  await expect(reply.getByRole('button', { name: '有帮助', exact: true })).toHaveCount(0);
});

test('opens the chat on the same navigation after bootstrap is throttled', async ({ page }) => {
  await installReconnectFixture(page, { completedSession: true });
  const attempts = [];
  await page.route('**/GetAgentUiBootstrap', async route => {
    attempts.push(Date.now());
    if (attempts.length > 2) return route.fallback();
    await route.fulfill({ status: 429, headers: { 'retry-after': '1' }, json: { Code: 429, Message: 'Try again later' } });
  });
  await page.goto('/');
  await expect(page.getByRole('textbox', { name: '发送消息…' })).toBeVisible({ timeout: 7500 });
  expect(attempts).toHaveLength(3);
  expect(attempts[1] - attempts[0]).toBeGreaterThanOrEqual(900);
  expect(attempts[2] - attempts[1]).toBeGreaterThanOrEqual(900);
});

test('kernel replay keeps the pinned timeline visible until the subscription catches up', async ({ page }) => {
  await installReconnectFixture(page, { kernelAgui: true });
  const prefix = '已经核对四周销售数据。';
  const full = prefix + '预计增长为百分之八。';
  const record = (seqId, eventType, text, frame = {}) => ({
    ...canonicalRuntimeRecord({ seqId, eventType, itemId: 'summary', itemKind: 'message',
      nativeKind: 'agentMessage', text, frame }),
    InvocationId: INVOCATION_ID,
  });
  const events = [
    record(1, 'run.started', '', { item_id: undefined, item_kind: undefined }),
    record(2, 'item.started', '', { initial: { parts: [] } }),
    record(3, 'item.updated', '已经核对'),
    record(4, 'item.updated', prefix),
    record(5, 'item.updated', full),
  ];
  await page.route('**/GetAgentStatus', route => route.fulfill({ json: envelope({
    schema_version: 1, agent_instance_id: 'fixture-instance', instance_state: 'ready',
    session_id: SESSION_ID, active_run_id: INVOCATION_ID, active_run_state: 'running',
    session_event_seq: 4, inbox_depth: 0,
    capability: { schema_version: 1, ...Object.fromEntries(['cancel', 'pause', 'resume', 'submit_interaction',
      'attach', 'steer', 'inject', 'checkpoint', 'durable_restore'].map(key => [key, { supported: true, mode: 'native' }])) },
  }) }));
  await page.route('**/ListSessionMessages', route => route.fulfill({ json: envelope({
    HistoryView: 'timeline-v1', HistoryEpoch: 'runtime-page', CursorSource: 'runtime',
    CursorCompatibleWithRuntime: true, SnapshotSeqId: 4, LatestSeqId: 4, HasMore: false, Messages: [],
    Items: events.slice(0, 4).map(Event => ({ ItemId: Event.EventId, SeqId: Event.SeqId,
      EventType: Event.EventType, InvocationId: INVOCATION_ID, Event })),
  }) }));
  await page.addInitScript(() => {
    const original = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      const url = new URL(new Request(input, init).url);
      if (!url.pathname.endsWith('/SubscribeRunEvents')) return original(input, init);
      window.resumeFrom = url.searchParams.get('AfterSeqId');
      return new Response(new ReadableStream({ start(controller) {
        window.deliver = records => {
          for (const event of records) {
            controller.enqueue(new TextEncoder().encode(`event: conversation.event\ndata: ${JSON.stringify(event)}\n\n`));
          }
        };
      } }), { headers: { 'Content-Type': 'text/event-stream' } });
    };
  });
  await page.goto('/');
  await expect(page.getByText(prefix, { exact: true })).toBeVisible();
  await expect.poll(() => page.evaluate(() => window.resumeFrom)).toBe('0');
  await page.evaluate(records => window.deliver(records), events.slice(0, 3));
  await page.evaluate(() => new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve))));
  await expect(page.getByText(prefix, { exact: true })).toHaveCount(1);
  await page.evaluate(records => window.deliver(records), events.slice(3));
  await expect(page.getByText(full, { exact: true })).toHaveCount(1);
  await expect(page.getByText(prefix, { exact: true })).toHaveCount(0);
});

test('reopening a completed run keeps one lazy disclosure, two sources and one rated answer', async ({ page }) => {
  await installReconnectFixture(page, { completedSession: true });
  const read = [];
  const messages = [
    [1, 'userMessage', '核实预算'], [22, 'reasoning'], [24, 'agentMessage', '先检查明细。'],
    [57, 'agentMessage', '预算符合预期。'], [77, 'reasoning'],
  ].map(([seq, kind, text]) => {
    const Event = canonicalRuntimeRecord({
      seqId: seq, eventType: 'item.completed', itemId: 'answer-' + seq,
      itemKind: kind === 'reasoning' ? 'reasoning' : 'message', nativeKind: kind, text,
    });
    Event.InvocationId = INVOCATION_ID;
    if (seq === 57) Event.Metadata = { ...Event.Metadata, response_id: INVOCATION_ID };
    return { ItemId: Event.EventId, SeqId: seq, InvocationId: INVOCATION_ID, EventType: Event.EventType, Event,
      ...(kind === 'reasoning' ? { ReasoningRef: { SeqId: seq } } : {}) };
  });
  await page.route('**/ListSessionMessages', async route => {
    const req = route.request().postDataJSON();
    const common = { HistoryView: 'timeline-v1', HistoryEpoch: 'page', CursorSource: 'runtime',
      SnapshotSeqId: 77, LatestSeqId: 77, HasMore: false, Messages: [] };
    if (req.ContentPart === 'reasoning') {
      read.push(req.ContentSeqId);
      return route.fulfill({ json: envelope({ ...common, ContentSeqId: req.ContentSeqId,
        ReasoningPatches: [{ Op: 'snapshot', Parts: [['part', '[start] ' + req.ContentSeqId]] }],
        NextReasoningAfterSeqId: null }) });
    }
    return route.fulfill({ json: envelope({ ...common, Items: messages }) });
  });
  await page.goto('/');
  for (const attempt of [0, 1]) {
    if (attempt) await page.reload();
    const thought = page.getByRole('button', { name: /已思考/ });
    await expect(thought).toHaveCount(1);
    await expect(page.getByText('预算符合预期。', { exact: true })).toHaveCount(1);
    await expect(page.getByRole('button', { name: '有帮助', exact: true })).toHaveCount(1);
    expect(read.length).toBe(attempt * 2);
    await thought.click();
    await expect(page.getByRole('region', { name: '思考正文' })).toHaveText('[start] 22 [start] 77');
    expect(read.slice(-2)).toEqual([22, 77]);
  }
});

for (const state of ['open', 'closed', 'loading']) {
  test(`prepending earlier reasoning keeps the reader's ${state} disclosure`, async ({ page }) => {
    await installReconnectFixture(page, { completedSession: true });
    const thought = page.getByRole('button', { name: /已思考/ });
    const body = page.getByRole('region', { name: '思考正文' });
    const reads = [];
    const closeEarly = state === 'closed';
    let finishRead;
    const pending = new Promise(resolve => { finishRead = resolve; });
    let releasePage;
    const ready = new Promise(resolve => { releasePage = resolve; });
    await page.route('**/ListSessionMessages', async route => {
      const req = route.request().postDataJSON();
      const common = { HistoryView: 'timeline-v1', HistoryEpoch: 'stable', CursorSource: 'runtime',
        SnapshotSeqId: 77, LatestSeqId: 77, HasMore: false, Messages: [] };
      if (req.ContentPart === 'reasoning') {
        reads.push(req.ContentSeqId);
        if (state === 'loading' && reads.length === 1) await pending;
        return route.fulfill({ json: envelope({ ...common, ContentSeqId: req.ContentSeqId,
          ReasoningPatches: [{ Op: 'snapshot', Parts: [['part', '段落' + req.ContentSeqId]] }],
          NextReasoningAfterSeqId: null }) });
      }
      const more = !req.ItemCursor;
      if (!more) await ready;
      const rows = more ? [[57, 'reasoning'], [77, 'agentMessage', '已核实预算。']]
        : [[1, 'userMessage', '核实预算'], [22, 'reasoning'], [24, 'agentMessage', '先查明细。']];
      const Items = rows.map(([seq, kind, text]) => {
        const Event = canonicalRuntimeRecord({ seqId: seq, eventType: 'item.completed', itemId: 'msg-' + seq,
          itemKind: kind === 'reasoning' ? 'reasoning' : 'message', nativeKind: kind, text });
        Event.InvocationId = INVOCATION_ID;
        return { ItemId: Event.EventId, SeqId: seq, InvocationId: INVOCATION_ID, EventType: Event.EventType, Event,
          ...(kind === 'reasoning' ? { ReasoningRef: { SeqId: seq } } : {}) };
      });
      return route.fulfill({ json: envelope({ ...common, Items, HasMore: more, NextItemCursor: more ? 'before57' : null }) });
    });
    await page.goto('/');
    await expect(thought).toHaveCount(1);
    await page.getByTestId('history-load-older').click();
    await thought.click();
    if (state === 'loading') await expect(body.getByRole('status')).toBeVisible();
    else await expect(body).toHaveText('段落57');
    if (closeEarly) await thought.click();
    releasePage();
    await expect(page.getByText('先查明细。', { exact: true })).toBeVisible();
    await expect(thought).toHaveCount(1);
    finishRead();
    await expect(thought).toHaveAttribute('aria-expanded', String(!closeEarly));
    if (closeEarly) {
      await expect(body).toHaveCount(0);
      expect(reads).toEqual([57]);
      await thought.click();
    }
    await expect(body.locator('pre')).toHaveText('段落22 段落57');
    await expect(page.getByText('已核实预算。', { exact: true })).toHaveCount(1);
    await thought.click();
    const count = reads.length;
    await thought.click();
    await expect(body.locator('pre')).toHaveText('段落22 段落57');
    expect(reads).toHaveLength(count);
  });
}

for (const scenario of ['supported', 'unsupported', 'retry']) {
  const supported = scenario !== 'unsupported';
  test(`restored kernel stop respects runtime cancellation with checkpoint stop off (${scenario})`, async ({ page }) => {
    const fixture = await installReconnectFixture(page, { kernelAgui: true, holdSubscription: true });
    const data = bootstrap(true);
    data.Capabilities.StopRun = false;
    await page.route('**/GetAgentUiBootstrap', route => route.fulfill({ json: envelope(data) }));
    await page.route('**/GetAgentStatus', route => route.fulfill({ json: envelope({
      schema_version: 1, agent_instance_id: 'fixture-instance', instance_state: 'ready',
      session_id: SESSION_ID, active_run_id: INVOCATION_ID, active_run_state: 'running',
      session_event_seq: 2, inbox_depth: 0,
      capability: {
        schema_version: 1, ...Object.fromEntries(['pause', 'resume', 'submit_interaction',
          'attach', 'steer', 'inject', 'checkpoint', 'durable_restore'].map(k => [k, { supported: true, mode: 'native' }])),
        cancel: supported ? { supported, mode: 'emulated', reason: 'stream_interrupt' } : { supported, mode: 'unavailable', reason: 'disabled' },
      },
    }) }));
    const cancellations = [];
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/CancelRun', async route => {
      cancellations.push(route.request().postDataJSON());
      if (scenario === 'retry' && cancellations.length === 1) {
        await route.fulfill({ status: 400, json: { Code: 400, Message: 'Cancel failed' } });
        return;
      }
      await gate;
      await route.fulfill({ json: envelope({}) });
    });
    try {
      await page.goto('/');
      await expect.poll(() => fixture.subscriptionRequests.length).toBe(1);
      const stop = page.getByRole('button', { name: '停止生成', exact: true });
      if (scenario === 'retry') {
        const failed = page.waitForResponse(response => response.url().endsWith('/CancelRun'));
        await stop.click();
        await (await failed).finished();
        await expect(page.getByTestId('run-progress-indicator')).toHaveText('取消请求失败，请重试');
        await expect(stop).toBeVisible();
      }
      const expected = scenario === 'retry' ? 2 : Number(supported);
      await stop.click();
      if (supported) {
        await expect.poll(() => cancellations.length).toBe(expected);
        await expect(page.getByTestId('run-progress-indicator')).toHaveText('正在取消…');
        await stop.click();
      } else {
        await expect(stop).toHaveCount(0);
      }
      release();
      fixture.releaseSubscription();
      await expect(stop).toHaveCount(0);
      expect(cancellations).toEqual(Array(expected).fill({
        AgentId: 'fixture-agent', SessionId: SESSION_ID, InvocationId: INVOCATION_ID,
      }));
    } finally {
      release();
      fixture.releaseSubscription();
    }
  });
}
