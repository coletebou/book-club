import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

/** The one player's hold on the audiobook (D169): counts what is held now and how many holds were taken. */
const player = vi.hoisted(() => {
  const state = { taken: 0, active: 0 };
  return {
    state,
    audio: {
      hold: () => {
        state.taken += 1;
        state.active += 1;
        let released = false;
        return () => {
          if (released) return;
          released = true;
          state.active -= 1;
        };
      },
    },
  };
});
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => player.audio }));

/** Push-to-talk within one voice session (D362): the microphone and the socket outlive a press, for a short idle window. */

class FakeSocket {
  static all: FakeSocket[] = [];
  static readonly OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });
  constructor(readonly url = '') { FakeSocket.all.push(this); }
}

class FakeAudio {
  static last: FakeAudio | null = null;
  src = '';
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  removeAttribute = vi.fn();
  constructor() { FakeAudio.last = this; }
}

const IDLE_MS = 30_000;
const STUCK_MS = 300_000;
const CHROME = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/131.0 Safari/537.36';
const IPHONE = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1';

afterEach(() => {
  player.state.taken = 0;
  player.state.active = 0;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  FakeSocket.all = [];
  Reflect.deleteProperty(navigator, 'mediaDevices');
  Reflect.deleteProperty(navigator, 'userAgent');
  Reflect.deleteProperty(navigator, 'maxTouchPoints');
  Reflect.deleteProperty(window, 'BookClubNative');
  Reflect.deleteProperty(document, 'hidden');
});

