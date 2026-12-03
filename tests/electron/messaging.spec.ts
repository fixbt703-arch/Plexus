import { expect, test } from '@playwright/test';
import {
  addContact,
  createProfile,
  launchPlexus,
  openFirstChat,
  readInvite,
  sendMessage,
  useMockRelay,
  type LaunchedApp,
} from './helpers';

test.describe('Plexus for Windows (Electron)', () => {
  test('two clients exchange encrypted messages, persist and control the window', async () => {
    let alice: LaunchedApp | null = null;
    let bob: LaunchedApp | null = null;

    try {
      alice = await launchPlexus();
      bob = await launchPlexus();

      await useMockRelay(alice.page);
      await useMockRelay(bob.page);

      await createProfile(alice.page, 'Аня');
      await createProfile(bob.page, 'Боб');

      await expect(alice.page.locator('.window-controls__btn')).toHaveCount(3);

      const aliceUsername = await readInvite(alice.page);
      expect(aliceUsername).toMatch(/^[a-z0-9_]{3,20}$/);

      await addContact(bob.page, aliceUsername);
      await expect(bob.page.locator('[data-testid="chat-name"]')).toHaveText('Аня');

      await sendMessage(bob.page, 'Привет из Windows! 🔒');
      await expect(bob.page.locator('.msg--out .msg__text').last()).toHaveText('Привет из Windows! 🔒');

      await expect(alice.page.locator('[data-testid="chat-row"]')).toHaveCount(1, {
        timeout: 25_000,
      });
      await openFirstChat(alice.page);
      await expect(alice.page.locator('.msg--in .msg__text').last()).toHaveText('Привет из Windows! 🔒');

      await sendMessage(alice.page, 'Работает без серверов');
      await expect(bob.page.locator('.msg--in .msg__text').last()).toHaveText('Работает без серверов', {
        timeout: 25_000,
      });

      // Alice opened the chat, so Bob's message should be marked as read.
      await expect(bob.page.locator('.msg--out .msg__status').last()).toHaveAttribute(
        'title',
        'Прочитано',
        { timeout: 15_000 },
      );

      await bob.page.mouse.move(640, 420);
      await bob.page.waitForTimeout(3200);
      await bob.page.screenshot({ path: 'tests/screens/electron-chat.png' });

      // Window chrome: maximize and restore through the custom titlebar.
      await alice.page.click('.window-controls__btn[aria-label="Развернуть"]');
      await expect
        .poll(() => alice!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()))
        .toBe(true);
      await alice.page.click('.window-controls__btn[aria-label="Восстановить"]');
      await expect
        .poll(() => alice!.app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows()[0].isMaximized()))
        .toBe(false);

      // Relaunch Alice with the same profile: identity and history must survive.
      const profile = alice.profileDir;
      await alice.app.close();
      alice = null;

      // Bob writes while Alice is offline: the relay stores the encrypted envelope.
      await sendMessage(bob.page, 'Пока ты спала');
      await expect(bob.page.locator('.msg--out .msg__status').last()).toHaveAttribute(
        'title',
        'Отправлено',
        { timeout: 15_000 },
      );

      alice = await launchPlexus(profile);
      await alice.page.waitForSelector('.shell', { timeout: 20_000 });
      await expect(alice.page.locator('[data-testid="chat-row"]')).toHaveCount(1);
      await openFirstChat(alice.page);
      await expect(alice.page.locator('.msg--in .msg__text').last()).toHaveText('Пока ты спала', {
        timeout: 20_000,
      });
      await expect(
        alice.page.locator('.msg--in .msg__text').filter({ hasText: 'Привет из Windows!' }),
      ).toHaveCount(1);
      await expect(alice.page.locator('.msg--out .msg__text').last()).toHaveText('Работает без серверов');

      await alice.page.screenshot({ path: 'tests/screens/electron-restored.png' });
    } finally {
      await bob?.app.close().catch(() => {});
      await alice?.app.close().catch(() => {});
    }
  });
});
