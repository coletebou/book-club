import { type AudioMetadata } from 'expo-audio';
import { type AudioPlace, type KeptPlace } from '../audio/BackgroundProgress';
import { type LiveAudioPlace, type Queue } from '../audio/NativeAudioEngine';
import { readWidgetSnapshot, type StoredWidgetSnapshot } from '../widgets/widgetSnapshot';
import { type BookmarkTarget, type KeptQueues } from './keptQueues';
import { type CarAction, type CarCommand, type CarControls, type CarNav, type CarNowPlaying, type CarPlayModel, type CarVoice, type KeptQueue, NOT_READY, bookmarkPlace, carPlayModel, chapterAtPlace, parseCarCommand } from './model';

/**
 * CarPlay's side of the app (D221), in JavaScript: what the car lists (`model.ts`), and what a tap
 * plays. The native side (`CarPlayController.swift`) draws the model it is given and sends back the
 * id of each row tapped; the one player is still NativeAudioEngine, so the lock screen, the Live
 * Activity, the place saved while no page is open (D182, D196) and the streaming tickets (D219) are
 * the same in the car as on the phone.
 */

/** Your own place in a book as the server has it (`GET /api/books/:id/progress`'s `mine`). */
export interface ServerPlace {
  readonly editionId: string | null;
  readonly locator: { readonly kind: string; readonly track?: number; readonly ms?: number } | null;
  readonly at: number;
}

/**
 * Where a book starts in the car: the newest of the place kept on this device and the server's, in
 * this audiobook (its edition) only. A book never started (`server` null) starts at its beginning;
 * a place in another format or edition, or none known while offline (`server` undefined), is not
 * guessed at: the car shows the book's chapters instead.
 */
export function startingPlace(queue: KeptQueue, kept: KeptPlace | null, server: ServerPlace | null | undefined): AudioPlace | 'unknown' {
  const candidates: { place: AudioPlace; at: number }[] = [];
  // The place kept on the device only when it is this person's (the page's own rule, D196).
  if (keptIsTheirs(kept, queue)) candidates.push({ place: kept.locator, at: kept.at });
  const loc = server?.locator;
  if (server && server.editionId === queue.editionId && loc?.kind === 'audio' && typeof loc.track === 'number' && typeof loc.ms === 'number') {
    candidates.push({ place: { kind: 'audio', track: loc.track, ms: loc.ms }, at: server.at });
  }
  const newest = candidates.filter((c) => c.place.track >= 0 && c.place.track < queue.tracks.length).sort((a, b) => b.at - a.at)[0];
  if (newest) return newest.place;
  if (server === null) return { kind: 'audio', track: 0, ms: 0 };
  return 'unknown';
}

/** The place kept on the device is in this audiobook and is the same person's as the queue. */
function keptIsTheirs(kept: KeptPlace | null, queue: KeptQueue): kept is KeptPlace {
  return !!kept && kept.bookId === queue.bookId && kept.editionId === queue.editionId && kept.userId !== null && kept.userId === queue.userId;
}

export interface CarPlayNative {
  setCarPlayModel(json: string): void;
  widgetSnapshot(): string | null;
  supportsCarPlayMenus?(): boolean;
}

export interface CarPlayEngine {
  playFromCar(queue: Queue, metadata: AudioMetadata, track: number, ms: number): Promise<boolean>;
  carBookPlace(queue: KeptQueue): LiveAudioPlace | null;
  cancelCarStartForOtherBook(bookId: string): void;
  carDisconnected(): void;
  keptPlace(): Promise<KeptPlace | null>;
  prewarmCarStart?(queue: Pick<Queue, 'editionId' | 'tracks' | 'userId'>, track: number, current: () => boolean): Promise<void>;
}

export interface CarPlayDriverDeps {
  readonly native: CarPlayNative;
  readonly engine: CarPlayEngine;
  readonly queues: KeptQueues;
  /** The server's `mine` for a book: null when never started, undefined when it could not be asked. */
  readonly serverPlace: (bookId: string) => Promise<ServerPlace | null | undefined>;
  /** One of Now Playing's buttons, or a sheet's choice, tapped (D232): the id the model gave it. */
  readonly onControl?: (id: string, car: CarPlayDriver) => void | Promise<void>;
  /** The voice screen (D232): shown, ended by its bar button, gone by the car's own doing, or not on this iOS. */
  readonly onVoice?: (event: 'shown' | 'cancel' | 'closed' | 'unavailable', car: CarPlayDriver) => void;
  /** A sheet was asked for where there is none (D232, before iOS 17): nothing was shown. */
  readonly onSheet?: (event: 'unavailable', car: CarPlayDriver) => void;
}

/**
 * Now Playing as a build shows it until told otherwise (D232): no buttons of the app's own, and
 * CarPlay's Up Next button opening the book's chapters.
 */
