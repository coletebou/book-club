import type Anthropic from '@anthropic-ai/sdk';
import { CarCalReplySchema, type AudioLocator, type ClubDetail, type EditionTimeline, type TranscriptWord, locatorToM, tToLocator } from '@bookclub/shared';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import { insertChunks, logCost } from '../src/cal/store';
import { FakeTtsProvider } from '../src/cal/voice/fake';
import { editionFiles } from '../src/repos/books';
import { saveTranscript } from '../src/repos/readalong';
import * as aligner from '../src/services/aligner';
import { type Client, type TestApp, ALICE_TINY_AUDIO, allowCal, audioTracks, bookDetail, closeApp, joinClub, makeTestApp, outsider, setupOwner, uploadBook } from './helpers';

/** Locates a fraction of the book in its audio, for a timeline. */
function audioAt(timeline: EditionTimeline, t: number): AudioLocator {
  const loc = tToLocator(timeline, t);
  if (loc.kind !== 'audio') throw new Error('Expected an audio locator');
  return loc;
}

/** Uploads the audio book and gives it a transcript with one passage before, one inside and one after a reader at 55 percent. */
async function seedAliceBook(app: TestApp, owner: Client, club: ClubDetail) {
  const { bookId } = await uploadBook(owner, club.id, 'audio', audioTracks(ALICE_TINY_AUDIO), { title: 'Alice', author: 'Lewis Carroll' });
  await app.settle();
  const edition = (await bookDetail(owner, bookId)).editions.find((entry) => entry.kind === 'audio')!;
  const editionId = edition.id;
  const timeline: EditionTimeline = { geometry: edition.geometry!, sync: edition.sync! };
  const at = (t: number) => audioAt(timeline, t);
  const passages = [
    { start: 0.06, end: 0.13, text: 'The silver scarf was handed over.' },
    { start: 0.25, end: 0.27, text: 'The skipped copper key escaped.' },
    { start: 0.60, end: 0.64, text: 'The future secret is the emerald crown.' },
  ];
  insertChunks(app.ctx.db, passages.map(({ start, end, text }, seq) => ({
    clubId: club.id, sourceType: 'book', bookId, editionId, shelfItemId: null,
    chapterTitle: null, tStart: start, tEnd: end, seq, text, tokenCount: 10,
  })));
  const files = editionFiles(app.ctx.db, editionId);
  const words = new Map<string, TranscriptWord[]>();
  for (const passage of passages) {
    const locator = at(passage.start);
    const file = files[locator.track]!;
    const end = Math.min(file.duration_ms!, locator.ms + 100);
    const track = words.get(file.blob_id) ?? [];
    track.push([locator.ms, end, passage.text]);
    words.set(file.blob_id, track);
  }
  saveTranscript(app.ctx.db, editionId, 'testing', [...words].map(([blobId, words]) => ({ blobId, words })));
  return { bookId, editionId, timeline };
}

