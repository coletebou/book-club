-- How each Cal voice turn ended, so a failure rate can be read after a deploy has replaced the logs (D360).
-- One row per turn, dictation or spoken car answer: when (rounded down to the hour), what became of it,
-- and, when it failed, at which stage and in which class. No member, no club, no conversation, no words and
-- no provider message are kept: an error rate does not need to know who asked or where, and nothing here is
-- a person's to erase or merge, so nothing references another table. Rows go after `retentionDays`
-- (cal/voice/outcomes.ts).
CREATE TABLE cal_voice_outcomes (
  id          INTEGER PRIMARY KEY,
  -- Epoch milliseconds, rounded down to the hour: the day and the hour are all a rate needs, and a minute could be matched to a member's own cost-log row.
  at          INTEGER NOT NULL,
  surface     TEXT NOT NULL CHECK (surface IN ('turn', 'dictation', 'car')),
  outcome     TEXT NOT NULL CHECK (outcome IN ('answered', 'silent', 'stopped', 'interrupted', 'failed')),
  -- What failed: the speech-to-text call, the text-to-speech call, or anything else (the model, access, the database).
  error_stage TEXT CHECK (error_stage IN ('stt', 'tts', 'other')),
  error_class TEXT CHECK (error_class IN ('timeout', 'unreachable', 'refused', 'rate_limited', 'upstream_5xx', 'rejected', 'unclear', 'too_long', 'unknown')),
  -- The providers the turn was configured with ("elevenlabs", "openai"), null where the turn never used one.
  stt_provider TEXT,
  tts_provider TEXT,
  -- What cut a spoken reply short (D357), when something did.
  spoken_cut  TEXT CHECK (spoken_cut IN ('tokens', 'characters')),
  duration_ms INTEGER,
  CHECK ((outcome = 'failed') = (error_stage IS NOT NULL AND error_class IS NOT NULL))
);
CREATE INDEX cal_voice_outcomes_at ON cal_voice_outcomes(at);
