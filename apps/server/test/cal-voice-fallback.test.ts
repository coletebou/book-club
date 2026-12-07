import { describe, expect, it, vi } from 'vitest';
import { VoiceProviderError, type VoiceFailure, type VoiceStage } from '../src/cal/voice/errors';
import { ResilientSttProvider, ResilientTtsProvider } from '../src/cal/voice/resilient';
import { CAL_VOICE, newSpeechTurn, type SpeakOptions, type SttProvider, type SttResult, type TtsProvider, type TtsVoice } from '../src/cal/voice/types';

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

/*
 * Review fixes to D358: a new attempt re-checks the turn, a stalled provider is not waited for twice in a turn, and a
 * provider's budget covers its retry.
 */

const withdrawn = new Error('consent withdrawn');
const delay = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('a retry or the second provider re-checks the turn first (D358, S1)', () => {
  describe('speech-to-text', () => {
    const resilient = (primary: SttProvider, fallback: SttProvider | null = null) => new ResilientSttProvider(primary, fallback, { backoffMs: 0 });

    it('does not ask before the first request, nor when the first request answers', async () => {
      const beforeAttempt = vi.fn();
      await resilient(new ScriptedStt('elevenlabs', ['hello'])).transcribe(new Uint8Array(1), 'audio/wav', { beforeAttempt });
      expect(beforeAttempt).not.toHaveBeenCalled();
    });

    it('asks before the retry and again before the second provider, and sends both when it allows them', async () => {
      const beforeAttempt = vi.fn();
      const primary = new ScriptedStt('elevenlabs', [failure('stt', 'down-retryable'), failure('stt', 'down-retryable')]);
      const fallback = new ScriptedStt('openai', ['from the backup']);
      await resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav', { beforeAttempt });
      expect(beforeAttempt).toHaveBeenCalledTimes(2);
      expect([primary.calls, fallback.calls]).toEqual([2, 1]);
    });

    it('sends no retry when the turn is no longer allowed, and ends with what the check threw', async () => {
      const primary = new ScriptedStt('elevenlabs', [failure('stt', 'down-retryable'), 'never asked']);
      const fallback = new ScriptedStt('openai', ['never asked']);
      const beforeAttempt = vi.fn(() => { throw withdrawn; });
      await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav', { beforeAttempt })).rejects.toBe(withdrawn);
      expect([primary.calls, fallback.calls]).toEqual([1, 0]);
    });

    it('sends nothing to the second provider when the turn is no longer allowed', async () => {
      const primary = new ScriptedStt('elevenlabs', [failure('stt', 'timeout')]);
      const fallback = new ScriptedStt('openai', ['never asked']);
      await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav', { beforeAttempt: () => { throw withdrawn; } })).rejects.toBe(withdrawn);
      expect([primary.calls, fallback.calls]).toEqual([1, 0]);
    });

    it('stops the second provider\'s own retry too, and reports the check, not the first provider\'s failure', async () => {
      let allowed = true;
      const primary = new ScriptedStt('elevenlabs', [failure('stt', 'down-final')]);
      const fallback = new ScriptedStt('openai', [failure('stt', 'down-retryable'), 'never asked']);
      const beforeAttempt = () => {
        // The switch is allowed; the retry on the second provider is not.
        if (primary.calls === 1 && fallback.calls === 1) allowed = false;
        if (!allowed) throw withdrawn;
      };
      await expect(resilient(primary, fallback).transcribe(new Uint8Array(1), 'audio/wav', { beforeAttempt })).rejects.toBe(withdrawn);
      expect([primary.calls, fallback.calls]).toEqual([1, 1]);
    });
  });

  describe('text-to-speech', () => {
    const resilient = (primary: TtsProvider, fallback: TtsProvider | null = null) => new ResilientTtsProvider(primary, fallback, { backoffMs: 0 });

    it('does not ask before the first request', async () => {
      const beforeAttempt = vi.fn();
      await heard(resilient(new ScriptedTts('elevenlabs', [{ pieces: [[1]] }])).speak('Hi.', options({ beforeAttempt })));
      expect(beforeAttempt).not.toHaveBeenCalled();
    });

    it('asks before the retry and again before the second provider', async () => {
      const beforeAttempt = vi.fn();
      const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-retryable') }, { error: failure('tts', 'down-retryable') }]);
      const fallback = new ScriptedTts('openai', [{ pieces: [[5]] }]);
      expect(await heard(resilient(primary, fallback).speak('Hi.', options({ beforeAttempt })))).toEqual([5]);
      expect(beforeAttempt).toHaveBeenCalledTimes(2);
    });

    it('sends no retry when the turn is no longer allowed', async () => {
      const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-retryable') }, { pieces: [[8]] }]);
      const fallback = new ScriptedTts('openai', [{ pieces: [[6]] }]);
      await expect(heard(resilient(primary, fallback).speak('Hi.', options({ beforeAttempt: () => { throw withdrawn; } })))).rejects.toBe(withdrawn);
      expect([primary.calls, fallback.calls]).toEqual([1, 0]);
    });

    it('sends nothing to the second provider when the turn is no longer allowed', async () => {
      const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'timeout') }]);
      const fallback = new ScriptedTts('openai', [{ pieces: [[6]] }]);
      await expect(heard(resilient(primary, fallback).speak('Hi.', options({ beforeAttempt: () => { throw withdrawn; } })))).rejects.toBe(withdrawn);
      expect([primary.calls, fallback.calls]).toEqual([1, 0]);
    });
  });
});

