import { openLevelTap } from '../lib/voice-recorder';

const SAMPLE_MS = 50;
const CALIBRATION_MS = 300;
const MIN_SPEECH_LEVEL = 0.02;
const MIN_SPEECH_MS = 150;
const END_SILENCE_MS = 1000;
const IDLE_MS = 12_000;
/**
 * How long the first listen of a conversation waits for words (U2 F15): it opens as the panel does, from the player's "Ask Cal by voice",
 * and a member who opened it to get ready, or to read, was cut off at 12 seconds with the book still paused. Later listens, mid-conversation,
 * keep the shorter wait.
 */
export const FIRST_LISTEN_IDLE_MS = 30_000;
const MAX_TURN_MS = 25_000;

/**
 * D273: decide the turn locally. Silences and room audio between turns stay on the device. `roomLevel`, when the caller
 * has been listening already (D361: the listener spoke over Cal), is the room's level and stands in for the first
 * 300 ms of calibration, which a voice already speaking would otherwise be taken for. `onLevel`, when given, is told the
 * root-mean-square of every reading (D374), for a meter beside "Listening…": it only watches, and does not change when the turn ends.
 */
export function watchSpeechEnd(stream: MediaStream, finish: (heard: boolean) => void, roomLevel?: number, idleMs = IDLE_MS, onLevel?: (rms: number) => void): () => void {
  const tap = openLevelTap(stream, 512, { resume: true });
  const { analyser } = tap;

  const samples = new Float32Array(analyser.fftSize);
  const began = performance.now();
  let voiceBegan: number | null = null;
  let lastVoice: number | null = null;
  let noiseFloor = roomLevel ?? Infinity;

  const timer = setInterval(() => {
    const now = performance.now();
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const rms = Math.sqrt(energy / samples.length);
    // The meter is decoration: a reader that throws must not stop the question from ever ending.
    try {
      onLevel?.(rms);
    } catch {
      // ignored on purpose
    }
    if (roomLevel === undefined && (now - began <= CALIBRATION_MS || noiseFloor === Infinity)) {
      noiseFloor = Math.min(noiseFloor, rms);
      return;
    }
    if (rms >= Math.max(MIN_SPEECH_LEVEL, noiseFloor + 0.012, noiseFloor * 1.6)) {
      voiceBegan ??= now;
      if (now - voiceBegan >= MIN_SPEECH_MS) lastVoice = now;
    } else {
      voiceBegan = null;
    }

    if (lastVoice !== null && now - lastVoice >= END_SILENCE_MS) {
      finish(true);
    } else if (now - began >= (lastVoice === null ? idleMs : MAX_TURN_MS)) {
      finish(lastVoice !== null);
    }
  }, SAMPLE_MS);

  return () => {
    clearInterval(timer);
    tap.close();
  };
}
