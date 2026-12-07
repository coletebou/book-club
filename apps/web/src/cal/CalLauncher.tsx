import type * as CalDialogsModule from './CalDialogs';
import { useQuery } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { useLocation, useParams } from 'react-router';
import { Icon } from '../components/Icon';
import { Modal } from '../components/Modal';
import { calStatusKey, useCalConsent } from '../lib/cal-consent';
import { useAudioMaybe } from '../player/AudioProvider';
import { listeningCaptureAllowed } from '../player/native-bridge';
import { stopCaptureOnCarPlay, stopCaptureWhenHidden } from '../lib/media-capture';
import { useBook, useClubs, useSession } from '../lib/queries';
import { calApi } from '../lib/cal-api';
import { cancelCalVoiceLaunch, closeCal, openCal, useCalOpen } from './calStore';
import './cal-launcher.css';
import './cal.css';

type CalDialogs = typeof CalDialogsModule;

/** A portrait phone's player header has no room left for a third button (app.css, D170) — nor,
 * since D173, for the fourth Chat would make it. ListenPage moves both into the player's own
 * content there, beside Speed and Sleep (D365: Cal's used to float over those). */
export const NARROW_PLAYER_PX = 500;

export function useNarrow(maxWidth: number): boolean {
  const [narrow, setNarrow] = useState(() => typeof window !== 'undefined' && window.innerWidth <= maxWidth);
  useEffect(() => {
    const query = window.matchMedia(`(max-width: ${maxWidth}px)`);
    const onChange = () => setNarrow(query.matches);
    onChange();
    query.addEventListener('change', onChange);
    return () => query.removeEventListener('change', onChange);
  }, [maxWidth]);
  return narrow;
}

/**
 * Whether Cal is reachable for a club, and the club to ask about from wherever this is called:
 * whichever page it is (a club or book route), else the member's first club — the product is
 * built for a handful of friends in one club at a time, so this covers every real case without
 * asking the member to choose. `useClubCalContext` is shared by the floating launcher and the
 * reader/player's own "Ask Cal" header buttons, so all three agree on the same club.
 */
export function useClubCalContext(): { clubId: string | undefined; bookId: string | null; enabled: boolean } {
  const clubs = useClubs();
  const userId = useSession().data?.user?.id;
  const params = useParams<{ clubId?: string; bookId?: string }>();
  const book = useBook(params.bookId);
  // A cached club list can be ready before an explicit book's own club (D170).
  const clubId = params.clubId ?? (params.bookId ? book.data?.clubId : clubs.data?.[0]?.id);
  const status = useQuery({ queryKey: [...calStatusKey, clubId, userId], queryFn: () => calApi.status(clubId!), enabled: !!clubId && !!userId, staleTime: 60_000 });
  return { clubId, bookId: params.bookId ?? null, enabled: !!clubId && status.data?.enabled === true };
}

/**
 * Cal, reachable from anywhere (D160): a floating button on every signed-in page except the
 * reader and the player (D170) — there it would either sit over the page's own controls (the
 * scrubber, Play, the Sleep selector) or cover the text itself, so those two pages offer "Ask Cal"
 * from their own header instead (EpubReader, PdfReader, ListenPage; a portrait phone's player puts
 * it with its other tools, D365), opening this very same panel. Hidden entirely, not just
 * disabled, when the server has no ANTHROPIC_API_KEY (D160: "graceful absence") or the page itself
 * is a reader/player.
 */
export function CalLauncher() {
  const location = useLocation();
  const { clubId, bookId, enabled } = useClubCalContext();
  // The reader (/books/:id/read) and the player (/books/:id/listen) have their own button, in the
  // header or, on a portrait phone, with the player's tools (D365): never a floating one, which sat
  // over the Sleep selector at 390px wide.
  const onReader = /^\/books\/[^/]+\/read(\/|$)/.test(location.pathname);
  const onPlayer = /^\/books\/[^/]+\/listen(\/|$)/.test(location.pathname);
  if (onReader || onPlayer || !clubId || !enabled) return null;
  return (
    <button type="button" className="cal-launcher" aria-label="Ask Cal" data-testid="cal-launcher" onClick={() => openCal(clubId, bookId)}>
      <Icon name="sparkle" size={24} />
    </button>
  );
}

