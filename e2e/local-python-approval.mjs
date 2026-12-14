// Only run against scripts/demo_session_recovery.py. No synthetic API responses.
import { chromium, expect } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';

const base = new URL(process.argv[2]);
assert.equal(base.protocol, 'http:');
assert.equal(base.hostname, '127.0.0.1');
assert.equal(base.href, base.origin + '/');
const mode = process.argv[4] || 'reject';
assert.ok(['approve', 'reject', 'cancel', 'deny-first', 'switch'].includes(mode));
const output = process.argv[3] || 'test-results/local-approval';
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: process.env.PW_CHANNEL || 'chrome' });
const page = await browser.newPage({ viewport: { width: 1280, height: 900 }, locale: 'zh-CN' });
const shot = name => page.screenshot({ path: join(output, name + '.png') });
const decisions = [];
const errors = [];
let turns = 0;
let disconnects = 0;
let subscriptions = 0;
let retry;
let naturalPaging = false;
let interruptedAfterWrite = false;
const uiPages = [];
const prompt = '请核对 12 行样例数据并生成摘要';
async function receiptCount() {
  const response = await page.request.get(new URL('/__ksadk_recovery_demo', base).href, { maxRedirects: 0 });
  assert.equal(response.status(), 200);
  const data = await response.json();
  assert.equal(data.demo, 'ksadk-recovery/v1');
  naturalPaging = data.long === true && mode !== 'deny-first';
  return data.writes;
}
async function loadEarlierMessages(input = prompt) {
  const older = page.getByTestId('history-load-older');
  const submitted = page.getByRole('main').getByText(input, { exact: true });
  // The list may auto-load a short page while the button is being clicked.
  await expect.poll(async () => {
    if (!(await older.isVisible())) return submitted.isVisible();
    try {
      await older.click({ timeout: 750 });
    } catch (error) {
      if (error.name !== 'TimeoutError') throw error;
    }
    return false;
  }, { timeout: 12000 }).toBe(true);
  await expect(page.getByTestId('history-reload-error')).toHaveCount(0);
  await expect(submitted).toHaveCount(1);
  await expect(older).toHaveCount(0);
}
async function reopenPagedHistory() {
  // Leave long runs at the default page size. For shorter runs only the
  // request window changes. The server supplies every cursor and item.
  await page.route('**/ListSessionMessages*', async route => {
    const request = route.request().postDataJSON();
    if (!request.HistoryView || request.ContentSeqId) return route.continue();
    assert.equal(request.SessionId, decisions[0].SessionId);
    uiPages.push(request);
    if (naturalPaging) return route.continue();
    await route.continue({ postData: JSON.stringify({ ...request, Limit: 18 }) });
  });
  await page.reload();
  if (final) await expect(page.getByText(final, { exact: true })).toHaveCount(1, { timeout: 12000 });
  else await expect(page.getByText('本次运行已取消', { exact: true })).toHaveCount(1);
  await shot('last-page');
  await loadEarlierMessages();
  const following = uiPages.filter(r => r.ItemCursor);
  assert.ok(following.length > 0, 'UI must use a server-provided item cursor');
  assert.ok(following.every(r => r.HistoryEpoch && r.SnapshotSeqId
    && r.HistoryEpoch === following[0].HistoryEpoch && r.SnapshotSeqId === following[0].SnapshotSeqId));
}
// Drop just the first recovery connection. Every frame after retry must
// come from the host ledger, without another prompt or decision.
await page.route('**/SubscribeRunEvents?*', async route => {
  subscriptions++;
  if (mode === 'approve' && !disconnects) {
    disconnects++;
    return route.abort('connectionreset');
  }
  return route.continue();
});
page.on('pageerror', error => errors.push(error.message));
page.on('request', request => {
  const path = new URL(request.url()).pathname;
  if (path.endsWith('/SubmitInteraction')) decisions.push(request.postDataJSON());
  if (path === '/agentengine/agui' || path.endsWith('/RunAgent')) turns++;
});
page.on('response', response => {
  if (response.status() >= 400) errors.push(response.status() + ' ' + new URL(response.url()).pathname);
});
const title = page.getByTestId('interaction-tray-title');
const tool = page.getByRole('button', { name: '已完成 save_review' });
const final = {
  approve: '核对完成，12 行全部通过。',
  reject: '已保留核对回执，未生成摘要。',
  'deny-first': '已拒绝写入，未生成回执。',
}[mode];
const progress = ['正在核对 12 行样例数据。', '核对完成，等待确认是否生成摘要。'];
async function checkProgress() {
  const initial = page.getByText(progress[0], { exact: true });
  await expect(initial).toHaveCount(1);
  await expect(initial).toBeVisible();
  if (mode === 'deny-first') {
    await expect(tool).toHaveCount(0);
    await expect(page.getByText(progress[1], { exact: true })).toHaveCount(0);
    return;
  }
  await expect(page.getByText(progress[1], { exact: true })).toHaveCount(1);
  await expect(page.getByText(progress[1], { exact: true })).toBeVisible();
  await expect(tool).toHaveCount(1);
  await expect(tool).toBeVisible();
  if (naturalPaging) await expect(page.getByText(/^复核第 [0-9]+ 行的/)).toHaveCount(0);
}
async function history(sessionId) {
  const items = [];
  let cursor;
  let pages = 0;
  do {
    const response = await page.request.post(new URL('/agentengine/api/v1/ListSessionMessages', base).href, {
      data: { SessionId: sessionId, AgentId: 'review', HistoryView: 'items-v1', Limit: 7, ...cursor },
    });
    assert.equal(response.status(), 200);
    const { Data: data } = await response.json();
    assert.equal(data.SessionId, sessionId);
    assert.equal(data.HistoryView, 'items-v1');
    if (cursor) {
      assert.equal(cursor.HistoryEpoch, data.HistoryEpoch);
      assert.equal(cursor.SnapshotSeqId, data.SnapshotSeqId);
    }
    items.unshift(...data.Items);
    assert.ok(++pages < 50);
    if (!data.HasMore) break;
    assert.ok(data.NextItemCursor);
    cursor = { ItemCursor: data.NextItemCursor, SnapshotSeqId: data.SnapshotSeqId,
      HistoryEpoch: data.HistoryEpoch, CursorSource: data.CursorSource };
  } while (true);
  assert.ok(pages > 1);
  if (naturalPaging) {
    assert.ok(items.length > 100);
    assert.equal(uiPages[0].Limit, 100);
  }
  assert.ok(items.every((item, i) => !i || items[i - 1].SeqId < item.SeqId));
  const rows = items.map(item => item.Event);
  const ofType = type => rows.filter(row => row.EventType === type);
  assert.equal(ofType('user_message').length, 1);
  const progressFrames = ofType('item.updated').map(e => e.Content.runtime_event)
    .filter(e => e.item_kind === 'message' && /^复核第 [0-9]+ 行的/.test(e.update?.text));
  if (naturalPaging) {
    assert.equal(progressFrames.length, 72);
    assert.ok(progressFrames.every(f => f.op === 'replace'));
    assert.equal(new Set(progressFrames.map(f => f.item_id)).size, 1);
    assert.equal(new Set(progressFrames.map(f => f.event_id)).size, 72);
  }
  const answers = ofType('item.completed').map(e => e.Content.runtime_event)
    .flatMap(e => e.snapshot?.parts || []).filter(p => p.text === final && final);
  assert.equal(answers.length, final ? 1 : 0);
  const requests = ofType('interaction.requested').map(e => e.Content.session_event.payload.interaction_id);
  assert.equal(requests.length, mode === 'deny-first' ? 1 : 2);
  assert.deepEqual(requests.slice(0, decisions.length), decisions.map(item => item.InteractionId));
  const resolved = ofType('interaction.resolved').map(e => e.Content.session_event.payload.outcome);
  assert.deepEqual(resolved.filter(status => status !== 'cancelled'),
    decisions.filter(d => d.Action !== 'cancel').map(d => d.Action === 'approve' ? 'approved' : 'rejected'));
  if (mode === 'cancel') assert.equal(ofType('interaction.cancelled').length, 1);
  const toolResults = ofType('item.completed').filter(e => e.Content.runtime_event.item_kind === 'tool_result').length;
  assert.equal(toolResults, mode === 'deny-first' ? 0 : 1);
  const terminals = rows.filter(e => /^run\.(completed|failed|cancell?ed)$/.test(e.EventType));
  assert.equal(terminals.length, 1);
  assert.equal(terminals[0].InvocationId, decisions[0].RunId);
  assert.match(terminals[0].EventType, mode === 'cancel' ? /^run\.cancell?ed$/ : /^run\.completed$/);
  console.log(JSON.stringify({ mode, pages, items: rows.length, turns, decisions: decisions.map(item => item.Action),
    updates: progressFrames.length, answers: answers.length,
    naturalPaging, interruptedAfterWrite, disconnects, subscriptions, retry, uiPages: uiPages.length, toolResults, terminal: terminals[0].EventType }));
}

