import { type AudioLocator, type ClubDetail, type EditionTimeline, type TranscriptWord, tToLocator } from '@bookclub/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import { insertChunks, logCost } from '../src/cal/store';
import { FakeTtsProvider } from '../src/cal/voice/fake';
import { type SpeakOptions } from '../src/cal/voice/types';
import { editionFiles } from '../src/repos/books';
import { saveTranscript } from '../src/repos/readalong';
import { type Client, type TestApp, ALICE_TINY_AUDIO, allowCal, audioTracks, bookDetail, closeApp, joinClub, makeTestApp, setupOwner, uploadBook } from './helpers';

/** The spoken answer for the car (D360): how the request ended is counted, wherever it ends, and nothing of what was asked or said. */
describe('Cal’s spoken answers for CarPlay, counted', () => {
  let app: TestApp;
  let owner: Client;
  let club: ClubDetail;
  let bookId: string;
  let editionId: string;
  let timeline: EditionTimeline;

  const at = (t: number): AudioLocator => {
    const loc = tToLocator(timeline, t);
    if (loc.kind !== 'audio') throw new Error('Expected an audio locator');
    return loc;
  };
  const rows = () => app.ctx.db.all('SELECT surface, outcome, error_stage, error_class, stt_provider, tts_provider, duration_ms FROM cal_voice_outcomes ORDER BY id');
  const car = (outcome: string, stage: string | null, errorClass: string | null) => ({
    surface: 'car', outcome, error_stage: stage, error_class: errorClass, stt_provider: null, tts_provider: 'fake', duration_ms: expect.any(Number) as number,
  });
  const ask = (client: Client = owner) => client.post(`/api/books/${bookId}/cal/spoken`, { question: 'recap', editionId, locator: at(0.55) });
  // A car request is limited to four a minute for each member, so the cases that follow each use a member of their own.
  let riders = 0;
  const rider = async (): Promise<Client> => {
    const member = await joinClub(app, club, `Rider ${++riders}`);
    await allowCal(member);
    await member.json(member.put(`/api/books/${bookId}/progress`, { editionId, locator: at(0.55), readSpans: [{ from: at(0.01), to: at(0.18) }, { from: at(0.45), to: at(0.55) }], at: Date.now() }), 200);
    return member;
  };
  /** A synthesis that has sent some audio and then waits to be called off, and rejects the way a cancelled `fetch` does. */
  const holdsUntilCalledOff = (entered: () => void) => vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* (_text: string, options: SpeakOptions) {
    yield new Uint8Array([1, 2, 3]);
    entered();
    await new Promise<void>((_resolve, reject) => {
      const cut = () => reject(options.signal.reason as Error);
      if (options.signal.aborted) cut();
      else options.signal.addEventListener('abort', cut, { once: true });
    });
  });

  beforeAll(async () => {
    app = await makeTestApp({ ANTHROPIC_API_KEY: 'fake', CAL_TEST_FAKE_MODEL: 'true', CAL_TTS_PROVIDER: 'fake', CAL_TTS_CACHE_MB: '0', CAL_STT_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '60', CAL_MONTHLY_SPEND_CAP_USD: '1' });
    ({ owner, club } = await setupOwner(app));
    await allowCal(owner);
    ({ bookId } = await uploadBook(owner, club.id, 'audio', audioTracks(ALICE_TINY_AUDIO), { title: 'Alice', author: 'Lewis Carroll' }));
    await app.settle();
    const edition = (await bookDetail(owner, bookId)).editions.find((entry) => entry.kind === 'audio')!;
    editionId = edition.id;
    timeline = { geometry: edition.geometry!, sync: edition.sync! };
    const text = 'The silver scarf was handed over.';
    insertChunks(app.ctx.db, [{ clubId: club.id, sourceType: 'book', bookId, editionId, shelfItemId: null, chapterTitle: null, tStart: 0.06, tEnd: 0.13, seq: 0, text, tokenCount: 10 }]);
    const locator = at(0.06);
    const file = editionFiles(app.ctx.db, editionId)[locator.track]!;
    const words: TranscriptWord[] = [[locator.ms, Math.min(file.duration_ms!, locator.ms + 100), text]];
    saveTranscript(app.ctx.db, editionId, 'testing', [{ blobId: file.blob_id, words }]);
    await owner.json(owner.put(`/api/books/${bookId}/progress`, { editionId, locator: at(0.55), readSpans: [{ from: at(0.01), to: at(0.18) }, { from: at(0.45), to: at(0.55) }], at: Date.now() }), 200);
  });
  afterEach(() => {
    vi.restoreAllMocks();
    app.ctx.db.exec('DELETE FROM cal_voice_outcomes');
  });
  afterAll(async () => { await closeApp(app); });

  it('counts a spoken answer that came whole', async () => {
    expect((await ask()).statusCode).toBe(200);
    expect(rows()).toEqual([{ surface: 'car', outcome: 'answered', error_stage: null, error_class: null, stt_provider: null, tts_provider: 'fake', duration_ms: expect.any(Number) as number }]);
  });

  it('counts a text-to-speech call that failed, with its class and provider and none of what the provider said', async () => {
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () {
      yield* [];
      throw new Error('Fake TTS failed: 503 purple elephant');
    });
    expect((await ask()).statusCode).toBe(500);
    expect(rows()).toEqual([{ surface: 'car', outcome: 'failed', error_stage: 'tts', error_class: 'upstream_5xx', stt_provider: null, tts_provider: 'fake', duration_ms: expect.any(Number) as number }]);
    expect(JSON.stringify(app.ctx.db.all('SELECT * FROM cal_voice_outcomes'))).not.toContain('purple elephant');
  });

  it('counts a provider that sent no audio as failed', async () => {
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () { /* nothing */ });
    expect((await ask()).statusCode).toBe(502);
    expect(rows()).toMatchObject([{ surface: 'car', outcome: 'failed', error_stage: 'tts', error_class: 'unknown' }]);
  });

  it('counts an answer that was too long to send as failed, where the provider was not at fault', async () => {
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () {
      yield new Uint8Array(1024 * 1024);
      yield new Uint8Array(1024 * 1024);
      yield new Uint8Array(1024 * 1024);
    });
    const res = await ask();
    expect(res.statusCode).toBe(502);
    expect(res.json()).toMatchObject({ error: { code: 'spoken_answer_too_large' } });
    expect(rows()).toMatchObject([{ surface: 'car', outcome: 'failed', error_stage: 'other', error_class: 'unknown' }]);
  });

  it('counts a model that failed before any speech, with the model’s class and no speech provider blamed', async () => {
    vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementationOnce(() => { throw Object.assign(new Error('overloaded'), { status: 529 }); });
    expect((await ask(await rider())).statusCode).toBe(500);
    expect(rows()).toEqual([car('failed', 'other', 'upstream_5xx')]);
  });

  it('counts a request refused for the monthly budget', async () => {
    logCost(app.ctx.db, { clubId: club.id, userId: null, kind: 'chat', provider: 'test', model: 'test', inputUnits: 1, outputUnits: 1, costUsd: 1.01 });
    try {
      expect((await ask(await rider())).statusCode).toBe(402);
      expect(rows()).toEqual([car('failed', 'other', 'refused')]);
    } finally {
      app.ctx.db.exec('DELETE FROM cal_cost_log');
    }
  });

  it('counts a request that found no material to answer from', async () => {
    const member = await joinClub(app, club, 'Rider quiet');
    await allowCal(member);
    await member.json(member.put(`/api/books/${bookId}/progress`, { editionId, locator: at(0.35), readSpans: [{ from: at(0.3), to: at(0.35) }], at: Date.now() }), 200);
    const res = await member.post(`/api/books/${bookId}/cal/spoken`, { question: 'recap', editionId, locator: at(0.35) });
    expect(res.json()).toMatchObject({ error: { code: 'no_passages' } });
    expect(rows()).toEqual([car('failed', 'other', 'rejected')]);
  });

  it('counts the server’s own deadline as a failed request with the deadline as its class, not as the client leaving', async () => {
    const real = globalThis.setTimeout;
    const member = await rider();
    holdsUntilCalledOff(() => undefined);
    // The answer's 30 second deadline, made short.
    const timers = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((handler: () => void, ms?: number) => real(handler, ms === 30_000 ? 25 : ms)) as unknown as typeof setTimeout);
    let res;
    try {
      res = await ask(member);
    } finally {
      timers.mockRestore();
    }
    expect(res.statusCode).toBe(504);
    expect(rows()).toEqual([car('failed', 'other', 'timeout')]);
  });

  it('counts a client who left mid-answer as interrupted', async () => {
    let entered!: () => void;
    const speaking = new Promise<void>((resolve) => { entered = resolve; });
    const member = await rider();
    holdsUntilCalledOff(entered);
    const leaving = new AbortController();
    const sent = fetch(`${app.baseUrl}/api/books/${bookId}/cal/spoken`, {
      method: 'POST',
      headers: { cookie: member.cookieHeader, origin: app.baseUrl, 'content-type': 'application/json' },
      body: JSON.stringify({ question: 'recap', editionId, locator: at(0.55) }),
      signal: leaving.signal,
    }).catch((err: unknown) => err);
    await speaking;
    leaving.abort();
    expect(await sent).toMatchObject({ name: 'AbortError' });
    await expect.poll(() => rows().length).toBe(1);
    expect(rows()).toEqual([car('interrupted', null, null)]);
  });

  it('counts an answer whose member lost access before it was sent as interrupted, not as answered', async () => {
    const member = await rider();
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () {
      yield new Uint8Array([1, 2, 3]);
      expect((await member.put('/api/cal/consent', { allow: false })).statusCode).toBe(200);
    });
    expect((await ask(member)).statusCode).toBe(403);
    expect(rows()).toEqual([car('interrupted', null, null)]);
  });

  it('does not count a Siri answer, which has no spoken audio', async () => {
    const member = await rider();
    const { user } = await member.json<{ user: { id: string } }>(member.get('/api/me'), 200);
    const res = await member.post(`/api/books/${bookId}/cal/spoken`, { delivery: 'siri', questionText: 'What did the character pick up?', locator: at(0.55), editionId }, { 'x-bookclub-user': user.id });
    expect(res.statusCode).toBe(200);
    expect(rows()).toEqual([]);
  });

  it('answers as before when the row cannot be written', async () => {
    app.ctx.db.exec('ALTER TABLE cal_voice_outcomes RENAME TO cal_voice_outcomes_away');
    const member = await rider();
    try {
      const res = await ask(member);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toMatchObject({ mimeType: expect.any(String) as string, audioBase64: expect.any(String) as string });
    } finally {
      app.ctx.db.exec('ALTER TABLE cal_voice_outcomes_away RENAME TO cal_voice_outcomes');
    }
  });
});
