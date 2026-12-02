import { act, renderHook } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useCalVoice } from './useCalVoice';

/**
 * Cal's words while his voice reads them (U2 audit F9, D364), and what an error does to the clip that is being said (F5): the socket
 * here is one a test opens and speaks on, with a player whose clips end when the test says so.
 */
const player = vi.hoisted(() => ({ controller: null as { hold: (options?: { resumeAlone?: boolean | (() => boolean) }) => () => void } | null }));
vi.mock('../player/AudioProvider', () => ({ useAudioMaybe: () => player.controller }));

class Socket {
  static last: Socket | null = null;
  static readonly OPEN = 1;
  readyState = 0;
  binaryType = '';
  onopen: (() => void) | null = null;
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onerror: (() => void) | null = null;
  onclose: ((event: { code: number; reason: string }) => void) | null = null;
  send = vi.fn();
  close = vi.fn(() => { this.readyState = 3; });
  constructor(readonly url = '') { Socket.last = this; }
  open() { this.readyState = 1; this.onopen?.(); }
  say(message: Record<string, unknown>) { this.onmessage?.({ data: JSON.stringify(message) }); }
  audio() { this.onmessage?.({ data: new Uint8Array(4).buffer }); }
}

class Player {
  static last: Player | null = null;
  src = '';
  volume = 1;
  onended: (() => void) | null = null;
  onerror: (() => void) | null = null;
  play = vi.fn().mockResolvedValue(undefined);
  pause = vi.fn();
  removeAttribute = vi.fn();
  constructor() { Player.last = this; }
}

class Recorder {
  mimeType = 'audio/webm';
  state = 'inactive';
  ondataavailable: ((event: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  onerror: (() => void) | null = null;
  static isTypeSupported() { return true; }
  start = vi.fn(() => { this.state = 'recording'; });
  stop = vi.fn(() => { this.state = 'inactive'; this.onstop?.(); });
}

afterEach(() => { vi.useRealTimers(); vi.unstubAllGlobals(); vi.restoreAllMocks(); Reflect.deleteProperty(navigator, 'mediaDevices'); player.controller = null; });

/** A push-to-talk question the server has the words of, with the reply still to come. */
async function question(options: { onTurnDone?: () => unknown } = {}) {
  Socket.last = null;
  vi.stubGlobal('WebSocket', Socket);
  vi.stubGlobal('Audio', Player);
  vi.stubGlobal('MediaRecorder', Recorder);
  Object.defineProperty(navigator, 'mediaDevices', { value: { getUserMedia: vi.fn(() => Promise.resolve({ getTracks: () => [{ stop: vi.fn() }] })) }, configurable: true });
  vi.spyOn(URL, 'createObjectURL').mockReturnValue('blob:x');
  vi.spyOn(URL, 'revokeObjectURL').mockReturnValue(undefined);
  const { result } = renderHook(() => useCalVoice('club', 'conversation', undefined, options));
  await act(async () => { await result.current.start(); });
  const ws = Socket.last!;
  act(() => ws.open());
  act(() => { result.current.stop(); });
  act(() => ws.say({ type: 'transcript', text: 'who is late?' }));
  act(() => ws.say({ type: 'speakingStart', mimeType: 'audio/wav' }));
  return { result, ws };
}

/** One whole clip of the reply, as the server sends it. */
const clip = (ws: Socket, seq: number, text?: string) => act(() => {
  ws.say({ type: 'clipStart', seq, ...(text === undefined ? {} : { text }) });
  ws.audio();
  ws.say({ type: 'clipEnd', seq });
});

describe('Cal’s words while his voice reads them (F9)', () => {
  it('shows a sentence as its clip begins to play, not when it arrives, and adds the next one when that clip’s turn comes', async () => {
    const { result, ws } = await question();
    expect(result.current.words).toBeNull();
    clip(ws, 0, 'He is late.');
    expect(result.current.words?.sentences).toEqual(['He is late.']);
    // The second clip is whole and waits behind the first, which is still being said: its words wait too.
    clip(ws, 1, 'He is very late.');
    clip(ws, 2, 'Nobody knows why.');
    expect(result.current.words?.sentences).toEqual(['He is late.']);
    act(() => Player.last!.onended?.());
    expect(result.current.words?.sentences).toEqual(['He is late.', 'He is very late.']);
    act(() => Player.last!.onended?.());
    expect(result.current.words?.sentences).toEqual(['He is late.', 'He is very late.', 'Nobody knows why.']);
  });

  it('shows nothing for a clip that came with no text, and nothing from the text deltas', async () => {
    const { result, ws } = await question();
    act(() => ws.say({ type: 'textDelta', text: 'Written, not yet said.' }));
    expect(result.current.words).toBeNull();
    clip(ws, 0);
    expect(result.current.words).toBeNull();
    expect(result.current.replying).toBe(true);
  });

  it('keeps the saved answer’s id with the words, also when the server has said it before the first clip played', async () => {
    const { result, ws } = await question();
    act(() => ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }));
    expect(result.current.words).toBeNull();
    clip(ws, 0, 'He is late.');
    expect(result.current.words).toEqual({ sentences: ['He is late.'], replyId: 'm_1' });
  });

  it('says the answer’s id when it comes after the words, and tells the chat to fetch it', async () => {
    const onTurnDone = vi.fn();
    const { result, ws } = await question({ onTurnDone });
    clip(ws, 0, 'He is late.');
    expect(result.current.words?.replyId).toBeNull();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }); });
    expect(result.current.words).toEqual({ sentences: ['He is late.'], replyId: 'm_1' });
    expect(onTurnDone).toHaveBeenCalledWith('conversation', 'm_1');
  });

  it('lets go of the words when the listener talks over Cal, and when the next press begins', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    act(() => result.current.bargeIn());
    expect(result.current.words).toBeNull();
    act(() => ws.say({ type: 'turnDone', outcome: 'aborted' }));
    expect(result.current.words).toBeNull();
    await act(async () => { await result.current.start(); });
    act(() => Socket.last!.open());
    act(() => Socket.last!.say({ type: 'speakingStart' }));
    clip(Socket.last!, 0, 'A new answer.');
    expect(result.current.words?.sentences).toEqual(['A new answer.']);
  });

  it('starts a new answer’s words over in a conversation that goes on, keeping the last one’s until it begins', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'First answer.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }); });
    act(() => Player.last!.onended?.());
    expect(result.current.words?.sentences).toEqual(['First answer.']);
    act(() => ws.say({ type: 'speakingStart', mimeType: 'audio/wav' }));
    expect(result.current.words).toBeNull();
    clip(ws, 0, 'Second answer.');
    expect(result.current.words).toEqual({ sentences: ['Second answer.'], replyId: null });
  });
});

