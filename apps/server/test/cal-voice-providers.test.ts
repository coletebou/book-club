import { afterEach, describe, expect, it, vi } from 'vitest';
import { ElevenLabsSttProvider, ElevenLabsTtsProvider, elevenLabsCostPerChar } from '../src/cal/voice/elevenlabs';
import { OpenAiSttProvider, OpenAiTtsProvider, openAiCostPerChar } from '../src/cal/voice/openai';
import { CAL_VOICE, type TtsVoice } from '../src/cal/voice/types';

/**
 * Recorded-response tests for the two speech providers (D167): the responses below are written by hand from the
 * shapes ElevenLabs and OpenAI document for these endpoints, so no request leaves this machine, no key is used and
 * no recording of anyone's voice is kept. What they pin is what each provider sends and how it reads what comes back.
 */

interface Sent {
  readonly url: string;
  readonly init: RequestInit;
}

/** Replaces `fetch` with a queue of canned responses and a record of what was asked of it. */
function cannedFetch(...responses: (Response | Error)[]): Sent[] {
  const sent: Sent[] = [];
  const queue = [...responses];
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    sent.push({ url: input instanceof Request ? input.url : String(input), init });
    const next = queue.shift();
    if (!next) throw new Error('unexpected request');
    if (next instanceof Error) throw next;
    return next;
  });
  return sent;
}

/** A body that arrives in the pieces given, as a streamed synthesis does. */
function streamed(pieces: readonly number[][], init: ResponseInit = { status: 200, headers: { 'content-type': 'audio/mpeg' } }): Response {
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const piece of pieces) controller.enqueue(Uint8Array.from(piece));
      controller.close();
    },
  });
  return new Response(body, init);
}

async function collect(chunks: AsyncIterable<Uint8Array>): Promise<number[][]> {
  const out: number[][] = [];
  for await (const chunk of chunks) out.push([...chunk]);
  return out;
}

const clip = Uint8Array.from([1, 2, 3, 4]);
const headers = (init: RequestInit) => new Headers(init.headers);

afterEach(() => vi.unstubAllGlobals());

describe('ElevenLabs speech-to-text (Scribe)', () => {
  // The documented success body of POST /v1/speech-to-text: the transcript, its language and one entry per word.
  const scribe = {
    language_code: 'eng',
    language_probability: 0.98,
    text: 'Tell me about chapter one.',
    words: [
      { text: 'Tell', start: 0.1, end: 0.3, type: 'word', speaker_id: 'speaker_0' },
      { text: ' ', start: 0.3, end: 0.31, type: 'spacing', speaker_id: 'speaker_0' },
      { text: 'me', start: 0.31, end: 0.4, type: 'word', speaker_id: 'speaker_0' },
    ],
  };

  it('posts the clip as multipart form data with the key in xi-api-key, and returns the text', async () => {
    const sent = cannedFetch(Response.json(scribe));
    const result = await new ElevenLabsSttProvider('key-one').transcribe(clip, 'audio/webm;codecs=opus');

    expect(sent).toHaveLength(1);
    expect(sent[0]!.url).toBe('https://api.elevenlabs.io/v1/speech-to-text');
    expect(sent[0]!.init.method).toBe('POST');
    expect(headers(sent[0]!.init).get('xi-api-key')).toBe('key-one');
    const form = sent[0]!.init.body as FormData;
    expect(form.get('model_id')).toBe('scribe_v1');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio');
    expect(file.type).toBe('audio/webm;codecs=opus');
    expect([...new Uint8Array(await file.arrayBuffer())]).toEqual([1, 2, 3, 4]);
    expect(result.text).toBe('Tell me about chapter one.');
  });

  it('prices the clip by the duration it is told, else by its size at 16 kB a second', async () => {
    cannedFetch(Response.json(scribe), Response.json(scribe));
    const stt = new ElevenLabsSttProvider('key-one');
    expect((await stt.transcribe(clip, 'audio/wav', { durationSeconds: 90 })).costUsd).toBeCloseTo(1.5 * 0.04, 10);
    expect((await stt.transcribe(new Uint8Array(32_000), 'audio/wav')).costUsd).toBeCloseTo((2 / 60) * 0.04, 10);
  });

  it('refuses a rejected key with the status and what ElevenLabs said', async () => {
    cannedFetch(Response.json({ detail: { status: 'invalid_api_key', message: 'Invalid API key' } }, { status: 401 }));
    await expect(new ElevenLabsSttProvider('bad').transcribe(clip, 'audio/wav')).rejects.toThrow(/ElevenLabs STT failed: 401 .*invalid_api_key/);
  });

  it('refuses a validation failure (422) with the status', async () => {
    cannedFetch(Response.json({ detail: [{ loc: ['body', 'file'], msg: 'Field required', type: 'missing' }] }, { status: 422 }));
    await expect(new ElevenLabsSttProvider('k').transcribe(clip, 'audio/wav')).rejects.toThrow(/ElevenLabs STT failed: 422/);
  });

  it('hands the caller\'s signal to the request, so a barge-in stops the upload', async () => {
    const sent: Sent[] = [];
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
      sent.push({ url: input instanceof Request ? input.url : String(input), init });
      return new Promise<Response>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error), { once: true }));
    });
    const controller = new AbortController();
    const pending = new ElevenLabsSttProvider('k').transcribe(clip, 'audio/wav', { signal: controller.signal });
    controller.abort(new DOMException('barge-in', 'AbortError'));
    await expect(pending).rejects.toMatchObject({ name: 'AbortError' });
  });
});

