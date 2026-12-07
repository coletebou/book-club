import {
  CAL_VOICE_OUTCOMES,
  CAL_VOICE_REPORT_WINDOWS,
  type CalVoiceErrorClass,
  type CalVoiceErrorStage,
  type CalVoiceFailureCount,
  type CalVoiceOutcome,
  type CalVoiceOutcomeReport,
  type CalVoiceSurface,
} from '@bookclub/shared';
import { type AppContext } from '../../context';
import { type Db } from '../../db/db';
import { type SpokenCut } from './spoken-cap';
import { type SttProvider, type TtsProvider } from './types';

/**
 * How each voice turn ended, kept where an operator can read it after a deploy has replaced the logs (D360).
 * One row per turn, dictation or spoken car answer: when (to the hour), the outcome, what failed and in which class, the
 * providers, what cut the spoken reply short, and how long it took. Never the member, the club, the conversation, anything said or
 * any message a provider sent back: an error rate does not need them, and nothing here is a person's to erase or merge.
 */

/** How long a row is kept. The longest window the report shows is 30 days, so this is three of them. */
export const VOICE_OUTCOME_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;
const PRUNE_EVERY_MS = HOUR_MS;

export interface VoiceOutcomeRecord {
  readonly surface: CalVoiceSurface;
  readonly outcome: CalVoiceOutcome;
  readonly errorStage?: CalVoiceErrorStage;
  readonly errorClass?: CalVoiceErrorClass;
  readonly sttProvider?: string;
  readonly ttsProvider?: string;
  readonly spokenCut?: SpokenCut;
  readonly durationMs?: number;
}

const lastPrune = new WeakMap<Db, number>();

/**
 * Write one row, its time cut down to the hour. Never throws: a turn that was answered is not undone by a counter that could
 * not be written, and a turn that failed must still show its own failure. Rows past their retention go, at most once an hour.
 */
export function recordVoiceOutcome(ctx: Pick<AppContext, 'db' | 'log'>, record: VoiceOutcomeRecord, now = Date.now()): void {
  try {
    ctx.db.exec(
      'INSERT INTO cal_voice_outcomes (at, surface, outcome, error_stage, error_class, stt_provider, tts_provider, spoken_cut, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [now - (now % HOUR_MS), record.surface, record.outcome, record.errorStage ?? null, record.errorClass ?? null, record.sttProvider ?? null, record.ttsProvider ?? null, record.spokenCut ?? null, record.durationMs ?? null],
    );
    if (now - (lastPrune.get(ctx.db) ?? 0) >= PRUNE_EVERY_MS) {
      lastPrune.set(ctx.db, now);
      ctx.db.exec('DELETE FROM cal_voice_outcomes WHERE at < ?', [now - VOICE_OUTCOME_RETENTION_DAYS * DAY_MS]);
    }
  } catch (err) {
    ctx.log.warn({ err }, 'could not record a voice outcome');
  }
}

/* What went wrong, as a class ------------------------------------------------------------------ */

/** The status a speech provider's error message names ("ElevenLabs STT failed: 503 ..."), for providers that throw a plain Error. */
const STATUS_IN_MESSAGE = /\bfailed: (\d{3})\b/;
const TIMEOUT_CODES = new Set(['UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT', 'UND_ERR_BODY_TIMEOUT', 'ETIMEDOUT']);

/**
 * The class of a failure: what an operator would do about it, not what it said. A provider error that already names what
 * happened (`failure`, `timedOut`, `status`, as a retrying provider's own error does) is read as it is; a plain `Error` is read from the
 * status it carries or its message names, a timeout from its name, and a broken connection from `fetch`'s own. The message
 * is only ever looked at, never kept.
 */
export function classifyVoiceError(error: unknown): CalVoiceErrorClass {
  const e = (typeof error === 'object' && error !== null ? error : {}) as { name?: unknown; message?: unknown; status?: unknown; failure?: unknown; timedOut?: unknown; cause?: unknown };
  if (e.failure === 'unclear') return 'unclear';
  if (e.failure === 'too_long') return 'too_long';
  const code = typeof e.cause === 'object' && e.cause !== null ? (e.cause as { code?: unknown }).code : undefined;
  if (e.timedOut === true || e.name === 'TimeoutError' || (typeof code === 'string' && TIMEOUT_CODES.has(code))) return 'timeout';
  const named = typeof e.message === 'string' ? STATUS_IN_MESSAGE.exec(e.message)?.[1] : undefined;
  const status = typeof e.status === 'number' ? e.status : named ? Number(named) : undefined;
  if (status !== undefined) {
    if (status === 401 || status === 402 || status === 403) return 'refused';
    if (status === 429) return 'rate_limited';
    if (status >= 500) return 'upstream_5xx';
    if (status >= 400) return 'rejected';
  }
  if (e.failure === 'down' || code !== undefined || (error instanceof TypeError && e.message === 'fetch failed')) return 'unreachable';
  return 'unknown';
}

/* What kind of error ended a call, by its shape --------------------------------------------------- */

const nameOf = (error: unknown): unknown => (typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined);

