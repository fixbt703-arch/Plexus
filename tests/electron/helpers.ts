import { _electron as electron, type ElectronApplication, type Page } from '@playwright/test';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

export const MOCK_RELAY = 'ws://127.0.0.1:7777';

export interface LaunchedApp {
  app: ElectronApplication;
  page: Page;
  profileDir: string;
}

export async function launchPlexus(profileDir?: string): Promise<LaunchedApp> {
  const dir = profileDir ?? mkdtempSync(path.join(tmpdir(), 'plexus-e2e-'));
  const app = await electron.launch({
    args: ['.'],
    cwd: process.cwd(),
    env: {
      ...process.env,
      PLEXUS_ALLOW_MULTI: '1',
      PLEXUS_USER_DATA: dir,
    },
  });
  const page = await app.firstWindow();
  await page.waitForSelector('[data-testid="onboarding"], .shell', { timeout: 30_000 });
  return { app, page, profileDir: dir };
}

/** Point a fresh profile at the deterministic local relay and reload once. */
export async function useMockRelay(page: Page): Promise<void> {
  const onboarding = await page.locator('[data-testid="onboarding"]').count();
  if (!onboarding) return;
  await page.evaluate((relay) => {
    localStorage.setItem(
      'plexus.v1.settings',
      JSON.stringify({ theme: 'light', sound: false, notifications: false, relays: [relay] }),
    );
  }, MOCK_RELAY);
  await page.reload();
  await page.waitForSelector('[data-testid="onboarding"]');
}

function uniqueUsername(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${Math.floor(Math.random() * 1000)}`.slice(0, 20);
}

export async function createProfile(page: Page, name: string): Promise<void> {
  await page.fill('[data-testid="onboarding-name"]', name);
  await page.fill(
    '[data-testid="onboarding-username"]',
    uniqueUsername(name === 'Аня' ? 'anya' : 'bob'),
  );
  await page.click('[data-testid="onboarding-create"]');
  await page.waitForSelector('.shell', { timeout: 20_000 });
  await page.waitForFunction(
    () => document.querySelector('[data-testid="network-status"]')?.textContent?.includes('узел'),
    undefined,
    { timeout: 20_000 },
  );
  await page.waitForTimeout(600);
}

export async function readInvite(page: Page): Promise<string> {
  return page.evaluate(() => {
    const identity = JSON.parse(localStorage.getItem('plexus.v1.identity') || '{}');
    return String(identity.username || '');
  });
}

export async function addContact(page: Page, username: string): Promise<void> {
  await page.click('[data-testid="add-contact"]');
  await page.fill('[data-testid="username-search-input"]', `@${username}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.click('[data-testid="username-search"]');
    try {
      await page.waitForSelector('.username-card', { timeout: 9000 });
      await page.click('[data-testid="username-add"]');
      await page.waitForSelector('.chat', { timeout: 15_000 });
      return;
    } catch {
      if (attempt === 3) throw new Error(`@${username} not found`);
    }
  }
}

export async function sendMessage(page: Page, text: string): Promise<void> {
  await page.fill('[data-testid="composer-input"]', text);
  await page.press('[data-testid="composer-input"]', 'Enter');
}

export async function openFirstChat(page: Page): Promise<void> {
  await page.locator('[data-testid="chat-row"]').first().click();
  await page.waitForSelector('.chat');
}
