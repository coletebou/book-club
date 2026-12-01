import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

/** The audiobook player's controller, as `usePauseAudiobookWhile` finds it: none outside a provider (most tests), a recording one for the hold tests. */
const player = vi.hoisted(() => ({ controller: null as { hold: (options?: { resumeAlone?: boolean | (() => boolean) }) => () => void } | null }));
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => player.controller }));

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
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  removeAttribute = vi.fn();
  constructor() { FakeAudio.last = this; }
}

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, 'mediaDevices'); delete window.BookClubNative; player.controller = null; });

/** An audiobook controller that only counts open holds: whether the book is held right now, as the player itself sees it. */
function holdingBook(): () => boolean {
  let open = 0;
  player.controller = {
    hold: () => {
      open += 1;
      let released = false;
      return () => { if (!released) { released = true; open -= 1; } };
    },
  };
  return () => open > 0;
}

describe('Cal voice replies', () => {
  it('unmount disposes the mic, recorder, socket and separate reply player before a hold can resume the book', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    const stopRecorder = vi.fn();
    vi.stubGlobal('MediaRecorder', Object.assign(class { state = 'recording'; start = vi.fn(); stop = stopRecorder; }, { isTypeSupported: () => true }));
    const stopTrack = vi.fn();
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:unmount');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { result, unmount } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      ws.onopen?.();
      ws.onmessage?.({ data: new Uint8Array([1]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    const player = FakeAudio.last!;
    expect(result.current.replying).toBe(true);
    unmount();
    expect(stopRecorder).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledOnce();
    expect(ws.onmessage).toBeNull();
    expect(player.pause).toHaveBeenCalled();
    expect(player.removeAttribute).toHaveBeenCalledWith('src');
    expect(player.onended).toBeNull();
    expect(revoke).toHaveBeenCalledWith('blob:unmount');
  });

  it('releases a microphone permission result arriving after unmount and closes the socket opened beside it', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.last = null;
    const stopTrack = vi.fn();
    let resolve!: (stream: MediaStream) => void;
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockReturnValue(new Promise<MediaStream>((done) => { resolve = done; })) }, configurable: true });
    const { result, unmount } = renderHook(() => useCalVoice('club', 'conversation'));
    let starting!: Promise<void>;
    act(() => { starting = result.current.start(); });
    unmount();
    await act(async () => { resolve({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream); await starting; });
    expect(stopTrack).toHaveBeenCalledOnce();
    // The socket is opened beside the microphone request (F1), so there is one to let go of, and nothing is left on it.
    expect(FakeSocket.last!.close).toHaveBeenCalledOnce();
    expect(FakeSocket.last!.onmessage).toBeNull();
  });

  it('keeps the microphone closed on CarPlay and cancels a spoken turn when the car connects', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    const stopRecorder = vi.fn();
    vi.stubGlobal('MediaRecorder', Object.assign(class { state = 'recording'; start = vi.fn(); stop = stopRecorder; }, { isTypeSupported: () => true }));
    const stopTrack = vi.fn();
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    const setCar = (connected?: boolean) => act(() => {
      window.BookClubNative = { postMessage: vi.fn(), ...(connected === undefined ? {} : { carPlayConnected: connected }) };
      window.dispatchEvent(new Event('bookclub:carplay-connection'));
    });

    setCar(true);
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    expect(result.current.supported).toBe(false);
    await act(async () => { await result.current.start(); });
    expect(getUserMedia).not.toHaveBeenCalled();

    setCar();
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    expect(result.current.recording).toBe(true);

    setCar(true);
    expect(result.current.recording).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(stopRecorder).toHaveBeenCalledOnce();
    expect(stopTrack).toHaveBeenCalledOnce();
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it('discards a permission request that outlives a connect and disconnect', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    FakeSocket.last = null;
    window.BookClubNative = { postMessage: vi.fn(), carPlayConnected: false };
    let grant!: (stream: MediaStream) => void;
    const permission = new Promise<MediaStream>((resolve) => { grant = resolve; });
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: () => permission }, configurable: true });
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    let starting!: Promise<void>;
    act(() => { starting = result.current.start(); });
    expect(result.current.busy).toBe(true);
    act(() => {
      window.BookClubNative = { postMessage: vi.fn(), carPlayConnected: true };
      window.dispatchEvent(new Event('bookclub:carplay-connection'));
      window.BookClubNative = { postMessage: vi.fn(), carPlayConnected: false };
      window.dispatchEvent(new Event('bookclub:carplay-connection'));
    });
    expect(result.current.busy).toBe(false);

    const stopTrack = vi.fn();
    await act(async () => {
      grant({ getTracks: () => [{ stop: stopTrack }] } as unknown as MediaStream);
      await starting;
    });
    expect(stopTrack).toHaveBeenCalledOnce();
    // The socket is opened beside the microphone request (F1), so there is one to let go of, and nothing is left on it.
    expect(FakeSocket.last!.close).toHaveBeenCalledOnce();
    expect(FakeSocket.last!.onmessage).toBeNull();
  });

  it.each(['spoken stop', 'server limit', 'hidden tab', 'car during reply', 'car during save', 'late answer after interruption'])('detects speech over the room floor and handles %s', async (ending) => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('WebSocket', FakeSocket);
      vi.stubGlobal('Audio', FakeAudio);
      vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:continuous');
      vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
      const recorders: Recorder[] = [];
      class Recorder {
        mimeType = 'audio/mp4';
        state = 'inactive';
        ondataavailable: ((e: { data: Blob }) => void) | null = null;
        onstop: (() => void) | null = null;
        constructor() { recorders.push(this); }
        static isTypeSupported() { return true; }
        start() { this.state = 'recording'; }
        stop() {
          this.state = 'inactive';
          this.ondataavailable?.({ data: new Blob([new Uint8Array(70_000)], { type: this.mimeType }) });
          this.onstop?.();
        }
      }
      vi.stubGlobal('MediaRecorder', Recorder);
      let level = 0.035;
      vi.stubGlobal('AudioContext', class {
        createMediaStreamSource = () => ({ connect() {} });
        createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
        resume = vi.fn().mockResolvedValue(undefined);
        close = vi.fn().mockResolvedValue(undefined);
      });
      const stopTrack = vi.fn();
      const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [{ stop: stopTrack }] });
      Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
      let saveProgress!: () => void;
      const beforeTurn = vi.fn(() => new Promise<void>((resolve) => { saveProgress = resolve; }));
      const onTurnDone = vi.fn();
      const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { beforeTurn, onTurnDone }));
      await act(async () => { await result.current.start(undefined, 'hands-free'); });
      const ws = FakeSocket.last!;
      act(() => ws.onopen?.());
      expect(result.current.handsFree).toBe(true);
      expect(recorders[0]!.state).toBe('recording');
      expect(getUserMedia).toHaveBeenCalledWith({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } });
      act(() => { vi.advanceTimersByTime(1400); });
      expect(ws.send).not.toHaveBeenCalled();
      expect(beforeTurn).not.toHaveBeenCalled();
      level = 0.1;
      act(() => { vi.advanceTimersByTime(300); });
      level = 0.035;
      await act(async () => { await vi.advanceTimersByTimeAsync(1100); });
      expect(beforeTurn).toHaveBeenCalledOnce();
      // D361: the microphone is held through the reply, to hear the listener speak over it; the recorder alone is finished.
      expect(stopTrack).not.toHaveBeenCalled();
      expect(ws.send).not.toHaveBeenCalled();
      const connectCar = () => {
        window.BookClubNative = { postMessage: vi.fn(), carPlayConnected: true };
        window.dispatchEvent(new Event('bookclub:carplay-connection'));
      };
      if (ending === 'car during save') {
        act(connectCar);
        await act(async () => { saveProgress(); });
        expect(ws.send).not.toHaveBeenCalled();
        expect(ws.close).toHaveBeenCalledOnce();
        expect(result.current.handsFree).toBe(false);
        return;
      }
      await act(async () => { saveProgress(); });
      expect(ws.send.mock.calls.map(([data]) => typeof data === 'string' ? JSON.parse(data).type : data.size)).toEqual(['start', 65_536, 4_464, 'end']);

      act(() => {
        ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
        ws.onmessage?.({ data: new Uint8Array([1, 2]).buffer });
        ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
        if (ending !== 'late answer after interruption') ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'answered', limitReached: ending === 'server limit' }) });
      });
      expect(getUserMedia).toHaveBeenCalledOnce();
      expect(result.current.replying).toBe(true);
      if (ending === 'late answer after interruption') {
        act(() => {
          result.current.bargeIn();
          ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'answered' }) });
          ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'aborted' }) });
        });
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        expect(getUserMedia).toHaveBeenCalledOnce(); // the held microphone is the next question's too (D361)
        expect(recorders).toHaveLength(2);
        act(connectCar);
        expect(stopTrack).toHaveBeenCalledOnce();
        expect(ws.close).toHaveBeenCalledOnce();
        return;
      }
      expect(onTurnDone).toHaveBeenCalledWith('conversation');
      if (ending === 'hidden tab' || ending === 'car during reply') {
        const player = FakeAudio.last!;
        const hidden = ending === 'hidden tab' ? vi.spyOn(document, 'hidden', 'get').mockReturnValue(true) : null;
        act(() => {
          if (ending === 'car during reply') connectCar();
          else document.dispatchEvent(new Event('visibilitychange'));
        });
        hidden?.mockRestore();
        await act(async () => { await vi.advanceTimersByTimeAsync(500); });
        expect(ws.close).toHaveBeenCalledOnce();
        expect(player.pause).toHaveBeenCalledOnce();
        expect(result.current.handsFree).toBe(false);
        expect(getUserMedia).toHaveBeenCalledOnce();
        return;
      }
      await act(async () => { FakeAudio.last!.onended?.(); });
      if (ending === 'server limit') {
        expect(result.current.error).toContain('Tap Talk hands-free');
        expect(result.current.handsFree).toBe(false);
        expect(ws.close).toHaveBeenCalledOnce();
        expect(getUserMedia).toHaveBeenCalledOnce();
        return;
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(499); });
      expect(getUserMedia).toHaveBeenCalledOnce();
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(getUserMedia).toHaveBeenCalledOnce(); // not asked for again: the held one records the next question (D361)
      expect(recorders).toHaveLength(2);
      expect(FakeSocket.last).toBe(ws);
      expect(result.current.recording).toBe(true);

      act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'stopped' }) }));
      expect(ws.close).toHaveBeenCalledOnce();
      expect(result.current.handsFree).toBe(false);
      expect(result.current.recording).toBe(false);
      expect(stopTrack).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('expires an initial hands-free permission request after ten minutes', async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal('WebSocket', FakeSocket);
      FakeSocket.last = null;
      let asked!: () => void;
      let grant!: (stream: MediaStream) => void;
      const request = new Promise<void>((resolve) => { asked = resolve; });
      const permission = new Promise<MediaStream>((resolve) => { grant = resolve; });
      Object.defineProperty(navigator, 'mediaDevices', { configurable: true, value: { getUserMedia: () => { asked(); return permission; } } });
      const { result } = renderHook(() => useCalVoice('club', 'conversation'));
      let starting!: Promise<void>;
      await act(async () => { starting = result.current.start(undefined, 'hands-free'); await request; });
      await act(async () => { await vi.advanceTimersByTimeAsync(599_999); });
      expect(result.current.handsFree).toBe(true);
      await act(async () => { await vi.advanceTimersByTimeAsync(1); });
      expect(result.current.error).toContain('Tap Talk hands-free');
      const stop = vi.fn();
      await act(async () => { grant({ getTracks: () => [{ stop }] } as unknown as MediaStream); await starting; });
      expect(stop).toHaveBeenCalledOnce();
      expect(FakeSocket.last!.close).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('stays "talking" from speakingStart until his queued reply audio has finished playing', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    const talking = () => result.current.speaking || result.current.replying;
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) }));
    expect(talking()).toBe(true);
    act(() => {
      ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    expect(result.current.speaking).toBe(false);
    expect(result.current.replying).toBe(true); // His reply only starts playing now.
    act(() => FakeAudio.last!.onended?.());
    expect(talking()).toBe(false);

    act(() => {
      ws.onmessage?.({ data: new Uint8Array([4]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    expect(result.current.replying).toBe(true);
    act(() => result.current.bargeIn());
    expect(talking()).toBe(false);
  });

  it('clears reply playback when a replacement turn cannot access the microphone', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    const getUserMedia = vi.fn().mockResolvedValueOnce({ getTracks: () => [] }).mockRejectedValueOnce(new Error('denied'));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    expect(result.current.replying).toBe(true);

    await act(async () => { await result.current.start(); });
    expect(result.current.error).toBe('Could not use the microphone.');
    expect(result.current.replying).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it('plays a reply in the narrator’s voice at the rate it is given for that voice, pitch kept, and Cal’s own at his (D223)', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const replyRate = vi.fn((v: { kind: string }) => (v.kind === 'narrator' ? 1.5 : 1));
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { replyRate }));
    const narrator = { kind: 'narrator', narrator: 'Kris Reader', source: 'designed' } as const;

    await act(async () => { await result.current.start(); });
    let ws = FakeSocket.last!;
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart', voice: narrator }) }));
    expect(result.current.replyVoice).toEqual(narrator);
    act(() => {
      ws.onmessage?.({ data: new Uint8Array([1]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    const player = FakeAudio.last! as FakeAudio & { playbackRate?: number; preservesPitch?: boolean };
    expect(player.playbackRate).toBe(1.5);
    expect(player.preservesPitch).toBe(true);
    expect(replyRate).toHaveBeenLastCalledWith(narrator);

    // A server that names no voice (before D223) is Cal's.
    act(() => player.onended?.());
    await act(async () => { await result.current.start(); });
    expect(result.current.replyVoice).toBeNull();
    ws = FakeSocket.last!;
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
      ws.onmessage?.({ data: new Uint8Array([2]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    expect(result.current.replyVoice).toEqual({ kind: 'cal' });
    expect((FakeAudio.last! as FakeAudio & { playbackRate?: number }).playbackRate).toBe(1);
  });

  it.each(['socket error', 'socket close', 'server error', 'signed out', 'revoked'] as const)('releases the speaking hold on %s before a reply completes', async (failure) => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
      ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
    });
    expect(result.current.speaking).toBe(true);
    act(() => {
      if (failure === 'socket error') ws.onerror?.();
      else if (failure === 'socket close') ws.onclose?.({ code: 1000 });
      else if (failure === 'signed out') ws.onclose?.({ code: 4001 });
      else if (failure === 'revoked') ws.onclose?.({ code: 4003 });
      else ws.onmessage?.({ data: JSON.stringify({ type: 'error' }) });
    });
    if (failure === 'signed out') expect(result.current.error).toContain('Sign in again');
    if (failure === 'revoked') expect(result.current.error).toContain('Cal AI access');
    expect(result.current.speaking || result.current.replying).toBe(false);
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) }));
    expect(result.current.replying).toBe(false); // Discard incomplete audio, don't play it after failure.
  });

  it('holds through normal socket close while reply audio plays, then releases on media error', async () => {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:reply');
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
      ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
      ws.onclose?.({ code: 1000 });
    });
    expect(result.current.speaking).toBe(false);
    expect(result.current.replying).toBe(true);
    act(() => FakeAudio.last!.onerror?.());
    expect(result.current.replying).toBe(false);
    expect(revoke).toHaveBeenCalledWith('blob:reply');
  });

  function stubVoiceDevices() {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { state = 'recording'; start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) }, configurable: true });
    // The recording now starts with the microphone, not with the socket's opening (F1), so a hands-free turn has a meter to watch: a quiet room.
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:busy');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  }

  it('refreshes an answered turn before closing hands-free mode when audio playback rejects', async () => {
    stubVoiceDevices();
    vi.stubGlobal('Audio', class extends FakeAudio {
      override play = vi.fn().mockRejectedValue(new Error('autoplay denied'));
    });
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    const ws = FakeSocket.last!;
    await act(async () => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
      ws.onmessage?.({ data: new Uint8Array([1, 2, 3]).buffer });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) });
    });
    expect(ws.close).not.toHaveBeenCalled();
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'answered' }) }));
    expect(onTurnDone).toHaveBeenCalledWith('conversation');
    expect(ws.close).toHaveBeenCalledOnce();
    expect(result.current.handsFree).toBe(false);
    expect(result.current.error).toContain('could not play');
  });

  it('drops a partial question when the microphone stops before the member finishes', async () => {
    stubVoiceDevices();
    const recorders: Recorder[] = [];
    class Recorder {
      static isTypeSupported() { return true; }
      state = 'recording';
      start() {}
      stop() {}
      onstop: (() => void) | null = null;
      constructor() { recorders.push(this); }
    }
    vi.stubGlobal('MediaRecorder', Recorder);
    const beforeTurn = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { beforeTurn }));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    expect(result.current.recording).toBe(true);
    const recorder = recorders[0]!;
    act(() => {
      recorder.state = 'inactive';
      recorder.onstop?.();
    });
    expect(result.current.recording).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(beforeTurn).not.toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it('is busy through the recording and audio end until the saved reply is confirmed (D183, D341)', async () => {
    stubVoiceDevices();
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    expect(result.current.busy).toBe(false);
    await act(async () => { await result.current.start('thread_new'); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    expect(result.current.busy).toBe(true);
    // Released: no longer recording, but Cal has not answered yet — still the same thread's turn.
    act(() => result.current.stop());
    expect(result.current.recording).toBe(false);
    expect(result.current.busy).toBe(true);
    act(() => {
      ws.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: 'Why is he late?' }) });
      ws.onmessage?.({ data: JSON.stringify({ type: 'speakingStart' }) });
    });
    expect(result.current.busy).toBe(true);
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'speakingEnd' }) }));
    expect(result.current.busy).toBe(true);
    expect(onTurnDone).not.toHaveBeenCalled();
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'answered', replyId: 'saved-voice-answer' }) }));
    expect(onTurnDone).toHaveBeenCalledExactlyOnceWith('thread_new', 'saved-voice-answer');
    expect(result.current.busy).toBe(false);
  });

  it('does not refresh push-to-talk history after the member interrupted the reply', async () => {
    stubVoiceDevices();
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => result.current.bargeIn());
    expect(result.current.busy).toBe(false);
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'turnDone', outcome: 'answered', replyId: 'saved-voice-answer' }) }));
    expect(onTurnDone).not.toHaveBeenCalled();
  });

  it('starts in the thread it is given, and a turn that heard nothing or failed is over', async () => {
    stubVoiceDevices();
    const { result } = renderHook(() => useCalVoice('club', null));
    await act(async () => { await result.current.start('thread_new'); });
    // A thread only just created is used before a re-render could have passed it in.
    expect(FakeSocket.last!.url).toContain('conversationId=thread_new');
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    act(() => ws.onmessage?.({ data: JSON.stringify({ type: 'transcript', text: '  ' }) }));
    expect(result.current.busy).toBe(false);

    await act(async () => { await result.current.start('thread_new'); });
    const second = FakeSocket.last!;
    act(() => second.onopen?.());
    expect(result.current.busy).toBe(true);
    act(() => second.onmessage?.({ data: JSON.stringify({ type: 'error', message: 'nope' }) }));
    expect(result.current.busy).toBe(false);
  });
});

