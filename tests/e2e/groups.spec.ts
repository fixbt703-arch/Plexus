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
  await page.fill('[data-testid="onboarding-username"]', uniqueUsername(name === 'Аня' ? 'anya' : name === 'Боб' ? 'bob' : 'kira'));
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

async function addContact(page: Page, username: string): Promise<void> {
  await addByUsername(page, username);
}

test('a three-person encrypted group exchanges messages and survives reload', async ({
  browser,
}) => {
  const contexts = await Promise.all(
    ['Аня', 'Боб', 'Кира'].map(() => browser.newContext({ viewport: { width: 1280, height: 820 } })),
  );
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  for (const context of contexts) {
    await context.addInitScript((relay) => {
      localStorage.setItem(
        'plexus.v1.settings',
        JSON.stringify({ theme: 'light', sound: false, notifications: false, relays: [relay] }),
      );
    }, RELAY);
    await context.grantPermissions(['microphone'], { origin: 'http://127.0.0.1:4173' });
  }
  pages.forEach((page, index) =>
    page.on('pageerror', (error) => console.log(`[${index} pageerror]`, error.message)),
  );
  await Promise.all([prepare(pages[0], 'Аня'), prepare(pages[1], 'Боб'), prepare(pages[2], 'Кира')]);

  const [inviteB, inviteC] = await Promise.all([usernameOf(pages[1]), usernameOf(pages[2])]);
  await addContact(pages[0], inviteB);
  await addContact(pages[0], inviteC);

  await pages[0].click('[data-testid="menu"]');
  await pages[0].getByRole('menuitem', { name: 'Новая группа' }).click();
  await pages[0].fill('[data-testid="group-name"]', 'Команда');
  const members = pages[0].locator('[data-testid="group-member"]');
  await expect(members).toHaveCount(2);
  await members.nth(0).check();
  await members.nth(1).check();
  await pages[0].click('[data-testid="group-submit"]');
  await expect(pages[0].locator('[data-testid="chat-name"]')).toHaveText('Команда');
  await expect(pages[0].locator('[data-testid="chat-status"]')).toHaveText('3 участников');

  await expect(pages[1].locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await expect(pages[2].locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pages[1].locator('[data-testid="chat-row"]').first().click();
  await pages[2].locator('[data-testid="chat-row"]').first().click();
  await expect(pages[1].locator('[data-testid="chat-name"]')).toHaveText('Команда');
  await expect(pages[2].locator('[data-testid="chat-name"]')).toHaveText('Команда');

  await pages[0].fill('[data-testid="composer-input"]', 'Всем привет');
  await pages[0].click('[data-testid="send-button"]');
  await expect(pages[1].locator('.msg--in .msg__text').last()).toHaveText('Всем привет', {
    timeout: 20_000,
  });
  await expect(pages[2].locator('.msg--in .msg__text').last()).toHaveText('Всем привет', {
    timeout: 20_000,
  });
  await expect(pages[1].locator('.msg--in .msg__avatar').last()).toHaveAttribute(
    'title',
    'Аня',
  );

  await pages[1].fill('[data-testid="composer-input"]', 'Привет, Аня');
  await pages[1].click('[data-testid="send-button"]');
  await expect(pages[0].locator('.msg--in .msg__text').last()).toHaveText('Привет, Аня', {
    timeout: 20_000,
  });
  await expect(pages[2].locator('.msg--in .msg__text').last()).toHaveText('Привет, Аня', {
    timeout: 20_000,
  });
  await expect(pages[0].locator('.msg--in .msg__avatar').last()).toHaveAttribute(
    'title',
    'Боб',
  );

  const avatarDataUrl = await pages[1].evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 120;
    canvas.height = 120;
    const context = canvas.getContext('2d');
    if (context) {
      context.fillStyle = '#0ea5e9';
      context.fillRect(0, 0, 120, 120);
      context.fillStyle = '#fff';
      context.font = 'bold 52px sans-serif';
      context.fillText('Б', 36, 78);
    }
    return canvas.toDataURL('image/png');
  });
  await pages[1].click('[data-testid="profile-chip"]');
  await pages[1].fill('[data-testid="settings-name"]', 'Боб Новый');
  await pages[1].setInputFiles('[data-testid="settings-avatar-input"]', {
    name: 'group-avatar.png',
    mimeType: 'image/png',
    buffer: Buffer.from(avatarDataUrl.split(',')[1], 'base64'),
  });
  await expect(pages[1].locator('.settings__avatar-preview img')).toBeVisible();
  await pages[1].click('[data-testid="settings-profile-save"]');
  await expect(pages[1].locator('[data-testid="profile-chip"] img.avatar__img')).toBeVisible({
    timeout: 20_000,
  });
  await pages[1].keyboard.press('Escape');
  await expect(pages[0].locator('.msg--in .msg__avatar').last()).toHaveAttribute(
    'title',
    'Боб Новый',
    { timeout: 20_000 },
  );
  await pages[0].click('[data-testid="chat-profile"]');
  await expect(
    pages[0].locator('.group-info__member').filter({ hasText: 'Боб Новый' }),
  ).toHaveCount(1, { timeout: 10_000 });
  await expect(pages[0].locator('.group-info__member img.avatar__img')).toHaveCount(1, {
    timeout: 10_000,
  });
  await pages[0].keyboard.press('Escape');

  await pages[1].fill('[data-testid="composer-input"]', 'Новое имя');
  await pages[1].click('[data-testid="send-button"]');
  await expect(pages[0].locator('.msg--in .msg__avatar').last()).toHaveAttribute(
    'title',
    'Боб Новый',
    { timeout: 20_000 },
  );
  await expect(pages[0].locator('.msg--in .msg__avatar img.avatar__img').last()).toBeVisible();

  const photoDataUrl = await pages[0].evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 240;
    canvas.height = 160;
    const context = canvas.getContext('2d');
    if (context) {
      const gradient = context.createLinearGradient(0, 0, 240, 160);
      gradient.addColorStop(0, '#6d5efc');
      gradient.addColorStop(1, '#06b6d4');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 240, 160);
    }
    return canvas.toDataURL('image/png');
  });
  await pages[0].setInputFiles('[data-testid="attach-input"]', {
    name: 'group.png',
    mimeType: 'image/png',
    buffer: Buffer.from(photoDataUrl.split(',')[1], 'base64'),
  });
  await pages[0].click('[data-testid="send-button"]');
  await expect(pages[1].locator('.msg--in .attachment__image')).toBeVisible({ timeout: 25_000 });
  await expect(pages[2].locator('.msg--in .attachment__image')).toBeVisible({ timeout: 25_000 });

  await pages[0].click('[data-testid="voice-button"]');
  await expect(pages[0].locator('[data-testid="voice-button"]')).toHaveClass(/is-recording/);
  await pages[0].waitForTimeout(1200);
  await pages[0].click('[data-testid="voice-button"]');
  await expect(pages[1].locator('.msg--in .attachment__audio')).toBeVisible({ timeout: 25_000 });
  await expect(pages[2].locator('.msg--in .attachment__audio')).toBeVisible({ timeout: 25_000 });

  await pages[0].click('[data-testid="chat-profile"]');
  await pages[0].click('[data-testid="group-settings"]');
  await pages[0].fill('[data-testid="group-settings-name"]', 'Команда 2');
  await pages[0].fill('[data-testid="group-settings-description"]', 'Наш рабочий чат');
  await pages[0].click('[data-testid="group-settings-save"]');
  await expect(pages[1].locator('.chat-row__name').first()).toHaveText('Команда 2', {
    timeout: 25_000,
  });
  await pages[1].click('[data-testid="chat-profile"]');
  await expect(pages[1].locator('.group-info__description')).toHaveText('Наш рабочий чат');
  await pages[1].keyboard.press('Escape');

  await pages[1].reload();
  await pages[1].waitForSelector('.shell');
  await expect(pages[1].locator('[data-testid="chat-row"]')).toHaveCount(1);
  await pages[1].locator('[data-testid="chat-row"]').first().click();
  await expect(pages[1].locator('.msg__text').filter({ hasText: 'Всем привет' })).toHaveCount(1);
  await expect(pages[1].locator('[data-testid="chat-status"]')).toHaveText('3 участников');
  await pages[1].waitForTimeout(700);
  await pages[1].screenshot({ path: 'tests/screens/group-chat.png' });

  await pages[1].click('[data-testid="chat-menu"]');
  await pages[1].locator('.popover__item').filter({ hasText: 'Покинуть группу' }).click();
  await pages[1].locator('.modal--dialog').getByRole('button', { name: 'Покинуть' }).click();
  await expect(pages[1].locator('[data-testid="chat-row"]')).toHaveCount(0);
  await pages[1].reload();
  await pages[1].waitForSelector('.shell');
  await pages[1].waitForTimeout(1800);
  await expect(pages[1].locator('[data-testid="chat-row"]')).toHaveCount(0);

  await Promise.all(contexts.map((context) => context.close()));
});