/**
 * The panel itself, mounted once for the whole app (D170): whichever button opened it (the
 * floating launcher, or the reader/player's own) shares the one instance, so asking Cal from the
 * reader and then opening his settings (the gear in his panel's header) from the book page acts
 * on the same conversation, not two.
 */
export function CalHost() {
  const open = useCalOpen();
  const session = useSession();
  const userId = session.data?.user?.id;
  const isOpen = open !== null;
  const consent = useCalConsent(userId, isOpen);
  const audio = useAudioMaybe();
  const [dialogs, setDialogs] = useState<CalDialogs>();
  // 'loading' is the first ask, 'retrying' a later one the member started with Try again. Both
  // run `import('./CalDialogs')`; the failure sheet stays on screen through a retry so the
  // button, and the keyboard focus on it, are not unmounted under the member (U2 F22).
  const [load, setLoad] = useState<'loading' | 'failed' | 'retrying'>('loading');
  const [attempt, setAttempt] = useState(0);
  // Start loading dialog code alongside the consent check (D303). Each open of Cal with no code
  // yet asks again, and so does each press of Try again (`attempt`): a new import(), never the
  // rejected promise of the last one.
  useEffect(() => {
    if (!isOpen || dialogs) return;
    let active = true;
    void import('./CalDialogs').then(
      (loaded) => { if (active) setDialogs(loaded); },
      () => { if (active) setLoad('failed'); },
    );
    return () => { active = false; };
  }, [isOpen, dialogs, attempt]);
  // Closing Cal forgets a failure: the next open shows "Opening Cal…" and asks for the code again.
  useEffect(() => {
    if (!isOpen) setLoad('loading');
  }, [isOpen]);
  useEffect(() => {
    if (!open?.voice) return;
    const stopWatchingCar = stopCaptureOnCarPlay(cancelCalVoiceLaunch);
    const stopWatchingVisibility = stopCaptureWhenHidden(cancelCalVoiceLaunch);
    if (!listeningCaptureAllowed() || document.hidden) cancelCalVoiceLaunch();
    return () => {
      stopWatchingCar();
      stopWatchingVisibility();
    };
  }, [open?.voice]);
  if (!open) return null;
  if (!userId || !consent.data) {
    return (
      <Modal title="Ask Cal" onClose={closeCal}>
        {consent.isError ? <button type="button" className="btn" onClick={() => void consent.refetch()}>Check AI access again</button> : <p role="status">Checking AI access…</p>}
      </Modal>
    );
  }
  if (!consent.data.enabled) return <Modal title="Ask Cal" onClose={closeCal}><p>Cal is unavailable.</p></Modal>;
  if (!dialogs && load === 'loading') return <Modal title="Ask Cal" onClose={closeCal}><p role="status">Opening Cal…</p></Modal>;
  if (!dialogs) {
    const retrying = load === 'retrying';
    // The button stays mounted while the code is asked for again, `aria-disabled` rather than
    // `disabled` so it keeps the focus (a disabled button drops it to the page behind).
    return (
      <Modal title="Ask Cal" onClose={closeCal}>
        <p role="alert">Cal failed to load. Check your connection and try again.</p>
        <button
          type="button"
          className="btn"
          aria-disabled={retrying || undefined}
          onClick={() => {
            if (retrying) return;
            setLoad('retrying');
            setAttempt((n) => n + 1);
          }}
        >
          {retrying ? 'Trying again…' : 'Try again'}
        </button>
        {/* Part of the first failure render and empty until a retry, so a screen reader hears the text arrive: the
            button's own name changing is not reliably announced while it holds the focus and is `aria-disabled`. */}
        <span role="status" className="visually-hidden">{retrying ? 'Trying again…' : ''}</span>
      </Modal>
    );
  }
  const { CalConsentDialog, CalPanel } = dialogs;
  if (!consent.data.allowed) return <CalConsentDialog userId={userId} consent={consent.data} onClose={closeCal} />;
  return (
    <CalPanel
      clubId={open.clubId}
      userId={userId}
      bookId={open.bookId}
      startInVoice={open.voice === true}
      beforeVoiceTurn={async (bookId) => {
        if (bookId && audio?.state.book?.id === bookId) await audio.saveNow({ confirm: true });
      }}
      onClose={closeCal}
    />
  );
}
