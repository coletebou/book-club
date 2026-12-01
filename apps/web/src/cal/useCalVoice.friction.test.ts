import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

/**
 * What a member meets when the voice connection or the microphone is slow, refused or gone (U2 audit F1 to F3, F14): the socket here
 * is one that opens when a test says so, which the always-open stand-in of the other voice tests cannot be.
 */
const player = vi.hoisted(() => ({ controller: null as { hold: (options?: { resumeAlone?: boolean | (() => boolean) }) => () => void } | null }));
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => player.controller }));

class SlowSocket {
  static last: SlowSocket | null = null;
  static all: SlowSocket[] = [];
  static readonly CONNECTING = 0;
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  sent: unknown[] = [];
  send = vi.fn((data: unknown) => {
    if (this.readyState !== 1) throw new Error('InvalidStateError: still connecting');
    this.sent.push(data);
  });
  close = vi.fn(() => { this.readyState = 3; });
  constructor(readonly url = '') { SlowSocket.last = this; SlowSocket.all.push(this); }
  open() { this.readyState = 1; this.onopen?.(); }
  shut(code: number, reason = '') { this.readyState = 3; this.onclose?.({ code, reason }); }
  say(message: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(message) }); }
}

class FakeAudio {
  /** How many players the hook has made, to tell whether anything was played, and the latest one. */
  static made = 0;
  static last: FakeAudio | null = null;
  src = '';
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  removeAttribute = vi.fn();
  constructor() { FakeAudio.made += 1; FakeAudio.last = this; }
}

const recorders: Recorder[] = [];
class Recorder {
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  constructor() { recorders.push(this); }
  static isTypeSupported() { return true; }
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => { this.state = 'inactive'; this.onstop?.(); });
  chunk(bytes: number) { this.ondataavailable?.({ data: new Blob([new Uint8Array(bytes)]) }); }
}

function stubDevices(getUserMedia: () => Promise<unknown>) {
  SlowSocket.last = null;
  SlowSocket.all = [];
  recorders.length = 0;
  vi.stubGlobal('WebSocket', SlowSocket);
  vi.stubGlobal('Audio', FakeAudio);
  vi.stubGlobal('MediaRecorder', Recorder);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn(getUserMedia) }, configurable: true });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
}

const track = () => ({ stop: vi.fn() });
const stream = (...tracks: ReturnType<typeof track>[]) => ({ getTracks: () => tracks }) as unknown as MediaStream;
const flush = () => act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });

afterEach(() => { vi.useRealTimers(); Reflect.deleteProperty(document, 'hidden'); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, 'mediaDevices'); player.controller = null; });

