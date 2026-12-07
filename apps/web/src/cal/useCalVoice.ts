import { useCallback, useEffect, useRef, useState } from 'react';
import { CAL_HANDS_FREE_MAX_MS, CAL_HANDS_FREE_MAX_TURNS } from '@bookclub/shared';
import { microphoneErrorMessage, stopCaptureOnCarPlay, supportsVoiceRecording } from '../lib/media-capture';
import { openVoiceRecorder } from '../lib/voice-recorder';
import { isIos } from '../lib/ios';
import { isNativeApp, listeningCaptureAllowed, useListeningCaptureAllowed } from '../player/native-bridge';
import { usePauseAudiobookWhile } from '../player/pauseWhile';
import { createListenLevel, type ListenLevel } from './listen-level';
import { oneMomentBlob } from './oneMoment';
import type { watchSpeakOver as WatchSpeakOver } from './speak-over';
import type { watchSpeechEnd as WatchSpeechEnd } from './speech-end';

// The server's WebSocket payload limit applies to each message, even within one voice turn.
const CAL_VOICE_FRAME_BYTES = 64 * 1024;
const REPLY_SETTLE_MS = 500;
/**
 * How long after the server has the words of the question (its `transcript` message), with no reply begun, the short "one moment"
 * cue plays (D355), as it does on CarPlay. Counted from there so that it is the model's wait that it covers, not the speech to text.
 */
const WAIT_CUE_MS = 2_000;
/** A cue still playing when the reply's first clip does is faded out over this long, in steps, rather than cut dead (D355). */
const CUE_FADE_MS = 150;
const CUE_FADE_STEP_MS = 25;
/** A room louder than this is not taken for the quiet the listener's own recording measures itself against (D361). */
const SPEAK_OVER_MAX_ROOM_LEVEL = 0.03;
/**
 * How long a push-to-talk session keeps its microphone and its socket for the next press (D362): from the release while the turn is
 * answered, and again from the end of the reply. The microphone indicator is on all that time, so it is short; the same number is
 * the wait before the page lets go of a session nobody is asking in.
 */
const CAL_PUSH_TO_TALK_IDLE_MS = 30_000;
/** A kept socket whose turn has not ended this long after the window closed the microphone is given up: the server has hung (D362). */
const CAL_PUSH_TO_TALK_STUCK_MS = 300_000;
const HANDS_FREE_LIMIT = 'Hands-free listening ended. Tap Talk hands-free to start again.';
/** How long a new voice socket may take to open before the page says so and lets the microphone go (U2 F1, D363). Not counted while a microphone prompt is open and the socket is. */
const CAL_CONNECT_TIMEOUT_MS = 8_000;
/** What the browser's refusal of the microphone is told as (F3): where to change it, and the way round it. */
const MICROPHONE_BLOCKED = "Cal can't hear you because microphone access is blocked. Allow the microphone for this site in your browser settings, or type your question.";
/** How long after the question is understood, with no reply begun, the panel says Cal is still thinking (F10): a sign, not a sound. */
const STILL_THINKING_MS = 6_000;
/** How long the line that says where a saved answer is waits for the chat to bring that answer in (F4). */
const SAVED_REFRESH_WAIT_MS = 3_000;
/** What a clip is given beyond its own length to end, while an error waits for it (F5): a player the system paused with no `ended` or `error` must not hold the error back for ever. */
const CLIP_STALL_MARGIN_MS = 5_000;
/** The same, for a clip whose length the player does not know. Far longer than one sentence takes to say. */
const CLIP_STALL_UNKNOWN_MS = 30_000;
/** How long a pause that is not the listener's is waited out before the reading is over (A3): a call-waiting tone, Siri or a lost audio focus ends and plays on. */
const CLIP_PAUSE_GRACE_MS = 4_000;
const LEFT_THE_APP = 'Cal stopped listening because you left the app.';
const CONNECTION_DROPPED = 'Cal’s connection dropped. Try again.';
const CHAT_GONE = 'This chat is gone. Start a new chat.';
const VOICE_NOT_SET_UP = 'Voice isn’t set up on this server right now. Type your question.';
const CONNECT_FAILED = 'Could not reach Cal. Check your connection and try again.';
/** The sentence for a microphone request or recorder that threw: a refusal says how to allow it, a missing or busy one says so, anything else keeps `fallback`. */
function microphoneFailure(error: unknown, fallback: string): string {
  const name = typeof error === 'object' && error !== null ? (error as { name?: unknown }).name : undefined;
  if (name === 'NotAllowedError' || name === 'PermissionDeniedError' || name === 'SecurityError') return MICROPHONE_BLOCKED;
  return microphoneErrorMessage(error, fallback);
}
/** `WebSocket.CONNECTING`: the constant itself is not on every stand-in. */
const SOCKET_CONNECTING = 0;

/**
 * Whose voice Cal's reply is spoken in (D223), as the server's `speakingStart` says: his own, or
 * the conversation's book's narrator's: (a) the narration's own voice, (c) a clone the narrator
 * agreed to, or (b) one designed to match them.
 */
export type ReplyVoice =
  | { readonly kind: 'cal' }
  | {
      readonly kind: 'narrator';
      readonly narrator: string;
      readonly source: 'narration' | 'clone' | 'designed';
      /** The server's correction for the narrator's pace, played on top of the listener's own speed (absent: 1). */
      readonly rate?: number;
    };

export type CalVoiceMode = 'push-to-talk' | 'hands-free';

/** The socket a push-to-talk session keeps between presses (D362). It is bound to one thread, as the server binds it. */
interface KeptSocket {
  readonly ws: WebSocket;
  readonly clubId: string;
  readonly threadId: string;
  /** The server has said `turnDone` for the last turn on it: no frame of that turn is still to come, so a new turn may use it. */
  ready: boolean;
}

/** The short local "one moment" played while Cal's first words are not ready (D355). */
interface WaitCue {
  timer: ReturnType<typeof setTimeout> | undefined;
  el: HTMLAudioElement | null;
  url: string | null;
  /** The fade out, once begun. */
  fade?: ReturnType<typeof setInterval>;
}

/**
 * A reply the server speaks clip by clip while Cal is still writing it (D354): `clipStart`, the
 * clip's audio, `clipEnd`, once per sentence, then `speakingEnd`. Each clip is one complete file,
 * played in order on the one audio element as soon as it is whole. A server that sends no clip
 * markers (an older one) leaves `active` false and the reply plays as one file at `speakingEnd`.
 */
interface ClipReply {
  active: boolean;
  /** What each clip says, by sequence number, as its `clipStart` gave it: shown when the clip's turn to play comes (U2 F9). */
  readonly texts: Map<number, string>;
  /** The clip whose audio is arriving now. */
  open: { readonly seq: number; readonly chunks: Uint8Array[] } | null;
  /** Whole clips not yet played, by sequence number. */
  readonly ready: Map<number, Blob>;
  /** The sequence number to play next. */
  next: number;
  playing: boolean;
  /** `speakingEnd` has arrived: no clip is still to come. */
  ended: boolean;
  /** The reply is over: played to its end, or failed to play. */
  finished: boolean;
  onFinished: ((played: boolean) => void) | null;
  /** Set once a server error is waiting for the clips to finish (F5): each clip is then given a bound, so a player that stalls cannot hold the error back. */
  bounded: boolean;
  /** The bound on the clip being said, while an error waits for it. */
  stall: ReturnType<typeof setTimeout> | undefined;
  /** The wait after a pause that is not the listener's: a `play` before it ends cancels it, and the reading goes on. */
  pauseGrace: ReturnType<typeof setTimeout> | undefined;
}

