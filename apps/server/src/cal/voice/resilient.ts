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
 */

const BACKOFF_MS = 250;

export interface ResilienceOptions {
  /** Wait before the one retry. */
  readonly backoffMs?: number;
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

/** Runs `attempt`, and once more after a pause when it failed in a way worth asking again. */
async function withOneRetry<T>(attempt: () => Promise<T>, signal: AbortSignal | undefined, backoffMs: number): Promise<T> {
  try {
    return await attempt();
  } catch (error) {
    if (!(error instanceof VoiceProviderError) || !error.retryable || signal?.aborted) throw error;
    await sleep(backoffMs, signal);
    signal?.throwIfAborted();
    return attempt();
  }
}

export class ResilientSttProvider implements SttProvider {
  readonly name: string;
  readonly model: string;
  readonly estimatedCostUsdPerMinute?: number;
  private readonly backoffMs: number;

  constructor(
    private readonly primary: SttProvider,
    private readonly fallback: SttProvider | null,
    options: ResilienceOptions = {},
  ) {
    this.name = primary.name;
    this.model = primary.model;
    if (primary.estimatedCostUsdPerMinute !== undefined) this.estimatedCostUsdPerMinute = primary.estimatedCostUsdPerMinute;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
  }

  async transcribe(audio: Uint8Array, mimeType: string, options?: SttOptions): Promise<SttResult> {
    const signal = options?.signal;
    const attempt = (provider: SttProvider) => async (): Promise<SttResult> => ({
      ...(await provider.transcribe(audio, mimeType, options)),
      servedBy: { name: provider.name, model: provider.model },
    });
    try {
      return await withOneRetry(attempt(this.primary), signal, this.backoffMs);
    } catch (first) {
      const fallback = this.fallback;
      if (!fallback || signal?.aborted || !(first instanceof VoiceProviderError) || first.failure !== 'down') throw first;
      try {
        return await withOneRetry(attempt(fallback), signal, this.backoffMs);
      } catch (second) {
        // The listener leaving is theirs to hear; otherwise the configured provider's failure is the one that is reported.
        throw signal?.aborted ? second : first;
      }
    }
  }
}

export class ResilientTtsProvider implements TtsProvider {
  readonly name: string;
  readonly model: string;
  readonly outputMimeType: string;
  private readonly backoffMs: number;

  constructor(
    private readonly primary: TtsProvider,
    private readonly fallback: TtsProvider | null,
    options: ResilienceOptions = {},
  ) {
    this.name = primary.name;
    this.model = primary.model;
    this.outputMimeType = primary.outputMimeType;
    this.backoffMs = options.backoffMs ?? BACKOFF_MS;
  }

  accepts(voice: TtsVoice): boolean {
    return this.primary.accepts(voice);
  }

  /** The providers a reply in `voice` may be spoken by: the second only when it speaks that voice and in the audio format the client was told to expect. */
  private chain(voice: TtsVoice | undefined): TtsProvider[] {
    const second = this.fallback;
    const usable = second && second.outputMimeType === this.primary.outputMimeType && second.accepts(voice ?? CAL_VOICE);
    return usable ? [this.primary, second] : [this.primary];
  }

  async *speak(text: string, options: SpeakOptions): AsyncIterable<Uint8Array> {
    let first: VoiceProviderError | undefined;
    for (const provider of this.chain(options.voice)) {
      for (let attempt = 0; attempt < 2; attempt += 1) {
        let delivered = false;
        try {
          const { onProvider: _own, ...inner } = options;
          for await (const chunk of provider.speak(text, inner)) {
            if (!delivered) {
              delivered = true;
              options.onProvider?.({ name: provider.name, model: provider.model });
            }
            yield chunk;
          }
          return;
        } catch (error) {
          // Once the listener has heard any of it, or has left, or it is not the provider's failure, it ends here.
          if (delivered || options.signal.aborted || !(error instanceof VoiceProviderError)) throw error;
          first ??= error;
          if (!error.retryable || attempt === 1) break;
          await sleep(this.backoffMs, options.signal);
          options.signal.throwIfAborted();
        }
      }
    }
    throw first!;
  }
}
