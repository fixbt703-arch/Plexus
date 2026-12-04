import { expect, test } from '@playwright/test';
import { generateSecretKey, getPublicKey } from 'nostr-tools/pure';
import { totpCode } from '../../src/core/vault';

const RELAY = 'ws://127.0.0.1:7777';

function keyPair() {
  const secret = generateSecretKey();
  return {
    sk: Buffer.from(secret).toString('hex'),
    pk: getPublicKey(secret),
  };
}

test('2FA login, logout persistence and turning protection off', async ({ browser }) => {
  const me = keyPair();
  const bob = keyPair();
  const now = Date.now();
  const identity = { ...me, name: 'Аня', color: 'violet', createdAt: now - 86_400_000 };
  const contacts = [{ pk: bob.pk, name: 'Боб', color: 'blue', addedAt: now - 86_400_000, lastSeen: now }];
  const messages = [
    {
      id: 'secure-1',
      chatId: bob.pk,
      dir: 'in',
      text: 'Это сообщение должно пережить выход и вход',
      ts: now - 60_000,
      status: 'read',
    },
  ];
  const settings = { theme: 'light', sound: false, notifications: false, relays: [RELAY] };

  const context = await browser.newContext({ viewport: { width: 1280, height: 820 } });
  await context.addInitScript(
    ({ identity, contacts, messages, settings, bob }) => {
      localStorage.setItem('plexus.v1.identity', JSON.stringify(identity));
      localStorage.setItem('plexus.v1.contacts', JSON.stringify(contacts));
      localStorage.setItem(`plexus.v1.msgs.${bob}`, JSON.stringify(messages));
      localStorage.setItem('plexus.v1.settings', JSON.stringify(settings));
      localStorage.setItem('plexus.v1.unread', JSON.stringify({}));
      localStorage.setItem('plexus.v1.lastChat', JSON.stringify(bob));
    },
    { identity, contacts, messages, settings, bob: bob.pk },
  );
  const page = await context.newPage();
  page.on('pageerror', (error) => console.log('[pageerror]', error.message));
  await page.goto('/');
  await page.waitForSelector('.shell');
  await expect(page.locator('.msg--in .msg__text').last()).toHaveText(
    'Это сообщение должно пережить выход и вход',
  );

  // Enable 2FA.
  await page.click('[data-testid="profile-chip"]');
  await page.waitForSelector('.modal--settings');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'tests/screens/v2-settings.png' });
  await page.click('[data-testid="2fa-settings"]');
  await page.waitForSelector('.modal--2fa');
  await page.waitForTimeout(400);
  await page.screenshot({ path: 'tests/screens/v2-2fa-setup.png' });
  const secret = (await page.locator('[data-testid="2fa-secret"]').innerText()).trim();
  expect(secret).toMatch(/^[A-Z2-7]{20,}$/);
  const code = await totpCode(secret);
  await page.fill('[data-testid="2fa-password"]', 'super-secret-42');
  await page.fill('[data-testid="2fa-password-confirm"]', 'super-secret-42');
  await page.fill('[data-testid="2fa-code"]', code);
  await page.check('[data-testid="2fa-saved"]');
  await page.click('[data-testid="2fa-enable"]');
  await page.waitForSelector('.modal--2fa', { state: 'detached', timeout: 15_000 });

  const storedAfterEnable = await page.evaluate(() => ({
    identity: JSON.parse(localStorage.getItem('plexus.v1.identity') ?? '{}'),
    account: JSON.parse(localStorage.getItem('plexus.v1.account.v2') ?? '{}'),
  }));
  expect(storedAfterEnable.identity.sk).toBe('');
  expect(storedAfterEnable.account.protected).toBe(true);
  expect(storedAfterEnable.account.vault?.data).toBeTruthy();

  // Log out, reload the whole app and log in with password + TOTP.
  await page.click('[data-testid="profile-chip"]');
  await page.waitForSelector('.modal--settings');
  await page.click('[data-testid="logout"]');
  await page.locator('.modal--dialog').getByRole('button', { name: 'Выйти' }).click();
  await page.waitForSelector('[data-testid="auth"]', { timeout: 15_000 });
  await page.reload();
  await page.waitForSelector('[data-testid="auth"]');
  await page.waitForTimeout(500);
  await page.screenshot({ path: 'tests/screens/v2-auth.png' });

  await page.getByRole('button', { name: 'Войти по ключу доступа' }).click();
  await page.locator('textarea[placeholder="nsec1…"]').fill('nsec1broken');
  await page.getByRole('button', { name: 'Войти по ключу' }).click();
  await expect(page.locator('.auth__error')).toBeVisible();
  await expect(page.locator('.auth__error')).toContainText('Ключ');
  await page.getByRole('button', { name: 'Назад ко входу' }).click();

  await page.fill('[data-testid="auth-password"]', 'super-secret-42');
  await page.fill('[data-testid="auth-code"]', '000000');
  await page.click('[data-testid="auth-submit"]');
  await expect(page.locator('.auth__error')).toContainText('код', { timeout: 10_000 });

  const freshCode = await totpCode(secret);
  await page.fill('[data-testid="auth-code"]', freshCode);
  await page.click('[data-testid="auth-submit"]');
  await page.waitForSelector('.shell', { timeout: 20_000 });
  await expect(page.locator('.msg--in .msg__text').last()).toHaveText(
    'Это сообщение должно пережить выход и вход',
  );

  // Turn 2FA off and verify auto-login after a reload.
  await page.click('[data-testid="profile-chip"]');
  await page.waitForSelector('.modal--settings');
  await page.click('[data-testid="2fa-settings"]');
  await page.waitForSelector('.modal--2fa');
  await page.fill('[data-testid="2fa-disable-password"]', 'super-secret-42');
  await page.click('[data-testid="2fa-disable"]');
  await page.waitForSelector('.modal--2fa', { state: 'detached', timeout: 15_000 });

  const storedAfterDisable = await page.evaluate(() => ({
    identity: JSON.parse(localStorage.getItem('plexus.v1.identity') ?? '{}'),
    account: JSON.parse(localStorage.getItem('plexus.v1.account.v2') ?? '{}'),
  }));
  expect(storedAfterDisable.identity.sk).toHaveLength(64);
  expect(storedAfterDisable.account.protected).toBe(false);

  await page.reload();
  await page.waitForSelector('.shell', { timeout: 20_000 });
  await expect(page.locator('.msg--in .msg__text').last()).toHaveText(
    'Это сообщение должно пережить выход и вход',
  );

  await context.close();
});
