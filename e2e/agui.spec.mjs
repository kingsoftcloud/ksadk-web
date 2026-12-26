import { expect, test } from '@playwright/test';

const SESSION_ID = 'session-agui-e2e';
const CATALOG_ID = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';

function envelope(data) {
  return { Code: 0, Message: 'Success', Data: data };
}

function statusOperations() {
  return [
    {
      version: 'v0.9',
      createSurface: { surfaceId: 'fixture-status', catalogId: CATALOG_ID },
    },
    {
      version: 'v0.9',
      updateComponents: {
        surfaceId: 'fixture-status',
        components: [
          { id: 'root', component: 'Column', children: ['fixture-status-title'] },
          {
            id: 'fixture-status-title',
            component: 'Text',
            variant: 'h3',
            text: 'E2E 状态卡',
          },
        ],
      },
    },
  ];
}

function sse(events) {
  return events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join('');
}

function bootstrap() {
  return {
    Agent: { AgentId: 'fixture-agent', Name: 'AG-UI Fixture', Framework: 'langgraph' },
    ApiFormats: ['responses'],
    Capabilities: {
      Attachments: false,
      WorkspaceFiles: false,
      Approval: true,
      Thinking: true,
      StopRun: true,
      ResumeRun: false,
      // The direct AG-UI HTTP stream is browser-attached: it is only
      // selected when the agent does not require resumable runs.
      RunLifecycle: { Enabled: false },
    },
    HostedChat: {
      PreferredTransport: 'ag-ui',
      Transports: [
        {
          Protocol: 'ag-ui',
          Runtime: 'copilotkit',
          Endpoint: '/agentengine/agui',
          Version: '0.1.19',
          Capabilities: { A2UI: true, Interrupt: true, Cancel: true },
        },
        {
          Protocol: 'responses',
          Runtime: 'ksadk',
          Endpoint: '/v1/responses',
          Version: 'v1',
          Capabilities: { A2UI: false, Interrupt: true, Cancel: true },
        },
      ],
    },
    Model: { id: 'fixture-model', display_name: 'Fixture Model' },
  };
}

