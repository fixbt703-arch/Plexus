import { expect, test, type Browser, type Page } from '@playwright/test';
import { addByUsername } from './username-flow';

const RELAY = 'ws://127.0.0.1:7777';
const DEAD_RELAY = 'ws://127.0.0.1:9';
const SETTINGS = {
  theme: 'light',
  sound: false,
  notifications: false,
  relays: [RELAY],
};

async function seedSettings(page: Page): Promise<void> {
  await page.addInitScript((settings) => {
    localStorage.setItem('plexus.v1.settings', JSON.stringify(settings));
  }, SETTINGS);
}

function uniqueUsername(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

async function createProfile(page: Page, name: string): Promise<void> {
  await page.goto('/');
  await page.waitForSelector('[data-testid="onboarding"]');
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.fill('[data-testid="onboarding-username"]', uniqueUsername(name === 'Аня' ? 'anya' : 'bob'));
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell');
  await expect(page.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });
  await page.waitForTimeout(500);
}

async function readInvite(page: Page): Promise<string> {
  return page.evaluate(() => {
    const identity = JSON.parse(localStorage.getItem('plexus.v1.identity') || '{}');
    return String(identity.username || '');
  });
}

async function addContact(page: Page, username: string): Promise<void> {
  await addByUsername(page, username);
}

async function replaceRelay(page: Page, from: string, to: string): Promise<void> {
  const fromHost = from.replace(/^wss?:\/\//, '');
  const toHost = to.replace(/^wss?:\/\//, '');
  await page.click('[data-testid="profile-chip"]');
  await page.waitForSelector('.modal--settings');
  await page.fill('.relay-add .field__input', to);
  await page.locator('.relay-add button').click();
  await expect(page.locator('.relay-row').filter({ hasText: toHost })).toHaveCount(1);
  const oldRow = page.locator('.relay-row').filter({ hasText: fromHost });
  if (await oldRow.count()) await oldRow.locator('button').click();
  await expect(page.locator('.relay-row').filter({ hasText: fromHost })).toHaveCount(0);
  await expect(page.locator('.relay-row').filter({ hasText: toHost })).toHaveCount(1);
  await page.keyboard.press('Escape');
  await page.waitForTimeout(400);
}

async function openPair(browser: Browser) {
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await seedSettings(pageA);
  await seedSettings(pageB);
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));
  await createProfile(pageA, 'Аня');
  await createProfile(pageB, 'Боб');
  const invite = await readInvite(pageA);
  await addContact(pageB, invite);
  await expect(pageB.locator('[data-testid="chat-name"]')).toHaveText('Аня');
  return { contextA, contextB, pageA, pageB };
}

