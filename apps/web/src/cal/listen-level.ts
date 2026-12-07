/**
 * D374: how loud the listener is, for a small meter beside "Listening…". It reads what `watchSpeechEnd` already measures on its own
 * analyser every 50 ms (the microphone is opened once, for the turn, and its level tap is that one), so a second audio path costs
 * nothing and the end-of-speech thresholds stay what they were.
 */

/** Below this root-mean-square the room is taken for silence: the meter's resting state. */
const SILENCE_RMS = 0.005;
/** At or above this a voice is as loud as the meter shows. A close, ordinary voice reads about 0.05 to 0.2. */
const FULL_RMS = 0.15;
/** Each 50 ms reading keeps this share of the last one, so a syllable's gap does not make the bars flicker. */
const RELEASE = 0.7;

/** A reading of the analyser, as a shape for the meter: 0 for silence, 1 for a loud voice, rising quicker than the loudness itself. */
export function meterLevel(rms: number): number {
  if (!(rms > SILENCE_RMS)) return 0;
  return Math.min(1, Math.sqrt((rms - SILENCE_RMS) / (FULL_RMS - SILENCE_RMS)));
}

/** One listening turn's level, shared by the hook that owns the microphone and the meter that shows it. It keeps no timer of its own. */
export interface ListenLevel {
  /** The smoothed level right now, 0 to 1. */
  readonly value: number;
  /** A reading of the analyser's root-mean-square. Fast to rise, slow to fall. */
  push(rms: number): void;
  /** The listening is over: back to silence, told to every subscriber. */
  reset(): void;
  /** Called with each new level; the returned function stops it. */
  subscribe(listener: (level: number) => void): () => void;
}

export function createListenLevel(): ListenLevel {
  let value = 0;
  const listeners = new Set<(level: number) => void>();
  const set = (next: number) => {
    value = next;
    for (const listener of [...listeners]) listener(value);
  };
  return {
    get value() {
      return value;
    },
    push: (rms) => set(Math.max(meterLevel(rms), value * RELEASE)),
    reset: () => {
      if (value !== 0) set(0);
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
  };
}
