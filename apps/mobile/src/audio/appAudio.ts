import { randomUUID } from 'expo-crypto';
import * as FileSystem from 'expo-file-system/legacy';
import { AppState, Platform } from 'react-native';
import { BookClubNative } from '../../modules/book-club-native';
import { CarPlayDriver, type ServerPlace } from '../carplay/CarPlayDriver';
import { carControl, carControlsForCal, cyclePlaybackSpeed } from '../carplay/carActions';
import { CarCal, requestCarCal, requestCarCalAvailability } from '../carplay/CarCal';
import { SiriBroker } from '../carplay/SiriBroker';
import { KeptQueues } from '../carplay/keptQueues';
import { reactionFile } from '../carplay/reactionFile';
import { ReactionOutbox } from '../carplay/reactionOutbox';
import { playSpokenFile, sweepSpokenFiles } from '../carplay/spokenFile';
import { SERVER_URL } from '../config';
import { LiveActivityDriver, NativeExtras, WatchDriver } from '../widgets/NativeExtras';
import { LOCK_SCREEN_OPTIONS, NativeAudioEngine, type SendToWeb, configureAudioSession } from './NativeAudioEngine';
import { clearKept, readKept, writeKept } from './keptFile';
import { createMediaTickets } from './mediaTicket';

/**
 * The app's one audiobook player (D221), made as the JavaScript starts rather than by the page's
 * WebView: CarPlay can start the app with no phone screen, so no React tree and no WebView (its
 * scene starts only the JavaScript, CarPlaySceneDelegate.swift), and must still find the player,
 * the kept place (D196) and the place saved while no page is open (D182). The WebView attaches
 * to it while it is mounted (`attachPage`); with none, what the player would tell a page goes
 * nowhere.
 */
let page: SendToWeb | null = null;
let pageConnection: ((connected: boolean) => void) | null = null;
let carConnected = BookClubNative?.isCarPlayConnected?.() ?? false;
/** CarPlay's side (D221), made once the player is; none where this build has no native module. */
let car: CarPlayDriver | null = null;

// One AVAudioSession for the whole app (D132, D182), set before anything can play: the car too.
void configureAudioSession(carConnected).catch(() => undefined);

/** The widgets' data and the Live Activity (D188, D189). */
export const activity = new LiveActivityDriver(BookClubNative);
/** The watch app's view of the player (D222). */
const watch = new WatchDriver(BookClubNative);

const QUEUES_FILE = `${FileSystem.documentDirectory ?? ''}bookclub-kept-queues.json`;
const queues = new KeptQueues(
  {
    read: () => FileSystem.getInfoAsync(QUEUES_FILE).then((info) => (info.exists ? FileSystem.readAsStringAsync(QUEUES_FILE) : null)),
    write: (json) => FileSystem.writeAsStringAsync(QUEUES_FILE, json),
    remove: () => FileSystem.deleteAsync(QUEUES_FILE, { idempotent: true }),
  },
  () => car?.refresh(),
);
const mediaTickets = createMediaTickets(SERVER_URL, (url, init) => fetch(url, init));

export const engine: NativeAudioEngine = new NativeAudioEngine((json) => page?.(json), {
  // The place saved while the page sleeps (D182), or while CarPlay plays a book the page does not
  // have (D221); the same session cookie as the page (D133); and kept on the device (D196).
  progress: { serverUrl: SERVER_URL, fetch: (url, init) => fetch(url, init), now: Date.now, inBackground: () => engine.drivenByCar() || AppState.currentState !== 'active', keep: writeKept },
  // Streaming with a ticket (D219): AVPlayer's own requests carry no session cookie.
  tickets: mediaTickets,
  readKept,
  // The Live Activity follows the player, page asleep or not (D189), and so does the car.
  onNowPlaying: (np) => {
    activity.update(np);
    watch.update(np);
    car?.setNowPlaying(np);
  },
  onPlaybackRate: (rate) => car?.setPlaybackRate(rate),
  onPagePlayback: () => car?.cancelPending(),
  // Each audiobook opened on the phone, for the car to play later (D221).
  onQueue: (queue, metadata) => {
    queues.keep({
      bookId: queue.bookId,
      editionId: queue.editionId,
      userId: typeof queue.userId === 'string' ? queue.userId : null,
      title: metadata?.albumTitle ?? '',
      author: metadata?.artist ?? '',
      artworkUrl: metadata?.artworkUrl ?? null,
      tracks: queue.tracks.map((t) => ({ url: t.url, title: t.title })),
      ...(queue.chapters && { chapters: queue.chapters }),
      at: Date.now(),
    });
  },
});

