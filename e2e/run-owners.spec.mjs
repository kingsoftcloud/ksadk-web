import { expect, test } from '@playwright/test';

const audit = async page => JSON.parse(await page.getByTestId('audit').textContent());
const selection = async page => JSON.parse(await page.getByTestId('selection').textContent());
const send = async (page, text) => {
  await page.getByRole('textbox').fill(text);
  await page.getByRole('textbox').press('Enter');
  await expect(page.getByRole('textbox')).toHaveValue('');
};
const click = (page, name) => page.getByRole('button', { name, exact: true }).click();

test.beforeEach(async ({ page }) => {
  await page.goto('/e2e/run-owners.html');
  await expect.poll(async () => (await selection(page)).status).toBe('ready');
});

test('an empty new draft hides the previous programmatic queue without discarding it', async ({ page }) => {
  await send(page, 'A first');
  await expect(page.getByTestId('run-progress-indicator')).toHaveText('正在提交…');
  await click(page, 'Send via API');
  await expect(page.getByText('发送队列 · 1', { exact: true })).toBeVisible();
  const draftA = (await selection(page)).conversationId;
  await click(page, 'New conversation');
  const draftB = (await selection(page)).conversationId;
  expect(draftB).not.toBe(draftA);
  expect(await selection(page)).toMatchObject({ sessionId: null, isStreaming: false });
  await expect(page.getByTestId('run-progress-indicator')).toHaveCount(0);
  await expect(page.getByText('API follow-up', { exact: true })).toHaveCount(0);
  expect((await audit(page)).creations).toHaveLength(1);

  await click(page, 'Resolve creation 1');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(1);
  await click(page, 'Finish run 1');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(2);
  expect((await audit(page)).runs[1]).toMatchObject({ sessionId: 'native-1', text: 'API follow-up' });
  expect(await selection(page)).toMatchObject({ conversationId: draftB, sessionId: null });
  await expect(page.getByText('API follow-up', { exact: true })).toHaveCount(0);
  await click(page, 'Finish run 2');
});

test('four drafts bind in reverse order; background API queue and cancellation keep their owner', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  page.on('console', message => { if (message.type() === 'error') errors.push(message.text()); });
  await send(page, 'A first');
  await click(page, 'Send via API');
  for (const label of ['B', 'C', 'D']) {
    await click(page, 'New conversation');
    await send(page, `${label} first`);
  }
  await expect.poll(async () => (await audit(page)).creations.length).toBe(4);
  const selectedDraft = (await selection(page)).conversationId;
  await page.getByRole('textbox').fill('D unsent input');
  for (const id of [4, 3, 2, 1]) await click(page, `Resolve creation ${id}`);
  await expect.poll(async () => (await audit(page)).runs.length).toBe(4);
  expect((await audit(page)).runs.map(run => [run.sessionId, run.text])).toEqual([
    ['native-4', 'D first'], ['native-3', 'C first'], ['native-2', 'B first'], ['native-1', 'A first'],
  ]);
  expect(await selection(page)).toMatchObject({ conversationId: selectedDraft, sessionId: 'native-4', isStreaming: true });
  await expect(page.getByRole('textbox')).toHaveValue('D unsent input');
  await click(page, 'Emit run 4');
  await click(page, 'Finish run 4');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(5);
  expect((await audit(page)).runs[4]).toMatchObject({ sessionId: 'native-1', text: 'API follow-up', agentId: 'agent-a' });
  for (const id of [2, 3, 5]) {
    await click(page, `Emit run ${id}`);
    await click(page, `Finish run ${id}`);
  }
  await expect.poll(async () => (await audit(page)).streaming).toEqual(['native-4']);
  await expect(page.getByTestId('timeline')).not.toContainText('API follow-up');
  await expect(page.getByTestId('timeline')).not.toContainText('output 4');
  await click(page, 'Emit run 1');
  await expect(page.getByTestId('timeline')).toContainText('output 1');
  await page.getByTitle('停止生成', { exact: true }).click();
  await expect.poll(async () => (await audit(page)).cancellations.length).toBe(1);
  const state = await audit(page);
  expect(state.cancellations[0]).toEqual({ agentId: 'agent-a', sessionId: 'native-4', invocationId: state.runs[0].invocationId });
  await expect(page.getByRole('textbox')).toHaveValue('D unsent input');
  await expect.poll(async () => (await audit(page)).streaming).toEqual([]);
  expect(errors).toEqual([]);
  await testInfo.attach('run-audit', { body: JSON.stringify(await audit(page), null, 2), contentType: 'application/json' });
});