describe('Cal voice replies played clip by clip (D354)', () => {
  /** The device stand-ins, and the Blobs the hook asks object URLs for (`blob:1`, `blob:2`, ...), in order. */
  function stubClipDevices() {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class { state = 'recording'; start = vi.fn(); stop = vi.fn(); }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) }, configurable: true });
    // The recording now starts with the microphone, not with the socket's opening (F1), so a hands-free turn has a meter to watch: a quiet room.
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return `blob:${blobs.length}`; });
    const revoked: string[] = [];
    vi.spyOn(URL, 'revokeObjectURL').mockImplementation((url) => { revoked.push(url); });
    return { blobs, revoked };
  }

  const say = (ws: FakeSocket, message: Record<string, unknown>) => ws.onmessage?.({ data: JSON.stringify(message) });
  /** One whole clip: its markers around chunks of the given sizes. */
  const clip = (ws: FakeSocket, seq: number, ...chunkSizes: number[]) => {
    say(ws, { type: 'clipStart', seq });
    for (const size of chunkSizes) ws.onmessage?.({ data: new Uint8Array(size).buffer });
    say(ws, { type: 'clipEnd', seq });
  };

  it('asks the server to speak the reply clip by clip', async () => {
    stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    expect(JSON.parse(ws.send.mock.calls[0]![0] as string)).toEqual({ type: 'start', mimeType: 'audio/mp4', handsFree: false, streamSpeech: true });
  });

  it('plays each clip in order as soon as it is whole, the first before the server has finished, and is done after the last one ends', async () => {
    const { blobs, revoked } = stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
    // Half a clip is not played.
    act(() => {
      say(ws, { type: 'clipStart', seq: 0 });
      ws.onmessage?.({ data: new Uint8Array(1).buffer });
    });
    expect(blobs).toHaveLength(0);
    expect(result.current.replying).toBe(false);
    act(() => {
      ws.onmessage?.({ data: new Uint8Array(2).buffer });
      say(ws, { type: 'clipEnd', seq: 0 });
    });
    const player = FakeAudio.last!;
    expect(blobs.map((b) => [b.size, b.type])).toEqual([[3, 'audio/wav']]);
    expect(player.src).toBe('blob:1');
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(result.current.speaking).toBe(true); // speakingEnd has not come, and the first clip already plays.
    expect(result.current.replying).toBe(true);

    // The next clips arrive while the first plays: they wait their turn.
    act(() => {
      clip(ws, 1, 5);
      clip(ws, 2, 3, 4);
      say(ws, { type: 'speakingEnd' });
    });
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(player.src).toBe('blob:1');
    expect(result.current.speaking).toBe(false);
    expect(result.current.replying).toBe(true);

    act(() => player.onended?.());
    expect(player.src).toBe('blob:2');
    expect(player.play).toHaveBeenCalledTimes(2);
    expect(revoked).toEqual(['blob:1']);
    expect(result.current.replying).toBe(true);
    act(() => player.onended?.());
    expect(player.src).toBe('blob:3');
    expect(blobs.map((b) => b.size)).toEqual([3, 5, 7]);
    expect(result.current.replying).toBe(true);
    // Done only when the last clip has played to its end.
    act(() => player.onended?.());
    expect(result.current.replying).toBe(false);
    expect(revoked).toEqual(['blob:1', 'blob:2', 'blob:3']);
    expect(player.play).toHaveBeenCalledTimes(3);
  });

  it('is not finished while the server is still sending, even when every clip so far has played', async () => {
    stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart' });
      clip(ws, 0, 2);
    });
    const player = FakeAudio.last!;
    act(() => player.onended?.());
    expect(result.current.replying).toBe(true);
    act(() => clip(ws, 1, 4));
    expect(player.src).toBe('blob:2');
    expect(player.play).toHaveBeenCalledTimes(2);
    act(() => {
      say(ws, { type: 'speakingEnd' });
      player.onended?.();
    });
    expect(result.current.replying).toBe(false);
  });

  it('plays every clip at the narrator’s rate, pitch kept', async () => {
    stubClipDevices();
    const replyRate = vi.fn((v: { kind: string }) => (v.kind === 'narrator' ? 1.5 : 1));
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { replyRate }));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart', voice: { kind: 'narrator', narrator: 'Kris Reader', source: 'designed' } });
      clip(ws, 0, 1);
      clip(ws, 1, 1);
    });
    const player = FakeAudio.last! as FakeAudio & { playbackRate?: number; preservesPitch?: boolean };
    expect([player.playbackRate, player.preservesPitch]).toEqual([1.5, true]);
    player.playbackRate = 1;
    act(() => player.onended?.());
    expect(player.src).toBe('blob:2');
    expect([player.playbackRate, player.preservesPitch]).toEqual([1.5, true]);
  });

  it('drops the queue on barge-in and ignores clips that arrive after it, then plays the next reply from its first clip', async () => {
    stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart' });
      clip(ws, 0, 2);
      clip(ws, 1, 2);
    });
    const player = FakeAudio.last!;
    act(() => result.current.bargeIn());
    expect(player.pause).toHaveBeenCalled();
    expect(result.current.replying).toBe(false);
    expect(result.current.speaking).toBe(false);
    // The server's last messages for the cut reply, still in flight.
    act(() => {
      clip(ws, 2, 2);
      say(ws, { type: 'speakingEnd' });
    });
    expect(FakeAudio.last).toBe(player);
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(result.current.replying).toBe(false);

    act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
    act(() => {
      say(ws, { type: 'speakingStart' });
      clip(ws, 0, 6);
    });
    // The clips that were waiting when the listener spoke were never given a URL: the next reply's first clip is the second Blob.
    expect(FakeAudio.last!.src).toBe('blob:2');
    expect(FakeAudio.last!.play).toHaveBeenCalledTimes(1);
    expect(result.current.replying).toBe(true);
  });

  it('stops the player and detaches the socket and player handlers when the page is left', async () => {
    stubClipDevices();
    const { result, unmount } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart' });
      clip(ws, 0, 2);
      clip(ws, 1, 2);
    });
    const player = FakeAudio.last!;
    unmount();
    expect(player.pause).toHaveBeenCalled();
    expect(player.onended).toBeNull();
    expect(ws.onmessage).toBeNull();
  });

  it('follows the failure path once when a clip cannot play, and drops the clips after it', async () => {
    stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone: vi.fn() }));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart' });
      clip(ws, 0, 2);
      clip(ws, 1, 2);
    });
    const player = FakeAudio.last!;
    act(() => player.onerror?.());
    expect(result.current.replying).toBe(false);
    act(() => {
      clip(ws, 2, 2);
      say(ws, { type: 'speakingEnd' });
      say(ws, { type: 'turnDone', outcome: 'answered' });
    });
    expect(player.play).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe('Cal’s answer could not play. You can read it in this chat.');
    expect(ws.close).toHaveBeenCalledOnce();
  });

  it('keeps a hands-free session from listening again until the last clip has played', async () => {
    vi.useFakeTimers();
    try {
      stubClipDevices();
      const { result } = renderHook(() => useCalVoice('club', 'conversation'));
      await act(async () => { await result.current.start(undefined, 'hands-free'); });
      const ws = FakeSocket.last!;
      const getUserMedia = navigator.mediaDevices.getUserMedia as ReturnType<typeof vi.fn>;
      act(() => {
        say(ws, { type: 'speakingStart' });
        clip(ws, 0, 2);
        clip(ws, 1, 2);
        say(ws, { type: 'speakingEnd' });
        // The server is done long before the audio is: the turn is over while the reply still plays.
        say(ws, { type: 'turnDone', outcome: 'answered' });
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      const player = FakeAudio.last!;
      expect(player.play).toHaveBeenCalledTimes(1);
      expect(getUserMedia).toHaveBeenCalledTimes(1);
      act(() => player.onended?.());
      await act(async () => { await vi.advanceTimersByTimeAsync(2000); });
      expect(player.play).toHaveBeenCalledTimes(2);
      expect(result.current.replying).toBe(true);
      expect(ws.close).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays one file at speakingEnd when the server sends no clip markers, as an older one does', async () => {
    const { blobs } = stubClipDevices();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => {
      say(ws, { type: 'speakingStart', mimeType: 'audio/mpeg' });
      ws.onmessage?.({ data: new Uint8Array(3).buffer });
      ws.onmessage?.({ data: new Uint8Array(4).buffer });
    });
    expect(blobs).toHaveLength(0);
    expect(result.current.replying).toBe(false);
    act(() => say(ws, { type: 'speakingEnd' }));
    expect(blobs.map((b) => [b.size, b.type])).toEqual([[7, 'audio/mpeg']]);
    expect(FakeAudio.last!.play).toHaveBeenCalledTimes(1);
    expect(result.current.replying).toBe(true);
    act(() => FakeAudio.last!.onended?.());
    expect(result.current.replying).toBe(false);
  });
});

