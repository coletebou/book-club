import { type AudioStatus } from 'expo-audio';
import * as FileSystem from 'expo-file-system/legacy';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { type CarPlayModel } from '../carplay/model';

const mocks = vi.hoisted(() => ({
  carCommand: undefined as ((event: { id: string }) => void) | undefined,
  watchCommand: undefined as ((event: { command: string }) => void) | undefined,
  appState: undefined as ((state: string) => void) | undefined,
  setCarPlayModel: vi.fn<(json: string) => void>(),
  widgetJson: null as string | null,
  setWidgetSnapshot: vi.fn<(json: string) => Promise<void>>(),
  createPlayer: vi.fn(),
  removeFile: vi.fn(async (_file: string) => {}),
  fetch: vi.fn<typeof fetch>(),
  nativeConnection: undefined as (() => boolean) | undefined,
  platformVersion: 17,
  setAudioMode: vi.fn(async (_mode: { allowsRecording?: boolean }) => {}),
}));

vi.mock('../../modules/book-club-native', () => ({
  BookClubNative: {
    addListener: (name: string, listener: (event: { id: string }) => void) => {
      if (name === 'onCarPlayCommand') mocks.carCommand = listener;
      if (name === 'onWatchCommand') mocks.watchCommand = listener as unknown as typeof mocks.watchCommand;
    },
    clearWidgets: vi.fn(() => { mocks.widgetJson = null; }), widgetSnapshot: () => mocks.widgetJson, setWidgetSnapshot: mocks.setWidgetSnapshot,
    setCarPlayModel: mocks.setCarPlayModel, setWatchNowPlaying: vi.fn(),
    get isCarPlayConnected() { return mocks.nativeConnection; },
  },
}));
vi.mock('expo-audio', () => ({ createAudioPlayer: mocks.createPlayer, setAudioModeAsync: mocks.setAudioMode }));
vi.mock('expo-crypto', () => ({ randomUUID: vi.fn() }));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///private/', cacheDirectory: null,
  getInfoAsync: vi.fn(async () => ({ exists: false })), deleteAsync: mocks.removeFile,
  readDirectoryAsync: vi.fn(async () => []), readAsStringAsync: vi.fn(), writeAsStringAsync: vi.fn(async () => {}),
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios', get Version() { return mocks.platformVersion; } },
  AppState: { currentState: 'active', addEventListener: (_event: string, listener: (state: string) => void) => { mocks.appState = listener; } },
}));
vi.mock('../config', () => ({ SERVER_URL: 'https://books.test' }));

function controls(): string[] {
  const model = JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as { controls: { buttons: { id: string }[] } };
  return model.controls.buttons.map(({ id }) => id);
}

function audioPlayer() {
  return {
    currentTime: 12, playing: true, addListener: vi.fn<(name: string, listen: (status: AudioStatus) => void) => void>(),
    setPlaybackRate: vi.fn(), setActiveForLockScreen: vi.fn(), play: vi.fn(), pause: vi.fn(),
    clearLockScreenControls: vi.fn(), remove: vi.fn(),
  };
}

const QUEUE_FILE = 'file:///private/bookclub-kept-queues.json';
const SHARED_BOOK = {
  bookId: 'shared-book', clubId: 'shared-club', clubName: 'Book Club', title: 'Shared book', author: 'Author',
  coverUrl: 'https://books.test/cover', t: 0.12, percent: 12, label: 'Chapter 1',
  format: 'audio', finished: false, at: 1_000, stop: null,
};

