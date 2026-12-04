import { expect, test, type Page } from '@playwright/test';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { addByUsername, usernameOf } from './username-flow';

const RELAY = 'ws://127.0.0.1:7777';

function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

async function createProfile(page: Page, name: string, prefix: string): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="onboarding"]');
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.fill('[data-testid="onboarding-username"]', unique(prefix));
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell');
  await expect(page.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });
  await page.waitForTimeout(500);
}

test('a 100 MB+ file transfers directly between online peers over WebRTC', async ({ browser }) => {
  test.setTimeout(180_000);
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  for (const context of [contextA, contextB]) {
    await context.addInitScript((relay) => {
      localStorage.setItem(
        'plexus.v1.settings',
        JSON.stringify({
          theme: 'light',
          sound: false,
          notifications: false,
          deviceSync: false,
          relays: [relay],
        }),
      );
    }, RELAY);
  }
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  pageA.on('pageerror', (error) => console.log('[P2P A]', error.message));
  pageB.on('pageerror', (error) => console.log('[P2P B]', error.message));
  await createProfile(pageA, 'Аня', 'anya');
  await createProfile(pageB, 'Боб', 'bob');
  await addByUsername(pageB, await usernameOf(pageA));

  const filePath = path.join(test.info().outputPath(), 'large-p2p.bin');
  mkdirSync(path.dirname(filePath), { recursive: true });
  writeFileSync(filePath, Buffer.alloc(105 * 1024 * 1024, 5));
  try {
    await pageB.setInputFiles('[data-testid="attach-input"]', filePath);
  } finally {
    // Keep the file until the transfer has started; Playwright already read it.
  }
  await expect(pageB.locator('[data-testid="attachment-preview"]')).toBeVisible({
    timeout: 20_000,
  });
  await pageB.click('[data-testid="send-button"]');
  await expect(pageB.locator('.attachment__file-name').last()).toHaveText('large-p2p.bin', {
    timeout: 30_000,
  });

  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  const accept = pageA.locator('.attachment__remote-btn').last();
  await expect(accept).toHaveText('Принять файл', { timeout: 20_000 });
  await accept.click();

  await expect(pageA.locator('.attachment__file-name').last()).toHaveText('large-p2p.bin', {
    timeout: 120_000,
  });
  await expect(pageB.locator('.msg--out .msg__status').last()).toHaveAttribute(
    'title',
    /Отправлено|Доставлено|Прочитано/,
    { timeout: 30_000 },
  );

  await contextA.close();
  await contextB.close();
  rmSync(filePath, { force: true });
});
