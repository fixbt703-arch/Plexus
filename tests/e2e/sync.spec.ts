import { expect, test } from '@playwright/test';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { encodeNsec } from '../../src/core/crypto';

const RELAY = 'ws://127.0.0.1:7777';

function keyPair() {
  const secret = generateSecretKey();
  return { sk: Buffer.from(secret).toString('hex'), pk: getPublicKey(secret) };
}

test('a second device restores contacts, settings and sent messages through relay sync', async ({
  browser,
}) => {
  const me = keyPair();
  const peer = keyPair();
  const now = Date.now();
  const identity = { ...me, name: 'Аня', color: 'violet', createdAt: now - 86_400_000 };
  const contacts = [
    { pk: peer.pk, name: 'Боб', color: 'blue', addedAt: now - 86_400_000, lastSeen: now },
  ];
  const settings = {
    theme: 'dark',
    accent: 'indigo',
    fontSize: 'normal',
    density: 'cozy',
    wallpaper: 'aurora',
    sound: false,
    notifications: false,
    messagePreviews: true,
    readReceipts: true,
    typingIndicator: true,
    presence: true,
    relays: [RELAY],
  };

  const contextA = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await contextA.addInitScript(
    ({ identity, contacts, settings, peer }) => {
      localStorage.setItem('plexus.v1.identity', JSON.stringify(identity));
      localStorage.setItem('plexus.v1.contacts', JSON.stringify(contacts));
      localStorage.setItem(`plexus.v1.msgs.${peer}`, JSON.stringify([]));
      localStorage.setItem('plexus.v1.settings', JSON.stringify(settings));
      localStorage.setItem('plexus.v1.unread', JSON.stringify({}));
      localStorage.setItem('plexus.v1.lastChat', JSON.stringify(peer));
    },
    { identity, contacts, settings, peer: peer.pk },
  );
  const pageA = await contextA.newPage();
  pageA.on('pageerror', (error) => console.log('[A pageerror]', error.message));
  await pageA.goto('/');
  await pageA.waitForSelector('.shell');
  await expect(pageA.locator('[data-testid="network-status"]')).toContainText('узел', {
    timeout: 20_000,
  });

  const text = `Сообщение с другого устройства ${Date.now().toString(36)}`;
  await pageA.fill('[data-testid="composer-input"]', text);
  await pageA.press('[data-testid="composer-input"]', 'Enter');
  await expect(pageA.locator('.msg--out .msg__text').last()).toHaveText(text);
  await pageA.waitForTimeout(4500);

  const contextB = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await contextB.addInitScript((relay) => {
    localStorage.setItem(
      'plexus.v1.settings',
      JSON.stringify({ theme: 'light', sound: false, notifications: false, relays: [relay] }),
    );
  }, RELAY);
  const pageB = await contextB.newPage();
  pageB.on('pageerror', (error) => console.log('[B pageerror]', error.message));
  await pageB.goto('/');
  await pageB.waitForSelector('[data-testid="onboarding"]');
  await pageB.click('[data-testid="onboarding-import-toggle"]');
  await pageB.fill('[data-testid="onboarding-key"]', encodeNsec(me.sk));
  await pageB.click('[data-testid="onboarding-import"]');
  await pageB.waitForSelector('.shell', { timeout: 20_000 });

  await expect(pageB.locator('[data-testid="chat-row"]')).toHaveCount(1, { timeout: 25_000 });
  await expect(pageB.locator('.chat-row__name')).toHaveText('Боб');
  await pageB.locator('[data-testid="chat-row"]').first().click();
  await pageB.waitForSelector('.chat');

  await expect(pageB.locator('.msg--out .msg__text').last()).toHaveText(text, {
    timeout: 20_000,
  });
  // Dark appearance was synced from device A as well.
  await expect(pageB.locator('html')).toHaveAttribute('data-theme', 'dark');

  await pageB.reload();
  await pageB.waitForSelector('.shell', { timeout: 20_000 });
  await expect(pageB.locator('[data-testid="chat-row"]')).toHaveCount(1);
  await pageB.locator('[data-testid="chat-row"]').first().click();
  await expect(pageB.locator('.msg--out .msg__text').last()).toHaveText(text);
  await pageB.screenshot({ path: 'tests/screens/sync-second-device.png' });

  await contextA.close();
  await contextB.close();
});
