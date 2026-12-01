import { VoiceProviderError } from './errors';
import { CAL_VOICE, type SpeakOptions, type SttOptions, type SttProvider, type SttResult, type TtsProvider, type TtsVoice } from './types';

/**
 * Retry and fallback for the speech providers (D358). A call that fails is asked again once, and
 * only when that is safe and useful: the provider answered 5xx or 429 or the connection broke
 * (never after a timeout, which has already spent the listener's time), the call is idempotent
 * (a transcription costs money but changes nothing; a synthesis that has sent no audio has said
 * nothing), and the listener has not left. Then, if the operator named a second provider, the same
 * is tried there. A recording that came back unintelligible or too long is the listener's to fix,
 * so it is neither retried nor sent to anyone else. Once any audio has reached the listener a
 * synthesis is never retried or switched: a second voice would speak the sentence again over the first.
 *
 * Three limits keep this honest:
 * - Every new request (the retry, and the switch to the second provider) first asks the turn whether it may go on
 *   (`beforeAttempt`: consent and access, as the turn checks them before its own first request), because a retry can
 *   start a whole deadline after that check and the member may have withdrawn consent in between.
 * - A provider has one budget (`budgetMs`) for the whole of its part of a call, the pause and the retry included: the
 *   retry is given what is left of it, so a call takes at most the budget for each provider, not twice.
 * - A synthesis that timed out is remembered for the rest of its turn (`SpeechTurn`): later sentences go straight to the
 *   second provider instead of each waiting out the first provider's deadline again.
 */

const BACKOFF_MS = 250;
/**
 * The least a retry may be given. A 503 that arrives with a few milliseconds of the budget left would send a billed request
 * that cannot answer (a speech provider needs a few hundred milliseconds even to start), count as a stall in a synthesis, and
 * ask the member's consent again for nothing; the turn goes to the second provider, or fails, instead.
 */
const MIN_RETRY_MS = 500;

export interface ResilienceOptions {
  /** Wait before the one retry. */
  readonly backoffMs?: number;
  /**
   * The most one provider may take for one call: for a transcription the whole call, for a synthesis the wait for its first
   * audio. The retry and the pause before it count against it. Unset: the retry has the provider's own full deadline.
   */
  readonly budgetMs?: number;
  /** The least of the budget a retry may be given; a retry that would get less is not sent. Default 500 ms. Only used with a budget. */
  readonly minRetryMs?: number;
}

function sleep(ms: number, signal: AbortSignal | undefined): Promise<void> {
  if (ms <= 0 || signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const timer = setTimeout(done, ms);
    function done() {
      clearTimeout(timer);
      signal?.removeEventListener('abort', done);
      resolve();
    }
    signal?.addEventListener('abort', done, { once: true });
  });
}

/** What is left of a provider's budget, or undefined when it has none. */
function remaining(budgetMs: number | undefined, startedAt: number): number | undefined {
  return budgetMs === undefined ? undefined : budgetMs - (Date.now() - startedAt);
}

export class ResilientSttProvider implements SttProvider {
  readonly name: string;
  readonly model: string;
  readonly estimatedCostUsdPerMinute?: number;
  private readonly backoffMs: number;
  private readonly budgetMs: number | undefined;
  private readonly minRetryMs: number;

  constructor(
    private readonly primary: SttProvider,
    private readonly fallback: SttProvider | null,
    options: ResilienceOptions = {},
  ) {
    this.name = primary.name;
    this.model = primary.model;
    if (primary.estimatedCostUsdPerMinute !== undefined) this.estimatedCostUsdPerMinute = primary.estimatedCostUsdPerMinute;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
    this.budgetMs = options.budgetMs;
    this.minRetryMs = options.minRetryMs ?? MIN_RETRY_MS;
  }

  async transcribe(audio: Uint8Array, mimeType: string, options?: SttOptions): Promise<SttResult> {
    const signal = options?.signal;
    try {
      return await this.within(this.primary, audio, mimeType, options);
    } catch (first) {
      const fallback = this.fallback;
      if (!fallback || signal?.aborted || !(first instanceof VoiceProviderError) || first.failure !== 'down') throw first;
      // The second provider is a new recipient of the recording: the turn must still be allowed to send it.
      options?.beforeAttempt?.();
      try {
        return await this.within(fallback, audio, mimeType, options);
      } catch (second) {
        // The listener leaving is theirs to hear, and so is the turn no longer being allowed; otherwise the configured provider's failure is the one that is reported.
        throw signal?.aborted || !(second instanceof VoiceProviderError) ? second : first;
      }
    }
  }