export const DEFAULT_CAR_CONTROLS: CarControls = { buttons: [], upNext: 'Chapters' };
const MESSAGE_MS = 3_000;
const MENU_MORE = 'menu-more';
const CANCEL: CarAction = { id: 'cancel', title: 'Cancel' };

interface ChoiceMenu {
  readonly title: string;
  readonly actions: readonly CarAction[];
  readonly list: boolean;
  readonly fallback?: string;
  offset: number;
}

/** A step of the car's navigation without its `seq`, which the driver numbers. */
type Step = CarNav extends infer N ? (N extends CarNav ? Omit<N, 'seq'> : never) : never;

export class CarPlayDriver {
  private nowPlaying: CarNowPlaying | null = null;
  private chaptersOf: string | null = null;
  private nav: CarPlayModel['nav'] = null;
  private modal: Step | null = null;
  private controls: CarControls | null = DEFAULT_CAR_CONTROLS;
  private messageTimer: ReturnType<typeof setTimeout> | null = null;
  private choiceMenu: ChoiceMenu | null = null;
  private playbackRate = 1;
  private signedOut = false;
  private seq = 0;
  private sent = '';
  private screenUpdateFailed = false;
  /** The newest tap wins: one answered after a later one has nothing more to do. */
  private tap = 0;

  constructor(private readonly deps: CarPlayDriverDeps) {}

  /** The widgets' snapshot, as the App Group has it: the books, and whose they are. */
  private snapshot(): StoredWidgetSnapshot | null {
    return this.signedOut ? null : readWidgetSnapshot(this.deps.native);
  }

  setSignedOut(signedOut: boolean): void {
    if (this.signedOut === signedOut) return;
    this.signedOut = signedOut;
    if (signedOut) {
      this.tap++;
      this.nowPlaying = null;
      this.chaptersOf = null;
      this.dismiss();
    } else {
      this.refresh();
    }
  }

  model(): CarPlayModel {
    const controls = this.controls && {
      ...this.controls,
      buttons: this.controls.buttons.map((button) => 'system' in button
        ? { ...button, text: `${Number(this.playbackRate.toFixed(2))}×` }
        : button),
    };
    return carPlayModel({ snapshot: this.snapshot(), queues: this.deps.queues.all(), nowPlaying: this.nowPlaying, chaptersOf: this.chaptersOf, nav: this.nav, controls });
  }

  /** Hands native the model, when it changed. Called on every change of anything it shows. */
  refresh(): void {
    const json = JSON.stringify(this.model());
    if (json === this.sent) return;
    try {
      this.deps.native.setCarPlayModel(json);
    } catch {
      if (!this.screenUpdateFailed) console.warn('CarPlay screen update failed');
      this.screenUpdateFailed = true;
      return; // A later refresh can retry. The phone player keeps running.
    }
    this.screenUpdateFailed = false;
    this.sent = json;
  }

  /** What the engine plays now. Refresh the list only when a row or its playing state changes. */
  setNowPlaying(np: { readonly bookId: string; readonly track: number; readonly playing: boolean; readonly position?: number } | null): void {
    const previous = this.nowPlaying;
    const next = np ? { bookId: np.bookId, track: np.track, playing: np.playing, positionMs: (np.position ?? 0) * 1000 } : null;
    this.nowPlaying = next;
    if (next === previous) return;
    if (next && previous && next.bookId === previous.bookId && next.track === previous.track && next.playing === previous.playing) {
      const queue = this.deps.queues.get(next.bookId);
      if (!queue || chapterAtPlace(queue, next.track, next.positionMs)?.ms
        === chapterAtPlace(queue, previous.track, previous.positionMs ?? 0)?.ms) return;
    }
    if (next && next.bookId !== previous?.bookId) this.chaptersOf = next.bookId;
    this.refresh();
  }

  private go(to: 'nowPlaying' | 'chapters' | 'message', message?: string): void {
    this.step(to === 'message' ? { to, ...(message ? { message } : {}) } : { to });
  }

  private step(nav: Step, transient = nav.to === 'message'): void {
    // Now Playing and Chapters navigate under a presented modal (D232).
    if (nav.to !== 'nowPlaying' && nav.to !== 'chapters') {
      this.modal = nav;
      if (this.messageTimer !== null) clearTimeout(this.messageTimer);
      this.messageTimer = null;
    }
    if (nav.to !== 'menu' && nav.to !== 'sheet') this.choiceMenu = null;
    this.nav = { seq: ++this.seq, ...nav } as CarNav;
    if (transient) {
      const timer = setTimeout(() => {
        if (this.messageTimer === timer) this.dismiss();
      }, MESSAGE_MS);
      this.messageTimer = timer;
    }
    this.refresh();
  }