async function installFixture(page, settings = bootstrap()) {
  const state = { feedback: [], approved: false, uploaded: 0, runAgent: 0, created: false, started: false, aguiBodies: [], title: 'AG-UI fixture', titleSource: 'ai', renames: [] };

  // AG-UI is the intended transport in this fixture. Explicitly advertise
  // canonical ConversationSurface absence so production fallback semantics
  // are exercised instead of receiving Vite's index.html with HTTP 200.
  await page.route('**/api/v1/agents/**/conversation-surface**', async (route) => {
    await route.fulfill({
      status: 404,
      contentType: 'application/json',
      body: JSON.stringify({ error: 'conversation surface unavailable in AG-UI fixture' }),
    });
  });

  await page.route('**/agentengine/agui', async (route) => {
    const body = route.request().postDataJSON();
    state.aguiBodies.push(body);
    state.started = true;
    const isResume = Array.isArray(body.resume) && body.resume.length > 0;
    const events = isResume
      ? [
          { type: 'RUN_STARTED', threadId: SESSION_ID, runId: body.runId },
          { type: 'TEXT_MESSAGE_START', messageId: 'assistant-resumed', role: 'assistant' },
          { type: 'TEXT_MESSAGE_CONTENT', messageId: 'assistant-resumed', delta: '审批已完成。' },
          { type: 'TEXT_MESSAGE_END', messageId: 'assistant-resumed' },
          { type: 'RUN_FINISHED', threadId: SESSION_ID, runId: body.runId, outcome: { type: 'success' }, metadata: { response_id: 'durable-reply' } },
        ]
      : [
          { type: 'RUN_STARTED', threadId: SESSION_ID, runId: body.runId },
          { type: 'TEXT_MESSAGE_START', messageId: 'assistant-approval', role: 'assistant' },
          { type: 'TEXT_MESSAGE_CONTENT', messageId: 'assistant-approval', delta: '需要人工确认。' },
          { type: 'TOOL_CALL_START', toolCallId: 'tool-write', toolCallName: 'write_file' },
          { type: 'TOOL_CALL_ARGS', toolCallId: 'tool-write', delta: '{"path":"demo.txt"}' },
          {
            type: 'ACTIVITY_SNAPSHOT',
            messageId: 'activity-status',
            activityType: 'a2ui-surface',
            content: { surfaceId: 'fixture-status', a2ui_operations: statusOperations() },
          },
          { type: 'TEXT_MESSAGE_END', messageId: 'assistant-approval' },
          { type: 'TOOL_CALL_END', toolCallId: 'tool-write' },
          {
            type: 'RUN_FINISHED',
            threadId: SESSION_ID,
            runId: body.runId,
            outcome: {
              type: 'interrupt',
              interrupts: [{
                id: 'approval-write',
                reason: 'approval',
                message: '确认写入 demo.txt？',
                toolCallId: 'tool-write',
                metadata: {
                  tool_name: 'write_file',
                  arguments: { path: 'demo.txt' },
                  approval_level: 'elevated',
                },
              }],
            },
          },
        ];
    await route.fulfill({
      status: 200,
      contentType: 'text/event-stream',
      body: sse(events),
    });
  });

  await page.route('**/agentengine/api/v1/**', async (route) => {
    const action = new URL(route.request().url()).pathname.split('/').pop();
    if (action === 'UpsertResponseFeedback') {
      const body = route.request().postDataJSON();
      state.feedback.push(body);
      if (state.feedback.length === 1) {
        return route.fulfill({ json: { Code: 409, ReasonCode: 'FEEDBACK_TARGET_PENDING' } });
      }
      if (state.feedback.length === 2) {
        return route.fulfill({ json: { Code: 400, Message: 'unverified test reply' } });
      }
      return route.fulfill({ json: envelope({ Feedback: body }) });
    }
    if (action === 'CreateSession') state.created = true;
    if (action === 'RunAgent') state.runAgent++;
    if (action === 'UploadFile') {
      state.uploaded++;
      return route.fulfill({ json: envelope({ FileData: {
        fileUri: 'ae-upload://' + String(state.uploaded).repeat(32),
      } }) });
    }
    if (action === 'UpdateSession') {
      const body = route.request().postDataJSON();
      state.renames.push(body);
      state.title = body.Title;
      state.titleSource = 'manual';
    }
    const session = { SessionId: SESSION_ID, AgentId: 'fixture-agent', Title: state.title, TitleSource: state.titleSource, UpdatedAt: new Date().toISOString() };
    const history = state.approved
      ? [
          {
            MessageId: 'assistant-approval',
            Role: 'assistant',
            Content: { text: '需要人工确认。' },
            ToolEvents: [{
              Name: 'write_file',
              Args: { path: 'demo.txt' },
              Status: 'approved',
              ApprovalRequestId: 'approval-write',
              Protocol: 'ag-ui',
            }],
            Activities: [{
              SurfaceId: 'fixture-status',
              Content: { a2ui_operations: statusOperations() },
            }],
          },
          {
            MessageId: 'assistant-resumed', ResponseId: 'durable-reply',
            Role: 'assistant',
            Content: { text: '审批已完成。' },
          },
        ]
      : state.started ? [{ MessageId: 'assistant-approval', Role: 'assistant', InvocationId: 'run-original',
          Content: { text: '需要人工确认。' }, ToolEvents: [{ Name: 'write_file', Status: 'paused',
            ApprovalRequestId: 'approval-write', Protocol: 'ag-ui', Args: { path: 'demo.txt' } }] }] : [];
    const payloadByAction = {
      GetAgentUiBootstrap: settings,
      ListSessions: {
        Sessions: state.created
          ? [session]
          : [],
        Total: state.created ? 1 : 0,
        Page: 1,
        PageSize: 30,
      },
      ListAgentModels: { Models: [{ id: 'fixture-model', display_name: 'Fixture Model' }] },
      CreateSession: { Session: { SessionId: SESSION_ID, AgentId: 'fixture-agent' } },
      GetSession: { Session: session },
      UpdateSession: { Session: session },
      ListSessionMessages: { Messages: history, LatestSeqId: history.length, HasMore: false, NextCursor: null },
      ListSessionCheckpoints: { Checkpoints: [] },
      ListToolReceipts: { ToolReceipts: [] },
      GetResponseFeedback: null,
    };
    await route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(envelope(payloadByAction[action] ?? {})) });
  });
  return state;
}

for (const touch of [false, true]) {
  test.describe('sidebar layout ' + (touch ? 'touch' : 'mouse'), () => {
    test.use({ hasTouch: touch });
    test('long titles and session actions remain separate on focus and hover', async ({ page }) => {
      const settings = bootstrap();
      settings.Capabilities.SessionRename = true;
      const fixture = await installFixture(page, settings);
      fixture.created = true;
      fixture.title = '会话名称'.repeat(25);
      await page.goto('/');
      const select = page.getByRole('button', { name: /会话名称/ });
      const time = select.locator('span').last();
      const rename = page.getByRole('button', { name: '重命名会话' });
      const check = async () => {
        await expect(rename).toBeVisible();
        const right = await select.evaluate(e => e.getBoundingClientRect().right);
        const left = await rename.evaluate(e => e.parentElement.getBoundingClientRect().left);
        expect(right).toBeLessThanOrEqual(left);
        expect(await select.locator('span').first().evaluate(e => e.scrollWidth > e.clientWidth)).toBe(true);
      };
      if (touch) {
        await check();
        await page.getByRole('button', { name: '置顶会话', exact: true }).tap();
        await expect(page.getByRole('button', { name: '取消置顶会话' })).toBeVisible();
        await page.getByTitle('删除会话').click({ trial: true });
        await rename.tap();
        await expect(page.getByRole('dialog', { name: '重命名会话' })).toBeVisible();
      } else {
        await select.hover();
        await check();
        await select.click();
        await page.mouse.move(900, 500);
        await check();
        await expect(time).toBeHidden();
        await page.keyboard.press('Tab');
        await check();
        await page.keyboard.press('Tab');
        await expect(rename).toBeFocused();
        await check();
      }
    });
  });
}

