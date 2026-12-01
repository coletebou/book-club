import { LIMITS, SIRI_CAL_QUESTION_MAX } from '@bookclub/shared';
import { type SiriAction } from '../../modules/book-club-native';
import { type LiveAudioPlace, type NativeAudioEngine } from '../audio/NativeAudioEngine';
import { CarCalError, carResponseCode, requestSiriCal } from './CarCal';
import { nearbySavedAudioLocator, readSavedAudioProgress } from './savedAudioPlace';

interface SiriBrokerDeps {
  readonly engine: Pick<NativeAudioEngine, 'livePlace' | 'flushPlace' | 'listeningPlaceRevision'>;
  readonly serverUrl: string;
  readonly fetch: typeof fetch;
  readonly signedOut: () => boolean;
  readonly finish: (id: string, dialog: string) => Promise<void>;
}

/** An in-process bridge to the current player and session. No credentials or place are persisted for Siri (D348). */
export class SiriBroker {
  private active: { id: string; abort: AbortController } | null = null;

  constructor(private readonly deps: SiriBrokerDeps) {}

  cancel(): void {
    this.active?.abort.abort();
    this.active = null;
  }

  async handle(event: SiriAction): Promise<void> {
    if (event.action === 'cancel') {
      if (this.active?.id === event.id) this.cancel();
      return;
    }
    if (this.active) return;
    const turn = { id: event.id, abort: new AbortController() };
    this.active = turn;
    const { signal } = turn.abort;
    try {
      const dialog = await this.perform(event.action, event.text?.trim() ?? '', event.id, signal);
      if (!signal.aborted) {
        this.active = null;
        await this.deps.finish(event.id, dialog);
      }
    } finally {
      if (this.active === turn) this.active = null;
    }
  }

  private samePlayback(here: LiveAudioPlace, revision: number): boolean {
    const current = this.deps.engine.livePlace();
    return !this.deps.signedOut() && this.deps.engine.listeningPlaceRevision() === revision
      && current?.userId === here.userId && current.bookId === here.bookId
      && current.editionId === here.editionId && current.trackUrl === here.trackUrl
      && current.locator.track === here.locator.track;
  }

  private async perform(action: 'cal' | 'note', text: string, id: string, signal: AbortSignal): Promise<string> {
    if (this.deps.signedOut()) return 'Sign-in required';
    const here = this.deps.engine.livePlace();
    if (!here) return 'No confirmed listening place';
    if (!here.userId) return 'Sign-in required';
    const revision = this.deps.engine.listeningPlaceRevision();
    const cal = action === 'cal';
    if (!text || text.length > (cal ? SIRI_CAL_QUESTION_MAX : LIMITS.commentText)) {
      return cal ? 'Ask a shorter question' : 'Dictate a shorter note';
    }
    const bookUrl = `${this.deps.serverUrl.replace(/\/$/, '')}/api/books/${encodeURIComponent(here.bookId)}`;
    const url = `${bookUrl}/comments/private`;
    const request = { credentials: 'include' as const, signal, headers: { 'x-bookclub-user': here.userId } };
    try {
      if (!cal) {
        const capability = await this.deps.fetch(url, request);
        if (capability.status === 401 || capability.status === 409) return 'Sign-in required';
        if (!capability.ok || (await capability.json() as { visibility?: unknown } | null)?.visibility !== 'private') {
          return 'Private notes are unavailable';
        }
      }
      if (signal.aborted) return '';
      if (!this.samePlayback(here, revision)) return 'Listening place has changed';
      if (!await this.deps.engine.flushPlace(here, signal)) return 'Listening place has not synced';
      if (signal.aborted) return '';
      if (!this.samePlayback(here, revision)) return 'Listening place has changed';
      if (cal) {
        const { answer } = await requestSiriCal(this.deps.serverUrl, this.deps.fetch, here, text, signal);
        return this.samePlayback(here, revision) ? answer : 'Listening place has changed';
      }
      const submit = (locator: LiveAudioPlace['locator']) => this.deps.fetch(url, {
        ...request, method: 'POST', headers: { ...request.headers, 'content-type': 'application/json' },
        body: JSON.stringify({ editionId: here.editionId, locator, text, visibility: 'private', clientId: id }),
      });
      let result = await submit(here.locator);
      let code = await carResponseCode(result);
      if (code === 'place_unavailable' && !signal.aborted && this.samePlayback(here, revision)) {
        const progress = await readSavedAudioProgress(this.deps.fetch, bookUrl, request);
        const locator = nearbySavedAudioLocator(here, progress);
        if (locator && !signal.aborted && this.samePlayback(here, revision)) {
          result = await submit(locator);
          code = await carResponseCode(result);
        }
      }
      if (result.status === 401) return 'Sign-in required';
      if (result.status === 404) return 'Private notes are unavailable';
      if (result.status === 409) {
        return code === 'session_changed' ? 'Sign-in required' : 'Listening place has changed';
      }
      return result.ok ? 'Private note saved' : 'Could not save your note';
    } catch (error) {
      if (error instanceof CarCalError) return error.message;
      return cal ? 'Cal could not answer' : 'Could not save your note';
    }
  }
}
