import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: './e2e',
  testMatch: 'share-chat.spec.ts',
  use: {
    baseURL: 'http://127.0.0.1:4189',
    launchOptions: process.env.KSADK_TEST_CHROME_PATH ? { executablePath: process.env.KSADK_TEST_CHROME_PATH } : {},
  },
  webServer: {
    command: 'npm run dev -- --host 127.0.0.1 --port 4189 --strictPort',
    url: 'http://127.0.0.1:4189/e2e/fixtures/share-chat.html',
  },
});