describe('a provider that stalled is not waited for again in the same turn (D358, S2)', () => {
  const resilient = (primary: TtsProvider, fallback: TtsProvider | null) => new ResilientTtsProvider(primary, fallback, { backoffMs: 0 });

  it('sends the turn\'s later sentences straight to the second provider', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'timeout') }, { pieces: [[1]] }, { pieces: [[1]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[5]] }, { pieces: [[5]] }, { pieces: [[5]] }]);
    const tts = resilient(primary, fallback);
    const turn = newSpeechTurn();
    for (let sentence = 0; sentence < 3; sentence += 1) expect(await heard(tts.speak('Hi.', options({ turn })))).toEqual([5]);
    expect([primary.calls, fallback.calls]).toEqual([1, 3]);
  });

  it('forgets it when the turn ends: the next turn starts with the first provider again', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'timeout') }, { pieces: [[1]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[5]] }]);
    const tts = resilient(primary, fallback);
    expect(await heard(tts.speak('Hi.', options({ turn: newSpeechTurn() })))).toEqual([5]);
    expect(await heard(tts.speak('Hi.', options({ turn: newSpeechTurn() })))).toEqual([1]);
    expect([primary.calls, fallback.calls]).toEqual([2, 1]);
  });

  it('does not carry over without a turn: a bare call has no memory', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'timeout') }, { pieces: [[1]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[5]] }]);
    const tts = resilient(primary, fallback);
    expect(await heard(tts.speak('Hi.', options()))).toEqual([5]);
    expect(await heard(tts.speak('Hi.', options()))).toEqual([1]);
  });

  it('is not set by a failure that is not a timeout: a 5xx is asked again by the next sentence', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'down-final') }, { pieces: [[1]] }]);
    const fallback = new ScriptedTts('openai', [{ pieces: [[5]] }]);
    const tts = resilient(primary, fallback);
    const turn = newSpeechTurn();
    expect(await heard(tts.speak('Hi.', options({ turn })))).toEqual([5]);
    expect(await heard(tts.speak('Hi.', options({ turn })))).toEqual([1]);
  });

  it('still tries every provider when all of them have stalled in the turn', async () => {
    const primary = new ScriptedTts('elevenlabs', [{ error: failure('tts', 'timeout') }, { pieces: [[1]] }]);
    const fallback = new ScriptedTts('openai', [{ error: failure('tts', 'timeout') }]);
    const tts = resilient(primary, fallback);
    const turn = newSpeechTurn();
    await expect(heard(tts.speak('Hi.', options({ turn })))).rejects.toMatchObject({ timedOut: true });
    expect(await heard(tts.speak('Hi.', options({ turn })))).toEqual([1]);
  });
});

