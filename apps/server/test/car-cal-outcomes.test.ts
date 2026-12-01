import { type AudioLocator, type ClubDetail, type EditionTimeline, type TranscriptWord, tToLocator } from '@bookclub/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { insertChunks } from '../src/cal/store';
import { FakeTtsProvider } from '../src/cal/voice/fake';
import { editionFiles } from '../src/repos/books';
import { saveTranscript } from '../src/repos/readalong';
import { type Client, type TestApp, ALICE_TINY_AUDIO, allowCal, audioTracks, bookDetail, closeApp, makeTestApp, setupOwner, uploadBook } from './helpers';

/** The spoken answer for the car (D360): how the text-to-speech call ended is counted, and nothing of what was asked or said. */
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
  const ask = () => owner.post(`/api/books/${bookId}/cal/spoken`, { question: 'recap', editionId, locator: at(0.55) });

  beforeAll(async () => {
    app = await makeTestApp({ ANTHROPIC_API_KEY: 'fake', CAL_TEST_FAKE_MODEL: 'true', CAL_TTS_PROVIDER: 'fake', CAL_TTS_CACHE_MB: '0', CAL_STT_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '60' });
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
});
