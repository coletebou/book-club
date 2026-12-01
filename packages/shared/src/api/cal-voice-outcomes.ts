/**
 * How Cal's voice turns ended (D360), as the Cal backend page and the instance admin's report show
 * them: counts only, never a person, a conversation or anything that was said.
 */
export const CAL_VOICE_SURFACES = ['turn', 'dictation', 'car'] as const;
export const CAL_VOICE_OUTCOMES = ['answered', 'silent', 'stopped', 'interrupted', 'failed'] as const;
/** What failed: the speech-to-text call, the text-to-speech call, or anything else (the model, access, the database). */
export const CAL_VOICE_ERROR_STAGES = ['stt', 'tts', 'other'] as const;
export const CAL_VOICE_ERROR_CLASSES = ['timeout', 'unreachable', 'refused', 'rate_limited', 'upstream_5xx', 'rejected', 'unclear', 'too_long', 'unknown'] as const;
export const CAL_VOICE_REPORT_WINDOWS = [7, 30] as const;

export type CalVoiceSurface = (typeof CAL_VOICE_SURFACES)[number];
export type CalVoiceOutcome = (typeof CAL_VOICE_OUTCOMES)[number];
export type CalVoiceErrorStage = (typeof CAL_VOICE_ERROR_STAGES)[number];
export type CalVoiceErrorClass = (typeof CAL_VOICE_ERROR_CLASSES)[number];

export interface CalVoiceFailureCount {
  readonly surface: CalVoiceSurface;
  readonly stage: CalVoiceErrorStage;
  readonly errorClass: CalVoiceErrorClass;
  /** The speech provider that failed ("elevenlabs"); null when the failure was not a speech provider's. */
  readonly provider: string | null;
  readonly count: number;
}

export interface CalVoiceOutcomeWindow {
  readonly days: (typeof CAL_VOICE_REPORT_WINDOWS)[number];
  readonly total: number;
  readonly outcomes: Readonly<Record<CalVoiceOutcome, number>>;
  /** Failed turns by where they failed, most first. */
  readonly failures: readonly CalVoiceFailureCount[];
  /** Answered turns whose spoken reply a cap cut short (D357). */
  readonly spokenCut: { readonly tokens: number; readonly characters: number };
}

export interface CalVoiceOutcomeReport {
  /** How long a row is kept, so a reader knows what the longest window can and cannot show. */
  readonly retentionDays: number;
  readonly windows: readonly CalVoiceOutcomeWindow[];
}
