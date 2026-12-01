/** How hands-free Cal decides a spoken question is over (D273). Kept apart so the measurements can try other values. */
export const SAMPLE_MS = 50;
export const CALIBRATION_MS = 300;
export const MIN_SPEECH_LEVEL = 0.02;
export const MIN_SPEECH_MS = 150;
/** Quiet this long after the last voiced moment ends the question. */
export const END_SILENCE_MS = 1000;
export const IDLE_MS = 12_000;
export const MAX_TURN_MS = 25_000;
