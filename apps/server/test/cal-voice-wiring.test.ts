import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { calDisclosure } from '../src/cal/consent';
import { loadConfig } from '../src/config';
import { sttProviderFor, ttsProviderFor } from '../src/cal/voice';
import { FakeSttProvider } from '../src/cal/voice/fake';
import { ResilientTtsProvider } from '../src/cal/voice/resilient';
import { CAL_VOICE } from '../src/cal/voice/types';
import { buildPrivacyPolicy, type PrivacyPolicy } from '../src/services/privacy-policy';

/**
 * How a configuration becomes the speech providers a turn uses (D358): the second provider only when the
 * operator names it (and so the privacy policy and the members' consent name it), the deadlines from settings,
 * and a fallback that is paid for, cached and logged as itself.
 */

let dataDir: string;
const configOf = (env: Record<string, string> = {}) => loadConfig({ NODE_ENV: 'test', DATA_DIR: dataDir, SCRYPT_LOG_N: '12', ANTHROPIC_API_KEY: 'a-test', CAL_EMBEDDING_PROVIDER: 'fake', ...env });
const both = { ELEVENLABS_API_KEY: 'el-test', OPENAI_API_KEY: 'sk-test' };

const ELEVENLABS_STT = 'https://api.elevenlabs.io/v1/speech-to-text';
const OPENAI_STT = 'https://api.openai.com/v1/audio/transcriptions';
const OPENAI_TTS = 'https://api.openai.com/v1/audio/speech';
const isElevenLabsTts = (url: string) => url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/');

/** Answers each request by its address, and keeps the list of addresses asked. */
function network(answer: (url: string) => Response | Promise<Response>): string[] {
  const asked: string[] = [];
  vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init: RequestInit = {}) => {
    const url = input instanceof Request ? input.url : String(input);
    asked.push(url);
    // As the real fetch does: a request that is called off ends with the signal's reason.
    const called = new Promise<never>((_resolve, reject) => init.signal?.addEventListener('abort', () => reject(init.signal!.reason as Error), { once: true }));
    return Promise.race([Promise.resolve(answer(url)), called]);
  });
  return asked;
}
const mp3 = (...bytes: number[]) => new Response(Uint8Array.from(bytes), { status: 200, headers: { 'content-type': 'audio/mpeg' } });
const down = () => new Response('unavailable', { status: 503 });
async function heard(chunks: AsyncIterable<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of chunks) out.push(...chunk);
  return out;
}
const stop = () => new AbortController().signal;

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'bookclub-voice-wiring-'));
  vi.stubGlobal('fetch', () => Promise.reject(new Error('a test reached the real network')));
});
afterEach(() => {
  vi.unstubAllGlobals();
  rmSync(dataDir, { recursive: true, force: true });
});

describe('the settings for retry, fallback and deadlines', () => {
  it('default to no second provider and the deadlines the providers carry', () => {
    const config = configOf();
    expect(config).toMatchObject({ CAL_STT_FALLBACK_PROVIDER: 'none', CAL_TTS_FALLBACK_PROVIDER: 'none', CAL_STT_TIMEOUT_SECONDS: 20, CAL_TTS_TIMEOUT_SECONDS: 10 });
  });

  it('take a provider, or none, and refuse anything else', () => {
    expect(configOf({ CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_TTS_FALLBACK_PROVIDER: 'elevenlabs' })).toMatchObject({ CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_TTS_FALLBACK_PROVIDER: 'elevenlabs' });
    expect(() => configOf({ CAL_STT_FALLBACK_PROVIDER: 'whisper' })).toThrow();
    expect(() => configOf({ CAL_TTS_TIMEOUT_SECONDS: '0' })).toThrow();
  });

  it('read an empty value as unset, as the other voice settings do', () => {
    expect(configOf({ CAL_STT_FALLBACK_PROVIDER: '', CAL_TTS_FALLBACK_PROVIDER: '', CAL_STT_TIMEOUT_SECONDS: '', CAL_TTS_TIMEOUT_SECONDS: '' })).toMatchObject({
      CAL_STT_FALLBACK_PROVIDER: 'none', CAL_TTS_FALLBACK_PROVIDER: 'none', CAL_STT_TIMEOUT_SECONDS: 20, CAL_TTS_TIMEOUT_SECONDS: 10,
    });
  });

  it('refuse a deadline too short for any provider to answer in', () => {
    expect(() => configOf({ CAL_STT_TIMEOUT_SECONDS: '0.5' })).toThrow();
    expect(() => configOf({ CAL_TTS_TIMEOUT_SECONDS: '0.001' })).toThrow();
    expect(configOf({ CAL_STT_TIMEOUT_SECONDS: '1', CAL_TTS_TIMEOUT_SECONDS: '1' })).toMatchObject({ CAL_STT_TIMEOUT_SECONDS: 1, CAL_TTS_TIMEOUT_SECONDS: 1 });
  });
});

