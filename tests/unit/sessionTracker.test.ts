import type { Collection, EventData, SummaryOptions } from '../../src/telemetry/crEvent';
import { SessionTracker } from '../../src/telemetry/sessionTracker';

const CARDS = ['alligator', 'bear', 'cat', 'dog', 'elephant'];
const BASE = { lang: 'english', deck: 'animals' };

interface Sent {
  collection: Collection;
  data: EventData;
  options?: SummaryOptions;
}

function setup(cardIds: readonly string[] = CARDS) {
  let clock = 1000;
  const sent: Sent[] = [];
  const tracker = new SessionTracker({
    emit: (collection, data, options) => sent.push(options ? { collection, data, options } : { collection, data }),
    ...BASE,
    cardIds,
    now: () => clock,
  });
  return {
    tracker,
    sent,
    tick: (ms: number) => (clock += ms),
    sessions: () => sent.filter((s) => s.collection === 'user_sessions_data').map((s) => s.data),
    summaries: () => sent.filter((s) => s.collection === 'summary_data'),
  };
}

describe('UT-29 SessionTracker', () => {
  it('emits session_started once, with card_count and resumed', () => {
    const t = setup();
    t.tracker.start(2);
    t.tracker.start(0);
    expect(t.sessions()).toEqual([{ type: 'session_started', ...BASE, card_count: 5, resumed: true }]);

    const fresh = setup();
    fresh.tracker.start(0);
    expect(fresh.sessions()[0]).toMatchObject({ resumed: false });
  });

  it('ignores every call before start', () => {
    const t = setup();
    t.tracker.reveal(true);
    t.tracker.navigate(1);
    t.tracker.hide();
    t.tracker.show();
    expect(t.sent).toEqual([]);
  });

  it('emits card_viewed on navigation with flips, audio_plays and duration_ms', () => {
    const t = setup();
    t.tracker.start(0);
    t.tick(400);
    t.tracker.reveal(true);
    t.tick(300);
    t.tracker.reveal(false);
    t.tick(300);
    t.tracker.navigate(1);
    t.tick(500);
    t.tracker.navigate(2);
    expect(t.sessions().slice(1)).toEqual([
      { type: 'card_viewed', ...BASE, card_id: 'alligator', card_index: 0, flips: 2, audio_plays: 1, duration_ms: 1000 },
      { type: 'card_viewed', ...BASE, card_id: 'bear', card_index: 1, flips: 0, audio_plays: 0, duration_ms: 500 },
    ]);
  });

  it('ignores navigation to the current card', () => {
    const t = setup();
    t.tracker.start(1);
    t.tick(100);
    t.tracker.navigate(1);
    expect(t.sessions()).toHaveLength(1);
  });

  it('hidden flushes the segment and excludes hidden time; returning starts a new segment; no double flush', () => {
    const t = setup();
    t.tracker.start(0);
    t.tick(200);
    t.tracker.reveal(true);
    t.tick(100);
    t.tracker.hide();
    t.tracker.hide(); // pagehide after visibilitychange
    t.tick(60_000);
    t.tracker.show();
    t.tracker.show();
    t.tick(250);
    t.tracker.navigate(1);
    expect(t.sessions().slice(1)).toEqual([
      { type: 'card_viewed', ...BASE, card_id: 'alligator', card_index: 0, flips: 1, audio_plays: 1, duration_ms: 300 },
      { type: 'card_viewed', ...BASE, card_id: 'alligator', card_index: 0, flips: 0, audio_plays: 0, duration_ms: 250 },
    ]);
  });

  it('navigation while hidden opens no segment until the page returns', () => {
    const t = setup();
    t.tracker.start(0);
    t.tick(100);
    t.tracker.hide();
    t.tracker.navigate(1);
    t.tracker.reveal(true);
    t.tick(100);
    t.tracker.show();
    t.tick(40);
    t.tracker.hide();
    expect(t.sessions().slice(1).map((d) => [d.card_id, d.flips, d.duration_ms])).toEqual([
      ['alligator', 0, 100],
      ['bear', 0, 40],
    ]);
  });

  it('skips a zero-duration segment with no interaction, but not one with a reveal', () => {
    const t = setup();
    t.tracker.start(0);
    t.tracker.navigate(1);
    expect(t.sessions()).toHaveLength(1);
    t.tracker.reveal(true);
    t.tracker.navigate(2);
    expect(t.sessions()[1]).toMatchObject({ card_id: 'bear', flips: 1, audio_plays: 1, duration_ms: 0 });
  });

  it('emits deck_completed once, after every card is revealed, with visible session time', () => {
    const t = setup();
    t.tracker.start(0);
    CARDS.forEach((_, i) => {
      if (i > 0) t.tracker.navigate(i);
      t.tick(100);
      if (i === 2) {
        t.tracker.hide();
        t.tick(10_000);
        t.tracker.show();
      }
      expect(t.sessions().some((d) => d.type === 'deck_completed')).toBe(false);
      t.tracker.reveal(true);
      t.tracker.reveal(true);
    });
    t.tracker.navigate(0);
    t.tracker.reveal(true);
    const completed = t.sessions().filter((d) => d.type === 'deck_completed');
    expect(completed).toEqual([{ type: 'deck_completed', ...BASE, cards_total: 5, cards_revealed: 5, duration_ms: 500 }]);
  });

  it('deck_completed counts only visible time while hidden is in progress', () => {
    const t = setup(['only']);
    t.tracker.start(0);
    t.tick(100);
    t.tracker.hide();
    t.tick(1000);
    t.tracker.reveal(true); // hidden: no segment, ignored
    t.tracker.show();
    t.tick(50);
    t.tracker.reveal(true);
    expect(t.sessions().find((d) => d.type === 'deck_completed')).toMatchObject({ duration_ms: 150 });
  });

  it('rounds durations to whole milliseconds', () => {
    const t = setup();
    t.tracker.start(0);
    t.tick(12.6);
    t.tracker.navigate(1);
    expect(t.sessions()[1]).toMatchObject({ duration_ms: 13 });
  });
});