test('late native creation keeps the submitted Agent and does not replace the new Agent draft', async ({ page }, testInfo) => {
  await send(page, 'old Agent task');
  await click(page, 'Switch Agent');
  await expect.poll(async () => (await selection(page)).agentId).toBe('agent-b');
  await expect.poll(async () => (await selection(page)).status).toBe('ready');
  const draftB = (await selection(page)).conversationId;
  await page.getByRole('textbox').fill('new Agent draft');
  await click(page, 'Resolve creation 1');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(1);
  expect((await audit(page)).runs[0]).toMatchObject({ agentId: 'agent-a', sessionId: 'native-1' });
  expect(JSON.stringify((await audit(page)).runs[0].body)).toContain('model-agent-a');
  expect(await selection(page)).toMatchObject({ agentId: 'agent-b', conversationId: draftB, sessionId: null, isStreaming: false });
  await expect(page.getByRole('textbox')).toHaveValue('new Agent draft');
  await page.getByRole('textbox').press('Enter');
  await click(page, 'Resolve creation 2');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(2);
  expect((await audit(page)).runs[1]).toMatchObject({ agentId: 'agent-b', sessionId: 'native-2', text: 'new Agent draft' });
  await click(page, 'Emit run 1');
  await click(page, 'Finish run 1');
  await expect(page.getByTestId('timeline')).not.toContainText('output 1');
  await expect.poll(async () => (await selection(page)).isStreaming).toBe(true);
  await click(page, 'Finish run 2');
  await testInfo.attach('agent-audit', { body: JSON.stringify(await audit(page), null, 2), contentType: 'application/json' });
});

test('failed native creation surfaces an error without inventing an execution identity', async ({ page }) => {
  await send(page, 'failed submission stays visible');
  await click(page, 'Fail creation 1');
  await expect(page.getByTestId('timeline')).toContainText('CreateSession unavailable');
  await expect(page.getByTestId('timeline')).toContainText('failed submission stays visible');
  expect((await audit(page)).runs).toEqual([]);
  expect((await selection(page)).sessionId).toBeNull();
  await expect(page.getByRole('textbox')).toBeEditable();
});

test('IME confirmation and empty Enter neither submit nor stop a running conversation', async ({ page }) => {
  const input = page.getByRole('textbox');
  await input.fill('中文候选词');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(input).toHaveValue('中文候选词');
  expect((await audit(page)).creations).toEqual([]);
  await input.press('Enter');
  await click(page, 'Resolve creation 1');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(1);
  await input.press('Enter');
  await input.fill('分行');
  await input.press('Shift+Enter');
  await expect(input).toHaveValue('分行\n');
  await input.fill('第二条消息');
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', isComposing: true });
  await expect(input).toHaveValue('第二条消息');
  expect((await audit(page)).cancellations).toEqual([]);
  expect((await audit(page)).runs).toHaveLength(1);
  await input.press('Enter');
  await expect(input).toHaveValue('第二条消息');
  await click(page, 'Finish run 1');
  await expect.poll(async () => (await selection(page)).isStreaming).toBe(false);
  await input.dispatchEvent('keydown', { key: 'Enter', code: 'Enter', repeat: true });
  await expect(input).toHaveValue('第二条消息');
  expect((await audit(page)).runs).toHaveLength(1);
  await input.press('Enter');
  await expect(input).toHaveValue('');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(2);
  expect((await audit(page)).runs[1]).toMatchObject({ text: '第二条消息', sessionId: 'native-1' });
  await click(page, 'Finish run 2');
});

test('manual turns keep each reply immediately after its submitting user message', async ({ page }) => {
  const input = page.getByRole('textbox');
  await send(page, 'first question');
  await input.fill('second question');
  await input.press('Enter');
  await expect(input).toHaveValue('second question');
  await click(page, 'Resolve creation 1');
  await expect.poll(async () => (await audit(page)).runs.length).toBe(1);
  for (const id of [1, 2, 3]) {
    await click(page, `Emit run ${id}`);
    if (id === 2) await input.fill('third question');
    await click(page, `Finish run ${id}`);
    await expect.poll(async () => (await selection(page)).isStreaming).toBe(false);
    expect((await audit(page)).runs).toHaveLength(id);
    if (id < 3) await input.press('Enter');
  }
  await expect.poll(async () => (await audit(page)).streaming).toEqual([]);
  const transcript = await page.getByTestId('timeline').innerText();
  const phrases = ['first question', 'output 1', 'second question', 'output 2', 'third question', 'output 3'];
  for (let index = 1; index < phrases.length; index++) {
    expect(transcript.indexOf(phrases[index - 1])).toBeGreaterThanOrEqual(0);
    expect(transcript.indexOf(phrases[index])).toBeGreaterThan(transcript.indexOf(phrases[index - 1]));
  }
});