/** A call that was cancelled (the listener left, the turn was called off): `fetch` and `throwIfAborted` end it with an `AbortError`. */
const isAbort = (error: unknown): boolean => nameOf(error) === 'AbortError';

/** A call that ran out of time, as the plain providers (`TimeoutError`) and the retrying ones (`timedOut`) say it. */
const isTimeout = (error: unknown): boolean => nameOf(error) === 'TimeoutError' || (typeof error === 'object' && error !== null && (error as { timedOut?: unknown }).timedOut === true);

/**
 * The app's own refusal (`HttpError`: consent withdrawn, a session or a membership gone, a budget or a rate limit), read by its
 * shape so it is not mistaken for a provider's error or a model's, which carry a `status` too. It is thrown by the app's own
 * re-checks, including the `beforeAttempt` a retry or a second provider asks first (D358).
 */
function ownRefusal(error: unknown): { readonly status: number } | null {
  if (nameOf(error) !== 'HttpError') return null;
  const status = (error as { status?: unknown }).status;
  return typeof status === 'number' ? { status } : null;
}

/** The statuses of the app's own refusal that mean the member's access went while the request was under way. */
const ACCESS_LOST = new Set([401, 403, 404]);

/** The class of the app's own refusal: its status, with its own 5xx (a busy decoder, nothing to say) not blamed on an upstream. */
function ownClass(status: number): CalVoiceErrorClass {
  if (status === 401 || status === 402 || status === 403) return 'refused';
  if (status === 429) return 'rate_limited';
  return status >= 500 ? 'unknown' : 'rejected';
}

/* One request's record ---------------------------------------------------------------------------- */

/** What a turn that ran to its end returned (`runVoiceTurn`). */
interface TurnResult {
  readonly outcome: 'silent' | 'stopped' | 'answered';
  readonly spokenCut?: SpokenCut;
}

export interface VoiceRecorder {
  /** The provider to use in its place: it behaves the same, hands every call and answer through, and notes whether it was the one that failed. */
  watchStt(stt: SttProvider): SttProvider;
  watchTts(tts: TtsProvider): TtsProvider;
  /** The failure the route is about to throw happened in this stage, though no provider threw it (a speech provider that sent no audio). */
  blame(stage: CalVoiceErrorStage): void;
  /** The request is over: it returned a result, or it threw. Only the first call writes a row. */
  settle(settled: { readonly result: TurnResult } | { readonly error: unknown }): void;
  /** Run a request's work and settle it: with what `outcomeOf` says when it returns, with the error when it throws. */
  run<T>(work: () => Promise<T>, outcomeOf: () => 'answered' | 'silent'): Promise<T>;
}

export interface VoiceRecorderOptions {
  readonly surface: CalVoiceSurface;
  /** The configured providers, named in the row; absent where the request used none. */
  readonly sttProvider?: string;
  readonly ttsProvider?: string;
  /**
   * Why the request was called off, once it was: `left` is the listener (a barge-in, a closed connection, access gone), `deadline` the server's own
   * time limit for the whole request. The first is `interrupted`, whatever the request was doing; the second is a failure.
   */
  readonly endedBy: () => 'left' | 'deadline' | undefined;
}

/**
 * Record how one request to the voice path ended: a turn on the voice socket, a dictation, a spoken car answer. The request runs
 * against the recorder's providers, which hand every call through untouched and only note the stage of the first one that failed on
 * its own, so the row can say whether speech-to-text, text-to-speech or something else (the model, access, the database) failed.
 *
 * A call is not said to have failed when it was cancelled (the turn's signal, or `StreamedSpeech` cutting a clip off because the
 * model failed) or when the app's own check refused it (consent withdrawn before a retry): neither is the provider's.
 */