describe('Cal voice connecting (F1)', () => {
  it('opens the socket while the microphone is being asked for, and says it is connecting until the recording begins', async () => {
    let grant!: (value: MediaStream) => void;
    stubDevices(() => new Promise((resolve) => { grant = resolve; }));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    let starting!: Promise<void>;
    act(() => { starting = result.current.start(); });
    await flush();
    expect(SlowSocket.last).not.toBeNull();
    expect(result.current.connecting).toBe(true);
    expect(result.current.recording).toBe(false);
    await act(async () => { grant(stream(track())); await starting; });
    expect(result.current.connecting).toBe(false);
    expect(result.current.recording).toBe(true);
  });

  it('records from the moment the microphone is there, and sends the start and what was said, in order, when the socket opens', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    expect(result.current.recording).toBe(true);
    expect(recorders[0]!.start).toHaveBeenCalled();
    act(() => { recorders[0]!.chunk(100); recorders[0]!.chunk(50); });
    expect(ws.sent).toEqual([]);
    act(() => ws.open());
    expect(ws.sent).toHaveLength(3);
    expect(JSON.parse(ws.sent[0] as string)).toMatchObject({ type: 'start', streamSpeech: true });
    expect((ws.sent[1] as Blob).size).toBe(100);
    expect((ws.sent[2] as Blob).size).toBe(50);
    // Once open, what is said goes straight on.
    act(() => recorders[0]!.chunk(10));
    expect(ws.sent).toHaveLength(4);
  });

  it('gives up on a socket that has not opened after eight seconds: says so, lets the microphone go and closes it', async () => {
    vi.useFakeTimers();
    const mic = track();
    stubDevices(() => Promise.resolve(stream(mic)));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => { vi.advanceTimersByTime(7_900); });
    expect(result.current.error).toBeNull();
    expect(result.current.recording).toBe(true);
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.error).toBe('Could not reach Cal. Check your connection and try again.');
    expect(result.current.recording).toBe(false);
    expect(result.current.busy).toBe(false);
    expect(mic.stop).toHaveBeenCalled();
    expect(ws.close).toHaveBeenCalled();
  });

  it('does not time out a socket that opened, however long the member talks', async () => {
    vi.useFakeTimers();
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    act(() => { vi.advanceTimersByTime(7_000); SlowSocket.last!.open(); vi.advanceTimersByTime(60_000); });
    expect(result.current.error).toBeNull();
    expect(result.current.recording).toBe(true);
  });

  it('gives up on the socket while the microphone prompt is still open, and releases the stream that arrives late', async () => {
    vi.useFakeTimers();
    let grant!: (value: MediaStream) => void;
    stubDevices(() => new Promise((resolve) => { grant = resolve; }));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    let starting!: Promise<void>;
    act(() => { starting = result.current.start(); });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    act(() => { vi.advanceTimersByTime(8_100); });
    expect(result.current.error).toBe('Could not reach Cal. Check your connection and try again.');
    expect(result.current.connecting).toBe(false);
    const late = track();
    await act(async () => { grant(stream(late)); await starting; });
    expect(late.stop).toHaveBeenCalled();
    expect(result.current.recording).toBe(false);
  });

  it('closes the socket it opened early when the microphone is refused', async () => {
    stubDevices(() => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    expect(SlowSocket.last!.close).toHaveBeenCalled();
    expect(result.current.connecting).toBe(false);
    expect(result.current.busy).toBe(false);
  });
});

describe('Cal voice microphone refusals (F3)', () => {
  const refused = (name: string) => Object.assign(new Error(name), { name });
  const attempt = async (error: unknown) => {
    stubDevices(() => Promise.reject(error instanceof Error ? error : new Error(String(error))));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    return result.current;
  };

  it.each(['NotAllowedError', 'PermissionDeniedError', 'SecurityError'])('says how to allow the microphone, or to type instead, when the browser refuses it (%s)', async (name) => {
    const { error } = await attempt(refused(name));
    expect(error).toMatch(/microphone access is blocked/i);
    expect(error).toMatch(/allow the microphone for this site in your browser/i);
    expect(error).toMatch(/type your question/i);
  });

  it('says there is no microphone, or that another app has it, from the error name', async () => {
    expect((await attempt(refused('NotFoundError'))).error).toMatch(/no microphone was found/i);
    expect((await attempt(refused('NotReadableError'))).error).toMatch(/in use by another app/i);
  });

  it('keeps the plain sentence for an error that says nothing of why', async () => {
    expect((await attempt(new Error('denied'))).error).toBe('Could not use the microphone.');
  });

  it('uses the same words when the microphone is refused again after a hands-free reply', async () => {
    vi.useFakeTimers();
    let calls = 0;
    stubDevices(() => (++calls === 1 ? Promise.resolve({ getTracks: () => [{ stop: vi.fn(), readyState: 'ended', muted: false }] }) : Promise.reject(refused('NotAllowedError'))));
    let level = 0;
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone: vi.fn() }));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    // A quiet room, then a voice, then quiet again: the question ends and is sent.
    act(() => { vi.advanceTimersByTime(400); });
    level = 0.1;
    act(() => { vi.advanceTimersByTime(300); });
    level = 0;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    expect(ws.sent.map((data) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'))).toContain('end');
    act(() => {
      ws.say({ type: 'transcript', text: 'hello' });
      ws.say({ type: 'turnDone', outcome: 'answered' });
    });
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(calls).toBe(2);
    expect(result.current.error).toMatch(/microphone access is blocked/i);
  });
});

