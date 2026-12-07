import { mkdtemp, readdir, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { StreamedSpeech } from '../src/cal/voice/streamed-speech';
import { CachedTtsProvider } from '../src/cal/voice/tts-cache';
import { CAL_VOICE, type SpeakOptions, type TtsProvider, type TtsVoice } from '../src/cal/voice/types';

/**
 * The spoken-reply cache under barge-in (D223, D354): a reply is spoken a sentence at a time, and a sentence the
 * listener cut off is never kept, so a later hit is never half a sentence.
 */

/** A provider that speaks the pieces it is given, and notes each request. */
class ScriptedTts implements TtsProvider {
  readonly name = 'scripted';
  readonly model = 'scripted-1';
  readonly outputMimeType = 'audio/mpeg';
  readonly requests: string[] = [];
  /** Called as each piece goes out, with its index: a test cuts the speech off here. */
  onPiece: (index: number) => void | Promise<void> = () => undefined;
  /** Throws after this many pieces, as a connection that drops mid-sentence does. */
  failAfter: number | null = null;
  constructor(private readonly pieces: readonly number[][] = [[1, 2], [3, 4], [5, 6]]) {}
  accepts(): boolean {
    return true;
  }
  async *speak(text: string, _options: SpeakOptions): AsyncIterable<Uint8Array> {
    this.requests.push(text);
    for (const [index, piece] of this.pieces.entries()) {
      if (this.failAfter === index) throw new Error('connection reset');
      yield Uint8Array.from(piece);
      await this.onPiece(index);
    }
  }
}

async function cachedFiles(dir: string): Promise<string[]> {
  const files: string[] = [];
  for (const sub of await readdir(dir).catch(() => [] as string[])) {
    for (const name of await readdir(path.join(dir, sub))) files.push(name);
  }
  return files;
}

/** Reads a stream to its end, as a listener who stays does, and says what came. */
async function drain(chunks: AsyncIterable<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of chunks) out.push(...chunk);
  return out;
}