describe('Cal’s spoken answers for CarPlay', () => {
  let app: TestApp;
  let owner: Client;
  let club: ClubDetail;
  let bookId: string;
  let editionId: string;
  let timeline: EditionTimeline;
  let readers = 0;

  const at = (t: number): AudioLocator => audioAt(timeline, t);

  function question(kind = 'recap', position = at(0.55)) {
    return { question: kind, editionId, locator: position };
  }

  const ask = (client: Client, body = question()) => client.post(`/api/books/${bookId}/cal/spoken`, body);
  const spokenUrl = () => `/api/books/${bookId}/cal/spoken`;
  const siriQuestion = (questionText = 'What did the character pick up?', locator = at(0.55)) =>
    ({ delivery: 'siri', questionText, locator, editionId });
  const userHeader = async (client: Client) => ({
    'x-bookclub-user': (await client.json<{ user: { id: string } }>(client.get('/api/me'), 200)).user.id,
  });

  async function reader(): Promise<Client> {
    const client = await joinClub(app, club, `Reader ${++readers}`);
    await allowCal(client);
    return client;
  }

  async function savedProgress(client: Client) {
    await client.json(client.put(`/api/books/${bookId}/progress`, {
      editionId,
      locator: at(0.55),
      readSpans: [{ from: at(0.01), to: at(0.18) }, { from: at(0.45), to: at(0.55) }],
      at: Date.now(),
    }), 200);
  }

  beforeAll(async () => {
    app = await makeTestApp({
      ANTHROPIC_API_KEY: 'fake',
      CAL_TEST_FAKE_MODEL: 'true',
      CAL_TTS_PROVIDER: 'fake',
      CAL_TTS_CACHE_MB: '0',
      CAL_STT_PROVIDER: 'fake',
      CAL_RATE_LIMIT_PER_MINUTE: '6',
      CAL_MONTHLY_SPEND_CAP_USD: '1',
    });
    ({ owner, club } = await setupOwner(app));
    await allowCal(owner);
    ({ bookId, editionId, timeline } = await seedAliceBook(app, owner, club));
  });

  afterAll(async () => {
    await closeApp(app);
  });

  it('requires the exact saved place and sends only passages already heard to both answer and speech', async () => {
    const member = await reader();
    const unsaved = await ask(member);
    expect(unsaved.statusCode).toBe(409);
    expect(unsaved.body).not.toContain('silver scarf');
    await savedProgress(member);
    const stale = await ask(member, question('recap', at(0.62)));
    expect(stale.statusCode).toBe(409);

    const res = await ask(member);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.headers['cache-control']).toBe('private, no-store');
    const answer = CarCalReplySchema.parse(res.json());
    expect(answer.answer).toContain('silver scarf');
    expect(answer.answer).not.toMatch(/copper key|emerald crown/);
    expect(Buffer.from(answer.audioBase64, 'base64').toString()).toContain('voice:cal');
  });

  it('requires a current signed-in account, provider consent and the exact place for Siri', async () => {
    const member = await joinClub(app, club, 'Siri Consent Reader');
    const headers = await userHeader(member);
    const post = (body = siriQuestion()) => member.post(spokenUrl(), body, headers);
    expect((await app.client().post(spokenUrl(), siriQuestion())).statusCode).toBe(401);
    expect((await member.post(spokenUrl(), siriQuestion())).statusCode).toBe(409);
    expect((await member.post(spokenUrl(), siriQuestion(), { 'x-bookclub-user': 'different-account' })).statusCode).toBe(409);
    const denied = await post();
    expect(denied.statusCode).toBe(403);
    expect(denied.json()).toMatchObject({ error: { code: 'cal_consent_required' } });
    await allowCal(member);
    expect((await post()).json()).toMatchObject({ error: { code: 'place_unavailable' } });
    await savedProgress(member);
    expect((await post(siriQuestion('What happened?', at(0.62)))).json()).toMatchObject({ error: { code: 'place_unavailable' } });
    expect((await post(siriQuestion('x'.repeat(401)))).statusCode).toBe(400);
    expect((await post(siriQuestion(' '))).statusCode).toBe(400);
    const allowed = await post();
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.headers['cache-control']).toBe('private, no-store');
    expect(allowed.json()).toEqual({ answer: (expect.stringContaining('silver scarf') as unknown) });
    expect(allowed.body).not.toMatch(/copper key|emerald crown|audioBase64/);
  });

  it('accepts a 400-character Siri question and bounds the dialog produced by Cal', async () => {
    const member = await reader();
    await savedProgress(member);
    const headers = await userHeader(member);
    const stream = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockReturnValueOnce({
      on: () => {},
      finalMessage: async () => ({
        content: [{ type: 'text', text: 'a'.repeat(500), citations: null }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 } as Anthropic.Usage,
      }),
    });
    const speak = vi.spyOn(FakeTtsProvider.prototype, 'speak');
    try {
      const body = await member.json(member.post(spokenUrl(), siriQuestion('q'.repeat(400)), headers), 200);
      expect(body).toEqual({ answer: 'a'.repeat(400) });
      expect(speak).not.toHaveBeenCalled();
      expect(stream.mock.calls[0]?.[0].messages).toEqual(expect.arrayContaining([
        expect.objectContaining({ role: 'user', content: (expect.stringContaining('q'.repeat(400)) as unknown) }),
      ]));
    } finally {
      stream.mockRestore();
      speak.mockRestore();
    }
  });

  it('fails closed until the private note contract is deployed and then only shows the note to its author', async () => {
    const member = await reader();
    const headers = await userHeader(member);
    await savedProgress(member);
    const route = `/api/books/${bookId}/comments/private`;
    const body = { editionId, locator: at(0.55), text: 'Siri keeps this note private', visibility: 'private', clientId: 'siri-note-replay' };
    const capability = await member.get(route, headers);
    const hasContract = app.ctx.db.all<{ name: string }>('PRAGMA table_info(comments)').some((column) => column.name === 'visibility');
    if (hasContract) {
      await savedProgress(owner);
      expect(capability.json()).toEqual({ visibility: 'private' });
      expect((await member.post(route, { ...body, locator: at(0.62) }, headers)).statusCode).toBe(409);
      const created = await member.post(route, body, headers);
      expect(created.statusCode).toBe(201);
      expect(created.json()).toMatchObject({ visibility: 'private', text: body.text });
      await member.json(member.put(`/api/books/${bookId}/progress`, { editionId, locator: at(0.62), readSpans: [], at: Date.now() + 100 }), 200);
      const replay = await member.post(route, body, headers);
      expect(replay.statusCode).toBe(200);
      expect(replay.json()).toMatchObject({
        id: created.json<{ id: string }>().id, visibility: 'private', text: body.text, locator: body.locator,
      });
      const view = `/api/books/${bookId}/comments/view`;
      const authorView = await member.post(view);
      expect(authorView.statusCode).toBe(200);
      expect(authorView.json<{ text?: string }[]>().filter((note) => note.text === body.text)).toHaveLength(1);
      const clubView = await owner.post(view);
      expect(clubView.statusCode).toBe(200);
      expect(clubView.body).not.toContain(body.text);
    } else {
      expect(capability.statusCode).toBe(404);
      expect((await member.post(route, body, headers)).statusCode).toBe(404);
      expect((await member.get(`/api/books/${bookId}/comments`)).body).not.toContain(body.text);
    }
    expect((await owner.get(`/api/books/${bookId}/comments`)).body).not.toContain(body.text);
  });

  it('accepts a Cal retry only while the observed progress is still current', async () => {
    const member = await reader();
    const progress = `/api/books/${bookId}/progress`;
    const firstAt = Date.now() - 100;
    const first = { editionId, locator: at(0.55), readSpans: [], at: firstAt };
    const retry = (ifPlaceAt: number | null, at: number) => member.put(`${progress}/cal-retry`, { ...first, ifPlaceAt, at });
    await member.json(retry(null, firstAt), 200);
    await member.json(retry(firstAt, firstAt + 1), 200);

    const later = { ...first, locator: at(0.70), at: firstAt + 2 };
    await member.json(member.put(progress, later), 200);
    for (const observed of [null, firstAt + 1]) {
      const { error } = await member.json<{ error: { code: string } }>(retry(observed, firstAt + 3), 409);
      expect(error.code).toBe('place_unavailable');
    }
    const { mine } = await member.json<{ mine: unknown }>(member.get(progress), 200);
    expect(mine).toMatchObject({ locator: later.locator, at: later.at });
  });

  it('requires an authenticated member and a progress precondition for a Cal retry', async () => {
    const route = `/api/books/${bookId}/progress/cal-retry`;
    const body = { editionId, locator: at(0.55), readSpans: [], at: Date.now() };
    expect((await app.client().put(route, { ...body, ifPlaceAt: null })).statusCode).toBe(401);
    const out = await outsider(app, owner, 'Retry Outsider');
    expect((await out.put(route, { ...body, ifPlaceAt: null })).statusCode).toBe(404);
    const member = await reader();
    expect((await member.put(route, body)).statusCode).toBe(400);
  });

  it('refuses a guarded retry whose timestamp cannot replace the saved place', async () => {
    const member = await reader();
    const progress = `/api/books/${bookId}/progress`;
    const first = { editionId, locator: at(0.55), readSpans: [], at: Date.now() };
    await member.json(member.put(progress, first), 200);
    for (const proposedAt of [first.at, first.at - 1]) {
      const refused = await member.put(`${progress}/cal-retry`, {
        ...first, locator: at(0.70), readSpans: [{ from: at(0.60), to: at(0.70) }],
        at: proposedAt, ifPlaceAt: first.at,
      });
      expect(refused.statusCode, refused.body).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'place_unavailable' } });
    }
    const { mine } = await member.json<{ mine: unknown }>(member.get(progress), 200);
    expect(mine).toMatchObject({ locator: first.locator, at: first.at, readRanges: [] });
  });

  it('uses the comment gate for the club’s notes and leaves hidden text out of the answer', async () => {
    for (const [position, text] of [[0.11, 'The scarf was blue.'], [0.25, 'The copper key was a decoy.']] as const) {
      await owner.json(owner.post(`/api/books/${bookId}/comments`, { editionId, locator: at(position), text, aboutHere: true }), 201);
    }
    const member = await reader();
    await savedProgress(member);
    const notes = `/api/books/${bookId}/comments`;
    for (const [author, text] of [[owner, 'secret amber necklace'], [member, 'secret lilac compass']] as const) {
      await author.json(author.post(notes, { editionId, locator: at(0.12), text, visibility: 'private', aboutHere: true }), 201);
    }
    const res = await ask(member, question('club'));
    expect(res.statusCode, res.body).toBe(200);
    expect(CarCalReplySchema.parse(res.json()).answer).toContain('scarf was blue');
    expect(res.body).not.toContain('copper key');
    expect(res.body).not.toMatch(/amber necklace|lilac compass/);
  });

  it('uses the original audio timings even while the existing search index is stale', async () => {
    const member = await reader();
    const locator = at(0.55);
    const measure = locatorToM(timeline.geometry, locator);
    if (timeline.geometry.kind !== 'audio') throw new Error('Expected an audio edition');
    const duration = timeline.geometry.trackDurationsMs.reduce((sum, length) => sum + length, 0);
    const changed = { points: [{ m: 0, t: 0 }, { m: measure, t: 0.82 }, { m: duration, t: 1 }] };
    app.ctx.db.exec('UPDATE editions SET sync_json = ? WHERE id = ?', [JSON.stringify(changed), editionId]);
    try {
      await member.json(member.put(`/api/books/${bookId}/progress`, {
        editionId, locator, at: Date.now(), readSpans: [{ from: at(0.01), to: locator }],
      }), 200);
      const reply = await ask(member);
      expect(reply.statusCode).toBe(200);
      expect(CarCalReplySchema.parse(reply.json()).answer).toContain('silver scarf');
      expect(reply.body).not.toContain('emerald crown');
    } finally {
      app.ctx.db.exec('UPDATE editions SET sync_json = ? WHERE id = ?', [JSON.stringify(timeline.sync), editionId]);
    }
  });

  it('refuses outsiders and signed-out callers without emitting a cacheable response', async () => {
    const out = await outsider(app, owner);
    const refused = await ask(out);
    expect(refused.statusCode).toBe(404);
    expect(refused.headers['cache-control']).toBe('private, no-store');
    expect((await ask(app.client())).statusCode).toBe(401);
  });

  it('reports whether the signed-in car can ask for a spoken answer', async () => {
    const status = '/api/cal/spoken/status';
    const configured = await owner.get(status);
    expect(configured.statusCode).toBe(200);
    expect(configured.json()).toEqual({ enabled: true });
    expect(configured.headers['cache-control']).toBe('private, no-store');
    expect((await app.client().get(status)).statusCode).toBe(401);

    const disabled = await makeTestApp({ ANTHROPIC_API_KEY: '', CAL_TEST_FAKE_MODEL: 'false', CAL_TTS_PROVIDER: 'fake' });
    try {
      const { owner: disabledOwner } = await setupOwner(disabled);
      const unavailable = await disabledOwner.get(status);
      expect(unavailable.statusCode).toBe(200);
      expect(unavailable.json()).toEqual({ enabled: false });
    } finally {
      await closeApp(disabled);
    }
  });

  it('omits answer text for a client requesting audio only', async () => {
    const member = await reader();
    await savedProgress(member);
    const audioOnly = { ...question(), audioOnly: true };
    const response = await ask(member, audioOnly);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ mimeType: 'audio/wav', audioBase64: (expect.any(String) as unknown) });
    expect(CarCalReplySchema.parse(response.json()).audioBase64.length).toBeGreaterThan(4);
    const older = await ask(member);
    expect(older.statusCode).toBe(200);
    expect(CarCalReplySchema.parse(older.json()).answer).toContain('silver scarf');
  });

  it('caps the combined text and car turns for the member', async () => {
    const member = await reader();
    await savedProgress(member);
    const thread = await member.json<{ id: string }>(member.post(`/api/clubs/${club.id}/cal/conversations`, { bookId }), 201);
    for (let i = 0; i < 3; i++) {
      expect((await member.post(`/api/cal/conversations/${thread.id}/messages`, { text: 'Who is here?' })).statusCode).toBe(200);
      expect((await ask(member)).statusCode).toBe(200);
    }
    expect((await ask(member)).statusCode).toBe(429);
    const socket = new WebSocket(`${app.baseUrl.replace(/^http/, 'ws')}/ws/cal/voice?clubId=${club.id}&conversationId=${thread.id}`, { headers: { cookie: member.cookieHeader, origin: app.baseUrl } });
    try {
      const blocked = await new Promise<unknown>((resolve, reject) => {
        socket.once('open', () => {
          socket.send(JSON.stringify({ type: 'start', mimeType: 'audio/webm' }));
          socket.send(Buffer.from([1, 2, 3]));
          socket.send(JSON.stringify({ type: 'end' }));
        });
        socket.on('message', (data, binary) => {
          if (!binary) resolve(JSON.parse(Buffer.isBuffer(data) ? data.toString() : Buffer.from(data as ArrayBuffer).toString()) as unknown);
        });
        socket.once('error', reject);
        socket.once('close', () => reject(new Error('Voice socket closed')));
      });
      expect(blocked).toMatchObject({ type: 'error', message: (expect.stringContaining('last minute') as unknown) });
    } finally {
      socket.close();
    }
  });

  it('keeps stale places out of both allowances and still enforces the smaller car allowance', async () => {
    const member = await reader();
    for (let i = 0; i < 7; i++) {
      const stale = await ask(member);
      expect(stale.statusCode).toBe(409);
      expect(stale.json()).toMatchObject({ error: { code: 'place_unavailable' } });
    }
    await savedProgress(member);
    const headers = await userHeader(member);
    for (let i = 0; i < 4; i++) {
      const response = i % 2 === 0 ? await member.post(spokenUrl(), siriQuestion(), headers) : await ask(member);
      expect(response.statusCode).toBe(200);
    }
    expect((await ask(member)).statusCode).toBe(429);
    expect((await member.post(spokenUrl(), siriQuestion(), headers)).statusCode).toBe(429);
    const thread = await member.json<{ id: string }>(member.post(`/api/clubs/${club.id}/cal/conversations`, { bookId }), 201);
    for (let i = 0; i < 2; i++) {
      expect((await member.post(`/api/cal/conversations/${thread.id}/messages`, { text: 'Who is here?' })).statusCode).toBe(200);
    }
    expect((await member.post(`/api/cal/conversations/${thread.id}/messages`, { text: 'Who is here?' })).statusCode).toBe(429);
  });

  it('fails privately when the provider produces more than one MiB of speech', async () => {
    const member = await reader();
    await savedProgress(member);
    const large = vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () { yield new Uint8Array(1_048_577); });
    try {
      const refused = await ask(member);
      expect(refused.statusCode).toBe(502);
      expect(refused.headers['cache-control']).toBe('private, no-store');
      expect(refused.json()).toMatchObject({ error: { code: 'spoken_answer_too_large' } });
      expect(refused.body).not.toContain('audioBase64');
    } finally {
      large.mockRestore();
    }
  });

  it.each(['sentence', 'word'] as const)('caps the prepared model and stops speech at a %s boundary under 700 characters', async (cutAt) => {
    const member = await reader();
    await savedProgress(member);
    const first = `Cal recounts ${'the scene '.repeat(30).trimEnd()}.`;
    const second = `Then ${'the scene '.repeat(70).trimEnd()}.`;
    const text = cutAt === 'sentence' ? `${first} ${second}` : `Opening ${'character '.repeat(90).trimEnd()}.`;
    const expected = cutAt === 'sentence' ? first : `Opening ${'character '.repeat(69).trimEnd()}`;
    const stream = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockReturnValueOnce({
      on: () => {},
      finalMessage: async () => ({
        content: [{ type: 'text', text, citations: null }],
        stop_reason: 'end_turn',
        usage: { input_tokens: 1, output_tokens: 1 } as Anthropic.Usage,
      }),
    });
    const speak = vi.spyOn(FakeTtsProvider.prototype, 'speak');
    try {
      const response = await ask(member);
      expect(response.statusCode, response.body).toBe(200);
      expect(CarCalReplySchema.parse(response.json()).answer).toBe(expected);
      expect(speak).toHaveBeenCalledWith(expected, expect.anything());
      expect(stream.mock.calls[0]?.[0]).toMatchObject({ max_tokens: 512 });
    } finally {
      stream.mockRestore();
      speak.mockRestore();
    }
  });

  it('does not return an answer for a session revoked during speech generation', async () => {
    const member = await reader();
    await savedProgress(member);
    let begin!: () => void;
    let finish!: () => void;
    const began = new Promise<void>((resolve) => { begin = resolve; });
    const finished = new Promise<void>((resolve) => { finish = resolve; });
    const held = vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () {
      begin();
      await finished;
      yield new Uint8Array([1, 2, 3]);
    });
    const pending = ask(member);
    try {
      await began;
      expect((await member.post('/api/auth/signout')).statusCode).toBe(204);
      finish();
      const refused = await pending;
      expect(refused.statusCode).toBe(401);
      expect(refused.body).not.toContain('audioBase64');
    } finally {
      finish();
      held.mockRestore();
    }
  });

  it('aborts a slow speech provider at the thirty-second generation deadline', async () => {
    const member = await reader();
    await savedProgress(member);
    let signal!: AbortSignal;
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const provider = vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* (_text, opts) {
      signal = opts.signal;
      signal.addEventListener('abort', release, { once: true });
      begin();
      await held;
      yield new Uint8Array([1, 2, 3]);
    });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const pending = ask(member);
    try {
      await started;
      await vi.advanceTimersByTimeAsync(29_999);
      expect(signal.aborted).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(signal.aborted).toBe(true);
      const refused = await pending;
      expect(refused.statusCode).toBe(504);
      expect(refused.json()).toMatchObject({ error: { code: 'answer_timeout' } });
      expect(refused.body).not.toContain('audioBase64');
    } finally {
      release();
      vi.useRealTimers();
      await pending;
      provider.mockRestore();
    }
  });

  it('bounds simultaneous transcript reads and accepts the second reader after the first completes', async () => {
    const first = await reader();
    const second = await reader();
    await savedProgress(first);
    await savedProgress(second);
    let begin!: () => void;
    let release!: () => void;
    const started = new Promise<void>((resolve) => { begin = resolve; });
    const held = new Promise<void>((resolve) => { release = resolve; });
    const runInWorker = aligner.runInWorker;
    const worker = vi.spyOn(aligner, 'runInWorker').mockImplementationOnce(async (task, limits) => {
      begin();
      await held;
      return runInWorker(task, limits);
    });
    const pending = ask(first);
    try {
      await started;
      const busy = await ask(second);
      expect(busy.statusCode).toBe(503);
      expect(busy.json()).toMatchObject({ error: { code: 'source_busy' } });
      expect(worker).toHaveBeenCalledTimes(1);
      release();
      expect((await pending).statusCode).toBe(200);
      expect((await ask(second)).statusCode).toBe(200);
    } finally {
      release();
      await pending;
      worker.mockRestore();
    }
  });

  it('returns 402 when the club’s logged spend has reached its cap', async () => {
    const member = await reader();
    await savedProgress(member);
    logCost(app.ctx.db, { clubId: club.id, userId: null, kind: 'chat', provider: 'test', model: 'test', inputUnits: 1, outputUnits: 1, costUsd: 1.01 });
    const refused = await ask(member);
    expect(refused.statusCode).toBe(402);
    expect(refused.json()).toMatchObject({ error: { code: 'spend_cap' } });
    expect((await member.post(spokenUrl(), siriQuestion(), await userHeader(member))).statusCode).toBe(402);
  });
});

