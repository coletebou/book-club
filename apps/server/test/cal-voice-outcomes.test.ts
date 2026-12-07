import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type CalVoiceOutcomeReport } from '@bookclub/shared';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import * as voice from '../src/cal/voice';
import { logCost } from '../src/cal/store';
import * as decoder from '../src/cal/voice/dictation-audio';
import { VoiceProviderError } from '../src/cal/voice/errors';
import { recordVoiceOutcome } from '../src/cal/voice/outcomes';
import { ResilientSttProvider } from '../src/cal/voice/resilient';
import { FakeSttProvider, FakeTtsProvider } from '../src/cal/voice/fake';
import { type SpeakOptions } from '../src/cal/voice/types';
import { hashPassword } from '../src/lib/crypto';
import { HttpError } from '../src/lib/errors';
import { createLocalUser } from '../src/repos/users';
import { FIXTURES, type Client, type TestApp, PASSWORD, allowCal, closeApp, joinClub, makeTestApp, setupOwner, signIn } from './helpers';

/**
 * Every voice turn's outcome is counted where the owner can read it (D360): one row in `cal_voice_outcomes`
 * per turn, with the club, the outcome, what failed and which provider, and nothing a person said.
 */

interface VoiceEvent {
  readonly type: string;
  readonly outcome?: string;
}

const DAY = 86_400_000;
const HOUR = 3_600_000;
const tone = readFileSync(path.join(FIXTURES, 'audio/voice-tone.wav'));
const boundary = 'outcomes-test-boundary';
const ADMIN_ID = 'voice-admin-fixture';
const REPORT = '/api/admin/cal-backend/voice-outcomes';

/** The row as stored, with the columns a person could be known by left out of the comparison on purpose: see the columns test. */
interface OutcomeRow {
  surface: string;
  outcome: string;
  error_stage: string | null;
  error_class: string | null;
  stt_provider: string | null;
  tts_provider: string | null;
  spoken_cut: string | null;
  duration_ms: number | null;
}

function nextEvents(socket: WebSocket, final: (event: VoiceEvent) => boolean): Promise<VoiceEvent[]> {
  return new Promise((resolve, reject) => {
    const events: VoiceEvent[] = [];
    const close = (code: number, reason: Buffer) => {
      detach();
      reject(new Error(`Closed ${code} ${reason.toString()}`));
    };
    const message = (data: WebSocket.RawData, binary: boolean) => {
      const event = binary ? { type: 'audio' } : JSON.parse((data as Buffer).toString('utf8')) as VoiceEvent;
      events.push(event);
      if (final(event)) {
        detach();
        resolve(events);
      }
    };
    const detach = () => {
      socket.off('message', message);
      socket.off('close', close);
    };
    socket.on('message', message);
    socket.once('close', close);
  });
}

function sendTurn(socket: WebSocket, { handsFree = true, silent = false, streamSpeech = false } = {}) {
  socket.send(JSON.stringify({ type: 'start', mimeType: 'audio/mp4', handsFree, streamSpeech }));
  if (!silent) socket.send(Buffer.from('test recording'));
  socket.send(JSON.stringify({ type: 'end' }));
}

function pauseTranscription(text: string) {
  let entered!: () => void;
  const transcribing = new Promise<void>((resolve) => { entered = resolve; });
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => { complete = resolve; });
  vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockImplementationOnce(async () => {
    entered();
    await pending;
    return { text, costUsd: 0 };
  });
  return { transcribing, complete };
}