test('Plexus web build: messaging, replies, deletion, persistence, theme and mobile layout', async ({
  browser,
}) => {
  const { contextA, contextB, pageA, pageB } = await openPair(browser);

  const stamp = Date.now().toString(36);
  await pageB.fill('[data-testid="composer-input"]', `Привет, Аня! ${stamp}`);
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--out .msg__text').last()).toContainText(stamp);

  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageA.locator('.msg--in .msg__text').last()).toContainText(stamp);

  await expect(pageB.locator('.msg--out .msg__status').last()).toHaveAttribute('title', 'Прочитано', {
    timeout: 15_000,
  });

  // Reply flow.
  const incoming = pageA.locator('.msg--in').last();
  await incoming.hover();
  await incoming.locator('.msg__reply').click();
  await expect(pageA.locator('.reply-bar')).toBeVisible();
  await pageA.fill('[data-testid="composer-input"]', 'И тебе привет!');
  await pageA.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--in .msg__text').last()).toHaveText('И тебе привет!', {
    timeout: 20_000,
  });
  await expect(pageB.locator('.msg--in .quote__text').last()).toContainText(stamp);

  // Delete for everyone via the context menu.
  await pageA.locator('.msg--out').last().click({ button: 'right' });
  await pageA.locator('.popover__item').filter({ hasText: 'Удалить у всех' }).click();
  await pageA.locator('.modal--dialog').getByRole('button', { name: 'Удалить' }).click();
  await expect(pageA.locator('.msg--out .msg__text')).toHaveCount(0, { timeout: 10_000 });
  await expect(pageB.locator('.msg--in .msg__text')).toHaveCount(0, { timeout: 10_000 });

  // Search filters the chat list.
  await pageA.fill('[data-testid="search"]', 'привет');
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1);
  await pageA.fill('[data-testid="search"]', '');
  await pageA.locator('[data-testid="search"]').press('Escape');

  // Theme switch and settings dialog.
  await pageA.click('[data-testid="profile-chip"]');
  await expect(pageA.locator('.modal--settings')).toBeVisible();
  const controlRights = await pageA.locator('.setting-row__control').evaluateAll((nodes) =>
    nodes.map((node) => Math.round(node.getBoundingClientRect().right)),
  );
  expect(Math.max(...controlRights) - Math.min(...controlRights)).toBeLessThanOrEqual(1);
  await pageA.locator('.segment__item').filter({ hasText: 'Тёмная' }).click();
  await expect(pageA.locator('html')).toHaveAttribute('data-theme', 'dark');
  await pageA.waitForTimeout(500);
  await pageA.screenshot({ path: 'tests/screens/web-settings-dark.png' });
  await pageA.keyboard.press('Escape');
  await expect(pageA.locator('.modal--settings')).toHaveCount(0);
  await pageA.waitForTimeout(600);
  await pageA.screenshot({ path: 'tests/screens/web-chat-dark.png' });

  // Reload restores the identity, chat and history.
  await pageB.reload();
  await pageB.waitForSelector('.shell');
  await expect(pageB.locator('[data-testid="chat-row"]')).toHaveCount(1);
  await pageB.waitForTimeout(700);
  await pageB.screenshot({ path: 'tests/screens/web-chat-restored.png' });
  await pageB.locator('[data-testid="chat-row"]').first().click();
  await expect(pageB.locator('.msg--out .msg__text').last()).toContainText(stamp);

  // Mobile drawer navigation.
  await pageB.setViewportSize({ width: 390, height: 844 });
  await pageB.waitForTimeout(600);
  await expect
    .poll(() =>
      pageB.locator('.shell').evaluate((element) => {
        return getComputedStyle(element).gridTemplateColumns.split(' ').filter(Boolean).length;
      }),
    )
    .toBe(1);
  await pageB.screenshot({ path: 'tests/screens/web-mobile-chat.png' });
  await pageB.click('[data-testid="back"]');
  await expect(pageB.locator('.shell')).not.toHaveClass(/is-chat-open/);
  await pageB.waitForTimeout(500);
  await pageB.screenshot({ path: 'tests/screens/web-mobile-list.png' });
  await pageB.locator('[data-testid="chat-row"]').first().click();
  await expect(pageB.locator('.chat')).toBeVisible();

  await contextA.close();
  await contextB.close();
});

