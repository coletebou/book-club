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
  constructor() { FakeAudio.last = this; }
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, 'mediaDevices'); });

const say = (ws: FakeSocket, msg: Record<string, unknown>) => ws.onmessage?.({ data: JSON.stringify(msg) });
const sent = (ws: FakeSocket) => ws.send.mock.calls.map(([data]) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'));

/** A hands-free turn whose question has ended and whose reply is playing, with a microphone whose level the test sets. */
async function replyPlaying(stage: 'waiting' | 'playing' = 'playing') {
  vi.useFakeTimers();
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('Audio', FakeAudio);
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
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
  vi.stubGlobal('AudioContext', class {
    createMediaStreamSource = () => ({ connect() {} });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(mic.level) });
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
  });
  const stopTrack = vi.fn();
  const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }], getAudioTracks: () => [{ readyState: 'live' }] });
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
  if (stage === 'waiting') return { ...hook, ws, mic, recorders, stopTrack, getUserMedia, player: null };
  act(() => {
    say(ws, { type: 'speakingStart' });
    ws.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
    say(ws, { type: 'speakingEnd' });
  });
  expect(hook.result.current.replying).toBe(true);
  return { ...hook, ws, mic, recorders, stopTrack, getUserMedia, player: FakeAudio.last! };
}

describe('speaking over Cal in hands-free mode (D361)', () => {
  it('stops the reply and cancels the generation within 300 ms of a voice, and starts listening to it at once', async () => {
    const { result, ws, mic, recorders, getUserMedia, stopTrack, player } = await replyPlaying();
    // The microphone stayed open through the reply, with the options it was asked for, so Cal's own sound is cancelled.
    expect(getUserMedia).toHaveBeenCalledOnce();
    expect(stopTrack).not.toHaveBeenCalled();
    expect(recorders).toHaveLength(1);

    // Cal's own leak is not a listener.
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