describe('ElevenLabs text-to-speech', () => {
  const narrator: TtsVoice = {
    kind: 'narrator',
    provider: 'elevenlabs',
    voiceId: 'voice/with space',
    source: 'designed',
    narrator: 'A. Reader',
    settings: { stability: 0.4, similarityBoost: 0.8, style: 0.2, speed: 0.9, useSpeakerBoost: true, modelId: 'eleven_multilingual_v2', seed: 77, rate: 0.95 },
  };
  const controller = () => new AbortController();

  it('streams Cal\'s voice: the configured voice id, Flash v2.5, the measured settings and the fixed seed', async () => {
    const sent = cannedFetch(streamed([[0xff, 0xfb, 1], [2, 3], [4]]));
    const chunks = await collect(new ElevenLabsTtsProvider('key-one', 'george').speak('Hello there.', { signal: controller().signal }));

    expect(chunks).toEqual([[0xff, 0xfb, 1], [2, 3], [4]]);
    expect(sent[0]!.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/george/stream?output_format=mp3_44100_128');
    expect(sent[0]!.init.method).toBe('POST');
    const h = headers(sent[0]!.init);
    expect(h.get('xi-api-key')).toBe('key-one');
    expect(h.get('content-type')).toBe('application/json');
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      text: 'Hello there.',
      model_id: 'eleven_flash_v2_5',
      voice_settings: { stability: 0.5, similarity_boost: 0.75 },
      seed: 1,
    });
  });

  it('speaks a narrator\'s voice with its own id (escaped), settings, model and seed, and never the server voice id', async () => {
    const sent = cannedFetch(streamed([[1]]));
    await collect(new ElevenLabsTtsProvider('k', 'george').speak('Chapter one.', { signal: controller().signal, voice: narrator }));

    expect(sent[0]!.url).toBe('https://api.elevenlabs.io/v1/text-to-speech/voice%2Fwith%20space/stream?output_format=mp3_44100_128');
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({
      text: 'Chapter one.',
      model_id: 'eleven_multilingual_v2',
      voice_settings: { stability: 0.4, similarity_boost: 0.8, style: 0.2, speed: 0.9, use_speaker_boost: true },
      seed: 77,
    });
  });

  it('accepts Cal\'s voice and an ElevenLabs narrator', () => {
    const tts = new ElevenLabsTtsProvider('k', 'george');
    expect(tts.accepts(CAL_VOICE)).toBe(true);
    expect(tts.accepts(narrator)).toBe(true);
    expect(tts.outputMimeType).toBe('audio/mpeg');
  });

  it('refuses a rejected request with the status and what ElevenLabs said', async () => {
    cannedFetch(Response.json({ detail: { status: 'quota_exceeded', message: 'You have 0 credits remaining.' } }, { status: 401 }));
    await expect(collect(new ElevenLabsTtsProvider('k', 'george').speak('Hi.', { signal: controller().signal }))).rejects.toThrow(/ElevenLabs TTS failed: 401 .*quota_exceeded/);
  });

  it('refuses a success with no body', async () => {
    cannedFetch(new Response(null, { status: 200 }));
    await expect(collect(new ElevenLabsTtsProvider('k', 'george').speak('Hi.', { signal: controller().signal }))).rejects.toThrow(/ElevenLabs TTS failed: 200/);
  });

  it('passes the signal to the request, so a barge-in ends the synthesis', async () => {
    const sent = cannedFetch(streamed([[1]]));
    const stop = controller();
    await collect(new ElevenLabsTtsProvider('k', 'george').speak('Hi.', { signal: stop.signal }));
    stop.abort();
    expect(sent[0]!.init.signal!.aborted).toBe(true);
  });

  it('prices synthesis at $0.05 per thousand characters', () => {
    expect(elevenLabsCostPerChar() * 1000).toBeCloseTo(0.05, 10);
  });
});

