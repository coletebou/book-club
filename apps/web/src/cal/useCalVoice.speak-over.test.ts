import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => null }));

class FakeSocket {
  static last: FakeSocket | null = null;
  static readonly OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url = '') { FakeSocket.last = this; }
}

class FakeAudio {
  static last: FakeAudio | null = null;
  src = '';
  volume = 1;
  paused = false;
  ended = false;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  removeAttribute = vi.fn();
  /** Set by a test that wants the page to be able to read what Cal plays. */
  static capture: (() => object) | null = null;
  captureStream = FakeAudio.capture ?? undefined;
  constructor() { FakeAudio.last = this; }
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'mediaDevices');
  Reflect.deleteProperty(navigator, 'userAgent');
  Reflect.deleteProperty(navigator, 'maxTouchPoints');
  Reflect.deleteProperty(window, 'BookClubNative');
  Reflect.deleteProperty(document, 'hidden');
  FakeAudio.capture = null;
});

const say = (ws: FakeSocket, msg: Record<string, unknown>) => ws.onmessage?.({ data: JSON.stringify(msg) });
const sent = (ws: FakeSocket) => ws.send.mock.calls.map(([data]) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'));

interface Setup {
  /** Which AudioContext (1 is the question's speech meter, 2 the one that listens over the reply) throws when made. */
  contextThatThrows?: number;
  userAgent?: string;
  maxTouchPoints?: number;
  native?: boolean;
  /** Runs as the reply begins to play, for a test that sets the levels Cal and the room are at from its first moment. */
  atReply?: (at: { mic: { level: number }; levels: Map<object, number> }) => void;
}

/** A hands-free turn whose question has ended and whose reply is playing, with a microphone whose level the test sets. */
async function replyPlaying(stage: 'waiting' | 'playing' = 'playing', setup: Setup = {}) {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('Audio', FakeAudio);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  if (setup.userAgent) Object.defineProperty(navigator, 'userAgent', { value: setup.userAgent, configurable: true });
  if (setup.maxTouchPoints !== undefined) Object.defineProperty(navigator, 'maxTouchPoints', { value: setup.maxTouchPoints, configurable: true });
  if (setup.native) Object.defineProperty(window, 'BookClubNative', { value: { postMessage: vi.fn() }, configurable: true });
  const recorders: { state: string }[] = [];
  vi.stubGlobal('MediaRecorder', Object.assign(class {
    mimeType = 'audio/mp4';
    state = 'inactive';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    constructor() { recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob([new Uint8Array(1000)], { type: this.mimeType }) });
      this.onstop?.();
    }
  }, { isTypeSupported: () => true }));
  const mic = { level: 0.035 };
  /** What each stream's analyser reads; a stream not listed reads the microphone's level. */
  const levels = new Map<object, number>();
  const contexts: { close: ReturnType<typeof vi.fn> }[] = [];
  let made = 0;
  vi.stubGlobal('AudioContext', class {
    close = vi.fn().mockResolvedValue(undefined);
    resume = vi.fn().mockResolvedValue(undefined);
    constructor() {
      made += 1;
      if (made === setup.contextThatThrows) throw new Error('too many audio contexts');
      contexts.push(this);
    }
    createMediaStreamSource = (stream: object) => ({ connect(analyser: { stream?: object }) { analyser.stream = stream; } });
    createAnalyser = () => ({ fftSize: 0, stream: undefined as object | undefined, getFloatTimeDomainData(samples: Float32Array) { samples.fill(this.stream && levels.has(this.stream) ? levels.get(this.stream)! : mic.level); } });
  });
  const stopTrack = vi.fn();
  // Every request gets a microphone of its own, as a browser gives one, so a test can tell which one was let go of.
  // `track` is the first one's; `stopTrack` counts the stops of all of them.
  const tracks: { stop: ReturnType<typeof vi.fn>; readyState: string; muted: boolean }[] = [];
  const getUserMedia = vi.fn(async (): Promise<object> => {
    const own = { stop: vi.fn(() => { stopTrack(); }), readyState: 'live', muted: false };
    tracks.push(own);
    return { getTracks: () => [own], getAudioTracks: () => [{ readyState: 'live' }] };
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  const hook = renderHook(() => useCalVoice('club', 'conversation'));
  await act(async () => { await hook.result.current.start(undefined, 'hands-free'); });
  if (!FakeSocket.last) throw new Error(`no socket: ${hook.result.current.error}`);
  const ws = FakeSocket.last;
  act(() => ws.onopen?.());
  act(() => { vi.advanceTimersByTime(400); }); // the room, for the detector's first reading
  mic.level = 0.1; // the question
  act(() => { vi.advanceTimersByTime(600); });
  mic.level = 0.035;
  await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
  expect(sent(ws)).toEqual(['start', 'audio', 'end']);
  act(() => say(ws, { type: 'transcript', text: 'Who wrote the letter' }));
  const base = { ...hook, ws, mic, levels, contexts, track: tracks[0]!, tracks, recorders, stopTrack, getUserMedia };
  if (stage === 'waiting') return { ...base, player: null };
  setup.atReply?.({ mic, levels });
  act(() => {
    say(ws, { type: 'speakingStart' });
    ws.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
    say(ws, { type: 'speakingEnd' });
  });
  expect(hook.result.current.replying).toBe(true);
  return { ...base, player: FakeAudio.last! };
}

/** A noise, over Cal, that stops the reply and is gone by the time the recording that follows starts to listen. */
async function coughOverCal(mic: { level: number }, ws: FakeSocket) {
  mic.level = 0.1;
  for (let i = 0; i < 20 && sent(ws).at(-1) !== 'bargeIn'; i += 1) act(() => { vi.advanceTimersByTime(50); });
  expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn']);
  mic.level = 0.003; // the room again
}

describe('speaking over Cal in hands-free mode (D361)', () => {
  it('stops the reply and cancels the generation within 300 ms of a voice, and starts listening to it at once', async () => {
    const { result, ws, mic, recorders, getUserMedia, stopTrack, player } = await replyPlaying();
    // The microphone stayed open through the reply, with the options it was asked for, so Cal's own sound is cancelled.
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(stopTrack).not.toHaveBeenCalled();
    expect(recorders).toHaveLength(1);

    // Cal's own sound coming back is not a listener (the rule itself is measured in speak-over.test.ts).
    act(() => { vi.advanceTimersByTime(1500); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end']);
    expect(player!.pause).not.toHaveBeenCalled();

    mic.level = 0.1;
    act(() => { vi.advanceTimersByTime(300); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn']);
    expect(player!.pause).toHaveBeenCalled();
    expect(result.current.replying).toBe(false);
    // The words are not lost to the server's acknowledgement: a recording is already running on the open microphone.
    expect(recorders).toHaveLength(2);
    expect(recorders[1]!.state).toBe('recording');
    expect(result.current.recording).toBe(true);
    expect(getUserMedia).toHaveBeenCalledOnce();

    // The server's acknowledgement does not open a second recording, or end the session.
    act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    expect(recorders).toHaveLength(2);
    expect(result.current.handsFree).toBe(true);
    expect(result.current.recording).toBe(true);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('hears a listener who speaks while the reply is still being written, with nothing playing', async () => {
    const { result, ws, mic, recorders } = await replyPlaying('waiting');
    act(() => { vi.advanceTimersByTime(1000); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end']);
    mic.level = 0.1;
    act(() => { vi.advanceTimersByTime(300); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn']);
    expect(recorders).toHaveLength(2);
    expect(result.current.recording).toBe(true);
  });

  it('keeps one open microphone for the next question when nobody interrupts, and lets it go with the session', async () => {
    const { result, ws, recorders, getUserMedia, stopTrack, player } = await replyPlaying();
    act(() => say(ws, { type: 'turnDone', outcome: 'answered' }));
    await act(async () => { player!.onended?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(recorders).toHaveLength(2);
    expect(result.current.recording).toBe(true);
    expect(stopTrack).not.toHaveBeenCalled();
    act(() => result.current.cancel());
    expect(stopTrack).toHaveBeenCalledOnce();
  });

  it('does not take Cal\'s own sound for a listener when the page can read it: a leak well over the floor stays quiet, a voice over it is heard', async () => {
    const calStream = { getAudioTracks: () => [{ readyState: 'live' }] };
    FakeAudio.capture = () => calStream;
    // Cal plays loudly from the start of the reply, and a quarter of it comes back (0.1 rms, nearly three times the floor), a
    // moment later, as sound does through a room.
    const { ws, mic, recorders, player } = await replyPlaying('playing', { atReply: ({ levels }) => { levels.set(calStream, 0.4); } });
    act(() => { vi.advanceTimersByTime(300); });
    mic.level = 0.1;
    act(() => { vi.advanceTimersByTime(2000); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end']);
    expect(player!.pause).not.toHaveBeenCalled();
    expect(recorders).toHaveLength(1);
    // A voice on top of the leak is heard.
    mic.level = 0.5;
    act(() => { vi.advanceTimersByTime(300); });
    expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn']);
    expect(recorders).toHaveLength(2);
  });

  it('closes the detector\'s audio context when it has heard the listener and again when the session is cancelled', async () => {
    const { result, mic, contexts } = await replyPlaying();
    // The question's speech meter has finished and closed; the detector listening over the reply is the second context.
    expect(contexts).toHaveLength(2);
    expect(contexts[0]!.close).toHaveBeenCalled();
    expect(contexts[1]!.close).not.toHaveBeenCalled();
    mic.level = 0.1;
    act(() => { vi.advanceTimersByTime(300); });
    expect(contexts[1]!.close).toHaveBeenCalledOnce();
    expect(contexts).toHaveLength(3); // the new recording's own meter
    act(() => result.current.cancel());
    expect(contexts.every((context) => context.close.mock.calls.length >= 1)).toBe(true);
  });

  describe('when an error is waiting for the clip that Cal is saying (F5)', () => {
    const failure = 'Cal had trouble with that. Try again.';
    /** A clip whole and playing, the reply over from the server's side, and then an error: it waits for the clip to end. */
    const errorWaiting = async () => {
      const turn = await replyPlaying('waiting');
      act(() => {
        say(turn.ws, { type: 'speakingStart' });
        say(turn.ws, { type: 'clipStart', seq: 0, text: 'He is late.' });
        turn.ws.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
        say(turn.ws, { type: 'clipEnd', seq: 0 });
        say(turn.ws, { type: 'speakingEnd' });
        say(turn.ws, { type: 'error', message: failure });
      });
      expect(turn.result.current.replying).toBe(true);
      expect(turn.result.current.error).toBeNull();
      return turn;
    };

    it('shows the error and goes on with the question the listener is asking over Cal, which is recorded and sent', async () => {
      const { result, ws, mic, recorders, stopTrack } = await errorWaiting();
      await coughOverCal(mic, ws);
      // The error shows, and the session did not end with it: the microphone is still open and a recording is running on it.
      expect(result.current.error).toBe(failure);
      expect(result.current.handsFree).toBe(true);
      expect(recorders).toHaveLength(2);
      expect(recorders[1]!.state).toBe('recording');
      expect(result.current.recording).toBe(true);
      expect(stopTrack).not.toHaveBeenCalled();
      expect(ws.close).not.toHaveBeenCalled();
      // The new question is heard to its end and sent.
      mic.level = 0.1;
      act(() => { vi.advanceTimersByTime(600); });
      mic.level = 0.003;
      await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
      expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn', 'start', 'audio', 'end']);
    });
  });

  describe('when listening over Cal cannot start', () => {
    it('lets the microphone go, as before, when the detector throws', async () => {
      const { result, ws, recorders, getUserMedia, stopTrack, player } = await replyPlaying('playing', { contextThatThrows: 2 });
      // Nothing listens over the reply, so nothing keeps the microphone open for it: the indicator is off through the wait and the reply.
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(result.current.error).toBeNull();
      act(() => say(ws, { type: 'turnDone', outcome: 'answered' }));
      await act(async () => { player!.onended?.(); });
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      // The next question asks for the microphone again.
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(recorders).toHaveLength(2);
      expect(result.current.recording).toBe(true);
    });
  });

  describe('where keeping the microphone open through the reply is not known to be safe', () => {
    const cases: [string, Setup][] = [
      ['an iPhone', { userAgent: 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1', maxTouchPoints: 5 }],
      ['an iPad that says it is a Mac', { userAgent: 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 Version/18.0 Safari/605.1.15', maxTouchPoints: 5 }],
      ['the iOS app\'s shell', { native: true }],
    ];
    it.each(cases)('on %s, the microphone is let go after the question, the old way, and nothing listens over the reply', async (_label, setup) => {
      const { result, ws, mic, recorders, getUserMedia, stopTrack, contexts, player } = await replyPlaying('playing', setup);
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(contexts).toHaveLength(1); // the question's own meter only
      mic.level = 0.5;
      act(() => { vi.advanceTimersByTime(2000); });
      expect(sent(ws)).toEqual(['start', 'audio', 'end']);
      expect(player!.pause).not.toHaveBeenCalled();
      // After the reply, as before: settle, then ask for the microphone again.
      mic.level = 0.035;
      act(() => say(ws, { type: 'turnDone', outcome: 'answered' }));
      await act(async () => { player!.onended?.(); });
      expect(getUserMedia).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(recorders).toHaveLength(2);
      expect(result.current.recording).toBe(true);
    });

    it('is on in an ordinary desktop browser', async () => {
      const { stopTrack, contexts } = await replyPlaying('playing', { userAgent: 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36', maxTouchPoints: 0 });
      expect(stopTrack).not.toHaveBeenCalled();
      expect(contexts).toHaveLength(2);
    });
  });

  describe('a recording that an interruption began and that hears no one', () => {
    it('goes back to listening quietly and does not end hands-free', async () => {
      const { result, ws, mic, recorders, stopTrack } = await replyPlaying();
      await coughOverCal(mic, ws);
      act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(12_500); });
      // Still hands-free, no error, the microphone still open, and a new recording is running on it.
      expect(result.current.error).toBeNull();
      expect(result.current.handsFree).toBe(true);
      expect(result.current.recording).toBe(true);
      expect(recorders).toHaveLength(3);
      expect(recorders[2]!.state).toBe('recording');
      expect(stopTrack).not.toHaveBeenCalled();
      expect(ws.close).not.toHaveBeenCalled();
      expect(sent(ws)).toEqual(['start', 'audio', 'end', 'bargeIn']);
    });

    it('still ends the session when the listening that follows is silent too, as any silence after a reply does', async () => {
      const { result, ws, mic, stopTrack } = await replyPlaying();
      await coughOverCal(mic, ws);
      act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
      await act(async () => { await vi.advanceTimersByTimeAsync(25_000); });
      expect(result.current.error).toBe('Cal did not hear a question.');
      expect(result.current.handsFree).toBe(false);
      expect(stopTrack).toHaveBeenCalled();
    });
  });

  describe('the microphone is let go, with the detector closed, wherever it was let go of before', () => {
    it('when the page is hidden', async () => {
      const { result, stopTrack, contexts } = await replyPlaying();
      Object.defineProperty(document, 'hidden', { value: true, configurable: true });
      act(() => { document.dispatchEvent(new Event('visibilitychange')); });
      expect(stopTrack).toHaveBeenCalledOnce();
      // The reply goes on in the background (F13); the conversation ends after it, so nothing listens from a hidden page.
      expect(result.current.handsFree).toBe(true);
      expect(contexts.every((context) => context.close.mock.calls.length >= 1)).toBe(true);
    });

    it('when the connection closes', async () => {
      const { ws, stopTrack, contexts } = await replyPlaying();
      act(() => ws.onclose?.({ code: 1006 }));
      expect(stopTrack).toHaveBeenCalledOnce();
      expect(contexts.every((context) => context.close.mock.calls.length >= 1)).toBe(true);
    });
  });

  it('does not reuse a microphone whose track has gone muted (a call or Siri took it), and asks for a new one', async () => {
    const { ws, track, tracks, getUserMedia, player } = await replyPlaying();
    track.muted = true;
    act(() => say(ws, { type: 'turnDone', outcome: 'answered' }));
    await act(async () => { player!.onended?.(); });
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    // The muted capture is not left open behind the new one: it unmutes when the call ends and would hold the microphone on.
    expect(track.stop).toHaveBeenCalledOnce();
    expect(tracks[1]!.stop).not.toHaveBeenCalled();
  });

  it('does not listen over Cal in push-to-talk, which holds the microphone only while it records', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { state = 'recording'; start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) }, configurable: true });
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    expect(result.current.handsFree).toBe(false);
    act(() => result.current.cancel());
    expect(stopTrack).toHaveBeenCalledOnce();
  });
});
