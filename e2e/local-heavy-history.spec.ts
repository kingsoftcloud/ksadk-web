import { expect, test } from '@playwright/test';

test('real Docker history renders, paginates and ignores an old session response', async ({ page }) => {
  // Only transport is proxied. Every response body/status comes from the real
  // Docker Runtime and PostgreSQL corpus; there are no canned API responses.
  const calls: Array<{ action: string; request: Record<string, any>; response: any }> = [];
  let closing = false;
  let holdOlder = false;
  let releaseOlder!: () => void;
  let olderArrived!: () => void;
  const held = new Promise<void>(resolve => { releaseOlder = resolve; });
  const arrived = new Promise<void>(resolve => { olderArrived = resolve; });
  await page.route('**/agentengine/api/v1/*', async route => {
    try {
      const action = route.request().url().split('/').pop()!;
      const request = route.request().postDataJSON();
      const response = await route.fetch({
        url: 'http://127.0.0.1:18087/agentengine/api/v1/' + action,
        timeout: 10_000,
      });
      const body = await response.json();
      calls.push({ action, request, response: body });
      if (holdOlder && action === 'ListSessionMessages' && request.SessionId === 'local-heavy-A'
        && (request.ItemCursor || request.BeforeSeqId)) {
        olderArrived();
        await held;
      }
      await route.fulfill({ response });
    } catch (error) {
      if (!closing && !page.isClosed() && !route.request().failure()) throw error;
    }
  });
  const pages = (sessionId: string) => calls.filter(c => c.action === 'ListSessionMessages'
    && c.request.SessionId === sessionId && !c.request.ContentSeqId);
  const list = page.locator('[data-slot="message-list"]');
  const expectLatestTurn = async (slot: 'A' | 'C') => {
    const sessionId = 'local-heavy-' + slot;
    const marker = 'LGHEAVY_new_' + slot + '_R0024';
    await expect(list).toContainText('REPORT_END ' + marker);
    await expect.poll(() => page.evaluate(() => (window as any).localHistoryProbe().messages
      .filter((m: any) => m.role === 'user').map((m: any) => m.content))).toContain(marker);

    // A large reply can push its question outside the mounted virtual window.
    const question = list.getByText(marker, { exact: true });
    await expect.poll(async () => {
      if (await question.count()) return true;
      await list.evaluate(el => el.scrollBy(0, -el.clientHeight / 2));
      return false;
    }, { intervals: [150] }).toBe(true);
    await expect(question).toBeAttached();
    await list.evaluate(el => { el.scrollTop = el.scrollHeight; });

    // Legacy pages need events. Item pages only fetch a missing boundary question.
    const items = pages(sessionId)[0].response.Data.Items;
    const run = items?.[0]?.InvocationId;
    const hasQuestion = items?.some((item: any) => item.InvocationId === run && item.EventType === 'user_message');
    if (!items || (run && !hasQuestion)) {
      await expect.poll(() => calls.some(c => c.action === 'ListSessionEvents' && c.request.SessionId === sessionId)).toBe(true);
    }
  };

  await page.goto('/e2e/fixtures/local-heavy-history.html');
  await page.getByRole('button', { name: 'Open A', exact: true }).click();
  await expectLatestTurn('A');
  await page.getByRole('button', { name: 'Older A', exact: true }).click();
  await expect.poll(() => pages('local-heavy-A').length).toBeGreaterThan(1);
  await expect.poll(() => page.evaluate(() => (window as any).localHistoryProbe().messages
    .some((m: any) => String(m.content).includes('REPORT_END LGHEAVY_new_A_R0023')))).toBe(true);
  await expect.poll(() => page.evaluate(() => (window as any).localHistoryProbe().history['local-heavy-A'].isLoadingOlder)).toBe(false);

  holdOlder = true;
  await page.getByRole('button', { name: 'Older A', exact: true }).click();
  await arrived;
  // One click can traverse several item pages before a visible row is added.
  const history = pages('local-heavy-A');
  for (let i = 1; i < history.length; i++) {
    const data = history[i - 1].response.Data;
    const { request } = history[i];
    const cursor = data.NextItemCursor ?? data.NextCursor;
    expect(cursor).toBeTruthy();
    expect(data.NextItemCursor ? request.ItemCursor : request.BeforeSeqId).toBe(cursor);
    expect(request.HistoryEpoch).toBe(data.HistoryEpoch);
    expect(request.SnapshotSeqId).toBe(data.SnapshotSeqId);
    expect(request.CursorSource).toBe('runtime');
  }
  await page.getByRole('button', { name: 'Open B', exact: true }).click();
  await expect(page.locator('main')).toContainText('REPORT_END LGHEAVY_new_B_R0024');
  releaseOlder();
  await page.getByRole('button', { name: 'Open C', exact: true }).click();
  await expectLatestTurn('C');
  // Tool details must retain the end marker past the former 8192-character cut.
  const legacy = list.getByRole('button', { name: '已完成 analyze_partition', exact: true });
  const summary = list.locator('details > summary').filter({ hasText: 'analyze_partition' });
  await legacy.or(summary).last().click();
  const expand = list.getByRole('button', { name: /^(查看完整日志|展开 完整出参)/ });
  if (await expand.count()) await expand.click();
  await expect(list).toContainText('TOOL_END LGHEAVY_new_C_R0024', { useInnerText: true });
  const current = await page.evaluate(() => (window as any).localHistoryProbe());
  expect(current.current).toBe('local-heavy-C');
  const tools = current.messages.flatMap((m: any) => Object.values(m.tools || {}));
  expect(tools).toContainEqual(expect.objectContaining({ name: 'analyze_partition', status: 'completed' }));
  expect(current.messages.every((m: any) => !/LGHEAVY_new_[AB]_/.test(String(m.content)))).toBe(true);
  expect(new Set(current.messages.map((m: any) => m.id)).size).toBe(current.messages.length);
  for (const call of calls) expect(call.response.Code, call.action).toBe(0);
  for (const { request } of calls.filter(c => c.action === 'ListSessionEvents')) {
    if (request.EventTypes) {
      expect(request.EventTypes).toEqual(['user_message']);
      expect(request.BeforeSeqId).toBeGreaterThan(0);
      expect(request.Limit).toBe(1);
    } else {
      expect(request.Limit).toBe(64);
    }
  }
  await page.screenshot({ path: '/tmp/history-local-20261014/browser-local-heavy.png' });
  closing = true;
  await page.close();
});
