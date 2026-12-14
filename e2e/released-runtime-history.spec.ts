import { expect, test, type Locator, type Page, type Response } from '@playwright/test';

// Seed the disposable Runtime database with e2e/fixtures/seed-released-runtime-history.py.
test.skip(!process.env.KSADK_RELEASED_RUNTIME_FACADE && !process.env.KSADK_HISTORY_FACADES,
  'Set KSADK_RELEASED_RUNTIME_FACADE for one release or KSADK_HISTORY_FACADES for a release matrix.');

test.beforeEach(async ({ page }, testInfo) => {
  const target = testInfo.project.metadata.facade ?? process.env.KSADK_RELEASED_RUNTIME_FACADE;
  await page.route('**/agentengine/api/v1/**', async route => {
    const req = route.request();
    const url = new URL(req.url());
    const response = await route.fetch({ url: new URL(url.pathname + url.search, target).href,
      headers: { ...req.headers(), 'x-ksc-account-id': 'acct-1' } });
    await route.fulfill({ response });
  });
});

// A single user action can read several wire pages before publishing a visible row
// and the final cursor together. Keep every response so sequence checks span the batch.
async function readHistoryBatch(page: Page, slot: string, button: Locator) {
  const sessionId = 'local-heavy-' + slot;
  const previous = await page.evaluate(id => {
    const h = (window as any).localHistoryProbe().history[id];
    return h?.nextItemCursor ?? h?.nextCursor ?? null;
  }, sessionId);
  const responses: Response[] = [];
  const matches = (r: Response) => r.url().endsWith('/ListSessionMessages')
    && r.request().postDataJSON()?.SessionId === sessionId && !r.request().postDataJSON()?.ContentSeqId;
  const collect = (r: Response) => { if (matches(r)) responses.push(r); };
  page.on('response', collect);
  try {
    await Promise.all([page.waitForResponse(matches), button.evaluate(el => (el as HTMLButtonElement).click())]);
    await page.waitForFunction(({ sessionId, previous }) => {
      const h = (window as any).localHistoryProbe().history[sessionId];
      return h && !h.error && !h.isLoadingInitial && !h.isLoadingOlder
        && (!h.hasMore || (h.nextItemCursor ?? h.nextCursor) !== previous);
    }, { sessionId, previous });
    return responses;
  } finally {
    page.off('response', collect);
  }
}

test('retains chat messages and their negotiated page cursor across an older-page timeout', async ({ page }) => {
  const cursors: unknown[] = [];
  let failNext = false;
  await page.route('**/ListSessionMessages', async route => {
    const req = route.request();
    cursors.push(req.postDataJSON().ItemCursor ?? req.postDataJSON().BeforeSeqId ?? null);
    if (failNext) {
      failNext = false;
      await route.fulfill({ json: { Code: 504, Message: 'History timeout', Data: null } });
      return;
    }
    await route.fallback();
  });
  await page.goto('/e2e/fixtures/local-heavy-history.html');
  const nextPage = () => page.waitForResponse(r => r.url().endsWith('/ListSessionMessages'))
    .then(r => r.json()).then(r => r.Data);
  const countMarkers = (data: any) => data.HistoryView === 'items-v1'
    ? data.Items.filter((item: any) => ['user_message', 'assistant_message'].includes(item.EventType)).length
    : data.Messages.length;
  const cursor = (data: any) => data.NextItemCursor || data.NextCursor;
  const messages = () => page.evaluate(() => (window as any).localHistoryProbe().messages
    .filter((m: any) => m.role === 'model' || m.role === 'user').map((m: any) => m.content)
    .filter((text: string) => text.startsWith('ordinary-marker-')));
  const history = () => page.evaluate(() => (window as any).localHistoryProbe().history['local-heavy-B']);
  const firstRead = nextPage();
  await page.getByRole('button', { name: 'Open B', exact: true }).click();
  const first = await firstRead;
  await expect.poll(messages).toHaveLength(countMarkers(first));
  await expect.poll(async () => (await history()).isLoadingInitial).toBe(false);
  const before = await messages();
  expect(before.at(-1)).toBe('ordinary-marker-120');
  const tools = await page.evaluate(() => (window as any).localHistoryProbe().messages
    .flatMap((m: any) => Object.values(m.tools || {})));
  expect(tools).toContainEqual(expect.objectContaining({ name: 'example_lookup', status: 'completed' }));
  const older = page.getByTestId('history-load-older');
  failNext = true;
  await older.click();
  const retry = page.getByTestId('history-reload-error').getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  expect(await messages()).toEqual(before);
  const expectedCursors = [null, cursor(first)];
  let previous = first;
  let button = retry;
  while (previous.HasMore) {
    for (const response of await readHistoryBatch(page, 'B', button)) {
      expectedCursors.push(cursor(previous));
      const body = await response.json();
      expect(body.Code).toBe(0);
      previous = body.Data;
    }
    button = older;
  }
  await expect.poll(messages).toHaveLength(120);
  expect(await messages()).toEqual(Array.from({ length: 120 }, (_, i) => 'ordinary-marker-' + (i + 1)));
  expect(cursors).toEqual(expectedCursors);
});

