import { CALIBRATION_MS, END_SILENCE_MS, IDLE_MS, MAX_TURN_MS, MIN_SPEECH_LEVEL, MIN_SPEECH_MS, SAMPLE_MS } from './speech-end-config';

/** D273: decide the turn locally. Silences and room audio between turns stay on the device. */
export function watchSpeechEnd(stream: MediaStream, finish: (heard: boolean) => void): () => void {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = 512;
  try {
    context.createMediaStreamSource(stream).connect(analyser);
  } catch (err) {
    void context.close().catch(() => {});
    throw err;
  }
  void context.resume().catch(() => {});

  const samples = new Float32Array(analyser.fftSize);
  const began = performance.now();
  let voiceBegan: number | null = null;
  let lastVoice: number | null = null;
  let noiseFloor = Infinity;

  const timer = setInterval(() => {
    const now = performance.now();
    analyser.getFloatTimeDomainData(samples);
    let energy = 0;
    for (const sample of samples) energy += sample * sample;
    const rms = Math.sqrt(energy / samples.length);
    if (now - began <= CALIBRATION_MS || noiseFloor === Infinity) {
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
    } else if (now - began >= (lastVoice === null ? IDLE_MS : MAX_TURN_MS)) {
      finish(lastVoice !== null);
    }
  }, SAMPLE_MS);

  return () => {
    clearInterval(timer);
    void context.close().catch(() => {});
  };
}
