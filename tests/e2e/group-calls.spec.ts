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

async function makeGroup(pages: Page[]): Promise<void> {
  const [a, b, c] = pages;
  await Promise.all([prepare(a, 'Аня'), prepare(b, 'Боб'), prepare(c, 'Кира')]);
  const [inviteB, inviteC] = await Promise.all([usernameOf(b), usernameOf(c)]);
  await addContact(a, inviteB);
  await addContact(a, inviteC);
  await a.click('[data-testid="menu"]');
  await a.getByRole('menuitem', { name: 'Новая группа' }).click();
  await a.fill('[data-testid="group-name"]', 'Звонок');
  const members = a.locator('[data-testid="group-member"]');
  await members.nth(0).check();
  await members.nth(1).check();
  await a.click('[data-testid="group-submit"]');
  await expect(a.locator('[data-testid="chat-name"]')).toHaveText('Звонок');
  await expect(b.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await expect(c.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 20_000 });
  await b.locator('[data-testid="chat-row"]').first().click();
  await c.locator('[data-testid="chat-row"]').first().click();
}

test('three-person group call connects the mesh and keeps the call after one leaves', async ({
  browser,
}) => {
  const contexts = await Promise.all(
    ['Аня', 'Боб', 'Кира'].map(() =>
      browser.newContext({ viewport: { width: 1280, height: 820 } }),
    ),
  );
  const pages = await Promise.all(contexts.map((context) => context.newPage()));
  for (const context of contexts) {
    await context.addInitScript((relay) => {
      localStorage.setItem(
        'plexus.v1.settings',
        JSON.stringify({ theme: 'light', sound: false, notifications: false, relays: [relay] }),
      );
    }, RELAY);
    await context.grantPermissions(['microphone', 'camera'], {
      origin: 'http://127.0.0.1:4173',
    });
  }
  pages.forEach((page, index) =>
    page.on('pageerror', (error) => console.log(`[${index} pageerror]`, error.message)),
  );
  await makeGroup(pages);
  const [a, b, c] = pages;

  await expect(a.locator('[data-testid="group-call-video"]')).toHaveCount(0);
  await a.click('[data-testid="group-call-audio"]');
  await expect(a.locator('[data-testid="group-call-overlay"]')).toBeVisible();
  await expect(b.locator('[data-testid="group-call-overlay"][data-phase="incoming"]')).toBeVisible({
    timeout: 20_000,
  });
  await expect(c.locator('[data-testid="group-call-overlay"][data-phase="incoming"]')).toBeVisible({
    timeout: 20_000,
  });
  await Promise.all([
    b.click('[data-testid="group-call-accept"]'),
    c.click('[data-testid="group-call-accept"]'),
  ]);

  await expect(a.locator('[data-testid="group-call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(b.locator('[data-testid="group-call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(c.locator('[data-testid="group-call-overlay"][data-phase="active"]')).toBeVisible({
    timeout: 30_000,
  });
  await expect(a.locator('[data-testid="gcall-participant"]')).toHaveCount(2);
  await expect(b.locator('[data-testid="gcall-participant"]')).toHaveCount(2);
  await expect(c.locator('[data-testid="gcall-participant"]')).toHaveCount(2);

  for (const page of [a, b, c]) {
    await expect
      .poll(
        () =>
          page
            .locator('[data-testid="gcall-participant"] video')
            .evaluateAll((nodes) =>
              nodes.filter((node) => {
                const stream = (node as HTMLVideoElement).srcObject as MediaStream | null;
                return (stream?.getTracks().length ?? 0) > 0;
              }).length,
            ),
        { timeout: 30_000 },
      )
      .toBe(2);
  }
  await b.waitForTimeout(500);
  await a.screenshot({ path: 'tests/screens/group-call.png' });

  await a.click('[data-testid="gcall-end"]');
  await expect(a.locator('[data-testid="group-call-overlay"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(b.locator('[data-testid="group-call-overlay"][data-phase="active"]')).toBeVisible();
  await expect(c.locator('[data-testid="group-call-overlay"][data-phase="active"]')).toBeVisible();
  await expect(b.locator('[data-testid="gcall-participant"]')).toHaveCount(1);

  await b.click('[data-testid="gcall-end"]');
  await expect(b.locator('[data-testid="group-call-overlay"]')).toHaveCount(0, { timeout: 10_000 });
  await expect(c.locator('[data-testid="group-call-overlay"]')).toHaveCount(0, { timeout: 10_000 });

  await Promise.all(contexts.map((context) => context.close()));
});
