import { useCallback, useEffect, useMemo, useState } from 'react';
import { createAudioPlayer } from '../audio/audioPlayer';
import type { PlayableCard } from '../data/types';
import { DeckProvider } from '../state/DeckContext';
import { saveProgress } from '../storage/progress';
import { createEmitter } from '../telemetry/crEvent';
import { SessionTracker } from '../telemetry/sessionTracker';
import { Carousel } from '../ui/Carousel';
import { ErrorScreen, type ErrorCode } from '../ui/ErrorScreen';
import { LoadingScreen } from '../ui/LoadingScreen';
import { boot, type ReadyDeck } from './boot';
import { ErrorBoundary } from './ErrorBoundary';

type AppState = { status: 'loading' } | { status: 'error'; code: ErrorCode } | { status: 'ready'; deck: ReadyDeck };

export interface AppProps {
  /** Launch query string; defaults to the page URL (CR§1). */
  search?: string;
}

export function App(props: AppProps) {
  return (
    <ErrorBoundary>
      <Game {...props} />
    </ErrorBoundary>
  );
}

// FR-10: S-1 until boot settles, then the ready UI or S-2.
function Game({ search = window.location.search }: AppProps) {
  const [state, setState] = useState<AppState>({ status: 'loading' });

  useEffect(() => {
    let active = true;
    boot(search).then(
      (result) => {
        if (active) setState(result.ok ? { status: 'ready', deck: result.deck } : { status: 'error', code: result.code });
      },
      (error: unknown) => {
        console.warn('[flashcard] E9: unexpected boot failure', error);
        if (active) setState({ status: 'error', code: 'E9' });
      },
    );
    return () => {
      active = false;
    };
  }, [search]);

  switch (state.status) {
    case 'loading':
      return <LoadingScreen />;
    case 'error':
      return <ErrorScreen code={state.code} />;
    case 'ready':
      return <ReadyScreen deck={state.deck} />;
  }
}

// S-5: the carousel (FR-14…FR-16, FR-18…FR-22), resumed from and saved to progress (FR-12), reported (FR-24…FR-26).
function ReadyScreen({ deck }: { deck: ReadyDeck }) {
  const audio = useMemo(() => createAudioPlayer(deck.cards, deck.preloaded), [deck]);
  useEffect(() => () => audio.stop(), [audio]);
  const tracker = useSessionTracker(deck);
  const onIndexChange = useCallback(
    (card: PlayableCard) => {
      saveProgress(deck.params, card.cardId);
      report(() => tracker.navigate(card.index));
    },
    [deck.params, tracker],
  );
  const onReveal = useCallback(
    (_card: PlayableCard, audioPlayed: boolean) => report(() => tracker.reveal(audioPlayed)),
    [tracker],
  );

  return (
    <DeckProvider cards={deck.cards} index={deck.index} onIndexChange={onIndexChange}>
      <main className="screen screen--ready">
        <Carousel audio={audio} onReveal={onReveal} />
      </main>
    </DeckProvider>
  );
}

/** One tracker per ready deck: `session_started` on first render, segments split by page visibility (FR-25). */
function useSessionTracker(deck: ReadyDeck): SessionTracker {
  const tracker = useMemo(
    () =>
      new SessionTracker({
        emit: createEmitter({ userId: deck.params.userId }),
        lang: deck.params.lang,
        deck: deck.params.deck,
        cardIds: deck.cards.map((card) => card.cardId),
      }),
    [deck],
  );

  useEffect(() => {
    report(() => tracker.start(deck.index));
    const sync = () => report(() => (document.visibilityState === 'hidden' ? tracker.hide() : tracker.show()));
    const hide = () => report(() => tracker.hide());
    const show = () => report(() => tracker.show());
    sync();
    document.addEventListener('visibilitychange', sync);
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
    };
  }, [tracker, deck.index]);

  return tracker;
}

// Reporting can never throw into gameplay (DEVSPEC §II.1.5).
function report(action: () => void): void {
  try {
    action();
  } catch (error) {
    console.warn('[flashcard] telemetry failed', error);
  }
}
