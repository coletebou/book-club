import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsSttProvider, ElevenLabsTtsProvider } from '../src/cal/voice/elevenlabs';
import { VoiceProviderError } from '../src/cal/voice/errors';
import { OpenAiSttProvider, OpenAiTtsProvider } from '../src/cal/voice/openai';
import { ResilientSttProvider, ResilientTtsProvider } from '../src/cal/voice/resilient';

type FetchImpl = typeof fetch;

/** A fetch that answers from a script, one entry per call: a Response, an Error to throw, or a function of the request. */
function scripted(...steps: (Response | Error | ((init: RequestInit) => Promise<Response>))[]): { fetch: FetchImpl; calls: RequestInit[] } {
  const calls: RequestInit[] = [];
  const queue = [...steps];
  const impl = async (_input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    calls.push(init);
    const step = queue.shift();
    if (!step) throw new Error('unexpected request');
    if (step instanceof Error) throw step;
    return typeof step === 'function' ? step(init) : step;
  };
  return { fetch: impl, calls };
}

/** Never answers; ends with the signal's reason when the request is called off, as a real fetch does. */
const hangs = (init: RequestInit): Promise<Response> =>
  new Promise((_resolve, reject) => {
    init.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error), { once: true });
  });

const clip = Uint8Array.from([1, 2, 3]);
const body = (status: number, text = 'nope') => new Response(text, { status });

async function failureOf(run: () => Promise<unknown>): Promise<VoiceProviderError> {
  const error = await run().then(() => null, (e: unknown) => e);
  expect(error).toBeInstanceOf(VoiceProviderError);
  return error as VoiceProviderError;
}

async function drain(chunks: AsyncIterable<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of chunks) out.push(...chunk);
  return out;
}

// Every provider here gets its own scripted fetch: a request that reaches the real one is a bug in the test.
beforeEach(() => vi.stubGlobal('fetch', () => Promise.reject(new Error('a test reached the real network'))));
afterEach(() => vi.unstubAllGlobals());

describe('speech-to-text failures say what went wrong', () => {
  const providers = {
    ElevenLabs: (fetchImpl: FetchImpl, timeoutMs = 5_000) => new ElevenLabsSttProvider('k', { fetchImpl, timeoutMs }),
    OpenAI: (fetchImpl: FetchImpl, timeoutMs = 5_000) => new OpenAiSttProvider('k', { fetchImpl, timeoutMs }),
  };

  describe.each(Object.entries(providers))('%s', (name, make) => {
    it.each([
      [500, 'down', true],
      [502, 'down', true],
      [503, 'down', true],
      [429, 'down', true],
      [408, 'down', true],
      [401, 'down', false],
      [403, 'down', false],
      [402, 'down', false],
      [400, 'unclear', false],
      [415, 'unclear', false],
      [422, 'unclear', false],
      [413, 'too_long', false],
    ] as const)('classes a %i answer as %s (worth one more try: %s)', async (status, failure, retryable) => {
      const { fetch: impl } = scripted(body(status));
      const error = await failureOf(() => make(impl).transcribe(clip, 'audio/wav'));
      expect(error).toMatchObject({ stage: 'stt', failure, retryable, status, timedOut: false });
      expect(error.message).toContain(`${name} STT failed: ${status}`);
    });

    it('classes a broken connection as down and worth one more try', async () => {
      const { fetch: impl } = scripted(new TypeError('fetch failed'));
      expect(await failureOf(() => make(impl).transcribe(clip, 'audio/wav'))).toMatchObject({ stage: 'stt', failure: 'down', retryable: true, timedOut: false });
    });

    it('gives up on a provider that does not answer within its deadline, and does not ask it again', async () => {
      const { fetch: impl, calls } = scripted(hangs);
      const started = Date.now();
      const error = await failureOf(() => make(impl, 40).transcribe(clip, 'audio/wav'));
      expect(error).toMatchObject({ stage: 'stt', failure: 'down', retryable: false, timedOut: true });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(calls).toHaveLength(1);
    });

    it('counts the deadline over the answer\'s body too, not only its first byte', async () => {
      const slowBody = async (init: RequestInit) =>
        new Response(new ReadableStream({ start: (controller) => init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true }) }), { status: 200 });
      const { fetch: impl } = scripted(slowBody);
      expect(await failureOf(() => make(impl, 40).transcribe(clip, 'audio/wav'))).toMatchObject({ failure: 'down', timedOut: true });
    });

    it('is cut short by the listener\'s own signal with that signal\'s reason, not as a provider failure', async () => {
      const { fetch: impl } = scripted(hangs);
      const stop = new AbortController();
      const pending = make(impl).transcribe(clip, 'audio/wav', { signal: stop.signal });
      stop.abort(new DOMException('barge-in', 'AbortError'));
      const error: unknown = await pending.then(() => null, (e: unknown) => e);
      expect(error).not.toBeInstanceOf(VoiceProviderError);
      expect(error).toMatchObject({ name: 'AbortError' });
    });
  });
});

