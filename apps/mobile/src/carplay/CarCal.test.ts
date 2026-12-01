import { type CarCalReply } from '@bookclub/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { type NativeAudioEngine } from '../audio/NativeAudioEngine';
import { CarCal, requestCarCal, requestCarCalAvailability } from './CarCal';
import { CarPlayDriver } from './CarPlayDriver';
import { KeptQueues } from './keptQueues';

const here = { bookId: 'book01', editionId: 'edition01', userId: 'reader-a', trackUrl: 'https://books.test/media/editions/edition01/tracks/1', locator: { kind: 'audio', track: 1, ms: 42_500 }, playing: true } as const;
const reply: CarCalReply = { answer: 'A private answer about the book.', mimeType: 'audio/mpeg', audioBase64: 'AQID' };

function setup(list = true, siriAvailable = true) {
  const effects: string[] = [];
  const engine = {
    playFromCar: vi.fn().mockResolvedValue(true), carBookPlace: vi.fn(() => null), cancelCarStartForOtherBook: vi.fn(), carDisconnected: vi.fn(), keptPlace: vi.fn(async () => null),
    livePlace: vi.fn(() => here),
    flushPlace: vi.fn<NativeAudioEngine['flushPlace']>().mockResolvedValue(true),
    withCarSpeech: vi.fn<NativeAudioEngine['withCarSpeech']>(async (_here, _turn, work) => {
      effects.push('pause');
      try { await work(async (uri) => { effects.push(uri); }); }
      finally { effects.push('resume'); }
    }),
  };
  const request = vi.fn<ConstructorParameters<typeof CarCal>[0]['request']>().mockResolvedValue(reply);
  const playAudio = vi.fn<ConstructorParameters<typeof CarCal>[0]['playAudio']>((audio, play) => play(audio.audioBase64 === 'AQID' ? 'answer' : 'waiting cue'));
  const cal = new CarCal({ engine, request, playAudio, siriAvailable });
  const driven = new CarPlayDriver({
    native: { setCarPlayModel: vi.fn(), widgetSnapshot: () => null, ...(list && { supportsCarPlayMenus: () => true }) }, engine,
    queues: new KeptQueues({ read: async () => null, write: async () => {}, remove: async () => {} }),
    serverPlace: async () => null,
    onControl: (id, car) => {
      if (id === 'cal') return cal.open(car, true);
      if (id === 'cal:anything') return cal.explainSiri(car);
      return cal.ask(car, 'recap');
    },
    onVoice: (event, car) => cal.voice(event, car),
  });
  return { effects, engine, cal, driven, request, playAudio };
}

afterEach(() => vi.useRealTimers());