describe('the speech-to-text a configuration builds', () => {
  it('asks the second provider only when the operator named it and it has a key', async () => {
    const asked = network((url) => (url === ELEVENLABS_STT ? down() : Response.json({ text: 'from openai' })));

    const unnamed = sttProviderFor(configOf(both))!;
    await expect(unnamed.transcribe(Uint8Array.of(1), 'audio/wav')).rejects.toMatchObject({ failure: 'down' });
    expect(asked.filter((u) => u === OPENAI_STT)).toEqual([]);

    const keyless = sttProviderFor(configOf({ ELEVENLABS_API_KEY: 'el-test', CAL_STT_FALLBACK_PROVIDER: 'openai' }))!;
    await expect(keyless.transcribe(Uint8Array.of(1), 'audio/wav')).rejects.toMatchObject({ failure: 'down' });
    expect(asked.filter((u) => u === OPENAI_STT)).toEqual([]);

    const named = sttProviderFor(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'openai' }))!;
    const result = await named.transcribe(Uint8Array.of(1), 'audio/wav');
    expect(result).toMatchObject({ text: 'from openai', servedBy: { name: 'openai', model: 'gpt-transcribe' } });
  });

  it('asks the configured provider twice, then the second once, for a service that keeps failing', async () => {
    const asked = network((url) => (url === ELEVENLABS_STT ? down() : Response.json({ text: 'from openai' })));
    await sttProviderFor(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'openai' }))!.transcribe(Uint8Array.of(1), 'audio/wav');
    expect(asked).toEqual([ELEVENLABS_STT, ELEVENLABS_STT, OPENAI_STT]);
  });

  it('ignores a second provider that is the first, and a fake one', () => {
    expect(sttProviderFor(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'elevenlabs' }))!.name).toBe('elevenlabs');
    expect(sttProviderFor(configOf({ CAL_STT_PROVIDER: 'fake', CAL_STT_FALLBACK_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' }))).toBeInstanceOf(FakeSttProvider);
  });

  it('gives up on a provider by the deadline in the settings', async () => {
    network(() => new Promise<Response>(() => undefined));
    // The shortest the settings allow is one second (the floor was added with the review fixes; this was 0.05 s before).
    const stt = sttProviderFor(configOf({ ELEVENLABS_API_KEY: 'el-test', CAL_STT_TIMEOUT_SECONDS: '1' }))!;
    const started = Date.now();
    await expect(stt.transcribe(Uint8Array.of(1), 'audio/wav')).rejects.toMatchObject({ timedOut: true });
    expect(Date.now() - started).toBeGreaterThanOrEqual(900);
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('counts the deadline over the provider\'s retry too: a retry has what is left of the second, not a new one', async () => {
    let first = true;
    const asked = network((url) => {
      if (url === OPENAI_STT) return Response.json({ text: 'from openai' });
      // The first answer is a 503 after 700 ms of a 2 s deadline; the retry then has what is left (about 1.05 s after the pause), and does not answer.
      if (first) {
        first = false;
        return new Promise<Response>((resolve) => setTimeout(() => resolve(down()), 700));
      }
      return new Promise<Response>(() => undefined);
    });
    const stt = sttProviderFor(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_STT_TIMEOUT_SECONDS: '2' }))!;
    const started = Date.now();
    expect(await stt.transcribe(Uint8Array.of(1), 'audio/wav')).toMatchObject({ text: 'from openai' });
    expect(asked).toEqual([ELEVENLABS_STT, ELEVENLABS_STT, OPENAI_STT]);
    expect(Date.now() - started).toBeLessThan(2_000 + 400);
  });

  it('sends no retry that would get less than half a second of the deadline, and goes to the second provider at once', async () => {
    let first = true;
    const asked = network((url) => {
      if (url === OPENAI_STT) return Response.json({ text: 'from openai' });
      if (first) {
        first = false;
        // 600 ms of a 1 s deadline, and the 250 ms pause: about 150 ms would be left, too little for any provider to answer in.
        return new Promise<Response>((resolve) => setTimeout(() => resolve(down()), 600));
      }
      return new Promise<Response>(() => undefined);
    });
    const stt = sttProviderFor(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_STT_TIMEOUT_SECONDS: '1' }))!;
    const started = Date.now();
    expect(await stt.transcribe(Uint8Array.of(1), 'audio/wav')).toMatchObject({ text: 'from openai' });
    expect(asked).toEqual([ELEVENLABS_STT, OPENAI_STT]);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('answers with no key as before: no provider', () => {
    expect(sttProviderFor(configOf())).toBeNull();
  });
});