describe('text-to-speech failures say what went wrong', () => {
  const providers = {
    ElevenLabs: (fetchImpl: FetchImpl, timeoutMs = 5_000) => new ElevenLabsTtsProvider('k', 'voice', fetchImpl, timeoutMs),
    OpenAI: (fetchImpl: FetchImpl, timeoutMs = 5_000) => new OpenAiTtsProvider('k', 'alloy', { fetchImpl, timeoutMs }),
  };
  const speak = (tts: ElevenLabsTtsProvider | OpenAiTtsProvider, signal = new AbortController().signal) => tts.speak('Hello.', { signal });

  /** A response that sends `first` at once and then nothing, ending with the request's signal. */
  const stalls = (first: number[]) => async (init: RequestInit) =>
    new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(Uint8Array.from(first));
          init.signal?.addEventListener('abort', () => controller.error(init.signal!.reason), { once: true });
        },
      }),
      { status: 200 },
    );

  describe.each(Object.entries(providers))('%s', (name, make) => {
    it.each([
      [500, true],
      [429, true],
      [401, false],
      [404, false],
    ] as const)('classes a %i answer as down (worth one more try: %s)', async (status, retryable) => {
      const { fetch: impl } = scripted(body(status));
      const error = await failureOf(() => drain(speak(make(impl))));
      expect(error).toMatchObject({ stage: 'tts', failure: 'down', retryable, status, timedOut: false });
      expect(error.message).toContain(`${name} TTS failed: ${status}`);
    });

    it('classes a broken connection as down and worth one more try', async () => {
      const { fetch: impl } = scripted(new TypeError('fetch failed'));
      expect(await failureOf(() => drain(speak(make(impl))))).toMatchObject({ stage: 'tts', failure: 'down', retryable: true });
    });

    it('gives up on a provider that sends nothing within its deadline', async () => {
      const { fetch: impl, calls } = scripted(hangs);
      const error = await failureOf(() => drain(speak(make(impl, 40))));
      expect(error).toMatchObject({ stage: 'tts', failure: 'down', retryable: false, timedOut: true });
      expect(calls).toHaveLength(1);
    });

    it('gives up on one that answers but sends no audio within its deadline', async () => {
      const silent = async (init: RequestInit) =>
        new Response(new ReadableStream({ start: (c) => init.signal?.addEventListener('abort', () => c.error(init.signal!.reason), { once: true }) }), { status: 200 });
      const { fetch: impl } = scripted(silent);
      expect(await failureOf(() => drain(speak(make(impl, 40))))).toMatchObject({ failure: 'down', timedOut: true });
    });

    it('lets what already arrived stand and then fails when the audio stalls part-way', async () => {
      const { fetch: impl } = scripted(stalls([9, 8]));
      const heard: number[] = [];
      const error = await failureOf(async () => {
        for await (const chunk of speak(make(impl, 40))) heard.push(...chunk);
      });
      expect(heard).toEqual([9, 8]);
      expect(error).toMatchObject({ stage: 'tts', failure: 'down', timedOut: true });
    });

    it('does not time the listener: a slow reader never trips the provider\'s deadline', async () => {
      const { fetch: impl } = scripted(async () => new Response(new ReadableStream({ start(c) { c.enqueue(Uint8Array.from([1])); c.enqueue(Uint8Array.from([2])); c.close(); } }), { status: 200 }));
      const heard: number[] = [];
      for await (const chunk of speak(make(impl, 60))) {
        await new Promise((resolve) => setTimeout(resolve, 150));
        heard.push(...chunk);
      }
      expect(heard).toEqual([1, 2]);
    });

    it('ends with the listener\'s own signal\'s reason when it is called off, not as a provider failure', async () => {
      const { fetch: impl } = scripted(hangs);
      const stop = new AbortController();
      const pending = drain(speak(make(impl), stop.signal));
      stop.abort(new DOMException('barge-in', 'AbortError'));
      const error: unknown = await pending.then(() => null, (e: unknown) => e);
      expect(error).not.toBeInstanceOf(VoiceProviderError);
      expect(error).toMatchObject({ name: 'AbortError' });
    });
  });
});