describe('tap a car question and hear the answer', () => {
  it('offers prepared questions, awaits the current place and keeps the answer off the display', async () => {
    const { driven, engine, request, effects } = setup();
    let flush!: (saved: boolean) => void;
    engine.flushPlace.mockReturnValue(new Promise((resolve) => { flush = resolve; }));
    await driven.command('control:cal');
    const nav = driven.model().nav;
    expect(nav?.to === 'menu' && nav.actions.map((action) => action.title)).toEqual([
      'Ask anything', 'Recap the last ten minutes', 'Who is in this scene?', 'What did the club say here?',
    ]);
    const answer = driven.command('control:cal:recap');
    await driven.command('voice:shown');
    expect(effects).toEqual(['pause']);
    expect(engine.flushPlace).toHaveBeenCalledWith(here, expect.any(AbortSignal));
    expect(request).not.toHaveBeenCalled();
    flush(true);
    await answer;
    expect(request).toHaveBeenCalledWith(here, 'recap', expect.any(AbortSignal), expect.any(Function));
    expect(effects).toEqual(['pause', 'answer', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'dismiss' });
    expect(JSON.stringify(driven.model())).not.toContain(reply.answer);
    expect(JSON.stringify(driven.model())).not.toMatch(/phone/i);
  });

  it('points Ask anything at Siri while leaving the player and Cal request alone', async () => {
    const { driven, engine, request } = setup();
    await driven.command('control:cal');
    await driven.command('control:cal:anything');
    expect(driven.model().nav).toMatchObject({ to: 'message', message: 'Say “Ask Cal in Book Club”' });
    expect(engine.withCarSpeech).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it('keeps Ask anything and the three presets reachable on a legacy three-action sheet', async () => {
    const { driven, request } = setup(false);
    await driven.command('control:cal');
    for (const choices of [
      ['cal:anything', 'menu-more', 'cancel'],
      ['cal:recap', 'menu-more', 'cancel'],
      ['cal:scene', 'cal:club', 'cancel'],
    ]) {
      const nav = driven.model().nav;
      expect(nav?.to === 'sheet' && nav.actions.map(({ id }) => id)).toEqual(choices);
      expect(nav?.to === 'sheet' && nav.actions.at(-1)).toEqual({ id: 'cancel', title: 'Cancel' });
      if (choices.includes('menu-more')) await driven.command('control:menu-more');
    }
    await driven.command('control:cancel');
    expect(request).not.toHaveBeenCalled();
  });

  it('only offers the Siri instruction in builds with the Siri bridge', async () => {
    const { driven } = setup(false, false);
    await driven.command('control:cal');
    expect(driven.model().nav).toMatchObject({ to: 'sheet', actions: [
      { id: 'cal:recap' }, { id: 'menu-more' }, { id: 'cancel' },
    ] });
  });

  it('returns to the book without asking when progress cannot be confirmed', async () => {
    vi.useFakeTimers();
    const { driven, engine, request, effects } = setup();
    engine.flushPlace.mockResolvedValue(false);
    await driven.command('control:cal:recap');
    expect(request).not.toHaveBeenCalled();
    expect(effects).toEqual(['pause', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { state: 'final', cancel: 'Done', states: [
      { id: 'final', title: 'Listening place has not synced' },
    ] } });
    await vi.advanceTimersByTimeAsync(2_999);
    expect(driven.model().nav?.to).toBe('voice');
    await vi.advanceTimersByTimeAsync(1);
    expect(driven.model().nav?.to).toBe('dismiss');
  });

  it.each([42_200, 41_500, 42_500, 42_800, 43_500])('retries a nearby saved place at %i ms without rewriting it', async (ms) => {
    const { driven, engine, request, effects } = setup();
    const saved = { ...here.locator, ms };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator: saved } }))
      .mockResolvedValueOnce(Response.json(reply));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([url, init]) => [url, init?.method ?? 'GET'])).toEqual([
      ['https://books.test/api/books/book01/cal/spoken', 'POST'],
      ['https://books.test/api/books/book01/progress', 'GET'],
      ['https://books.test/api/books/book01/cal/spoken', 'POST'],
    ]);
    expect(fetch.mock.calls[1]?.[1]).toMatchObject({ credentials: 'include', headers: { 'x-bookclub-user': 'reader-a' } });
    expect(JSON.parse(fetch.mock.calls[2]?.[1]?.body as string)).toMatchObject({ locator: saved, editionId: here.editionId });
    expect(effects).toEqual(['pause', 'answer', 'resume']);
  });

  it.each([43_501, 41_499])('keeps a distant saved place of %i ms untouched', async (ms) => {
    const { driven, engine, request, effects } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator: { ...here.locator, ms } } }));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, init]) => init?.method ?? 'GET')).toEqual(['POST', 'GET']);
    expect(effects).toEqual(['pause', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { states: [{ title: 'Listening place has not synced' }] } });
  });

  it('re-reads the saved place once when it moves between the lookup and the retry', async () => {
    const { driven, engine, request, effects } = setup();
    const saved = { ...here.locator, ms: 42_800 };
    const later = { ...here.locator, ms: 43_200 };
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator: saved, at: 123_456 } }))
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator: later, at: 123_457 } }))
      .mockResolvedValueOnce(Response.json(reply));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['POST', 'GET', 'POST', 'GET', 'POST']);
    expect(JSON.parse(fetch.mock.calls[2]![1]?.body as string)).toMatchObject({ locator: saved });
    expect(JSON.parse(fetch.mock.calls[4]![1]?.body as string)).toMatchObject({ locator: later });
    expect(effects).toEqual(['pause', 'answer', 'resume']);
  });

  it('re-flushes the captured place once when there is no saved progress', async () => {
    const { driven, engine, request, effects } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine: null }))
      .mockResolvedValueOnce(Response.json(reply));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledTimes(2);
    expect(engine.flushPlace).toHaveBeenLastCalledWith(here, expect.any(AbortSignal), null);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(JSON.parse(fetch.mock.calls[2]![1]?.body as string)).toMatchObject({ locator: here.locator });
    expect(effects).toEqual(['pause', 'answer', 'resume']);
  });

  it.each([
    { editionId: 'other-edition', locator: here.locator },
    { editionId: here.editionId, locator: { ...here.locator, track: 2 } },
  ])('does not re-flush over a saved place in another track or edition (%j)', async (mine) => {
    const { driven, engine, request } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ mine }));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['POST', 'GET']);
  });

  it('does not re-flush when it cannot read the saved place', async () => {
    const { driven, engine, request } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 }))
      .mockResolvedValueOnce(new Response(null, { status: 503 }));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenCalledOnce();
    expect(fetch.mock.calls.map(([, options]) => options?.method ?? 'GET')).toEqual(['POST', 'GET']);
  });

  it('does not ask again when a competing save prevents the guarded first write', async () => {
    const { driven, engine, request, effects } = setup();
    const conflict = () => Response.json({ error: { code: 'place_unavailable' } }, { status: 409 });
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(conflict())
      .mockResolvedValueOnce(Response.json({ mine: null }));
    engine.flushPlace.mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(engine.flushPlace).toHaveBeenLastCalledWith(here, expect.any(AbortSignal), null);
    expect(fetch).toHaveBeenCalledTimes(2);
    expect(effects).toEqual(['pause', 'resume']);
  });

  it('resumes and shows an error that clears when the voice template is unavailable', async () => {
    vi.useFakeTimers();
    const { driven, request, effects } = setup();
    request.mockRejectedValueOnce(new Error('Offline'));
    const answer = driven.command('control:cal:recap');
    await driven.command('voice:unavailable');
    await answer;
    expect(effects).toEqual(['pause', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'message', message: 'Cal could not answer' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(driven.model().nav?.to).toBe('dismiss');
  });

  it('still shows a quick failure when the voice template reports unavailable after the turn ends', async () => {
    vi.useFakeTimers();
    const { driven, engine, effects, request } = setup();
    engine.flushPlace.mockResolvedValueOnce(false);

    await driven.command('control:cal:recap');
    expect(request).not.toHaveBeenCalled();
    expect(effects).toEqual(['pause', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { state: 'final' } });

    await driven.command('voice:unavailable');
    expect(driven.model().nav).toMatchObject({ to: 'message', message: 'Listening place has not synced' });
    await vi.advanceTimersByTimeAsync(3_000);
    expect(driven.model().nav?.to).toBe('dismiss');
  });

  it.each([
    { code: 'place_unavailable', attempts: 5, flushes: 1, message: 'Listening place has not synced' },
    { code: 'no_passages', attempts: 1, flushes: 1, message: 'No material to answer from here yet' },
    { code: 'session_changed', attempts: 1, flushes: 1, message: 'Sign-in required' },
  ])('limits retry when the server reports $code', async ({ code, attempts, flushes, message }) => {
    const { driven, engine, request, effects } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>().mockImplementation(async (_url, init) => init?.method === 'POST'
      ? Response.json({ error: { code } }, { status: 409 })
      : Response.json({ mine: { editionId: here.editionId, locator: here.locator, at: 123_456 } }));
    request.mockImplementation((place, question, signal, reflush) => requestCarCal('https://books.test', fetch, place, question, signal, reflush));

    await driven.command('control:cal:recap');
    expect(fetch).toHaveBeenCalledTimes(attempts);
    expect(engine.flushPlace).toHaveBeenCalledTimes(flushes);
    expect(effects).toEqual(['pause', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { states: [{ title: message }] } });
  });

  it('plays one waiting cue after two seconds and answers when there is no voice template', async () => {
    vi.useFakeTimers();
    const { driven, request, playAudio, effects } = setup();
    let finish!: (reply: CarCalReply) => void;
    request.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    const answer = driven.command('control:cal:recap');
    await driven.command('voice:unavailable');
    await vi.advanceTimersByTimeAsync(1999);
    expect(playAudio).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(effects).toEqual(['pause', 'waiting cue']);
    finish(reply);
    await answer;
    expect(effects).toEqual(['pause', 'waiting cue', 'answer', 'resume']);
    expect(playAudio).toHaveBeenCalledTimes(2);
  });

  it.each(['cancel', 'closed'] as const)('cancels an in-flight answer on voice:%s and resumes', async (event) => {
    const { driven, request, playAudio, effects } = setup();
    request.mockImplementation((_here, _question, signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => reject(new Error('cancelled')), { once: true });
    }));
    const answer = driven.command('control:cal:recap');
    await vi.waitFor(() => expect(request).toHaveBeenCalledTimes(1));
    await driven.command(`voice:${event}`);
    await answer;
    expect(playAudio).not.toHaveBeenCalled();
    expect(effects).toEqual(['pause', 'resume']);
  });

  it('sends the exact location and original account with a single authenticated request', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json(reply));
    const signal = new AbortController().signal;
    await expect(requestCarCal('https://books.test/', fetch, here, 'scene', signal)).resolves.toEqual(reply);
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(fetch).toHaveBeenCalledWith('https://books.test/api/books/book01/cal/spoken', {
      method: 'POST', signal: expect.any(AbortSignal), credentials: 'include', headers: { 'content-type': 'application/json', 'x-bookclub-user': 'reader-a' },
      body: '{"question":"scene","editionId":"edition01","locator":{"kind":"audio","track":1,"ms":42500},"audioOnly":true}',
    });
  });

  it('distinguishes a server with Cal off from one with no status route', async () => {
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockResolvedValueOnce(Response.json({ enabled: false }))
      .mockResolvedValueOnce(new Response(null, { status: 404 }));
    const signal = new AbortController().signal;
    await expect(requestCarCalAvailability('https://books.test/', fetch, signal)).resolves.toBe(false);
    await expect(requestCarCalAvailability('https://books.test/', fetch, signal)).resolves.toBeNull();
    expect(fetch).toHaveBeenCalledWith('https://books.test/api/cal/spoken/status', { credentials: 'include', signal });
  });

  it('resumes narration and gives a short message if the answer request never reaches the server', async () => {
    vi.useFakeTimers();
    const { driven, request, effects } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>((_url, init) => new Promise((_resolve, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    }));
    request.mockImplementation((place, question, signal) => requestCarCal('https://books.test', fetch, place, question, signal));
    const answer = driven.command('control:cal:recap');
    let returned = false;
    void answer.then(() => { returned = true; });
    await vi.advanceTimersByTimeAsync(34_999);
    expect(returned).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(returned).toBe(true);
    expect(effects).toEqual(['pause', 'waiting cue', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { states: [{ title: 'Cal took too long to answer' }] } });
  });

  it('keeps the same 35-second deadline when the stale place is confirmed and retried', async () => {
    vi.useFakeTimers();
    const { driven, request, effects } = setup();
    const fetch = vi.fn<typeof globalThis.fetch>()
      .mockImplementationOnce(() => new Promise((resolve) => {
        setTimeout(() => resolve(Response.json({ error: { code: 'place_unavailable' } }, { status: 409 })), 34_000);
      }))
      .mockResolvedValueOnce(Response.json({ mine: { editionId: here.editionId, locator: { ...here.locator, ms: 42_200 } } }))
      .mockImplementationOnce((_url, init) => new Promise((_resolve, reject) => {
        init?.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }));
    request.mockImplementation((place, question, signal) => requestCarCal('https://books.test', fetch, place, question, signal));
    const answer = driven.command('control:cal:recap');
    await vi.advanceTimersByTimeAsync(34_999);
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(effects).toEqual(['pause', 'waiting cue']);
    await vi.advanceTimersByTimeAsync(1);
    await answer;
    expect(effects).toEqual(['pause', 'waiting cue', 'resume']);
    expect(driven.model().nav).toMatchObject({ to: 'voice', voice: { states: [{ title: 'Cal took too long to answer' }] } });
  });
});