describe('Cal voice turn outcomes', () => {
  let app: TestApp;
  let owner: Client;
  let club: Awaited<ReturnType<typeof setupOwner>>['club'];
  const sockets: WebSocket[] = [];

  async function boot(env: Record<string, string> = {}) {
    app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake', ...env });
    ({ owner, club } = await setupOwner(app));
  }
  beforeEach(async () => { await boot(); });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    vi.restoreAllMocks();
    await closeApp(app);
  });

  const open = async () => {
    await allowCal(owner);
    const { id } = await owner.json<{ id: string }>(owner.post(`/api/clubs/${club.id}/cal/conversations`, {}), 201);
    const socket = new WebSocket(`${app.baseUrl.replace(/^http/, 'ws')}/ws/cal/voice?clubId=${club.id}&conversationId=${id}`, { headers: { cookie: owner.cookieHeader, origin: app.baseUrl } });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return { socket, id };
  };
  const rows = () => app.ctx.db.all<OutcomeRow>('SELECT surface, outcome, error_stage, error_class, stt_provider, tts_provider, spoken_cut, duration_ms FROM cal_voice_outcomes ORDER BY id');
  /** A turn's row is written as the turn settles, which can be a moment after the client hears `turnDone`. */
  const recorded = async (count: number) => { await expect.poll(() => rows().length).toBe(count); return rows(); };
  const turn = async (socket: WebSocket, options?: Parameters<typeof sendTurn>[1]) => {
    const done = nextEvents(socket, (e) => e.type === 'turnDone' || e.type === 'error');
    sendTurn(socket, options);
    return done;
  };

  it('records an answered turn with both providers and how long it took, and no person', async () => {
    const { socket, id } = await open();
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'turnDone', outcome: 'answered' });
    const [row] = await recorded(1);
    expect(row).toEqual({
      surface: 'turn', outcome: 'answered', error_stage: null, error_class: null,
      stt_provider: 'fake', tts_provider: 'fake', spoken_cut: null, duration_ms: expect.any(Number) as number,
    });
    expect(row!.duration_ms).toBeGreaterThanOrEqual(0);
    // The time is kept to the hour, so it cannot be matched to a member's cost-log row or a minute of the day.
    expect(app.ctx.db.get<{ at: number }>('SELECT at FROM cal_voice_outcomes')!.at % HOUR).toBe(0);
    // Nothing that was said, nobody who said it, and no thread: not in any column of any row.
    const user = await owner.json<{ user: { id: string } }>(owner.get('/api/me'), 200);
    const everything = JSON.stringify(app.ctx.db.all('SELECT * FROM cal_voice_outcomes'));
    for (const secret of ['Tell me about chapter one', 'Here is what the shelf says', user.user.id, id]) expect(everything).not.toContain(secret);
  });

  it('has no column that names a member, a club or a conversation, and references no other table', () => {
    const columns = app.ctx.db.all<{ name: string }>("SELECT name FROM pragma_table_info('cal_voice_outcomes') ORDER BY cid").map((c) => c.name);
    expect(columns).toEqual(['id', 'at', 'surface', 'outcome', 'error_stage', 'error_class', 'stt_provider', 'tts_provider', 'spoken_cut', 'duration_ms']);
    expect(app.ctx.db.all("SELECT * FROM pragma_foreign_key_list('cal_voice_outcomes')")).toEqual([]);
  });

  it('records what cut a spoken reply short', async () => {
    await closeApp(app);
    await boot({ CAL_VOICE_MAX_SPOKEN_CHARS: '400' });
    const long = [1, 2, 3, 4, 5, 6].map((n) => `Sentence number ${n} of this long reply is about ninety characters long, give or take a few more words.`).join(' ');
    vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementation(() => ({
      on: (_event, listener) => listener(long),
      finalMessage: async () => ({ content: [{ type: 'text', text: long, citations: null }] as never, stop_reason: 'end_turn' as const, usage: { input_tokens: 10, output_tokens: 10 } as never }),
    }));
    const { socket } = await open();
    expect((await turn(socket)).at(-1)).toMatchObject({ outcome: 'answered', spokenCut: 'characters' });
    expect(await recorded(1)).toMatchObject([{ outcome: 'answered', spoken_cut: 'characters' }]);
  });

  it('records a silent turn, whether nothing was recorded or nothing was said', async () => {
    const { socket } = await open();
    expect((await turn(socket, { silent: true })).at(-1)).toEqual({ type: 'turnDone', outcome: 'silent' });
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockResolvedValueOnce({ text: '   ', costUsd: 0 });
    expect((await turn(socket)).at(-1)).toMatchObject({ outcome: 'silent' });
    expect(await recorded(2)).toMatchObject([
      { outcome: 'silent', stt_provider: null, tts_provider: null },
      { outcome: 'silent', stt_provider: 'fake', tts_provider: 'fake', error_class: null },
    ]);
  });

  it('records a spoken stop in hands-free mode as stopped', async () => {
    const { socket } = await open();
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockResolvedValueOnce({ text: 'Stop.', costUsd: 0 });
    expect((await turn(socket)).at(-1)).toMatchObject({ outcome: 'stopped' });
    expect(await recorded(1)).toMatchObject([{ outcome: 'stopped', error_class: null }]);
  });

  it('records a barge-in during the turn as interrupted, not as a failure', async () => {
    const { socket } = await open();
    const { transcribing, complete } = pauseTranscription('Where should we meet?');
    sendTurn(socket, { handsFree: false });
    await transcribing;
    const aborted = nextEvents(socket, (e) => e.type === 'turnDone');
    socket.send(JSON.stringify({ type: 'bargeIn' }));
    expect((await aborted).at(-1)).toEqual({ type: 'turnDone', outcome: 'aborted' });
    complete();
    expect(await recorded(1)).toMatchObject([{ surface: 'turn', outcome: 'interrupted', error_stage: null, error_class: null }]);
  });

  it('records a connection that closes mid-turn as interrupted', async () => {
    const { socket } = await open();
    const { transcribing, complete } = pauseTranscription('Where should we meet?');
    sendTurn(socket, { handsFree: false });
    await transcribing;
    socket.close();
    complete();
    expect(await recorded(1)).toMatchObject([{ outcome: 'interrupted' }]);
  });

  it.each([
    ['a 503 answer', Object.assign(new Error('Fake STT failed: 503 the recording says purple elephant'), {}), 'upstream_5xx'],
    ['a refused key', new Error('Fake STT failed: 401 invalid api key sk-secret-key'), 'refused'],
    ['a rate limit', new Error('Fake STT failed: 429 slow down'), 'rate_limited'],
    ['another refusal', new Error('Fake STT failed: 415 purple elephant'), 'rejected'],
    ['a deadline', new DOMException('The operation was aborted due to timeout', 'TimeoutError'), 'timeout'],
    ['a broken connection', Object.assign(new TypeError('fetch failed'), { cause: { code: 'ECONNRESET' } }), 'unreachable'],
    ['something unexpected', new Error('kaboom'), 'unknown'],
  ])('records a failed transcription (%s) with its stage, class and provider, and none of what the provider said', async (_name, error, errorClass) => {
    const { socket } = await open();
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(error);
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'error' });
    expect(await recorded(1)).toEqual([{
      surface: 'turn', outcome: 'failed', error_stage: 'stt', error_class: errorClass,
      stt_provider: 'fake', tts_provider: 'fake', spoken_cut: null, duration_ms: expect.any(Number) as number,
    }]);
    const everything = JSON.stringify(app.ctx.db.all('SELECT * FROM cal_voice_outcomes'));
    for (const said of ['purple elephant', 'sk-secret-key', 'slow down', 'kaboom']) expect(everything).not.toContain(said);
  });

  it.each([[false], [true]])('records a failed text-to-speech call after the reply was saved (streamed: %s)', async (streamSpeech) => {
    const { socket, id } = await open();
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* () {
      yield new Uint8Array(0);
      throw new Error('Fake TTS failed: 429 slow down');
    });
    expect((await turn(socket, { streamSpeech })).at(-1)).toMatchObject({ type: 'error' });
    expect(await recorded(1)).toMatchObject([{ outcome: 'failed', error_stage: 'tts', error_class: 'rate_limited', stt_provider: 'fake', tts_provider: 'fake' }]);
    // The reply is in the conversation: the failure was in the speaking.
    const detail = await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('records a failure that is not a speech provider as stage other, with its class and no provider blamed', async () => {
    const { socket } = await open();
    vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementationOnce(() => { throw Object.assign(new Error('overloaded'), { status: 529 }); });
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'error' });
    expect(await recorded(1)).toMatchObject([{ outcome: 'failed', error_stage: 'other', error_class: 'upstream_5xx', stt_provider: 'fake', tts_provider: 'fake' }]);
  });

  it.each([
    ['a model that answered 529', Object.assign(new Error('overloaded'), { status: 529 }), 'upstream_5xx'],
    ['a model that refused its key', Object.assign(new Error('401 invalid x-api-key'), { status: 401, name: 'AuthenticationError' }), 'refused'],
  ])('keeps %s as stage other with the model’s class, not as an app refusal', async (_name, error, errorClass) => {
    const { socket } = await open();
    vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementationOnce(() => { throw error; });
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'error' });
    expect(await recorded(1)).toMatchObject([{ outcome: 'failed', error_stage: 'other', error_class: errorClass }]);
  });

  it('blames the model, not the speech provider, when the model fails while a spoken clip is in flight', async () => {
    const { socket } = await open();
    let clipUnderWay!: () => void;
    const clipping = new Promise<void>((resolve) => { clipUnderWay = resolve; });
    // The first sentence is being spoken (its synthesis is under way and waits to be cut off) when the model's request fails.
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementation(async function* (_text: string, options: SpeakOptions) {
      yield new Uint8Array([1, 2, 3]);
      clipUnderWay();
      await new Promise<void>((_resolve, reject) => {
        const cut = () => reject(options.signal.reason as Error);
        if (options.signal.aborted) cut();
        else options.signal.addEventListener('abort', cut, { once: true });
      });
    });
    vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementation(() => {
      const listeners: ((delta: string) => void)[] = [];
      const final = (async () => {
        await new Promise((resolve) => setImmediate(resolve));
        listeners.forEach((listener) => listener('The first sentence is whole. And the next one begins'));
        await clipping;
        throw Object.assign(new Error('overloaded'), { status: 529 });
      })();
      final.catch(() => undefined);
      return { on: (_event: 'text', listener: (delta: string) => void) => { listeners.push(listener); }, finalMessage: () => final };
    });
    expect((await turn(socket, { streamSpeech: true })).at(-1)).toMatchObject({ type: 'error' });
    expect(await recorded(1)).toEqual([{
      surface: 'turn', outcome: 'failed', error_stage: 'other', error_class: 'upstream_5xx',
      stt_provider: 'fake', tts_provider: 'fake', spoken_cut: null, duration_ms: expect.any(Number) as number,
    }]);
  });

  it.each([
    ['consent withdrawn while a retry waited', new HttpError(403, 'cal_consent_required', 'Allow AI access to use Cal.')],
    ['the session lost', new HttpError(401, 'unauthorized', 'Sign in to continue.')],
    ['a member who left the club', new HttpError(404, 'not_found', 'Not found.')],
    ['a client who left (an AbortError)', new DOMException('This operation was aborted', 'AbortError')],
  ])('records %s as interrupted, not as a failure of the speech provider', async (_name, error) => {
    const { socket } = await open();
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(error);
    await turn(socket);
    expect(await recorded(1)).toEqual([{
      surface: 'turn', outcome: 'interrupted', error_stage: null, error_class: null,
      stt_provider: 'fake', tts_provider: 'fake', spoken_cut: null, duration_ms: expect.any(Number) as number,
    }]);
  });

  it('records a reply that was returned whole and then aborted as interrupted, not answered', async () => {
    const { socket } = await open();
    let speaking!: () => void;
    const spoken = new Promise<void>((resolve) => { speaking = resolve; });
    // The speech ends quietly when it is called off, so the turn returns an answer and the abort comes after it started.
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* (_text: string, options: SpeakOptions) {
      yield new Uint8Array([1, 2, 3]);
      speaking();
      if (!options.signal.aborted) await new Promise<void>((resolve) => options.signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    sendTurn(socket, { handsFree: false });
    await spoken;
    const aborted = nextEvents(socket, (e) => e.type === 'turnDone');
    socket.send(JSON.stringify({ type: 'bargeIn' }));
    expect((await aborted).at(-1)).toEqual({ type: 'turnDone', outcome: 'aborted' });
    expect(await recorded(1)).toMatchObject([{ surface: 'turn', outcome: 'interrupted', error_stage: null, error_class: null, tts_provider: 'fake' }]);
  });

  it('lets a turn finish and answer when the row cannot be written', async () => {
    const { socket } = await open();
    app.ctx.db.exec('DROP TABLE cal_voice_outcomes');
    const warn = vi.spyOn(app.ctx.log, 'warn');
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'turnDone', outcome: 'answered' });
    await expect.poll(() => warn.mock.calls.length).toBeGreaterThan(0);
    expect(warn.mock.calls.map(([, message]) => message)).toContain('could not record a voice outcome');
  });

  it('still tells the member their turn failed when the failure cannot be written', async () => {
    const { socket } = await open();
    app.ctx.db.exec('DROP TABLE cal_voice_outcomes');
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(new Error('Fake STT failed: 503 x'));
    expect((await turn(socket)).at(-1)).toMatchObject({ type: 'error', message: 'Cal had trouble with that. Try again.' });
  });

  it('prunes old rows at most once an hour, on the write after the hour is up', () => {
    const answered = { surface: 'turn', outcome: 'answered' } as const;
    const start = Date.UTC(2026, 11, 1, 12, 0, 0);
    const count = () => app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cal_voice_outcomes')!.n;
    const expired = () => app.ctx.db.exec("INSERT INTO cal_voice_outcomes (at, surface, outcome) VALUES (?, 'turn', 'answered')", [start - 91 * DAY]);
    expired();
    recordVoiceOutcome(app.ctx, answered, start);
    // The first write prunes: the expired row is gone, and the new one stays.
    expect(count()).toBe(1);
    expired();
    recordVoiceOutcome(app.ctx, answered, start + 59 * 60_000);
    // Under an hour later: the write is kept, but the expired row is not looked for again.
    expect(count()).toBe(3);
    recordVoiceOutcome(app.ctx, answered, start + 61 * 60_000);
    expect(count()).toBe(3);
    expect(app.ctx.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM cal_voice_outcomes WHERE at < ?', [start - 90 * DAY])!.n).toBe(0);
  });

  it('stores the time to the hour', () => {
    const now = Date.UTC(2026, 11, 1, 12, 47, 31, 123);
    recordVoiceOutcome(app.ctx, { surface: 'turn', outcome: 'silent' }, now);
    expect(app.ctx.db.get<{ at: number }>('SELECT at FROM cal_voice_outcomes')!.at).toBe(Date.UTC(2026, 11, 1, 12, 0, 0));
  });

  it('reads the class from a provider error that already says what happened', async () => {
    const { socket } = await open();
    const unclear = Object.assign(new Error('could not make that out'), { name: 'VoiceProviderError', stage: 'stt', provider: 'ElevenLabs STT', failure: 'unclear', status: 422, retryable: false, timedOut: false });
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(unclear);
    await turn(socket);
    const late = Object.assign(new Error('too slow'), { name: 'VoiceProviderError', stage: 'stt', provider: 'ElevenLabs STT', failure: 'down', retryable: false, timedOut: true });
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(late);
    await turn(socket);
    expect(await recorded(2)).toMatchObject([{ error_class: 'unclear' }, { error_class: 'timeout' }]);
  });

  it('keeps one row per turn however a turn settles', async () => {
    const { socket } = await open();
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(new Error('Fake STT failed: 503 x'));
    await turn(socket);
    await turn(socket);
    await turn(socket, { silent: true });
    expect((await recorded(3)).map((r) => r.outcome)).toEqual(['failed', 'answered', 'silent']);
  });

  it('forgets a row after ninety days, and keeps one just inside', async () => {
    const insert = (daysAgo: number) => app.ctx.db.exec(
      "INSERT INTO cal_voice_outcomes (at, surface, outcome) VALUES (?, 'turn', 'answered')", [Date.now() - daysAgo * DAY]);
    insert(91);
    insert(89);
    const { socket } = await open();
    await turn(socket);
    await expect.poll(() => app.ctx.db.all<{ at: number }>('SELECT at FROM cal_voice_outcomes ORDER BY at').length).toBe(2);
    const ages = app.ctx.db.all<{ at: number }>('SELECT at FROM cal_voice_outcomes ORDER BY at').map((r) => Math.round((Date.now() - r.at) / DAY));
    expect(ages).toEqual([89, 0]);
  });

  it('holds nothing of a club, so removing the club has nothing personal to remove from it and does not touch the counts', async () => {
    const { socket } = await open();
    await turn(socket);
    await recorded(1);
    app.ctx.db.exec('DELETE FROM clubs WHERE id = ?', [club.id]);
    expect(rows()).toHaveLength(1);
  });

  describe('dictation', () => {
    const dictate = (client: Client) => client.post(`/api/clubs/${club.id}/dictation`, Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      tone,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]), { 'content-type': `multipart/form-data; boundary=${boundary}` });

    it('counts a transcription that gave words, one that gave none, and one that failed, by the one provider it asked', async () => {
      await allowCal(owner);
      expect((await dictate(owner)).statusCode).toBe(200);
      vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockResolvedValueOnce({ text: ' ', costUsd: 0 });
      expect((await dictate(owner)).statusCode).toBe(200);
      vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(new Error('Fake STT failed: 502 purple elephant'));
      expect((await dictate(owner)).statusCode).toBe(502);
      expect(await recorded(3)).toEqual([
        { surface: 'dictation', outcome: 'answered', error_stage: null, error_class: null, stt_provider: 'fake', tts_provider: null, spoken_cut: null, duration_ms: expect.any(Number) as number },
        { surface: 'dictation', outcome: 'silent', error_stage: null, error_class: null, stt_provider: 'fake', tts_provider: null, spoken_cut: null, duration_ms: expect.any(Number) as number },
        { surface: 'dictation', outcome: 'failed', error_stage: 'stt', error_class: 'upstream_5xx', stt_provider: 'fake', tts_provider: null, spoken_cut: null, duration_ms: expect.any(Number) as number },
      ]);
      expect(JSON.stringify(app.ctx.db.all('SELECT * FROM cal_voice_outcomes'))).not.toContain('purple elephant');
    });
  });

  describe('a dictation request is counted once, wherever it ends', () => {
    const dictate = (client: Client) => client.post(`/api/clubs/${club.id}/dictation`, Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="audio.wav"\r\nContent-Type: audio/wav\r\n\r\n`),
      tone,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]), { 'content-type': `multipart/form-data; boundary=${boundary}` });
    const dictation = (outcome: string, stage: string | null, errorClass: string | null) => ({
      surface: 'dictation', outcome, error_stage: stage, error_class: errorClass, stt_provider: 'fake', tts_provider: null, spoken_cut: null, duration_ms: expect.any(Number) as number,
    });

    it('counts a recording that could not be decoded, before any provider was asked', async () => {
      await allowCal(owner);
      vi.spyOn(decoder, 'decodeDictationAudio').mockRejectedValueOnce(new HttpError(503, 'decoder_busy', 'Dictation is busy.'));
      expect((await dictate(owner)).statusCode).toBe(503);
      expect(await recorded(1)).toEqual([dictation('failed', 'other', 'unknown')]);
    });

    it('counts a transcription that timed out as the speech provider’s, with the deadline as its class', async () => {
      await allowCal(owner);
      vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(new DOMException('The operation was aborted due to timeout', 'TimeoutError'));
      expect((await dictate(owner)).statusCode).toBe(502);
      expect(await recorded(1)).toEqual([dictation('failed', 'stt', 'timeout')]);
    });

    it.each([
      ['consent withdrawn', new HttpError(403, 'cal_consent_required', 'Allow AI access to use Cal.')],
      ['a client who left (an AbortError)', new DOMException('This operation was aborted', 'AbortError')],
    ])('counts %s during the transcription as interrupted, not as a failure of the speech provider', async (_name, error) => {
      await allowCal(owner);
      vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(error);
      await dictate(owner);
      expect(await recorded(1)).toEqual([dictation('interrupted', null, null)]);
    });

    it('counts a member who left before the recording was decoded as interrupted', async () => {
      await allowCal(owner);
      let entered!: () => void;
      const decoding = new Promise<void>((resolve) => { entered = resolve; });
      vi.spyOn(decoder, 'decodeDictationAudio').mockImplementationOnce(async (_clip, _mime, signal) => {
        entered();
        await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
        return { audio: tone, durationSeconds: 2 };
      });
      const leaving = new AbortController();
      const body = new FormData();
      body.append('file', new Blob([new Uint8Array(tone)], { type: 'audio/wav' }), 'clip.wav');
      const sent = fetch(`${app.baseUrl}/api/clubs/${club.id}/dictation`, { method: 'POST', headers: { cookie: owner.cookieHeader, origin: app.baseUrl }, body, signal: leaving.signal }).catch((err: unknown) => err);
      await decoding;
      leaving.abort();
      expect(await sent).toMatchObject({ name: 'AbortError' });
      expect(await recorded(1)).toEqual([{ ...dictation('interrupted', null, null), stt_provider: 'fake' }]);
    });

    describe('through the retry and second-provider code of D358, as it is merged', () => {
      const down = () => new VoiceProviderError('Fake STT failed: 503 purple elephant', { stage: 'stt', provider: 'Fake STT', failure: 'down', status: 503, retryable: true, timedOut: false });
      /** The real resilient provider around a fake that fails at its first request, so the route's own `beforeAttempt` runs before the retry. */
      const resilient = (firstRequest: () => Promise<void>, then: 'answers' | 'fails' = 'answers') => {
        const inner = new FakeSttProvider();
        const transcribe = vi.spyOn(inner, 'transcribe').mockImplementationOnce(async () => {
          await firstRequest();
          throw down();
        });
        if (then === 'fails') transcribe.mockImplementationOnce(async () => { throw down(); });
        vi.spyOn(voice, 'sttProviderFor').mockReturnValue(new ResilientSttProvider(inner, null, { backoffMs: 0 }));
        return inner;
      };

      it('counts consent withdrawn while the retry waited as interrupted, not as the provider refusing its key', async () => {
        await allowCal(owner);
        resilient(async () => { expect((await owner.put('/api/cal/consent', { allow: false })).statusCode).toBe(200); });
        const res = await dictate(owner);
        expect(res.statusCode).toBe(403);
        expect(res.json()).toMatchObject({ error: { code: 'cal_consent_required' } });
        expect(await recorded(1)).toEqual([dictation('interrupted', null, null)]);
      });

      it('counts a client who left while the retry waited as interrupted, not as a provider failure', async () => {
        await allowCal(owner);
        let first!: () => void;
        const requested = new Promise<void>((resolve) => { first = resolve; });
        let leave!: () => void;
        const left = new Promise<void>((resolve) => { leave = resolve; });
        resilient(async () => { first(); await left; });
        const leaving = new AbortController();
        const body = new FormData();
        body.append('file', new Blob([new Uint8Array(tone)], { type: 'audio/wav' }), 'clip.wav');
        const sent = fetch(`${app.baseUrl}/api/clubs/${club.id}/dictation`, { method: 'POST', headers: { cookie: owner.cookieHeader, origin: app.baseUrl }, body, signal: leaving.signal }).catch((err: unknown) => err);
        await requested;
        leaving.abort();
        expect(await sent).toMatchObject({ name: 'AbortError' });
        await new Promise((resolve) => setTimeout(resolve, 50));
        leave();
        expect(await recorded(1)).toEqual([dictation('interrupted', null, null)]);
      });

      it('counts a transcription the retry rescued as answered, and one that failed twice as the provider’s failure with its class', async () => {
        await allowCal(owner);
        resilient(async () => undefined);
        expect((await dictate(owner)).statusCode).toBe(200);
        resilient(async () => undefined, 'fails');
        expect((await dictate(owner)).statusCode).toBe(502);
        expect(await recorded(2)).toEqual([dictation('answered', null, null), dictation('failed', 'stt', 'upstream_5xx')]);
      });
    });

    it('answers the member as before when the row cannot be written', async () => {
      await allowCal(owner);
      app.ctx.db.exec('DROP TABLE cal_voice_outcomes');
      const res = await dictate(owner);
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ text: 'Tell me about chapter one.' });
    });

    it('counts a request refused for the monthly budget, and one refused for the rate limit', async () => {
      await closeApp(app);
      app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake', CAL_MONTHLY_SPEND_CAP_USD: '1', CAL_RATE_LIMIT_PER_MINUTE: '2' });
      ({ owner, club } = await setupOwner(app));
      await allowCal(owner);
      expect((await dictate(owner)).statusCode).toBe(200);
      expect((await dictate(owner)).statusCode).toBe(200);
      expect((await dictate(owner)).statusCode).toBe(429);
      logCost(app.ctx.db, { clubId: club.id, userId: null, kind: 'voice_stt', provider: 'test', model: 'test', inputUnits: 0, outputUnits: 0, costUsd: 2 });
      const reader = await joinClub(app, club, 'Gina');
      await allowCal(reader);
      expect((await dictate(reader)).statusCode).toBe(402);
      expect((await recorded(4)).slice(2).map((r) => [r.outcome, r.error_stage, r.error_class])).toEqual([['failed', 'other', 'rate_limited'], ['failed', 'other', 'refused']]);
    });
  });

  describe('the owner can read the counts', () => {
    let admin: Client;
    beforeEach(async () => {
      await closeApp(app);
      app = await makeTestApp({ BOOKCLUB_INSTANCE_ADMIN_USER_IDS: ADMIN_ID, CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake' });
      ({ owner, club } = await setupOwner(app));
      createLocalUser(app.ctx.db, { id: ADMIN_ID, displayName: 'Cal operator', email: 'cal-operator@example.com', passwordHash: await hashPassword(PASSWORD) });
      admin = await signIn(app, 'cal-operator@example.com');
    });
    const seed = (daysAgo: number, outcome: string, extra: { stage?: string; errorClass?: string; stt?: string; tts?: string; cut?: string; surface?: string } = {}, times = 1) => {
      for (let n = 0; n < times; n += 1) {
        app.ctx.db.exec(
          'INSERT INTO cal_voice_outcomes (at, surface, outcome, error_stage, error_class, stt_provider, tts_provider, spoken_cut) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [Date.now() - daysAgo * DAY - 1000, extra.surface ?? 'turn', outcome, extra.stage ?? null, extra.errorClass ?? null, extra.stt ?? null, extra.tts ?? null, extra.cut ?? null],
        );
      }
    };

    it('is for the instance admin only', async () => {
      for (const [client, status] of [[app.client(), 401], [owner, 403]] as const) expect((await client.post(REPORT, {})).statusCode).toBe(status);
      const read = await admin.post(REPORT, {});
      expect(read.statusCode).toBe(200);
      expect(read.headers['cache-control']).toBe('private, no-store');
    });

    it('counts each outcome, each failure and each cut for the last 7 and 30 days', async () => {
      seed(1, 'answered', { stt: 'elevenlabs', tts: 'elevenlabs' }, 3);
      seed(2, 'answered', { stt: 'elevenlabs', tts: 'elevenlabs', cut: 'tokens' });
      seed(3, 'answered', { stt: 'elevenlabs', tts: 'elevenlabs', cut: 'characters' }, 2);
      seed(3, 'silent');
      seed(4, 'stopped', { stt: 'elevenlabs', tts: 'elevenlabs' });
      seed(5, 'interrupted', { stt: 'elevenlabs', tts: 'elevenlabs' }, 2);
      seed(2, 'failed', { stage: 'stt', errorClass: 'upstream_5xx', stt: 'elevenlabs', tts: 'elevenlabs' }, 2);
      seed(6, 'failed', { stage: 'tts', errorClass: 'timeout', stt: 'openai', tts: 'openai' });
      seed(6, 'failed', { stage: 'other', errorClass: 'upstream_5xx', stt: 'openai', tts: 'openai' });
      seed(1, 'failed', { surface: 'dictation', stage: 'stt', errorClass: 'refused', stt: 'elevenlabs' });
      // Older than a week, inside a month.
      seed(10, 'answered', { stt: 'elevenlabs', tts: 'elevenlabs' }, 4);
      seed(20, 'failed', { stage: 'tts', errorClass: 'timeout', stt: 'elevenlabs', tts: 'elevenlabs' }, 2);
      // Older than a month: in neither window.
      seed(31, 'failed', { stage: 'stt', errorClass: 'refused', stt: 'elevenlabs' }, 5);

      const report = await admin.json<CalVoiceOutcomeReport>(admin.post(REPORT, {}), 200);
      expect(report.retentionDays).toBe(90);
      expect(report.windows.map((w) => w.days)).toEqual([7, 30]);
      const [week, month] = report.windows;
      expect(week).toEqual({
        days: 7,
        total: 15,
        outcomes: { answered: 6, silent: 1, stopped: 1, interrupted: 2, failed: 5 },
        failures: [
          { surface: 'turn', stage: 'stt', errorClass: 'upstream_5xx', provider: 'elevenlabs', count: 2 },
          { surface: 'turn', stage: 'other', errorClass: 'upstream_5xx', provider: null, count: 1 },
          { surface: 'dictation', stage: 'stt', errorClass: 'refused', provider: 'elevenlabs', count: 1 },
          { surface: 'turn', stage: 'tts', errorClass: 'timeout', provider: 'openai', count: 1 },
        ],
        spokenCut: { tokens: 1, characters: 2 },
      });
      expect(month).toMatchObject({
        days: 30,
        total: 21,
        outcomes: { answered: 10, silent: 1, stopped: 1, interrupted: 2, failed: 7 },
        spokenCut: { tokens: 1, characters: 2 },
      });
      expect(month!.failures).toContainEqual({ surface: 'turn', stage: 'tts', errorClass: 'timeout', provider: 'elevenlabs', count: 2 });
    });

    it('gives the same counts from the queries docs/DEPLOY.md documents', () => {
      seed(1, 'answered', { stt: 'elevenlabs', tts: 'elevenlabs' }, 3);
      seed(2, 'failed', { stage: 'stt', errorClass: 'upstream_5xx', stt: 'elevenlabs', tts: 'elevenlabs' });
      seed(3, 'failed', { stage: 'tts', errorClass: 'timeout', stt: 'openai', tts: 'openai' }, 2);
      seed(20, 'failed', { stage: 'tts', errorClass: 'timeout', stt: 'openai', tts: 'openai' });
      const doc = readFileSync(path.join(FIXTURES, '..', 'docs/DEPLOY.md'), 'utf8');
      const section = doc.slice(doc.indexOf('### How voice turns ended'));
      const [week, failures] = [...section.matchAll(/```sql\n([\s\S]*?)```/g)].map((m) => m[1]!.split(';').map((q) => q.trim()).filter((q) => q.replace(/^--.*$/gm, '').trim())).flat();
      expect(app.ctx.db.all(week!)).toEqual([{ outcome: 'answered', turns: 3, pct: 50 }, { outcome: 'failed', turns: 3, pct: 50 }]);
      expect(app.ctx.db.all(failures!)).toEqual([
        { surface: 'turn', error_stage: 'tts', error_class: 'timeout', provider: 'openai', n: 3 },
        { surface: 'turn', error_stage: 'stt', error_class: 'upstream_5xx', provider: 'elevenlabs', n: 1 },
      ]);
    });

    it('answers with zeroes when nothing was recorded', async () => {
      const report = await admin.json<CalVoiceOutcomeReport>(admin.post(REPORT, {}), 200);
      expect(report.windows).toEqual([
        { days: 7, total: 0, outcomes: { answered: 0, silent: 0, stopped: 0, interrupted: 0, failed: 0 }, failures: [], spokenCut: { tokens: 0, characters: 0 } },
        { days: 30, total: 0, outcomes: { answered: 0, silent: 0, stopped: 0, interrupted: 0, failed: 0 }, failures: [], spokenCut: { tokens: 0, characters: 0 } },
      ]);
    });
  });
});