describe('Cal voice wait cue (D355)', () => {
  /** A recorder whose `stop` ends it at once, so `stop()` on the hook sends the turn's `end`. */
  function stubCueDevices() {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class {
      state = 'recording';
      mimeType = 'audio/webm';
      onstop: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn(() => this.onstop?.());
    }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) }, configurable: true });
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => { blobs.push(blob as Blob); return `blob:${blobs.length}`; });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    FakeAudio.last = null;
    return { blobs, revoke };
  }

  const say = (ws: FakeSocket, message: Record<string, unknown>) => ws.onmessage?.({ data: JSON.stringify(message) });
  const wholeClip = (ws: FakeSocket, seq: number) => act(() => {
    say(ws, { type: 'clipStart', seq });
    ws.onmessage?.({ data: new Uint8Array(3).buffer });
    say(ws, { type: 'clipEnd', seq });
  });

  /** One push-to-talk question, asked and ended: the listener's words are in, the server has not answered yet. */
  async function askAndEnd() {
    const hook = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await hook.result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    await act(async () => { hook.result.current.stop(); });
    expect(ws.send.mock.calls.map(([m]) => (typeof m === 'string' ? (JSON.parse(m) as { type: string }).type : 'audio'))).toContain('end');
    return { ...hook, ws };
  }
  /** The server has the words and the model's wait begins: what the cue's two seconds are counted from. */
  const heard = (ws: FakeSocket, text = 'Who is the narrator?') => act(() => say(ws, { type: 'transcript', text }));

  const cueAudio = () => FakeAudio.last;

  it('is not armed by the end of the question: speech to text can take as long as it takes', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      await askAndEnd();
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(cueAudio()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays a short local cue two seconds after the transcript arrived with no reply begun, and fades it out as the reply\'s first clip plays', async () => {
    vi.useFakeTimers();
    try {
      const { blobs, revoke } = stubCueDevices();
      const bookHeld = holdingBook();
      const { result, ws } = await askAndEnd();
      act(() => { vi.advanceTimersByTime(5_000); }); // Transcription is slow this time: it is not the model's wait.
      heard(ws);
      act(() => { vi.advanceTimersByTime(1_999); });
      expect(cueAudio()).toBeNull();
      act(() => { vi.advanceTimersByTime(1); });
      const cue = cueAudio()!;
      expect(cue.play).toHaveBeenCalledTimes(1);
      expect(cue.src).toBe('blob:1');
      expect(blobs.map((b) => [b.type, b.size > 1000])).toEqual([['audio/mpeg', true]]);
      // Cal has not begun to answer: the cue is not his reply, and the audiobook is held through it.
      expect(result.current.replying).toBe(false);
      expect(result.current.speaking).toBe(false);
      expect(bookHeld()).toBe(true);
      // The reply is on its way, not yet audible: the cue goes on until the first clip is whole and plays.
      act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
      expect(cue.pause).not.toHaveBeenCalled();
      expect(cue.volume).toBe(1);
      wholeClip(ws, 0);
      const reply = cueAudio()!;
      expect(reply).not.toBe(cue);
      expect(reply.play).toHaveBeenCalledTimes(1);
      expect(result.current.replying).toBe(true);
      // The cue is not cut dead: it fades over about 150 ms, then stops and lets go of its recording.
      expect(cue.pause).not.toHaveBeenCalled();
      expect(cue.volume).toBeLessThan(1);
      const levels: number[] = [];
      for (let ms = 0; ms < 150; ms += 25) {
        act(() => { vi.advanceTimersByTime(25); });
        levels.push(cue.volume);
        // The next clip's markers and the end of the turn arrive while it fades: none of them cuts it short.
        if (ms === 25) act(() => say(ws, { type: 'clipStart', seq: 1 }));
        if (ms === 50) act(() => say(ws, { type: 'speakingEnd' }));
        if (ms === 75) act(() => say(ws, { type: 'turnDone', outcome: 'answered' }));
        if (ms < 125) expect(cue.pause).not.toHaveBeenCalled();
      }
      expect(levels.slice(0, -1)).toEqual([...levels.slice(0, -1)].sort((a, b) => b - a));
      expect(cue.pause).toHaveBeenCalledTimes(1);
      expect(revoke).toHaveBeenCalledWith('blob:1');
      expect(cue.onended).toBeNull();
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(cue.pause).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays no cue when the first words arrive within two seconds of the transcript, and none after the reply began', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { ws } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(1_999); });
      act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(cueAudio()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a barge-in', (hook: { bargeIn(): void }) => hook.bargeIn()],
    ['an error', (_hook: unknown, ws: FakeSocket) => say(ws, { type: 'error', message: 'Cal had trouble with that.' })],
    ['a turn that heard nothing', (_hook: unknown, ws: FakeSocket) => { say(ws, { type: 'transcript', text: '  ' }); say(ws, { type: 'turnDone', outcome: 'silent' }); }],
    ['leaving the page', (_hook: unknown, _ws: FakeSocket, unmount: () => void) => unmount()],
  ] as const)('plays no cue after %s', async (_name, end) => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { result, ws, unmount } = await askAndEnd();
      if (_name !== 'a turn that heard nothing') heard(ws);
      act(() => { vi.advanceTimersByTime(1_000); });
      act(() => end(result.current, ws, unmount));
      act(() => { vi.advanceTimersByTime(10_000); });
      expect(cueAudio()).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it('lets a cue end on its own when no reply has come, and goes on holding the audiobook until the turn is over', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const bookHeld = holdingBook();
      const { result, ws } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(2_000); });
      const cue = cueAudio()!;
      act(() => cue.onended?.());
      expect(result.current.replying).toBe(false);
      expect(bookHeld()).toBe(true);
      expect(ws.close).not.toHaveBeenCalled();
      act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
      expect(bookHeld()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a barge-in', (hook: { bargeIn(): void }) => hook.bargeIn()],
    ['an error', (_hook: unknown, ws: FakeSocket) => say(ws, { type: 'error', message: 'Cal had trouble with that.' })],
    ['the turn ending', (_hook: unknown, ws: FakeSocket) => say(ws, { type: 'turnDone', outcome: 'aborted' })],
    ['leaving the page', (_hook: unknown, _ws: FakeSocket, unmount: () => void) => unmount()],
  ] as const)('stops a cue that is playing at once, without a fade, on %s', async (_name, end) => {
    vi.useFakeTimers();
    try {
      const { revoke } = stubCueDevices();
      const { result, ws, unmount } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(2_000); });
      const cue = cueAudio()!;
      expect(cue.play).toHaveBeenCalledTimes(1);
      act(() => end(result.current, ws, unmount));
      expect(cue.pause).toHaveBeenCalledTimes(1);
      expect(cue.volume).toBe(1);
      expect(revoke).toHaveBeenCalledWith('blob:1');
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops a cue that is still fading when the page is left', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { ws, unmount } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(2_000); });
      const cue = cueAudio()!;
      act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
      wholeClip(ws, 0);
      expect(cue.pause).not.toHaveBeenCalled();
      unmount();
      expect(cue.pause).toHaveBeenCalledTimes(1);
      act(() => { vi.advanceTimersByTime(1_000); });
      expect(cue.pause).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('cuts a player that cannot change its volume at once rather than letting it play over the reply', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { ws } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(2_000); });
      const cue = cueAudio()!;
      Object.defineProperty(cue, 'volume', { get: () => 1, set: () => { /* the player keeps its volume */ } });
      act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
      wholeClip(ws, 0);
      expect(cue.pause).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('arms the cue again from each transcript on a connection that carries more than one turn (hands-free)', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { ws } = await askAndEnd();
      heard(ws);
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(cueAudio()!.play).toHaveBeenCalledTimes(1);
      const first = cueAudio()!;
      act(() => say(ws, { type: 'turnDone', outcome: 'aborted' }));
      expect(first.pause).toHaveBeenCalledTimes(1);
      heard(ws, 'And the next one?');
      act(() => { vi.advanceTimersByTime(1_999); });
      expect(cueAudio()).toBe(first);
      act(() => { vi.advanceTimersByTime(1); });
      expect(cueAudio()).not.toBe(first);
      expect(cueAudio()!.play).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('plays on the next turn after a reply that was spoken clip by clip (hands-free)', async () => {
    vi.useFakeTimers();
    try {
      stubCueDevices();
      const { ws } = await askAndEnd();
      heard(ws);
      // The first reply arrives at once, as clips, and plays to its end.
      act(() => say(ws, { type: 'speakingStart', mimeType: 'audio/wav' }));
      wholeClip(ws, 0);
      const reply = cueAudio()!;
      act(() => say(ws, { type: 'speakingEnd' }));
      act(() => reply.onended?.());
      act(() => say(ws, { type: 'turnDone', outcome: 'ok' }));
      // The next question on the same connection waits as long as the first would have.
      heard(ws, 'And the next one?');
      act(() => { vi.advanceTimersByTime(2_000); });
      expect(cueAudio()).not.toBe(reply);
      expect(cueAudio()!.play).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('Cal voice holds the audiobook from the question until the reply (D355)', () => {
  /** What the audiobook player sees: every hold taken and released, and how often the last hold was released (a party then rejoins the shared clock and plays; a solo player stays paused, as `resumeAlone: false` says). */
  function stubPlayer() {
    const log: string[] = [];
    let open = 0;
    let rejoins = 0;
    let options: { resumeAlone?: boolean | (() => boolean) } | undefined;
    player.controller = {
      hold: (given) => {
        options = given;
        open += 1;
        log.push('hold');
        let released = false;
        return () => {
          if (released) return;
          released = true;
          open -= 1;
          log.push('release');
          if (open === 0) rejoins += 1;
        };
      },
    };
    return { log, rejoins: () => rejoins, options: () => options };
  }

  function stubDevices() {
    vi.stubGlobal('WebSocket', FakeSocket);
    vi.stubGlobal('Audio', FakeAudio);
    vi.stubGlobal('MediaRecorder', Object.assign(class {
      state = 'recording';
      mimeType = 'audio/webm';
      onstop: (() => void) | null = null;
      start = vi.fn();
      stop = vi.fn(() => this.onstop?.());
    }, { isTypeSupported: () => true }));
    Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue({ getTracks: () => [{ stop: vi.fn() }] }) }, configurable: true });
    vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
    vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
    FakeAudio.last = null;
  }
  const say = (ws: FakeSocket, message: Record<string, unknown>) => { act(() => { ws.onmessage?.({ data: JSON.stringify(message) }); }); };
  afterEach(() => { player.controller = null; });

  // One sequence serves both ways of listening, because both are decided by the player's last release. A listening party rejoins
  // the shared clock (and so plays) whenever its last hold lets go; a solo player is never resumed by Cal (`resumeAlone: false`).
  // So the hold is one, taken when the question begins and let go of only when the turn is over: a gap anywhere in between (the
  // question's end, the cue's start, the cue's own end, the reply's first clip) would let a party's book play and pause again.
  it('holds once, through the question, the wait, the cue and the whole reply, and lets go when the turn is over', async () => {
    vi.useFakeTimers();
    try {
      stubDevices();
      const audiobook = stubPlayer();
      const { result } = renderHook(() => useCalVoice('club', 'conversation'));
      await act(async () => { await result.current.start(); });
      const ws = FakeSocket.last!;
      act(() => ws.onopen?.());
      expect(audiobook.log).toEqual(['hold']);
      await act(async () => { result.current.stop(); });
      say(ws, { type: 'transcript', text: 'Who is the narrator?' });
      act(() => { vi.advanceTimersByTime(2_000); }); // The cue starts.
      const cue = FakeAudio.last!;
      act(() => cue.onended?.()); // And ends on its own before the reply begins.
      act(() => { vi.advanceTimersByTime(3_000); });
      say(ws, { type: 'speakingStart', mimeType: 'audio/wav' });
      act(() => {
        say(ws, { type: 'clipStart', seq: 0 });
        ws.onmessage?.({ data: new Uint8Array(3).buffer });
        say(ws, { type: 'clipEnd', seq: 0 });
      });
      say(ws, { type: 'speakingEnd' });
      say(ws, { type: 'turnDone', outcome: 'answered' });
      expect(audiobook.log).toEqual(['hold']);
      expect(audiobook.rejoins()).toBe(0);
      act(() => FakeAudio.last!.onended?.()); // The last clip ends: the reply is over.
      expect(audiobook.log).toEqual(['hold', 'release']);
      expect(audiobook.rejoins()).toBe(1); // a party plays again here, from the shared clock
      // A solo player is not resumed by Cal once a question was asked (D169): the hold says so when it ends, and would have said the
      // opposite if no question had been (F14).
      const resumeAlone = audiobook.options()?.resumeAlone;
      expect(typeof resumeAlone === 'function' && resumeAlone()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([
    ['a barge-in', (hook: { bargeIn(): void }) => hook.bargeIn()],
    ['an error', (_hook: unknown, ws: FakeSocket) => say(ws, { type: 'error', message: 'Cal had trouble with that.' })],
    ['a question that heard nothing', (_hook: unknown, ws: FakeSocket) => { say(ws, { type: 'transcript', text: '' }); say(ws, { type: 'turnDone', outcome: 'silent' }); }],
    ['the connection closing', (_hook: unknown, ws: FakeSocket) => { ws.onclose?.({ code: 1006 }); }],
  ] as const)('lets go of the hold once, and not before, when the wait ends in %s', async (_name, end) => {
    stubDevices();
    const audiobook = stubPlayer();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = FakeSocket.last!;
    act(() => ws.onopen?.());
    await act(async () => { result.current.stop(); });
    expect(audiobook.log).toEqual(['hold']);
    act(() => end(result.current, ws));
    expect(audiobook.log).toEqual(['hold', 'release']);
  });
});