// Playwright records a step for each expect. Compare every sequence number
// in wire order, with one step per page so trace bookkeeping for 17k events
// does not dominate the measured time to load older messages.
function expectContiguousPage(items: { SeqId: number }[], before: number) {
  expect(items.length).toBeGreaterThan(0);
  const first = before - items.length;
  expect(items.map(item => item.SeqId)).toStrictEqual(
    Array.from({ length: items.length }, (_, index) => first + index),
  );
  return first;
}

test('opens the giant call and exhausts every compatible item page', async ({ page }) => {
  test.setTimeout(15 * 60_000);
  await page.goto('/e2e/fixtures/local-heavy-history.html');
  let cursor: string | null = null;
  let total = 0;
  let boundary = 17329;
  do {
    const button = page.getByRole('button', { name: total ? 'Older A' : 'Open A', exact: true });
    for (const received of await readHistoryBatch(page, 'A', button)) {
      const { Code, Data } = await received.json();
      expect(Code).toBe(0);
      if (Data.HistoryView !== 'items-v1') {
        expect(Data.HasMore).toBe(false);
        expect(Data.Messages).toHaveLength(2);
        break;
      }
      expect(received.request().postDataJSON().ItemCursor ?? null).toBe(cursor);
      boundary = expectContiguousPage(Data.Items, boundary);
      total += Data.Items.length;
      cursor = Data.NextItemCursor;
    }
  } while (cursor);
  if (total) expect(total).toBe(17328);
  await expect(page.getByText('browser-marker-1', { exact: true })).toBeVisible();
  await expect(page.getByText('browser-marker-17328', { exact: true })).toBeVisible();
  if (total) {
    await page.getByRole('button', { name: /展开.*历史事件/ }).click();
    const text = await page.locator('pre').filter({ hasText: 'browser-marker-2' }).innerText();
    expect([...text.matchAll(/browser-marker-(\d+)/g)].map(match => Number(match[1])))
      .toEqual(Array.from({ length: 17326 }, (_, index) => index + 2));
  }
});

