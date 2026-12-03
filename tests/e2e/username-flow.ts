import { expect, type Page } from '@playwright/test';

/** Add a contact by @username, retrying while the registry event propagates. */
export async function addByUsername(page: Page, username: string): Promise<void> {
  await page.click('[data-testid="add-contact"]');
  await page.fill('[data-testid="username-search-input"]', `@${username}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.click('[data-testid="username-search"]');
    try {
      await expect(page.locator('.username-card')).toBeVisible({ timeout: 9000 });
      await page.click('[data-testid="username-add"]');
      await page.waitForSelector('.chat');
      return;
    } catch {
      if (attempt === 3) throw new Error(`@${username} not found in registry`);
    }
  }
}

export async function usernameOf(page: Page): Promise<string> {
  return page.evaluate(() => {
    const identity = JSON.parse(localStorage.getItem('plexus.v1.identity') || '{}');
    return String(identity.username || '');
  });
}