describe('Cal voice socket closing (F2)', () => {
  const afterClose = async (code: number, reason = '', beforeClose?: (ws: SlowSocket) => void) => {
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); });
    beforeClose?.(ws);
    act(() => ws.shut(code, reason));
    return result.current;
  };

  it('says the connection dropped when the socket closes while the answer is awaited', async () => {
    const state = await afterClose(1011);
    expect(state.error).toBe('Cal’s connection dropped. Try again.');
    expect(state.busy).toBe(false);
  });

  it('says the chat is gone when the server closes with 4004 for a conversation that is not there', async () => {
    expect((await afterClose(4004, 'conversation not found')).error).toBe('This chat is gone. Start a new chat.');
  });

  it.each(['voice is not configured on this server', 'cal is not set up on this server'])('says voice is not set up, and to type, on 4004 "%s"', async (reason) => {
    expect((await afterClose(4004, reason)).error).toBe('Voice isn’t set up on this server right now. Type your question.');
  });

  it('says the connection dropped for 4000 as well', async () => {
    expect((await afterClose(4000, 'clubId and conversationId are required')).error).toBe('Cal’s connection dropped. Try again.');
  });

  it('says nothing when a socket that had finished its turn is closed (the server letting go of an idle one)', async () => {
    const state = await afterClose(1000, '', (ws) => { act(() => ws.say({ type: 'turnDone', outcome: 'answered' })); });
    expect(state.error).toBeNull();
  });

  it('says the connection dropped when it closes while recording', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    act(() => { SlowSocket.last!.open(); SlowSocket.last!.shut(1006); });
    expect(result.current.error).toBe('Cal’s connection dropped. Try again.');
    expect(result.current.recording).toBe(false);
  });
});

describe('Cal voice speech failure after the answer was saved (F4)', () => {
  async function failedSpeech(message: Record<string, unknown>) {
    stubDevices(() => Promise.resolve(stream(track())));
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say(message); });
    return { result, onTurnDone };
  }

  it('brings the saved answer into the chat before saying where it is', async () => {
    const order: string[] = [];
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone: () => order.push('refresh') }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say({ type: 'error', message: 'Read it there.', replyId: 'm_7' }); });
    order.push(`message:${result.current.error}`);
    expect(order).toEqual(['refresh', 'message:Read it there.']);
  });

  it('waits for the refresh before saying where the answer is, when the chat says how long it takes', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    let refreshed!: () => void;
    const onTurnDone = vi.fn(() => new Promise<void>((resolve) => { refreshed = resolve; }));
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say({ type: 'error', message: 'Read it there.', replyId: 'm_7' }); });
    expect(onTurnDone).toHaveBeenCalledWith('conversation', 'm_7');
    expect(result.current.error).toBeNull();
    await act(async () => { refreshed(); await Promise.resolve(); });
    expect(result.current.error).toBe('Read it there.');
  });

  it('says it anyway if the refresh takes too long', async () => {
    vi.useFakeTimers();
    stubDevices(() => Promise.resolve(stream(track())));
    const onTurnDone = vi.fn(() => new Promise<void>(() => undefined));
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say({ type: 'error', message: 'Read it there.', replyId: 'm_7' }); });
    expect(result.current.error).toBeNull();
    await act(async () => { vi.advanceTimersByTime(3_100); });
    expect(result.current.error).toBe('Read it there.');
  });

  it('names the thread and the reply to refresh', async () => {
    const { onTurnDone } = await failedSpeech({ type: 'error', message: 'Read it there.', replyId: 'm_7' });
    expect(onTurnDone).toHaveBeenCalledWith('conversation', 'm_7');
  });

  it('refreshes nothing for an error that saved no answer', async () => {
    const { onTurnDone, result } = await failedSpeech({ type: 'error', message: 'Cal had trouble with that.' });
    expect(onTurnDone).not.toHaveBeenCalled();
    expect(result.current.error).toBe('Cal had trouble with that.');
  });
});

