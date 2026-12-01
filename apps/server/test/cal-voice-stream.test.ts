import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import { FakeTtsProvider } from '../src/cal/voice/fake';
import { NARRATOR_DEFAULTS, saveNarratorVoice } from '../src/cal/voice/narrator';
import { textForSpeech } from '../src/cal/voice/pipeline';
import { createBook } from '../src/repos/books';
import { type CalContentPart } from '../src/cal/types';
import { type Client, type TestApp, allowCal, closeApp, makeTestApp, setupOwner } from './helpers';

/**
 * Spoken a sentence at a time while the model is still writing (D347), over /ws/cal/voice, with the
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

/** A model that writes `steps` as they are given: a string is a delta, a promise is a wait. Its final message is the strings joined. */
function scriptModel(steps: readonly (string | Promise<void>)[]) {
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
      return { content: [{ type: 'text', text, citations: null }] as never, stop_reason: 'end_turn' as const, usage: { input_tokens: 10, output_tokens: 10 } as never };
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

describe('Cal voice turns spoken sentence by sentence (D347)', () => {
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
    expect(turn.frames.filter((f) => f.kind === 'json' && f.msg.type === 'clipStart').map((f) => (f as { raw: string }).raw)).toEqual([0, 1, 2, 3].map((seq) => JSON.stringify({ type: 'clipStart', seq })));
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