test('renames a session and restores its title after reload', async ({ page }) => {
  // Hosted UI loads the scoped npm stylesheet instead of the standalone CSS.
  await page.route('**/src/index.css', async (route) => {
    const css = await route.fetch({ url: new URL('/src/embed.css', route.request().url()).href });
    await route.fulfill({ response: css });
  });
  const settings = bootstrap();
  settings.Capabilities.SessionRename = true;
  const fixture = await installFixture(page, settings);
  fixture.created = true;
  await page.goto('/');
  await expect(page.getByRole('button', { name: 'AG-UI fixture' })).toBeVisible();

  await page.getByRole('button', { name: 'AG-UI fixture' }).hover();
  await page.getByRole('button', { name: '重命名会话' }).click();
  const dialog = page.getByRole('dialog', { name: '重命名会话' });
  const nameInput = dialog.getByRole('textbox', { name: '会话名称' });
  await expect(dialog).toHaveCSS('position', 'fixed');
  await expect(nameInput).toBeInViewport();
  await expect(nameInput).toBeFocused();
  await nameInput.click();
  await nameInput.fill('  手动修改后的会话  ');
  await dialog.getByRole('button', { name: '保存' }).click();
  await expect(page.getByRole('button', { name: '手动修改后的会话' })).toBeVisible();
  expect(fixture.renames).toEqual([{
    AgentId: 'fixture-agent', SessionId: SESSION_ID, Title: '手动修改后的会话',
  }]);

  await page.reload();
  await expect(page.getByRole('button', { name: '手动修改后的会话' })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole('button', { name: '打开历史记录' }).click();
  await expect(page.getByRole('dialog', { name: '历史记录' })).toHaveCSS('position', 'fixed');
  await page.getByRole('button', { name: '重命名会话' }).click();
  await expect(dialog).toHaveCSS('position', 'fixed');
  await expect(nameInput).toBeInViewport();
  await expect(nameInput).toHaveValue('手动修改后的会话');
  await dialog.getByRole('button', { name: '取消' }).click();
  expect(fixture.renames).toHaveLength(1);
});

test('projects AG-UI activity, resumes approval, and replays terminal state', async ({ page }) => {
  const fixture = await installFixture(page);
  await page.goto('/');

  await expect(page.getByText('AG-UI Fixture', { exact: true })).toBeVisible();
  const composer = page.locator('textarea[placeholder^="发送消息"]');
  await composer.fill('请写入 demo.txt');
  await composer.press('Enter');

  await expect(page.getByText('E2E 状态卡')).toBeVisible();
  // 0.3.2: the AG-UI interrupt is normalized into one durable
  // Interaction — the tray carries the decision UI, the history anchor
  // is read-only.
  await expect(page.getByTestId('interaction-tray')).toBeVisible();
  await expect(page.getByTestId('interaction-history-anchor')).toHaveAttribute(
    'data-interaction-status',
    'pending',
  );
  await expect(page.getByRole('button', { name: '批准并继续' })).toBeVisible();
  await page.getByRole('button', { name: '批准并继续' }).click();

  await expect.poll(() => fixture.aguiBodies.length).toBe(2);
  expect(fixture.aguiBodies[1].resume).toEqual([
    {
      interruptId: 'approval-write',
      status: 'resolved',
      payload: { decision: 'approve' },
    },
  ]);
  await expect(page.getByText('审批已完成。')).toBeVisible();
  await expect(page.getByTestId('interaction-history-anchor')).toHaveAttribute(
    'data-interaction-status',
    'resolved',
  );

  const up = page.getByRole('button', { name: '有帮助', exact: true });
  await expect(up).toHaveCount(1);
  await up.click();
  await expect(page.getByRole('status').filter({ hasText: '回复正在同步' })).toBeVisible();
  await up.click();
  const rejected = page.getByRole('status').filter({ hasText: '反馈未保存' });
  await expect(rejected).toBeVisible();
  await expect(page.getByText('回复正在同步', { exact: false })).toHaveCount(0);
  await expect(page.getByText('unverified test reply')).toHaveCount(0);
  await expect(page.getByRole('button', { name: '删除反馈' })).toHaveCount(0);
  expect(fixture.feedback).toHaveLength(2);
  await up.click();
  await expect.poll(() => fixture.feedback.map(item => item.ResponseId)).toEqual(Array(3).fill('durable-reply'));
  await expect(rejected).toHaveCount(0);
  await expect(page.getByRole('button', { name: '删除反馈' })).toBeVisible();
  fixture.approved = true;
  await page.reload();
  await expect(up).toHaveCount(1);
  await expect(page.getByText('E2E 状态卡')).toBeVisible();
  await expect(page.getByText('审批已完成。')).toBeVisible();
  await expect(page.getByRole('button', { name: '批准并继续' })).toHaveCount(0);

  await page.setViewportSize({ width: 390, height: 844 });
  await expect(composer).toBeInViewport();
  await expect(page.getByText('E2E 状态卡')).toBeInViewport();
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
});

test('legacy AG-UI approval restores above the composer after refresh and resumes once', async ({ page }) => {
  const fixture = await installFixture(page);
  await page.goto('/');
  const composer = page.getByPlaceholder('发送消息…');
  await composer.fill('请写入 demo.txt');
  await composer.press('Enter');
  await expect(page.getByTestId('interaction-tray')).toBeVisible();
  await page.reload();
  await expect(page.getByTestId('interaction-tray')).toHaveCount(1);
  await expect(page.locator('[data-slot="tool-approval-status"]')).toHaveCount(1);
  await expect(page.locator('[data-slot="message-list"]').getByRole('button', { name: /允许执行|批准并继续|^拒绝$/ })).toHaveCount(0);
  expect(fixture.aguiBodies).toHaveLength(1);
  await page.getByTestId('interaction-approve').dblclick();
  await expect.poll(() => fixture.aguiBodies.length).toBe(2);
  expect(fixture.aguiBodies[1].resume).toEqual([{ interruptId: 'approval-write', status: 'resolved', payload: { decision: 'approve' } }]);
  await expect(page.getByText('审批已完成。')).toBeVisible();
  await expect(page.getByTestId('interaction-tray')).toHaveCount(0);
  fixture.approved = true;
  await page.reload();
  await expect(page.getByText('审批已完成。')).toBeVisible();
  await expect(page.getByTestId('interaction-tray')).toHaveCount(0);
  expect(fixture.aguiBodies).toHaveLength(2);
});

for (const preferred of ['ag-ui', 'responses']) {
  test(`shows the attachment transport notice only for an AG-UI draft (${preferred})`, async ({ page }) => {
    const settings = bootstrap();
    settings.Capabilities.Attachments = true;
    settings.HostedChat.PreferredTransport = preferred;
    const fixture = await installFixture(page, settings);
    await page.goto('/');
    await expect(page.getByText('AG-UI Fixture', { exact: true })).toBeVisible();
    const notice = page.getByRole('status').filter({ hasText: 'RunAgent' });
    await expect(notice).toHaveCount(0);
    for (const [name, mimeType] of [['note.txt', 'text/plain'], ['graph.png', 'image/png']]) {
      await page.locator('input[type=file]').setInputFiles({ name, mimeType, buffer: Buffer.from('test') });
      const remove = page.getByRole('button', { name: `移除附件 ${name}` });
      await expect(remove).toBeVisible();
      if (preferred === 'ag-ui') await expect(notice).toBeVisible();
      else await expect(notice).toHaveCount(0);
      await remove.click();
      await expect(notice).toHaveCount(0);
    }
    expect(fixture.aguiBodies).toEqual([]);
    expect(fixture.created).toBe(false);
  });
}


for (const [references, reload] of [[false, false], [true, false], [false, true], [true, true]]) {
  test(`AG-UI ordered mixed input and approval without retransmission (references=${references}, reload=${reload})`, async ({ page }) => {
    const settings = bootstrap();
    settings.Capabilities.Attachments = true;
    Object.assign(settings.HostedChat.Transports[0].Capabilities, {
      InputImage: true, InputDocument: true, InputFileReference: references,
    });
    const fixture = await installFixture(page, settings);
    await page.goto('/');
    await expect(page.getByText('AG-UI Fixture', { exact: true })).toBeVisible();
    await page.locator('input[type=file]').setInputFiles([
      { name: 'sample.png', mimeType: 'image/png', buffer: Buffer.from('picture') },
      { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes') },
    ]);
    await expect(page.getByRole('button', { name: '移除附件 notes.txt' })).toBeVisible();
    await expect(page.getByRole('status').filter({ hasText: 'RunAgent' })).toHaveCount(0);
    const composer = page.locator('textarea[placeholder^="发送消息"]');
    await composer.fill('阅读两个文件再提取金额');
    await composer.press('Enter');
    await expect(page.getByText('E2E 状态卡')).toBeVisible();
    expect(fixture.aguiBodies).toHaveLength(1);
    const content = fixture.aguiBodies[0].messages.at(-1).content;
    expect(content.map(part => part.type)).toEqual(['text', 'image', 'document']);
    expect(content[1].source.type).toBe(references ? 'file' : 'data');
    if (reload) {
      await page.reload();
      await expect(page.getByTestId('interaction-tray')).toHaveCount(1);
      expect(fixture.aguiBodies).toHaveLength(1);
      expect(fixture.uploaded).toBe(references ? 2 : 0);
    }
    await page.getByRole('button', { name: '批准并继续' }).click();
    await expect(page.getByText('审批已完成。')).toBeVisible();
    expect(fixture.aguiBodies).toHaveLength(2);
    expect(fixture.aguiBodies[1].resume).toHaveLength(1);
    expect(JSON.stringify(fixture.aguiBodies[1])).not.toContain(content[1].source.value);
    expect(JSON.stringify(fixture.aguiBodies[1])).not.toContain(content[2].source.value);
    expect(fixture.uploaded).toBe(references ? 2 : 0);
    expect(fixture.runAgent).toBe(0);
  });
}


test('keeps the failed attachment draft editable and does not submit a partial turn', async ({ page }) => {
  const settings = bootstrap();
  settings.Capabilities.Attachments = true;
  Object.assign(settings.HostedChat.Transports[0].Capabilities, {
    InputDocument: true, InputFileReference: true,
  });
  const fixture = await installFixture(page, settings);
  await page.route('**/agentengine/api/v1/UploadFile', route => route.fulfill({ json: envelope({}) }));
  await page.goto('/');
  const composer = page.locator('textarea[placeholder^="发送消息"]');
  await expect(composer).toBeVisible();
  await page.locator('input[type=file]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
  });
  await composer.fill('请提取文件摘要');
  const attempted = page.waitForResponse(response => response.url().endsWith('/UploadFile'));
  await composer.press('Enter');
  await attempted;
  await expect(composer).toHaveValue('请提取文件摘要');
  await expect(page.getByRole('button', { name: '移除附件 notes.txt' })).toBeVisible();
  expect(fixture.aguiBodies).toHaveLength(0);
  expect(fixture.runAgent).toBe(0);
});

test('retries a partial upload without resending the first same-name file', async ({ page }) => {
  const settings = bootstrap();
  settings.Capabilities.Attachments = true;
  Object.assign(settings.HostedChat.Transports[0].Capabilities, {
    InputImage: true, InputDocument: true, InputFileReference: true,
  });
  const fixture = await installFixture(page, settings);
  let attempts = 0;
  await page.route('**/agentengine/api/v1/UploadFile', route => {
    attempts++;
    if (attempts === 2) return route.fulfill({ json: envelope({}) });
    return route.fallback();
  });
  await page.goto('/');
  const composer = page.locator('textarea[placeholder^="发送消息"]');
  await expect(composer).toBeVisible();
  await page.locator('input[type=file]').setInputFiles(['north', 'south'].map(text => ({
    name: '单据 #1.txt', mimeType: 'text/plain', buffer: Buffer.from(text),
  })));
  const files = page.getByRole('button', { name: '移除附件 单据 #1.txt' });
  await expect(files).toHaveCount(2);
  await composer.fill('按顺序读出两笔单据');
  await composer.press('Enter');
  await expect.poll(() => attempts).toBe(2);
  await expect(composer).toHaveValue('按顺序读出两笔单据');
  await expect(files).toHaveCount(2);
  expect(fixture.aguiBodies).toHaveLength(0);
  await composer.press('Enter');
  await expect.poll(() => fixture.aguiBodies.length).toBe(1);
  expect(attempts).toBe(3);
  expect(fixture.uploaded).toBe(2);
  expect(fixture.aguiBodies[0].messages.at(-1).content.slice(1).map(p => p.source.value))
    .toEqual(['ae-upload://' + '1'.repeat(32), 'ae-upload://' + '2'.repeat(32)]);
  expect(fixture.runAgent).toBe(0);
});

for (const intent of ['text', 'file', 'enter', 'idle', 'saved']) {
  test(`startup directory preserves the intended destination for ${intent}`, async ({ page }) => {
    const settings = bootstrap();
    settings.Capabilities.Attachments = true;
    Object.assign(settings.HostedChat.Transports[0].Capabilities, { InputDocument: true, InputFileReference: true });
    const fixture = await installFixture(page, settings);
    const other = { SessionId: 'older', AgentId: 'fixture-agent', Title: 'Earlier conversation', TitleSource: 'manual' };
    let release;
    const gate = new Promise(resolve => { release = resolve; });
    await page.route('**/agentengine/api/v1/ListSessions', async route => {
      await gate;
      await route.fulfill({ json: envelope({ Sessions: [other], Total: 1, Page: 1, PageSize: 30 }) });
    });
    if (intent === 'saved') {
      await page.addInitScript(id => localStorage.setItem('ksadk:webui:selected-session:fixture-agent', id), SESSION_ID);
    }
    let creates = 0;
    page.on('request', request => {
      if (request.url().endsWith('/CreateSession')) creates++;
    });
    const pending = page.waitForRequest('**/ListSessions');
    await page.goto('/');
    await pending;
    const editor = page.getByPlaceholder('发送消息…');
    const question = 'A new request';
    const file = page.getByRole('button', { name: '移除附件 notes.txt' });
    try {
      if (intent === 'file') {
        await page.locator('input[type=file]').setInputFiles({
          name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
        });
        await expect(file).toBeVisible();
      } else if (intent !== 'idle') {
        await editor.fill(question);
        if (intent === 'enter' || intent === 'saved') await editor.press('Enter');
      }
    } finally {
      release();
    }
    await expect(page.getByText(other.Title, { exact: true }).first()).toBeVisible();
    if (intent === 'idle') {
      await expect(page.locator('[aria-current="page"]')).toContainText(other.Title);
      expect(fixture.created).toBe(false);
      return;
    }
    if (intent === 'text' || intent === 'file') {
      if (intent === 'file') await expect(file).toBeVisible();
      else await expect(editor).toHaveValue(question);
      expect(fixture.aguiBodies).toHaveLength(0);
      await editor.press('Enter');
    }
    await expect(page.getByTestId('interaction-tray')).toBeVisible();
    expect(creates).toBe(intent === 'saved' ? 0 : 1);
    expect(fixture.aguiBodies.map(body => body.threadId)).toEqual([SESSION_ID]);
    if (intent !== 'file') expect(JSON.stringify(fixture.aguiBodies[0].messages)).toContain(question);
    expect(fixture.uploaded).toBe(intent === 'file' ? 1 : 0);
    expect(fixture.runAgent).toBe(0);
  });
}

for (const saved of [false, true]) {
  test(`directory failure retries in place with a ${saved ? 'selected session' : 'new draft'}`, async ({ page }) => {
    const settings = bootstrap();
    settings.Capabilities.Attachments = true;
    Object.assign(settings.HostedChat.Transports[0].Capabilities, { InputDocument: true, InputFileReference: true });
    const fixture = await installFixture(page, settings);
    if (saved) {
      await page.setViewportSize({ width: 390, height: 844 });
      await page.addInitScript(id => localStorage.setItem('ksadk:webui:selected-session:fixture-agent', id), SESSION_ID);
    }
    const attempts = [];
    const failures = saved ? 1 : 3;
    const other = { SessionId: 'other', AgentId: 'fixture-agent', Title: 'Other conversation', TitleSource: 'manual' };
    await page.route('**/agentengine/api/v1/ListSessions', async route => {
      attempts.push(route.request().postData());
      if (attempts.length <= failures) {
        return route.fulfill({ status: saved ? 503 : 429, headers: { 'Retry-After': '0' }, body: 'unavailable' });
      }
      await route.fulfill({ json: envelope({ Sessions: [other], Total: 1, Page: 1, PageSize: 30 }) });
    });
    await page.goto('/');
    const editor = page.locator('textarea[placeholder^="发送消息"]');
    const file = page.getByRole('button', { name: '移除附件 notes.txt' });
    await editor.fill('Keep this draft');
    await page.locator('input[type=file]').setInputFiles({
      name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
    });
    await expect(file).toBeVisible();
    if (saved) await page.getByRole('button', { name: '打开历史记录' }).click();
    await expect(page.getByText('会话列表加载失败')).toBeVisible();
    await expect(page.getByText('没有匹配的会话')).toHaveCount(0);
    expect(attempts).toHaveLength(failures);
    await page.getByRole('button', { name: '重试加载会话列表' }).click();
    await expect(page.getByText(other.Title, { exact: true })).toBeVisible();
    expect(attempts).toHaveLength(failures + 1);
    expect(new Set(attempts).size).toBe(1);
    await expect(page.getByText('会话列表加载失败')).toHaveCount(0);
    if (saved) await page.keyboard.press('Escape');
    await expect(editor).toHaveValue('Keep this draft');
    await expect(file).toBeVisible();
    expect(fixture.created).toBe(false);
    expect(fixture.aguiBodies).toHaveLength(0);
    await editor.press('Enter');
    await expect(page.getByTestId('interaction-tray')).toBeVisible();
    expect(fixture.created).toBe(!saved);
    expect(fixture.aguiBodies.map(body => body.threadId)).toEqual([SESSION_ID]);
    expect(fixture.uploaded).toBe(1);
    expect(fixture.runAgent).toBe(0);
  });
}

test('keeps drafts and failed uploads with their originating session across navigation', async ({ page }) => {
  const settings = bootstrap();
  settings.Capabilities.Attachments = true;
  Object.assign(settings.HostedChat.Transports[0].Capabilities, { InputDocument: true, InputFileReference: true });
  const fixture = await installFixture(page, settings);
  const sessions = [SESSION_ID, 'second'].map((SessionId, i) => ({
    SessionId, AgentId: 'fixture-agent', Title: i ? '验收乙' : '验收甲', TitleSource: 'manual',
  }));
  await page.route('**/agentengine/api/v1/ListSessions', route => route.fulfill({
    json: envelope({ Sessions: sessions, Total: 2, Page: 1, PageSize: 30 }),
  }));
  await page.route('**/agentengine/api/v1/GetSession', route => route.fulfill({
    json: envelope({ Session: sessions.find(s => s.SessionId === route.request().postDataJSON().SessionId) }),
  }));
  const upload = new Promise(resolve => page.route('**/agentengine/api/v1/UploadFile', route => resolve(route)));
  await page.goto('/');
  const editor = page.locator('textarea[placeholder^="发送消息"]');
  const file = page.getByRole('button', { name: '移除附件 notes.txt' });
  const select = title => page.getByRole('complementary').getByText(title, { exact: true }).first().click();
  await select('验收甲');
  await editor.fill('未发送的草稿');
  await page.locator('input[type=file]').setInputFiles({
    name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('notes'),
  });
  await expect(file).toBeVisible();
  await select('验收乙');
  await expect(file).toHaveCount(0);
  await expect(editor).toHaveValue('');
  await editor.fill('乙的草稿');
  await select('验收甲');
  await expect(editor).toHaveValue('未发送的草稿');
  await expect(file).toBeVisible();
  await editor.press('Enter');
  const route = await upload;
  await select('验收乙');
  await route.fulfill({ json: envelope({}) });
  await expect(editor).toHaveValue('乙的草稿');
  await expect(file).toHaveCount(0);
  await select('验收甲');
  await expect(editor).toHaveValue('未发送的草稿');
  await expect(file).toBeVisible();
  const storage = await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]));
  expect(storage).not.toMatch(/notes\.txt|未发送的草稿|乙的草稿/);
  await page.reload();
  await expect(page.getByText(/请重新选择附件/)).toBeVisible();
  await expect(file).toHaveCount(0);
  await select('验收乙');
  await expect(page.getByText(/请重新选择附件/)).toHaveCount(0);
  expect(fixture.aguiBodies).toHaveLength(0);
  expect(fixture.runAgent).toBe(0);
});