describe('Cal voice and the audiobook when no question is asked (F14)', () => {
  /** What the player sees: whether it is held, and the `resumeAlone` the hold asked with. */
  function audiobook() {
    const seen = { open: 0, taken: 0, resumeAlone: undefined as boolean | (() => boolean) | undefined };
    player.controller = {
      hold: (options) => {
        seen.open += 1;
        seen.taken += 1;
        seen.resumeAlone = options?.resumeAlone;
        let released = false;
        return () => { if (!released) { released = true; seen.open -= 1; } };
      },
    };
    return seen;
  }
  /** Would the player bring the book back now, as it asks the hold when the last one ends. */
  const resumes = (seen: ReturnType<typeof audiobook>) => (typeof seen.resumeAlone === 'function' ? seen.resumeAlone() : seen.resumeAlone !== false);

  it('does not hold the book while the microphone and connection are still being set up', async () => {
    let grant!: (value: MediaStream) => void;
    stubDevices(() => new Promise((resolve) => { grant = resolve; }));
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    const book = audiobook();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    let starting!: Promise<void>;
    act(() => { starting = result.current.start(undefined, 'hands-free'); });
    await flush();
    expect(result.current.handsFree).toBe(true);
    expect(result.current.connecting).toBe(true);
    expect(book.taken).toBe(0);
    await act(async () => { grant(stream(track())); await starting; });
    expect(book.open).toBe(1);
  });

  it('never holds the book for a turn whose microphone was refused', async () => {
    stubDevices(() => Promise.reject(Object.assign(new Error('denied'), { name: 'NotAllowedError' })));
    const book = audiobook();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    expect(result.current.error).toMatch(/blocked/);
    expect(book.taken).toBe(0);
    expect(book.open).toBe(0);
  });

  it('would bring the book back when the turn ended before a question was heard, and not after one was', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const book = audiobook();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    expect(book.open).toBe(1);
    // Nothing asked yet (an idle timeout, a closed connection): the book may come back.
    expect(resumes(book)).toBe(true);
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    // The words reached the server: from here Cal's answer is why the book is paused, and it stays paused (D169).
    act(() => ws.say({ type: 'transcript', text: 'Who is the narrator?' }));
    expect(resumes(book)).toBe(false);
  });

  it('counts a recording the server could not understand as no question', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const book = audiobook();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: '' }); ws.say({ type: 'turnDone', outcome: 'silent' }); });
    expect(resumes(book)).toBe(true);
  });

  it('asks again for each turn: a new press starts with no question asked', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const book = audiobook();
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    act(() => { SlowSocket.last!.open(); result.current.stop(); SlowSocket.last!.say({ type: 'transcript', text: 'one' }); });
    expect(resumes(book)).toBe(false);
    act(() => { SlowSocket.last!.shut(1000); });
    await act(async () => { await result.current.start(); });
    expect(resumes(book)).toBe(true);
  });
});

describe('Cal voice reply cut for speech (F11)', () => {
  it('tells the panel where the voice stopped, with the reply it belongs to', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_9', spokenCut: 'characters', spokenEnd: 120 }); });
    expect(onTurnDone).toHaveBeenCalledWith('conversation', 'm_9', { spokenEnd: 120 });
  });

  it('passes nothing extra for a reply that was read whole, or cut for want of room', async () => {
    stubDevices(() => Promise.resolve(stream(track())));
    const onTurnDone = vi.fn();
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone }));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_9' }); });
    expect(onTurnDone).toHaveBeenCalledWith('conversation', 'm_9');
  });
});