test('displays a rich giant invocation in sequence order with distinct same-name tools across pages', async ({ page }, testInfo) => {
  test.setTimeout(15 * 60_000);
  await page.goto('/e2e/fixtures/local-heavy-history.html');
  const pages: number[] = [];
  let boundary = 17329;
  let cursor: string | null = null;
  let fail = false;
  const requests: string[] = [];
  await page.route('**/ListSessionMessages', async route => {
    requests.push(route.request().postDataJSON().ItemCursor || '');
    if (!fail) return route.fallback();
    fail = false;
    await route.fulfill({ json: { Code: 504, Message: 'History timeout', Data: null } });
  });
  const apply = async (button: Locator) => {
    for (const received of await readHistoryBatch(page, 'C', button)) {
      const { Code, Data } = await received.json();
      expect(Code).toBe(0);
      expect(Data.HistoryView).toBe('items-v1');
      expect(received.request().postDataJSON().ItemCursor ?? null).toBe(cursor);
      boundary = expectContiguousPage(Data.Items, boundary);
      cursor = Data.NextItemCursor;
    }
  };
  const started = Date.now();
  await apply(page.getByRole('button', { name: 'Open C', exact: true }));
  await expect(page.getByText('rich-model-final', { exact: true })).toBeVisible();
  const firstPaintMs = Date.now() - started;
  const readModel = () => page.evaluate(() => (window as any).localHistoryProbe().messages.map((m: any) => ({
    role: m.role, text: m.content, reasoning: m.reasoning, seq: m.historyOrder?.seq,
    tools: Object.values(m.tools || {}).map((tool: any) => ({ id: tool.callId, name: tool.name,
      args: tool.args, output: tool.output, status: tool.status })),
  })));
  // The first user input is hydrated independently of the item page.
  await expect(page.getByText('rich-user-opening', { exact: true })).toBeVisible();
  const late = await readModel();
  expect(late.flatMap((row: any) => row.tools).map((tool: any) => tool.id)).toEqual(['lookup-B', 'lookup-A']);
  fail = true;
  await page.getByTestId('history-load-older').click();
  const retry = page.getByTestId('history-reload-error').getByRole('button', { name: '重试' });
  await expect(retry).toBeVisible();
  expect(await readModel()).toEqual(late);
  let checkedPartialCalls = false;
  let button = retry;
  // Depending on the negotiated page size, the initial page can already contain
  // B's arguments and result while A still has only its result.
  do {
    if (boundary <= 17232 && boundary > 17199) {
      const partial = (await readModel()).flatMap((row: any) => row.tools);
      expect(partial).toHaveLength(2);
      expect(partial.find((tool: any) => tool.id === 'lookup-B')).toMatchObject({
        args: expect.stringContaining('rich-argument-B'), output: expect.stringContaining('rich-result-B'), status: 'error',
      });
      expect(partial.find((tool: any) => tool.id === 'lookup-A')).toMatchObject({
        args: '', output: expect.stringContaining('rich-result-A'), status: 'completed',
      });
      checkedPartialCalls = true;
    }
    const then = Date.now();
    await apply(button);
    pages.push(Date.now() - then);
    button = page.getByRole('button', { name: 'Older C', exact: true });
  } while (cursor);
  expect(requests[1]).toBe(requests[2]);
  expect(boundary).toBe(1);
  expect(checkedPartialCalls).toBe(true);
  const rows = await readModel();
  const text = rows.filter((row: any) => row.role === 'user' || row.role === 'model')
    .map((row: any) => row.text).filter(Boolean);
  expect(text).toEqual(['rich-user-opening', 'rich-model-opening', 'rich-model-before-tools',
    'rich-model-during-tools', 'rich-model-after-tools', 'rich-model-final']);
  expect(rows.map((row: any) => row.reasoning).filter(Boolean)).toEqual(['rich-reasoning-opening', 'rich-reasoning-ending']);
  expect(rows.flatMap((row: any) => row.tools.map((tool: any) => ({
    seq: row.seq, id: tool.id, name: tool.name, args: JSON.parse(tool.args),
    output: JSON.parse(tool.output), status: tool.status,
  })))).toEqual([
    { seq: 17199, id: 'lookup-A', name: 'example_lookup', args: {term: 'rich-argument-A'},
      output: { value: 'rich-result-A' }, status: 'completed' },
    { seq: 17232, id: 'lookup-B', name: 'example_lookup', args: {term: 'rich-argument-B'},
      output: { value: 'rich-result-B' }, status: 'error' },
  ]);
  // Inspect the actual expandable cards. A retained fact in the store alone
  // cannot prove that both same-name calls and their outcomes are readable.
  const visibleTool = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: 'example_lookup' }) });
  await expect(visibleTool).toHaveCount(2);
  for (const [i, letter] of ['A', 'B'].entries()) {
    const details = visibleTool.nth(i);
    await details.locator('summary').click();
    await expect(details).toContainText('rich-argument-' + letter);
    await expect(details).toContainText('rich-result-' + letter);
    if (letter === 'B') await expect(details.locator('summary')).toContainText('失败');
  }
  for (const summary of await page.locator('summary').filter({ hasText: '思考过程' }).all()) await summary.click();
  for (const expected of ['rich-reasoning-opening', 'rich-reasoning-ending', ...text]) {
    await expect(page.getByText(expected, { exact: true })).toBeVisible();
  }
  const chronological = await page.locator('main').innerText();
  const markers = ['rich-user-opening', 'rich-reasoning-opening', 'rich-model-opening', 'rich-model-before-tools',
    'rich-argument-A', 'rich-argument-B', 'rich-model-during-tools', 'rich-reasoning-ending',
    'rich-model-after-tools', 'rich-model-final'];
  const positions = markers.map(marker => chronological.indexOf(marker));
  expect(positions.every(position => position >= 0)).toBe(true);
  expect(positions).toEqual([...positions].sort((a,b) => a-b));
  const sorted = [...pages].sort((a,b) => a-b);
  const metrics = { project: testInfo.project.name, test: testInfo.title, firstPaintMs, olderPages: pages.length, p50OlderMs: sorted[Math.floor(pages.length * .5)],
    p95OlderMs: sorted[Math.floor(pages.length * .95)], maxOlderMs: sorted.at(-1) };
  console.log('rich-history-browser', JSON.stringify(metrics));
  await testInfo.attach('history-timings', { body: JSON.stringify(metrics), contentType: 'application/json' });
  if (process.env.KSADK_HISTORY_FIRST_PAINT_MS) {
    expect(firstPaintMs).toBeLessThanOrEqual(Number(process.env.KSADK_HISTORY_FIRST_PAINT_MS));
  }
  if (process.env.KSADK_HISTORY_OLDER_P95_MS) {
    expect(metrics.p95OlderMs).toBeLessThanOrEqual(Number(process.env.KSADK_HISTORY_OLDER_P95_MS));
  }
});