for (const action of ['reload', 'stop']) {
  test(`never sends a partial message on ${action} during upload`, async ({ page }) => {
    const settings = bootstrap();
    settings.Capabilities.Attachments = true;
    Object.assign(settings.HostedChat.Transports[0].Capabilities, { InputDocument: true, InputFileReference: true });
    const fixture = await installFixture(page, settings);
    const upload = new Promise(resolve => page.route('**/agentengine/api/v1/UploadFile', route => resolve(route)));
    await page.goto('/');
    const editor = page.locator('textarea[placeholder^="发送消息"]');
    await editor.fill('处理上传中断');
    await page.locator('input[type=file]').setInputFiles({
      name: 'input.txt', mimeType: 'text/plain', buffer: Buffer.from('input'),
    });
    await editor.press('Enter');
    const route = await upload;
    if (action === 'reload') {
      await page.reload();
      await expect(page.getByText(/请重新选择附件/)).toBeVisible();
      await expect(page.getByRole('button', { name: '移除附件 input.txt' })).toHaveCount(0);
    } else {
      await page.locator('button[title="停止生成"],button[title="保留恢复点并结束本次执行"]').first().click();
      await route.fulfill({ json: envelope({}) });
      await expect(editor).toHaveValue('处理上传中断');
      await expect(page.getByRole('button', { name: '移除附件 input.txt' })).toBeVisible();
    }
    expect(fixture.aguiBodies).toHaveLength(0);
    expect(fixture.runAgent).toBe(0);
  });
}

