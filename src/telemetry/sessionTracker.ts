import type { Emit } from './crEvent';

// FR-25/FR-26: per-card-visit events (RD-7) and their summary documents. Pure: the clock and `emit` are injected,
// and the caller reports what happened (start, reveal, navigation, page hidden/shown).

export interface SessionTrackerDeps {
  emit: Emit;
  lang: string;
  deck: string;
  /** Playable card ids in display order. */
  cardIds: readonly string[];
  /** Monotonic milliseconds. */
  now?: () => number;
}

interface Segment {
  index: number;
  startedAt: number;
  flips: number;
  audioPlays: number;
}

export class SessionTracker {
  private readonly emit: Emit;
  private readonly lang: string;
  private readonly deck: string;
  private readonly cardIds: readonly string[];
  private readonly now: () => number;

  private started = false;
  private completed = false;
  private index = 0;
  private visible = true;
  /** `null` while hidden, before `start` and after a flush; a segment is flushed at most once. */
  private segment: Segment | null = null;
  private readonly revealed = new Set<string>();
  private visibleMs = 0;
  private visibleSince = 0;

  constructor({ emit, lang, deck, cardIds, now = () => performance.now() }: SessionTrackerDeps) {
    this.emit = emit;
    this.lang = lang;
    this.deck = deck;
    this.cardIds = cardIds;
    this.now = now;
  }

  /** The ready screen first rendered on `index` (the restored card). Only the first call counts. */
  start(index: number): void {
    if (this.started) return;
    this.started = true;
    this.index = index;
    this.visibleSince = this.now();
    this.openSegment();
    this.emitSession('session_started', { card_count: this.cardIds.length, resumed: index > 0 });
    this.emit(
      'summary_data',
      { sessions: 1, last_deck: this.deck, last_lang: this.lang },
      { sessions: 'add', last_deck: 'replace', last_lang: 'replace' },
    );
  }

  /** The current card turned front → back; `audioPlayed` when its clip was started. */
  reveal(audioPlayed: boolean): void {
    if (!this.segment) return;
    this.segment.flips++;
    if (audioPlayed) this.segment.audioPlays++;
    const cardId = this.cardIds[this.index];
    if (cardId !== undefined) this.revealed.add(cardId);
    if (!this.completed && this.revealed.size === this.cardIds.length) {
      this.completed = true;
      this.emitSession('deck_completed', {
        cards_total: this.cardIds.length,
        cards_revealed: this.revealed.size,
        duration_ms: this.sessionMs(),
      });
      this.emit('summary_data', { decks_completed: 1 }, { decks_completed: 'add' });
    }
  }

  /** The current card changed: the visit to the previous one ends. */
  navigate(index: number): void {
    if (!this.started || index === this.index) return;
    this.flush();
    this.index = index;
    if (this.visible) this.openSegment();
  }

  /** The page became hidden or is being unloaded (`visibilitychange`/`pagehide`). */
  hide(): void {
    if (!this.started || !this.visible) return;
    this.flush();
    this.visibleMs += this.now() - this.visibleSince;
    this.visible = false;
  }

  /** The page is visible again: the visit continues as a new segment. */
  show(): void {
    if (!this.started || this.visible) return;
    this.visible = true;
    this.visibleSince = this.now();
    this.openSegment();
  }

  private openSegment(): void {
    this.segment = { index: this.index, startedAt: this.now(), flips: 0, audioPlays: 0 };
  }

  private flush(): void {
    const segment = this.segment;
    this.segment = null;
    if (!segment) return;
    const duration = Math.max(0, Math.round(this.now() - segment.startedAt));
    if (duration === 0 && segment.flips === 0 && segment.audioPlays === 0) return;
    const cardId = this.cardIds[segment.index] ?? '';
    this.emitSession('card_viewed', {
      card_id: cardId,
      card_index: segment.index,
      flips: segment.flips,
      audio_plays: segment.audioPlays,
      duration_ms: duration,
    });
    this.emit(
      'summary_data',
      { cards_viewed: 1, cards_revealed: segment.flips > 0 ? 1 : 0, total_time_ms: duration, last_card_id: cardId },
      { cards_viewed: 'add', cards_revealed: 'add', total_time_ms: 'add', last_card_id: 'replace' },
    );
  }

  private sessionMs(): number {
    const current = this.visible ? this.now() - this.visibleSince : 0;
    return Math.max(0, Math.round(this.visibleMs + current));
  }

  private emitSession(type: string, extra: Record<string, unknown>): void {
    this.emit('user_sessions_data', { type, lang: this.lang, deck: this.deck, ...extra });
  }
}
