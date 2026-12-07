import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type * as VoiceRecorderModule from '../lib/voice-recorder';
import { useCalVoice } from './useCalVoice';

/**
 * Cal's push-to-talk and hands-free recordings are built by the shared recorder module (the one the notes recorder, the quick memo and
 * dictation use), and what goes over the socket is what that module says: the recorder's own type first, then the one asked for, then
 * `audio/webm`. The recorder module itself is wrapped, not replaced, so these tests fail if the hook builds a recorder any other way.
 */
const shared = vi.hoisted(() => ({ calls: [] as unknown[][] }));
vi.mock('../lib/voice-recorder', async (importOriginal) => {
  const actual = await importOriginal<typeof VoiceRecorderModule>();
  return {
    ...actual,
    openVoiceRecorder: (...args: Parameters<typeof actual.openVoiceRecorder>) => {
      shared.calls.push(args);
      return actual.openVoiceRecorder(...args);
    },
  };
});
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => null }));

class Socket {
  static last: Socket | null = null;
  static readonly OPEN = 1;
  readyState = 1;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number }) => void) | null = null;
  send = vi.fn();
  close = vi.fn();
  constructor(readonly url = '') { Socket.last = this; }
}

const recorders: Recorder[] = [];
let ownType = 'audio/webm';
let supported: string[] = [];
class Recorder {
  mimeType = ownType;
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor(readonly stream: MediaStream, readonly options?: { mimeType?: string }) { recorders.push(this); }
  static isTypeSupported(type: string) { return supported.includes(type); }
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => { this.state = 'inactive'; this.onstop?.(); });
}

const mic = { getTracks: () => [{ stop: vi.fn() }] } as unknown as MediaStream;

function rig(own: string, types: string[]) {
  ownType = own;
  supported = types;
  recorders.length = 0;
  shared.calls.length = 0;
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('MediaRecorder', Recorder);
  vi.stubGlobal('AudioContext', class {
    createMediaStreamSource = () => ({ connect() {} });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
  });
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn().mockResolvedValue(mic) }, configurable: true });
}

const startMessage = () => {
  const frames = Socket.last!.send.mock.calls.map(([data]) => data as unknown);
  const frame = frames.find((data) => typeof data === 'string' && (JSON.parse(data) as { type: string }).type === 'start');
  return JSON.parse(frame as string) as { type: string; mimeType: string; handsFree: boolean; streamSpeech: boolean };
};

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, 'mediaDevices'); });

describe('Cal voice recorder', () => {
  it('builds the push-to-talk recorder through the shared module, on the stream it was given, and starts it with a 250 ms slice', async () => {
    rig('audio/webm;codecs=opus', ['audio/webm;codecs=opus']);
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await act(async () => { await result.current.start(); });
    act(() => Socket.last!.onopen?.());
    expect(shared.calls).toEqual([[mic, 'recorder-first']]);
    expect(recorders).toHaveLength(1);
    expect(recorders[0]!.stream).toBe(mic);
    expect(recorders[0]!.options).toEqual({ mimeType: 'audio/webm;codecs=opus' });
    expect(recorders[0]!.start).toHaveBeenCalledWith(250);
    expect(startMessage()).toEqual({ type: 'start', mimeType: 'audio/webm;codecs=opus', handsFree: false, streamSpeech: true });
  });

  it('labels the question with the recorder\'s own type before the one it was asked for', async () => {
    // Asked for mp4 (first the browser says it records), but the recorder reports what it really makes.
    rig('audio/ogg', ['audio/mp4']);
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await act(async () => { await result.current.start(); });
    act(() => Socket.last!.onopen?.());
    expect(recorders[0]!.options).toEqual({ mimeType: 'audio/mp4' });
    expect(startMessage().mimeType).toBe('audio/ogg');
  });

  it('falls back to the type it asked for, then audio/webm, and builds a plain recorder when no type is supported', async () => {
    rig('', ['audio/mp4']);
    const first = renderHook(() => useCalVoice('club', 'thread'));
    await act(async () => { await first.result.current.start(); });
    act(() => Socket.last!.onopen?.());
    expect(startMessage().mimeType).toBe('audio/mp4');
    first.unmount();

    rig('', []);
    const second = renderHook(() => useCalVoice('club', 'thread'));
    await act(async () => { await second.result.current.start(); });
    act(() => Socket.last!.onopen?.());
    expect(recorders[0]!.options).toBeUndefined();
    expect(startMessage().mimeType).toBe('audio/webm');
  });

  it('records hands-free through the same module, with no slice, and says so in its start message', async () => {
    rig('audio/webm', ['audio/webm']);
    const { result } = renderHook(() => useCalVoice('club', 'thread'));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    act(() => Socket.last!.onopen?.());
    expect(shared.calls).toEqual([[mic, 'recorder-first']]);
    expect(recorders[0]!.start).toHaveBeenCalledWith(undefined);
    // Hands-free holds the question until the speaker is done, then sends the start with it.
    expect(Socket.last!.send.mock.calls.some(([data]) => typeof data === 'string' && data.includes('"start"'))).toBe(false);
    await act(async () => { result.current.stop(); });
    expect(startMessage()).toMatchObject({ type: 'start', mimeType: 'audio/webm', handsFree: true });
  });
});