test('expands the exact large tool result on its earlier call without eager content reads', async ({ page }) => {
  const offsets: number[] = [];
  page.on('request', req => {
    if (req.url().endsWith('/ListSessionMessages') && req.postDataJSON()?.ContentSeqId) {
      expect(req.postDataJSON().ContentSeqId).toBe(161);
      offsets.push(req.postDataJSON().ContentOffset);
    }
  });
  await page.goto('/e2e/fixtures/local-heavy-history.html');
  let cursor: string | null = null;
  let callPage = -1;
  let resultPage = -1;
  let pageIndex = 0;
  let boundary = 163;
  do {
    const button = page.getByRole('button', { name: pageIndex ? 'Older D' : 'Open D', exact: true });
    for (const received of await readHistoryBatch(page, 'D', button)) {
      const { Code, Data } = await received.json();
      expect(Code).toBe(0);
      expect(Data.HistoryView).toBe('items-v1');
      expect(received.request().postDataJSON().ItemCursor ?? null).toBe(cursor);
      expect(Data.Items.length).toBeGreaterThan(0);
      for (const item of [...Data.Items].reverse()) {
        expect(item.SeqId).toBe(--boundary);
        if (item.SeqId === 2) callPage = pageIndex;
        if (item.SeqId === 161) {
          resultPage = pageIndex;
          expect(item).toMatchObject({ ContentRef: { SeqId: 161 },
            ToolRef: { CallId: 'large-call', Kind: 'result', Status: 'completed' } });
          expect(item.Event.Metadata?.tool_output).toBeUndefined();
        }
      }
      cursor = Data.NextItemCursor;
      pageIndex++;
    }
    await expect(page.getByText('deferred-final-answer', { exact: true })).toBeVisible();
  } while (cursor);
  expect(boundary).toBe(1);
  expect(resultPage).toBeGreaterThanOrEqual(0);
  expect(callPage).toBeGreaterThan(resultPage);
  await expect(page.getByText('deferred-user-question', { exact: true })).toBeVisible();
  expect(await page.evaluate(() => (window as any).localHistoryProbe().messages.flatMap((m: any) =>
    Object.values(m.tools || {}).map((tool: any) => [m.historyOrder.seq, tool.name, tool.callId, tool.status]))))
    .toEqual([[2, 'large_lookup', 'large-call', 'completed']]);
  const card = page.locator('details').filter({ has: page.locator('summary').filter({ hasText: 'large_lookup' }) });
  await expect(card).toHaveCount(1);
  await card.locator('summary').click();
  await expect(card).toContainText('deferred-question');
  expect(offsets).toEqual([]);
  await card.getByRole('button', { name: '展开 完整出参' }).click();
  await expect(card.locator('pre').filter({ hasText: 'DEFERRED_TOOL_END' }))
    .toHaveText('结果'.repeat(110000) + 'DEFERRED_TOOL_END', { timeout: 45_000 });
  expect(offsets.length).toBeGreaterThan(1);
  expect(offsets[0]).toBe(0);
  expect(offsets).toEqual([...new Set(offsets)].sort((a,b) => a-b));
  const transcript = await page.locator('main').innerText();
  expect(transcript.indexOf('deferred-user-question')).toBeLessThan(transcript.indexOf('deferred-question'));
  expect(transcript.indexOf('DEFERRED_TOOL_END')).toBeLessThan(transcript.indexOf('deferred-final-answer'));
});
