/** How often the microphone and the reference are read. */
const SAMPLE_MS = 50;
/** What is read each time: the latest 4096 samples (85 ms at 48 kHz), so that every read overlaps the one before it and no sound falls between them. */
const WINDOW_SAMPLES = 4096;
/** The quietest voice that can interrupt Cal: rms of that window. Below it a room, a cough at a distance or a leak is not a person. */
const MIN_VOICE_LEVEL = 0.035;
/** A voice must also stand this far above the room's quietest moment in the last NOISE_MEMORY_MS. */
const NOISE_MARGIN = 0.015;
const NOISE_MEMORY_MS = 3000;
/**
 * Cal's own sound comes back through the speakers and the room, after the browser's echo cancellation has taken most of it
 * out: how much, as a share of what was played, is learned from the reads of the last LEAK_MEMORY_MS (the level that 9 in 10
 * of them were at, once there are LEARN_FRAMES of them). Until then it is taken to be LEAK_PRIOR, which is a poor canceller's,
 * so the first half second of a reply is the hardest to interrupt, and it never goes below LEAK_MIN or above LEAK_MAX.
 */
const LEAK_PRIOR = 0.3;
const LEAK_MIN = 0.02;
const LEAK_MAX = 0.6;
const LEAK_MEMORY_MS = 2000;
const LEARN_FRAMES = 10;
/** A voice stands this many times above that leak, and this far above it besides. */
const LEAK_HEADROOM = 1.8;
/** Without the reference, Cal's level is a guess, and so is the leak measured against it: the voice must stand this far above it. */
const LEAK_HEADROOM_UNREAD = 2.4;
const LEAK_MARGIN = 0.02;
/** Cal's level is the mean of this long: the sound takes a moment to come back, and a room rings on after it. */
const REFERENCE_HOLD_MS = 250;
/** Below this, Cal is not loud enough for a leak to be measured against it. */
const MIN_REFERENCE_LEVEL = 0.05;
/** When Cal is playing and the page cannot read what, the level it is taken to play at (a speech voice at a normal volume). */
const ASSUMED_REFERENCE_LEVEL = 0.2;
/**
 * Two of the last three reads must be a voice, so about 100 ms of one, and the gap a word's soft consonant leaves does not start
 * the count over ("Skip" has 200 ms of closure inside it; three of four, which I tried first, heard it 500 ms late).
 */
const CONFIRM_WINDOW = 3;
const CONFIRM_FRAMES = 2;

/**
 * Whether the listener is talking over Cal (D361), from what the microphone hears and what Cal is playing. The browser's echo
 * cancellation has already taken most of Cal's audio out of the microphone; what is left is about as loud as Cal is, times a
 * share the reads before show. A read is a voice when it is louder than the room, than a fixed minimum, and than that leak of
 * what Cal is playing, by a clear margin. Without a reading of Cal's level, he is taken to play at a fixed level whenever his
 * player runs, so the voice must be louder than what the microphone has been hearing while he plays, by a wider margin.
 */
export class SpeakOverDetector {
  private readonly mic: { at: number; level: number }[] = [];
  private readonly reference: { at: number; level: number }[] = [];
  private readonly leaks: { at: number; ratio: number }[] = [];
  private readonly recent: boolean[] = [];
  private done = false;

  /** The room's quietest level in the last few seconds, which a speech detector that follows can take as its floor. */
  noiseFloor(): number {
    return this.mic.length ? Math.min(...this.mic.map((m) => m.level)) : 0;
  }

  /** One read: the microphone's level, Cal's level (null when it cannot be read), whether Cal's player is running. True once, when the listener is heard. */
  step(now: number, mic: number, reference: number | null, playing: boolean): boolean {
    if (this.done) return false;
    this.mic.push({ at: now, level: mic });
    while (this.mic[0]!.at < now - NOISE_MEMORY_MS) this.mic.shift();
    this.reference.push({ at: now, level: reference ?? (playing ? ASSUMED_REFERENCE_LEVEL : 0) });
    while (this.reference[0]!.at < now - REFERENCE_HOLD_MS) this.reference.shift();
    const played = this.reference.reduce((sum, r) => sum + r.level, 0) / this.reference.length;
    while (this.leaks.length && this.leaks[0]!.at < now - LEAK_MEMORY_MS) this.leaks.shift();

    const noise = this.noiseFloor();
    // The leak is what 9 in 10 of the frames before were at: the few frames of a voice that began below the line do not move it.
    const ratios = this.leaks.map((l) => l.ratio).sort((a, b) => a - b);
    const learned = ratios.length >= LEARN_FRAMES ? ratios[Math.floor(0.9 * (ratios.length - 1))]! : null;
    const leak = learned === null ? LEAK_PRIOR : Math.min(LEAK_MAX, Math.max(LEAK_MIN, learned));
    const needed = Math.max(MIN_VOICE_LEVEL, noise + NOISE_MARGIN, (reference === null ? LEAK_HEADROOM_UNREAD : LEAK_HEADROOM) * leak * played + LEAK_MARGIN);
    const voice = mic > needed;
    if (!voice && played >= MIN_REFERENCE_LEVEL) this.leaks.push({ at: now, ratio: Math.max(0, mic - noise) / played });

    this.recent.push(voice);
    if (this.recent.length > CONFIRM_WINDOW) this.recent.shift();
    if (voice && this.recent.filter(Boolean).length >= CONFIRM_FRAMES) {
      this.done = true;
      return true;
    }
    return false;
  }
}