const say = (ws: FakeSocket, msg: Record<string, unknown>) => ws.onmessage?.({ data: JSON.stringify(msg) });
const sent = (ws: FakeSocket) => ws.send.mock.calls.map(([data]) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'));

interface Setup {
  userAgent?: string;
  maxTouchPoints?: number;
  native?: boolean;
}

function rig(setup: Setup = {}) {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('Audio', FakeAudio);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  Object.defineProperty(navigator, 'userAgent', { value: setup.userAgent ?? CHROME, configurable: true });
  Object.defineProperty(navigator, 'maxTouchPoints', { value: setup.maxTouchPoints ?? 0, configurable: true });
  if (setup.native) Object.defineProperty(window, 'BookClubNative', { value: { postMessage: vi.fn() }, configurable: true });
  const recorders: { state: string; onerror: (() => void) | null }[] = [];
  vi.stubGlobal('MediaRecorder', Object.assign(class {
    mimeType = 'audio/webm';
    state = 'inactive';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    onerror: (() => void) | null = null;
    constructor() { recorders.push(this); }
    start() { this.state = 'recording'; }
    stop() {
      this.state = 'inactive';
      this.ondataavailable?.({ data: new Blob([new Uint8Array(1000)], { type: this.mimeType }) });
      this.onstop?.();
    }
  }, { isTypeSupported: () => true }));
  const tracks: { stop: ReturnType<typeof vi.fn>; readyState: string; muted: boolean }[] = [];
  const getUserMedia = vi.fn(async () => {
    const track = { stop: vi.fn(), readyState: 'live', muted: false };
    tracks.push(track);
    return { getTracks: () => [track] } as unknown as MediaStream;
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
  const stopped = () => tracks.filter((track) => track.stop.mock.calls.length > 0).length;
  const recording = () => recorders.filter((recorder) => recorder.state === 'recording').length;
  return { getUserMedia, tracks, stopped, recorders, recording };
}

/** Press and release once: the turn has been sent. A new socket is opened by the page; a kept one is already open. */
async function ask(result: { current: ReturnType<typeof useCalVoice> }, thread?: string) {
  const before = FakeSocket.all.length;
  await act(async () => { await result.current.start(thread); });
  const ws = FakeSocket.all[FakeSocket.all.length - 1]!;
  if (FakeSocket.all.length > before) act(() => ws.onopen?.());
  expect(result.current.recording).toBe(true);
  await act(async () => { result.current.stop(); });
  return ws;
}

/** The server answers: the question's words, the reply's one clip, the end of the turn. The clip is then played to its end. */
async function answer(ws: FakeSocket, { play = true }: { play?: boolean } = {}) {
  act(() => {
    say(ws, { type: 'transcript', text: 'Who is she?' });
    say(ws, { type: 'speakingStart', voice: { kind: 'cal' }, mimeType: 'audio/mpeg' });
    say(ws, { type: 'clipStart', seq: 0 });
    ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
    say(ws, { type: 'clipEnd', seq: 0 });
    say(ws, { type: 'speakingEnd' });
    say(ws, { type: 'turnDone', outcome: 'answered' });
  });
  if (play) await act(async () => { FakeAudio.last!.onended?.(); });
}

describe('push-to-talk reuse within a voice session (D362)', () => {
  it('opens the microphone and the socket once for presses in a row, and sends each turn on that socket', async () => {
    const { getUserMedia, stopped } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    await answer(first);
    const second = await ask(result);
    await answer(second);
    const third = await ask(result);
    await answer(third);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(FakeSocket.all).toHaveLength(1);
    expect(second).toBe(first);
    expect(sent(first).filter((type) => type === 'start')).toHaveLength(3);
    expect(sent(first).filter((type) => type === 'end')).toHaveLength(3);
    expect(first.close).not.toHaveBeenCalled();
    expect(stopped()).toBe(0);
  });

  it('shows "recording" at the press itself when everything is already open', async () => {
    rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await answer(await ask(result));
    await act(async () => { await result.current.start(); });
    // No `onopen` is awaited for a socket that is already open.
    expect(result.current.recording).toBe(true);
    expect(FakeSocket.all).toHaveLength(1);
  });

  it('lets the microphone and the socket go IDLE_MS after the reply has finished, not before', async () => {
    const { stopped } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    await answer(ws);
    act(() => { vi.advanceTimersByTime(IDLE_MS - 1); });
    expect(stopped()).toBe(0);
    expect(ws.close).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(stopped()).toBe(1);
    expect(ws.close).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
  });

  it('records nothing and sends nothing to the socket while it waits for the next press', async () => {
    const { recording, recorders } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    await answer(ws);
    const sentBefore = ws.send.mock.calls.length;
    const recordersBefore = recorders.length;
    expect(recording()).toBe(0);
    for (let second = 0; second < IDLE_MS; second += 1000) {
      act(() => { vi.advanceTimersByTime(1000); });
      expect(recording()).toBe(0);
      expect(ws.send.mock.calls.length).toBe(sentBefore);
    }
    expect(recorders).toHaveLength(recordersBefore);
    expect(result.current.recording).toBe(false);
  });

  it('lets the microphone go at the window while the turn is still in flight, keeps the socket, and starts the window again at the end of the turn', async () => {
    const { stopped } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    // The question is sent and no turnDone has come: the timer fires with the turn open.
    act(() => { vi.advanceTimersByTime(IDLE_MS); });
    expect(stopped()).toBe(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(true);
    await answer(ws);
    act(() => { vi.advanceTimersByTime(IDLE_MS - 1); });
    expect(ws.close).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(ws.close).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
  });

  it('closes a socket whose turn never completes, a bounded time after the microphone went', async () => {
    const { stopped } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    act(() => { vi.advanceTimersByTime(IDLE_MS); });
    expect(stopped()).toBe(1);
    expect(ws.close).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(STUCK_MS - 1); });
    expect(ws.close).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1); });
    expect(ws.close).toHaveBeenCalledOnce();
    expect(result.current.busy).toBe(false);
    const next = await ask(result);
    expect(next).not.toBe(ws);
  });

  it('does not close under a turn that completes inside the bound', async () => {
    rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    act(() => { vi.advanceTimersByTime(IDLE_MS + STUCK_MS - 1000); });
    await answer(ws);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(ws.close).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(IDLE_MS); });
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it('counts the window from the end of a reply that is still playing, and never closes under it', async () => {
    const { stopped } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    await answer(ws, { play: false });
    act(() => { vi.advanceTimersByTime(IDLE_MS * 3); });
    // The microphone has been open for longer than the window since the release, so it goes; the reply and its socket go on.
    expect(stopped()).toBe(1);
    expect(ws.close).not.toHaveBeenCalled();
    expect(result.current.replying).toBe(true);
    await act(async () => { FakeAudio.last!.onended?.(); });
    act(() => { vi.advanceTimersByTime(IDLE_MS); });
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it('asks again for the microphone when it was let go of at the end of the window, and reopens the socket', async () => {
    const { getUserMedia } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await answer(await ask(result));
    act(() => { vi.advanceTimersByTime(IDLE_MS); });
    const next = await ask(result);
    await answer(next);
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(FakeSocket.all).toHaveLength(2);
  });

  it('asks again for a microphone whose track has gone muted or ended, keeping the socket', async () => {
    const { getUserMedia, tracks } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await answer(await ask(result));
    tracks[0]!.muted = true;
    await answer(await ask(result));
    expect(getUserMedia).toHaveBeenCalledTimes(2);
    expect(tracks[0]!.stop).toHaveBeenCalledOnce();
    expect(FakeSocket.all).toHaveLength(1);
    tracks[1]!.readyState = 'ended';
    await answer(await ask(result));
    expect(getUserMedia).toHaveBeenCalledTimes(3);
  });

  it('keeps the microphone but opens a new socket for another thread', async () => {
    const { getUserMedia } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    await answer(first);
    const second = await ask(result, 'other-thread');
    expect(second).not.toBe(first);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.url).toContain('conversationId=other-thread');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('does not put a new turn on a socket whose last turn the server has not finished', async () => {
    const { getUserMedia } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    // No turnDone: the reply is still on its way, so late frames of it must never meet the next question.
    const second = await ask(result);
    expect(second).not.toBe(first);
    expect(first.close).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('the kept socket carries the frames of the second turn, and its turnDone ends that turn', async () => {
    rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    await answer(ws);
    await ask(result);
    act(() => say(ws, { type: 'transcript', text: 'only the second turn' }));
    expect(result.current.transcript).toBe('only the second turn');
    await answer(ws);
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
  });

  it('holds the audiobook from the press to the end of the reply as one hold, and not while it waits for the next press', async () => {
    rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const ws = await ask(result);
    expect(player.state).toEqual({ taken: 1, active: 1 });
    await answer(ws, { play: false });
    expect(player.state).toEqual({ taken: 1, active: 1 });
    await act(async () => { FakeAudio.last!.onended?.(); });
    expect(player.state).toEqual({ taken: 1, active: 0 });
    act(() => { vi.advanceTimersByTime(IDLE_MS - 1); });
    expect(player.state.active).toBe(0);
    await ask(result);
    expect(player.state).toEqual({ taken: 2, active: 1 });
  });

  it('opens a new socket when the kept one has closed without telling the page', async () => {
    const { getUserMedia } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    await answer(first);
    first.readyState = 3;
    const second = await ask(result);
    expect(second).not.toBe(first);
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('opens a new socket for another club, once the turn it was kept after has ended', async () => {
    const { getUserMedia } = rig();
    const { result, rerender } = renderHook(({ club }) => useCalVoice(club, 'thread'), { initialProps: { club: 'club' } });
    const first = await ask(result);
    // The club changes with the turn still open: nothing is let go yet.
    rerender({ club: 'other-club' });
    expect(first.close).not.toHaveBeenCalled();
    await answer(first);
    const second = await ask(result);
    expect(second).not.toBe(first);
    expect(first.close).toHaveBeenCalledOnce();
    expect(second.url).toContain('clubId=other-club');
    expect(getUserMedia).toHaveBeenCalledTimes(1);
  });

  it('lets the microphone and the socket go at once when the club or the thread changes while it waits for a press', async () => {
    const { stopped } = rig();
    const { result, rerender } = renderHook(({ club, thread }) => useCalVoice(club, thread), { initialProps: { club: 'club', thread: 'thread' } });
    const first = await ask(result);
    await answer(first);
    rerender({ club: 'club', thread: 'thread' });
    expect(stopped()).toBe(0);
    rerender({ club: 'club', thread: 'other-thread' });
    expect(stopped()).toBe(1);
    expect(first.close).toHaveBeenCalledOnce();
    const second = await ask(result);
    await answer(second);
    rerender({ club: 'other-club', thread: 'other-thread' });
    expect(second.close).toHaveBeenCalledOnce();
    expect(stopped()).toBe(2);
  });

  it('keeps the socket when the thread the press itself named becomes the panel\'s thread', async () => {
    const { stopped } = rig();
    const { result, rerender } = renderHook(({ thread }: { thread: string | null }) => useCalVoice('club', thread), { initialProps: { thread: null as string | null } });
    const ws = await ask(result, 'new-thread');
    await answer(ws);
    rerender({ thread: 'new-thread' });
    expect(stopped()).toBe(0);
    expect(ws.close).not.toHaveBeenCalled();
    const again = await ask(result);
    expect(again).toBe(ws);
  });

  it('puts the next press on a new socket after a barge-in, and the old turn\'s acknowledgement never reaches it', async () => {
    const { getUserMedia } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    act(() => {
      say(first, { type: 'transcript', text: 'Who is she?' });
      say(first, { type: 'speakingStart', voice: { kind: 'cal' }, mimeType: 'audio/mpeg' });
    });
    act(() => result.current.bargeIn());
    expect(sent(first)).toContain('bargeIn');
    const second = await ask(result);
    expect(second).not.toBe(first);
    expect(first.close).toHaveBeenCalledOnce();
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    // The server answers the barge-in on the old socket: nobody is listening to it any more.
    act(() => first.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'aborted' }) }));
    expect(result.current.busy).toBe(true);
    expect(sent(second)[0]).toBe('start');
    expect(sent(second)[sent(second).length - 1]).toBe('end');
    await answer(second);
    expect(result.current.busy).toBe(false);
  });

  it('puts the press on a new socket when the kept one closes while the press waits for the microphone', async () => {
    const { getUserMedia, tracks } = rig();
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    const first = await ask(result);
    await answer(first);
    // The track went muted (a call): the next press asks again, and waits for the permission.
    tracks[0]!.muted = true;
    let grant: (stream: MediaStream) => void = () => {};
    getUserMedia.mockImplementationOnce(() => new Promise<MediaStream>((resolve) => { grant = resolve; }));
    let pressing: Promise<void> = Promise.resolve();
    await act(async () => { pressing = result.current.start(); });
    // The server goes away while the browser shows its prompt.
    act(() => { first.readyState = 3; first.onclose?.({ code: 1006 }); });
    const track = { stop: vi.fn(), readyState: 'live', muted: false };
    await act(async () => { grant({ getTracks: () => [track] } as unknown as MediaStream); await pressing; });
    expect(FakeSocket.all).toHaveLength(2);
    const second = FakeSocket.all[1]!;
    act(() => second.onopen?.());
    expect(result.current.recording).toBe(true);
    await act(async () => { result.current.stop(); });
    expect(sent(second)).toContain('start');
    expect(sent(second)).toContain('end');
    expect(sent(first).filter((type) => type === 'start')).toHaveLength(1);
    await answer(second);
    expect(result.current.busy).toBe(false);
    expect(result.current.error).toBeNull();
  });

  describe('lets everything go on every way out of the session', () => {
    const open = async () => {
      const rigged = rig();
      const hook = renderHook(() => useCalVoice('club', 'thread'));
      const ws = await ask(hook.result);
      await answer(ws);
      expect(rigged.stopped()).toBe(0);
      return { ...rigged, ...hook, ws };
    };

    it('cancel', async () => {
      const { result, stopped, ws } = await open();
      act(() => result.current.cancel());
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
    });

    it('unmount (the panel closed)', async () => {
      const { unmount, stopped, ws } = await open();
      unmount();
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
    });

    it('the page being hidden', async () => {
      const { stopped, ws } = await open();
      act(() => {
        Object.defineProperty(document, 'hidden', { value: true, configurable: true });
        document.dispatchEvent(new Event('visibilitychange'));
      });
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
    });

    it('pagehide', async () => {
      const { stopped, ws } = await open();
      act(() => { window.dispatchEvent(new Event('pagehide')); });
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
    });

    it('an error from the server', async () => {
      const { stopped, ws, result } = await open();
      await ask(result);
      act(() => say(ws, { type: 'error', message: 'Cal had trouble with that.' }));
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
      expect(result.current.error).toBe('Cal had trouble with that.');
    });

    it('a recorder fault in a press on the kept socket', async () => {
      const { stopped, ws, result, recorders } = await open();
      await act(async () => { await result.current.start(); });
      expect(result.current.recording).toBe(true);
      act(() => recorders[recorders.length - 1]!.onerror?.());
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
      expect(result.current.error).toBe('Recording stopped. Try speaking to Cal again.');
      expect(result.current.busy).toBe(false);
    });

    it('a car connecting', async () => {
      const { stopped, ws } = await open();
      act(() => {
        window.BookClubNative = { postMessage: vi.fn(), carPlayConnected: true };
        window.dispatchEvent(new Event('bookclub:carplay-connection'));
      });
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
    });

    it('the server closing the socket while it is idle', async () => {
      const { stopped, ws, result } = await open();
      act(() => { ws.readyState = 3; ws.onclose?.({ code: 1006 }); });
      expect(stopped()).toBe(1);
      const next = await ask(result);
      expect(next).not.toBe(ws);
    });

    it('starting hands-free, which asks for its own microphone', async () => {
      const { result, stopped, ws, getUserMedia } = await open();
      vi.stubGlobal('AudioContext', class {
        createMediaStreamSource = () => ({ connect() {} });
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
        resume = vi.fn().mockResolvedValue(undefined);
        close = vi.fn().mockResolvedValue(undefined);
      });
      await act(async () => { await result.current.start(undefined, 'hands-free'); });
      expect(stopped()).toBe(1);
      expect(ws.close).toHaveBeenCalledOnce();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      expect(FakeSocket.all).toHaveLength(2);
    });
  });

  describe('hands-free and push-to-talk do not share a session', () => {
    it('a push-to-talk press after hands-free asks for its own microphone and socket', async () => {
      const { getUserMedia, stopped } = rig();
      vi.stubGlobal('AudioContext', class {
        createMediaStreamSource = () => ({ connect() {} });
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
        resume = vi.fn().mockResolvedValue(undefined);
        close = vi.fn().mockResolvedValue(undefined);
      });
      const { result } = renderHook(() => useCalVoice('club', 'thread'));
      await act(async () => { await result.current.start(undefined, 'hands-free'); });
      const handsFree = FakeSocket.all[0]!;
      act(() => handsFree.onopen?.());
      expect(getUserMedia).toHaveBeenLastCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      await act(async () => { await result.current.start(undefined, 'push-to-talk'); });
      expect(stopped()).toBe(1);
      expect(handsFree.close).toHaveBeenCalledOnce();
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(getUserMedia).toHaveBeenLastCalledWith({ audio: true });
      expect(FakeSocket.all).toHaveLength(2);
      expect(result.current.handsFree).toBe(false);
    });
  });

  describe('keeps the old behaviour where it is not known to be safe (D361)', () => {
    it.each([
      ['an iPhone', { userAgent: IPHONE, maxTouchPoints: 5 }],
      ['the iOS app\'s shell', { native: true }],
    ] as const)('on %s each press asks for the microphone and opens a socket, and lets the microphone go at the release', async (_name, setup) => {
      const { getUserMedia, stopped } = rig(setup);
      const { result } = renderHook(() => useCalVoice('club', 'thread'));
      const first = await ask(result);
      expect(stopped()).toBe(1);
      await answer(first);
      const second = await ask(result);
      await answer(second);
      expect(getUserMedia).toHaveBeenCalledTimes(2);
      expect(FakeSocket.all).toHaveLength(2);
      expect(first.close).toHaveBeenCalledOnce();
    });
  });
});
