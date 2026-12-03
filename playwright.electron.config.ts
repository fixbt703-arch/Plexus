import { defineConfig } from '@playwright/test';

export default defineConfig({
  testDir: 'tests/electron',
  timeout: 180_000,
  expect: { timeout: 30_000 },
  fullyParallel: false,
  workers: 1,
  reporter: [['list']],
  use: {
    trace: 'retain-on-failure',
  },
  webServer: [
    {
      command: 'node tests/mock-relay.mjs',
      port: 7777,
      reuseExistingServer: true,
      timeout: 30_000,
    },
  ],
});