async function checkEnd() {
  if (mode === 'cancel') await expect(page.getByText('本次运行已取消', { exact: true })).toHaveCount(1);
  if (final) await expect(page.getByText(final, { exact: true })).toHaveCount(1, { timeout: 12000 });
  await expect(title).toHaveCount(0, { timeout: 12000 });
  if (naturalPaging) await loadEarlierMessages();
  await checkProgress();
  await expect(page.getByTitle('发送消息')).toBeVisible();
  const outcome = page.getByText(final || '本次运行已取消', { exact: true });
  await expect(outcome).toBeVisible();
  // Rehydration swaps the optimistic row for the persisted one. Resolve the
  // locator again after the swap before capturing the entire short turn.
  const input = page.getByText(prompt, { exact: true });
  await expect.poll(async () => input.evaluate(element => {
    element.scrollIntoView({ block: 'start', behavior: 'instant' });
    return element.isConnected;
  })).toBe(true);
  await expect(input).toBeInViewport();
  await expect(outcome).toBeInViewport();
}
async function startTurn(input) {
  await page.getByRole('button', { name: /^新对话/ }).click();
  await page.getByRole('textbox', { name: '发送消息…' }).fill(input);
  await page.getByRole('button', { name: '发送消息', exact: true }).click();
  await expect(title).toContainText('写入临时核对回执', { timeout: 20000 });
  await expect(page.getByText('写入临时核对回执', { exact: true })).toHaveCount(1);
  await expect(page.getByTestId('interaction-tray-message')).toContainText('样例行数');
}