for (const protocol of ['ag-ui', 'responses']) {
  test(`keeps the last valid form and recovers after an oversized live card on ${protocol}`, async ({ page }) => {
    const settings = bootstrap();
    settings.HostedChat.PreferredTransport = protocol;
    settings.HostedChat.Transports = settings.HostedChat.Transports.filter(t => t.Protocol === protocol);
    settings.HostedChat.Transports[0].Capabilities.A2UI = true;
    await installFixture(page, settings);
    const errors = [];
    page.on('pageerror', error => errors.push(error.name));
    const agui = protocol === 'ag-ui';
    const sizes = [200, 201, 1];
    let sent = 0;
    await page.route(agui ? '**/agentengine/agui' : '**/agentengine/api/v1/RunAgent', async route => {
      const n = sizes[sent++];
      const { runId } = route.request().postDataJSON();
      const surfaceId = 's' + n;
      const messageId = 'm' + n;
      const text = '完成核对 ' + n;
      const catalogId = 'a2ui.org/catalogs/basic/v1.0';
      const components = [{ id: 'root', component: 'Form', title: '核对单',
        fields: Array.from({ length: n }, (_, i) => ({ name: 'f' + i, label: '字段' + i })) }];
      const events = agui ? [
        { type: 'RUN_STARTED', threadId: SESSION_ID, runId },
        { type: 'TEXT_MESSAGE_START', messageId, role: 'assistant' },
        { type: 'TEXT_MESSAGE_CONTENT', messageId, delta: text },
        { type: 'ACTIVITY_SNAPSHOT', messageId: 'card' + n, activityType: 'a2ui-surface',
          content: { surfaceId, a2ui_operations: [
            { version: 'v0.9', createSurface: { surfaceId, catalogId } },
            { version: 'v0.9', updateComponents: { surfaceId, components } },
          ] } },
        { type: 'TEXT_MESSAGE_END', messageId },
        { type: 'RUN_FINISHED', threadId: SESSION_ID, runId, outcome: { type: 'success' } },
      ] : [
        { type: 'response.created', response: { id: messageId } },
        { type: 'response.output_text.done', output_index: 0, item_id: messageId, text },
        { type: 'a2ui.surface.begin', surface_id: surfaceId, surface: {
          surface_id: surfaceId, catalog_id: catalogId, components, data_model: {},
        } },
        { type: 'response.completed', response: { id: messageId, status: 'completed', output_text: text } },
      ];
      await route.fulfill({ status: 200, contentType: 'text/event-stream', body: sse(events) });
    });
    await page.goto('/');
    const editor = page.locator('[data-slot=composer-form] textarea').first();
    const box = page.locator('[data-slot=message-list]').first();
    for (const n of sizes) {
      await editor.fill('核对 ' + n);
      await editor.press('Enter');
      await expect(box).toContainText('完成核对 ' + n);
      if (n === 201) await expect(box).toContainText('未通过兼容目录校验');
      const fields = box.locator('form input, form textarea');
      await expect(fields).toHaveCount(n === 1 ? 201 : 200);
      if (!agui) await expect(fields.first()).toBeDisabled();
    }
    expect(sent).toBe(3);
    expect(errors).toHaveLength(0);
  });
}