/** Your own place in a book, as the server has it: null when never started, undefined when it could not be asked. */
async function serverPlace(bookId: string): Promise<ServerPlace | null | undefined> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 5000);
  try {
    const res = await fetch(`${SERVER_URL}/api/books/${encodeURIComponent(bookId)}/progress`, { credentials: 'include', signal: controller.signal });
    if (!res.ok) return undefined;
    const mine = ((await res.json()) as { mine?: unknown }).mine;
    if (mine === null) return null;
    if (!mine || typeof mine !== 'object') return undefined;
    const m = mine as { editionId?: unknown; locator?: unknown; at?: unknown };
    return {
      editionId: typeof m.editionId === 'string' ? m.editionId : null,
      locator: m.locator && typeof m.locator === 'object' ? (m.locator as ServerPlace['locator']) : null,
      at: typeof m.at === 'number' ? m.at : 0,
    };
  } catch {
    return undefined;
  } finally {
    clearTimeout(timer);
  }
}

const reactions = new ReactionOutbox({ serverUrl: SERVER_URL, file: reactionFile, fetch: (url, init) => fetch(url, init) });
const iosVersion = Platform.OS === 'ios' ? Number.parseInt(String(Platform.Version), 10) : 0;
const cal = new CarCal({
  engine,
  request: (here, question, signal, reflush) => requestCarCal(SERVER_URL, (url, init) => fetch(url, init), here, question, signal, reflush),
  playAudio: playSpokenFile,
  siriAvailable: iosVersion >= 16 && typeof BookClubNative?.finishSiriIntent === 'function',
});
const sheets = iosVersion >= 17;
let signedOut: boolean | undefined;
if (BookClubNative?.finishSiriIntent) {
  const native = BookClubNative;
  const siri = new SiriBroker({
    engine: {
      livePlace: () => cal.active() ? null : engine.livePlace(),
      listeningPlaceRevision: () => engine.listeningPlaceRevision(),
      flushPlace: (here, signal) => engine.flushPlace(here, signal),
    },
    serverUrl: SERVER_URL, fetch: (url, init) => fetch(url, init), signedOut: () => signedOut === true,
    finish: async (id, dialog) => { await native.finishSiriIntent?.(id, dialog); },
  });
  native.addListener('onSiriAction', (event) => { void siri.handle(event).catch(() => undefined); });
}
let calAvailable = false;
let calStatusCheck: AbortController | null = null;

function cancelCalStatusCheck(): void {
  calStatusCheck?.abort();
  calStatusCheck = null;
}

function setCalAvailability(available: boolean): void {
  if (available === calAvailable) return;
  calAvailable = available;
  car?.setControls(carControlsForCal(available));
  if (!available) {
    car?.dismissMenuFor('cal:recap');
    cal.cancel();
  }
}

function recheckCalConsent(): void {
  cancelCalStatusCheck();
  setCalAvailability(false);
  void refreshCalControls();
}

async function refreshCalControls(): Promise<void> {
  const driver = car;
  if (!driver || !carConnected || signedOut || calStatusCheck) return;
  const check = new AbortController();
  calStatusCheck = check;
  const timeout = setTimeout(() => {
    check.abort();
    if (calStatusCheck === check) setCalAvailability(false);
  }, 3000);
  try {
    const available = await requestCarCalAvailability(SERVER_URL, (url, init) => fetch(url, init), check.signal);
    if (!check.signal.aborted) setCalAvailability(available === true);
  } catch {
    if (calStatusCheck === check) setCalAvailability(false);
  } finally {
    clearTimeout(timeout);
    if (calStatusCheck === check) calStatusCheck = null;
  }
}