async function switchSessions(before) {
  const a = '甲组核对第一批样例';
  const b = '乙组核对第二批样例';
  const first = '写入临时核对回执';
  const second = '生成本次核对摘要';
  const rejected = '已拒绝写入，未生成回执。';
  const accepted = '核对完成，12 行全部通过。';
  const bootstrap = await page.request.post(new URL('/agentengine/api/v1/GetAgentUiBootstrap', base).href, { data: {} });
  assert.equal(bootstrap.status(), 200);
  const { Capabilities: caps } = (await bootstrap.json()).Data;
  const view = caps.HistoryTimeline === true || caps.HistoryRead?.Timeline === true ? 'timeline-v1' : 'items-v1';
  const sessions = new Map();
  const choose = async (input, other) => {
    const request = page.waitForResponse(response => response.url().endsWith('/ListSessionMessages')
      && response.request().postDataJSON()?.HistoryView === view
      && !response.request().postDataJSON()?.ContentSeqId, { timeout: 12000 });
    await page.getByRole('complementary').getByRole('button', { name: new RegExp(input) }).click();
    const response = await request;
    assert.equal(response.status(), 200);
    const { Data: historyPage } = await response.json();
    // Live sessions and stores without timeline support return the initial items view.
    assert.ok(historyPage.HistoryView === view
      || (view === 'timeline-v1' && historyPage.HistoryView === 'items-v1'));
    assert.ok(historyPage.SessionId);
    assert.equal(historyPage.SessionId, response.request().postDataJSON().SessionId);
    if (input === a) assert.equal(historyPage.SessionId, decisions[0].SessionId);
    if (sessions.has(input)) assert.equal(historyPage.SessionId, sessions.get(input));
    assert.notEqual(historyPage.SessionId, sessions.get(other));
    sessions.set(input, historyPage.SessionId);
    await expect(page.getByRole('main').getByText(other, { exact: true })).toHaveCount(0);
  };
  await startTurn(a);
  await page.getByTestId('interaction-approve').click();
  await expect(title).toContainText(second, { timeout: 12000 });
  await page.getByTestId('interaction-tray-comment').fill('仅适用于甲组');
  await startTurn(b);
  await expect(page.getByTestId('interaction-tray-comment')).toHaveValue('');
  await expect(tool).toHaveCount(0);
  await choose(a, b);
  await expect(title).toContainText(second);
  await loadEarlierMessages(a);
  await checkProgress();
  await shot('pending-a');
  await choose(b, a);
  await expect(title).toContainText(first);
  await expect(tool).toHaveCount(0);
  await page.getByTestId('interaction-reject').click();
  await expect(page.getByText(rejected, { exact: true })).toBeVisible();
  await expect(title).toHaveCount(0);
  await choose(a, b);
  await expect(title).toContainText(second);
  await expect(page.getByText(rejected, { exact: true })).toHaveCount(0);
  await page.getByTestId('interaction-approve').click();
  await expect(page.getByText(accepted, { exact: true })).toBeVisible({ timeout: 12000 });
  await expect(title).toHaveCount(0);
  await choose(b, a);
  await expect(page.getByText(rejected, { exact: true })).toBeVisible();
  await expect(page.getByText(accepted, { exact: true })).toHaveCount(0);
  await expect(tool).toHaveCount(0);
  await shot('history-b');
  await choose(a, b);
  await expect(page.getByText(accepted, { exact: true })).toBeVisible();
  await loadEarlierMessages(a);
  await checkProgress();
  await expect(page.getByText(rejected, { exact: true })).toHaveCount(0);
  await expect(title).toHaveCount(0);
  await shot('history-a');
  assert.equal(turns, 2);
  assert.deepEqual(decisions.map(d => d.Action), ['approve', 'reject', 'approve']);
  for (const key of ['SessionId', 'RunId']) {
    assert.ok(decisions[0][key] && decisions[1][key]);
    assert.equal(decisions[0][key], decisions[2][key]);
    assert.notEqual(decisions[0][key], decisions[1][key]);
  }
  assert.equal(await receiptCount() - before, 1);
  console.log(JSON.stringify({ mode, turns, switches: 5, writes: 1, answers: 2, sessions: 2 }));
}

