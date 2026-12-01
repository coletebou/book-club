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
 * One row per turn: when, the club, the outcome, what failed and in which class, the providers, what cut the
 * spoken reply short, and how long it took. Never the member, the conversation, anything said or any message a
 * provider sent back: an error rate does not need them, and nothing here is a person's to erase or merge.
 */

/** How long a row is kept. The longest window the report shows is 30 days, so this is three of them. */
export const VOICE_OUTCOME_RETENTION_DAYS = 90;
const DAY_MS = 86_400_000;
const PRUNE_EVERY_MS = 3_600_000;

export interface VoiceOutcomeRecord {
  readonly clubId: string | null;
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
 * Write one row. Never throws: a turn that was answered is not undone by a counter that could not be written,
 * and a turn that failed must still show its own failure. Rows past their retention go, at most once an hour.
 */
export function recordVoiceOutcome(ctx: Pick<AppContext, 'db' | 'log'>, record: VoiceOutcomeRecord, now = Date.now()): void {
  try {
    ctx.db.exec(
      'INSERT INTO cal_voice_outcomes (at, club_id, surface, outcome, error_stage, error_class, stt_provider, tts_provider, spoken_cut, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      [now, record.clubId, record.surface, record.outcome, record.errorStage ?? null, record.errorClass ?? null, record.sttProvider ?? null, record.ttsProvider ?? null, record.spokenCut ?? null, record.durationMs ?? null],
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

/* One turn's record ---------------------------------------------------------------------------- */

/** What a turn that ran to its end returned (`runVoiceTurn`). */
interface TurnResult {
  readonly outcome: 'silent' | 'stopped' | 'answered';
  readonly spokenCut?: SpokenCut;
}

export interface VoiceTurnRecorder {
  /** The turn's speech providers, to be used in place of the configured ones: they behave the same and note which of them failed. */
  readonly stt: SttProvider;
  readonly tts: TtsProvider;
  /** The turn is over: it returned a result, or it threw. Only the first call writes a row. */
  settle(settled: { readonly result: TurnResult } | { readonly error: unknown }): void;
}

/**
 * Record one spoken turn of the voice socket. The turn runs against the recorder's providers, which hand every call and every
 * answer through untouched and only note the first one that threw, so the row can say whether speech-to-text, text-to-speech or
 * something else failed without the turn, the providers or their wrappers knowing about it.
 *
 * `signal` is the turn's own: a turn that was called off (a barge-in, a new recording, the connection closing, the member
 * losing access) is `interrupted` whatever it was doing, even one that returned an answer, because the listener did not hear it out.
 */
export function voiceTurnRecorder(ctx: Pick<AppContext, 'db' | 'log'>, turn: { readonly clubId: string; readonly stt: SttProvider; readonly tts: TtsProvider; readonly signal: AbortSignal }): VoiceTurnRecorder {
  const started = Date.now();
  let failedStage: CalVoiceErrorStage | undefined;
  const note = (stage: CalVoiceErrorStage) => { failedStage ??= stage; };
  const { stt, tts } = turn;
  const observedStt: SttProvider = {
    name: stt.name,
    model: stt.model,
    ...(stt.estimatedCostUsdPerMinute !== undefined ? { estimatedCostUsdPerMinute: stt.estimatedCostUsdPerMinute } : {}),
    transcribe: async (...args) => {
      try {
        return await stt.transcribe(...args);
      } catch (error) {
        note('stt');
        throw error;
      }
    },
  };
  const observedTts: TtsProvider = {
    name: tts.name,
    model: tts.model,
    outputMimeType: tts.outputMimeType,
    accepts: (voice) => tts.accepts(voice),
    speak: (...args) => (async function* () {
      try {
        yield* tts.speak(...args);
      } catch (error) {
        note('tts');
        throw error;
      }
    })(),
  };
  let settledOnce = false;
  return {
    stt: observedStt,
    tts: observedTts,
    settle(settled) {
      if (settledOnce) return;
      settledOnce = true;
      const base = { clubId: turn.clubId, surface: 'turn', sttProvider: stt.name, ttsProvider: tts.name, durationMs: Date.now() - started } as const;
      if ('error' in settled) {
        if (turn.signal.aborted) return recordVoiceOutcome(ctx, { ...base, outcome: 'interrupted' });
        return recordVoiceOutcome(ctx, { ...base, outcome: 'failed', errorStage: failedStage ?? 'other', errorClass: classifyVoiceError(settled.error) });
      }
      const { outcome, spokenCut } = settled.result;
      recordVoiceOutcome(ctx, { ...base, outcome: outcome === 'answered' && turn.signal.aborted ? 'interrupted' : outcome, ...(spokenCut ? { spokenCut } : {}) });
    },
  };
}

/**
 * A speech-to-text provider that counts each call it makes as one `dictation` (a recording turned into a draft, with no
 * conversation): `answered` with some words, `silent` with none, `failed` with its class. It hands the call and its answer
 * through untouched.
 */
export function recordedDictation(ctx: Pick<AppContext, 'db' | 'log'>, clubId: string, stt: SttProvider): SttProvider {
  return {
    name: stt.name,
    model: stt.model,
    ...(stt.estimatedCostUsdPerMinute !== undefined ? { estimatedCostUsdPerMinute: stt.estimatedCostUsdPerMinute } : {}),
    transcribe: async (...args) => {
      const started = Date.now();
      const base = { clubId, surface: 'dictation', sttProvider: stt.name, durationMs: 0 } as const;
      try {
        const result = await stt.transcribe(...args);
        recordVoiceOutcome(ctx, { ...base, outcome: result.text.trim() ? 'answered' : 'silent', durationMs: Date.now() - started });
        return result;
      } catch (error) {
        recordVoiceOutcome(ctx, { ...base, outcome: 'failed', errorStage: 'stt', errorClass: classifyVoiceError(error), durationMs: Date.now() - started });
        throw error;
      }
    },
  };
}

/**
 * A text-to-speech provider that counts each spoken answer it makes as one `car` outcome (the spoken answer the car and the
 * phone ask for over HTTP): `answered` when the audio came whole, `failed` when the provider threw or sent none, `interrupted`
 * when the request was called off (its timeout, the client leaving) before the audio ended.
 */
export function recordedCarSpeech(ctx: Pick<AppContext, 'db' | 'log'>, clubId: string, tts: TtsProvider): TtsProvider {
  return {
    name: tts.name,
    model: tts.model,
    outputMimeType: tts.outputMimeType,
    accepts: (voice) => tts.accepts(voice),
    speak: (text, options) => (async function* () {
      const started = Date.now();
      const base = { clubId, surface: 'car', ttsProvider: tts.name } as const;
      const duration = () => ({ durationMs: Date.now() - started });
      let chunks = 0;
      let recorded = false;
      try {
        for await (const chunk of tts.speak(text, options)) {
          chunks += 1;
          yield chunk;
        }
        recorded = true;
        recordVoiceOutcome(ctx, chunks > 0
          ? { ...base, outcome: 'answered', ...duration() }
          : { ...base, outcome: 'failed', errorStage: 'tts', errorClass: 'unknown', ...duration() });
      } catch (error) {
        recorded = true;
        recordVoiceOutcome(ctx, options.signal.aborted ? { ...base, outcome: 'interrupted', ...duration() } : { ...base, outcome: 'failed', errorStage: 'tts', errorClass: classifyVoiceError(error), ...duration() });
        throw error;
      } finally {
        // The listener of this generator stopped before its end: called off, or what it did with the audio failed.
        if (!recorded) recordVoiceOutcome(ctx, options.signal.aborted ? { ...base, outcome: 'interrupted', ...duration() } : { ...base, outcome: 'failed', errorStage: 'other', errorClass: 'unknown', ...duration() });
      }
    })(),
  };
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
