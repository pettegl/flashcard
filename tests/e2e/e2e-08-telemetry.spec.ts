import { expect, test, type Page } from '@playwright/test';
import {
  appUrl,
  assertMergedBuild,
  currentFace,
  flipSettled,
  injectBridge,
  posted,
  recordPage,
  setPageHidden,
  tapPeek,
} from './helpers';

// E2E-08 (FR-24…FR-26, K-4): with the container bridge stubbed, one well-formed `cr_event` per milestone.
test.beforeAll(assertMergedBuild);

const ENVELOPE_MAX_BYTES = 65536;
const HIDDEN_MS = 5000;
const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;
const BASE_FIELDS = ['payload_id', 'cr_user_id', 'sub_app_id', 'payload_version', 'collection', 'timestamp', 'data'];
const VIEW_OPTIONS = { cards_viewed: 'add', cards_revealed: 'add', total_time_ms: 'add', last_card_id: 'replace' };

interface Payload {
  payload_id: string;
  cr_user_id: string;
  sub_app_id: string;
  payload_version: number;
  collection: string;
  timestamp: string;
  data: Record<string, unknown>;
  options?: Record<string, string>;
}

async function reveal(page: Page, word: string) {
  await page.getByTestId('card-current').tap();
  await expect(currentFace(page, 'back')).toHaveText(word);
  await flipSettled(page, 'back');
}

test('E2E-08 envelopes, events and summary documents for a full session', async ({ page }) => {
  await injectBridge(page);
  const log = recordPage(page);
  await page.goto(appUrl());
  const card = page.getByTestId('card-current');
  await expect(card).toHaveAttribute('data-card-id', 'alligator');

  await reveal(page, 'Alligator');
  await tapPeek(page, 'next');
  await expect(card).toHaveAttribute('data-card-id', 'bear');
  await page.waitForTimeout(50);
  await setPageHidden(page, true);
  await page.waitForTimeout(HIDDEN_MS);
  await setPageHidden(page, false);
  await reveal(page, 'Bear');
  // Two taps in a row flip back and forth: still one card_viewed, never an event per tap.
  await card.tap();
  await flipSettled(page, 'front');
  for (const [id, word] of [
    ['cat', 'Cat'],
    ['dog', 'Dog'],
    ['elephant', 'Elephant'],
  ]) {
    await tapPeek(page, 'next');
    await expect(card).toHaveAttribute('data-card-id', id);
    await reveal(page, word);
  }
  await setPageHidden(page, true);

  const messages = await posted(page);
  const envelopes = messages.map((m) => {
    expect(typeof m).toBe('string');
    expect(Buffer.byteLength(m, 'utf8')).toBeLessThanOrEqual(ENVELOPE_MAX_BYTES);
    const parsed = JSON.parse(m) as { type: string; payload: Payload };
    expect(Object.keys(parsed).sort()).toEqual(['payload', 'type']);
    expect(parsed.type).toBe('cr_event');
    return parsed.payload;
  });

  for (const p of envelopes) {
    const fields = p.collection === 'summary_data' ? [...BASE_FIELDS, 'options'] : BASE_FIELDS;
    expect(Object.keys(p).sort()).toEqual([...fields].sort());
    expect(p.payload_id).toMatch(UUID_V4);
    expect(p.cr_user_id).toBe('test-user');
    expect(p.sub_app_id).toBe('flashcard');
    expect(p.payload_version).toBe(1);
    expect(p.timestamp).toMatch(ISO_UTC);
  }
  expect(new Set(envelopes.map((p) => p.payload_id)).size).toBe(envelopes.length);

  const sessions = envelopes.filter((p) => p.collection === 'user_sessions_data').map((p) => p.data);
  for (const d of sessions) expect(d).toMatchObject({ lang: 'english', deck: 'animals' });
  expect(sessions.map((d) => [d.type, d.card_id ?? null])).toEqual([
    ['session_started', null],
    ['card_viewed', 'alligator'],
    ['card_viewed', 'bear'],
    ['card_viewed', 'bear'],
    ['card_viewed', 'cat'],
    ['card_viewed', 'dog'],
    ['deck_completed', null],
    ['card_viewed', 'elephant'],
  ]);
  expect(sessions[0]).toEqual({ type: 'session_started', lang: 'english', deck: 'animals', card_count: 5, resumed: false });
  const views = sessions.filter((d) => d.type === 'card_viewed');
  expect(views.map((d) => [d.card_index, d.flips, d.audio_plays])).toEqual([
    [0, 1, 1],
    [1, 0, 0],
    [1, 1, 1],
    [2, 1, 1],
    [3, 1, 1],
    [4, 1, 1],
  ]);
  for (const d of views) expect(d.duration_ms).toEqual(expect.any(Number));
  // Hidden time is excluded: neither bear segment includes the HIDDEN_MS spent in the background.
  expect(views[1].duration_ms as number).toBeLessThan(HIDDEN_MS);
  expect(views[2].duration_ms as number).toBeLessThan(HIDDEN_MS);
  const completed = sessions[6];
  expect(completed).toMatchObject({ cards_total: 5, cards_revealed: 5 });
  expect(completed.duration_ms as number).toBeGreaterThan(0);

  // Each event is followed by its summary document (FR-26).
  envelopes.forEach((p, i) => {
    if (p.collection !== 'user_sessions_data') return;
    const summary = envelopes[i + 1];
    expect(summary.collection).toBe('summary_data');
    if (p.data.type === 'session_started') {
      expect(summary.data).toEqual({ sessions: 1, last_deck: 'animals', last_lang: 'english' });
      expect(summary.options).toEqual({ sessions: 'add', last_deck: 'replace', last_lang: 'replace' });
    } else if (p.data.type === 'card_viewed') {
      expect(summary.data).toEqual({
        cards_viewed: 1,
        cards_revealed: (p.data.flips as number) > 0 ? 1 : 0,
        total_time_ms: p.data.duration_ms,
        last_card_id: p.data.card_id,
      });
      expect(summary.options).toEqual(VIEW_OPTIONS);
    } else {
      expect(summary.data).toEqual({ decks_completed: 1 });
      expect(summary.options).toEqual({ decks_completed: 'add' });
    }
  });
  expect(envelopes).toHaveLength(sessions.length * 2);
  expect(log.consoleErrors).toEqual([]);
  expect(log.pageErrors).toEqual([]);
});

test('E2E-08 a resumed session reports resumed: true and no duplicate session_started on reload', async ({ page }) => {
  await injectBridge(page);
  await page.goto(appUrl());
  await expect(page.getByTestId('card-current')).toHaveAttribute('data-card-id', 'alligator');
  await tapPeek(page, 'next');
  await expect(page.getByTestId('card-current')).toHaveAttribute('data-card-id', 'bear');

  await page.reload();
  await expect(page.getByTestId('card-current')).toHaveAttribute('data-card-id', 'bear');
  const sessions = (await posted(page))
    .map((m) => (JSON.parse(m) as { payload: Payload }).payload)
    .filter((p) => p.collection === 'user_sessions_data')
    .map((p) => p.data);
  expect(sessions).toEqual([{ type: 'session_started', lang: 'english', deck: 'animals', card_count: 5, resumed: true }]);
});