/** Let go of every handler the reply's player was given, so that nothing it does later reaches a reply that is over. */
const detachPlayer = (el: HTMLAudioElement) => {
  el.onended = null;
  el.onerror = null;
  el.onpause = null;
  el.onplay = null;
  el.onplaying = null;
  el.onloadedmetadata = null;
};

const freshClips = (): ClipReply => ({ active: false, texts: new Map(), open: null, ready: new Map(), next: 0, playing: false, ended: false, finished: false, onFinished: null, bounded: false, stall: undefined, pauseGrace: undefined });

/**
 * The words of Cal's reply as it is read aloud, sentence by sentence (U2 F9, D364): each clip's text is added as the clip starts to play,
 * so a member with the sound off reads along. They are exactly the text the server sent as speech. `replyId` is the saved answer once
 * the server has said it (`turnDone`, or an error after the answer was saved): the panel swaps these words for that answer when it is
 * in the chat and the reading is over.
 */
export interface SpokenWords {
  readonly sentences: readonly string[];
  readonly replyId: string | null;
}

export interface CalVoiceOptions {
  /** Save any pending book progress before the server uses it to fence the answer. */
  readonly beforeTurn?: () => Promise<void>;
  /**
   * `info.spokenEnd`: the offset in the reply's text where the voice stopped, when the reply was cut for speech (D357). A promise
   * says when the chat has the saved answer; after a speech failure the line that points to it waits for that (F4).
   */
  readonly onTurnDone?: (conversationId: string, replyId?: string, info?: { readonly spokenEnd: number }) => unknown;

  /**
   * The rate a reply in this voice plays at: a narrator's voice at the listener's own speed for
   * that audiobook, so the answer keeps the pace they were hearing (D223). 1 when absent.
   */
  readonly replyRate?: (voice: ReplyVoice) => number;
}

export interface CalVoiceState {
  readonly supported: boolean;
  readonly handsFreeSupported: boolean;
  readonly handsFree: boolean;
  readonly recording: boolean;
  readonly speaking: boolean;
  /** Cal's spoken reply is playing: from its first clip (D354), or, from a server that sends one file, once `speaking` ends. The wait cue (D355) is not his reply. */
  readonly replying: boolean;
  readonly transcript: string | null;
  /** The reply's words so far, as its clips begin to play; null before the first one of a turn (U2 F9). */
  readonly words: SpokenWords | null;
  /** The voice of the reply on its way or playing; null before the first reply of a turn. */
  readonly replyVoice: ReplyVoice | null;
  readonly error: string | null;
  /**
   * A voice turn is under way (D183): from the moment the mic is asked for until Cal's reply has
   * been sent in full (or the turn failed, was talked over, or heard nothing). Its socket is bound
   * to one thread, so the panel keeps the thread fixed until it is over.
   */
  readonly busy: boolean;
  /** A turn was asked for and nothing is recorded yet: the microphone or the connection is still being set up (F1). */
  readonly connecting: boolean;
  /** The question is in and the reply has not begun (D355): Cal is thinking (F6). */
  readonly waiting: boolean;
  /** The reply has taken more than a few seconds to begin: shown until its first audio or text, with no further sound (F10). */
  readonly stillThinking: boolean;
  /** How loud the listener is while a hands-free question is being heard (D374). One object for the hook's life, so reading it never re-renders. */
  readonly listenLevel: ListenLevel;
  /** Start a turn; `inConversation` names the thread when it was only just created (D183), before a re-render has passed it in. */
  start(inConversation?: string, mode?: CalVoiceMode): Promise<void>;
  stop(): void;
  cancel(): void;
  bargeIn: () => void;
}

/**
 * Voice with Cal over /ws/cal/voice. `stop()` ends a push-to-talk recording (D160, D167).
 * In hands-free mode, local silence detection ends each recording and the microphone reopens
 * after the spoken reply finishes (D273). `cancel()` ends the session and releases its audio.
 */
