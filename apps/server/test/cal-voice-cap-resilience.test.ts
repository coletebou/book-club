import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsTtsProvider } from '../src/cal/voice/elevenlabs';
import { VoiceProviderError } from '../src/cal/voice/errors';
import { OpenAiTtsProvider } from '../src/cal/voice/openai';
import { ResilientTtsProvider } from '../src/cal/voice/resilient';
import { CHARACTERS_HAND_OFF } from '../src/cal/voice/spoken-cap';
import { StreamedSpeech } from '../src/cal/voice/streamed-speech';
import { CAL_VOICE, type ProviderIdentity } from '../src/cal/voice/types';

/**
 * The spoken-turn bound (D357) and the provider resilience (D358) together: a retry or a second provider never speaks a
 * sentence twice, the hand-off line is a clip like any other (same deadline, retry and second provider), and the time the
 * speaker stays closed after the cap is no provider's wait. The real providers run against a scripted network, so no request
 * leaves this machine.
 */

const FIRST = 'Twenty five characters.';
const OVER = 'This piece would pass the cap.';
const CAP = 40;

type Answer = Response | Error | ((init: RequestInit) => Promise<Response>);
type Script = (text: string, nth: number) => Answer;

const mp3 = (...bytes: number[]) => new Response(Uint8Array.from(bytes), { status: 200 });
const status = (code: number) => new Response('scripted failure', { status: code });
/** Sends `first`, then breaks the connection. */
const breaksAfter = (first: number[]) => () => {
  let sent = false;
  return Promise.resolve(
    new Response(
      new ReadableStream<Uint8Array>({
        pull(controller) {
          if (sent) return controller.error(new Error('connection reset'));
          sent = true;
          controller.enqueue(Uint8Array.from(first));
        },
      }),
      { status: 200 },
    ),
  );
};
/** Never answers; ends with the signal's reason when the request is called off, as a real fetch does. */
const hangs = (init: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error), { once: true });
  });

function network(script: Script, requests: string[], label: string) {
  const seen = new Map<string, number>();
  return async (_input: Parameters<typeof fetch>[0], init: RequestInit = {}): Promise<Response> => {
    const sent = JSON.parse(init.body as string) as { text?: string; input?: string };
    const text = sent.text ?? sent.input ?? '';
    const nth = (seen.get(text) ?? 0) + 1;
    seen.set(text, nth);
    requests.push(`${label}:${text === CHARACTERS_HAND_OFF ? 'LINE' : text}#${nth}`);
    const answer = script(text, nth);
    if (answer instanceof Error) throw answer;
    return typeof answer === 'function' ? answer(init) : answer;
  };
}

interface Run {
  readonly speech: StreamedSpeech;
  readonly requests: string[];
  /** What each clip delivered to the listener, in order. */
  readonly clips: { seq: number; audio: number[] }[];
  readonly events: string[];
  readonly servedBy: (ProviderIdentity | undefined)[];
  readonly texts: string[];
}

function run(options: { el: Script; openai?: Script; timeoutMs?: number; backoffMs?: number; verify?: () => void }): Run {
  const requests: string[] = [];
  const el = new ElevenLabsTtsProvider('k', 'voice', network(options.el, requests, 'el'), options.timeoutMs ?? 5_000);
  const second = options.openai ? new OpenAiTtsProvider('k', 'alloy', { fetchImpl: network(options.openai, requests, 'oai'), timeoutMs: options.timeoutMs ?? 5_000 }) : null;
  const tts = new ResilientTtsProvider(el, second, { backoffMs: options.backoffMs ?? 0 });
  const clips: Run['clips'] = [];
  const events: string[] = [];
  const servedBy: Run['servedBy'] = [];
  const texts: string[] = [];
  const speech = new StreamedSpeech({
    tts, voice: CAL_VOICE, signal: new AbortController().signal, verify: options.verify ?? (() => undefined),
    onStart: () => events.push('start'),
    onClipStart: (seq) => { events.push(`clipStart ${seq}`); clips.push({ seq, audio: [] }); },
    onChunk: (chunk) => clips[clips.length - 1]!.audio.push(...chunk),
    onClipEnd: (seq) => events.push(`clipEnd ${seq}`),
    onEnd: () => events.push('end'),
    onSynthesized: (text, _cached, by) => { texts.push(text === CHARACTERS_HAND_OFF ? 'LINE' : text); servedBy.push(by); },
    maxChars: CAP, cutLine: CHARACTERS_HAND_OFF,
  });
  return { speech, requests, clips, events, servedBy, texts };
}

// A request that reaches the real network is a bug in the test.
beforeEach(() => vi.stubGlobal('fetch', () => Promise.reject(new Error('a test reached the real network'))));
afterEach(() => vi.unstubAllGlobals());

