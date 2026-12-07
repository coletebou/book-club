import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import { FakeSttProvider, FakeTtsProvider } from '../src/cal/voice/fake';
import { NARRATOR_DEFAULTS, saveNarratorVoice } from '../src/cal/voice/narrator';
import { runVoiceTurn, textForSpeech } from '../src/cal/voice/pipeline';
import { CHARACTERS_HAND_OFF, NO_ROOM_HAND_OFF, TOKENS_HAND_OFF } from '../src/cal/voice/spoken-cap';
import { StreamedSpeech } from '../src/cal/voice/streamed-speech';
import { CAL_VOICE } from '../src/cal/voice/types';
import { createBook } from '../src/repos/books';
import { type CalContentPart } from '../src/cal/types';
import { type Client, type TestApp, allowCal, closeApp, makeTestApp, setupOwner } from './helpers';

/**
 * Spoken a sentence at a time while the model is still writing (D354), over /ws/cal/voice, with the
 * stand-in speech-to-text and text-to-speech and a scripted model: the first audio before the model
 * is done, whole clips in order, nothing spoken that the finished reply does not say, a barge-in or
 * a revoked consent stopping further clips, and a client that did not ask getting today's messages.
 */

type Frame = { readonly kind: 'json'; readonly raw: string; readonly msg: { type: string; seq?: number; text?: string; outcome?: string; voice?: unknown } } | { readonly kind: 'audio'; readonly bytes: Buffer };

const gate = () => {
  let open!: () => void;
  const opened = new Promise<void>((resolve) => { open = resolve; });
  return { opened, open };
};

/**
 * A model that writes `steps` as they are given: a string is a delta, a promise is a wait. Its final message is the strings joined,
 * or `final` when given (a model whose stream and finished text differ), or it fails with `failure` once the steps are done.
 */
function scriptModel(steps: readonly (string | Promise<void>)[], options: { final?: string; failure?: Error; stopReason?: 'max_tokens' } = {}) {
  const model = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
  const state = { finished: false, started: 0 };
  model.mockImplementation(() => {
    state.started += 1;
    const listeners: ((delta: string) => void)[] = [];
    const final = (async () => {
      await new Promise((resolve) => setImmediate(resolve));
      let text = '';
      for (const step of steps) {
        if (typeof step === 'string') {
          text += step;
          listeners.forEach((listener) => listener(step));
          await new Promise((resolve) => setTimeout(resolve, 5));
        } else {
          await step;
        }
      }
      state.finished = true;
      if (options.failure) throw options.failure;
      if (options.final !== undefined) text = options.final;
      return { content: [{ type: 'text', text, citations: null }] as never, stop_reason: options.stopReason ?? ('end_turn' as const), usage: { input_tokens: 10, output_tokens: 10 } as never };
    })();
    final.catch(() => undefined);
    return { on: (_event: 'text', listener: (delta: string) => void) => { listeners.push(listener); }, finalMessage: () => final };
  });
  return state;
}

/** A model that answers in rounds: each writes its words, and all but the last then asks for the search tool. A round may wait before it writes. */
function scriptRounds(rounds: readonly { say: string; tool?: boolean; wait?: Promise<void> }[]) {
  let call = 0;
  vi.spyOn(DeterministicFakeChatModel.prototype, 'stream').mockImplementation(() => {
    const round = rounds[call++]!;
    const listeners: ((delta: string) => void)[] = [];
    const final = (async () => {
      await new Promise((resolve) => setImmediate(resolve));
      await round.wait;
      listeners.forEach((listener) => listener(round.say));
      await new Promise((resolve) => setTimeout(resolve, 5));
      const text = { type: 'text', text: round.say, citations: null };
      const tool = { type: 'tool_use', id: `tool-${call}`, name: 'search_library', input: { query: 'shelf' } };
      return { content: (round.tool ? [text, tool] : [text]) as never, stop_reason: round.tool ? ('tool_use' as const) : ('end_turn' as const), usage: { input_tokens: 10, output_tokens: 10 } as never };
    })();
    final.catch(() => undefined);
    return { on: (_event: 'text', listener: (delta: string) => void) => { listeners.push(listener); }, finalMessage: () => final };
  });
}