async function singleSession(before) {
  await startTurn(prompt);
  if (mode === 'approve') {
    await page.setViewportSize({ width: 390, height: 844 });
    await expect(page.getByTestId('interaction-approve')).toBeInViewport();
    await expect(page.getByTestId('interaction-reject')).toBeInViewport();
    await shot('mobile');
    await page.setViewportSize({ width: 1280, height: 900 });
  }
  await page.getByTestId('interaction-tray-comment').fill('仅供首次审批');
  await shot('first');
  if (mode === 'deny-first') {
    await page.getByTestId('interaction-reject').click();
  } else {
    await page.getByTestId('interaction-approve').click();
    if (naturalPaging && mode === 'reject') {
      // Open the page in the post-write, pre-confirmation window. Force
      // recovery from the Host: the previous tab's receipt is unavailable.
      await page.addInitScript(() => {
        sessionStorage.removeItem('ksadk:interaction-receipts:v1');
        window.staleApproval = false;
        window.stalePrompt = false;
        new MutationObserver(() => {
          const tray = document.querySelector('[data-testid="interaction-tray"]');
          if (!tray?.textContent.includes('写入临时核对回执')) return;
          if (tray.querySelector('[data-testid="interaction-approve"]:enabled')) window.staleApproval = true;
          const footer = document.querySelector('[data-testid="run-progress-indicator"]');
          if (tray.querySelector('[data-testid="interaction-submit-progress"]')
            && footer?.textContent.includes('等待你的确认')) window.stalePrompt = true;
        }).observe(document, { subtree: true, childList: true, attributes: true, characterData: true });
      });
      await expect.poll(async () => await receiptCount() - before).toBe(1);
      await page.reload();
      interruptedAfterWrite = true;
      await expect(page.getByTestId('interaction-submit-progress')).toContainText('正在处理');
      await expect(page.getByTestId('interaction-approve')).toHaveCount(0);
      await expect(page.getByTestId('interaction-reject')).toHaveCount(0);
      await expect(tool).toHaveCount(1);
      await shot('active');
      await page.getByRole('button', { name: '检查进度', exact: true }).click();
      assert.equal(decisions.length, 1);
    }
    await expect(title).toContainText('生成本次核对摘要', { timeout: 12000 });
    if (interruptedAfterWrite) {
      assert.equal(await page.evaluate(() => window.staleApproval), false);
      assert.equal(await page.evaluate(() => window.stalePrompt), false, 'pending prompt after admission');
    }
    if (naturalPaging && interruptedAfterWrite) await loadEarlierMessages();
    await checkProgress();
    if (mode === 'approve') {
      assert.ok(disconnects === 1 && subscriptions >= 2);
      const replay = await page.request.post(new URL('/agentengine/api/v1/SubmitInteraction', base).href,
        { data: decisions[0], maxRedirects: 0 });
      retry = (await replay.json()).Data?.status;
      assert.equal(retry, 'duplicate');
      await expect(title).toContainText('生成本次核对摘要');
    }
    await expect(page.getByTestId('interaction-tray-comment')).toHaveValue('');
    await shot('second');
    await page.reload();
    await expect(title).toContainText('生成本次核对摘要', { timeout: 12000 });
    if (naturalPaging) await loadEarlierMessages();
    await checkProgress();
    await expect(page.getByTestId('interaction-tray-title')).toContainText('生成本次核对摘要');
    await shot('reconnected');
    await page.getByTestId('interaction-' + mode).click();
  }
  await checkEnd();
  await shot('complete');
  await reopenPagedHistory();
  await checkEnd();
  await shot('history');
  assert.equal(turns, 1);
  const expected = mode === 'deny-first' ? ['reject'] : ['approve', mode];
  assert.deepEqual(decisions.map(d => d.Action), expected);
  assert.equal(new Set(decisions.map(d => d.RunId)).size, 1);
  assert.equal(new Set(decisions.map(d => d.InteractionId)).size, expected.length);
  assert.equal(await receiptCount() - before, mode === 'deny-first' ? 0 : 1);
  await history(decisions[0].SessionId);
}
try {
  const before = await receiptCount();
  await page.goto(base.href);
  if (mode === 'switch') await switchSessions(before);
  else await singleSession(before);
  assert.deepEqual(errors, []);
} catch (error) {
  await shot('failure');
  console.error((await page.locator('body').innerText()).slice(-650), errors);
  throw error;
} finally {
  await browser.close();
}
