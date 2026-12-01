import { expect, test, type Locator } from '@playwright/test';
import { SLIDE_MS } from '../../src/ui/gestures';
import { appUrl, assertMergedBuild, audioStarts, countAudioStarts, currentFace, flipSettled } from './helpers';

// E2E-13 (FR-23, AC-33, AC-35): keyboard only — Tab to the card, Enter, ArrowRight ×2, Space — with a visible
// focus ring and ≥ 44 px targets.
test.beforeAll(assertMergedBuild);

async function focusRing(el: Locator) {
  return el.evaluate((node) => {
    const s = getComputedStyle(node);
    return { style: s.outlineStyle, width: s.outlineWidth, color: s.outlineColor, offset: s.outlineOffset };
  });
}
const RING = { style: 'solid', width: '3px', color: 'rgb(255, 138, 0)', offset: '2px' };

test('E2E-13 keyboard-only flow with a visible focus ring', async ({ page }) => {
  await countAudioStarts(page);
  await page.goto(appUrl());
  const card = page.getByTestId('card-current');
  await expect(card).toHaveAttribute('data-card-id', 'alligator');

  // On the first card there is no left peek, so the first Tab reaches the current card.
  await page.keyboard.press('Tab');
  await expect(card).toBeFocused();
  expect(await focusRing(card)).toEqual(RING);

  await page.keyboard.press('Enter');
  await expect(currentFace(page, 'back')).toHaveText('Alligator');
  await expect.poll(() => audioStarts(page)).toBe(1);
  await flipSettled(page, 'back');

  for (const id of ['bear', 'cat']) {
    await page.keyboard.press('ArrowRight');
    await expect(card).toHaveAttribute('data-card-id', id);
    await expect(card).toBeFocused();
    await page.waitForTimeout(SLIDE_MS + 50);
  }
  await expect(currentFace(page, 'front')).toBeVisible();
  expect(await focusRing(card)).toEqual(RING);

  await page.keyboard.press('Space');
  await expect(currentFace(page, 'back')).toHaveText('Cat');
  await expect(card).toHaveAccessibleName('Cat. Card 3 of 5. Activate to flip back.');
  await expect.poll(() => audioStarts(page)).toBe(2);
});

test('E2E-13 AC-35 every interactive element has a focus ring and is ≥ 44 px tall', async ({ page }) => {
  await page.goto(appUrl());
  await expect(page.getByTestId('card-current')).toHaveAttribute('data-card-id', 'alligator');
  await page.keyboard.press('Tab');
  await page.keyboard.press('ArrowRight');
  await expect(page.getByTestId('card-current')).toHaveAttribute('data-card-id', 'bear');
  await page.waitForTimeout(SLIDE_MS + 50);

  const buttons = page.getByRole('button');
  await expect(buttons).toHaveCount(3);
  for (const el of await buttons.all()) {
    await el.focus();
    expect(await focusRing(el)).toEqual(RING);
    const box = await el.boundingBox();
    expect(box).not.toBeNull();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  }
});