describe('OpenAI speech-to-text', () => {
  it('posts the clip with a bearer key to gpt-transcribe, named by its type, and returns the text', async () => {
    const sent = cannedFetch(Response.json({ text: 'Where did we stop?', usage: { type: 'duration', seconds: 3 } }));
    const result = await new OpenAiSttProvider('sk-one').transcribe(clip, 'audio/webm;codecs=opus', { durationSeconds: 60 });

    expect(sent[0]!.url).toBe('https://api.openai.com/v1/audio/transcriptions');
    expect(sent[0]!.init.method).toBe('POST');
    expect(headers(sent[0]!.init).get('authorization')).toBe('Bearer sk-one');
    const form = sent[0]!.init.body as FormData;
    expect(form.get('model')).toBe('gpt-transcribe');
    const file = form.get('file') as File;
    expect(file.name).toBe('audio.webm');
    expect(file.type).toBe('audio/webm;codecs=opus');
    expect(result.text).toBe('Where did we stop?');
    expect(result.costUsd).toBeCloseTo(0.0045, 10);
  });

  it.each([
    ['audio/webm', 'audio.webm'],
    ['audio/wav', 'audio.wav'],
    ['audio/x-wav', 'audio.wav'],
    ['audio/mp4', 'audio.m4a'],
    ['audio/x-m4a', 'audio.m4a'],
    ['audio/ogg', 'audio.ogg'],
    ['audio/mpeg', 'audio.mp3'],
    ['application/octet-stream', 'audio.mp3'],
  ])('names a %s clip %s', async (mimeType, name) => {
    const sent = cannedFetch(Response.json({ text: 'x' }));
    await new OpenAiSttProvider('k').transcribe(clip, mimeType);
    expect(((sent[0]!.init.body as FormData).get('file') as File).name).toBe(name);
  });

  it('prices a clip of unknown length from its size at 16 kB a second', async () => {
    cannedFetch(Response.json({ text: 'x' }));
    expect((await new OpenAiSttProvider('k').transcribe(new Uint8Array(96_000), 'audio/wav')).costUsd).toBeCloseTo((6 / 60) * 0.0045, 10);
  });

  it('refuses a rejected request with the status and the error body OpenAI sent', async () => {
    cannedFetch(Response.json({ error: { message: 'Invalid file format.', type: 'invalid_request_error', param: 'file', code: 'invalid_value' } }, { status: 400 }));
    await expect(new OpenAiSttProvider('k').transcribe(clip, 'audio/wav')).rejects.toThrow(/OpenAI STT failed: 400 .*Invalid file format/);
  });

  it('refuses a rate limit (429) with the status', async () => {
    cannedFetch(Response.json({ error: { message: 'Rate limit reached.', type: 'requests', code: 'rate_limit_exceeded' } }, { status: 429 }));
    await expect(new OpenAiSttProvider('k').transcribe(clip, 'audio/wav')).rejects.toThrow(/OpenAI STT failed: 429/);
  });
});

describe('OpenAI text-to-speech', () => {
  it('streams mp3 from tts-1 with the default voice, in the pieces it arrives in', async () => {
    const sent = cannedFetch(streamed([[0x49, 0x44, 0x33], [5, 6], [7]]));
    const chunks = await collect(new OpenAiTtsProvider('sk-one').speak('Hello there.', { signal: new AbortController().signal }));

    expect(chunks).toEqual([[0x49, 0x44, 0x33], [5, 6], [7]]);
    expect(sent[0]!.url).toBe('https://api.openai.com/v1/audio/speech');
    expect(sent[0]!.init.method).toBe('POST');
    expect(headers(sent[0]!.init).get('authorization')).toBe('Bearer sk-one');
    expect(headers(sent[0]!.init).get('content-type')).toBe('application/json');
    expect(JSON.parse(sent[0]!.init.body as string)).toEqual({ model: 'tts-1', voice: 'alloy', input: 'Hello there.', response_format: 'mp3' });
  });

  it('speaks the voice it was set up with', async () => {
    const sent = cannedFetch(streamed([[1]]));
    await collect(new OpenAiTtsProvider('k', 'onyx').speak('Hi.', { signal: new AbortController().signal }));
    expect(JSON.parse(sent[0]!.init.body as string)).toMatchObject({ voice: 'onyx' });
  });

  it('speaks Cal\'s voice only: a narrator\'s ElevenLabs voice is not one it can speak', async () => {
    const tts = new OpenAiTtsProvider('k');
    const narrator: TtsVoice = { kind: 'narrator', provider: 'elevenlabs', voiceId: 'v', source: 'clone', narrator: 'N', settings: { stability: 0, similarityBoost: 0, style: 0, speed: 1, useSpeakerBoost: false, modelId: 'm', seed: 1, rate: 1 } };
    expect(tts.accepts(CAL_VOICE)).toBe(true);
    expect(tts.accepts(narrator)).toBe(false);
    expect(tts.outputMimeType).toBe('audio/mpeg');
  });

  it('refuses a rejected request with the status and the error body OpenAI sent', async () => {
    cannedFetch(Response.json({ error: { message: 'You exceeded your current quota.', type: 'insufficient_quota', code: 'insufficient_quota' } }, { status: 429 }));
    await expect(collect(new OpenAiTtsProvider('k').speak('Hi.', { signal: new AbortController().signal }))).rejects.toThrow(/OpenAI TTS failed: 429 .*insufficient_quota/);
  });

  it('passes the signal to the request, so a barge-in ends the synthesis', async () => {
    const sent = cannedFetch(streamed([[1]]));
    const stop = new AbortController();
    await collect(new OpenAiTtsProvider('k').speak('Hi.', { signal: stop.signal }));
    stop.abort();
    expect(sent[0]!.init.signal!.aborted).toBe(true);
  });

  it('prices synthesis at $15 per million characters', () => {
    expect(openAiCostPerChar() * 1_000_000).toBeCloseTo(15, 10);
  });
});
