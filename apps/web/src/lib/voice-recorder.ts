import { pickVoiceMimeType } from './media-capture';

/**
 * One place for the two bits of browser audio plumbing that several surfaces repeated: building a
 * MediaRecorder for voice, and wiring a microphone stream to an AnalyserNode. Only that plumbing
 * lives here. Each surface still asks for its own microphone (`getUserMedia`), checks its own
 * consent and supersession, and runs its own start, stop, fault and timer code, because those are
 * permission flows that differ on purpose (Q4-04 aligned only the notes recorder).
 */

/**
 * Which type a recorded Blob is labelled with. The surfaces disagreed, and the server is exact about
 * the label it gets (the dictation route looks the type up in a fixed map), so each keeps its rule:
 *
 * - `picked-first`: the type this module asked the recorder for, then the recorder's own.
 * - `recorder-first`: the recorder's own type, then the one asked for.
 * - `recorder-then-chunk`: the recorder's own type, then the first captured chunk's, then the one
 *   asked for. Dictation's rule.
 *
 * Every rule ends in `audio/webm` when nothing named a type, so a Blob is never sent untyped.
 */
export type BlobTypeRule = 'picked-first' | 'recorder-first' | 'recorder-then-chunk';

export interface VoiceRecorderHandle {
  readonly recorder: MediaRecorder;
  /** The type asked for (the first one the browser says it can record), or undefined when it was left to the browser. */
  readonly pickedType: string | undefined;
  /** The label for a Blob made from `chunks`, read now (a recorder only knows its own type once it exists). */
  blobType(chunks?: readonly Blob[]): string;
}

export const FALLBACK_VOICE_TYPE = 'audio/webm';

/**
 * Build a MediaRecorder on `stream` in the best type this browser records, passing options only when
 * a type was picked, and say how to label what it records. Does not start it or set any handler.
 */
export function openVoiceRecorder(stream: MediaStream, rule: BlobTypeRule): VoiceRecorderHandle {
  const pickedType = pickVoiceMimeType();
  const recorder = pickedType ? new MediaRecorder(stream, { mimeType: pickedType }) : new MediaRecorder(stream);
  return {
    recorder,
    pickedType,
    blobType(chunks = []) {
      const own = recorder.mimeType;
      const first = rule === 'picked-first' ? pickedType || own : rule === 'recorder-first' ? own || pickedType : own || chunks[0]?.type || pickedType;
      return first || FALLBACK_VOICE_TYPE;
    },
  };
}

export interface LevelTap {
  readonly context: AudioContext;
  readonly analyser: AnalyserNode;
  /** Let the audio context go. Safe to call more than once and never throws. */
  close(): void;
}

/**
 * Wire `stream` to a new AnalyserNode of `fftSize` samples. If any step throws, the context made so
 * far is closed before the error is rethrown, so a stream that cannot be tapped leaves nothing
 * running. `resume` starts the context straight away (it can begin suspended under autoplay rules);
 * a resume that is refused is ignored.
 */
export function openLevelTap(stream: MediaStream, fftSize: number, options: { resume?: boolean } = {}): LevelTap {
  const context = new AudioContext();
  let analyser: AnalyserNode;
  try {
    analyser = context.createAnalyser();
    analyser.fftSize = fftSize;
    context.createMediaStreamSource(stream).connect(analyser);
  } catch (err) {
    void context.close().catch(() => {});
    throw err;
  }
  if (options.resume) void context.resume().catch(() => {});
  return {
    context,
    analyser,
    close() {
      try {
        void context.close().catch(() => {});
      } catch {
        // already closed
      }
    },
  };
}