describe('a provider\'s budget covers its retry (D358, S3)', () => {
  /** Answers after a pause, then fails or succeeds; records the deadline it was handed. */
  class TimedStt implements SttProvider {
    readonly model = 'timed';
    readonly offered: (number | undefined)[] = [];
    constructor(readonly name: string, private readonly steps: { after: number; error?: Error }[]) {}
    async transcribe(_audio: Uint8Array, _mime: string, options?: { timeoutMs?: number }): Promise<SttResult> {
      this.offered.push(options?.timeoutMs);
      const step = this.steps.shift() ?? { after: 0 };
      await delay(step.after);
      if (step.error) throw step.error;
      return { text: 'ok', costUsd: 0 };
    }
  }
  class TimedTts implements TtsProvider {
    readonly model = 'timed';
    readonly outputMimeType = 'audio/mpeg';
    readonly offered: (number | undefined)[] = [];
    constructor(readonly name: string, private readonly steps: { after: number; error?: Error }[]) {}
    accepts(): boolean {
      return true;
    }
    async *speak(_text: string, options: SpeakOptions): AsyncIterable<Uint8Array> {
      this.offered.push(options.firstAudioTimeoutMs);
      const step = this.steps.shift() ?? { after: 0 };
      await delay(step.after);
      if (step.error) throw step.error;
      yield Uint8Array.from([1]);
    }
  }

  it('gives the retry of a transcription what is left of the provider\'s budget, not a new one', async () => {
    const primary = new TimedStt('elevenlabs', [{ after: 60, error: failure('stt', 'down-retryable') }]);
    await new ResilientSttProvider(primary, null, { backoffMs: 10, budgetMs: 300, minRetryMs: 0 }).transcribe(new Uint8Array(1), 'audio/wav');
    expect(primary.offered[0]).toBeUndefined();
    expect(primary.offered[1]).toBeGreaterThan(0);
    // Elapsed time is read with Date.now(), and a timer can fire about a millisecond early against it, so allow 2 ms of
    // rounding: the point is that the time already spent (60 ms plus the 10 ms pause) is taken off the retry's budget.
    expect(primary.offered[1]).toBeLessThanOrEqual(300 - 60 - 10 + 2);
  });

  it('does not retry once the budget is spent, and turns to the second provider with a budget of its own', async () => {
    const primary = new TimedStt('elevenlabs', [{ after: 120, error: failure('stt', 'down-retryable') }, { after: 0 }]);
    const fallback = new TimedStt('openai', [{ after: 0 }]);
    await new ResilientSttProvider(primary, fallback, { backoffMs: 0, budgetMs: 100 }).transcribe(new Uint8Array(1), 'audio/wav');
    expect(primary.offered).toHaveLength(1);
    expect(fallback.offered).toEqual([undefined]);
  });

  it('gives the retry of a synthesis what is left of the first-audio budget', async () => {
    const primary = new TimedTts('elevenlabs', [{ after: 60, error: failure('tts', 'down-retryable') }]);
    await heard(new ResilientTtsProvider(primary, null, { backoffMs: 10, budgetMs: 300, minRetryMs: 0 }).speak('Hi.', options()));
    expect(primary.offered[0]).toBeUndefined();
    expect(primary.offered[1]).toBeGreaterThan(0);
    // Elapsed time is read with Date.now(), and a timer can fire about a millisecond early against it, so allow 2 ms of
    // rounding: the point is that the time already spent (60 ms plus the 10 ms pause) is taken off the retry's budget.
    expect(primary.offered[1]).toBeLessThanOrEqual(300 - 60 - 10 + 2);
  });

  it('does not retry a synthesis once the budget is spent', async () => {
    const primary = new TimedTts('elevenlabs', [{ after: 120, error: failure('tts', 'down-retryable') }, { after: 0 }]);
    const fallback = new TimedTts('openai', [{ after: 0 }]);
    await heard(new ResilientTtsProvider(primary, fallback, { backoffMs: 0, budgetMs: 100 }).speak('Hi.', options()));
    expect(primary.offered).toHaveLength(1);
    expect(fallback.offered).toEqual([undefined]);
  });

  // Half a second is the default floor: the retry is sent only when it would be given at least that. The budgets here are a
  // second, so a failure at 600 ms leaves under half a second and one at 100 ms leaves most of it.
  it('does not retry a transcription that would be given under half a second, and does when it would get more', async () => {
    const late = new TimedStt('elevenlabs', [{ after: 600, error: failure('stt', 'down-retryable') }, { after: 0 }]);
    const lateFallback = new TimedStt('openai', [{ after: 0 }]);
    await new ResilientSttProvider(late, lateFallback, { backoffMs: 10, budgetMs: 1_000 }).transcribe(new Uint8Array(1), 'audio/wav');
    expect(late.offered).toHaveLength(1);
    expect(lateFallback.offered).toEqual([undefined]);

    const early = new TimedStt('elevenlabs', [{ after: 100, error: failure('stt', 'down-retryable') }, { after: 0 }]);
    await new ResilientSttProvider(early, null, { backoffMs: 10, budgetMs: 1_000 }).transcribe(new Uint8Array(1), 'audio/wav');
    expect(early.offered).toHaveLength(2);
    expect(early.offered[1]).toBeGreaterThanOrEqual(500);
  });

  it('does not retry a synthesis that would be given under half a second, and does when it would get more', async () => {
    const late = new TimedTts('elevenlabs', [{ after: 600, error: failure('tts', 'down-retryable') }, { after: 0 }]);
    const lateFallback = new TimedTts('openai', [{ after: 0 }]);
    await heard(new ResilientTtsProvider(late, lateFallback, { backoffMs: 10, budgetMs: 1_000 }).speak('Hi.', options()));
    expect(late.offered).toHaveLength(1);
    expect(lateFallback.offered).toEqual([undefined]);

    const early = new TimedTts('elevenlabs', [{ after: 100, error: failure('tts', 'down-retryable') }, { after: 0 }]);
    await heard(new ResilientTtsProvider(early, null, { backoffMs: 10, budgetMs: 1_000 }).speak('Hi.', options()));
    expect(early.offered).toHaveLength(2);
    expect(early.offered[1]).toBeGreaterThanOrEqual(500);
  });
});