describe('the stated bounds hold at small deadlines (D358, S3)', () => {
  const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

  /** A synthesis whose headers come after `headersMs` and whose first piece comes `pieceMs` later, as a real fetch ends with the signal. */
  const slowStart = (headersMs: number, pieceMs: number) => async (init: RequestInit) => {
    await pause(headersMs);
    return new Response(
      new ReadableStream<Uint8Array>({
        start(controller) {
          const timer = setTimeout(() => {
            controller.enqueue(Uint8Array.from([7]));
            controller.close();
          }, pieceMs);
          init.signal?.addEventListener('abort', () => { clearTimeout(timer); controller.error(init.signal!.reason); }, { once: true });
        },
      }),
      { status: 200 },
    );
  };

  describe.each([
    ['ElevenLabs', (impl: FetchImpl, timeoutMs: number) => new ElevenLabsTtsProvider('k', 'voice', impl, timeoutMs)],
    ['OpenAI', (impl: FetchImpl, timeoutMs: number) => new OpenAiTtsProvider('k', 'alloy', { fetchImpl: impl, timeoutMs })],
  ] as const)('%s synthesis', (_name, make) => {
    it('runs one clock from the request to the first piece of audio, not one for each', async () => {
      // 80 ms to the headers and 80 ms more to the first piece, with 100 ms for the first audio: 160 ms in all is too slow.
      const { fetch: impl } = scripted(slowStart(80, 80));
      const error = await failureOf(() => drain(make(impl, 100).speak('Hello.', { signal: new AbortController().signal })));
      expect(error).toMatchObject({ stage: 'tts', timedOut: true });
    });

    it('still lets a start that is within the deadline through', async () => {
      const { fetch: impl } = scripted(slowStart(30, 30));
      expect(await drain(make(impl, 200).speak('Hello.', { signal: new AbortController().signal }))).toEqual([7]);
    });

    it('takes the shorter deadline it is handed for the first audio, and keeps its own for the pieces after', async () => {
      const { fetch: impl } = scripted(slowStart(0, 120));
      const error = await failureOf(() => drain(make(impl, 5_000).speak('Hello.', { signal: new AbortController().signal, firstAudioTimeoutMs: 40 })));
      expect(error).toMatchObject({ timedOut: true });
    });
  });

  describe.each([
    ['ElevenLabs', (impl: FetchImpl, timeoutMs: number) => new ElevenLabsSttProvider('k', { fetchImpl: impl, timeoutMs })],
    ['OpenAI', (impl: FetchImpl, timeoutMs: number) => new OpenAiSttProvider('k', { fetchImpl: impl, timeoutMs })],
  ] as const)('%s transcription', (_name, make) => {
    it('takes the shorter deadline it is handed', async () => {
      const { fetch: impl } = scripted(hangs);
      const started = Date.now();
      const error = await failureOf(() => make(impl, 5_000).transcribe(clip, 'audio/wav', { timeoutMs: 40 }));
      expect(error).toMatchObject({ timedOut: true });
      expect(Date.now() - started).toBeLessThan(1_000);
    });
  });

  /** Answers `status` after `ms`, unless the request is called off first, as a real fetch is. */
  const after = (ms: number, status: number) => (init: RequestInit) =>
    new Promise<Response>((resolve, reject) => {
      const timer = setTimeout(() => resolve(body(status)), ms);
      init.signal?.addEventListener('abort', () => { clearTimeout(timer); reject(init.signal!.reason as Error); }, { once: true });
    });

  it('takes at most the deadline for each provider to transcribe, a retry included: two providers, twice the deadline', async () => {
    // Each answers 503 after 190 ms with a 200 ms deadline. One try each would take 380 ms; asking each twice used to take 760 ms.
    const first = scripted(after(190, 503), after(190, 503));
    const second = scripted(after(190, 503), after(190, 503));
    const stt = new ResilientSttProvider(
      new ElevenLabsSttProvider('k', { fetchImpl: first.fetch, timeoutMs: 200 }),
      new OpenAiSttProvider('k', { fetchImpl: second.fetch, timeoutMs: 200 }),
      { backoffMs: 0, budgetMs: 200 },
    );
    const started = Date.now();
    await failureOf(() => stt.transcribe(clip, 'audio/wav'));
    expect(Date.now() - started).toBeLessThan(2 * 200 + 150);
  });

  it('takes at most the first-audio deadline for each provider to start speaking, a retry included', async () => {
    // The first provider fails at 240 ms of its 300 ms; its retry has the 60 ms left, which it does not meet. The second answers at once.
    const first = scripted(after(240, 503), hangs);
    const second = scripted(async () => new Response(Uint8Array.from([5]), { status: 200 }));
    const tts = new ResilientTtsProvider(
      new ElevenLabsTtsProvider('k', 'voice', first.fetch, 300),
      new OpenAiTtsProvider('k', 'alloy', { fetchImpl: second.fetch, timeoutMs: 300 }),
      { backoffMs: 0, budgetMs: 300, minRetryMs: 0 },
    );
    const started = Date.now();
    expect(await drain(tts.speak('Hello.', { signal: new AbortController().signal }))).toEqual([5]);
    expect(Date.now() - started).toBeLessThan(300 + 100);
    expect(first.calls).toHaveLength(2);
  });
});
