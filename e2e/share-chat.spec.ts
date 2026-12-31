import { expect, test } from '@playwright/test';

const link = '/e2e/fixtures/share-chat.html#DemoGuestLink000000003';
const active = {
  AgentName: 'harness-demo', Status: 'active', VisitToken: 'demo-visit-token',
  ServerTime: '2026-12-30T10:05:00+08:00', ExpiresAt: '2026-12-30T11:00:00+08:00',
};

test('a logged-in preview opens one empty guest chat without a workbench request', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'login', value: 'creator', url: baseURL! }]);
  const posts: string[] = [];
  await page.route('**/*', async route => {
    const request = route.request();
    if (request.method() !== 'POST') return route.continue();
    posts.push(new URL(request.url()).pathname);
    await route.fulfill({ json: active });
  });
  const opening = page.waitForRequest('**/s/guest/open');
  await page.goto(link);
  await expect(page.getByRole('heading')).toHaveText(active.AgentName);
  await expect(page.getByRole('log')).toBeEmpty();
  await expect(page.getByRole('textbox')).toBeEditable();
  await expect(page.getByRole('button', { name: '发送' })).toBeDisabled();
  expect(posts).toEqual(['/s/guest/open']);
  const request = await opening;
  expect(request.postDataJSON()).toEqual({ ShareToken: 'DemoGuestLink000000003' });
  expect(await request.headerValue('cookie')).toBeNull();
  expect(await request.headerValue('referer')).toBeNull();
});

test('Enter and click send ordered turns with one visit and render replies as text', async ({ page, baseURL }) => {
  await page.context().addCookies([{ name: 'login', value: 'creator', url: baseURL! }]);
  await page.route('**/s/guest/open', route => route.fulfill({ json: active }));
  const sends: unknown[] = [];
  await page.route('**/s/guest/send', async route => {
    const request = route.request();
    expect(await request.headerValue('cookie')).toBeNull();
    expect(await request.headerValue('referer')).toBeNull();
    sends.push(request.postDataJSON());
    await route.fulfill({
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"答"}\n\nevent: delta\ndata: {"text":"复<img src=/hidden>"}\n\nevent: done\ndata: {}\n\n',
    });
  });
  await page.goto(link);
  const input = page.getByRole('textbox');
  await input.fill('  ');
  await input.press('Enter');
  await input.fill('拼音');
  await input.dispatchEvent('compositionstart');
  await input.press('Enter');
  await expect(input).toHaveValue('拼音');
  await input.dispatchEvent('compositionend');
  await input.fill('问题');
  await input.press('Enter');
  await expect(input).toHaveValue('');
  const log = page.getByRole('log');
  await expect(log).toContainText('答复<img src=/hidden>');
  await input.fill('追问');
  await page.getByRole('button', { name: '发送' }).click();
  await expect(log).toHaveText('你：问题Agent：答复<img src=/hidden>你：追问Agent：答复<img src=/hidden>');
  await expect(log.locator('img')).toHaveCount(0);
  expect(sends).toEqual([
    { VisitToken: 'demo-visit-token', Text: '问题' },
    { VisitToken: 'demo-visit-token', Text: '追问' },
  ]);
});

test('opening an expired link leaves only the agent name and the expiry notice', async ({ page }) => {
  await page.route('**/s/guest/open', route => route.fulfill({
    status: 410,
    json: { AgentName: active.AgentName, Status: 'expired' },
  }));
  await page.goto(link);
  await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已过期。');
  await expect(page.getByRole('textbox')).toHaveCount(0);
});

test('a missing fragment or invalid link never starts chat or shows agent information', async ({ page }) => {
  const requests: string[] = [];
  await page.route('**/s/guest/**', route => {
    requests.push(new URL(route.request().url()).pathname);
    return route.fulfill({ status: 404, json: {} });
  });
  await page.goto('/e2e/fixtures/share-chat.html');
  await expect(page.getByRole('main')).toHaveText('此分享链接无效。');
  expect(requests).toEqual([]);
  await page.goto(link);
  await expect(page.getByRole('main')).toHaveText('此分享链接无效。');
  await expect(page.getByRole('textbox')).toHaveCount(0);
  expect(requests).toEqual(['/s/guest/open']);
});

