import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

// U2 F20, D374: the level the hook offers is the one the question's own end-of-speech watcher reads, and it is quiet when listening is not.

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
  constructor() { FakeSocket.last = this; }
}

let level = 0;
const contexts: object[] = [];
const getUserMedia = vi.fn();

beforeEach(() => {
  vi.useFakeTimers();
  level = 0;
  contexts.length = 0;
  getUserMedia.mockReset().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] });
  vi.stubGlobal('WebSocket', FakeSocket);
  vi.stubGlobal('Audio', class { play = vi.fn().mockResolvedValue(undefined); pause = vi.fn(); removeAttribute = vi.fn(); });
  vi.stubGlobal('MediaRecorder', Object.assign(class {
    state = 'inactive'; mimeType = 'audio/mp4';
    ondataavailable: ((e: { data: Blob }) => void) | null = null;
    onstop: (() => void) | null = null;
    start() { this.state = 'recording'; }
    stop() { this.state = 'inactive'; this.ondataavailable?.({ data: new Blob([new Uint8Array(10)]) }); this.onstop?.(); }
  }, { isTypeSupported: () => true }));
  vi.stubGlobal('AudioContext', class {
    createMediaStreamSource = () => ({ connect() {} });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    constructor() { contexts.push(this); }
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  Reflect.deleteProperty(navigator, 'mediaDevices');
});

async function listening() {
  const view = renderHook(() => useCalVoice('club', 'conversation'));
  await act(async () => { await view.result.current.start(undefined, 'hands-free'); });
  act(() => FakeSocket.last!.onopen?.());
  return view;
}

describe('the listening level of useCalVoice', () => {
  it('is one object for the hook life, so a reading never re-renders the panel', async () => {
    const { result, rerender } = await listening();
    const first = result.current.listenLevel;
    let renders = 0;
    const unsubscribe = first.subscribe(() => { renders += 1; });
    level = 0.1;
    act(() => { vi.advanceTimersByTime(500); });
    rerender();
    expect(result.current.listenLevel).toBe(first);
    expect(renders).toBe(10);
    unsubscribe();
  });

  it('follows the voice the question watcher hears, on the one audio context and the one microphone request', async () => {
    const { result } = await listening();
    const seen: number[] = [];
    result.current.listenLevel.subscribe((value) => seen.push(value));
    expect(result.current.recording).toBe(true);
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.listenLevel.value).toBe(0);
    level = 0.15;
    act(() => { vi.advanceTimersByTime(100); });
    expect(result.current.listenLevel.value).toBe(1);
    level = 0;
    act(() => { vi.advanceTimersByTime(50); });
    expect(result.current.listenLevel.value).toBeCloseTo(0.7, 5);
    expect(contexts).toHaveLength(1);
    expect(getUserMedia).toHaveBeenCalledOnce();
  });

  it('goes quiet and stops being fed when the session is stopped', async () => {
    const { result } = await listening();
    level = 0.15;
    act(() => { vi.advanceTimersByTime(300); });
    expect(result.current.listenLevel.value).toBe(1);
    const listener = vi.fn();
    result.current.listenLevel.subscribe(listener);
    act(() => result.current.cancel());
    expect(listener).toHaveBeenCalledExactlyOnceWith(0);
    act(() => { vi.advanceTimersByTime(2000); });
    expect(listener).toHaveBeenCalledOnce();
    expect(result.current.listenLevel.value).toBe(0);
  });

  it('goes quiet when the question ends and when the page goes away', async () => {
    const { result, unmount } = await listening();
    act(() => { vi.advanceTimersByTime(400); });
    level = 0.1;
    act(() => { vi.advanceTimersByTime(500); });
    expect(result.current.listenLevel.value).toBeCloseTo(0.809, 3);
    level = 0;
    // a second of silence ends the question; the reading falls and then the meter is let go with the recording
    await act(async () => { await vi.advanceTimersByTimeAsync(1200); });
    expect(result.current.recording).toBe(false);
    expect(result.current.listenLevel.value).toBe(0);
    const listener = vi.fn();
    result.current.listenLevel.subscribe(listener);
    unmount();
    await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
    expect(listener).not.toHaveBeenCalled();
  });
});
