import { expect, test, type Page } from '@playwright/test';
import { createServer, type Server } from 'node:http';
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

let blossom: Server;
let blossomUrl = '';
const parts = new Map<string, Buffer>();
let uploads = 0;
let downloads = 0;

test.beforeAll(async () => {
  blossom = createServer(async (request, response) => {
    response.setHeader('Access-Control-Allow-Origin', '*');
    response.setHeader('Access-Control-Allow-Headers', '*');
    response.setHeader('Access-Control-Allow-Methods', 'GET,PUT,OPTIONS');
    if (request.method === 'OPTIONS') {
      response.writeHead(204).end();
      return;
    }
    if (request.method === 'PUT' && request.url === '/upload') {
      const chunks: Buffer[] = [];
      for await (const chunk of request) chunks.push(Buffer.from(chunk));
      const id = `blob-${uploads++}`;
      parts.set(id, Buffer.concat(chunks));
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ url: `${blossomUrl}/blob/${id}` }));
      return;
    }
    if (request.method === 'GET' && request.url?.startsWith('/blob/')) {
      const id = request.url.slice('/blob/'.length);
      const body = parts.get(id);
      if (!body) {
        response.writeHead(404).end();
        return;
      }
      downloads++;
      response.writeHead(200, { 'Content-Type': 'application/octet-stream' });
      response.end(body);
      return;
    }
    response.writeHead(404).end();
  });
  await new Promise<void>((resolve) => blossom.listen(0, '127.0.0.1', () => resolve()));
  const address = blossom.address();
  if (!address || typeof address === 'string') throw new Error('No Blossom port');
  blossomUrl = `http://127.0.0.1:${address.port}`;
});

test.afterAll(async () => {
  await new Promise<void>((resolve) => blossom.close(() => resolve()));
});

test('files above 8 MB go through encrypted Blossom parts and download back', async ({
  browser,
}) => {
  uploads = 0;
  downloads = 0;
  parts.clear();
  const contextA = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  const contextB = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  for (const context of [contextA, contextB]) {
    await context.addInitScript(
      ({ relay, server }) => {
        localStorage.setItem(
          'plexus.v1.settings',
          JSON.stringify({
            theme: 'light',
            sound: false,
            notifications: false,
            deviceSync: true,
            blossomServer: server,
            relays: [relay],
          }),
        );
      },
      { relay: RELAY, server: blossomUrl },
    );
  }
  const pageA = await contextA.newPage();
  const pageB = await contextB.newPage();
  await createProfile(pageA, 'Аня', 'anya');
  await createProfile(pageB, 'Боб', 'bob');
  await addByUsername(pageB, await usernameOf(pageA));

  const big = Buffer.alloc(9 * 1024 * 1024, 7);
  await pageB.setInputFiles('[data-testid="attach-input"]', {
    name: 'большой.bin',
    mimeType: 'application/octet-stream',
    buffer: big,
  });
  await expect(pageB.locator('[data-testid="attachment-preview"]')).toBeVisible({
    timeout: 20_000,
  });
  await pageB.click('[data-testid="send-button"]');
  await expect(pageB.locator('.attachment__file-name').last()).toHaveText('большой.bin', {
    timeout: 30_000,
  });
  await expect.poll(() => uploads, { timeout: 30_000 }).toBe(3);

  await pageA.locator('[data-testid="chat-row"]').first().click();
  await pageA.waitForSelector('.chat');
  await expect(pageA.locator('.attachment__file-name').last()).toHaveText('большой.bin', {
    timeout: 20_000,
  });
  const downloadEvent = pageA.waitForEvent('download', { timeout: 30_000 });
  await pageA.locator('.attachment__download').last().click();
  await downloadEvent;
  expect(downloads).toBe(3);
  await expect(pageA.locator('.attachment__file-size').last()).toHaveText(/Готово|9[.,]0 МБ/, {
    timeout: 20_000,
  });

  await contextA.close();
  await contextB.close();
});