export function useCalVoice(clubId: string, conversationId: string | null, onSpeakingChange?: (speaking: boolean) => void, options: CalVoiceOptions = {}): CalVoiceState {
  const [recording, setRecording] = useState(false);
  const [busy, setBusy] = useState(false);
  /** A turn was asked for and nothing is being recorded yet: the microphone is being asked for, or the socket is being opened (F1). */
  const [connecting, setConnecting] = useState(false);
  /** The reply has taken longer than STILL_THINKING_MS to begin: it stays on until the first audio or text, the end of the turn, or an error (F10). */
  const [stillThinking, setStillThinking] = useState(false);
  const [handsFree, setHandsFree] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [replying, setReplying] = useState(false);
  /** The question is in and the reply has not begun (D355): held like the rest of the turn, and where the wait cue plays. */
  const [waiting, setWaiting] = useState(false);
  const [transcript, setTranscript] = useState<string | null>(null);
  /** The reply's words as its clips began to play, and its saved answer's id once the server has said it. May hold the id before the first words. */
  const [spoken, setSpoken] = useState<SpokenWords | null>(null);
  const words = spoken && spoken.sentences.length > 0 ? spoken : null;
  const [replyVoice, setReplyVoice] = useState<ReplyVoice | null>(null);
  const replyVoiceRef = useRef<ReplyVoice | null>(null);
  const replyMimeType = useRef('audio/mpeg');
  const optionsRef = useRef(options);
  optionsRef.current = options;
  const modeRef = useRef<CalVoiceMode>('push-to-talk');
  const interrupting = useRef(false);
  const finishRecording = useRef<(() => void) | null>(null);
  const stopMeter = useRef<(() => void) | null>(null);
  const [listenLevel] = useState(createListenLevel);
  /** Listening for the listener over Cal's reply (D361), from the end of the question until the reply is over or interrupted. */
  const speakOver = useRef<{ stop(): void; noiseFloor(): number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const wsRef = useRef<WebSocket | null>(null);
  const recorderRef = useRef<MediaRecorder | null>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const audioQueue = useRef<Uint8Array[]>([]);
  const clipsRef = useRef<ClipReply>(freshClips());
  /** The message of an error that is waiting for the clips to finish (F5), to be shown at once if the listener stops Cal first: the turn failed all the same. */
  const pendingFailure = useRef<string | null>(null);
  const playerRef = useRef<HTMLAudioElement | null>(null);
  const replyUrlRef = useRef<string | null>(null);
  const disposed = useRef(false);
  const generation = useRef(0);
  const limitTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const settleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** Push-to-talk: lets go of the microphone and the socket kept for the next press (D362). */
  const idleTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const stuckTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  /** A new socket that has not opened yet: when it does not within CAL_CONNECT_TIMEOUT_MS the turn is given up (F1). */
  const connectTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const thinkingTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const keptSocket = useRef<KeptSocket | null>(null);
  /** The server has the words of a question in this session (U2 F14): from then on Cal's answer is why the audiobook is paused. */
  const questionAsked = useRef(false);
  /** The recording is over and its turn has not ended (the question is on its way, or Cal is answering): a hidden page lets that finish (F13). */
  const turnInFlight = useRef(false);
  /** The wait cue (D355): armed when the question ends, played if no reply has begun by then, cut when it does. */
  const cueRef = useRef<WaitCue | null>(null);
  /** A cue being faded out while the reply's first clip plays. */
  const fadingCue = useRef<WaitCue | null>(null);

  /** Stop a cue's sound and let go of its recording, at once. */
  const silenceCue = useCallback((cue: WaitCue) => {
    clearTimeout(cue.timer);
    clearInterval(cue.fade);
    if (fadingCue.current === cue) fadingCue.current = null;
    if (cue.url) URL.revokeObjectURL(cue.url);
    if (cue.el) {
      cue.el.onended = null;
      cue.el.onerror = null;
      cue.el.pause();
      cue.el.removeAttribute?.('src');
    }
  }, []);

  /**
   * End the wait cue, or keep it from starting. Safe when there is none. With `fade`, a cue that is playing goes quiet over
   * CUE_FADE_MS as the reply's first clip begins, and is then stopped (a player whose volume cannot be set is stopped at once);
   * the fade is then left to finish by itself, whatever else arrives, until `stopFadingCue` or the end of the page.
   */
  const cancelCue = useCallback((fade = false) => {
    const cue = cueRef.current;
    if (!cue) return;
    cueRef.current = null;
    const el = cue.el;
    const from = el?.volume ?? 1;
    if (!fade || !el || from <= 0) {
      silenceCue(cue);
      return;
    }
    clearTimeout(cue.timer);
    el.onended = null;
    el.onerror = null;
    const steps = Math.max(1, Math.round(CUE_FADE_MS / CUE_FADE_STEP_MS));
    const level = (step: number) => from * (1 - step / steps);
    el.volume = level(1);
    // Some players (iOS Safari) keep the volume to themselves: say it again at once rather than play over the reply.
    if (Math.abs(el.volume - level(1)) > 0.01) {
      silenceCue(cue);
      return;
    }
    fadingCue.current = cue;
    let step = 1;
    cue.fade = setInterval(() => {
      step += 1;
      if (step > steps) silenceCue(cue);
      else el.volume = level(step);
    }, CUE_FADE_STEP_MS);
  }, [silenceCue]);

  /** A cue that is fading out stops now: the reply it was fading under is gone (a barge-in, an error, the page left). */
  const stopFadingCue = useCallback(() => {
    if (fadingCue.current) silenceCue(fadingCue.current);
  }, [silenceCue]);

  const clearTimers = useCallback(() => {
    clearTimeout(limitTimer.current);
    clearTimeout(settleTimer.current);
    clearTimeout(idleTimer.current);
    idleTimer.current = undefined;
    clearTimeout(stuckTimer.current);
    stuckTimer.current = undefined;
    clearTimeout(connectTimer.current);
    connectTimer.current = undefined;
    clearTimeout(thinkingTimer.current);
    thinkingTimer.current = undefined;
  }, []);

  /** The wait for the reply is over, or gone: no count towards "still thinking" runs, and none is showing. */
  const endThinking = useCallback(() => {
    clearTimeout(thinkingTimer.current);
    thinkingTimer.current = undefined;
    setStillThinking(false);
  }, []);

  const disposeReply = useCallback(() => {
    cancelCue();
    stopFadingCue();
    const player = playerRef.current;
    if (player) {
      // Our own pause is never the system's: the handlers go first, so that stopping Cal is not heard as a stall.
      detachPlayer(player);
      player.pause();
      player.removeAttribute?.('src');
      playerRef.current = null;
    }
    clearTimeout(clipsRef.current.stall);
    clearTimeout(clipsRef.current.pauseGrace);
    if (replyUrlRef.current) URL.revokeObjectURL(replyUrlRef.current);
    replyUrlRef.current = null;
    audioQueue.current = [];
    // Late clips of a reply that was dropped find a new, inactive reply and are ignored.
    clipsRef.current = freshClips();
  }, [cancelCue, stopFadingCue]);

  /** Let go of the recorder and the meter that watches it, and keep the microphone open (D361). */
  const releaseRecorder = useCallback(() => {
    stopMeter.current?.();
    stopMeter.current = null;
    finishRecording.current = null;
    const recorder = recorderRef.current;
    recorderRef.current = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onstop = null;
      recorder.onerror = null;
      if (recorder.state !== 'inactive') recorder.stop();
    }
  }, []);

  const stopListeningOver = useCallback(() => {
    speakOver.current?.stop();
    speakOver.current = null;
  }, []);

  const releaseMic = useCallback(() => {
    stopListeningOver();
    releaseRecorder();
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  }, [releaseRecorder, stopListeningOver]);

  /**
   * End the session and let go of what it holds. `keep` is what the next push-to-talk press carries over from the last (D362): the
   * microphone stream, and the socket (whose handlers the press replaces; until then the new generation ignores them).
   */
  const disposeSession = useCallback((keep?: { readonly stream: boolean; readonly socket: boolean }) => {
    generation.current += 1;
    clearTimers();
    pendingFailure.current = null;
    interrupting.current = false;
    if (keep?.stream) {
      stopListeningOver();
      releaseRecorder();
    } else releaseMic();
    if (!keep?.socket) {
      keptSocket.current = null;
      const socket = wsRef.current;
      wsRef.current = null;
      if (socket) {
        socket.onopen = socket.onmessage = socket.onerror = socket.onclose = null;
        socket.close();
      }
    }
    disposeReply();
  }, [clearTimers, disposeReply, releaseMic, releaseRecorder, stopListeningOver]);

  useEffect(() => {
    disposed.current = false;
    return () => {
      disposed.current = true;
      disposeSession();
    };
  }, [disposeSession]);

  const setSpeakingBoth = useCallback(
    (value: boolean) => {
      setSpeaking(value);
      onSpeakingChange?.(value);
    },
    [onSpeakingChange],
  );

  const endSession = useCallback((keep?: { readonly stream: boolean; readonly socket: boolean }) => {
    disposeSession(keep);
    turnInFlight.current = false;
    setRecording(false);
    setBusy(false);
    setConnecting(false);
    setStillThinking(false);
    setHandsFree(false);
    setSpeakingBoth(false);
    setReplying(false);
    setWaiting(false);
    setSpoken(null);
  }, [disposeSession, setSpeakingBoth]);

  const resetSession = useCallback(() => endSession(), [endSession]);

  /**
   * Push-to-talk (D362): nothing is being asked, so the session is left open for the next press. After IDLE the microphone goes,
   * and with it the socket once its turn is over (a reply still arriving or playing is not cut off by it; the window then starts
   * again at the end of the reply and the socket goes after that). A turn that never ends (the server hung) is given up on
   * CAL_PUSH_TO_TALK_STUCK_MS after the microphone went.
   */
  const holdIdle = useCallback(() => {
    clearTimeout(idleTimer.current);
    clearTimeout(stuckTimer.current);
    stuckTimer.current = undefined;
    idleTimer.current = setTimeout(() => {
      idleTimer.current = undefined;
      const kept = keptSocket.current;
      const clips = clipsRef.current;
      const over = !kept || (kept.ready && replyUrlRef.current === null && !(clips.active && !clips.finished));
      if (over) {
        resetSession();
        return;
      }
      releaseMic();
      stuckTimer.current = setTimeout(() => {
        stuckTimer.current = undefined;
        // A turn that has ended is over (a reply still playing re-arms the window at its end); one that has not, has hung.
        if (!keptSocket.current?.ready) resetSession();
      }, CAL_PUSH_TO_TALK_STUCK_MS);
    }, CAL_PUSH_TO_TALK_IDLE_MS);
  }, [resetSession, releaseMic]);

  // D362: a session waiting for a press on another club or thread than the panel is now on is of no use to it: let go at once, not at
  // the next press or the end of the window. A turn still in flight is left to end (the press that names a new thread is one case).
  useEffect(() => {
    const kept = keptSocket.current;
    if (kept?.ready && (kept.clubId !== clubId || kept.threadId !== conversationId)) resetSession();
  }, [clubId, conversationId, resetSession]);

  // D243: a car connection can interrupt permission, recording or a reply already in flight.
  useEffect(() => stopCaptureOnCarPlay(resetSession), [resetSession]);

  // A hidden page stops what listens, not what Cal is saying (F13): once the question is on its way, only the microphone is let go and the
  // reply arrives and plays in the background (a hands-free conversation then ends after it, rather than listen from a page nobody
  // sees). Before that, and on pagehide (the page going away), everything goes, as before.
  useEffect(() => {
    const hidden = () => {
      if (!document.hidden) return;
      const clips = clipsRef.current;
      const replyPlaying = replyUrlRef.current !== null || (clips.active && !clips.finished);
      if (!turnInFlight.current && !replyPlaying) {
        resetSession();
        return;
      }
      stopListeningOver();
      releaseMic();
    };
    document.addEventListener('visibilitychange', hidden);
    window.addEventListener('pagehide', resetSession);
    return () => {
      document.removeEventListener('visibilitychange', hidden);
      window.removeEventListener('pagehide', resetSession);
    };
  }, [resetSession, releaseMic, stopListeningOver]);

  const playQueued = useCallback((onFinished: (played: boolean) => void) => {
    if (audioQueue.current.length === 0) return;
    const blob = new Blob(audioQueue.current as BlobPart[], { type: replyMimeType.current });
    audioQueue.current = [];
    disposeReply();
    const url = URL.createObjectURL(blob);
    replyUrlRef.current = url;
    const el = (playerRef.current ??= new Audio());
    el.src = url;
    // Set after src (a new source resets the rate to its default), pitch kept as the narrator's.
    const voice = replyVoiceRef.current ?? { kind: 'cal' };
    const rate = optionsRef.current.replyRate?.(voice) ?? 1;
    el.preservesPitch = true;
    el.playbackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    const finished = (played: boolean) => {
      if (replyUrlRef.current !== url) return;
      URL.revokeObjectURL(url);
      replyUrlRef.current = null;
      if (!disposed.current) {
        setReplying(false);
        onFinished(played);
      }
    };
    el.onended = () => finished(true);
    el.onerror = () => finished(false);
    setReplying(true);
    void el.play().catch(() => finished(false));
  }, [disposeReply]);

  /** The reply is over (D354): the last clip ended, or one could not play. Once, whichever comes first. */
  const finishClips = useCallback((reply: ClipReply, played: boolean) => {
    if (clipsRef.current !== reply || reply.finished) return;
    reply.finished = true;
    clearTimeout(reply.stall);
    reply.stall = undefined;
    clearTimeout(reply.pauseGrace);
    reply.pauseGrace = undefined;
    reply.ready.clear();
    if (replyUrlRef.current) URL.revokeObjectURL(replyUrlRef.current);
    replyUrlRef.current = null;
    if (disposed.current) return;
    setReplying(false);
    reply.onFinished?.(played);
  }, []);

  /** The bound on the clip now playing: what is left of it at the speed it plays, and a margin. Not known: a fixed cap. */
  const armStall = useCallback((reply: ClipReply) => {
    clearTimeout(reply.stall);
    const el = playerRef.current;
    const left = el && Number.isFinite(el.duration) && el.duration > 0 ? Math.max(0, el.duration - (el.currentTime || 0)) / (el.playbackRate > 0 ? el.playbackRate : 1) : null;
    reply.stall = setTimeout(() => {
      reply.stall = undefined;
      if (clipsRef.current !== reply || reply.finished) return;
      reply.playing = false;
      finishClips(reply, false);
    }, left === null ? CLIP_STALL_UNKNOWN_MS : left * 1000 + CLIP_STALL_MARGIN_MS);
  }, [finishClips]);

  /** Play the next whole clip, if none is playing; when none is left and the server has said it is done, the reply is finished. */
  const pumpClips = useCallback(function pump(reply: ClipReply): void {
    if (clipsRef.current !== reply || reply.playing || reply.finished) return;
    let blob: Blob | undefined;
    // The words of every clip whose turn has come, this one's among them: the reader sees them as the clip begins (F9).
    const turn: string[] = [];
    while (!blob && reply.ready.has(reply.next)) {
      const candidate = reply.ready.get(reply.next);
      const said = reply.texts.get(reply.next);
      reply.ready.delete(reply.next);
      reply.texts.delete(reply.next);
      reply.next += 1;
      if (said) turn.push(said);
      if (candidate && candidate.size > 0) blob = candidate;
    }
    if (turn.length > 0) setSpoken((before) => ({ sentences: [...(before?.sentences ?? []), ...turn], replyId: before?.replyId ?? null }));
    if (!blob) {
      if (reply.ended && !reply.open) finishClips(reply, true);
      return;
    }
    // The reply's first clip is whole and plays now: the wait cue, if it is still playing, fades out under it (D355).
    cancelCue(true);
    const url = URL.createObjectURL(blob);
    const previous = replyUrlRef.current;
    replyUrlRef.current = url;
    const el = (playerRef.current ??= new Audio());
    el.src = url;
    if (previous) URL.revokeObjectURL(previous);
    // Set after src (a new source resets the rate to its default), pitch kept as the narrator's, for every clip.
    const voice = replyVoiceRef.current ?? { kind: 'cal' };
    const rate = optionsRef.current.replyRate?.(voice) ?? 1;
    el.preservesPitch = true;
    el.playbackRate = Number.isFinite(rate) && rate > 0 ? rate : 1;
    reply.playing = true;
    // A clip that cannot play ends the reply, once, as a reply that cannot play always has: the clips after it are dropped.
    const failed = () => {
      if (clipsRef.current !== reply) return;
      reply.playing = false;
      finishClips(reply, false);
    };
    el.onended = () => {
      if (clipsRef.current !== reply) return;
      clearTimeout(reply.pauseGrace);
      reply.pauseGrace = undefined;
      reply.playing = false;
      pump(reply);
    };
    el.onerror = failed;
    // Paused by something other than the listener (a call, a route change, another app taking the audio session), with no `ended` or `error`
    // to follow: it may play on (a call-waiting tone, Siri, a lost audio focus that comes back), so it is waited for. When it does not, the
    // reading is over, as it is for a clip that cannot play, and what is left of the clip cannot play on under whatever comes next. A clip
    // that ends pauses first, with `ended` set, and is not this.
    el.onpause = () => {
      if (clipsRef.current !== reply || !reply.playing || el.ended) return;
      clearTimeout(reply.pauseGrace);
      reply.pauseGrace = setTimeout(() => {
        reply.pauseGrace = undefined;
        if (clipsRef.current !== reply || !reply.playing || reply.finished) return;
        failed();
        detachPlayer(el);
        el.pause();
        el.removeAttribute?.('src');
      }, CLIP_PAUSE_GRACE_MS);
    };
    const resumed = () => {
      clearTimeout(reply.pauseGrace);
      reply.pauseGrace = undefined;
    };
    el.onplay = resumed;
    el.onplaying = resumed;
    // A new source has no length until its metadata is in: the bound on an error that is waiting is then worked out from the length (A4).
    el.onloadedmetadata = () => {
      if (clipsRef.current === reply && reply.bounded && reply.playing && !reply.finished) armStall(reply);
    };
    setReplying(true);
    void el.play().catch(failed);
    if (reply.bounded) armStall(reply);
  }, [finishClips, cancelCue, armStall]);

  /**
   * Once an error is waiting for the clips (F5), they are all it waits for: from here each clip has its own length, and a margin, to
   * end. When it does not, the reading is over and the error shows. The clips still to come are let play, each with a bound of its own.
   */
  const boundClips = useCallback((reply: ClipReply) => {
    reply.bounded = true;
    if (reply.playing) armStall(reply);
    pumpClips(reply);
  }, [armStall, pumpClips]);

  /** Stop the reply (or the wait for it) and tell the server to drop the generation. Said aloud over Cal (D361), or by the on-screen control. */
  const bargeIn = useCallback(() => {
    // An error that was waiting for the reply to finish still shows (F5): the turn failed, and nothing else will say so. It is shown and
    // nothing more: the session goes on (a listener who spoke over Cal is already being recorded), where `fail` would end it.
    const unsaid = pendingFailure.current;
    pendingFailure.current = null;
    interrupting.current = true;
    stopListeningOver();
    disposeReply();
    setReplying(false);
    setWaiting(false);
    setSpoken(null);
    endThinking();
    setSpeakingBoth(false);
    setBusy(modeRef.current === 'hands-free');
    const ws = wsRef.current;
    if (ws?.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'bargeIn' }));
    if (unsaid !== null) setError(unsaid);
  }, [setSpeakingBoth, disposeReply, stopListeningOver, endThinking]);

  const start = useCallback(async (inConversation?: string, mode: CalVoiceMode = 'push-to-talk') => {
    if (!listeningCaptureAllowed() || document.hidden) return;
    const threadId = inConversation ?? conversationId;
    if (!threadId) {
      setError('Start a conversation with Cal first.');
      return;
    }
    if (disposed.current) return;
    // D362: a push-to-talk press carries over the last press's microphone, and its socket when that is open, on this thread, and
    // past the end of its last turn (the server has said `turnDone`: none of that turn's frames can reach this one).
    const held = keptSocket.current;
    const reuseSocket = mode === 'push-to-talk' && held !== null && held.ready && held.clubId === clubId && held.threadId === threadId && held.ws === wsRef.current && held.ws.readyState === WebSocket.OPEN ? held.ws : null;
    // Only a push-to-talk session's microphone is carried to a push-to-talk press: a hands-free one was asked for with other settings.
    endSession({ stream: mode === 'push-to-talk' && modeRef.current === 'push-to-talk' && streamRef.current !== null, socket: reuseSocket !== null });
    const turnGeneration = generation.current;
    const continuous = mode === 'hands-free';
    const deadline = Date.now() + CAL_HANDS_FREE_MAX_MS;
    let turns = 0;
    modeRef.current = mode;
    setHandsFree(continuous);
    setError(null);
    setTranscript(null);
    setSpoken(null);
    setReplyVoice(null);
    replyVoiceRef.current = null;
    replyMimeType.current = 'audio/mpeg';
    setBusy(true);
    setConnecting(true);
    questionAsked.current = false;
    turnInFlight.current = false;

    /** This turn is still the session's and may carry on: not left, not replaced, not over for a CarPlay connection. */
    const alive = () => !disposed.current && generation.current === turnGeneration && listeningCaptureAllowed();
    /** And the page can be heard from: capture never starts, or goes on, in a hidden page (D243). Playing a reply and hearing the server do not need it (F13). */
    const current = () => alive() && !document.hidden;
    const fail = (message: string) => {
      if (!alive()) return;
      resetSession();
      setError(message);
    };
    /** The server has saved this turn's answer: the words read so far are that answer's, for the panel to swap when it is in the chat. */
    const noteSavedReply = (replyId: string) => setSpoken((before) => ({ sentences: before?.sentences ?? [], replyId }));
    /**
     * An error from the server, said once the reply that is playing has finished (F5): a clip being said, and the whole ones waiting their
     * turn, are let play out as a closing socket lets them. A clip still arriving is lost, and nothing more will come after an error.
     * With no reply playing, it is said at once.
     */
    const failAfterReply = (message: string) => {
      // A closure from a turn that is over (the refresh race below) must not take a later turn's reply for its own.
      if (!alive()) return;
      const reply = clipsRef.current;
      if (!reply.active || reply.finished || !(reply.playing || reply.ready.size > 0)) {
        fail(message);
        return;
      }
      reply.open = null;
      reply.ended = true;
      const say = () => {
        pendingFailure.current = null;
        fail(message);
      };
      pendingFailure.current = message;
      reply.onFinished = say;
      boundClips(reply);
    };
    if (continuous) limitTimer.current = setTimeout(() => fail(HANDS_FREE_LIMIT), CAL_HANDS_FREE_MAX_MS);
    const withinTime = () => {
      if (!continuous || Date.now() < deadline) return true;
      fail(HANDS_FREE_LIMIT);
      return false;
    };
    const openMicrophone = async () => {
      if (!current() || !withinTime()) return null;
      // The microphone held through Cal's reply (D361) is the next question's too, while it is still there and live: a track
      // that has gone muted or ended (a call, Siri, a route change) records silence, and a new request recovers from it.
      const kept = streamRef.current;
      if (kept && kept.getTracks().some((track) => track.readyState !== 'ended' && !track.muted)) return kept;
      // A muted track is not an ended one: it unmutes when the call ends, so the stream being replaced is stopped, not dropped.
      if (kept) {
        kept.getTracks().forEach((track) => track.stop());
        streamRef.current = null;
      }
      const audio = continuous ? { echoCancellation: true, noiseSuppression: true, autoGainControl: true } : true;
      const stream = await navigator.mediaDevices.getUserMedia({ audio });
      if (!current() || !withinTime()) {
        stream.getTracks().forEach((track) => track.stop());
        return null;
      }
      streamRef.current = stream;
      return stream;
    };

    try {
      // Keeping the microphone open through the reply, and listening over it, is off where it is not known to be safe (D361): an
      // open input can change an iPhone's audio session (volume, route, Bluetooth headphones) and the shell's native audio.
      // There the microphone is let go of after the question and asked for again after the reply, and speaking over Cal does nothing.
      const mayKeepMicrophone = !isNativeApp() && !isIos(navigator.userAgent, navigator.maxTouchPoints);
      const holdMicrophone = continuous && mayKeepMicrophone;
      // Push-to-talk keeps it between presses under the same rule (D362), for the idle window.
      const keepBetweenPresses = !continuous && mayKeepMicrophone;
      let watchSpeechEnd: typeof WatchSpeechEnd | undefined;
      let firstListenIdleMs: number | undefined;
      const params = new URLSearchParams({ clubId, conversationId: threadId });
      let ws: WebSocket;
      let turnDone = false;
      let replyFailed = false;
      let serverLimited = false;
      let reopening = false;
      /** Said while the socket is still opening (F1): the recording starts with the microphone, and goes out in order once it is open. */
      const outbox: (string | Blob)[] = [];
      const post = (data: string | Blob) => {
        if (ws.readyState === WebSocket.OPEN) ws.send(data);
        else if (ws.readyState === SOCKET_CONNECTING) outbox.push(data);
      };
      const socketAlive = () => ws.readyState === WebSocket.OPEN || ws.readyState === SOCKET_CONNECTING;

      /**
       * D355: the server has the words and the first of Cal's is not ready. WAIT_CUE_MS after that, with nothing begun, a short
       * local "one moment" plays; the audiobook is held through it by the turn's one hold, not by the cue. It fades out as the
       * reply's first clip plays, stops at once on a barge-in or an error, and never starts once the reply is on its way. It is
       * no provider call and says nothing about the answer: it shortens the silence, not the wait.
       */
      const armCue = () => {
        cancelCue();
        const cue: WaitCue = { timer: undefined, el: null, url: null };
        cueRef.current = cue;
        cue.timer = setTimeout(() => {
          if (cueRef.current !== cue || !alive() || interrupting.current || ws.readyState !== WebSocket.OPEN || (clipsRef.current.active && !clipsRef.current.finished)) return;
          const el = new Audio();
          cue.el = el;
          cue.url = URL.createObjectURL(oneMomentBlob());
          el.src = cue.url;
          el.onended = () => { if (cueRef.current === cue) cancelCue(); };
          el.onerror = () => { if (cueRef.current === cue) cancelCue(); };
          void el.play().catch(() => { if (cueRef.current === cue) cancelCue(); });
        }, WAIT_CUE_MS);
      };
      /**
       * D361: from the end of the question until the reply is over, the microphone that is still open (with the echo cancellation
       * it was asked for) is read for the listener's voice over Cal's sound; when it comes, the reply stops, the server drops the
       * generation, and a new recording begins on the same stream, from the room level already known so that the voice already
       * speaking is not taken for the room. A browser that will not give the page what Cal plays still stops it, by a wider margin.
       */
      const listenOver = (input: MediaStream, watch: NonNullable<typeof watchSpeakOver>) => {
        try {
          const watcher = watch(input, () => [playerRef.current, cueRef.current?.el, fadingCue.current?.el], () => {
            if (speakOver.current !== watcher) return;
            const roomLevel = Math.min(watcher.noiseFloor(), SPEAK_OVER_MAX_ROOM_LEVEL);
            if (!current() || ws.readyState !== WebSocket.OPEN || interrupting.current) {
              stopListeningOver();
              return;
            }
            setTranscript(null);
            bargeIn();
            record(input, roomLevel, true);
          });
          speakOver.current = watcher;
        } catch {
          // No listening over the reply here: it is stopped by the control, and the microphone is let go of as before. Nothing is
          // left to keep it open for, so it goes now, and the next question asks for it again.
          releaseMic();
        }
      };
      /** `afterInterruption`: the listener's voice began this recording over Cal's reply, and it is not a question the member asked for. */
      const record = (input: MediaStream, roomLevel?: number, afterInterruption = false, firstListen = false) => {
        if (!current() || !withinTime()) {
          if (generation.current === turnGeneration && !listeningCaptureAllowed()) resetSession();
          return;
        }
        stopListeningOver();
        try {
          // The recorder and its label come from the shared recorder module (push-to-talk and hands-free both record here). The
          // microphone itself is still asked for above, in this hook, with its own permission messages.
          const voice = openVoiceRecorder(input, 'recorder-first');
          const recorder = voice.recorder;
          recorderRef.current = recorder;
          const type = voice.blobType();
          // streamSpeech: the server may speak the reply clip by clip while it is written (D354); a server that does not know it sends one file.
          const startMessage = JSON.stringify({ type: 'start', mimeType: type, handsFree: continuous, streamSpeech: true });
          const audio: Blob[] = [];
          let finished = false;
          // Capture goes on only in a visible page, but a question already spoken is sent even if the page was hidden as it ended (F13).
          const live = () => current() && socketAlive();
          const liveToSend = () => alive() && socketAlive();
          const sendAudio = (clip: Blob) => {
            for (let offset = 0; offset < clip.size; offset += CAL_VOICE_FRAME_BYTES) {
              post(clip.slice(offset, offset + CAL_VOICE_FRAME_BYTES));
            }
          };
          if (!continuous) post(startMessage);
          recorder.ondataavailable = ({ data }) => {
            if (!data.size || !liveToSend()) return;
            if (continuous) audio.push(data);
            else sendAudio(data);
          };
          recorder.onerror = () => fail('Recording stopped. Try speaking to Cal again.');
          recorder.onstop = () => {
            // Listening over the reply (D361) needs the microphone to stay open, and so does the next press (D362); nothing else does.
            if (continuous && watchSpeakOver) releaseRecorder();
            else if (keepBetweenPresses) {
              releaseRecorder();
              holdIdle();
            } else releaseMic();
            setRecording(false);
            if (!liveToSend()) {
              releaseMic();
              return;
            }
            if (!finished) {
              fail('The microphone stopped. Try speaking to Cal again.');
              return;
            }
            void (async () => {
              await optionsRef.current.beforeTurn?.();
              if (!liveToSend() || !withinTime()) return;
              if (continuous) {
                turns += 1;
                post(startMessage);
                for (const chunk of audio) sendAudio(chunk);
              }
              post(JSON.stringify({ type: 'end' }));
              // The question has gone: from here the listener's voice over the wait and the reply stops them (D361).
              if (continuous && watchSpeakOver) listenOver(input, watchSpeakOver);
            })().catch(() => fail('Could not save your place before asking Cal. Try again.'));
          };
          const finish = () => {
            if (!finishRecording.current) return;
            finished = true;
            finishRecording.current = null;
            stopMeter.current?.();
            stopMeter.current = null;
            // The question is over and the reply has not begun: the hold goes on without a gap (D355).
            turnInFlight.current = true;
            setWaiting(true);
            setRecording(false);
            recorder.stop();
          };
          finishRecording.current = finish;
          recorder.start(continuous ? undefined : 250);
          turnInFlight.current = false;
          setRecording(true);
          setConnecting(false);
          if (watchSpeechEnd) {
            const stopWatching = watchSpeechEnd(input, (heard) => {
              if (heard) finish();
              else if (afterInterruption && live()) {
                // A cough, a door or another voice stopped the reply and then nothing was said: the session goes on listening, with
                // the full wait of a question that begins now, instead of ending (D361). A silence after that ends it as ever.
                releaseRecorder();
                record(input);
              } else fail('Cal did not hear a question.');
            }, roomLevel, firstListen ? firstListenIdleMs : undefined, (rms) => listenLevel.push(rms));
            // The level goes back to silence with the meter, wherever the listening ends (D374).
            stopMeter.current = () => {
              stopWatching();
              listenLevel.reset();
            };
          }
        } catch (err) {
          fail(microphoneFailure(err, 'Could not start the microphone.'));
        }
      };
      const reopen = () => {
        const clips = clipsRef.current;
        const settled = turnDone && replyUrlRef.current === null && !(clips.active && !clips.finished) && alive() && ws.readyState === WebSocket.OPEN;
        if (!continuous) {
          // D362: the turn and its reply are over; the session waits for the next press, then lets go.
          if (settled && keepBetweenPresses) holdIdle();
          return;
        }
        if (!settled || reopening) return;
        // The reply finished in a page nobody sees: the conversation does not go on listening from it (F13).
        if (document.hidden) {
          fail(LEFT_THE_APP);
          return;
        }
        if (serverLimited || turns >= CAL_HANDS_FREE_MAX_TURNS) {
          fail(HANDS_FREE_LIMIT);
          return;
        }
        if (replyFailed) {
          fail('Cal’s answer could not play. You can read it in this chat.');
          return;
        }
        // A recording is already running, as when the listener spoke over the reply (D361).
        if (recorderRef.current) return;
        turnDone = false;
        reopening = true;
        stopListeningOver();
        setTranscript(null);
        settleTimer.current = setTimeout(() => {
          if (!current() || ws.readyState !== WebSocket.OPEN) return;
          void openMicrophone().then((input) => {
            if (input) record(input);
          }).catch((err: unknown) => fail(microphoneFailure(err, 'Could not reopen the microphone.'))).finally(() => { reopening = false; });
        }, REPLY_SETTLE_MS);
      };

      const onReplyFinished = (played: boolean) => {
        replyFailed = !played;
        reopen();
      };

      /** The socket's handlers. They go on a new socket at once, so that what it says while the microphone is still being asked for is not lost; a kept one gets them after the microphone (below). */
      const attach = (socket: WebSocket) => {
        socket.onopen = () => {
          clearTimeout(connectTimer.current);
          connectTimer.current = undefined;
          // A question already spoken is sent from a page that was hidden meanwhile (F13); only the capture needs a page that is seen.
          if (!alive()) return;
          for (const data of outbox.splice(0)) ws.send(data);
        };
        socket.onmessage = (event) => {
          if (!alive()) return;
          if (typeof event.data !== 'string') {
            if (interrupting.current) return;
            const bytes = new Uint8Array(event.data as ArrayBuffer);
            // Between clipStart and clipEnd the audio is that clip's; otherwise it is the one file of an older server's reply.
            const open = clipsRef.current.open;
            if (open) open.chunks.push(bytes);
            else audioQueue.current.push(bytes);
            return;
          }
          const msg = JSON.parse(event.data) as { type: string; seq?: number; text?: string; message?: string; voice?: ReplyVoice; mimeType?: string; outcome?: string; replyId?: string; limitReached?: boolean; spokenCut?: string; spokenEnd?: number };
          if (msg.type === 'transcript') {
            setTranscript(msg.text ?? null);
            if (!(msg.text ?? '').trim()) {
              setWaiting(false);
              endThinking();
              if (!continuous) setBusy(false);
            } else if (!interrupting.current) {
              questionAsked.current = true;
              // The model's wait begins here, and so does the cue's count (D355), and the count to "still thinking" (F10).
              armCue();
              endThinking();
              thinkingTimer.current = setTimeout(() => setStillThinking(true), STILL_THINKING_MS);
            }
          } else if (msg.type === 'speakingStart' && !interrupting.current) {
            // The reply is on its way: no cue starts now, and one already playing goes on until the first clip is whole and plays (D355).
            endThinking();
            if (!cueRef.current?.el) cancelCue();
            const voice: ReplyVoice = msg.voice?.kind === 'narrator' ? msg.voice : { kind: 'cal' };
            clipsRef.current = freshClips();
            // A hands-free conversation's next answer: the last one is in the chat, and these are the new one's words.
            setSpoken(null);
            replyVoiceRef.current = voice;
            replyMimeType.current = msg.mimeType ?? 'audio/mpeg';
            setReplyVoice(voice);
            setWaiting(false);
            setSpeakingBoth(true);
          } else if (msg.type === 'clipStart' && !interrupting.current && typeof msg.seq === 'number') {
            if (!cueRef.current?.el) cancelCue();
            const reply = clipsRef.current;
            reply.active = true;
            reply.onFinished = onReplyFinished;
            reply.open = { seq: msg.seq, chunks: [] };
            if (typeof msg.text === 'string' && msg.text) reply.texts.set(msg.seq, msg.text);
          } else if (msg.type === 'clipEnd' && !interrupting.current) {
            const reply = clipsRef.current;
            const open = reply.open;
            if (!open || open.seq !== msg.seq) return;
            reply.open = null;
            if (reply.finished) return;
            reply.ready.set(open.seq, new Blob(open.chunks as BlobPart[], { type: replyMimeType.current }));
            pumpClips(reply);
          } else if (msg.type === 'speakingEnd') {
            setSpeakingBoth(false);
            if (interrupting.current) return;
            const reply = clipsRef.current;
            if (reply.active) {
              reply.ended = true;
              pumpClips(reply);
            } else {
              playQueued(onReplyFinished);
            }
          } else if (msg.type === 'textDelta') {
            // The first words of the answer, written: it is no longer a wait with nothing to show for it (F10).
            endThinking();
          } else if (msg.type === 'turnDone') {
            if (typeof msg.replyId === 'string' && msg.replyId) noteSavedReply(msg.replyId);
            cancelCue();
            setWaiting(false);
            endThinking();
            turnInFlight.current = false;
            if (msg.outcome === 'answered' && (continuous || !interrupting.current)) {
              if (typeof msg.replyId === 'string' && msg.replyId) {
                if (msg.spokenCut === 'characters' && typeof msg.spokenEnd === 'number') optionsRef.current.onTurnDone?.(threadId, msg.replyId, { spokenEnd: msg.spokenEnd });
                else optionsRef.current.onTurnDone?.(threadId, msg.replyId);
              } else if (continuous) optionsRef.current.onTurnDone?.(threadId);
            }
            // A reply can finish in flight just before the server acknowledges an interruption.
            if (interrupting.current && msg.outcome !== 'aborted') return;
            interrupting.current = false;
            if (msg.outcome === 'stopped') {
              resetSession();
              setTranscript(null);
              return;
            }
            if (!continuous) setBusy(false);
            if (keptSocket.current?.ws === ws) keptSocket.current.ready = true;
            turnDone = true;
            serverLimited = msg.limitReached === true;
            reopen();
          } else if (msg.type === 'error') {
            // An error after the answer was saved (speaking it failed) names it: the chat brings it in, and the line that says where it is
            // waits for that (at most SAVED_REFRESH_WAIT_MS), so it never shows before the answer does (F4).
            const message = msg.message ?? 'Cal had trouble with that.';
            if (typeof msg.replyId === 'string' && msg.replyId) noteSavedReply(msg.replyId);
            const refreshing = typeof msg.replyId === 'string' && msg.replyId ? optionsRef.current.onTurnDone?.(threadId, msg.replyId) : undefined;
            if (typeof (refreshing as PromiseLike<unknown> | undefined)?.then === 'function') {
              const shown = () => failAfterReply(message);
              void Promise.race([refreshing as PromiseLike<unknown>, new Promise((resolve) => setTimeout(resolve, SAVED_REFRESH_WAIT_MS))]).then(shown, shown);
            } else failAfterReply(message);
          }
        };
        socket.onerror = () => fail('Lost the connection to Cal.');
        socket.onclose = ({ code, reason }) => {
          if (!alive()) return;
          if (code === 4001 || code === 4003 || code === 4010) {
            fail(code === 4010 ? HANDS_FREE_LIMIT : code === 4001 ? 'Sign in again to talk to Cal.' : 'Voice access ended. Check your club membership or Cal AI access.');
            return;
          }
          // A permission result from a pending follow-up must not open a recorder on a closed socket.
          generation.current += 1;
          clearTimers();
          cancelCue();
          setWaiting(false);
          wsRef.current = null;
          keptSocket.current = null;
          releaseMic();
          audioQueue.current = [];
          // The clips already whole play out; one still arriving is lost, and nothing more will come.
          const reply = clipsRef.current;
          if (reply.active) {
            reply.open = null;
            reply.ended = true;
            pumpClips(reply);
          }
          setSpeakingBoth(false);
          setBusy(false);
          setRecording(false);
          setHandsFree(false);
          setConnecting(false);
          setStillThinking(false);
          // A turn still under way when the socket went has no answer to wait for, and a server that refused the conversation or
          // the voice says so: the panel does not reset in silence (F2). A socket that had finished its turn closes quietly.
          if (code === 4004) setError(/conversation/i.test(reason ?? '') ? CHAT_GONE : VOICE_NOT_SET_UP);
          else if (!turnDone) setError(CONNECTION_DROPPED);
          // The audio already queued for a completed answer can keep playing after a normal close.
        };
      };

      const openSocket = () => {
        const socket = new WebSocket(`${location.origin.replace(/^http/, 'ws')}/ws/cal/voice?${params}`);
        // From here the socket has CAL_CONNECT_TIMEOUT_MS to open, whatever the microphone is doing (F1).
        connectTimer.current = setTimeout(() => {
          connectTimer.current = undefined;
          // `onopen` clears this; the state is read too, so that an open socket is never given up on.
          if (socket.readyState !== WebSocket.OPEN) fail(CONNECT_FAILED);
        }, CAL_CONNECT_TIMEOUT_MS);
        socket.binaryType = 'arraybuffer';
        return socket;
      };
      // A new socket is opened first and the microphone asked for beside it, so that neither waits for the other (F1); a push-to-talk
      // press that has an open one already (D362) uses it.
      if (reuseSocket) ws = reuseSocket;
      else {
        ws = openSocket();
        wsRef.current = ws;
        if (keepBetweenPresses) keptSocket.current = { ws, clubId, threadId, ready: false };
        attach(ws);
      }

      if (continuous) {
        const speechEnd = await import('./speech-end');
        watchSpeechEnd = speechEnd.watchSpeechEnd;
        firstListenIdleMs = speechEnd.FIRST_LISTEN_IDLE_MS;
      }
      const watchSpeakOver: typeof WatchSpeakOver | undefined = holdMicrophone ? await import('./speak-over').then((module) => module.watchSpeakOver, () => undefined) : undefined;
      const stream = await openMicrophone();
      if (!stream || !current()) return;
      if (reuseSocket) {
        // The socket was open when the press began; the wait for the microphone (a permission prompt, a re-request) is long enough for
        // it to close, and its old handlers, ignored since this press began, would never say so: check again here, and open a new one.
        if (reuseSocket.readyState !== WebSocket.OPEN) {
          reuseSocket.onopen = reuseSocket.onmessage = reuseSocket.onerror = reuseSocket.onclose = null;
          reuseSocket.close();
          if (keptSocket.current?.ws === reuseSocket) keptSocket.current = null;
          ws = openSocket();
          wsRef.current = ws;
          if (keepBetweenPresses) keptSocket.current = { ws, clubId, threadId, ready: false };
        } else {
          wsRef.current = ws;
          if (keepBetweenPresses) keptSocket.current = { ws, clubId, threadId, ready: false };
        }
        attach(ws);
      }
      record(stream, undefined, false, continuous);
    } catch (err) {
      fail(microphoneFailure(err, 'Could not use the microphone.'));
    }
  }, [clubId, conversationId, setSpeakingBoth, playQueued, pumpClips, boundClips, resetSession, endSession, holdIdle, releaseMic, releaseRecorder, stopListeningOver, bargeIn, clearTimers, cancelCue, endThinking, listenLevel]);

  const stop = useCallback(() => {
    if (!listeningCaptureAllowed()) {
      resetSession();
      return;
    }
    finishRecording.current?.();
  }, [resetSession]);

  // D169: Cal talking pauses the audiobook, and a solo player stays paused after. It is a local hold, not a shared Pause: in a
  // listening party, sync waits until his reply has finished, then rejoins the party's clock (otherwise sync would restart the
  // book over him within a second). One hold from the question to the end of the reply, with the wait cue inside it (D355).
  // The audiobook is held (D169, D355), by this hook: from the moment the listener starts to speak until Cal's reply is over, one
  // hold with no gap between the question, the wait (and the cue in it), the reply, and the end of the turn. A listening party
  // rejoins the shared clock whenever its last hold lets go, so a gap anywhere would let the book play and pause again.
  // Not while the microphone and the connection are still being set up (F14): a turn that never starts (the microphone refused, the
  // socket never opened) has not interrupted the book. And when the hold ends with no question asked, nothing was answered and the
  // book comes back; after a question Cal's answer is why it is paused, and a solo player stays paused (D169).
  const held = (handsFree && !connecting) || recording || waiting || speaking || replying;
  usePauseAudiobookWhile(held, { resumeAlone: () => !questionAsked.current });

  const captureAllowed = useListeningCaptureAllowed();
  const supported = captureAllowed && supportsVoiceRecording();
  const handsFreeSupported = supported && typeof AudioContext === 'function';
  return { supported, handsFreeSupported, handsFree, recording, speaking, replying, transcript, words, replyVoice, error, busy, connecting, waiting, stillThinking, listenLevel, start, stop, cancel: resetSession, bargeIn };
}