test('Telegram-style markdown is rendered safely in messages', async ({ browser }) => {
  const { contextA, contextB, pageA, pageB } = await openPair(browser);
  const composer = pageB.locator('[data-testid="composer-input"]');
  await composer.fill('формат');
  await composer.selectText();
  await composer.dispatchEvent('contextmenu', { clientX: 320, clientY: 620 });
  await expect(pageB.locator('.popover__item').filter({ hasText: 'Жирный' })).toBeVisible();
  await pageB.locator('.popover__item').filter({ hasText: 'Жирный' }).click();
  await expect(composer).toHaveValue('**формат**');

  await pageB.fill(
    '[data-testid="composer-input"]',
    '**жирный** _курсив_ __подчёркнутый__ ~~зачёркнутый~~ ||секрет|| `код` [ссылка](https://example.com)',
  );
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--out strong').last()).toHaveText('жирный');
  await expect(pageB.locator('.msg--out em').last()).toHaveText('курсив');
  await expect(pageB.locator('.msg--out u').last()).toHaveText('подчёркнутый');
  await expect(pageB.locator('.msg--out s').last()).toHaveText('зачёркнутый');
  await expect(pageB.locator('.msg--out code.msg__inline-code')).toHaveText('код');
  await expect(pageB.locator('.msg--out a.msg__link')).toHaveAttribute('href', 'https://example.com/');
  await expect(pageB.locator('.chat-row__preview-text strong')).toHaveText('жирный');
  await expect(pageB.locator('.chat-row__preview-text em')).toHaveText('курсив');
  await expect(pageB.locator('.chat-row__preview-text')).not.toContainText('**');
  const previewSpoiler = pageB.locator('.chat-row__preview .msg__spoiler.is-preview');
  await expect(previewSpoiler).toHaveText('секрет');
  await expect(previewSpoiler).toHaveCSS('color', 'rgba(0, 0, 0, 0)');
  await expect(previewSpoiler.locator('canvas.msg__spoiler-canvas')).toBeVisible();
  const spoilerBefore = await previewSpoiler.evaluate(
    (element) => (element.querySelector('canvas') as HTMLCanvasElement | null)?.toDataURL(),
  );
  await pageA.waitForTimeout(350);
  const spoilerAfter = await previewSpoiler.evaluate(
    (element) => (element.querySelector('canvas') as HTMLCanvasElement | null)?.toDataURL(),
  );
  expect(spoilerAfter).not.toBe(spoilerBefore);

  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageA.locator('.day').last()).toHaveCSS('position', 'static');
  const alignment = await pageA.evaluate(() => {
    const day = document.querySelector('.day')?.getBoundingClientRect();
    const row = document.querySelector('.msg')?.getBoundingClientRect();
    return day && row ? Math.abs(day.left - row.left) : 999;
  });
  expect(alignment).toBeLessThanOrEqual(1);
  const spoiler = pageA.locator('.msg--in .msg__spoiler').last();
  await expect(spoiler).toBeVisible();
  await expect(spoiler).not.toHaveClass(/is-revealed/);
  await spoiler.click();
  await expect(spoiler).toHaveClass(/is-revealed/);
  await expect(pageA.locator('.chat-row__preview .msg__spoiler.is-preview')).toHaveClass(
    /is-revealed/,
  );
  await expect(pageA.locator('.msg--in strong').last()).toHaveText('жирный');

  const incoming = pageA.locator('.msg--in').last();
  await incoming.hover();
  await incoming.locator('.msg__reply').click();
  await expect(pageA.locator('.reply-bar__text strong')).toHaveText('жирный');
  await pageA.fill('[data-testid="composer-input"]', 'ответ');
  await pageA.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--in .quote__text strong')).toHaveText('жирный', {
    timeout: 20_000,
  });
  await expect(pageB.locator('.msg--in .quote__text')).not.toContainText('**');

  await contextA.close();
  await contextB.close();
});

test('Plexus queues a message offline and delivers it after reconnect', async ({ browser }) => {
  const { contextA, contextB, pageA, pageB } = await openPair(browser);

  await pageB.fill('[data-testid="composer-input"]', 'Проверка связи');
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--out .msg__text').last()).toHaveText('Проверка связи');
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');

  await replaceRelay(pageA, RELAY, DEAD_RELAY);
  await expect(pageA.locator('[data-testid="network-status"]')).toContainText('Нет связи', {
    timeout: 25_000,
  });

  await pageA.fill('[data-testid="composer-input"]', 'Офлайн-сообщение');
  await pageA.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageA.locator('.msg--out .msg__status.is-failed')).toBeVisible({ timeout: 20_000 });

  await replaceRelay(pageA, DEAD_RELAY, RELAY);
  await expect(pageA.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 25_000,
  });
  await expect(pageB.locator('.msg--in .msg__text').last()).toHaveText('Офлайн-сообщение', {
    timeout: 30_000,
  });
  await expect(pageA.locator('.msg--out .msg__status').last()).toHaveAttribute(
    'title',
    /Доставлено|Прочитано/,
    { timeout: 25_000 },
  );

  await contextA.close();
  await contextB.close();
});