describe('the text-to-speech a configuration builds', () => {
  const cached = () => readdirSync(path.join(dataDir, 'derived', 'tts-cache'), { recursive: true }).filter((f) => String(f).endsWith('.audio'));

  it('speaks with the second provider when the first is down, and says who spoke', async () => {
    const asked = network((url) => (isElevenLabsTts(url) ? down() : mp3(9, 9)));
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai' }))!;
    const spoke: string[] = [];
    expect(await heard(tts.speak('Hello there.', { signal: stop(), onProvider: (p) => spoke.push(p.name) }))).toEqual([9, 9]);
    expect(spoke).toEqual(['openai']);
    expect(asked.map((u) => (isElevenLabsTts(u) ? 'elevenlabs' : u === OPENAI_TTS ? 'openai' : u))).toEqual(['elevenlabs', 'elevenlabs', 'openai']);
  });

  it('keeps the second provider\'s audio under its own name, never as the first provider\'s voice', async () => {
    let elevenLabsUp = false;
    network((url) => (isElevenLabsTts(url) ? (elevenLabsUp ? mp3(1, 1) : down()) : mp3(9, 9)));
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai' }))!;
    expect(await heard(tts.speak('Hello there.', { signal: stop() }))).toEqual([9, 9]);
    expect(cached()).toHaveLength(1);

    // The first provider recovers: the same words are spoken by it, not served from the backup's copy.
    elevenLabsUp = true;
    expect(await heard(tts.speak('Hello there.', { signal: stop() }))).toEqual([1, 1]);
    expect(cached()).toHaveLength(2);
  });

  it('never changes the voice of a narrator\'s reply: the backup speaks only Cal', async () => {
    const asked = network((url) => (isElevenLabsTts(url) ? down() : mp3(9)));
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai' }))!;
    const narrator = { kind: 'narrator', provider: 'elevenlabs', voiceId: 'v', source: 'clone', narrator: 'N', settings: { stability: 0, similarityBoost: 0, style: 0, speed: 1, useSpeakerBoost: false, modelId: 'm', seed: 1, rate: 1 } } as const;
    await expect(heard(tts.speak('Hi.', { signal: stop(), voice: narrator }))).rejects.toMatchObject({ stage: 'tts' });
    expect(asked).not.toContain(OPENAI_TTS);
    expect(await heard(tts.speak('Hi.', { signal: stop(), voice: CAL_VOICE }))).toEqual([9]);
  });

  it('counts the first-audio deadline over the retry too', async () => {
    let first = true;
    const asked = network((url) => {
      if (url === OPENAI_TTS) return mp3(9);
      // A 503 after 700 ms of a 2 s deadline: the retry has what is left (about 1.05 s after the pause), and does not answer.
      if (first) {
        first = false;
        return new Promise<Response>((resolve) => setTimeout(() => resolve(down()), 700));
      }
      return new Promise<Response>(() => undefined);
    });
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai', CAL_TTS_TIMEOUT_SECONDS: '2', CAL_TTS_CACHE_MB: '0' }))!;
    const started = Date.now();
    expect(await heard(tts.speak('Hello there.', { signal: stop() }))).toEqual([9]);
    expect(asked.map((u) => (isElevenLabsTts(u) ? 'elevenlabs' : 'openai'))).toEqual(['elevenlabs', 'elevenlabs', 'openai']);
    expect(Date.now() - started).toBeLessThan(2_000 + 400);
  });

  it('sends no synthesis retry that would get less than half a second of the deadline', async () => {
    let first = true;
    const asked = network((url) => {
      if (url === OPENAI_TTS) return mp3(9);
      if (first) {
        first = false;
        return new Promise<Response>((resolve) => setTimeout(() => resolve(down()), 600));
      }
      return new Promise<Response>(() => undefined);
    });
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai', CAL_TTS_TIMEOUT_SECONDS: '1', CAL_TTS_CACHE_MB: '0' }))!;
    const started = Date.now();
    expect(await heard(tts.speak('Hello there.', { signal: stop() }))).toEqual([9]);
    expect(asked.map((u) => (isElevenLabsTts(u) ? 'elevenlabs' : 'openai'))).toEqual(['elevenlabs', 'openai']);
    expect(Date.now() - started).toBeLessThan(1_000);
  });

  it('keeps the first provider\'s identity for the client and the cost log', () => {
    const tts = ttsProviderFor(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai' }))!;
    expect([tts.name, tts.outputMimeType]).toEqual(['elevenlabs', 'audio/mpeg']);
  });

  it('leaves the fake provider as it is: it never fails, so it is not wrapped', () => {
    const tts = ttsProviderFor(configOf({ CAL_TTS_PROVIDER: 'fake', CAL_TTS_FALLBACK_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test' }))!;
    expect(tts.name).toBe('fake');
    expect(tts).not.toBeInstanceOf(ResilientTtsProvider);
  });
});

describe('who is told about a second provider', () => {
  const rowsOf = (policy: PrivacyPolicy) => policy.sections.flatMap((s) => s.blocks).flatMap((b) => (b.kind === 'table' ? b.rows : []));
  const rows = (env: Record<string, string>) => rowsOf(buildPrivacyPolicy(configOf({ ...both, ...env }), null));

  it('the privacy policy lists a named second provider, with what it would receive and when', () => {
    const backups = rows({ CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_TTS_FALLBACK_PROVIDER: 'openai' }).filter((r) => r.name === 'OpenAI');
    expect(backups.map((r) => r.purpose)).toEqual(['a backup for turning your speech into text', 'a backup for reading Cal’s answers aloud']);
    expect(backups[0]!.receives).toBe('the recording of what you say when you talk to Cal or dictate a draft (Book Club does not keep it), only when ElevenLabs cannot turn it into text');
    expect(backups[1]!.receives).toBe('the text of Cal’s spoken answers, only when ElevenLabs cannot speak them');
  });

  it('lists nothing extra for a second provider that is not in use: the same as the first, or without a key', () => {
    const base = rows({}).length;
    expect(rows({ CAL_STT_FALLBACK_PROVIDER: 'elevenlabs', CAL_TTS_FALLBACK_PROVIDER: 'elevenlabs' })).toHaveLength(base);
    const keyless = (env: Record<string, string>) => rowsOf(buildPrivacyPolicy(configOf({ ELEVENLABS_API_KEY: 'el-test', ...env }), null)).length;
    expect(keyless({ CAL_STT_FALLBACK_PROVIDER: 'openai', CAL_TTS_FALLBACK_PROVIDER: 'openai' })).toBe(keyless({}));
  });

  it('members are asked again when a second provider starts receiving their voice, and not when none does', () => {
    const none = calDisclosure(configOf(both)).version;
    expect(calDisclosure(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'none' })).version).toBe(none);
    expect(calDisclosure(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'elevenlabs' })).version).toBe(none);
    expect(calDisclosure(configOf({ ...both, CAL_STT_FALLBACK_PROVIDER: 'openai' })).version).not.toBe(none);
    expect(calDisclosure(configOf({ ...both, CAL_TTS_FALLBACK_PROVIDER: 'openai' })).version).not.toBe(none);
  });
});
