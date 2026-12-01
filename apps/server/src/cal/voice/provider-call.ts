import { VoiceProviderError, type VoiceFailure, type VoiceStage } from './errors';

/**
 * Looks `fetch` up when a request is made, not when a provider is built: a provider outlives a
 * turn, and whoever replaces the global (a test, a proxy shim) must be heard by the next request.
 */
export const defaultFetch: typeof fetch = (input, init) => globalThis.fetch(input, init);

/** Seconds a provider has to answer a transcription, and to send the first audio of a clip and then each piece after it (D358). */
export const DEFAULT_STT_TIMEOUT_MS = 20_000;
export const DEFAULT_TTS_TIMEOUT_MS = 10_000;

/** Statuses that mean the recording itself was refused: not understood (400, 415, 422). A provider that is merely down says 5xx, 429 or 408. */
const UNCLEAR_STATUSES = new Set([400, 415, 422]);

/**
 * What a provider's non-2xx answer means. Only speech-to-text can find a recording unintelligible (400, 415,
 * 422) or too long (413); everything else a provider refuses is the service failing us (a bad key, an
 * exhausted quota, a missing voice), which a second provider can cover. 5xx, 429 and 408 are worth one more try.
 */
export function statusFailure(stage: VoiceStage, provider: string, status: number, text: string): VoiceProviderError {
  const retryable = status === 408 || status === 429 || status >= 500;
  let failure: VoiceFailure = 'down';
  if (stage === 'stt' && status === 413) failure = 'too_long';
  else if (stage === 'stt' && UNCLEAR_STATUSES.has(status)) failure = 'unclear';
  return new VoiceProviderError(`${provider} failed: ${status} ${text}`, { stage, provider, failure, status, retryable: retryable && failure === 'down', timedOut: false });
}

/**
 * One call to a speech provider under a deadline. `within` runs a step (the request and its answer,
 * or the next piece of a stream) and gives it `timeoutMs` to finish; the deadline is armed only while
 * the step runs, so a listener who is slow to take audio never counts against the provider. What goes
 * wrong inside comes out as a `VoiceProviderError`, except the listener's own abort (a barge-in),
 * which keeps its own reason so the caller's `signal.aborted` checks read it as theirs.
 */
export class ProviderCall {
  /** Aborts the provider's request: when the listener leaves, the deadline passes or the call is disposed. */
  readonly signal: AbortSignal;
  private readonly controller = new AbortController();
  private timedOut = false;
  private limitMs: number;
  private timer: ReturnType<typeof setTimeout> | undefined;

  constructor(
    private readonly stage: VoiceStage,
    private readonly provider: string,
    private readonly timeoutMs: number,
    private readonly caller?: AbortSignal,
  ) {
    this.limitMs = timeoutMs;
    this.signal = caller ? AbortSignal.any([caller, this.controller.signal]) : this.controller.signal;
  }

  /** `timeoutMs` shortens this step's deadline (what is left of a provider's budget); it never lengthens the provider's own. */
  async within<T>(step: () => Promise<T>, timeoutMs?: number): Promise<T> {
    const limit = Math.min(timeoutMs ?? this.timeoutMs, this.timeoutMs);
    this.limitMs = limit;
    this.timedOut = false;
    this.timer = setTimeout(() => {
      this.timedOut = true;
      this.controller.abort(new DOMException(`${this.provider} did not answer in ${limit} ms`, 'TimeoutError'));
    }, limit);
    try {
      return await step();
    } catch (error) {
      throw this.classify(error);
    } finally {
      clearTimeout(this.timer);
    }
  }

  /** Ends the request, and with it a body nobody is reading any more. */
  dispose(): void {
    clearTimeout(this.timer);
    this.controller.abort(new DOMException('speech call finished', 'AbortError'));
  }

  private classify(error: unknown): unknown {
    if (error instanceof VoiceProviderError || this.caller?.aborted) return error;
    const info = { stage: this.stage, provider: this.provider, failure: 'down' as const, timedOut: this.timedOut, retryable: !this.timedOut };
    const reason = error instanceof Error ? error.message : String(error);
    return new VoiceProviderError(this.timedOut ? `${this.provider} timed out after ${this.limitMs} ms` : `${this.provider} failed: ${reason}`, info, { cause: error });
  }
}

/**
 * A synthesis's audio as it arrives. One clock covers the request and its first piece of audio (`firstAudioMs`, or the
 * call's own deadline), so "the first audio takes at most this long" is the whole of the wait; each piece after it gets
 * the call's deadline again. The clock is not running while the listener holds a piece, and what was yielded before a stall
 * stands. `open` makes the request and returns the audio; ending the loop early closes the provider's body.
 */
export async function* streamedWithin(call: ProviderCall, open: () => Promise<AsyncIterable<Uint8Array>>, firstAudioMs?: number): AsyncGenerator<Uint8Array> {
  const held: { pieces?: AsyncIterator<Uint8Array> } = {};
  try {
    let next = await call.within(async () => {
      held.pieces = (await open())[Symbol.asyncIterator]();
      return held.pieces.next();
    }, firstAudioMs);
    while (!next.done) {
      yield next.value;
      next = await call.within(() => held.pieces!.next());
    }
  } finally {
    await held.pieces?.return?.().catch(() => undefined);
  }
}
