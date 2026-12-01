import { type VoiceProviderError } from './errors';

/**
 * Voice providers (D160): speech-to-text and text-to-speech, pluggable so the measured choice
 * (docs/DECISIONS.md D167) is not load-bearing — a club can be moved to another provider by one
 * config change. Architecture (b) (D167): STT -> Claude (runChatTurn, the same brain, the
 * same tools, the same spoiler rule as text chat) -> streaming TTS, rather than a speech-to-speech
 * realtime model, so Cal stays one consistent mind in both surfaces (see anthropic.ts).
 */
/** Which provider and model did the work: the log of what it cost names them. */
export interface ProviderIdentity {
  readonly name: string;
  readonly model: string;
}

export interface SttResult {
  readonly text: string;
  readonly costUsd: number;
  /** Set when a provider other than the one configured answered (D358), so its cost is logged against it. */
  readonly servedBy?: ProviderIdentity;
}

export interface SttOptions {
  readonly signal?: AbortSignal;
  /** Supplied when the caller has decoded the audio and knows its duration. */
  readonly durationSeconds?: number;
  /**
   * Called before a retry and before the second provider is asked, never before the first request: it throws when the
   * turn may no longer go on (consent withdrawn, the member gone). What it throws ends the call, with nothing more sent (D358).
   */
  readonly beforeAttempt?: () => void;
  /** Shortens the provider's own deadline for this request (never lengthens it): what is left of its budget when it is asked again (D358). */
  readonly timeoutMs?: number;
  /** Called with each provider failure the retry and the second provider got past, so the operator can see them (D358). */
  readonly onFailure?: (error: VoiceProviderError) => void;
}

export interface SttProvider {
  readonly name: string;
  readonly model: string;
  readonly estimatedCostUsdPerMinute?: number;
  /** Transcribe one turn's audio (a single encoded clip: webm/opus, wav or mp3 — providers below accept all three). */
  transcribe(audio: Uint8Array, mimeType: string, options?: SttOptions): Promise<SttResult>;
}

/** How a voice is spoken (D223): ElevenLabs' voice settings, plus the TTS model to speak it with. */
export interface TtsVoiceSettings {
  readonly stability: number;
  readonly similarityBoost: number;
  readonly style: number;
  /** 0.7-1.2 (ElevenLabs' range): matched to the narrator's measured pace. */
  readonly speed: number;
  readonly useSpeakerBoost: boolean;
  readonly modelId: string;
  /** Fixed per voice, so one text in one voice is spoken the same each time and a cached copy is faithful. */
  readonly seed: number;
  /**
   * The rate the player plays the reply at (pitch kept), for the pace ElevenLabs' slowest speed
   * cannot reach (D223: a designed voice at 0.7 still read 20% faster than its narrator). Not sent
   * to ElevenLabs; 1 when the speed alone keeps the pace.
   */
  readonly rate: number;
}

/** Whose voice a reply is spoken in: the server's own (Cal's), or a book's narrator's (D223). */
export type TtsVoice =
  | { readonly kind: 'cal' }
  | {
      readonly kind: 'narrator';
      readonly provider: 'elevenlabs';
      readonly voiceId: string;
      /** Which of the book's voices this is: (a) the narration's own, (c) a consented clone, (b) a designed match. */
      readonly source: 'narration' | 'clone' | 'designed';
      readonly narrator: string;
      readonly settings: TtsVoiceSettings;
    };

export const CAL_VOICE: TtsVoice = { kind: 'cal' };

/**
 * What one turn's speech has learned about its providers, made by the turn's speaker and dropped with it (D358): a provider
 * that did not answer in time is not waited for again by the next sentence of the same turn. Nothing else is shared, and
 * nothing outlives the turn: the next turn, and every other member, starts with a new one.
 */
export interface SpeechTurn {
  readonly stalled: Set<TtsProvider>;
}

export function newSpeechTurn(): SpeechTurn {
  return { stalled: new Set() };
}

export interface SpeakOptions {
  readonly signal: AbortSignal;
  /** Cal's own voice when absent. A provider that cannot speak `voice` (another provider's id) uses its own. */
  readonly voice?: TtsVoice;
  /** Called once, before the first chunk, when the audio comes from the cache rather than the provider (nothing is spent). */
  readonly onCacheHit?: () => void;
  /** Called once, before the first chunk, with the provider that is speaking: the second provider's when the first one failed (D358). */
  readonly onProvider?: (provider: ProviderIdentity) => void;
  /** Called before a retry and before the second provider is asked, never before the first request (see `SttOptions.beforeAttempt`, D358). */
  readonly beforeAttempt?: () => void;
  /** Shortens the provider's deadline for the first audio of this request (never lengthens it): what is left of its budget when it is asked again (D358). */
  readonly firstAudioTimeoutMs?: number;
  /** The turn's own memory of stalled providers, when the caller speaks several sentences in a turn (D358). */
  readonly turn?: SpeechTurn;
  /** Called with each provider failure the retry and the second provider got past, so the operator can see them (D358). */
  readonly onFailure?: (error: VoiceProviderError) => void;
}

export interface TtsProvider {
  readonly name: string;
  readonly model: string;
  readonly outputMimeType: string;
  /** Whether `speak` honours this voice; the pipeline asks before saying it answers in the narrator's voice. */
  accepts(voice: TtsVoice): boolean;
  /** Speak `text`, yielding audio chunks as they are generated (streaming synthesis). */
  speak(text: string, options: SpeakOptions): AsyncIterable<Uint8Array>;
}