describe('the spoken-reply cache and barge-in', () => {
  let dir: string;
  let inner: ScriptedTts;
  let cache: CachedTtsProvider;
  const cacheOf = (provider: TtsProvider) => new CachedTtsProvider(provider, dir, { maxBytes: 1_000_000, maxAgeMs: 86_400_000, calVoiceId: 'george' });

  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), 'bookclub-tts-cache-'));
    inner = new ScriptedTts();
    cache = cacheOf(inner);
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it('keeps a sentence spoken to its end and serves the second request from disk without asking the provider', async () => {
    const stop = new AbortController();
    expect(await drain(cache.speak('Hello there.', { signal: stop.signal }))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await cachedFiles(dir)).toHaveLength(1);

    let hit = false;
    expect(await drain(cache.speak('Hello there.', { signal: stop.signal, onCacheHit: () => (hit = true) }))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(hit).toBe(true);
    expect(inner.requests).toEqual(['Hello there.']);
  });

  it('keeps nothing from a sentence the listener cut off by leaving it (the consumer stops reading)', async () => {
    const barge = new AbortController();
    for await (const _chunk of cache.speak('Hello there.', { signal: barge.signal })) {
      barge.abort();
      break;
    }
    expect(await cachedFiles(dir)).toEqual([]);

    // The next time the same words are asked for they are synthesised afresh, not served half spoken.
    expect(await drain(cache.speak('Hello there.', { signal: new AbortController().signal }))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(inner.requests).toEqual(['Hello there.', 'Hello there.']);
  });

  it('keeps nothing when the barge-in lands as the provider sends its last piece, even though every piece was read', async () => {
    const barge = new AbortController();
    inner.onPiece = (index) => {
      if (index === 2) barge.abort();
    };
    // A consumer that does not look at the signal reads the stream to its end: the cache still must not keep it.
    expect(await drain(cache.speak('Hello there.', { signal: barge.signal }))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(await cachedFiles(dir)).toEqual([]);
  });

  it('keeps nothing from a synthesis that failed part-way', async () => {
    inner.failAfter = 2;
    await expect(drain(cache.speak('Hello there.', { signal: new AbortController().signal }))).rejects.toThrow('connection reset');
    expect(await cachedFiles(dir)).toEqual([]);
  });

  it('serves a hit without being damaged when the listener cuts it off, and serves it whole to the next listener', async () => {
    await drain(cache.speak('Hello there.', { signal: new AbortController().signal }));
    const barge = new AbortController();
    for await (const _chunk of cache.speak('Hello there.', { signal: barge.signal })) {
      barge.abort();
    }
    expect(await cachedFiles(dir)).toHaveLength(1);
    expect(await drain(cache.speak('Hello there.', { signal: new AbortController().signal }))).toEqual([1, 2, 3, 4, 5, 6]);
    expect(inner.requests).toEqual(['Hello there.']);
  });

  it('keeps the voice apart: a narrator\'s copy of a sentence is not Cal\'s', async () => {
    const narrator: TtsVoice = { kind: 'narrator', provider: 'elevenlabs', voiceId: 'v1', source: 'clone', narrator: 'N', settings: { stability: 0.5, similarityBoost: 0.75, style: 0, speed: 1, useSpeakerBoost: true, modelId: 'm', seed: 3, rate: 1 } };
    const stop = new AbortController();
    await drain(cache.speak('Hello there.', { signal: stop.signal, voice: CAL_VOICE }));
    await drain(cache.speak('Hello there.', { signal: stop.signal, voice: narrator }));
    expect(await cachedFiles(dir)).toHaveLength(2);
    expect(inner.requests).toHaveLength(2);
  });

  describe('through the sentence-by-sentence speaker (D354)', () => {
    const speaker = (tts: TtsProvider, signal: AbortSignal, chunks: number[][] = []) =>
      new StreamedSpeech({
        tts,
        voice: CAL_VOICE,
        signal,
        verify: () => undefined,
        onStart: () => undefined,
        onClipStart: () => undefined,
        onChunk: (chunk) => chunks.push([...chunk]),
        onClipEnd: () => undefined,
        onEnd: () => undefined,
        onSynthesized: () => undefined,
      });

    it('keeps the sentences spoken before a barge-in and not the one it cut off', async () => {
      const barge = new AbortController();
      const heard: number[][] = [];
      const sentences = ['One.', 'Two.', 'Three.'];
      // Cut the speech off as the second sentence's first piece goes out.
      let spoken = 0;
      const tts = new ScriptedTts();
      tts.onPiece = (index) => {
        if (index === 0) spoken += 1;
        if (spoken === 2 && index === 0) barge.abort();
      };
      const speech = speaker(cacheOf(tts), barge.signal, heard);
      speech.offer(sentences);
      await speech.finish().catch(() => undefined);
      await speech.cancel();

      expect(tts.requests).toEqual(['One.', 'Two.']);
      // Exactly the whole first sentence is on disk; neither the cut one nor the one never begun.
      expect(await cachedFiles(dir)).toHaveLength(1);
      const again = new ScriptedTts();
      expect(await drain(cacheOf(again).speak('One.', { signal: new AbortController().signal }))).toEqual([1, 2, 3, 4, 5, 6]);
      expect(again.requests).toEqual([]);
      expect(await drain(cacheOf(again).speak('Two.', { signal: new AbortController().signal }))).toEqual([1, 2, 3, 4, 5, 6]);
      expect(again.requests).toEqual(['Two.']);
    });

    it('keeps nothing when the turn is cancelled while the first sentence is still being spoken', async () => {
      const tts = new ScriptedTts();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      let entered!: () => void;
      const inFlight = new Promise<void>((resolve) => { entered = resolve; });
      tts.onPiece = async (index) => {
        if (index !== 0) return;
        entered();
        await held;
      };
      const speech = speaker(cacheOf(tts), new AbortController().signal);
      speech.offer(['One.']);
      await inFlight;
      const cancelled = speech.cancel();
      release();
      await cancelled;
      expect(await cachedFiles(dir)).toEqual([]);
    });
  });
});