function clearAccountPlayback(): void {
  cancelCalStatusCheck();
  setCalAvailability(false);
  cal.cancel();
  engine.forgetAccount();
  mediaTickets.clear();
  void clearKept().catch(() => undefined);
}

car = BookClubNative ? new CarPlayDriver({
  native: BookClubNative, engine, queues, serverPlace,
  onControl: (id, driver) => {
    if (signedOut || (!calAvailable && !cal.active() && (id === 'cal' || id.startsWith('cal:')))) return;
    return carControl(id, driver, { engine, reactions, cal, sheets, newId: randomUUID, now: Date.now });
  },
  onVoice: (event, driver) => cal.voice(event, driver),
}) : null;
car?.setControls(carControlsForCal(false));
if (car) void sweepSpokenFiles();
void reactions.flush();
// Build 7 delivers queued CarPlay edges here. Use the same state for audio and the page (D248).
BookClubNative?.addListener('onCarPlayCommand', (event) => {
  if (event.id === 'connected' || event.id === 'disconnected') {
    carConnected = BookClubNative?.isCarPlayConnected?.() ?? (event.id === 'connected');
    void configureAudioSession(carConnected).catch(() => undefined);
    pageConnection?.(carConnected);
    if (carConnected) recheckCalConsent();
    else {
      cancelCalStatusCheck();
      setCalAvailability(false);
    }
  }
  if (event.id === 'connected' && carConnected && !signedOut) void reactions.refreshSession();
  void car?.command(event.id);
});
void queues.ready.then(() => car?.refresh());

/** The page's messages for the widgets and the Live Activity; a snapshot is also the car's book list. */
export const extras = new NativeExtras(BookClubNative, activity, SERVER_URL, (cleared) => {
  const becameSignedIn = signedOut !== false && !cleared;
  signedOut = cleared;
  car?.setSignedOut(cleared);
  if (cleared) {
    clearAccountPlayback();
    queues.clear();
    void reactions.clear().catch(() => undefined);
  } else if (becameSignedIn) {
    cancelCalStatusCheck();
    void refreshCalControls();
  }
  car?.refresh();
}, recheckCalConsent, (userId, previous) => {
  if (userId !== null) {
    if (previous?.userId !== userId) {
      // Hide the old snapshot until the new account's publication is ready (D284).
      signedOut = true;
      car?.setSignedOut(true);
      if (previous?.reported || (engine.drivenByCar() && engine.carAccount() !== userId)) {
        clearAccountPlayback();
      } else {
        cancelCalStatusCheck();
        setCalAvailability(false);
      }
    }
    queues.retainAccount(userId);
  }
  void reactions.refreshSession(userId ?? undefined);
});

// The Live Activity's Play/Pause, pressed on the Lock Screen or in the Dynamic Island.
BookClubNative?.addListener('onTogglePlayback', () => engine.toggle());
// The watch sends transport and speed commands to the same player (D222, D351).
BookClubNative?.addListener('onWatchCommand', ({ command }) => {
  if (command === 'toggle') engine.toggle();
  else if (command === 'back') engine.skip(-LOCK_SCREEN_OPTIONS.seekBackwardIntervalSeconds);
  else if (command === 'forward') engine.skip(LOCK_SCREEN_OPTIONS.seekForwardIntervalSeconds);
  else if (command === 'speed' && engine.hasAudiobookSource() && !cal.active()) cyclePlaybackSpeed(engine);
});
AppState.addEventListener('change', (state) => {
  if (state === 'background') engine.backgrounded();
  // The Messages extension's session (D220): current again each time the app is opened.
  if (state === 'active') {
    extras.shareSession();
    if (!signedOut) {
      void queues.reload();
      void reactions.refreshSession();
      void refreshCalControls();
    }
  }
});

export function carPlayConnection(): boolean {
  return BookClubNative?.isCarPlayConnected?.() ?? carConnected;
}

/** Attach the page to playback and CarPlay state. Returns the detach. */
export function attachPage(send: SendToWeb, connection: (connected: boolean) => void): () => void {
  page = send;
  pageConnection = connection;
  connection(carPlayConnection());
  return () => {
    if (page === send) {
      page = null;
      pageConnection = null;
    }
  };
}
