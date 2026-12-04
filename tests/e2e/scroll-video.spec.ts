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

test('sent messages scroll to bottom and playing video survives read-status updates', async ({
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
  await pageB.locator('[data-testid="chat-row"]').first().click();
  await pageB.waitForSelector('.chat');

  for (let index = 0; index < 24; index++) {
    await pageB.fill('[data-testid="composer-input"]', `сообщение ${index}`);
    await pageB.press('[data-testid="composer-input"]', 'Enter');
  }
  await expect(pageB.locator('.msg--out')).toHaveCount(24, { timeout: 20_000 });

  await pageB.locator('.messages').evaluate((element) => {
    element.scrollTop = 0;
  });
  await pageB.fill('[data-testid="composer-input"]', 'в самый низ');
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect
    .poll(() =>
      pageB.locator('.messages').evaluate((element) => {
        return element.scrollHeight - element.scrollTop - element.clientHeight;
      }),
    )
    .toBeLessThan(24);

  const videoBase64 = await pageB.evaluate(async () => {
    const canvas = document.createElement('canvas');
    canvas.width = 160;
    canvas.height = 90;
    const context = canvas.getContext('2d');
    const stream = canvas.captureStream(10);
    const recorder = new MediaRecorder(stream, { mimeType: 'video/webm' });
    const chunks: Blob[] = [];
    recorder.ondataavailable = (event) => {
      if (event.data.size) chunks.push(event.data);
    };
    const stopped = new Promise<void>((resolve) => {
      recorder.onstop = () => resolve();
    });
    recorder.start();
    let frame = 0;
    const timer = window.setInterval(() => {
      if (context) {
        context.fillStyle = `hsl(${frame++ * 22}, 70%, 50%)`;
        context.fillRect(0, 0, canvas.width, canvas.height);
      }
    }, 40);
    await new Promise((resolve) => window.setTimeout(resolve, 500));
    window.clearInterval(timer);
    recorder.stop();
    await stopped;
    stream.getTracks().forEach((track) => track.stop());
    const bytes = new Uint8Array(await new Blob(chunks, { type: 'video/webm' }).arrayBuffer());
    let binary = '';
    for (const byte of bytes) binary += String.fromCharCode(byte);
    return btoa(binary);
  });

  await pageB.setInputFiles('[data-testid="attach-input"]', {
    name: 'probe.webm',
    mimeType: 'video/webm',
    buffer: Buffer.from(videoBase64, 'base64'),
  });
  await pageB.click('[data-testid="send-button"]');
  await expect(pageB.locator('.attachment__video')).toBeVisible({ timeout: 25_000 });
  await pageB.evaluate(() => {
    const video = document.querySelector<HTMLElement>('.attachment__video');
    if (video) video.dataset.probe = 'keep';
  });

  await pageB.fill('[data-testid="composer-input"]', 'ещё одно');
  await pageB.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageB.locator('.msg--out')).toHaveCount(27, { timeout: 20_000 });
  expect(
    await pageB.evaluate(() => {
      return document.querySelector<HTMLElement>('.attachment__video')?.dataset.probe === 'keep';
    }),
  ).toBe(true);

  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageB.locator('.msg--out .msg__status').last()).toHaveAttribute(
    'title',
    'Прочитано',
    { timeout: 25_000 },
  );
  const sameVideoNode = await pageB.evaluate(() => {
    return document.querySelector<HTMLElement>('.attachment__video')?.dataset.probe === 'keep';
  });
  expect(sameVideoNode).toBe(true);

  await pageB.locator('.msg--out').last().click({ button: 'right' });
  await pageB.locator('.popover__item').filter({ hasText: 'Удалить у себя' }).click();
  await expect(pageB.locator('.msg--out')).toHaveCount(26, { timeout: 10_000 });
  await expect(pageB.locator('.attachment__video')).toBeVisible();
  await expect
    .poll(() =>
      pageB.locator('.messages').evaluate((element) => {
        return element.scrollHeight - element.scrollTop - element.clientHeight;
      }),
    )
    .toBeLessThan(24);

  await contextA.close();
  await contextB.close();
});