describe('the spoken-turn cap with a retry or a second provider pending (D357 with D358)', () => {
  it('speaks a sentence once when the cap is reached while it waits for its retry, then the hand-off line', async () => {
    const r = run({ backoffMs: 80, el: (text, nth) => (text === FIRST && nth === 1 ? status(503) : mp3(text === FIRST ? 1 : 9)) });
    r.speech.offer([FIRST]);
    // The first attempt has failed and the retry is waiting out its pause when the model writes past the cap.
    await vi.waitFor(() => expect(r.requests).toEqual([`el:${FIRST}#1`]));
    r.speech.offer([OVER, 'And this one too.']);
    expect(r.speech.cut).toBe(true);
    await r.speech.finish();
    expect(r.requests).toEqual([`el:${FIRST}#1`, `el:${FIRST}#2`, 'el:LINE#1']);
    expect(r.clips).toEqual([{ seq: 0, audio: [1] }, { seq: 1, audio: [9] }]);
    expect(r.events).toEqual(['start', 'clipStart 0', 'clipEnd 0', 'clipStart 1', 'clipEnd 1', 'end']);
    expect(r.texts).toEqual([FIRST, 'LINE']);
  });

  it('speaks a sentence once by the second provider when the cap is reached meanwhile, and the line by the first when it is back', async () => {
    const r = run({
      backoffMs: 40,
      el: (text) => (text === FIRST ? status(500) : mp3(9)),
      openai: () => mp3(5),
    });
    r.speech.offer([FIRST]);
    await vi.waitFor(() => expect(r.requests).toContain(`el:${FIRST}#1`));
    r.speech.offer([OVER]);
    await r.speech.finish();
    expect(r.requests).toEqual([`el:${FIRST}#1`, `el:${FIRST}#2`, `oai:${FIRST}#1`, 'el:LINE#1']);
    expect(r.clips).toEqual([{ seq: 0, audio: [5] }, { seq: 1, audio: [9] }]);
    expect(r.servedBy.map((by) => by?.name)).toEqual(['openai', 'elevenlabs']);
  });

  it('gives the hand-off line the same one retry', async () => {
    const r = run({ el: (text, nth) => (text === FIRST ? mp3(1) : nth === 1 ? status(429) : mp3(9)) });
    r.speech.offer([FIRST, OVER]);
    await r.speech.finish();
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1', 'el:LINE#2']);
    expect(r.clips).toEqual([{ seq: 0, audio: [1] }, { seq: 1, audio: [9] }]);
    expect(r.events.filter((e) => e === 'end')).toHaveLength(1);
  });

  it('gives the hand-off line the second provider, and logs the one that spoke it', async () => {
    const r = run({ el: (text) => (text === FIRST ? mp3(1) : status(503)), openai: () => mp3(5) });
    r.speech.offer([FIRST, OVER]);
    await r.speech.finish();
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1', 'el:LINE#2', 'oai:LINE#1']);
    expect(r.clips).toEqual([{ seq: 0, audio: [1] }, { seq: 1, audio: [5] }]);
    expect(r.servedBy.map((by) => by?.name)).toEqual(['elevenlabs', 'openai']);
  });

  it('gives the hand-off line the same deadline: a provider that stalls on it costs one wait, then the second provider speaks it', async () => {
    const r = run({ timeoutMs: 60, el: (text) => (text === FIRST ? mp3(1) : hangs), openai: () => mp3(5) });
    r.speech.offer([FIRST, OVER]);
    await r.speech.finish();
    // A timeout is not asked again: one request to the first provider, then the second.
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1', 'oai:LINE#1']);
    expect(r.clips[1]).toEqual({ seq: 1, audio: [5] });
  });

  it('never retries or switches a hand-off line that broke after some of it was heard, and ends the speech once', async () => {
    const r = run({ el: (text) => (text === FIRST ? mp3(1) : breaksAfter([9])), openai: () => mp3(5) });
    r.speech.offer([FIRST, OVER]);
    const error: unknown = await r.speech.finish().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(VoiceProviderError);
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1']);
    expect(r.clips).toEqual([{ seq: 0, audio: [1] }, { seq: 1, audio: [9] }]);
    // The sentence before it was heard whole and once; the line got no clipEnd, and the speech ended exactly once.
    expect(r.events).toEqual(['start', 'clipStart 0', 'clipEnd 0', 'clipStart 1', 'end']);
  });

  it('leaves the sentences already spoken alone when the hand-off line cannot be spoken by anyone', async () => {
    const r = run({ el: (text) => (text === FIRST ? mp3(1) : status(503)), openai: (text) => (text === FIRST ? mp3(5) : status(500)) });
    r.speech.offer([FIRST, OVER]);
    const error: unknown = await r.speech.finish().then(() => null, (e: unknown) => e);
    expect(error).toBeInstanceOf(VoiceProviderError);
    // The line went round both providers with their one retry each; the spoken sentence was never asked for again.
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1', 'el:LINE#2', 'oai:LINE#1', 'oai:LINE#2']);
    expect(r.clips).toEqual([{ seq: 0, audio: [1] }, { seq: 1, audio: [] }]);
    expect(r.events.filter((e) => e === 'end')).toHaveLength(1);
  });

  // Replaces "checks access and consent once per clip, the retry being part of its clip", which pinned the old behaviour:
  // a retry is a new request to a recipient, so it is checked like a new clip (review S1, D358).
  it('checks access and consent before each clip and again before the retry of the hand-off line', async () => {
    const verify = vi.fn();
    const r = run({ verify, el: (text, nth) => (text === FIRST ? mp3(1) : nth === 1 ? status(503) : mp3(9)) });
    r.speech.offer([FIRST, OVER]);
    await r.speech.finish();
    // One check per clip (the sentence, the line) and one before the line's retry.
    expect(verify).toHaveBeenCalledTimes(3);
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1', 'el:LINE#2']);
  });

  it('sends no retry when consent is withdrawn while the sentence waits to be asked again', async () => {
    let allowed = true;
    const r = run({ backoffMs: 80, verify: () => { if (!allowed) throw new Error('consent withdrawn'); }, el: (text, nth) => (nth === 1 ? status(503) : mp3(text === FIRST ? 1 : 9)) });
    r.speech.offer([FIRST]);
    await vi.waitFor(() => expect(r.requests).toEqual([`el:${FIRST}#1`]));
    allowed = false;
    await expect(r.speech.finish()).rejects.toThrow('consent withdrawn');
    expect(r.requests).toEqual([`el:${FIRST}#1`]);
  });

  it('sends nothing to the second provider when consent is withdrawn while the first one stalls', async () => {
    let allowed = true;
    const r = run({ timeoutMs: 120, verify: () => { if (!allowed) throw new Error('consent withdrawn'); }, el: () => hangs, openai: () => mp3(5) });
    r.speech.offer([FIRST]);
    await vi.waitFor(() => expect(r.requests).toEqual([`el:${FIRST}#1`]));
    allowed = false;
    await expect(r.speech.finish()).rejects.toThrow('consent withdrawn');
    expect(r.requests).toEqual([`el:${FIRST}#1`]);
    expect(r.clips).toEqual([{ seq: 0, audio: [] }]);
  });

  it('waits for a provider that stalled once in the turn, not on every sentence: one timeout, then the second provider for each', async () => {
    const r = run({ timeoutMs: 150, el: () => hangs, openai: (text) => mp3(text.length) });
    const sentences = ['One.', 'Two.', 'Three.', 'Four.', 'Five.'];
    const started = Date.now();
    r.speech.offer(sentences);
    await r.speech.finish();
    expect(r.requests).toEqual(['el:One.#1', ...sentences.map((text) => `oai:${text}#1`)]);
    expect(r.clips.map((c) => c.audio)).toEqual(sentences.map((text) => [text.length]));
    // One wait for the first provider's deadline, not five.
    expect(Date.now() - started).toBeLessThan(150 * 3);
  });

  it('forgets the stall when the turn ends: the next turn asks the first provider again', async () => {
    const first = run({ timeoutMs: 80, el: (text) => (text === 'One.' ? hangs : mp3(1)), openai: () => mp3(5) });
    first.speech.offer(['One.', 'Two.']);
    await first.speech.finish();
    expect(first.requests).toEqual(['el:One.#1', 'oai:One.#1', 'oai:Two.#1']);
    // A new speaker is a new turn, whatever provider it is given.
    const next = run({ timeoutMs: 80, el: () => mp3(1), openai: () => mp3(5) });
    next.speech.offer(['Two.']);
    await next.speech.finish();
    expect(next.requests).toEqual(['el:Two.#1']);
  });

  it('does not ask for the line when access is withdrawn after the cap is reached', async () => {
    let allowed = true;
    const r = run({ verify: () => { if (!allowed) throw new Error('consent withdrawn'); }, el: (text) => { allowed = false; return mp3(text === FIRST ? 1 : 9); } });
    r.speech.offer([FIRST, OVER]);
    await expect(r.speech.finish()).rejects.toThrow('consent withdrawn');
    expect(r.requests).toEqual([`el:${FIRST}#1`]);
  });

  it('counts no deadline against a provider while the speaker is closed after the cap and the model is still writing', async () => {
    const r = run({ timeoutMs: 60, el: (text) => mp3(text === FIRST ? 1 : 9), openai: () => mp3(5) });
    r.speech.offer([FIRST, OVER]);
    // finish() is not called: the model is still writing. The speech ends with the line, then stays quiet far past one deadline.
    await vi.waitFor(() => expect(r.events).toContain('end'));
    await new Promise((resolve) => setTimeout(resolve, 250));
    expect(r.requests).toEqual([`el:${FIRST}#1`, 'el:LINE#1']);
    expect(r.events).toEqual(['start', 'clipStart 0', 'clipEnd 0', 'clipStart 1', 'clipEnd 1', 'end']);
    // The model ends at last: no failure, nothing spoken again.
    await expect(r.speech.finish()).resolves.toBeUndefined();
    expect(r.requests).toHaveLength(2);
  });
});