describe('Cal voice still thinking (F10)', () => {
  /** A push-to-talk question that has been heard: the wait for the reply begins at the transcript. */
  async function heardQuestion() {
    vi.useFakeTimers();
    stubDevices(() => Promise.resolve(stream(track())));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => ws.say({ type: 'transcript', text: 'a hard question' }));
    return { result, ws };
  }

  it('says so after six seconds with no reply, and keeps saying it for as long as the wait lasts', async () => {
    const { result } = await heardQuestion();
    expect(result.current.waiting).toBe(true);
    act(() => { vi.advanceTimersByTime(5_900); });
    expect(result.current.stillThinking).toBe(false);
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.stillThinking).toBe(true);
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(result.current.stillThinking).toBe(true);
  });

  it('plays nothing more: the one cue is the only sound of the wait', async () => {
    FakeAudio.made = 0;
    const { result } = await heardQuestion();
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(result.current.stillThinking).toBe(true);
    // The cue of D355 played once, two seconds in; nothing played for being still thought about.
    expect(FakeAudio.made).toBe(1);
  });

  it.each([
    ['the reply begins', (ws: SlowSocket) => ws.say({ type: 'speakingStart' })],
    ['text arrives', (ws: SlowSocket) => ws.say({ type: 'textDelta', text: 'Well, ' })],
    ['an error comes', (ws: SlowSocket) => ws.say({ type: 'error', message: 'Cal had trouble with that.' })],
    ['the connection closes', (ws: SlowSocket) => ws.shut(1011)],
  ] as const)('stops saying it when %s', async (_name, event) => {
    const { result, ws } = await heardQuestion();
    act(() => { vi.advanceTimersByTime(7_000); });
    expect(result.current.stillThinking).toBe(true);
    act(() => event(ws));
    expect(result.current.stillThinking).toBe(false);
    // And a count that was running does not say it afterwards.
    act(() => { vi.advanceTimersByTime(30_000); });
    expect(result.current.stillThinking).toBe(false);
  });

  it('does not say it for a reply that came within six seconds, or after a barge-in', async () => {
    const { result, ws } = await heardQuestion();
    act(() => { vi.advanceTimersByTime(3_000); ws.say({ type: 'speakingStart' }); vi.advanceTimersByTime(10_000); });
    expect(result.current.stillThinking).toBe(false);
    act(() => { ws.say({ type: 'turnDone', outcome: 'answered' }); });
    const second = await heardQuestion();
    act(() => { vi.advanceTimersByTime(3_000); second.result.current.bargeIn(); vi.advanceTimersByTime(10_000); });
    expect(second.result.current.stillThinking).toBe(false);
  });
});