  /** Now Playing's buttons (D232): at most five are drawn; null for CarPlay's plain Now Playing. */
  setControls(controls: CarControls | null): void {
    this.controls = controls;
    this.refresh();
  }

  /** Selected narration speed arrives even when there is no player or status yet (D351). */
  setPlaybackRate(rate: number): void {
    if (rate === this.playbackRate) return;
    this.playbackRate = rate;
    this.refresh();
  }

  /** A short confirmation or error over Now Playing. */
  message(text: string): void {
    this.go('message', text);
  }

  async saveBookmark(place: BookmarkTarget): Promise<void> {
    if (!place.userId) { this.message('Sign-in required'); return; }
    const tap = this.tap;
    const nav = this.nav;
    await this.deps.queues.ready;
    if (this.tap !== tap) return;
    if (!this.model().books.some((book) => book.coverBookId === place.bookId && book.playable)) {
      if (this.nav === nav) this.message(NOT_READY);
      return;
    }
    const saved = await this.deps.queues.saveBookmark(place).catch(() => false);
    if (this.tap === tap && this.nav === nav && this.deps.queues.get(place.bookId)?.userId === place.userId) {
      this.message(saved ? 'Bookmark saved' : 'Could not save bookmark');
    }
  }

  supportsMenus(sheets: boolean): boolean {
    return sheets || this.deps.native.supportsCarPlayMenus?.() === true;
  }

  /** Build 12 pushes a list. Legacy action sheets have three visible slots including Cancel (D352). */
  menu(title: string, actions: readonly CarAction[], fallback?: string): void {
    if (actions.length === 0) return;
    this.choiceMenu = { title, actions, fallback, list: this.deps.native.supportsCarPlayMenus?.() === true, offset: 0 };
    this.showMenuPage(this.choiceMenu);
  }

  private showMenuPage(menu: ChoiceMenu): void {
    if (menu.list) {
      this.step({ to: 'menu', message: menu.title, actions: menu.actions });
      return;
    }
    const remaining = menu.actions.length - menu.offset;
    const actions = remaining > 2
      ? [menu.actions[menu.offset]!, { id: MENU_MORE, title: 'More' }, CANCEL]
      : [...menu.actions.slice(menu.offset), CANCEL];
    this.step({ to: 'sheet', message: menu.title, actions });
  }

  /** The voice screen (D232): shown, or moved to another of its states while it is up. */
  voice(voice: CarVoice): void {
    this.step({ to: 'voice', voice: { ...voice, cancel: voice.cancel ?? 'Cancel' } });
  }

  /** Show a final Cal status without requiring an OK tap. */
  voiceMessage(title: string): void {
    this.step({ to: 'voice', voice: { state: 'final', states: [{ id: 'final', title, symbol: 'exclamationmark.triangle' }], cancel: 'Done' } }, true);
  }

  /** Takes down the sheet, message or voice screen that is up, if one is. */
  dismiss(): void {
    this.step({ to: 'dismiss' });
  }

  dismissMenuFor(actionId: string): void {
    if (this.choiceMenu?.actions.some((action) => action.id === actionId)) this.dismiss();
  }

  /** An unanswered tap belongs to the connection and account that made it. */
  cancelPending(): void {
    this.tap++;
  }

