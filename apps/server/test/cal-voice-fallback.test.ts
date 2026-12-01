import { describe, expect, it } from 'vitest';
import { VoiceProviderError, type VoiceFailure, type VoiceStage } from '../src/cal/voice/errors';
import { ResilientSttProvider, ResilientTtsProvider } from '../src/cal/voice/resilient';
import { CAL_VOICE, type SpeakOptions, type SttProvider, type SttResult, type TtsProvider, type TtsVoice } from '../src/cal/voice/types';

/** A provider failure as the providers raise it. */
function failure(stage: VoiceStage, kind: 'down-retryable' | 'down-final' | 'timeout' | VoiceFailure, label = 'Some provider'): VoiceProviderError {
  const failure: VoiceFailure = kind === 'unclear' || kind === 'too_long' ? kind : 'down';
  return new VoiceProviderError(`${label} failed`, { stage, provider: label, failure, retryable: kind === 'down-retryable', timedOut: kind === 'timeout' });
}

type Step<T> = T | Error;

/** A speech-to-text provider that answers from a script, one entry per call. */
class ScriptedStt implements SttProvider {
  readonly model = 'scripted';
  calls = 0;
  constructor(readonly name: string, private readonly steps: Step<string>[]) {}
  async transcribe(): Promise<SttResult> {
    this.calls += 1;
    const step = this.steps.shift();
    if (step === undefined) throw new Error('scripted provider ran out of steps');
    if (step instanceof Error) throw step;
    return { text: step, costUsd: 0.5 };
  }
}

/** A text-to-speech provider that speaks from a script: each step is the pieces it sends, then an optional error. */
type Speech = { readonly pieces?: readonly number[][]; readonly error?: Error };
class ScriptedTts implements TtsProvider {
  readonly model = 'scripted';
  calls = 0;
  constructor(
    readonly name: string,
    private readonly steps: Speech[],
    readonly outputMimeType = 'audio/mpeg',
    private readonly speaksNarrators = true,
  ) {}
  accepts(voice: TtsVoice): boolean {
    return voice.kind === 'cal' || this.speaksNarrators;
  }
  async *speak(_text: string, options: SpeakOptions): AsyncIterable<Uint8Array> {
    this.calls += 1;
    const step = this.steps.shift();
    if (!step) throw new Error('scripted provider ran out of steps');
    for (const piece of step.pieces ?? []) yield Uint8Array.from(piece);
    if (step.error) throw step.error;
    if (options.signal.aborted) return;
  }
}

const options = (extra: Partial<SpeakOptions> = {}): SpeakOptions => ({ signal: new AbortController().signal, ...extra });
async function heard(chunks: AsyncIterable<Uint8Array>): Promise<number[]> {
  const out: number[] = [];
  for await (const chunk of chunks) out.push(...chunk);
  return out;
}
const narrator: TtsVoice = { kind: 'narrator', provider: 'elevenlabs', voiceId: 'v', source: 'clone', narrator: 'N', settings: { stability: 0, similarityBoost: 0, style: 0, speed: 1, useSpeakerBoost: false, modelId: 'm', seed: 1, rate: 1 } };