function savedQueueFile(userId: string) {
  const url = 'https://books.test/saved-audio.m4a';
  const queue = { bookId: SHARED_BOOK.bookId, editionId: 'edition-saved', userId, title: SHARED_BOOK.title,
    author: SHARED_BOOK.author, artworkUrl: null, at: 999, tracks: [{ url, title: 'Chapter 1' }],
    bookmark: { trackUrl: url, ms: 12_000 } };
  const original = JSON.stringify([queue]);
  let stored: string | null = original;
  vi.mocked(FileSystem.getInfoAsync).mockImplementation(async (uri) => uri === QUEUE_FILE && stored !== null
    ? { exists: true, uri, isDirectory: false, size: stored.length, modificationTime: 1 }
    : { exists: false, uri, isDirectory: false });
  vi.mocked(FileSystem.readAsStringAsync).mockImplementation(async () => stored ?? '');
  vi.mocked(FileSystem.writeAsStringAsync).mockImplementation(async (uri, json) => {
    if (uri === QUEUE_FILE) stored = json;
  });
  mocks.removeFile.mockImplementation(async (uri) => { if (uri === QUEUE_FILE) stored = null; });
  return { original, contents: () => stored };
}

describe('CarPlay Cal controls in the app shell', () => {
  beforeEach(() => {
    vi.resetModules();
    vi.resetAllMocks();
    mocks.widgetJson = null;
    mocks.nativeConnection = undefined;
    mocks.platformVersion = 17;
    vi.useFakeTimers();
    vi.stubGlobal('fetch', mocks.fetch);
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it('publishes the selected speed before the first play and without waiting for an audio status', async () => {
    const { engine } = await import('./appAudio');
    const speed = () => {
      const model = JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
      return model.controls?.buttons.find(({ id }) => id === 'speed');
    };
    expect(speed()).toEqual({ id: 'speed', system: 'rate', text: '1×' });
    engine.handle(JSON.stringify({ type: 'setRate', rate: 1.25 }));
    expect(speed()).toMatchObject({ text: '1.25×' });
    engine.setRate(1.75, 'car');
    expect(speed()).toMatchObject({ text: '1.75×' });
  });

  it('keeps the selected speed label through play and pause and updates it from a watch tap', async () => {
    const player = audioPlayer();
    mocks.createPlayer.mockReturnValue(player);
    const { engine } = await import('./appAudio');
    const url = 'https://books.test/chapter.m4a';
    const send = (command: object) => engine.handle(JSON.stringify(command));
    const speed = () => {
      const model = JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
      return model.controls?.buttons.find(({ id }) => id === 'speed');
    };
    send({ type: 'queue', queue: { bookId: 'book', editionId: 'edition', userId: 'reader', advance: false,
      tracks: [{ url, title: 'Chapter' }] } });
    send({ type: 'load', url });
    send({ type: 'setRate', rate: 1.75 }); // The page applied the book's remembered speed.
    await vi.advanceTimersByTimeAsync(0);
    expect(speed()).toMatchObject({ text: '1.75×' });
    const report = player.addListener.mock.calls[0]![1];
    for (const playing of [true, false]) {
      report({ isLoaded: true, playing, currentTime: 12, duration: 60, playbackRate: playing ? 1.75 : 0 } as AudioStatus);
      expect(speed()).toMatchObject({ text: '1.75×' });
    }
    mocks.watchCommand!({ command: 'speed' });
    expect(player.setPlaybackRate).toHaveBeenLastCalledWith(2, 'high');
    expect(speed()).toMatchObject({ text: '2×' });
  });

  it('keeps Cal hidden until the account allows it and coalesces checks on connect', async () => {
    mocks.fetch.mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    })).mockResolvedValueOnce(Response.json({ enabled: true }))
      .mockResolvedValueOnce(new Response('<!doctype html>', { headers: { 'content-type': 'text/html' } }));
    await import('./appAudio');
    expect(controls()).not.toContain('cal');
    expect(mocks.fetch).not.toHaveBeenCalled();

    mocks.carCommand!({ id: 'connected' });
    mocks.appState!('active');
    expect(mocks.fetch).toHaveBeenCalledExactlyOnceWith('https://books.test/api/cal/spoken/status', {
      credentials: 'include', signal: expect.any(AbortSignal),
    });
    const signal = mocks.fetch.mock.calls[0]![1]!.signal;
    await vi.advanceTimersByTimeAsync(2_999);
    expect(signal?.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(signal?.aborted).toBe(true);
    expect(controls()).not.toContain('cal');

    mocks.appState!('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(controls()).toContain('cal');
    expect(controls()).toContain('react');
    mocks.appState!('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(3);
    expect(controls()).not.toContain('cal');
  });

  it('uses the native state on the first page and gives it precedence over an older queued edge', async () => {
    let connected = true;
    mocks.nativeConnection = () => connected;
    mocks.fetch.mockResolvedValue(Response.json({ enabled: true }));
    const { attachPage, carPlayConnection } = await import('./appAudio');
    expect(mocks.setAudioMode).toHaveBeenLastCalledWith(expect.objectContaining({ allowsRecording: false }));
    const report = vi.fn();
    attachPage(vi.fn(), report);
    expect(report).toHaveBeenLastCalledWith(true);
    mocks.carCommand!({ id: 'disconnected' });
    expect(report).toHaveBeenLastCalledWith(true);
    connected = false;
    expect(carPlayConnection()).toBe(false);
    mocks.carCommand!({ id: 'disconnected' });
    expect(report).toHaveBeenLastCalledWith(false);
    expect(mocks.setAudioMode).toHaveBeenLastCalledWith(expect.objectContaining({ allowsRecording: true }));
  });

  it.each([
    { version: 16, sheetUnavailable: false },
    { version: 17, sheetUnavailable: true },
  ])('turns off chapter-end sleep without an action sheet on iOS $version', async ({ version, sheetUnavailable }) => {
    vi.setSystemTime(1_000);
    mocks.platformVersion = version;
    mocks.fetch.mockResolvedValue(Response.json({ enabled: false }));
    const player = audioPlayer();
    mocks.createPlayer.mockReturnValue(player);
    const { attachPage, engine } = await import('./appAudio');
    const toPage = vi.fn<(json: string) => void>();
    attachPage(toPage, vi.fn());
    const first = 'https://books.test/first.m4a';
    const next = 'https://books.test/next.m4a';
    const send = (command: object) => engine.handle(JSON.stringify(command));
    send({ type: 'queue', queue: { bookId: 'book', editionId: 'edition', userId: 'reader', advance: false, inParty: false,
      tracks: [{ url: first, title: 'First' }, { url: next, title: 'Next' }] } });
    send({ type: 'load', url: first });
    send({ type: 'play' });
    send({ type: 'sleep', at: null, trackEnd: true, sleepCommandId: 'chapter-end' });
    await vi.advanceTimersByTimeAsync(0);
    const report = player.addListener.mock.calls[0]![1];
    const playing = { isLoaded: true, playing: true, currentTime: 12, duration: 60, playbackRate: 1 } as AudioStatus;
    report(playing);
    const timerReportedToPage = () => toPage.mock.calls.map(([json]) => JSON.parse(json))
      .findLast(({ event }) => event === 'timeupdate');
    expect(timerReportedToPage()).toMatchObject({ sleepUntil: null, sleepAtTrackEnd: true, sleepCommandId: 'chapter-end' });
    mocks.carCommand!({ id: 'connected' });
    mocks.carCommand!({ id: 'control:sleep' });
    await vi.advanceTimersByTimeAsync(0);
    const nav = () => JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]).nav;
    if (sheetUnavailable) {
      expect(nav()).toMatchObject({ to: 'sheet', message: 'Sleep timer: until end of chapter' });
      mocks.carCommand!({ id: 'sheet:unavailable' });
      await vi.advanceTimersByTimeAsync(0);
    }

    expect(nav()).toMatchObject({ to: 'message', message: 'Sleep timer off' });
    expect(engine.sleepTimer()).toEqual({ at: null, trackEnd: false });
    report({ ...playing, currentTime: 13 });
    expect(timerReportedToPage()).toMatchObject({ sleepUntil: null, sleepAtTrackEnd: false, sleepCommandId: 'chapter-end' });
    report({ isLoaded: true, didJustFinish: true, currentTime: 60, duration: 60, playbackRate: 1 } as AudioStatus);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.createPlayer).toHaveBeenLastCalledWith({ uri: next });
  });

  it('applies CarPlay sleep and speed choices while the next audiobook chapter is loading', async () => {
    vi.setSystemTime(1_000);
    mocks.fetch.mockResolvedValue(Response.json({ enabled: false }));
    const first = audioPlayer();
    const next = audioPlayer();
    mocks.createPlayer.mockReturnValueOnce(first).mockReturnValueOnce(next);
    const { engine } = await import('./appAudio');
    const tracks = ['https://books.test/first.m4a', 'https://books.test/next.m4a'];
    const send = (command: object) => engine.handle(JSON.stringify(command));
    send({ type: 'queue', queue: { bookId: 'book', editionId: 'edition', userId: 'reader', advance: true, inParty: false,
      tracks: tracks.map((url) => ({ url, title: 'Chapter' })) } });
    send({ type: 'load', url: tracks[0] });
    send({ type: 'play' });
    send({ type: 'sleep', at: 5_000 });
    await vi.advanceTimersByTimeAsync(0);
    const playing = { isLoaded: true, playing: true, currentTime: 12, duration: 60, playbackRate: 1 } as AudioStatus;
    const reportFirst = first.addListener.mock.calls[0]![1];
    reportFirst(playing);
    mocks.carCommand!({ id: 'connected' });
    mocks.carCommand!({ id: 'control:sleep' });
    await vi.advanceTimersByTimeAsync(0);
    const nav = () => JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]).nav;
    expect(nav()).toMatchObject({ to: 'sheet', message: 'Sleep timer: 1 min left' });

    reportFirst({ ...playing, didJustFinish: true, playing: false, currentTime: 60 });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.createPlayer).toHaveBeenLastCalledWith({ uri: tracks[1] });
    expect(engine.livePlace()).toBeNull();
    mocks.carCommand!({ id: 'control:sleep:off' });
    await vi.advanceTimersByTimeAsync(0);
    expect(nav()).toMatchObject({ to: 'message', message: 'Sleep timer off' });
    expect(engine.sleepTimer().at).toBeNull();

    mocks.carCommand!({ id: 'control:speed' });
    expect(next.setPlaybackRate).toHaveBeenLastCalledWith(1.25, 'high');
    mocks.carCommand!({ id: 'control:react' });
    expect(nav()).toMatchObject({ to: 'message', message: 'Nothing is playing' });
    vi.setSystemTime(5_001);
    next.setPlaybackRate.mockClear();
    const reportNext = next.addListener.mock.calls[0]![1];
    reportNext({ ...playing, currentTime: 0 });
    expect(next.setPlaybackRate).toHaveBeenCalledExactlyOnceWith(1.25, 'high');
    reportNext({ ...playing, currentTime: 0.25 });
    expect(next.setPlaybackRate).toHaveBeenCalledTimes(1);
    expect(next.pause).not.toHaveBeenCalled();
  });

  it('renders embedded chapters from the signed-in page queue', async () => {
    vi.setSystemTime(1_000);
    mocks.fetch.mockResolvedValue(Response.json({ enabled: false }));
    mocks.setWidgetSnapshot.mockImplementation(async (json) => { mocks.widgetJson = json; });
    const { engine, extras } = await import('./appAudio');
    const record = {
      bookId: 'book01', clubId: 'club01', clubName: 'Book Club', title: 'A Tale in Three Chapters', author: 'Ada Tone',
      coverUrl: 'https://books.test/cover', t: 0, percent: 0, label: 'Start', format: 'audio', finished: false, at: 1_000, stop: null,
    };
    extras.handle(JSON.stringify({
      type: 'widgets', signedIn: true, userId: 'reader', snapshot: { generatedAt: 1_000, current: record, others: [] },
    }));
    await vi.advanceTimersByTimeAsync(0);
    engine.handle(JSON.stringify({
      type: 'queue', queue: {
        bookId: record.bookId, editionId: 'edition', userId: 'reader', advance: true,
        tracks: [{ url: 'https://books.test/book.m4b', title: record.title }],
        chapters: [
          { track: 0, ms: 0, title: 'Chapter One: The Start' },
          { track: 0, ms: 4_000, title: 'Chapter Two: The Middle' },
          { track: 0, ms: 8_000, title: 'Chapter Three: The End' },
        ],
      },
    }));
    await vi.advanceTimersByTimeAsync(0);

    const model = JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]);
    expect(model.chapters?.rows.map((row: { id: string }) => row.id))
      .toEqual(['chapter-at:book01:0:0', 'chapter-at:book01:0:4000', 'chapter-at:book01:0:8000']);
  });

  it('hides the car control immediately when the account consent changes on the phone', async () => {
    mocks.fetch.mockResolvedValueOnce(Response.json({ enabled: true })).mockResolvedValueOnce(Response.json({ enabled: false }));
    const { extras } = await import('./appAudio');
    mocks.carCommand!({ id: 'connected' });
    await vi.advanceTimersByTimeAsync(0);
    expect(controls()).toContain('cal');
    mocks.carCommand!({ id: 'control:cal' });
    const navigation = () => (JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as { nav: { to: string } }).nav.to;
    expect(navigation()).toBe('sheet');
    extras.handle(JSON.stringify({ type: 'cal-consent-changed' }));
    expect(controls()).not.toContain('cal');
    expect(navigation()).toBe('dismiss');
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(controls()).not.toContain('cal');
  });

  it('aborts stale checks on sign-out and disconnect and starts a fresh one on sign-in', async () => {
    let resolveOld!: (response: Response) => void;
    mocks.fetch.mockReturnValueOnce(new Promise((resolve) => { resolveOld = resolve; }))
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockReturnValueOnce(new Promise(() => {}));
    const { extras } = await import('./appAudio');
    const snapshot = (signedIn: boolean) => extras.handle(JSON.stringify({ type: 'widgets', snapshot: { current: null }, signedIn }));

    mocks.carCommand!({ id: 'connected' });
    snapshot(false);
    expect(mocks.fetch.mock.calls[0]![1]!.signal?.aborted).toBe(true);
    mocks.appState!('active');
    expect(mocks.fetch).toHaveBeenCalledOnce();

    snapshot(true);
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.fetch).toHaveBeenCalledTimes(2);
    expect(controls()).not.toContain('cal');
    resolveOld(Response.json({ enabled: true }));
    await vi.advanceTimersByTimeAsync(0);
    expect(controls()).not.toContain('cal');

    mocks.appState!('active');
    mocks.carCommand!({ id: 'disconnected' });
    expect(mocks.fetch.mock.calls[2]![1]!.signal?.aborted).toBe(true);
    expect(controls()).not.toContain('cal');
  });

  it('clears old playback, queues and requests on an account change before publishing new covers', async () => {
    vi.setSystemTime(1_000);
    const player = audioPlayer();
    mocks.createPlayer.mockReturnValue(player);
    mocks.fetch.mockImplementation((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    mocks.setWidgetSnapshot.mockImplementation(async (json) => { mocks.widgetJson = json; });

    const { engine, extras } = await import('./appAudio');
    const record = {
      bookId: 'shared-book', clubId: 'shared-club', clubName: 'Book Club', title: 'Shared book', author: 'Author',
      coverUrl: 'https://books.test/cover', t: 0.12, percent: 12, label: 'Chapter 1', format: 'audio', finished: false, at: 1_000, stop: null,
    };
    const snapshot = (userId: string) => extras.handle(JSON.stringify({
      type: 'widgets', signedIn: true, userId, snapshot: { generatedAt: 1_000, current: record, others: [] },
    }));
    const bookRows = () => (JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as { books: { playable: boolean }[] }).books;
    const queue = {
      bookId: record.bookId, editionId: 'edition-old', userId: 'old-reader', advance: true,
      tracks: [{ url: 'https://books.test/old-audio.m4a', title: 'Chapter 1' }],
    };
    snapshot(queue.userId);
    await vi.advanceTimersByTimeAsync(0);
    mocks.carCommand!({ id: 'connected' });
    engine.handle(JSON.stringify({ type: 'queue', queue }));
    const playing = engine.playFromCar(queue, { title: 'Chapter 1' }, 0, 0);
    await vi.advanceTimersByTimeAsync(0);
    player.addListener.mock.calls[0]![1]({ isLoaded: true, playing: true, currentTime: 12, duration: 60, playbackRate: 1 } as AudioStatus);
    await expect(playing).resolves.toBe(true);
    expect(await engine.keptPlace()).toMatchObject({ userId: queue.userId });
    expect(bookRows()).toEqual([expect.objectContaining({ playable: true })]);

    const prewarm = engine.prewarmCarStart({ ...queue, tracks: [{ url: 'https://books.test/media/editions/edition-old/tracks/0', title: 'Chapter 1' }] }, 0, () => true);
    await vi.advanceTimersByTimeAsync(0);
    const signalFor = (url: string) => mocks.fetch.mock.calls.find(([input]) => String(input).endsWith(url))?.[1]?.signal;
    const oldConsent = signalFor('/api/cal/spoken/status');
    const oldTicket = signalFor('/api/media/ticket');
    expect(oldConsent?.aborted).toBe(false);
    expect(oldTicket?.aborted).toBe(false);

    let finishCover!: () => void;
    mocks.setWidgetSnapshot.mockImplementationOnce(async (json) => {
      await new Promise<void>((resolve) => { finishCover = resolve; });
      mocks.widgetJson = json;
    });
    snapshot('new-reader');
    expect(engine.drivenByCar()).toBe(false);
    expect(engine.livePlace()).toBeNull();
    expect(await engine.keptPlace()).toBeNull();
    expect(bookRows()).toEqual([]);
    expect(player.remove).toHaveBeenCalledOnce();
    expect(oldConsent?.aborted).toBe(true);
    expect(oldTicket?.aborted).toBe(true);
    await prewarm;
    expect(mocks.removeFile.mock.calls.map(([file]) => file)).toEqual(expect.arrayContaining([
      'file:///private/bookclub-kept-queues.json', 'file:///private/bookclub-kept-place.json',
    ]));

    finishCover();
    await vi.advanceTimersByTimeAsync(0);
    expect(bookRows()).toEqual([expect.objectContaining({ playable: false })]);
    expect(mocks.fetch.mock.calls.filter(([input]) => String(input).endsWith('/api/cal/spoken/status'))).toHaveLength(2);
  });

  it('restores the saved queue, bookmark and publication on a same-account cold restart', async () => {
    const file = savedQueueFile('current-reader');
    const snapshot = { generatedAt: 1_000, current: SHARED_BOOK, others: [] };
    mocks.widgetJson = JSON.stringify({ ...snapshot, userId: 'current-reader' });
    mocks.setWidgetSnapshot.mockImplementation(async (json) => { mocks.widgetJson = json; });
    const { extras } = await import('./appAudio');
    await vi.advanceTimersByTimeAsync(0);
    const model = () => JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
    expect(model().books).toEqual([expect.objectContaining({ playable: true })]);
    expect(model().chapters?.rows[0]).toMatchObject({ id: 'bookmark:shared-book', title: 'Bookmark', detail: 'Chapter 1' });

    const refreshed = { ...snapshot, generatedAt: 2_000 };
    extras.handle(JSON.stringify({ type: 'widgets', signedIn: true, userId: 'current-reader', snapshot: refreshed }));
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.widgetJson).toBe(JSON.stringify({ ...refreshed, userId: 'current-reader' }));
    expect(model().continue).toMatchObject({ coverBookId: 'shared-book' });
    expect(model().chapters?.rows[0]?.id).toBe('bookmark:shared-book');
    expect(file.contents()).toBe(file.original);
    expect(mocks.removeFile).not.toHaveBeenCalledWith(QUEUE_FILE, { idempotent: true });
  });

  it('hides and removes a previous account’s saved queue and bookmark on a cold launch', async () => {
    const book = SHARED_BOOK;
    const file = savedQueueFile('old-reader');
    mocks.widgetJson = JSON.stringify({ userId: 'new-reader', generatedAt: 1_000, current: book, others: [] });
    mocks.setWidgetSnapshot.mockImplementation(async (json) => { mocks.widgetJson = json; });

    const { engine, extras } = await import('./appAudio');
    await vi.advanceTimersByTimeAsync(0);
    const model = () => JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
    expect(model().books).toEqual([expect.objectContaining({ playable: false })]);
    expect(model().continue).toBeNull();
    expect(model().chapters).toBeNull();
    mocks.carCommand!({ id: 'bookmark:shared-book' });
    await vi.advanceTimersByTimeAsync(0);
    expect(mocks.createPlayer).not.toHaveBeenCalled();

    extras.handle(JSON.stringify({ type: 'widgets', signedIn: true, userId: 'new-reader',
      snapshot: { generatedAt: 1_500, current: book, others: [] } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(file.contents()).toBeNull();
    expect(mocks.removeFile).toHaveBeenCalledWith(QUEUE_FILE, { idempotent: true });

    engine.handle(JSON.stringify({ type: 'queue', queue: {
      bookId: book.bookId, editionId: 'edition-new', userId: 'new-reader', advance: true,
      tracks: [{ url: 'https://books.test/new-audio.m4a', title: 'Chapter 1' }],
    } }));
    expect(model().books).toEqual([expect.objectContaining({ playable: true })]);
    expect(model().continue).toMatchObject({ coverBookId: 'shared-book' });
    expect(model().chapters?.rows.map(({ title }) => title)).toEqual(['Chapter 1']);

    // Another account switch clears the new queue before its publication is ready.
    let publish!: () => void;
    mocks.setWidgetSnapshot.mockImplementation(async (json) => {
      await new Promise<void>((resolve) => { publish = resolve; });
      mocks.widgetJson = json;
    });
    extras.handle(JSON.stringify({ type: 'widgets', signedIn: true, userId: 'third-reader',
      snapshot: { generatedAt: 2_000, current: book, others: [] } }));
    expect(model().books).toEqual([]);
    expect(mocks.widgetJson).toBeNull();
    publish();
    await vi.advanceTimersByTimeAsync(0);
    expect(model().books).toEqual([expect.objectContaining({ playable: false })]);
  });

  it('removes a previous account’s queue when a locked file becomes readable after identification', async () => {
    const file = savedQueueFile('old-reader');
    vi.mocked(FileSystem.readAsStringAsync).mockRejectedValueOnce(new Error('file is protected'));
    mocks.widgetJson = JSON.stringify({ userId: 'new-reader', generatedAt: 1_000, current: SHARED_BOOK, others: [] });
    mocks.setWidgetSnapshot.mockImplementation(async (json) => { mocks.widgetJson = json; });
    mocks.fetch.mockResolvedValue(Response.json({ enabled: false }));
    const { extras } = await import('./appAudio');
    await vi.advanceTimersByTimeAsync(0);
    expect(vi.mocked(FileSystem.readAsStringAsync)).toHaveBeenCalledWith(QUEUE_FILE);

    extras.handle(JSON.stringify({ type: 'widgets', signedIn: true, userId: 'new-reader',
      snapshot: { generatedAt: 2_000, current: SHARED_BOOK, others: [] } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(file.contents()).toBe(file.original);

    mocks.carCommand!({ id: 'connected' });
    await vi.advanceTimersByTimeAsync(0);
    const model = JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
    expect(model.books).toEqual([expect.objectContaining({ playable: false })]);
    expect(model.chapters).toBeNull();
    expect(file.contents()).toBeNull();
    expect(mocks.removeFile).toHaveBeenCalledWith(QUEUE_FILE, { idempotent: true });
  });

  it.each([
    { previous: undefined, fromCar: false },
    { previous: 'old-reader', fromCar: false },
    { previous: 'old-reader', fromCar: true },
  ])('clears the previous publication and gates playback on first identified report ($previous, car-owned: $fromCar)', async ({ previous, fromCar }) => {
    const book = {
      bookId: 'shared-book', clubId: 'shared-club', clubName: 'Book Club', title: 'Shared book', author: 'Author',
      coverUrl: 'https://books.test/cover', t: 0.12, percent: 12, label: 'Chapter 1',
      format: 'audio', finished: false, at: 1_000, stop: null,
    };
    const file = savedQueueFile('current-reader');
    mocks.widgetJson = JSON.stringify({ userId: previous, generatedAt: 1_000, current: book, others: [] });
    mocks.fetch.mockResolvedValue(new Response(null, { status: 204 }));
    const player = audioPlayer();
    mocks.createPlayer.mockReturnValue(player);
    const { engine, extras } = await import('./appAudio');
    const url = 'https://books.test/saved-audio.m4a';
    const queue = { bookId: book.bookId, editionId: 'edition-saved', userId: 'current-reader',
      advance: true, tracks: [{ url, title: 'Chapter 1' }] };
    const started = fromCar ? engine.playFromCar({ ...queue, userId: 'old-reader' }, { title: 'Chapter 1' }, 0, 0) : null;
    if (!fromCar) {
      engine.handle(JSON.stringify({ type: 'queue', queue }));
      engine.handle(JSON.stringify({ type: 'load', url }));
    }
    await vi.advanceTimersByTimeAsync(0);
    player.addListener.mock.calls[0]![1]({ isLoaded: true, playing: true, currentTime: 12, duration: 60, playbackRate: 1 } as AudioStatus);
    if (started) await expect(started).resolves.toBe(true);
    expect(engine.livePlace()).toMatchObject({ userId: fromCar ? 'old-reader' : 'current-reader' });

    let publish!: () => void;
    mocks.setWidgetSnapshot.mockImplementation(async (json) => {
      await new Promise<void>((resolve) => { publish = resolve; });
      mocks.widgetJson = json;
    });
    extras.handle(JSON.stringify({ type: 'widgets', signedIn: true, userId: 'current-reader',
      snapshot: { generatedAt: 2_000, current: book, others: [] } }));
    const model = () => JSON.parse(mocks.setCarPlayModel.mock.calls.at(-1)![0]) as CarPlayModel;
    expect(model().books).toEqual([]);
    expect(mocks.widgetJson).toBeNull();
    expect(player.remove).toHaveBeenCalledTimes(fromCar ? 1 : 0);
    if (fromCar) expect(engine.livePlace()).toBeNull();
    else expect(engine.livePlace()).toMatchObject({ userId: 'current-reader', playing: true });

    publish();
    await vi.advanceTimersByTimeAsync(0);
    expect(model().books).toEqual([expect.objectContaining({ playable: true })]);
    expect(model().chapters?.rows[0]?.id).toBe('bookmark:shared-book');
    expect(mocks.removeFile).not.toHaveBeenCalledWith(QUEUE_FILE, { idempotent: true });
    expect(JSON.parse(file.contents() ?? 'null')).toMatchObject([{
      userId: 'current-reader', bookmark: { trackUrl: url, ms: 12_000 },
    }]);
  });
});
