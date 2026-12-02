import { expect, test } from '@playwright/test';
import { appUrl, assertMergedBuild, currentFace, flipSettled, recordPage, setPageHidden, tapPeek } from './helpers';

// E2E-07 (FR-24, CR§7b): outside the container there is no bridge, so reporting is a silent no-op.
test.beforeAll(assertMergedBuild);

test('E2E-07 without ReactNativeWebView: zero postMessage attempts, zero errors, game fully usable', async ({ page }) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __postMessageCalls: number };
    w.__postMessageCalls = 0;
    const original = window.postMessage.bind(window);
    window.postMessage = ((...args: Parameters<typeof window.postMessage>) => {
      w.__postMessageCalls++;
      return original(...(args as [unknown, string]));
    }) as typeof window.postMessage;
  });
  const log = recordPage(page);
  await page.goto(appUrl());

  const card = page.getByTestId('card-current');
  await expect(card).toHaveAttribute('data-card-id', 'alligator');
  await card.tap();
  await expect(currentFace(page, 'back')).toHaveText('Alligator');
  await flipSettled(page, 'back');
  await tapPeek(page, 'next');
  await expect(card).toHaveAttribute('data-card-id', 'bear');
  await card.tap();
  await expect(currentFace(page, 'back')).toHaveText('Bear');
  await setPageHidden(page, true);
  await page.evaluate(() => window.dispatchEvent(new Event('pagehide')));

  expect(await page.evaluate(() => typeof window.ReactNativeWebView)).toBe('undefined');
  expect(await page.evaluate(() => (window as unknown as { __postMessageCalls: number }).__postMessageCalls)).toBe(0);
  expect(log.consoleErrors).toEqual([]);
  expect(log.pageErrors).toEqual([]);
});