/** A media element that Firefox's older name for `captureStream` may be on. */
type Capturable = HTMLMediaElement & { mozCaptureStream?: () => MediaStream };

/** What reads one element's sound, for one source of it: nothing, when the browser will not let the page (or not yet). */
interface ReferenceTap {
  /** The source the tap was made for: a reply is played as clip after clip on one element, and a tap is good for one clip. */
  readonly src: string;
  readonly analyser: AnalyserNode | null;
  readonly samples: Float32Array<ArrayBuffer> | null;
  readonly source: MediaStreamAudioSourceNode | null;
  readonly tries: number;
  /** When the analyser holds a whole window of the clip's sound; before, it reads low and is not trusted. */
  readonly readyAt: number;
}

/** An element whose sound cannot be read is asked this many times (it may only have no audio track yet) before it is taken as unreadable. */
const TAP_TRIES = 20;
/** A new tap's analyser has not yet filled its window of samples: until it has, the reference is unknown rather than low. */
const TAP_WARMUP_MS = 100;

const level = (analyser: AnalyserNode, samples: Float32Array<ArrayBuffer>): number => {
  analyser.getFloatTimeDomainData(samples);
  let energy = 0;
  for (const sample of samples) energy += sample * sample;
  return Math.sqrt(energy / samples.length);
};

/**
 * D361: while Cal's reply is on its way or playing, listen on the microphone that is already open (with the echo
 * cancellation it was asked for) and call `onSpeech` once when the listener starts talking over it. `playing`
 * lists the media elements Cal's sound comes from (the reply, the wait cue); where the browser lets a page read
 * one (`captureStream`, which does not change what is heard) its level is the reference, and where not, the
 * element's running is the only thing known. Nothing here is recorded or sent anywhere.
 */
export function watchSpeakOver(
  stream: MediaStream,
  playing: () => readonly (HTMLMediaElement | null | undefined)[],
  onSpeech: () => void,
): { stop(): void; noiseFloor(): number } {
  const context = new AudioContext();
  const analyser = context.createAnalyser();
  analyser.fftSize = WINDOW_SAMPLES;
  try {
    context.createMediaStreamSource(stream).connect(analyser);
  } catch (err) {
    void context.close().catch(() => {});
    throw err;
  }
  void context.resume().catch(() => {});

  const samples = new Float32Array(analyser.fftSize);
  const detector = new SpeakOverDetector();
  const taps = new WeakMap<HTMLMediaElement, ReferenceTap>();
  /**
   * A streamed reply (D354) changes the element's `src` for every clip, and a captured stream stays with the track it was
   * made with: that track goes dead after the clip it was taken in (the review of this row proved it in Chromium). So a tap
   * lasts one source; when the source changes the old one is dropped and a new one is made from a fresh `captureStream()`.
   */
  const tap = (el: HTMLMediaElement, now: number): ReferenceTap => {
    const src = el.currentSrc || el.src || '';
    const before = taps.get(el);
    const same = before?.src === src;
    if (before && same && (before.analyser || before.tries >= TAP_TRIES)) return before;
    if (before && !same) {
      try { before.source?.disconnect(); } catch { /* already gone */ }
    }
    let found: ReferenceTap = { src, analyser: null, samples: null, source: null, tries: same ? before.tries + 1 : 1, readyAt: 0 };
    try {
      const media = el as Capturable;
      const captured = media.captureStream?.() ?? media.mozCaptureStream?.();
      if (captured && captured.getAudioTracks().some((track) => track.readyState !== 'ended')) {
        const tapAnalyser = context.createAnalyser();
        tapAnalyser.fftSize = WINDOW_SAMPLES;
        const source = context.createMediaStreamSource(captured);
        source.connect(tapAnalyser);
        found = { ...found, analyser: tapAnalyser, samples: new Float32Array(tapAnalyser.fftSize), source, readyAt: now + TAP_WARMUP_MS };
      }
    } catch {
      // No reference from this element: it is told apart by running alone.
    }
    taps.set(el, found);
    return found;
  };

  const timer = setInterval(() => {
    const now = performance.now();
    const elements = playing().filter((el): el is HTMLMediaElement => !!el);
    const running = elements.filter((el) => !el.paused && !el.ended);
    let reference: number | null = null;
    for (const el of running) {
      const { analyser: tapAnalyser, samples: tapSamples, readyAt } = tap(el, now);
      if (!tapAnalyser || !tapSamples || now < readyAt) {
        // One of the sounds cannot be read (or not yet): the reference is not whole, so none of it is trusted, and it is not zero.
        reference = null;
        break;
      }
      reference = Math.max(reference ?? 0, level(tapAnalyser, tapSamples));
    }
    if (detector.step(now, level(analyser, samples), running.length ? reference : 0, running.length > 0)) {
      clearInterval(timer);
      onSpeech();
    }
  }, SAMPLE_MS);

  return {
    stop() {
      clearInterval(timer);
      void context.close().catch(() => {});
    },
    noiseFloor: () => detector.noiseFloor(),
  };
}
