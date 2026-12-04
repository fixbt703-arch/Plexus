import { expect, test, type Page } from '@playwright/test';
import { addByUsername } from './username-flow';

const RELAY = 'ws://127.0.0.1:7777';

function unique(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

async function prepare(page: Page, name: string, prefix: string): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="onboarding"]');
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.fill('[data-testid="onboarding-username"]', unique(prefix));
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell');
  await expect(page.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });
  await page.waitForTimeout(600);
}

async function usernameOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const identity = JSON.parse(localStorage.getItem('plexus.v1.identity') || '{}');
    return String(identity.username || '');
  });
}

test('deleted chats and cleared history are not recreated from relay backlog', async ({
  browser,
}) => {
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  for (const context of [contextA, contextB]) {
    await context.addInitScript((relay) => {
      localStorage.setItem(
        'plexus.v1.settings',
        JSON.stringify({ theme: 'light', sound: false, notifications: false, relays: [relay] }),
      );
    }, RELAY);
  }
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await prepare(pageA, 'Аня', 'anya');
  await prepare(pageB, 'Боб', 'bob');
  await addByUsername(pageB, await usernameOf(pageA));
  await pageB.fill('[data-testid="composer-input"]', 'старое сообщение');
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageA.locator('.msg--in .msg__text').last()).toHaveText('старое сообщение', {
    timeout: 20_000,
  });

  await pageA.click('[data-testid="chat-menu"]');
  await pageA.locator('.popover__item').filter({ hasText: 'Удалить чат' }).click();
  await pageA.locator('.modal--dialog').getByRole('button', { name: 'Удалить' }).click();
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(0);

  await pageA.reload();
  await pageA.waitForSelector('.shell');
  await pageA.waitForTimeout(1800);
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(0);

  // A genuinely new message after the deletion must create the chat again.
  await pageB.fill('[data-testid="composer-input"]', 'новое сообщение');
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await expect(pageA.locator('.msg--in .msg__text')).toContainText('новое сообщение');

  await pageA.click('[data-testid="chat-menu"]');
  await pageA.locator('.popover__item').filter({ hasText: 'Очистить историю' }).click();
  await pageA.locator('.modal--dialog').getByRole('button', { name: 'Очистить' }).click();
  await expect(pageA.locator('.msg__text')).toHaveCount(0);
  await pageA.reload();
  await pageA.waitForSelector('.shell');
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForTimeout(1800);
  await expect(pageA.locator('.msg--in .msg__text')).toHaveCount(0);

  await contextA.close();
  await contextB.close();
});