test('keeps a delayed new chat and its approval out of the previously selected conversation', async ({ page }) => {
  const fixture = await installFixture(page);
  const old = { SessionId: 'older', AgentId: 'fixture-agent', Title: 'Earlier conversation', TitleSource: 'manual' };
  const fresh = { ...old, SessionId: SESSION_ID, Title: 'New conversation' };
  await page.route('**/ListSessions', route => {
    const sessions = fixture.created ? [fresh, old] : [old];
    return route.fulfill({ json: envelope({ Sessions: sessions, Total: sessions.length, Page: 1, PageSize: 30 }) });
  });
  await page.route('**/ListSessionMessages', route => route.request().postDataJSON().SessionId !== old.SessionId
    ? route.fallback()
    : route.fulfill({ json: envelope({
        Messages: [{ MessageId: 'old-user', Role: 'user', Content: { text: 'Only in earlier chat' } }],
        LatestSeqId: 1, HasMore: false, NextCursor: null,
      }) }));
  const creating = new Promise(resolve => page.route('**/CreateSession', route => resolve(route)));
  await page.goto('/');
  const side = page.getByRole('complementary');
  const main = page.locator('main');
  const input = page.getByPlaceholder('发送消息…');
  await expect(main).toContainText('Only in earlier chat');
  await side.getByText('新对话', { exact: true }).click();
  const create = await creating;
  await input.fill('New question');
  await input.press('Enter');
  await expect(main).toContainText('New question');
  await side.getByText(old.Title, { exact: true }).click();
  await expect(main).toContainText('Only in earlier chat');
  await expect.soft(main).not.toContainText('New question', { timeout: 1000 });
  await input.fill('Draft for earlier chat');
  fixture.created = true;
  await create.fulfill({ json: envelope({ Session: fresh }) });
  await expect.poll(() => fixture.aguiBodies.length).toBe(1);
  expect(fixture.aguiBodies[0]).toMatchObject({ threadId: SESSION_ID });
  expect(fixture.aguiBodies[0].messages.at(-1).content).toBe('New question');
  await expect(side.getByText(fresh.Title, { exact: true })).toBeVisible();
  await expect(side.locator('[aria-current=page]')).toContainText(old.Title);
  await expect(input).toHaveValue('Draft for earlier chat');
  await expect(main).toContainText('Only in earlier chat');
  await expect(main).not.toContainText(/New question|需要人工确认|write_file/);
  await side.getByText(fresh.Title, { exact: true }).click();
  await expect(main).toContainText('需要人工确认');
  await expect(main).not.toContainText('Only in earlier chat');
  expect(fixture.runAgent).toBe(0);
  expect(fixture.aguiBodies).toHaveLength(1);
});