describe('an error while Cal is saying a sentence (F5)', () => {
  const failure = { type: 'error', message: 'Cal’s answer is saved in this conversation. Read it there.', replyId: 'm_7' };

  it('lets the clip being said, and the whole ones waiting, finish, and then says the error', async () => {
    const { result, ws } = await question({ onTurnDone: () => undefined });
    clip(ws, 0, 'He is late.');
    clip(ws, 1, 'He is very late.');
    const said = Player.last!;
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    // Cut off mid-word was the old behaviour: the player is not paused, and nothing is said yet.
    expect(said.pause).not.toHaveBeenCalled();
    expect(result.current.error).toBeNull();
    expect(result.current.replying).toBe(true);
    act(() => said.onended?.());
    expect(said.pause).not.toHaveBeenCalled();
    expect(result.current.words?.sentences).toEqual(['He is late.', 'He is very late.']);
    expect(result.current.error).toBeNull();
    act(() => said.onended?.());
    expect(result.current.error).toBe(failure.message);
    expect(result.current.replying).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it('says an error that saved no answer after the clip too, and one with nothing playing at once', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'error', message: 'Cal had trouble with that. Try again.' }); });
    expect(result.current.error).toBeNull();
    act(() => Player.last!.onended?.());
    expect(result.current.error).toBe('Cal had trouble with that. Try again.');
    const quiet = await question();
    act(() => quiet.ws.say({ type: 'error', message: 'You have asked Cal a lot in the last minute.' }));
    expect(quiet.result.current.error).toBe('You have asked Cal a lot in the last minute.');
  });

  it('waits for the saved answer to be fetched and for the clip, whichever is last', async () => {
    let fetched!: () => void;
    const { result, ws } = await question({ onTurnDone: () => new Promise<void>((resolve) => { fetched = resolve; }) });
    clip(ws, 0, 'He is late.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    await act(async () => { fetched(); await Promise.resolve(); });
    expect(result.current.error).toBeNull();
    act(() => Player.last!.onended?.());
    expect(result.current.error).toBe(failure.message);
  });

  it('says the error at once when the listener has stopped Cal', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    act(() => result.current.bargeIn());
    act(() => ws.say(failure));
    expect(result.current.error).toBe(failure.message);
  });

  it('says the error when the clip cannot play to its end', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say({ type: 'error', message: 'Cal had trouble with that. Try again.' }); });
    act(() => Player.last!.onerror?.());
    expect(result.current.error).toBe('Cal had trouble with that. Try again.');
  });
});