describe('Cal voice when the page is hidden mid-reply (F13)', () => {
  const hide = () => act(() => {
    Object.defineProperty(document, 'hidden', { value: true, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  const show = () => act(() => {
    Object.defineProperty(document, 'hidden', { value: false, configurable: true });
    document.dispatchEvent(new Event('visibilitychange'));
  });
  /** One whole clip of Cal's reply, and the end of the speech. */
  const reply = (ws: SlowSocket, finish = true) => act(() => {
    ws.say({ type: 'speakingStart' });
    ws.say({ type: 'clipStart', seq: 0 });
    ws.onmessage?.({ data: new Uint8Array(4).buffer });
    ws.say({ type: 'clipEnd', seq: 0 });
    if (finish) ws.say({ type: 'speakingEnd' });
  });

  /** A push-to-talk question that the server has the words of, with the reply still to come. */
  async function waitingForReply() {
    const mic = track();
    stubDevices(() => Promise.resolve(stream(mic)));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => ws.say({ type: 'transcript', text: 'a long question' }));
    return { result, ws, mic };
  }

  it('lets the reply that is on its way arrive and play, with the microphone let go', async () => {
    const { result, ws, mic } = await waitingForReply();
    hide();
    expect(mic.stop).toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();
    expect(result.current.busy).toBe(true);
    reply(ws, false);
    expect(result.current.replying).toBe(true);
    expect(FakeAudio.last!.play).toHaveBeenCalled();
    expect(FakeAudio.last!.pause).not.toHaveBeenCalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }); });
    act(() => FakeAudio.last!.onended?.());
    expect(result.current.replying).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.busy).toBe(false);
  });

  it('sends a question that was already spoken when the socket opens after the page was hidden, and the reply still arrives', async () => {
    const mic = track();
    stubDevices(() => Promise.resolve(stream(mic)));
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(); });
    const ws = SlowSocket.last!;
    act(() => { recorders[0]!.chunk(100); });
    await act(async () => { result.current.stop(); });
    // The member locks the phone before the slow socket has opened: the microphone goes, the question stays.
    hide();
    expect(mic.stop).toHaveBeenCalled();
    expect(ws.sent).toEqual([]);
    act(() => ws.open());
    expect(ws.sent.map((data) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'))).toEqual(['start', 'audio', 'end']);
    act(() => { ws.say({ type: 'transcript', text: 'a question' }); });
    reply(ws, false);
    expect(result.current.replying).toBe(true);
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }); });
    act(() => FakeAudio.last!.onended?.());
    expect(result.current.error).toBeNull();
    expect(result.current.busy).toBe(false);
  });

  it('lets a reply that is already playing play on', async () => {
    const { result, ws } = await waitingForReply();
    reply(ws, false);
    const player = FakeAudio.last!;
    hide();
    expect(player.pause).not.toHaveBeenCalled();
    act(() => { ws.say({ type: 'speakingEnd' }); player.onended?.(); });
    expect(result.current.replying).toBe(false);
    expect(ws.close).not.toHaveBeenCalled();
  });

  it('is unchanged when the page comes back before the reply ends', async () => {
    const { result, ws } = await waitingForReply();
    hide();
    show();
    reply(ws);
    expect(result.current.replying).toBe(true);
    expect(result.current.error).toBeNull();
  });

  it('still lets everything go when the page is hidden while recording, and when it is left for good', async () => {
    const recording = track();
    stubDevices(() => Promise.resolve(stream(recording)));
    const first = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await first.result.current.start(); });
    expect(first.result.current.recording).toBe(true);
    hide();
    expect(first.result.current.recording).toBe(false);
    expect(first.result.current.busy).toBe(false);
    expect(recording.stop).toHaveBeenCalled();
    expect(SlowSocket.last!.close).toHaveBeenCalled();
    first.unmount();
    show();

    const { result, ws } = await waitingForReply();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(result.current.busy).toBe(false);
    expect(ws.close).toHaveBeenCalled();
  });

  it('ends a hands-free conversation after a reply that finished in the background, and says why, without asking for the microphone', async () => {
    vi.useFakeTimers();
    const mic = { stop: vi.fn(), readyState: 'live', muted: false };
    const getUserMedia = vi.fn().mockResolvedValue({ getTracks: () => [mic] });
    stubDevices(getUserMedia);
    let level = 0;
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, { onTurnDone: vi.fn() }));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    const ws = SlowSocket.last!;
    act(() => ws.open());
    act(() => { vi.advanceTimersByTime(400); });
    level = 0.1;
    act(() => { vi.advanceTimersByTime(300); });
    level = 0;
    await act(async () => { await vi.advanceTimersByTimeAsync(1_200); });
    act(() => ws.say({ type: 'transcript', text: 'hello' }));
    hide();
    expect(mic.stop).toHaveBeenCalled();
    expect(ws.close).not.toHaveBeenCalled();
    reply(ws);
    act(() => { ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_2' }); });
    expect(result.current.replying).toBe(true);
    act(() => FakeAudio.last!.onended?.());
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(getUserMedia).toHaveBeenCalledTimes(1);
    expect(result.current.error).toBe('Cal stopped listening because you left the app.');
    expect(result.current.handsFree).toBe(false);
    expect(ws.close).toHaveBeenCalled();
  });
});

describe('Cal voice first listen (F15)', () => {
  async function silentRoom() {
    vi.useFakeTimers();
    stubDevices(() => Promise.resolve(stream(track())));
    vi.stubGlobal('AudioContext', class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(0) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    });
    const { result } = renderHook(() => useCalVoice('club', 'conversation'));
    await act(async () => { await result.current.start(undefined, 'hands-free'); });
    act(() => SlowSocket.last!.open());
    return result;
  }

  it('waits 30 seconds for the first words of a conversation, not 12: someone who opened it to get ready is not cut off', async () => {
    const result = await silentRoom();
    await act(async () => { await vi.advanceTimersByTimeAsync(12_500); });
    expect(result.current.error).toBeNull();
    expect(result.current.recording).toBe(true);
    await act(async () => { await vi.advanceTimersByTimeAsync(17_000); });
    expect(result.current.error).toBeNull();
    await act(async () => { await vi.advanceTimersByTimeAsync(1_000); });
    expect(result.current.error).toBe('Cal did not hear a question.');
    expect(result.current.recording).toBe(false);
  });
});