  /** One provider's part of a call: the request, and one more after a pause when it failed in a way worth asking again and its budget allows. */
  private async within(provider: SttProvider, audio: Uint8Array, mimeType: string, options: SttOptions | undefined): Promise<SttResult> {
    const signal = options?.signal;
    const startedAt = Date.now();
    const attempt = async (timeoutMs?: number): Promise<SttResult> => ({
      ...(await provider.transcribe(audio, mimeType, timeoutMs === undefined ? options : { ...options, timeoutMs })),
      servedBy: { name: provider.name, model: provider.model },
    });
    try {
      return await attempt();
    } catch (error) {
      if (!(error instanceof VoiceProviderError)) throw error;
      options?.onFailure?.(error);
      if (!error.retryable || signal?.aborted) throw error;
      await sleep(this.backoffMs, signal);
      signal?.throwIfAborted();
      const left = remaining(this.budgetMs, startedAt);
      if (left !== undefined && left < this.minRetryMs) throw error;
      options?.beforeAttempt?.();
      try {
        return await attempt(left);
      } catch (again) {
        if (again instanceof VoiceProviderError) options?.onFailure?.(again);
        throw again;
      }
    }
  }
}

export class ResilientTtsProvider implements TtsProvider {
  readonly name: string;
  readonly model: string;
  readonly outputMimeType: string;
  private readonly backoffMs: number;
  private readonly budgetMs: number | undefined;
  private readonly minRetryMs: number;

  constructor(
    private readonly primary: TtsProvider,
    private readonly fallback: TtsProvider | null,
    options: ResilienceOptions = {},
  ) {
    this.name = primary.name;
    this.model = primary.model;
    this.outputMimeType = primary.outputMimeType;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
    this.budgetMs = options.budgetMs;
    this.minRetryMs = options.minRetryMs ?? MIN_RETRY_MS;
  }

  accepts(voice: TtsVoice): boolean {
    return this.primary.accepts(voice);
  }

  /**
   * The providers a reply in `voice` may be spoken by: the second only when it speaks that voice and in the audio format the client
   * was told to expect. A provider that has already stalled in this turn waits its turn behind the others, and is only asked
   * again when it is all there is.
   */
  private chain(voice: TtsVoice | undefined, stalled: ReadonlySet<TtsProvider> | undefined): TtsProvider[] {
    const second = this.fallback;
    const usable = second && second.outputMimeType === this.primary.outputMimeType && second.accepts(voice ?? CAL_VOICE);
    const all = usable ? [this.primary, second] : [this.primary];
    const willing = all.filter((provider) => !stalled?.has(provider));
    return willing.length > 0 ? willing : all;
  }

  async *speak(text: string, options: SpeakOptions): AsyncIterable<Uint8Array> {
    const { onProvider, beforeAttempt, firstAudioTimeoutMs: _own, turn, onFailure, ...inner } = options;
    let first: VoiceProviderError | undefined;
    let requests = 0;
    for (const provider of this.chain(options.voice, turn?.stalled)) {
      const startedAt = Date.now();
      for (let attempt = 0; attempt < 2; attempt += 1) {
        const left = attempt === 0 ? undefined : remaining(this.budgetMs, startedAt);
        if (left !== undefined && left < this.minRetryMs) break;
        // Every request but the turn's first is a new one to a recipient: the turn must still be allowed to send it.
        if (requests > 0) beforeAttempt?.();
        requests += 1;
        let delivered = false;
        try {
          const asked = left === undefined ? inner : { ...inner, firstAudioTimeoutMs: left };
          for await (const chunk of provider.speak(text, asked)) {
            if (!delivered) {
              delivered = true;
              onProvider?.({ name: provider.name, model: provider.model });
            }
            yield chunk;
          }
          return;
        } catch (error) {
          // Once the listener has heard any of it, or has left, or it is not the provider's failure, it ends here.
          if (delivered || options.signal.aborted || !(error instanceof VoiceProviderError)) throw error;
          onFailure?.(error);
          first ??= error;
          // A provider that did not answer in time is not waited for again by the turn's later sentences.
          if (error.timedOut) turn?.stalled.add(provider);
          if (!error.retryable || attempt === 1) break;
          await sleep(this.backoffMs, options.signal);
          options.signal.throwIfAborted();
        }
      }
    }
    throw first!;
  }
}
