import { useEffect, useEffectEvent, useMemo, useRef, useState } from 'react';
import { LIMITS } from '@bookclub/shared';
import { microphoneErrorMessage, pickVoiceMimeType, supportsVoiceRecording } from '../lib/media-capture';
import { listeningCaptureAllowed, subscribeCarPlay, useListeningCaptureAllowed } from '../player/native-bridge';
import { usePauseAudiobookWhile } from '../player/pauseWhile';
import { Icon } from './Icon';

type RecordState = 'idle' | 'starting' | 'recording' | 'paused' | 'preview';

/** Said when the browser ends a take the member did not end: the audio it had is kept (Q4-04). */
export const VOICE_RECORDER_STOPPED_EARLY = 'The recording stopped early. What was captured so far is kept: listen to it and use it, or record again.';
/** Said when it stopped before any audio was captured, so there is nothing to keep. */
export const VOICE_RECORDER_STOPPED_EMPTY = 'The recording stopped early, before anything was captured. Try again.';

/** How long to wait for the stop event after an error before ending the take with what had arrived. */
const VOICE_RECORDER_FAULT_WAIT_MS = 2000;

function formatSeconds(ms: number): string {
  const s = Math.floor(ms / 1000);
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

/**
 * Record a voice note in the browser (D140): a level meter while recording, pause and resume,
 * re-record, and a preview before it is attached. The audiobook (if playing) pauses while this
 * is live or its preview plays, and resumes after (player/pauseWhile.ts).
 */
export function VoiceRecorder({ onUse, onCancel, autoStart = false }: { onUse: (blob: Blob, mimeType: string, durationMs: number) => void; onCancel: () => void; autoStart?: boolean }) {
  const [state, setState] = useState<RecordState>('idle');
  const [elapsedMs, setElapsedMs] = useState(0);
  const [level, setLevel] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [previewPlaying, setPreviewPlaying] = useState(false);
  const canCapture = useListeningCaptureAllowed();
  const [blob, setBlob] = useState<Blob | null>(null);
  const mimeTypeRef = useRef<string>('');
  const streamRef = useRef<MediaStream | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const chunksRef = useRef<Blob[]>([]);
  const audioCtxRef = useRef<AudioContext | null>(null);
  const analyserRef = useRef<AnalyserNode | null>(null);
  const rafRef = useRef<number | null>(null);
  // The wall-clock moment "elapsed 0" would have been, so elapsed time is Date.now() minus this
  // (re-anchored on resume to account for the gap while paused: see resume()).
  const startedAtRef = useRef(0);
  const audioElRef = useRef<HTMLAudioElement | null>(null);
  const requestRef = useRef<object | null>(null);
  /** The member (or the five minute limit) has asked this take to stop: its stop is not a fault. */
  const stopAskedRef = useRef(false);
  /** The wait for a stop event after the recorder reported an error (see start()). */
  const faultTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  usePauseAudiobookWhile(state === 'recording' || state === 'paused' || previewPlaying);

  const stopMeter = () => {
    if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
    rafRef.current = null;
  };

  const teardown = () => {
    if (faultTimerRef.current !== null) clearTimeout(faultTimerRef.current);
    faultTimerRef.current = null;
    requestRef.current = null;
    stopMeter();
    streamRef.current?.getTracks().forEach((t) => t.stop());
    streamRef.current = null;
    void audioCtxRef.current?.close().catch(() => {});
    audioCtxRef.current = null;
    analyserRef.current = null;
  };

  // Unmount only: stop the microphone and close the audio context, whatever was reached.
  useEffect(() => () => teardown(), []);

  // Stop capture in the native event handler (D249), even before React removes these controls.
  const cancelForCar = useEffectEvent(() => {
    if (listeningCaptureAllowed() || state === 'preview') return;
    const recorder = recorderRef.current;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      recorder.onstop = null;
    }
    teardown();
    if (recorder?.state === 'recording' || recorder?.state === 'paused') recorder.stop();
    onCancel();
  });
  useEffect(() => {
    const unsubscribe = subscribeCarPlay(() => cancelForCar());
    cancelForCar();
    return unsubscribe;
  }, []);

  const meter = () => {
    // The elapsed-time clock runs regardless; the level itself needs an analyser (not every
    // stream can be wired to one, start()'s own try/catch), and stays at 0 without one.
    const analyser = analyserRef.current;
    if (analyser) {
      const data = new Uint8Array(analyser.frequencyBinCount);
      analyser.getByteTimeDomainData(data);
      let sum = 0;
      for (const v of data) sum += (v - 128) ** 2;
      setLevel(Math.min(1, Math.sqrt(sum / data.length) / 48));
    }
    setElapsedMs(Date.now() - startedAtRef.current);
    rafRef.current = requestAnimationFrame(meter);
  };

  const start = async () => {
    if (requestRef.current || !listeningCaptureAllowed()) return;
    setError(null);
    if (!supportsVoiceRecording()) {
      setError('This browser cannot record audio.');
      return;
    }
    const request = {};
    requestRef.current = request;
    setState('starting');
    try {
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      if (requestRef.current !== request || !listeningCaptureAllowed()) {
        stream.getTracks().forEach((track) => track.stop());
        if (requestRef.current === request) {
          teardown();
          setState('idle');
          onCancel();
        }
        return;
      }
      streamRef.current = stream;
      // The level meter is a nicety: a stream the AnalyserNode cannot be wired to (a fake device,
      // an odd browser) must not stop the recording itself from working.
      try {
        const ctx = new AudioContext();
        audioCtxRef.current = ctx;
        const source = ctx.createMediaStreamSource(stream);
        const analyser = ctx.createAnalyser();
        analyser.fftSize = 512;
        source.connect(analyser);
        analyserRef.current = analyser;
      } catch {
        void audioCtxRef.current?.close().catch(() => {});
        audioCtxRef.current = null;
        analyserRef.current = null;
      }
      const mimeType = pickVoiceMimeType();
      mimeTypeRef.current = mimeType ?? '';
      const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
      chunksRef.current = [];
      recorder.ondataavailable = (e) => {
        if (e.data.size > 0) chunksRef.current.push(e.data);
      };
      stopAskedRef.current = false;
      // A take ends once, in the recorder's own stop event: with no timeslice the audio comes in a
      // single `dataavailable` at stop, after any `error`, so finishing on the error would find
      // nothing captured and lose a take that was in fact kept. An error only marks the take as
      // faulted and makes sure the recorder is stopping; the stop event (or, if it never comes, the
      // short timer below) ends it. Ending it without being asked is a fault: the audio it had is
      // kept, the microphone is let go, and the member is told (Q4-04).
      let ended = false;
      let faulted = false;
      const end = () => {
        if (ended) return;
        ended = true;
        const fault = faulted || !stopAskedRef.current;
        const made = new Blob(chunksRef.current, { type: mimeTypeRef.current || recorder.mimeType || 'audio/webm' });
        teardown();
        if (fault && made.size === 0) {
          setError(VOICE_RECORDER_STOPPED_EMPTY);
          setState('idle');
          return;
        }
        if (fault) setError(VOICE_RECORDER_STOPPED_EARLY);
        setBlob(made);
        setState('preview');
      };
      recorder.onerror = () => {
        // A stop the member (or the limit) already asked for is not a fault; its stop event is coming.
        if (ended || stopAskedRef.current) return;
        faulted = true;
        stopMeter();
        // An error need not end the recorder: make sure it is stopping, whatever is already held.
        if (recorder.state !== 'inactive') {
          try {
            recorder.stop();
          } catch {
            // already ended
          }
        }
        // Only if the browser never sends its stop event: end with whatever had arrived.
        faultTimerRef.current = setTimeout(end, VOICE_RECORDER_FAULT_WAIT_MS);
      };
      recorder.onstop = end;
      recorderRef.current = recorder;
      startedAtRef.current = Date.now();
      recorder.start();
      setState('recording');
      setElapsedMs(0);
      meter();
    } catch (err) {
      if (requestRef.current !== request) return;
      setError(microphoneErrorMessage(err, 'Could not reach the microphone. Check its permission and try again.'));
      teardown();
      setState('idle');
    }
  };

  const startOnMount = useEffectEvent(() => { void start(); });
  useEffect(() => {
    if (!autoStart) return;
    let active = true;
    // Wait for the dialog to mount and avoid a second permission request on an effect replay.
    queueMicrotask(() => { if (active) startOnMount(); });
    return () => { active = false; };
  }, [autoStart]);

  // Stops itself at the limit, so nobody discovers it the hard way (a failed upload after five minutes).
  useEffect(() => {
    // Once: the recorder's stop event is asynchronous and the clock ticks on until it arrives.
    if (state === 'recording' && elapsedMs >= LIMITS.voiceNoteSeconds * 1000 && !stopAskedRef.current) {
      stopAskedRef.current = true;
      recorderRef.current?.stop();
    }
  }, [state, elapsedMs]);

  const pause = () => {
    recorderRef.current?.pause();
    setState('paused');
    stopMeter();
  };
  const resume = () => {
    if (!listeningCaptureAllowed()) return;
    const resumedAt = Date.now();
    recorderRef.current?.resume();
    setState('recording');
    startedAtRef.current = resumedAt - elapsedMs;
    meter();
  };
  const stop = () => {
    stopAskedRef.current = true;
    recorderRef.current?.stop();
  };
  const reRecord = () => {
    if (!listeningCaptureAllowed()) return;
    setBlob(null);
    setError(null);
    setElapsedMs(0);
    setState('idle');
  };

  const remaining = Math.max(0, LIMITS.voiceNoteSeconds * 1000 - elapsedMs);
  const previewUrl = useMemo(() => (blob ? URL.createObjectURL(blob) : null), [blob]);
  useEffect(() => () => {
    if (previewUrl) URL.revokeObjectURL(previewUrl);
  }, [previewUrl]);

  return (
    <div className="voice-recorder" data-testid="voice-recorder" data-state={state}>
      {error ? <p className="form-error" role="alert">{error}</p> : null}
      {state === 'idle' ? (
        <div className="row">
          <button type="button" className="btn btn-primary" onClick={() => void start()} data-testid="voice-record-start">
            <Icon name="mic" size={18} /> Record a voice note
          </button>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>
            Cancel
          </button>
        </div>
      ) : null}
      {state === 'starting' ? (
        <div className="row">
          <span role="status">Opening the microphone…</span>
          <button type="button" className="btn btn-ghost" onClick={onCancel}>Cancel</button>
        </div>
      ) : null}
      {state === 'recording' || state === 'paused' ? (
        <div className="voice-recording">
          <div className="level-meter" role="img" aria-label="Recording level">
            <span className="level-bar" style={{ transform: `scaleY(${0.1 + level * 0.9})` }} />
          </div>
          <time className="voice-elapsed" data-testid="voice-elapsed">
            {formatSeconds(elapsedMs)} · {formatSeconds(remaining)} left
          </time>
          <div className="row">
            {state === 'recording' ? (
              <button type="button" className="btn btn-ghost" onClick={pause} data-testid="voice-pause">
                <Icon name="pause" size={16} /> Pause
              </button>
            ) : (
              <button type="button" className="btn btn-ghost" onClick={resume} data-testid="voice-resume">
                <Icon name="play" size={16} /> Resume
              </button>
            )}
            <button type="button" className="btn btn-primary" onClick={stop} data-testid="voice-stop">
              <Icon name="stop" size={16} /> Stop
            </button>
          </div>
        </div>
      ) : null}
      {state === 'preview' && blob && previewUrl ? (
        <div className="voice-preview">
          <audio
            ref={audioElRef}
            controls
            src={previewUrl}
            data-testid="voice-preview-player"
            onPlay={() => setPreviewPlaying(true)}
            onPause={() => setPreviewPlaying(false)}
            onEnded={() => setPreviewPlaying(false)}
          />
          <div className="row">
            <button type="button" className="btn btn-ghost" onClick={reRecord} disabled={!canCapture} data-testid="voice-rerecord">
              <Icon name="redo" size={16} /> Re-record
            </button>
            <button type="button" className="btn btn-primary" onClick={() => onUse(blob, mimeTypeRef.current || blob.type, elapsedMs)} data-testid="voice-use">
              Use this recording
            </button>
            <button type="button" className="btn btn-ghost" onClick={onCancel}>
              Cancel
            </button>
          </div>
        </div>
      ) : null}
    </div>
  );
}
