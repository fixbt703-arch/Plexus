import { expect, test, type Page } from '@playwright/test';
import { addByUsername } from './username-flow';

const RELAY = 'ws://127.0.0.1:7777';

function uniqueUsername(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

async function prepare(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="onboarding"]');
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.fill(
    '[data-testid="onboarding-username"]',
    uniqueUsername(name === 'Аня' ? 'anya' : 'bob'),
  );
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell');
  await expect(page.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });
  await page.waitForTimeout(500);
}

async function usernameOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const identity = JSON.parse(localStorage.getItem('plexus.v1.identity') || '{}');
    return String(identity.username || '');
  });
}

test('profile name, username, bio and avatar reach the contact', async ({ browser }) => {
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
  const username = await usernameOf(a);
  await addByUsername(b, username);
  await b.fill('[data-testid="composer-input"]', 'Привет');
  await b.click('[data-testid="send-button"]');
  await expect(a.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await a.locator('[data-testid="chat-row"]').first().click();

  await a.click('[data-testid="profile-chip"]');
  await a.waitForSelector('.modal--settings');
  await a.fill('[data-testid="settings-name"]', 'Аня Новая');
  await a.fill('[data-testid="settings-username"]', 'anya');
  await a.fill('[data-testid="settings-about"]', 'Люблю Plexus');
  const avatarDataUrl = await a.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 120;
    const context = canvas.getContext('2d');
    if (context) {
      context.fillStyle = '#7c5cff';
      context.fillRect(0, 0, 120, 120);
      context.fillStyle = '#fff';
      context.font = 'bold 52px sans-serif';
      context.fillText('А', 38, 78);
    }
    return canvas.toDataURL('image/png');
  });
  await a.setInputFiles('[data-testid="settings-avatar-input"]', {
    name: 'avatar.png',
    mimeType: 'image/png',
    buffer: Buffer.from(avatarDataUrl.split(',')[1], 'base64'),
  });
  await expect(a.locator('.settings__avatar-preview img')).toBeVisible();
  await a.click('[data-testid="settings-profile-save"]');
  await a.keyboard.press('Escape');
  await expect(a.locator('[data-testid="profile-chip"] img.avatar__img')).toBeVisible({
    timeout: 20_000,
  });
  await a.click('[data-testid="menu"]');
  await expect(a.locator('.popover__profile img.avatar__img')).toBeVisible();
  await a.keyboard.press('Escape');

  await expect(b.locator('.chat-row__name').first()).toHaveText('Аня Новая', {
    timeout: 20_000,
  });
  await b.click('[data-testid="chat-profile"]');
  await expect(b.locator('.profile__username')).toHaveText('@anya');
  await expect(b.locator('.profile__about')).toHaveText('Люблю Plexus');
  await expect(b.locator('.profile__hero img.avatar__img')).toBeVisible();
  await b.screenshot({ path: 'tests/screens/profile-contact.png' });

  await contextA.close();
  await contextB.close();
});
