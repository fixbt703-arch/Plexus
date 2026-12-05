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

test('an audio call connects and camera/screen can be enabled', async ({
  browser,
}) => {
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
          relays: [relay],
        }),
      );
    }, RELAY);
    await context.grantPermissions(['microphone', 'camera'], {
      origin: 'http://127.0.0.1:4173',
    });
  }
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));

  await prepare(pageA, 'Аня');
  await prepare(pageB, 'Боб');
  const username = await usernameOf(pageA);
  await addByUsername(pageB, username);
  await pageB.fill('[data-testid="composer-input"]', 'Можно звонить');
  await pageB.click('[data-testid="send-button"]');

  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');

  await expect(pageA.locator('[data-testid="call-video"]')).toHaveCount(0);
  await pageA.click('[data-testid="call-audio"]');
  await expect(pageA.locator('[data-testid="call-overlay"]')).toBeVisible();
  await expect(pageB.locator('[data-testid="call-overlay"][data-phase="incoming"]')).toBeVisible({
    timeout: 20_000,
  });
  await expect(pageB.locator('[data-testid="call-overlay"]')).toContainText('Входящий аудиозвонок');
  await pageB.screenshot({ path: 'tests/screens/call-incoming.png' });
  await pageB.evaluate(() => {
    const button = document.querySelector<HTMLButtonElement>('[data-testid="call-accept"]');
    button?.click();
    button?.click();
  });

  await expect(pageA.locator('[data-testid="call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(pageB.locator('[data-testid="call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(pageA.locator('[data-testid="call-status"]')).toHaveText('В звонке');
  await expect(pageA.locator('[data-testid="call-remote"]')).toBeVisible();
  await expect(pageA.locator('[data-testid="call-camera"]')).toBeVisible();
  await expect(pageA.locator('[data-testid="call-screen"]')).toBeVisible();

  await pageA.click('[data-testid="call-camera"]');
  await expect
    .poll(() =>
      pageA.locator('[data-testid="call-local"]').evaluate((element) => {
        return (element as HTMLVideoElement).srcObject instanceof MediaStream
          ? ((element as HTMLVideoElement).srcObject as MediaStream).getVideoTracks().length
          : 0;
      }),
    )
    .toBeGreaterThan(0);
  await expect(pageA.locator('[data-testid="call-overlay"]')).toHaveAttribute('data-phase', 'active');

  const remoteTracks = await pageB
    .locator('[data-testid="call-remote"]')
    .evaluate((element) => {
      const stream = (element as HTMLVideoElement).srcObject as MediaStream | null;
      return stream?.getTracks().length ?? 0;
    });
  expect(remoteTracks).toBeGreaterThan(0);
  await pageA.waitForTimeout(500);
  await pageA.screenshot({ path: 'tests/screens/call-active.png' });

  await pageA.click('[data-testid="call-screen"]');
  await expect(pageA.locator('[data-testid="call-screen"]')).toHaveClass(/is-active/, {
    timeout: 10_000,
  });
  await pageA.click('[data-testid="call-screen"]');
  await expect(pageA.locator('[data-testid="call-screen"]')).not.toHaveClass(/is-active/);

  await pageA.click('[data-testid="call-mute"]');
  await expect(pageA.locator('[data-testid="call-mute"]')).toHaveClass(/is-active/);
  await pageB.click('[data-testid="call-end"]');
  await expect(pageA.locator('[data-testid="call-overlay"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(pageB.locator('[data-testid="call-overlay"]')).toHaveCount(0, { timeout: 10_000 });

  await pageA.click('[data-testid="call-audio"]');
  await expect(pageB.locator('[data-testid="call-overlay"][data-phase="incoming"]')).toBeVisible({
    timeout: 20_000,
  });
  await expect(pageB.locator('[data-testid="call-overlay"]')).toContainText('Входящий аудиозвонок');
  await pageB.click('[data-testid="call-accept"]');
  await expect(pageA.locator('[data-testid="call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(pageB.locator('[data-testid="call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(pageA.locator('[data-testid="call-camera"]')).toHaveCount(1);
  await expect(pageA.locator('[data-testid="call-screen"]')).toHaveCount(1);
  await pageA.click('[data-testid="call-screen"]');
  await expect(pageA.locator('[data-testid="call-screen"]')).toHaveClass(/is-active/, {
    timeout: 15_000,
  });
  await pageA.click('[data-testid="call-screen"]');
  await expect(pageA.locator('[data-testid="call-screen"]')).not.toHaveClass(/is-active/);
  await pageA.click('[data-testid="call-end"]');
  await expect(pageA.locator('[data-testid="call-overlay"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(pageB.locator('[data-testid="call-overlay"]')).toHaveCount(0, { timeout: 10_000 });

  await contextA.close();
  await contextB.close();
});
