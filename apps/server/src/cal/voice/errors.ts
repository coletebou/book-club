/**
 * Why a speech provider's call failed, in the terms the listener is told it in (D358): the voice
 * service is down or slow, the recording could not be understood, or it was too long. Providers throw this
 * for everything the network or the service does wrong, so the retry, the fallback and the message
 * are chosen from what happened, not from the wording of an error.
 */
export type VoiceStage = 'stt' | 'tts';
export type VoiceFailure = 'down' | 'unclear' | 'too_long';

export interface VoiceFailureInfo {
  readonly stage: VoiceStage;
  /** Who failed, as the logs name it ("ElevenLabs STT"). */
  readonly provider: string;
  readonly failure: VoiceFailure;
  readonly status?: number;
  /** Worth asking the same provider once more: it answered 5xx or 429, or the connection broke. Never after a timeout. */
  readonly retryable: boolean;
  /** The provider did not answer within its deadline. */
  readonly timedOut: boolean;
}

export class VoiceProviderError extends Error {
  override readonly name = 'VoiceProviderError';
  readonly stage: VoiceStage;
  readonly provider: string;
  readonly failure: VoiceFailure;
  readonly status: number | undefined;
  readonly retryable: boolean;
  readonly timedOut: boolean;

  constructor(message: string, info: VoiceFailureInfo, options?: ErrorOptions) {
    super(message, options);
    this.stage = info.stage;
    this.provider = info.provider;
    this.failure = info.failure;
    this.status = info.status;
    this.retryable = info.retryable;
    this.timedOut = info.timedOut;
  }
}