for (const start of ['welcome', 'new button']) {
  test(`keeps the next input as a draft while creating the first session from ${start}`, async ({ page }) => {
    const fixture = await installFixture(page);
    const creates = [];
    const creating = new Promise(resolve => page.route('**/CreateSession', route => {
      creates.push(route);
      resolve(route);
    }));
    await page.goto('/');
    const newChat = page.getByRole('complementary').getByText('新对话', { exact: true });
    const input = page.getByPlaceholder('发送消息…');
    if (start === 'new button') await newChat.click();
    await input.fill('First question');
    await input.press('Enter');
    const create = await creating;
    await newChat.click();
    await expect(page.locator('main')).toContainText('First question');
    await input.fill('Not submitted');
    await input.press('Enter');
    await expect(input).toHaveValue('Not submitted');
    await expect(page.getByTitle('发送消息', { exact: true })).toBeDisabled();
    await create.fallback();
    await expect(page.getByTestId('interaction-tray')).toBeVisible();
    await expect(input).toHaveValue('Not submitted');
    await expect(page.locator('main')).not.toContainText('发送队列');
    expect(creates).toHaveLength(1);
    expect(fixture.aguiBodies.map(body => [body.threadId, body.messages.at(-1).content]))
      .toEqual([[SESSION_ID, 'First question']]);
  });
}

