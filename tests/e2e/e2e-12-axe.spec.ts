import AxeBuilder from '@axe-core/playwright';
import { expect, test, type Page } from '@playwright/test';
import { appUrl, assertMergedBuild, currentFace, flipSettled } from './helpers';

// E2E-12 (FR-23, NFR-09, AC-35): axe finds no serious or critical violation on S-1, S-5 front and back, and S-2;
// the word on the back meets the 7:1 enhanced contrast rule.
test.beforeAll(assertMergedBuild);

async function scan(page: Page, enhancedContrast = false) {
  let builder = new AxeBuilder({ page });
  if (enhancedContrast) builder = builder.options({ rules: { 'color-contrast-enhanced': { enabled: true } } });
  const { violations } = await builder.analyze();
  return violations;
}

const severe = (violations: Awaited<ReturnType<typeof scan>>) =>
  violations.filter((v) => v.impact === 'serious' || v.impact === 'critical').map((v) => `${v.id}: ${v.help}`);

test('E2E-12 loading screen', async ({ page }) => {
  // Hold every XHR so S-1 stays up (the deck request only fails at LOAD_GATE_MS).
  await page.addInitScript(() => {
    XMLHttpRequest.prototype.send = function () {};
  });
  await page.goto(appUrl());
  await expect(page.getByRole('status', { name: 'Loading' })).toBeVisible();
  expect(severe(await scan(page))).toEqual([]);
});

test('E2E-12 card front and back', async ({ page }) => {
  await page.goto(appUrl());
  const card = page.getByTestId('card-current');
  await expect(currentFace(page, 'front').locator('img')).toBeVisible();
  expect(severe(await scan(page))).toEqual([]);

  await card.tap();
  await flipSettled(page, 'back');
  await expect(currentFace(page, 'back')).toHaveText('Alligator');
  const violations = await scan(page, true);
  expect(severe(violations)).toEqual([]);
  expect(violations.filter((v) => v.id === 'color-contrast-enhanced').map((v) => v.nodes.map((n) => n.target))).toEqual(
    [],
  );
});

test('E2E-12 error screen', async ({ page }) => {
  await page.goto(appUrl(''));
  await expect(page.getByRole('alert', { name: 'Content unavailable, code E1' })).toBeVisible();
  expect(severe(await scan(page, true))).toEqual([]);
});