for (const outcome of ['finish', 'stop', 'fail']) {
  test(`Enter preserves the draft and files until manual submission after ${outcome}`, async ({ page }) => {
    await send(page, 'first request');
    await click(page, 'Resolve creation 1');
    await click(page, 'Emit run 1');
    const input = page.getByRole('textbox');
    await input.fill('unsent request');
    await page.locator('input[type=file]').setInputFiles({
      name: 'draft.txt', mimeType: 'text/plain', buffer: Buffer.from('draft'),
    });
    await input.press('Enter');
    await expect(input).toHaveValue('unsent request');
    const removeFile = page.getByRole('button', { name: '移除附件 draft.txt' });
    await expect(removeFile).toBeVisible();
    await expect(page.getByText(/发送队列/)).toHaveCount(0);
    await expect(page.getByTestId('timeline')).not.toContainText('unsent request');
    expect((await audit(page)).outbox).toHaveLength(1);
    if (outcome === 'stop') await page.getByTitle('停止生成', { exact: true }).click();
    else if (outcome === 'fail') await page.evaluate(() => {
      window.dispatchEvent(new CustomEvent('fixture:responses:1', {
        detail: { type: 'response.failed', response: { status: 'failed', error: { message: 'Example error' } } },
      }));
    });
    else await click(page, 'Finish run 1');

    await expect.poll(async () => (await selection(page)).isStreaming).toBe(false);
    await expect(input).toHaveValue('unsent request');
    await expect(removeFile).toBeVisible();
    expect((await audit(page)).runs).toHaveLength(1);
    await removeFile.click();
    await send(page, 'revised request');
    await click(page, 'Finish run 2');
    await expect.poll(async () => (await audit(page)).streaming).toEqual([]);
    expect((await audit(page)).runs.map(run => run.text)).toEqual(['first request', 'revised request']);
    expect((await audit(page)).cancellations).toHaveLength(outcome === 'stop' ? 1 : 0);
  });
}

for (const [mode, label] of [['enabled', '开启'], ['disabled', '关闭']]) {
  test(`thinking ${mode} preserves the visible timeline through a final-only answer`, async ({ page }, testInfo) => {
    const timeline = page.getByTestId('timeline');
    const frame = data => page.evaluate(payload =>
      window.dispatchEvent(new CustomEvent('fixture:responses:1', { detail: payload })), data);
    const thought = timeline.getByText('正在思考…', { exact: true });
    await page.getByRole('button', { name: /模型 .*推理/ }).click();
    await click(page, label);
    await send(page, '查询记录');
    await click(page, 'Resolve creation 1');
    await expect.poll(async () => (await audit(page)).runs[0]?.body.ModelOptions?.thinking.type).toBe(mode);
    await expect(timeline.getByTestId('run-progress-indicator')).toHaveText('正在等待回复…');
    if (mode === 'enabled') {
      await frame({ type: 'response.reasoning.delta', item_id: 'r1', output_index: 0, delta: '先确定范围。' });
      await expect(thought).toHaveCount(1);
      await thought.click();
      await expect(timeline.getByText('先确定范围。')).toBeVisible();
    }
    await frame({ type: 'response.output_text.delta', delta: '开始查询。' });
    await expect(timeline.getByText('开始查询。', { exact: true })).toBeVisible();
    await expect(thought).toHaveCount(0);
    await frame({ type: 'response.tool_call', name: 'lookup', args: {} });
    await expect(timeline.getByTestId('run-progress-indicator')).toHaveText('正在等待工具返回…');
    await frame({ type: 'response.tool_result', name: 'lookup', output: '3' });
    if (mode === 'enabled') {
      await frame({ type: 'response.reasoning.delta', item_id: 'r2', delta: '整理结果。' });
      await expect(thought).toHaveCount(1);
    }
    await frame({ type: 'response.output_text.done', text: '找到三条。' });
    if (mode === 'enabled') {
      await frame({ type: 'response.output_item.done', output_index: 0, item: {
        id: 'upstream-r1', type: 'reasoning', summary: [{ text: '先确定范围，再核对来源。' }],
      } });
      await expect(timeline.locator('[data-slot="processing-blocks"] > div').first())
        .toContainText('先确定范围，再核对来源。');
    }
    await click(page, 'Finish run 1');
    await expect(timeline.getByTestId('run-progress-indicator')).toHaveCount(0);
    const expected = mode === 'enabled'
      ? ['已思考', '开始查询。', 'lookup', '找到三条。'] : ['开始查询。', 'lookup', '找到三条。'];
    const blocks = timeline.locator('[data-slot="processing-blocks"] > div');
    await expect(blocks).toHaveCount(expected.length);
    if (mode === 'enabled') {
      await expect(timeline.getByRole('button', { name: /已思考/ })).toHaveCount(1);
      await expect(blocks.first()).toContainText(/先确定范围，再核对来源。.*整理结果。/s);
    }
    for (const [index, value] of expected.entries()) {
      await expect(blocks.nth(index)).toContainText(value);
      if (index) expect((await blocks.nth(index).boundingBox()).y)
        .toBeGreaterThan((await blocks.nth(index - 1).boundingBox()).y);
    }
    await timeline.screenshot({ path: testInfo.outputPath(`thinking-${mode}.png`) });
  });
}