test('keeps the welcome-page question when returning before the first history row is available', async ({ page }) => {
  const fixture = await installFixture(page);
  const old = { SessionId: 'earlier', AgentId: 'fixture-agent', Title: 'Earlier chat', TitleSource: 'manual' };
  const directory = new Promise(resolve => page.route('**/ListSessions', route => resolve(route), { times: 1 }));
  const creating = new Promise(resolve => page.route('**/CreateSession', route => resolve(route), { times: 1 }));
  const running = new Promise(resolve => page.route('**/agentengine/agui', route => resolve(route), { times: 1 }));
  await page.goto('/');
  const input = page.getByPlaceholder('发送消息…');
  const side = page.getByRole('complementary');
  const main = page.locator('main');
  await input.fill('First question');
  await input.press('Enter');
  const create = await creating;
  await (await directory).fulfill({ json: envelope({ Sessions: [old], Total: 1, Page: 1, PageSize: 30 }) });
  await side.getByText(old.Title, { exact: true }).click();
  await expect(main).not.toContainText('First question');
  await input.fill('Earlier draft');
  await create.fallback();
  const stream = await running;
  await expect(input).toHaveValue('Earlier draft');
  const history = page.waitForResponse(response => response.url().endsWith('/ListSessionMessages')
    && response.request().postDataJSON().SessionId === SESSION_ID);
  await side.getByText('新对话', { exact: true }).nth(1).click();
  await history;
  await expect(main.getByText('First question', { exact: true })).toHaveCount(1);
  await stream.fallback();
  await expect(page.getByTestId('interaction-tray')).toBeVisible();
  await expect(main.getByText('First question', { exact: true })).toHaveCount(1);
  expect(fixture.aguiBodies).toHaveLength(1);
});