describe('speech-to-text retry and fallback (D358)', () => {
  const resilient = (primary: SttProvider, fallback: SttProvider | null = null) => new ResilientSttProvider(primary, fallback, { backoffMs: 0 });

  it('answers from the first provider when it works, and says which one answered', async () => {
    const primary = new ScriptedStt('elevenlabs', ['hello']);
    const result = await resilient(primary).transcribe(new Uint8Array(1), 'audio/wav');
    expect(result).toMatchObject({ text: 'hello', costUsd: 0.5, servedBy: { name: 'elevenlabs', model: 'scripted' } });
    expect(primary.calls).toBe(1);
  });

  it('asks the same provider once more after a 5xx or a broken connection, and no more than once', async () => {
    const recovers = new ScriptedStt('elevenlabs', [failure('stt', 'down-retryable'), 'second try']);
    expect((await resilient(recovers).transcribe(new Uint8Array(1), 'audio/wav')).text).toBe('second try');
    expect(recovers.calls).toBe(2);

    const stays = new ScriptedStt('elevenlabs', [failure('stt', 'down-retryable'), failure('stt', 'down-retryable'), 'never asked']);
    await expect(resilient(stays).transcribe(new Uint8Array(1), 'audio/wav')).rejects.toMatchObject({ failure: 'down' });
    expect(stays.calls).toBe(2);
  });

  it('turns to the second provider once the first has had its retry', async () => {
    const primary = new ScriptedStt('elevenlabs', [failure('stt', 'down-retryable'), failure('stt', 'down-retryable')]);
    const fallback = new ScriptedStt('openai', ['from the backup']);
    const result = await resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav');
    expect(result).toMatchObject({ text: 'from the backup', servedBy: { name: 'openai' } });
    expect([primary.calls, fallback.calls]).toEqual([2, 1]);
  });

  it.each([
    ['a timeout', 'timeout'],
    ['a refused key', 'down-final'],
  ] as const)('goes straight to the second provider after %s, without asking the first again', async (_name, kind) => {
    const primary = new ScriptedStt('elevenlabs', [failure('stt', kind), 'never asked']);
    const fallback = new ScriptedStt('openai', ['from the backup']);
    expect((await resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav')).text).toBe('from the backup');
    expect([primary.calls, fallback.calls]).toEqual([1, 1]);
  });

  it('does not retry a timeout even with no second provider: it already spent its time', async () => {
    const primary = new ScriptedStt('elevenlabs', [failure('stt', 'timeout'), 'never asked']);
    await expect(resilient(primary).transcribe(new Uint8Array(1), 'audio/wav')).rejects.toMatchObject({ timedOut: true });
    expect(primary.calls).toBe(1);
  });

  it.each(['unclear', 'too_long'] as const)('does not retry or hand a recording that came back %s to anyone else', async (kind) => {
    const primary = new ScriptedStt('elevenlabs', [failure('stt', kind)]);
    const fallback = new ScriptedStt('openai', ['never asked']);
    await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav')).rejects.toMatchObject({ failure: kind });
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
  });

  it('reports the first provider\'s failure when the second fails too, after the same bounded tries', async () => {
    const primary = new ScriptedStt('elevenlabs', [failure('stt', 'down-final', 'ElevenLabs STT')]);
    const fallback = new ScriptedStt('openai', [failure('stt', 'down-retryable', 'OpenAI STT'), failure('stt', 'down-retryable', 'OpenAI STT')]);
    await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav')).rejects.toMatchObject({ provider: 'ElevenLabs STT' });
    expect([primary.calls, fallback.calls]).toEqual([1, 2]);
  });

  it('leaves the listener\'s own abort alone: no retry and no second provider for a barge-in', async () => {
    const stop = new AbortController();
    const abort = new DOMException('barge-in', 'AbortError');
    const primary = new ScriptedStt('elevenlabs', [abort, 'never asked']);
    const fallback = new ScriptedStt('openai', ['never asked']);
    stop.abort(abort);
    await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav', { signal: stop.signal })).rejects.toBe(abort);
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
  });

  it('does not mistake a bug for a provider outage: an unclassified error is neither retried nor handed on', async () => {
    const primary = new ScriptedStt('elevenlabs', [new TypeError('x is undefined'), 'never asked']);
    const fallback = new ScriptedStt('openai', ['never asked']);
    await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav')).rejects.toThrow('x is undefined');
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
  });

  it('keeps the first provider\'s name, model and price for the logs of a call that fails', () => {
    const primary = Object.assign(new ScriptedStt('elevenlabs', []), { estimatedCostUsdPerMinute: 0.04 });
    const wrapped = resilient(primary, new ScriptedStt('openai', []));
    expect([wrapped.name, wrapped.model, wrapped.estimatedCostUsdPerMinute]).toEqual(['elevenlabs', 'scripted', 0.04]);
  });
});

describe('text-to-speech retry and fallback (D358)', () => {
  const resilient = (primary: TtsProvider, fallback: TtsProvider | null = null) => new ResilientTtsProvider(primary, fallback, { backoffMs: 0 });

  it('passes the audio through and says which provider spoke it, before the first piece', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ pieces: [[1, 2], [3]] }]);
    const order: string[] = [];
    const out: number[] = [];
    for await (const chunk of resilient(primary).speak('Hi.', options({ onProvider: (p) => order.push(`provider:${p.name}`) }))) {
      order.push('audio');
      out.push(...chunk);
    }
    expect(out).toEqual([1, 2, 3]);
    expect(order).toEqual(['provider:elevenlabs', 'audio', 'audio']);
  });

  it('asks the same provider once more when it fails before any audio, and no more than once', async () => {
    const recovers = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-retryable') }, { pieces: [[7]] }]);
    expect(await heard(resilient(recovers).speak('Hi.', options()))).toEqual([7]);
    expect(recovers.calls).toBe(2);

    const stays = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-retryable') }, { error: failure('tts', 'down-retryable') }, { pieces: [[9]] }]);
    await expect(heard(resilient(stays).speak('Hi.', options()))).rejects.toMatchObject({ stage: 'tts' });
    expect(stays.calls).toBe(2);
  });

  it('speaks with the second provider after the first has had its retry, and says so', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-retryable') }, { error: failure('tts', 'down-retryable') }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[5, 5]] }]);
    const spoke: string[] = [];
    expect(await heard(resilient(primary, fallback).speak('Hi.', options({ onProvider: (p) => spoke.push(p.name) })))).toEqual([5, 5]);
    expect(spoke).toEqual(['openai']);
    expect([primary.calls, fallback.calls]).toEqual([2, 1]);
  });

  it.each([
    ['a timeout', 'timeout'],
    ['a refused key', 'down-final'],
  ] as const)('goes straight to the second provider after %s', async (_name, kind) => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', kind) }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[4]] }]);
    expect(await heard(resilient(primary, fallback).speak('Hi.', options()))).toEqual([4]);
    expect([primary.calls, fallback.calls]).toEqual([1, 1]);
  });

  it('never retries or switches once audio has reached the listener: a failure part-way ends the clip', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ pieces: [[1, 1], [2]], error: failure('tts', 'down-retryable') }, { pieces: [[8]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[6]] }]);
    const out: number[] = [];
    await expect(
      (async () => {
        for await (const chunk of resilient(primary, fallback).speak('Hi.', options())) out.push(...chunk);
      })(),
    ).rejects.toMatchObject({ stage: 'tts' });
    expect(out).toEqual([1, 1, 2]);
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
  });

  it('does not speak a narrator\'s reply in another voice: the second provider is used only if it can speak that voice', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-final') }, { error: failure('tts', 'down-final') }]);
    const cannot = new ScriptedTts('openai', [{ pieces: [[6]] }], 'audio/mpeg', false);
    await expect(heard(resilient(primary, cannot).speak('Hi.', options({ voice: narrator })))).rejects.toMatchObject({ stage: 'tts' });
    expect(cannot.calls).toBe(0);
    // Cal's own voice is one it can speak.
    expect(await heard(resilient(primary, cannot).speak('Hi.', options({ voice: CAL_VOICE })))).toEqual([6]);
  });

  it('does not switch to a provider whose audio is another format than the one the client was told to expect', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-final') }]);
    const wav = new ScriptedTts('fake', [{ pieces: [[6]] }], 'audio/wav');
    await expect(heard(resilient(primary, wav).speak('Hi.', options()))).rejects.toMatchObject({ stage: 'tts' });
    expect(wav.calls).toBe(0);
  });

  it('leaves the listener\'s barge-in alone: no retry and no second provider', async () => {
    const stop = new AbortController();
    const abort = new DOMException('barge-in', 'AbortError');
    const primary = new ScriptedTts('elevenlabs', [{ error: abort }, { pieces: [[8]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[6]] }]);
    stop.abort(abort);
    await expect(heard(resilient(primary, fallback).speak('Hi.', { signal: stop.signal }))).rejects.toBe(abort);
    expect([primary.calls, fallback.calls]).toEqual([1, 0]);
  });

  it('keeps the first provider\'s identity, format and voices, and its fallback invisible to the pipeline', () => {
    const wrapped = resilient(new ScriptedTts('elevenlabs', [], 'audio/mpeg', true), new ScriptedTts('openai', [], 'audio/mpeg', false));
    expect([wrapped.name, wrapped.model, wrapped.outputMimeType]).toEqual(['elevenlabs', 'scripted', 'audio/mpeg']);
    expect(wrapped.accepts(narrator)).toBe(true);
  });
});