  /** A row tapped in the car (its id). */
  async command(id: unknown): Promise<void> {
    // The car went away (CarPlayController.swift's disconnect): the page may have the player back.
    if (id === 'disconnected') {
      // A tap still being answered (its place being asked of the server) must not start playing now.
      this.cancelPending();
      if (this.choiceMenu || this.messageTimer !== null) this.dismiss();
      this.deps.engine.carDisconnected();
      return;
    }
    if (id === 'connected') {
      await this.deps.queues.reload();
      this.refresh();
      return;
    }
    const cmd = parseCarCommand(id);
    if (!cmd) return;
    // Now Playing's buttons and the voice screen (D232) are whoever gave them to the model's to answer.
    if (cmd.kind === 'control') {
      if (cmd.id === MENU_MORE) {
        const menu = this.choiceMenu;
        if (menu && !menu.list && menu.actions.length - menu.offset > 2) {
          menu.offset++;
          this.showMenuPage(menu);
        }
        return;
      }
      this.choiceMenu = null;
      if (cmd.id === CANCEL.id) return;
      return this.deps.onControl?.(cmd.id, this);
    }
    if (cmd.kind === 'voice') {
      // CarPlay presents asynchronously. Close a voice screen that finished appearing
      // after the dismissal, as long as no other navigation has replaced it.
      if (cmd.event === 'shown' && this.modal?.to === 'dismiss') {
        this.dismiss();
      } else if (cmd.event === 'unavailable' && this.modal?.to === 'voice') {
        const { state, states } = this.modal.voice;
        const title = state === 'final' ? states[0]?.title : undefined;
        if (title) this.message(title);
        else this.dismiss();
      }
      return this.deps.onVoice?.(cmd.event, this);
    }
    if (cmd.kind === 'sheet') {
      const menu = this.choiceMenu;
      if (menu?.list) return;
      const fallback = menu?.fallback;
      this.choiceMenu = null;
      if (fallback) return this.deps.onControl?.(fallback, this);
      return this.deps.onSheet?.(cmd.event, this);
    }
    if (cmd.kind === 'menu') {
      if (!this.choiceMenu?.list || this.nav?.seq !== cmd.seq) return;
      this.choiceMenu = null;
      if (cmd.event === 'unavailable') this.message('Menu unavailable');
      return;
    }
    const tap = ++this.tap;
    await this.deps.queues.ready;
    if (tap !== this.tap) return;
    const model = this.model();
    const bookId = bookOf(cmd, model);
    const queue = bookId ? this.deps.queues.get(bookId) : undefined;
    // Only books the model lists: of the person signed in now (their snapshot), kept on this phone.
    if (!bookId || !queue || !model.books.some((b) => b.coverBookId === bookId && b.playable)) {
      this.go('message', NOT_READY);
      return;
    }
    if (cmd.kind === 'chapter') {
      if (cmd.track < 0 || cmd.track >= queue.tracks.length) return;
      const shown = queue.chapters?.length
        ? queue.chapters.some((chapter) => chapter.track === cmd.track && chapter.ms === cmd.ms)
        : cmd.ms === undefined;
      if (!shown) return;
      const here = this.deps.engine.carBookPlace(queue);
      const kept = here ? null : await this.deps.engine.keptPlace();
      if (tap !== this.tap) return;
      // The chapter you are in goes on from your place in it; any other starts at its beginning.
      const place = here?.locator ?? (keptIsTheirs(kept, queue) ? kept.locator : null);
      const sameChapter = place !== null && place.track === cmd.track
        && (cmd.ms === undefined || chapterAtPlace(queue, cmd.track, place.ms)?.ms === cmd.ms);
      if (here?.playing && sameChapter) {
        this.chaptersOf = queue.bookId;
        this.go('nowPlaying');
        return;
      }
      return this.play(queue, cmd.track, sameChapter ? place.ms : cmd.ms ?? 0, tap);
    }
    if (cmd.kind === 'bookmark') {
      const place = bookmarkPlace(queue);
      if (place && tap === this.tap) await this.play(queue, place.track, place.ms, tap);
      return;
    }
    if (this.deps.engine.carBookPlace(queue)?.playing) {
      this.chaptersOf = queue.bookId;
      this.go('nowPlaying');
      return;
    }
    // Keep a superseded source quiet while the new place is loading (D241).
    this.deps.engine.cancelCarStartForOtherBook(queue.bookId);
    const keptPlace = this.deps.engine.keptPlace();
    const serverPlace = this.deps.serverPlace(queue.bookId).catch(() => undefined);
    const current = () => tap === this.tap;
    void keptPlace.then((kept) => {
      if (current()) return this.deps.engine.prewarmCarStart?.(queue, keptIsTheirs(kept, queue) ? kept.locator.track : 0, current);
    }).catch(() => undefined);
    const [kept, server] = await Promise.all([keptPlace, serverPlace]);
    if (tap !== this.tap) return;
    const place = startingPlace(queue, kept, server);
    if (place === 'unknown') {
      this.chaptersOf = queue.bookId;
      this.go('chapters');
      return;
    }
    await this.play(queue, place.track, place.ms, tap);
  }

  private async play(queue: KeptQueue, track: number, ms: number, tap: number): Promise<void> {
    this.chaptersOf = queue.bookId;
    const started = await this.deps.engine.playFromCar(
      // The car's queue always goes on to the next track, independently of a party on the phone.
      { bookId: queue.bookId, editionId: queue.editionId, userId: queue.userId, advance: true, tracks: queue.tracks,
        ...(queue.chapters && { chapters: queue.chapters }) },
      { title: queue.tracks[track]?.title ?? queue.title, artist: queue.author, albumTitle: queue.title, artworkUrl: queue.artworkUrl ?? undefined },
      track,
      ms,
    ).catch(() => false);
    if (tap !== this.tap) return;
    if (started) this.go('nowPlaying');
    else this.message('Playback could not start');
  }
}

function bookOf(cmd: Exclude<CarCommand, { kind: 'control' | 'voice' | 'sheet' | 'menu' }>, model: CarPlayModel): string | null {
  if (cmd.kind === 'continue') return model.continue?.coverBookId ?? null;
  return cmd.bookId;
}
