import { expect, test, type Page } from '@playwright/test';

const RELAY = 'ws://127.0.0.1:7777';

async function prepare(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="onboarding"]');
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell');
  await expect(page.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });
}

test('a contact can be found and added by @username', async ({ browser }) => {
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
  const a = await contextA.newPage();
  const b = await contextB.newPage();
  a.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  b.on('pageerror', (error) => console.log('[B pageerror]', error.message));
  await prepare(a, 'Аня');
  await prepare(b, 'Боб');
  const username = `anya${Date.now().toString(36).slice(-6)}`;

  await a.click('[data-testid="profile-chip"]');
  await a.waitForSelector('.modal--settings');
  await a.fill('[data-testid="settings-username"]', username);
  await a.fill('[data-testid="settings-about"]', 'Найди меня по нику');
  await a.click('[data-testid="settings-profile-save"]');
  await expect(a.locator('.toast')).toContainText('Профиль обновлён', { timeout: 20_000 });
  await a.keyboard.press('Escape');

  await b.click('[data-testid="add-contact"]');
  await b.fill('[data-testid="username-search-input"]', `@${username}`);
  await b.click('[data-testid="username-search"]');
  await expect(b.locator('.username-card__handle')).toHaveText(`@${username}`, {
    timeout: 20_000,
  });
  await expect(b.locator('.username-card__about')).toHaveText('Найди меня по нику');
  await b.screenshot({ path: 'tests/screens/username-search.png' });
  await b.click('[data-testid="username-add"]');
  await b.waitForSelector('.chat');
  await expect(b.locator('[data-testid="chat-name"]')).toHaveText('Аня');

  await b.fill('[data-testid="composer-input"]', 'Нашёл по юзернейму');
  await b.click('[data-testid="send-button"]');
  await expect(a.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await a.locator('[data-testid="chat-row"]').first().click();
  await expect(a.locator('.msg--in .msg__text').last()).toHaveText('Нашёл по юзернейму');

  await contextA.close();
  await contextB.close();
});
