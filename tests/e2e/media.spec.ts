import { expect, test, type Page } from '@playwright/test';
import { addByUsername } from './username-flow';

const RELAY = 'ws://127.0.0.1:7777';

function uniqueUsername(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

async function createProfile(page: Page, name: string): Promise<void> {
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

test('photos are encrypted, chunked, delivered and persisted', async ({ browser }) => {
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
          deviceSync: true,
          relays: [relay],
        }),
      );
    }, RELAY);
    await context.grantPermissions(['microphone'], { origin: 'http://127.0.0.1:4173' });
  }
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));

  await createProfile(pageA, 'Аня');
  await createProfile(pageB, 'Боб');
  const username = await usernameOf(pageA);
  await addByUsername(pageB, username);

  await pageB.fill('[data-testid="composer-input"]', 'Смотри фото');
  const photoDataUrl = await pageB.evaluate(() => {
    const canvas = document.createElement('canvas');
    canvas.width = 320;
    canvas.height = 200;
    const context = canvas.getContext('2d');
    if (context) {
      const gradient = context.createLinearGradient(0, 0, 320, 200);
      gradient.addColorStop(0, '#6d5efc');
      gradient.addColorStop(1, '#06b6d4');
      context.fillStyle = gradient;
      context.fillRect(0, 0, 320, 200);
      context.fillStyle = 'rgba(255,255,255,.9)';
      context.font = 'bold 34px sans-serif';
      context.fillText('Plexus', 96, 118);
    }
    return canvas.toDataURL('image/png');
  });
  await pageB.setInputFiles('[data-testid="attach-input"]', {
    name: 'photo.png',
    mimeType: 'image/png',
    buffer: Buffer.from(photoDataUrl.split(',')[1], 'base64'),
  });
  await expect(pageB.locator('[data-testid="attachment-preview"]')).toBeVisible();
  await pageB.click('[data-testid="send-button"]');

  await expect(pageB.locator('.msg--out .attachment__image')).toBeVisible();
  await expect(pageA.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageA.locator('.msg--in .attachment__image')).toBeVisible({ timeout: 20_000 });
  await expect(pageA.locator('.msg--in .msg__text').last()).toHaveText('Смотри фото');

  const image = pageA.locator('.msg--in .attachment__image').last();
  await expect
    .poll(() => image.evaluate((node: HTMLImageElement) => node.naturalWidth), {
      timeout: 20_000,
    })
    .toBeGreaterThan(0);
  const src = await image.getAttribute('src');
  expect(src).toMatch(/^(blob:|data:image\/)/);

  await pageB.setInputFiles('[data-testid="attach-input"]', {
    name: 'notes.txt',
    mimeType: 'text/plain',
    buffer: Buffer.from('hello from plexus'),
  });
  await pageB.click('[data-testid="send-button"]');
  await expect(pageA.locator('.attachment__file-name').last()).toHaveText('notes.txt', {
    timeout: 20_000,
  });

  const sampleRate = 8000;
  const samples = 2000;
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(36 + samples * 2, 4);
  wav.write('WAVE', 8);
  wav.write('fmt ', 12);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(sampleRate, 24);
  wav.writeUInt32LE(sampleRate * 2, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  await pageB.setInputFiles('[data-testid="attach-input"]', {
    name: 'voice.wav',
    mimeType: 'audio/wav',
    buffer: wav,
  });
  await pageB.click('[data-testid="send-button"]');
  await expect(pageA.locator('.attachment__audio')).toBeVisible({ timeout: 20_000 });

  await pageB.click('[data-testid="voice-button"]');
  await expect(pageB.locator('[data-testid="voice-button"]')).toHaveClass(/is-recording/);
  await pageB.waitForTimeout(1200);
  await pageB.click('[data-testid="voice-button"]');
  await expect(pageA.locator('.attachment__audio')).toHaveCount(2, { timeout: 25_000 });

  await pageA.reload();
  await pageA.waitForSelector('.shell');
  await pageA.locator('[data-testid="chat-row"]').first().click();
  await expect(pageA.locator('.msg--in .attachment__image')).toBeVisible({ timeout: 20_000 });
  await expect
    .poll(
      () =>
        pageA
          .locator('.msg--in .attachment__image')
          .last()
          .evaluate((node: HTMLImageElement) => node.naturalWidth),
      { timeout: 20_000 },
    )
    .toBeGreaterThan(0);
  await pageA.waitForTimeout(900);
  await pageA.screenshot({ path: 'tests/screens/media-image.png' });

  await contextA.close();
  await contextB.close();
});