describe('UT-30 summary documents', () => {
  it('match the DEVSPEC FR-26 table data and options exactly', () => {
    const t = setup(['alligator', 'bear']);
    t.tracker.start(0);
    t.tick(700);
    t.tracker.reveal(true);
    t.tracker.navigate(1);
    t.tick(300);
    t.tracker.navigate(0);
    t.tick(100);
    t.tracker.navigate(1);
    t.tracker.reveal(false);

    expect(t.sent.map((s) => s.collection === 'user_sessions_data' ? s.data.type : 'summary')).toEqual([
      'session_started',
      'summary',
      'card_viewed',
      'summary',
      'card_viewed',
      'summary',
      'card_viewed',
      'summary',
      'deck_completed',
      'summary',
    ]);
    expect(t.summaries()).toEqual([
      {
        collection: 'summary_data',
        data: { sessions: 1, last_deck: 'animals', last_lang: 'english' },
        options: { sessions: 'add', last_deck: 'replace', last_lang: 'replace' },
      },
      {
        collection: 'summary_data',
        data: { cards_viewed: 1, cards_revealed: 1, total_time_ms: 700, last_card_id: 'alligator' },
        options: { cards_viewed: 'add', cards_revealed: 'add', total_time_ms: 'add', last_card_id: 'replace' },
      },
      {
        collection: 'summary_data',
        data: { cards_viewed: 1, cards_revealed: 0, total_time_ms: 300, last_card_id: 'bear' },
        options: { cards_viewed: 'add', cards_revealed: 'add', total_time_ms: 'add', last_card_id: 'replace' },
      },
      {
        collection: 'summary_data',
        data: { cards_viewed: 1, cards_revealed: 0, total_time_ms: 100, last_card_id: 'alligator' },
        options: { cards_viewed: 'add', cards_revealed: 'add', total_time_ms: 'add', last_card_id: 'replace' },
      },
      { collection: 'summary_data', data: { decks_completed: 1 }, options: { decks_completed: 'add' } },
    ]);
    t.sent
      .filter((s) => s.collection === 'user_sessions_data')
      .forEach((s) => expect(s).not.toHaveProperty('options'));
  });

  it('uses the real clock by default', () => {
    const sent: EventData[] = [];
    const tracker = new SessionTracker({ emit: (_c, data) => sent.push(data), ...BASE, cardIds: ['a'] });
    tracker.start(0);
    tracker.reveal(true);
    expect(sent.find((d) => d.type === 'deck_completed')?.duration_ms).toEqual(expect.any(Number));
  });
});
