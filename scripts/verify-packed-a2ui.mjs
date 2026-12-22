// Run after build:lib. Consumer resolution must not see the repo's overrides.
import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from '@playwright/test';
import { build, preview } from 'vite';

const root = mkdtempSync(join(tmpdir(), 'ksadk-web-consumer-'));
const run = (cmd, args, cwd = root) => execFileSync(cmd, args, { cwd, encoding: 'utf8' });
let server, browser;
try {
  const tgz = run('npm', ['pack', '--ignore-scripts', '--silent', '--pack-destination', root], process.cwd()).trim();
  writeFileSync(join(root, 'package.json'), JSON.stringify({
    private: true, type: 'module',
    dependencies: { '@kingsoftcloud/ksadk-web': 'file:./' + tgz, react: '^19.2.4', 'react-dom': '^19.2.4' },
  }));
  run('npm', ['install', '--ignore-scripts', '--no-fund', '--no-audit']);
  execFileSync('npm', ['audit', '--omit=dev', '--audit-level=high'], { cwd: root, stdio: 'inherit' });
  writeFileSync(join(root, 'index.html'), '<div id="root"></div><script type="module" src="/app.jsx"></script>');
  writeFileSync(join(root, 'app.jsx'), `
    import React from 'react';
    import { createRoot } from 'react-dom/client';
    import { A2UIActivityMessage } from '@kingsoftcloud/ksadk-web/components';
    const surfaceId = 'card', version = 'v0.9.1';
    const catalogId = 'https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json';
    const components = [
      { id: 'root', component: 'Column', children: ['entry', 'yes', 'no'] },
      { id: 'entry', component: 'TextField', label: '数量', value: { path: '/count' } },
      { id: 'yes', component: 'Button', child: 'ok', action: { event: { name: 'approve' } } },
      { id: 'no', component: 'Button', child: 'cancel', action: { event: { name: 'reject' } } },
      { id: 'ok', component: 'Text', text: '同意' },
      { id: 'cancel', component: 'Text', text: '拒绝' },
    ];
    const messages = [
      { version, createSurface: { surfaceId, catalogId } },
      { version, updateComponents: { surfaceId, components } },
      { version, updateDataModel: { surfaceId, path: '/', value: { count: '203' } } },
    ];
    window.events = [];
    createRoot(document.getElementById('root')).render(
      <A2UIActivityMessage surfaceId={surfaceId} messages={messages}
        onAction={message => window.events.push(message.userAction.name)} />
    );
  `);
  await build({ root, configFile: false, logLevel: 'warn' });
  server = await preview({ root, configFile: false, preview: { host: '127.0.0.1', port: 0 } });
  browser = await chromium.launch();
  const page = await browser.newPage();
  const { expect } = await import('@playwright/test');
  await page.goto(server.resolvedUrls.local[0]);
  const input = page.locator('input');
  await expect(input).toHaveValue('203');
  await input.fill('207');
  for (const name of ['同意', '拒绝']) await page.getByRole('button', { name }).click();
  await expect(input).toHaveValue('207');
  expect(await page.evaluate(() => window.events)).toEqual(['approve', 'reject']);
} finally {
  await browser?.close();
  await server?.close();
  rmSync(root, { recursive: true, force: true });
}