test('visible polling revokes an open page and discards a late answer', async ({ page, baseURL }) => {
  await page.clock.install({ time: new Date('2035-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2035-01-01T00:00:02Z'));
  await page.context().addCookies([{ name: 'login', value: 'creator', url: baseURL! }]);
  await page.route('**/s/guest/open', route => route.fulfill({ json: active }));
  const reply = Promise.withResolvers<void>();
  await page.route('**/s/guest/send', async route => {
    await reply.promise;
    await route.fulfill({ contentType: 'text/event-stream', body: 'event: delta\ndata: {"text":"迟到回复"}\n\n' });
  });
  await page.route('**/s/guest/status', async route => {
    expect(route.request().postDataJSON()).toEqual({ ShareToken: 'DemoGuestLink000000003' });
    expect(await route.request().headerValue('cookie')).toBeNull();
    expect(await route.request().headerValue('referer')).toBeNull();
    await route.fulfill({ status: 410, json: { AgentName: active.AgentName, Status: 'revoked' } });
  });
  await page.goto(link);
  const input = page.getByRole('textbox');
  await input.fill('第一轮');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('第一轮');
  await input.fill('第二轮');
  await expect(page.getByRole('button')).toBeDisabled();
  await page.clock.runFor(5000);
  await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已撤销。');
  reply.resolve();
  await page.clock.runFor(5000);
  await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已撤销。');
  await expect(page.getByRole('textbox')).toHaveCount(0);
  await expect(page.getByRole('button')).toHaveCount(0);
});

for (const failure of ['before', 'during']) {
  test(`revocation ${failure} streaming removes all messages and the composer`, async ({ page }) => {
    await page.route('**/s/guest/open', route => route.fulfill({ json: active }));
    await page.route('**/s/guest/send', route => route.fulfill(failure === 'before' ? {
      status: 410, json: { AgentName: active.AgentName, Status: 'revoked' },
    } : {
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"部分"}\n\nevent: error\ndata: {"code":"revoked"}\n\nevent: delta\ndata: {"text":"迟到"}\n\n',
    }));
    await page.goto(link);
    await page.getByRole('textbox').fill('第一轮');
    await page.getByRole('textbox').press('Enter');
    await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已撤销。');
    await expect(page.getByRole('log')).toHaveCount(0);
    await expect(page.getByRole('button')).toHaveCount(0);
  });
}

test('a 30-day visit uses server time, checks on return, then rechecks precisely at expiry', async ({ page }) => {
  await page.clock.install({ time: new Date('2035-01-01T00:00:00Z') });
  await page.clock.pauseAt(new Date('2035-01-01T00:00:02Z'));
  await page.addInitScript(() => Object.defineProperty(document, 'hidden', { value: true, configurable: true }));
  await page.route('**/s/guest/open', route => route.fulfill({
    json: { ...active, ExpiresAt: '2027-01-29T10:05:00+08:00' },
  }));
  let checks = 0;
  await page.route('**/s/guest/status', route => route.fulfill(++checks === 1 ? {
    json: { Status: 'active', ServerTime: '2027-01-29T10:04:58+08:00' },
  } : {
    status: 410, json: { AgentName: active.AgentName, Status: 'expired' },
  }));
  await page.goto(link);
  await expect(page.getByRole('textbox')).toBeEditable();
  await page.clock.fastForward(2147483647);
  await page.clock.fastForward(30 * 86400000 - 2147483647 - 2000);
  expect(checks).toBe(0);
  const checked = page.waitForResponse('**/s/guest/status', { timeout: 3000 });
  await page.evaluate(() => {
    Object.defineProperty(document, 'hidden', { value: false });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  await (await checked).finished();
  await page.clock.runFor(1999);
  await expect(page.getByRole('textbox')).toBeEditable();
  await page.clock.runFor(1);
  await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已过期。');
});

for (const status of ['active', 'expired']) {
  test(`a rejected visit checks the original link before reporting ${status} status`, async ({ page }) => {
    await page.clock.install();
    await page.route('**/s/guest/open', route => route.fulfill({ json: active }));
    await page.route('**/s/guest/send', route => route.fulfill({ status: 401 }));
    await page.route('**/s/guest/status', route => {
      expect(route.request().postDataJSON()).toEqual({ ShareToken: 'DemoGuestLink000000003' });
      return route.fulfill(status === 'active' ? {
        json: { Status: 'active', ServerTime: active.ServerTime },
      } : {
        status: 410, json: { AgentName: active.AgentName, Status: status },
      });
    });
    await page.goto(link);
    await page.getByRole('textbox').fill('验证');
    await page.getByRole('textbox').press('Enter');
    await expect(page.getByRole('status')).toHaveText(
      status === 'active' ? '本次会话已失效，请重新打开分享链接。' : '此分享链接已过期。',
    );
    await expect(page.getByRole('textbox')).toHaveCount(0);
    if (status === 'active') {
      await page.route('**/s/guest/status', route => route.fulfill({
        status: 410, json: { AgentName: active.AgentName, Status: 'revoked' },
      }));
      await page.clock.runFor(5000);
      await expect(page.getByRole('main')).toHaveText('harness-demo此分享链接已撤销。');
    }
  });
}

test('temporary runtime failures let a guest try again with the same visit', async ({ page }) => {
  await page.route('**/s/guest/open', route => route.fulfill({ json: active }));
  let sends = 0;
  await page.route('**/s/guest/send', route => {
    expect(route.request().postDataJSON().VisitToken).toBe('demo-visit-token');
    return route.fulfill(++sends === 1 ? { status: 503 } : {
      contentType: 'text/event-stream',
      body: 'event: delta\ndata: {"text":"恢复了"}\n\nevent: done\ndata: {}\n\n',
    });
  });
  await page.goto(link);
  const input = page.getByRole('textbox');
  await input.fill('你好');
  await input.press('Enter');
  await expect(page.getByRole('alert')).toHaveText('服务暂不可用，请稍后重试。');
  await input.fill('重试');
  await input.press('Enter');
  await expect(page.getByRole('log')).toContainText('恢复了');
});

test('an unavailable link service stays on the guest error page', async ({ page }) => {
  await page.route('**/s/guest/open', route => route.fulfill({ status: 503 }));
  await page.goto(link);
  await expect(page.getByRole('main')).toHaveText('服务暂不可用，请稍后重试。');
  await expect(page.getByRole('textbox')).toHaveCount(0);
});