describe('Cal voice turns spoken sentence by sentence (D354)', () => {
  let app: TestApp;
  let owner: Client;
  let clubId: string;
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    app = await makeTestApp({ ANTHROPIC_API_KEY: 'test-key', CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '1000' });
    ({ owner, club: { id: clubId } } = await setupOwner(app));
    await allowCal(owner);
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    vi.restoreAllMocks();
    await closeApp(app);
  });

  const thread = async (bookId: string | null = null) => (await owner.json<{ id: string }>(owner.post(`/api/clubs/${clubId}/cal/conversations`, { bookId }), 201)).id;

  /** One push-to-talk turn on a new socket; `stream` is the start message's `streamSpeech`. */
  async function begin(conversationId: string, stream: boolean | undefined) {
    const ws = new WebSocket(`${app.baseUrl.replace(/^http/, 'ws')}/ws/cal/voice?clubId=${clubId}&conversationId=${conversationId}`, { headers: { cookie: owner.cookieHeader, origin: app.baseUrl } });
    sockets.push(ws);
    const frames: Frame[] = [];
    const waiting: { test: () => boolean; done: () => void }[] = [];
    ws.on('message', (data, isBinary) => {
      frames.push(isBinary ? { kind: 'audio', bytes: Buffer.from(data as Buffer) } : { kind: 'json', raw: (data as Buffer).toString(), msg: JSON.parse((data as Buffer).toString()) as never });
      for (const w of waiting.splice(0)) if (w.test()) w.done(); else waiting.push(w);
    });
    await new Promise<void>((resolve, reject) => { ws.once('open', resolve); ws.once('error', reject); });
    ws.send(JSON.stringify({ type: 'start', mimeType: 'audio/webm', ...(stream === undefined ? {} : { streamSpeech: stream }) }));
    ws.send(Buffer.from('pretend speech'));
    ws.send(JSON.stringify({ type: 'end' }));
    const types = () => frames.map((f) => (f.kind === 'json' ? f.msg.type : 'audio'));
    const until = (test: (types: string[], frames: Frame[]) => boolean, ms = 4000) => new Promise<void>((resolve, reject) => {
      const check = () => test(types(), frames);
      if (check()) return resolve();
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${types().join(' ')}`)), ms);
      waiting.push({ test: check, done: () => { clearTimeout(timer); resolve(); } });
    });
    return { ws, frames, types, until };
  }

  /** The clips of a finished (or cut) turn: each one's sequence number and the bytes between its markers. */
  const clipsOf = (frames: readonly Frame[]) => {
    const clips: { seq: number; bytes: Buffer; ended: boolean }[] = [];
    for (const f of frames) {
      if (f.kind === 'json' && f.msg.type === 'clipStart') clips.push({ seq: f.msg.seq!, bytes: Buffer.alloc(0), ended: false });
      else if (f.kind === 'audio') clips.at(-1)!.bytes = Buffer.concat([clips.at(-1)!.bytes, f.bytes]);
      else if (f.kind === 'json' && f.msg.type === 'clipEnd') clips.at(-1)!.ended = true;
    }
    return clips;
  };

  /** The spoken text is the stored reply's, up to whitespace. */
  const squash = (text: string) => text.replace(/\s+/g, '');
  const spokenTexts = (speak: { mock: { calls: unknown[][] } }) => speak.mock.calls.map((c) => c[0] as string);
  const speakSpy = () => vi.spyOn(FakeTtsProvider.prototype, 'speak');
  const storedText = async (id: string) => {
    const detail = await owner.json<{ messages: { role: string; content: CalContentPart[] }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    return textForSpeech(detail.messages.filter((m) => m.role === 'assistant').at(-1)!.content);
  };

  const THREE = ['That chapter opens with a quiet morning, and the narrator waits. ', 'Our heroine is bored and restless today. ', 'By the end she has decided to follow it.'];

  it('sends the first audio before the model has finished writing', async () => {
    const release = gate();
    const model = scriptModel([THREE[0]!, THREE[1]!, release.opened, THREE[2]!]);
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    try {
      await turn.until((types) => types.includes('clipEnd') || types.includes('turnDone'), 1500).catch(() => undefined);
      // The model is held after its second sentence: whatever has been heard so far came while it was still writing.
      expect(model.finished).toBe(false);
      expect(turn.types()).toContain('clipEnd');
    } finally {
      release.open();
    }
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['That chapter opens with a quiet morning,', 'and the narrator waits.', 'Our heroine is bored and restless today.', 'By the end she has decided to follow it.']);
  });

  it('sends speakingStart once, then whole clips numbered in order, then speakingEnd and turnDone', async () => {
    scriptModel(THREE);
    const turn = await begin(await thread(), true);
    await turn.until((types) => types.includes('turnDone'));
    const types = turn.types();
    const squeezed = types.filter((t, i) => !(t === 'audio' && types[i - 1] === 'audio'));
    expect(squeezed.filter((t) => t !== 'textDelta')).toEqual(['transcript', 'speakingStart', ...[0, 1, 2, 3].flatMap(() => ['clipStart', 'audio', 'clipEnd']), 'speakingEnd', 'turnDone']);
    const first = turn.frames.find((f) => f.kind === 'json' && f.msg.type === 'speakingStart');
    expect(first).toMatchObject({ raw: JSON.stringify({ type: 'speakingStart', voice: { kind: 'cal' }, mimeType: 'audio/wav' }) });
    // Each clip's start carries the words it is spoken from (D364).
    expect(turn.frames.filter((f) => f.kind === 'json' && f.msg.type === 'clipStart').map((f) => (f as { raw: string }).raw)).toEqual(
      ['That chapter opens with a quiet morning,', 'and the narrator waits.', 'Our heroine is bored and restless today.', 'By the end she has decided to follow it.'].map((text, seq) => JSON.stringify({ type: 'clipStart', seq, text })),
    );
    expect(turn.frames.filter((f) => f.kind === 'json' && f.msg.type === 'clipEnd').map((f) => (f as { raw: string }).raw)).toEqual([0, 1, 2, 3].map((seq) => JSON.stringify({ type: 'clipEnd', seq })));
    // Each clip is one complete file: a RIFF header whose length is the bytes the clip holds.
    const clips = clipsOf(turn.frames);
    expect(clips.map((c) => c.seq)).toEqual([0, 1, 2, 3]);
    for (const clip of clips) {
      expect(clip.ended).toBe(true);
      expect(clip.bytes.subarray(0, 4).toString()).toBe('RIFF');
      expect(clip.bytes.readUInt32LE(4) + 8).toBe(clip.bytes.length);
    }
  });

  it('puts on each clip’s start exactly the text it is synthesised from, and nothing the listener is not read (D364)', async () => {
    scriptModel(['The shelf has it [[cite:c-1]], and it opens quietly [1]. ', 'Dr. Who is 3.5 years old [2]. ', 'It ends here.']);
    const speak = speakSpy();
    const turn = await begin(await thread(), true);
    await turn.until((types) => types.includes('turnDone'));
    const shown = turn.frames.flatMap((f) => (f.kind === 'json' && f.msg.type === 'clipStart' ? [f.msg.text] : []));
    expect(shown).toEqual(spokenTexts(speak));
    expect(shown.join(' ')).toBe('The shelf has it, and it opens quietly. Dr. Who is 3.5 years old. It ends here.');
    // The raw model text (marker and all) goes only in the text deltas the client ignores for display; no clip carries it.
    expect(shown.join(' ')).not.toMatch(/\[|cite/);
  });

  it('speaks what the finished reply says: no citation marker, no footnote, nothing else', async () => {
    scriptModel(['The shelf has it [[cite:c-1]], and it opens quietly [1]. ', 'Dr. Who is 3.5 years old [2]. ', 'It ends here.']);
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('turnDone'));
    const spoken = spokenTexts(speak).join(' ');
    expect(spoken).not.toMatch(/\[|cite/);
    expect(squash(spoken)).toBe(squash(await storedText(id)));
    expect(spoken).toBe('The shelf has it, and it opens quietly. Dr. Who is 3.5 years old. It ends here.');
  });

  it('speaks a tool round’s opening words while the tool runs, and the answer after it', async () => {
    const release = gate();
    scriptRounds([{ say: 'Let me check the shelf.', tool: true }, { say: 'It is on the second shelf, I believe.', wait: release.opened }]);
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    try {
      await turn.until((types) => types.includes('clipEnd'), 1500).catch(() => undefined);
      expect(spokenTexts(speak)).toEqual(['Let me check the shelf.']);
      expect(turn.types()).toContain('clipEnd');
    } finally {
      release.open();
    }
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['Let me check the shelf.', 'It is on the second shelf, I believe.']);
    expect(squash(spokenTexts(speak).join(' '))).toBe(squash(await storedText(id)));
  });

  it('speaks the finished reply when the model gave its text without streaming it', async () => {
    // The stand-in model hands over its words only in the final message.
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['Let me check the shelf.', "I couldn't find anything about that in what you've read so far."]);
    expect(squash(spokenTexts(speak).join(' '))).toBe(squash(await storedText(id)));
    expect(clipsOf(turn.frames).map((c) => c.seq)).toEqual([0, 1]);
  });

  it('logs the cost of each synthesis and speaks every clip in the narrator’s voice', async () => {
    const ownerId = app.ctx.db.get<{ id: string }>('SELECT id FROM users LIMIT 1')!.id;
    const bookId = createBook(app.ctx.db, { clubId, title: 'Red Sky', author: 'P. Writer', createdBy: ownerId }).id;
    saveNarratorVoice(app.ctx.db, bookId, { narrator: 'Tim Example', designedVoiceId: 'DesignedVoice0000001', designDescription: 'A low English baritone.', settings: { speed: 0.88 } });
    scriptModel(THREE);
    const speak = speakSpy();
    const turn = await begin(await thread(bookId), true);
    await turn.until((types) => types.includes('turnDone'));
    const clips = clipsOf(turn.frames);
    expect(clips).toHaveLength(4);
    for (const clip of clips) expect(clip.bytes.toString('latin1')).toContain(`voice:DesignedVoice0000001:0.88`);
    expect(speak.mock.calls.every((c) => (c[1] as { voice?: { kind: string } }).voice?.kind === 'narrator')).toBe(true);
    expect(turn.frames.find((f) => f.kind === 'json' && f.msg.type === 'speakingStart')).toMatchObject({ msg: { voice: { kind: 'narrator', narrator: 'Tim Example', source: 'designed', rate: 1 } } });
    const costs = app.ctx.db.all<{ model: string; input_units: number }>("SELECT model, input_units FROM cal_cost_log WHERE kind = 'voice_tts' ORDER BY created_at, rowid");
    expect(costs).toEqual(spokenTexts(speak).map((text) => ({ model: NARRATOR_DEFAULTS.modelId, input_units: text.length })));
  });

  it('starts no clip after a barge-in, and the speech still ends', async () => {
    const release = gate();
    scriptModel([THREE[0]!, THREE[1]!, release.opened, THREE[2]!]);
    const speak = speakSpy();
    const turn = await begin(await thread(), true);
    try {
      await turn.until((types) => types.includes('clipEnd'));
      turn.ws.send(JSON.stringify({ type: 'bargeIn' }));
      await turn.until((types) => types.includes('turnDone'));
      const atAbort = speak.mock.calls.length;
      release.open();
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(speak.mock.calls.length).toBe(atAbort);
      const after = turn.types().slice(turn.types().lastIndexOf('speakingEnd'));
      expect(after).toEqual(['speakingEnd', 'turnDone']);
      expect(turn.types().filter((t) => t === 'speakingEnd')).toHaveLength(1);
      expect(turn.frames.filter((f) => f.kind === 'json' && f.msg.type === 'turnDone').map((f) => (f as { msg: { outcome?: string } }).msg.outcome)).toEqual(['aborted']);
      const clipStarts = turn.types().filter((t) => t === 'clipStart').length;
      await new Promise((resolve) => setTimeout(resolve, 100));
      expect(turn.types().filter((t) => t === 'clipStart')).toHaveLength(clipStarts);
    } finally {
      release.open();
    }
  });

  it('starts no further synthesis once Cal access is revoked mid-reply', async () => {
    const release = gate();
    scriptModel([THREE[0]!, THREE[1]!, release.opened, THREE[2]!]);
    const speak = speakSpy();
    const turn = await begin(await thread(), true);
    try {
      await turn.until((types) => types.includes('clipEnd'));
      const closed = new Promise<number>((resolve) => turn.ws.once('close', resolve));
      expect((await owner.put('/api/cal/consent', { allow: false })).statusCode).toBe(200);
      release.open();
      expect(await closed).toBe(4003);
      // A synthesis already under way when access ended may finish; none begins after it.
      const atClose = speak.mock.calls.length;
      await new Promise((resolve) => setTimeout(resolve, 150));
      expect(speak.mock.calls.length).toBe(atClose);
    } finally {
      release.open();
    }
  });

  it('sends the error as text does when speech fails after some of it, and keeps the reply', async () => {
    scriptModel(THREE);
    // oxlint-disable-next-line typescript/unbound-method -- called on the provider below
    const real = FakeTtsProvider.prototype.speak;
    let calls = 0;
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementation(function (this: FakeTtsProvider, text, options) {
      calls += 1;
      if (calls === 2) return { [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('provider down')) }) };
      return real.call(this, text, options);
    });
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('error'));
    const types = turn.types();
    expect(types.at(-1)).toBe('error');
    // The speech ends where it failed; the error follows once the reply is written and kept, as a failure after the text does.
    expect(types.indexOf('speakingEnd')).toBeGreaterThan(types.indexOf('clipEnd'));
    expect(types.indexOf('speakingEnd')).toBeLessThan(types.indexOf('error'));
    expect(types).not.toContain('turnDone');
    const detail = await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
  });

  it('stops speaking and sends the error when the model fails after some of the reply was spoken, and keeps no reply', async () => {
    const heard = gate();
    // The first sentence is spoken once the second begins; the model then fails, after the member has heard it.
    scriptModel([THREE[1]!, THREE[2]!, heard.opened], { failure: new Error('model down') });
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('clipEnd'));
    heard.open();
    await turn.until((types) => types.includes('error'));
    const types = turn.types();
    expect(types.slice(types.lastIndexOf('clipEnd'))).toEqual(['clipEnd', 'speakingEnd', 'error']);
    expect(types).not.toContain('turnDone');
    expect(spokenTexts(speak)).toEqual(['Our heroine is bored and restless today.']);
    const atError = speak.mock.calls.length;
    const framesAtError = turn.frames.length;
    await new Promise((resolve) => setTimeout(resolve, 150));
    // No clip starts after the failure, and nothing more is sent.
    expect(speak.mock.calls.length).toBe(atError);
    expect(turn.frames.length).toBe(framesAtError);
    expect(types.filter((t) => t === 'speakingEnd')).toHaveLength(1);
    const detail = await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages.map((m) => m.role)).toEqual(['user']);
    // The one synthesis that happened was paid for and logged, once, and no other was.
    const costs = app.ctx.db.all<{ model: string; input_units: number }>("SELECT model, input_units FROM cal_cost_log WHERE kind = 'voice_tts' ORDER BY created_at, rowid");
    expect(costs).toEqual([{ model: 'fake-tts', input_units: 'Our heroine is bored and restless today.'.length }]);
  });

  it('speaks only the rest of the reply once, when the streamed text covers only the start of it', async () => {
    const beginning = 'That chapter opens with a quiet morning. ';
    const whole = `${beginning}The narrator then waits for the reply. It ends here.`;
    scriptModel([beginning], { final: whole });
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['That chapter opens with a quiet morning.', 'The narrator then waits for the reply.', 'It ends here.']);
    expect(squash(spokenTexts(speak).join(' '))).toBe(squash(await storedText(id)));
    expect(clipsOf(turn.frames).map((c) => c.seq)).toEqual([0, 1, 2]);
  });

  it('speaks nothing more, and no second clip, when what is left of the reply has nothing to say', async () => {
    // A real stream: the whole reply was given as deltas, and the splitter drops a piece with no letter or digit in it. The stored
    // reply still ends with the emoji, so the finished text is longer than what was spoken: the rest is cut again and is silent.
    scriptModel(['Hello there my dear friend. ', '🙂']);
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['Hello there my dear friend.']);
    expect(clipsOf(turn.frames).map((c) => c.seq)).toEqual([0]);
    expect(await storedText(id)).toBe('Hello there my dear friend. 🙂');
  });

  it('adds nothing to what was heard when the finished reply parts ways with the streamed text', async () => {
    // A model that streams one thing and finishes with another breaks runChatTurn's guarantee that the deltas are the reply; the speech still never takes back or adds to what was said.
    scriptModel(['Hello there my dear friend. '], { final: 'Something else entirely is written here. And more.' });
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, true);
    await turn.until((types) => types.includes('turnDone'));
    expect(spokenTexts(speak)).toEqual(['Hello there my dear friend.']);
    expect(clipsOf(turn.frames).map((c) => c.seq)).toEqual([0]);
  });

  it('ends the turn cleanly, with no unhandled rejection, when closing the speech throws while the model is still writing', async () => {
    const release = gate();
    scriptModel([THREE[0]!, THREE[1]!, release.opened, THREE[2]!]);
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementation(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('provider down')) }) }));
    const ownerId = app.ctx.db.get<{ user_id: string }>("SELECT user_id FROM memberships WHERE club_id = ? AND role = 'owner'", [clubId])!.user_id;
    const conversationId = await thread();
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
    process.on('unhandledRejection', onUnhandled);
    const ended = vi.fn(() => { throw new Error('send failed'); });
    try {
      const outcome = runVoiceTurn({
        ctx: app.ctx, stt: new FakeSttProvider(), tts: new FakeTtsProvider(), clubId, userId: ownerId, conversationId, wholeSeries: false,
        audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', streamSpeech: true, signal: new AbortController().signal,
        onAudioChunk: () => undefined, onSpeakingEnd: ended,
      });
      outcome.catch(() => undefined);
      // The first clip fails and the speech closes (and its close throws) while the model is held mid-reply: nobody is waiting on the speech yet.
      await vi.waitFor(() => expect(ended).toHaveBeenCalledTimes(1), { timeout: 4000 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(unhandled).toEqual([]);
      release.open();
      // The turn ends with the failure that came first: the speech's, not the one from closing it.
      await expect(outcome).rejects.toThrow('provider down');
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(unhandled).toEqual([]);
    } finally {
      release.open();
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each([
    ['fast', 'claude-opus-5-5', 'fast'],
    ['standard', 'claude-opus-5-5', undefined],
    ['fast', 'anthropic.claude-opus-5-5', undefined],
    ['fast', 'claude-sonnet-5-5', undefined],
  ] as const)('asks the model for fast mode on a spoken turn only when it is configured and the model has it (CAL_VOICE_SPEED=%s, model %s) (D355)', async (speed, model, expected) => {
    scriptModel(['A short reply that is spoken.']);
    const stream = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
    const ownerId = app.ctx.db.get<{ user_id: string }>("SELECT user_id FROM memberships WHERE club_id = ? AND role = 'owner'", [clubId])!.user_id;
    await runVoiceTurn({
      ctx: app.ctx, config: { ...app.ctx.config, CAL_VOICE_SPEED: speed, CAL_MODEL: model }, stt: new FakeSttProvider(), tts: new FakeTtsProvider(), clubId, userId: ownerId, conversationId: await thread(), wholeSeries: false,
      audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', streamSpeech: true, signal: new AbortController().signal,
      onAudioChunk: () => undefined,
    });
    expect(stream.mock.calls.map(([params]) => (params as { speed?: string }).speed)).toEqual([expected]);
  });

  it.each([
    [{}, 2048],
    [{ CAL_EFFORT: 'low' }, 2048],
    [{ CAL_EFFORT: 'medium' }, 4096],
    [{ CAL_EFFORT: 'high' }, 8192],
    [{ CAL_EFFORT: 'xhigh' }, 12288],
    [{ CAL_EFFORT: 'max' }, 16000],
    [{ CAL_VOICE_MAX_OUTPUT_TOKENS: 1024 }, 1024],
    [{ CAL_EFFORT: 'max', CAL_VOICE_MAX_OUTPUT_TOKENS: 1024 }, 1024],
  ] as const)('caps each model request of a spoken turn at what the operator set, or else what the effort allows, with thinking kept (D357) (%j)', async (override, expected) => {
    scriptRounds([{ say: 'Let me check the shelf.', tool: true }, { say: 'It is on the second shelf.' }]);
    const stream = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
    const ownerId = app.ctx.db.get<{ user_id: string }>("SELECT user_id FROM memberships WHERE club_id = ? AND role = 'owner'", [clubId])!.user_id;
    await runVoiceTurn({
      ctx: app.ctx, config: { ...app.ctx.config, ...override }, stt: new FakeSttProvider(), tts: new FakeTtsProvider(), clubId, userId: ownerId, conversationId: await thread(), wholeSeries: false,
      audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', streamSpeech: true, signal: new AbortController().signal,
      onAudioChunk: () => undefined,
    });
    const requests = stream.mock.calls.map(([params]) => params as unknown as { max_tokens: number; thinking?: unknown });
    expect(requests.map((r) => r.max_tokens)).toEqual([expected, expected]);
    expect(requests.every((r) => (r.thinking as { type?: string } | undefined)?.type === 'adaptive')).toBe(true);
  });

  describe('a spoken reply has an upper bound (D357)', () => {
    const SENTENCES = [1, 2, 3, 4, 5, 6].map((n) => `Sentence number ${n} of this long reply is about ninety characters long, give or take a few more words.`);
    const LONG = SENTENCES.join(' ');
    const turnOf = async (config: Partial<typeof app.ctx.config>, streamSpeech: boolean, shown: string[] = []) => {
      const ownerId = app.ctx.db.get<{ user_id: string }>("SELECT user_id FROM memberships WHERE club_id = ? AND role = 'owner'", [clubId])!.user_id;
      const id = await thread();
      const result = await runVoiceTurn({
        ctx: app.ctx, config: { ...app.ctx.config, ...config }, stt: new FakeSttProvider(), tts: new FakeTtsProvider(), clubId, userId: ownerId, conversationId: id, wholeSeries: false,
        audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', streamSpeech, signal: new AbortController().signal,
        onTextDelta: (text) => shown.push(text),
        onAudioChunk: () => undefined,
      });
      return { result, id };
    };

    it('stops speaking a streamed reply at the character cap, says so once, and keeps the whole reply in the chat', async () => {
      scriptModel(SENTENCES.map((text) => `${text} `));
      const speak = speakSpy();
      const shown: string[] = [];
      const { result, id } = await turnOf({ CAL_VOICE_MAX_SPOKEN_CHARS: 400 }, true, shown);
      const spoken = spokenTexts(speak);
      expect(spoken.at(-1)).toBe(CHARACTERS_HAND_OFF);
      const body = spoken.slice(0, -1);
      expect(body.length).toBeGreaterThan(0);
      expect(body.join(' ').length).toBeLessThanOrEqual(400);
      // What was read is the start of the reply, in whole pieces, and the hand-off is the only thing added.
      expect(squash(LONG).startsWith(squash(body.join(' ')))).toBe(true);
      expect(spoken.filter((text) => text === CHARACTERS_HAND_OFF)).toHaveLength(1);
      expect(result).toMatchObject({ outcome: 'answered', spokenCut: 'characters' });
      // Where the voice stopped, in the reply the chat shows (U2 F11): just after the last sentence that was read.
      const stored = await storedText(id);
      expect(squash(stored.slice(0, (result as { spokenEnd?: number }).spokenEnd))).toBe(squash(body.join(' ')));
      // The chat shows all of it, and so does the stored reply.
      expect(shown.join('')).toBe(`${LONG} `);
      expect(squash(await storedText(id))).toBe(squash(LONG));
    });

    it('does not touch a reply that fits, however many pieces it has', async () => {
      scriptModel(SENTENCES.slice(0, 2).map((text) => `${text} `));
      const speak = speakSpy();
      const { result } = await turnOf({ CAL_VOICE_MAX_SPOKEN_CHARS: 400 }, true);
      expect(spokenTexts(speak).join(' ')).toBe(SENTENCES.slice(0, 2).join(' '));
      expect(result).toMatchObject({ outcome: 'answered' });
      expect(result).not.toHaveProperty('spokenCut');
      expect(result).not.toHaveProperty('spokenEnd');
    });

    it('cuts the whole-reply path at the last whole sentence that fits, with the hand-off in the same synthesis', async () => {
      scriptModel([LONG]);
      const speak = speakSpy();
      const { result, id } = await turnOf({ CAL_VOICE_MAX_SPOKEN_CHARS: 400 }, false);
      const spoken = spokenTexts(speak);
      expect(spoken).toHaveLength(1);
      expect(spoken[0]!.endsWith(` ${CHARACTERS_HAND_OFF}`)).toBe(true);
      const body = spoken[0]!.slice(0, -CHARACTERS_HAND_OFF.length - 1);
      expect(body.length).toBeLessThanOrEqual(400);
      expect(body.endsWith('words.')).toBe(true);
      expect(LONG.startsWith(body)).toBe(true);
      expect(result).toMatchObject({ outcome: 'answered', spokenCut: 'characters' });
      expect(squash(await storedText(id))).toBe(squash(LONG));
      expect((await storedText(id)).slice(0, (result as { spokenEnd?: number }).spokenEnd)).toBe(body);
      // The cost log counts what was synthesized: the cut text and the line.
      const costs = app.ctx.db.all<{ input_units: number }>("SELECT input_units FROM cal_cost_log WHERE kind = 'voice_tts'");
      expect(costs.map((c) => c.input_units)).toEqual([spoken[0]!.length]);
    });

    it('reads a reply that stopped for want of room up to its last whole sentence, then says so', async () => {
      scriptModel(['Here is the first part of it. ', 'Here is the second part. ', 'And the third was cu'], { stopReason: 'max_tokens' });
      const speak = speakSpy();
      const { result, id } = await turnOf({}, true);
      expect(spokenTexts(speak)).toEqual(['Here is the first part of it.', 'Here is the second part.', TOKENS_HAND_OFF]);
      expect(result).toMatchObject({ outcome: 'answered', spokenCut: 'tokens' });
      expect(squash(await storedText(id))).toBe(squash('Here is the first part of it. Here is the second part. And the third was cu'));
    });

    it('does the same on the whole-reply path', async () => {
      scriptModel(['Here is the first part of it. Here is the second part. And the third was cu'], { stopReason: 'max_tokens' });
      const speak = speakSpy();
      const { result } = await turnOf({}, false);
      expect(spokenTexts(speak)).toEqual([`Here is the first part of it. Here is the second part. ${TOKENS_HAND_OFF}`]);
      expect(result).toMatchObject({ spokenCut: 'tokens' });
    });

    it('speaks a reply that had no room for a sentence as one honest line, streamed or not', async () => {
      for (const stream of [true, false]) {
        scriptModel(['It was a dark and stormy'], { stopReason: 'max_tokens' });
        const speak = speakSpy();
        const { result } = await turnOf({}, stream);
        expect(spokenTexts(speak)).toEqual([NO_ROOM_HAND_OFF]);
        expect(result).toMatchObject({ spokenCut: 'tokens' });
        vi.restoreAllMocks();
      }
    });

    it('logs a turn that had no room for one whole sentence as its own case, with the effort and the cap', async () => {
      scriptModel(['It was a dark and stormy'], { stopReason: 'max_tokens' });
      const warn = vi.spyOn(app.ctx.log, 'warn');
      const info = vi.spyOn(app.ctx.log, 'info');
      await turnOf({ CAL_EFFORT: 'high' }, true);
      expect(warn).toHaveBeenCalledWith(expect.objectContaining({ effort: 'high', maxOutputTokens: 8192, spokenCut: 'tokens' }), expect.stringContaining('ran out of room'));
      expect(info.mock.calls.some(([, message]) => String(message).includes('cut short'))).toBe(false);
      // A turn cut after something was read is the ordinary case.
      vi.restoreAllMocks();
      scriptModel(['Here is the first part of it. And the second was cu'], { stopReason: 'max_tokens' });
      const quiet = vi.spyOn(app.ctx.log, 'warn');
      await turnOf({}, true);
      expect(quiet).not.toHaveBeenCalledWith(expect.anything(), expect.stringContaining('ran out of room'));
    });

    it('lets the hand-off and the end of the speech reach the listener while the model is still writing, and the turn finish when it does', async () => {
      // The socket route reads the app's own configuration, which a running app does not let a test change: a second app with a small cap.
      await closeApp(app);
      app = await makeTestApp({ ANTHROPIC_API_KEY: 'test-key', CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '1000', CAL_VOICE_MAX_SPOKEN_CHARS: '400' });
      ({ owner, club: { id: clubId } } = await setupOwner(app));
      await allowCal(owner);
      const release = gate();
      const model = scriptModel([...SENTENCES.map((text) => `${text} `), release.opened, 'And a last sentence that nobody hears. ']);
      const speak = speakSpy();
      const id = await thread();
      const turn = await begin(id, true);
      await turn.until((types) => types.includes('speakingEnd'));
      // The model has not finished, so the turn is not over, but everything the listener hears is.
      expect(model.finished).toBe(false);
      expect(turn.types()).not.toContain('turnDone');
      expect(spokenTexts(speak).at(-1)).toBe(CHARACTERS_HAND_OFF);
      // What a client with the sound off is shown is what is read, the hand-off line included, and not a word the model wrote after the cut (D364).
      const shown = turn.frames.flatMap((f) => (f.kind === 'json' && f.msg.type === 'clipStart' ? [f.msg.text] : []));
      expect(shown).toEqual(spokenTexts(speak));
      expect(shown.at(-1)).toBe(CHARACTERS_HAND_OFF);
      const clips = clipsOf(turn.frames);
      expect(clips.length).toBeGreaterThan(1);
      expect(clips.every((clip) => clip.ended)).toBe(true);
      release.open();
      await turn.until((types) => types.includes('turnDone'));
      expect(turn.types().filter((type) => type === 'speakingEnd')).toHaveLength(1);
      expect(turn.frames.find((f) => f.kind === 'json' && f.msg.type === 'turnDone')).toMatchObject({ msg: { outcome: 'answered', spokenCut: 'characters' } });
      // What the model wrote after the cut is stored and shown in the chat, and was not spoken.
      expect(squash(await storedText(id))).toBe(squash(`${LONG} And a last sentence that nobody hears.`));
      expect(spokenTexts(speak).join(' ')).not.toContain('nobody hears');
    });

    it('says one hand-off line when both caps meet', async () => {
      scriptModel(SENTENCES.map((text) => `${text} `), { stopReason: 'max_tokens' });
      const speak = speakSpy();
      const { result } = await turnOf({ CAL_VOICE_MAX_SPOKEN_CHARS: 400 }, true);
      const lines = spokenTexts(speak).filter((text) => text === CHARACTERS_HAND_OFF || text === TOKENS_HAND_OFF);
      expect(lines).toEqual([CHARACTERS_HAND_OFF]);
      expect(result).toMatchObject({ spokenCut: 'characters' });
    });

    it('sends the cut with turnDone over the socket, and nothing about it for a reply that was read whole', async () => {
      scriptModel(['Short and whole. ']);
      const whole = await begin(await thread(), true);
      await whole.until((types) => types.includes('turnDone'));
      const done = whole.frames.find((f) => f.kind === 'json' && f.msg.type === 'turnDone');
      expect(done).toMatchObject({ msg: { outcome: 'answered' } });
      expect(done?.kind === 'json' && done.raw).not.toContain('spokenCut');
      vi.restoreAllMocks();
      scriptModel(['Half of this one was cu'], { stopReason: 'max_tokens' });
      const cut = await begin(await thread(), true);
      await cut.until((types) => types.includes('turnDone'));
      expect(cut.frames.find((f) => f.kind === 'json' && f.msg.type === 'turnDone')).toMatchObject({ msg: { outcome: 'answered', spokenCut: 'tokens' } });
    });

    it('checks consent and access before the hand-off line, as before any clip', async () => {
      const verify = vi.fn();
      const { speech, events } = (() => {
        const events: string[] = [];
        const speech = new StreamedSpeech({
          tts: new FakeTtsProvider(), voice: CAL_VOICE, signal: new AbortController().signal, verify,
          onStart: () => events.push('start'), onClipStart: (seq) => events.push(`clipStart ${seq}`), onChunk: () => undefined,
          onClipEnd: (seq) => events.push(`clipEnd ${seq}`), onEnd: () => events.push('end'), onSynthesized: (text) => events.push(`said ${text}`),
          maxChars: 40, cutLine: CHARACTERS_HAND_OFF,
        });
        return { speech, events };
      })();
      speech.offer(['Twenty five characters.', 'This piece would pass the cap.', 'And so would this one.']);
      await speech.finish();
      expect(events.filter((e) => e.startsWith('said '))).toEqual(['said Twenty five characters.', `said ${CHARACTERS_HAND_OFF}`]);
      expect(verify).toHaveBeenCalledTimes(2);
      expect(speech.cut).toBe(true);
    });

    it('ends the speech as soon as the hand-off is spoken, without waiting for finish', async () => {
      const events: string[] = [];
      const speech = new StreamedSpeech({
        tts: new FakeTtsProvider(), voice: CAL_VOICE, signal: new AbortController().signal, verify: () => undefined,
        onStart: () => events.push('start'), onClipStart: (seq) => events.push(`clipStart ${seq}`), onChunk: () => undefined,
        onClipEnd: (seq) => events.push(`clipEnd ${seq}`), onEnd: () => events.push('end'), onSynthesized: () => undefined,
        maxChars: 40, cutLine: CHARACTERS_HAND_OFF,
      });
      speech.offer(['Twenty five characters.', 'This piece would pass the cap.']);
      // `finish` is not called: the model is still writing.
      await vi.waitFor(() => expect(events).toContain('end'));
      expect(events).toEqual(['start', 'clipStart 0', 'clipEnd 0', 'clipStart 1', 'clipEnd 1', 'end']);
      // Later pieces and lines are ignored, and finishing afterwards is quiet and does not end it twice.
      speech.offer(['Another whole sentence here.']);
      speech.append('A line.');
      await speech.finish();
      expect(events.filter((e) => e === 'end')).toHaveLength(1);
      expect(events.filter((e) => e.startsWith('clipStart'))).toHaveLength(2);
    });

    it('lets consent being withdrawn stop the hand-off like any other clip', async () => {
      let allowed = true;
      const events: string[] = [];
      const speech = new StreamedSpeech({
        tts: new FakeTtsProvider(), voice: CAL_VOICE, signal: new AbortController().signal,
        verify: () => { if (!allowed) throw new Error('consent withdrawn'); },
        onStart: () => undefined, onClipStart: () => undefined, onChunk: () => undefined, onClipEnd: () => undefined, onEnd: () => undefined,
        onSynthesized: (text) => { events.push(text); allowed = false; },
        maxChars: 40, cutLine: CHARACTERS_HAND_OFF,
      });
      speech.offer(['Twenty five characters.', 'This piece would pass the cap.']);
      await expect(speech.finish()).rejects.toThrow('consent withdrawn');
      expect(events).toEqual(['Twenty five characters.']);
    });
  });

  it('sends no fast mode through a configured gateway or base URL even when the model id matches, and counts that turn at the standard price (D355)', async () => {
    const ownerId = app.ctx.db.get<{ user_id: string }>("SELECT user_id FROM memberships WHERE club_id = ? AND role = 'owner'", [clubId])!.user_id;
    const run = async (config: Partial<typeof app.ctx.config>) => {
      scriptModel(['A short reply that is spoken.']);
      const stream = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
      await runVoiceTurn({
        ctx: app.ctx, config: { ...app.ctx.config, CAL_MODEL: 'claude-opus-5-5', ...config }, stt: new FakeSttProvider(), tts: new FakeTtsProvider(), clubId, userId: ownerId, conversationId: await thread(), wholeSeries: false,
        audio: new Uint8Array([1, 2, 3]), mimeType: 'audio/webm', streamSpeech: true, signal: new AbortController().signal,
        onAudioChunk: () => undefined,
      });
      const speeds = stream.mock.calls.map(([params]) => (params as { speed?: string }).speed);
      stream.mockRestore();
      return speeds;
    };
    // The same model id, the same setting, three routes: only the direct one has fast mode.
    expect(await run({ CAL_VOICE_SPEED: 'fast', ANTHROPIC_BASE_URL: undefined })).toEqual(['fast']);
    expect(await run({ CAL_VOICE_SPEED: 'fast', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8443' })).toEqual([undefined]);
    expect(await run({ CAL_VOICE_SPEED: 'standard', ANTHROPIC_BASE_URL: 'http://127.0.0.1:8443' })).toEqual([undefined]);
    const costs = app.ctx.db.all<{ cost_usd: number }>("SELECT cost_usd FROM cal_cost_log WHERE kind = 'chat' ORDER BY created_at, rowid").map((c) => c.cost_usd);
    expect(costs).toHaveLength(3);
    expect(costs[0]).toBeCloseTo(costs[2]! * 2, 10);
    expect(costs[1]).toBeCloseTo(costs[2]!, 10);
  });

  it.each([undefined, false])('gives a client that did not ask for streamed speech exactly today’s messages (streamSpeech: %s)', async (flag) => {
    scriptModel(['One reply in a single piece. And a second one follows here.']);
    const speak = speakSpy();
    const id = await thread();
    const turn = await begin(id, flag);
    await turn.until((types) => types.includes('turnDone'));
    const json = turn.frames.filter((f): f is Extract<Frame, { kind: 'json' }> => f.kind === 'json').map((f) => f.raw);
    const replyId = (JSON.parse(json.at(-1)!) as { replyId: string }).replyId;
    expect(json).toEqual([
      '{"type":"transcript","text":"Tell me about chapter one."}',
      '{"type":"textDelta","text":"One reply in a single piece. And a second one follows here."}',
      '{"type":"speakingStart","voice":{"kind":"cal"},"mimeType":"audio/wav"}',
      '{"type":"speakingEnd"}',
      `{"type":"turnDone","outcome":"answered","replyId":"${replyId}"}`,
    ]);
    // The audio between speakingStart and speakingEnd is the one file of the whole reply, as before.
    const audio = turn.frames.filter((f): f is Extract<Frame, { kind: 'audio' }> => f.kind === 'audio').map((f) => f.bytes);
    const file = Buffer.concat(audio);
    expect(file.subarray(0, 4).toString()).toBe('RIFF');
    expect(file.readUInt32LE(4) + 8).toBe(file.length);
    expect(spokenTexts(speak)).toEqual(['One reply in a single piece. And a second one follows here.']);
    expect(turn.types().findIndex((t) => t === 'audio')).toBe(turn.types().indexOf('speakingStart') + 1);
  });
});

describe('the speaker of a streamed reply (D354)', () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => { unhandled.push(reason); };
  beforeEach(() => {
    unhandled.length = 0;
    process.on('unhandledRejection', onUnhandled);
  });
  afterEach(() => {
    process.off('unhandledRejection', onUnhandled);
    vi.restoreAllMocks();
  });

  const speaker = (over: Partial<ConstructorParameters<typeof StreamedSpeech>[0]> = {}) => {
    const events: string[] = [];
    const speech = new StreamedSpeech({
      tts: new FakeTtsProvider(), voice: CAL_VOICE, signal: new AbortController().signal, verify: () => undefined,
      onStart: () => events.push('start'), onClipStart: (seq) => events.push(`clipStart ${seq}`), onChunk: () => undefined,
      onClipEnd: (seq) => events.push(`clipEnd ${seq}`), onEnd: () => events.push('end'), onSynthesized: () => undefined, ...over,
    });
    return { speech, events };
  };
  const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

  it('has no unhandled rejection when closing throws after a clip failed, and reports the clip’s failure', async () => {
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementation(() => ({ [Symbol.asyncIterator]: () => ({ next: () => Promise.reject(new Error('provider down')) }) }));
    const { speech } = speaker({ onEnd: () => { throw new Error('send failed'); } });
    speech.offer(['One piece to speak here.']);
    // Nobody has called finish yet, as when the model is still writing.
    await settle();
    expect(unhandled).toEqual([]);
    await expect(speech.finish()).rejects.toThrow('provider down');
    expect(unhandled).toEqual([]);
  });

  it('reports a closing that throws from finish, once, with no unhandled rejection', async () => {
    const { speech, events } = speaker({ onEnd: () => { throw new Error('send failed'); } });
    speech.offer(['One piece to speak here.']);
    await settle();
    expect(unhandled).toEqual([]);
    await expect(speech.finish()).rejects.toThrow('send failed');
    expect(events).toEqual(['start', 'clipStart 0', 'clipEnd 0']);
    expect(unhandled).toEqual([]);
  });

  it('cancels cleanly when closing throws', async () => {
    const { speech } = speaker({ onEnd: () => { throw new Error('send failed'); } });
    speech.offer(['One piece to speak here.']);
    await settle();
    await expect(speech.cancel()).resolves.toBeUndefined();
    expect(unhandled).toEqual([]);
  });

  it('has no unhandled rejection when the turn is aborted and closing throws', async () => {
    const abort = new AbortController();
    const { speech } = speaker({ signal: abort.signal, onEnd: () => { throw new Error('send failed'); } });
    speech.offer(['One piece to speak here.']);
    abort.abort();
    await settle();
    expect(unhandled).toEqual([]);
    await expect(speech.cancel()).resolves.toBeUndefined();
  });
});