export function voiceRecorder(ctx: Pick<AppContext, 'db' | 'log'>, options: VoiceRecorderOptions): VoiceRecorder {
  const started = Date.now();
  let failedStage: CalVoiceErrorStage | undefined;
  const noteFailure = (stage: CalVoiceErrorStage, error: unknown, signal: AbortSignal | undefined) => {
    const calledOff = isAbort(error) || (signal?.aborted === true && !isTimeout(error));
    if (calledOff || ownRefusal(error)) return;
    failedStage ??= stage;
  };
  let settledOnce = false;
  const recorder: VoiceRecorder = {
    watchStt: (stt) => ({
      name: stt.name,
      model: stt.model,
      ...(stt.estimatedCostUsdPerMinute !== undefined ? { estimatedCostUsdPerMinute: stt.estimatedCostUsdPerMinute } : {}),
      transcribe: async (...args) => {
        try {
          return await stt.transcribe(...args);
        } catch (error) {
          noteFailure('stt', error, args[2]?.signal);
          throw error;
        }
      },
    }),
    watchTts: (tts) => ({
      name: tts.name,
      model: tts.model,
      outputMimeType: tts.outputMimeType,
      accepts: (voice) => tts.accepts(voice),
      speak: (...args) => (async function* () {
        try {
          yield* tts.speak(...args);
        } catch (error) {
          noteFailure('tts', error, args[1].signal);
          throw error;
        }
      })(),
    }),
    blame: (stage) => { failedStage = stage; },
    settle(settled) {
      if (settledOnce) return;
      settledOnce = true;
      const base = {
        surface: options.surface,
        ...(options.sttProvider ? { sttProvider: options.sttProvider } : {}),
        ...(options.ttsProvider ? { ttsProvider: options.ttsProvider } : {}),
        durationMs: Date.now() - started,
      } as const;
      const ended = options.endedBy();
      if (!('error' in settled)) {
        const { outcome, spokenCut } = settled.result;
        return recordVoiceOutcome(ctx, { ...base, outcome: outcome === 'answered' && ended === 'left' ? 'interrupted' : outcome, ...(spokenCut ? { spokenCut } : {}) });
      }
      const { error } = settled;
      // The server's own time limit is a failure the operator wants to see, however the call it cut off ended; the deadline covers the whole answer, so no one provider is blamed.
      if (ended === 'deadline') return recordVoiceOutcome(ctx, { ...base, outcome: 'failed', errorStage: 'other', errorClass: 'timeout' });
      const own = ownRefusal(error);
      // Called off by the listener, or the member's access went while it was under way (consent withdrawn, the session or the membership gone): not a failure of the voice path.
      if (ended === 'left' || isAbort(error) || (own !== null && ACCESS_LOST.has(own.status))) return recordVoiceOutcome(ctx, { ...base, outcome: 'interrupted' });
      recordVoiceOutcome(ctx, { ...base, outcome: 'failed', errorStage: failedStage ?? 'other', errorClass: own ? ownClass(own.status) : classifyVoiceError(error) });
    },
    async run(work, outcomeOf) {
      try {
        const value = await work();
        recorder.settle({ result: { outcome: outcomeOf() } });
        return value;
      } catch (error) {
        recorder.settle({ error });
        throw error;
      }
    },
  };
  return recorder;
}

export interface VoiceTurnRecorder {
  /** The turn's speech providers, to be used in place of the configured ones. */
  readonly stt: SttProvider;
  readonly tts: TtsProvider;
  settle: VoiceRecorder['settle'];
}

/**
 * Record one spoken turn of the voice socket. `signal` is the turn's own: a turn that was called off (a barge-in, a new recording,
 * the connection closing, the member losing access) is `interrupted` whatever it was doing, even one that returned an answer,
 * because the listener did not hear it out.
 */
export function voiceTurnRecorder(ctx: Pick<AppContext, 'db' | 'log'>, turn: { readonly stt: SttProvider; readonly tts: TtsProvider; readonly signal: AbortSignal; readonly listenerGone?: AbortSignal }): VoiceTurnRecorder {
  // A listener who left (`listenerGone`) did not hear the turn out either, though the turn went on to save its answer (U2 F12): still `interrupted`.
  const recorder = voiceRecorder(ctx, { surface: 'turn', sttProvider: turn.stt.name, ttsProvider: turn.tts.name, endedBy: () => (turn.signal.aborted || turn.listenerGone?.aborted ? 'left' : undefined) });
  return { stt: recorder.watchStt(turn.stt), tts: recorder.watchTts(turn.tts), settle: (settled) => recorder.settle(settled) };
}

/* The report ----------------------------------------------------------------------------------- */

/** Counts per outcome, failure and cut for the last 7 and 30 days (docs/DEPLOY.md has the same as plain queries). */
export function voiceOutcomeReport(db: Db, now = Date.now()): CalVoiceOutcomeReport {
  return {
    retentionDays: VOICE_OUTCOME_RETENTION_DAYS,
    windows: CAL_VOICE_REPORT_WINDOWS.map((days) => {
      const since = now - days * DAY_MS;
      const outcomes = Object.fromEntries(CAL_VOICE_OUTCOMES.map((outcome) => [outcome, 0])) as Record<CalVoiceOutcome, number>;
      for (const row of db.all<{ outcome: CalVoiceOutcome; n: number }>('SELECT outcome, COUNT(*) AS n FROM cal_voice_outcomes WHERE at >= ? GROUP BY outcome', [since])) outcomes[row.outcome] = row.n;
      const failures = db.all<CalVoiceFailureCount>(
        `SELECT surface, error_stage AS stage, error_class AS errorClass,
                CASE error_stage WHEN 'stt' THEN stt_provider WHEN 'tts' THEN tts_provider END AS provider,
                COUNT(*) AS count
           FROM cal_voice_outcomes WHERE at >= ? AND outcome = 'failed'
          GROUP BY surface, stage, errorClass, provider
          ORDER BY count DESC, stage, errorClass, surface, provider`,
        [since],
      );
      const spokenCut = { tokens: 0, characters: 0 };
      for (const row of db.all<{ spoken_cut: SpokenCut; n: number }>('SELECT spoken_cut, COUNT(*) AS n FROM cal_voice_outcomes WHERE at >= ? AND spoken_cut IS NOT NULL GROUP BY spoken_cut', [since])) spokenCut[row.spoken_cut] = row.n;
      return { days, total: Object.values(outcomes).reduce((sum, n) => sum + n, 0), outcomes, failures, spokenCut };
    }),
  };
}