describe('Cal’s spoken answers for CarPlay when the speech provider fails once (D358)', () => {
  let app: TestApp;
  let owner: Client;
  let club: ClubDetail;
  let bookId: string;
  let editionId: string;
  let timeline: EditionTimeline;
  let readers = 0;
  const speech = 'https://api.elevenlabs.io/v1/text-to-speech/';

  beforeAll(async () => {
    // A real provider behind the retry wrapper; its network is scripted, so nothing leaves the machine.
    app = await makeTestApp({
      ANTHROPIC_API_KEY: 'fake', CAL_TEST_FAKE_MODEL: 'true', CAL_TTS_PROVIDER: 'elevenlabs', ELEVENLABS_API_KEY: 'test-only',
      CAL_TTS_CACHE_MB: '0', CAL_STT_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '6', CAL_MONTHLY_SPEND_CAP_USD: '1',
    });
    ({ owner, club } = await setupOwner(app));
    await allowCal(owner);
    ({ bookId, editionId, timeline } = await seedAliceBook(app, owner, club));
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  afterAll(async () => {
    await closeApp(app);
  });

  async function reader(): Promise<Client> {
    const client = await joinClub(app, club, `Fallback reader ${++readers}`);
    await allowCal(client);
    const at = (t: number) => audioAt(timeline, t);
    await client.json(client.put(`/api/books/${bookId}/progress`, {
      editionId, locator: at(0.55), readSpans: [{ from: at(0.01), to: at(0.18) }, { from: at(0.45), to: at(0.55) }], at: Date.now(),
    }), 200);
    return client;
  }

  /** The speech provider's side of the network: the first request is a 503 (after `duringFirst` runs), every later one is audio. */
  function scriptedSpeech(duringFirst: () => Promise<void>): string[] {
    const realFetch = globalThis.fetch;
    const asked: string[] = [];
    vi.spyOn(globalThis, 'fetch').mockImplementation(async (input, options) => {
      const url = input instanceof Request ? input.url : String(input);
      if (!url.startsWith(speech)) return realFetch(input, options);
      asked.push(url);
      if (asked.length > 1) return new Response(Uint8Array.of(1, 2, 3), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
      await duringFirst();
      return new Response('unavailable', { status: 503 });
    });
    return asked;
  }

  const ask = (client: Client) => client.post(`/api/books/${bookId}/cal/spoken`, { question: 'recap', editionId, locator: audioAt(timeline, 0.55) });

  it('asks again after a 503 when nothing has changed, so the next test is a fair control', async () => {
    const member = await reader();
    const asked = scriptedSpeech(async () => undefined);
    const spoken = await ask(member);
    expect(spoken.statusCode, spoken.body).toBe(200);
    expect(asked).toHaveLength(2);
    expect(spoken.json()).toMatchObject({ mimeType: 'audio/mpeg', audioBase64: Buffer.from([1, 2, 3]).toString('base64') });
  });

  it('sends nothing more once the session is revoked while the retry waits', async () => {
    const member = await reader();
    // The reader signs out in the moment the first request fails, so the retry's pause is when the session is already gone.
    const asked = scriptedSpeech(async () => { expect((await member.post('/api/auth/signout')).statusCode).toBe(204); });
    const refused = await ask(member);
    expect(refused.statusCode).toBe(401);
    expect(refused.body).not.toContain('audioBase64');
    expect(asked).toHaveLength(1);
  });

  it('sends nothing more once access to the book is gone while the retry waits', async () => {
    const member = await reader();
    const userId = (await member.json<{ user: { id: string } }>(member.get('/api/me'), 200)).user.id;
    const asked = scriptedSpeech(async () => { app.ctx.db.exec('DELETE FROM memberships WHERE club_id = ? AND user_id = ?', [club.id, userId]); });
    const refused = await ask(member);
    expect(refused.statusCode).toBeGreaterThanOrEqual(400);
    expect(refused.body).not.toContain('audioBase64');
    expect(asked).toHaveLength(1);
  });
});
