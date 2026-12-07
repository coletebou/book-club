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
  /** The assistant message already saved when speaking it failed (set by the turn that saved it), so the listener's chat can show it. */
  replyId: string | undefined;

  constructor(message: string, info: VoiceFailureInfo, options?: ErrorOptions) {
    super(message, options);
    this.stage = info.stage;
    this.provider = info.provider;
    this.failure = info.failure;
    this.status = info.status;
    this.retryable = info.retryable;
    this.timedOut = info.timedOut;
    this.replyId = undefined;
  }
}

/** What a listener is told of a failure of the voice path, each saying what to do about it (D358). */
export const VOICE_DOWN_MESSAGE = "Cal's voice service isn't answering right now. Try again in a moment, or type your question.";
export const VOICE_NOT_UNDERSTOOD_MESSAGE = "Cal couldn't make out that recording. Check your microphone, then try again.";
export const VOICE_TOO_LONG_MESSAGE = 'That recording was too long for Cal to transcribe. Keep it shorter and try again.';
export const VOICE_NOT_SPOKEN_MESSAGE = "Cal's answer is saved in this conversation, but the voice service couldn't read all of it aloud. Read it there, or try again in a moment.";

/**
 * The words for a failed voice turn, or null when the failure is not the speech providers' (the model, the
 * database, a bug), which keeps the route's general message. Speaking fails after the answer is written and
 * saved, so its message says where the answer is.
 */
export function voiceFailureMessage(error: unknown): string | null {
  if (!(error instanceof VoiceProviderError)) return null;
  if (error.stage === 'tts') return VOICE_NOT_SPOKEN_MESSAGE;
  if (error.failure === 'unclear') return VOICE_NOT_UNDERSTOOD_MESSAGE;
  if (error.failure === 'too_long') return VOICE_TOO_LONG_MESSAGE;
  return VOICE_DOWN_MESSAGE;
}

/** Statuses a provider answers when it does not accept our credentials or our plan with it: only the operator can fix these. */
const REFUSED_STATUSES = new Set([401, 402, 403]);

/**
 * The operator's line for a provider failure the retry and the second provider got past (D358): who failed, at what stage, with
 * what status, and whether it timed out. A refused key or quota says so, because the listener is only told the service is not
 * answering and nothing else shows the operator it needs attention. Nothing of the recording, the words, the provider's own answer
 * or the key goes in it.
 */
export function logProviderFailure(log: { warn: (fields: object, message: string) => void }, error: VoiceProviderError): void {
  const fields = { stage: error.stage, provider: error.provider, status: error.status, timedOut: error.timedOut, failure: error.failure };
  const refused = error.status !== undefined && REFUSED_STATUSES.has(error.status);
  log.warn(fields, refused ? 'speech provider refused its key or quota: check the account with the provider' : error.timedOut ? 'speech provider did not answer in time' : 'speech provider failed');
}
