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
  onpause: (() => void) | null = null;
  onplay: (() => void) | null = null;
  onplaying: (() => void) | null = null;
  onloadedmetadata: (() => void) | null = null;
  /** As a browser's: not ended, and a length that is not known until it has loaded (a test sets one). */
  ended = false;
  duration = Number.NaN;
  currentTime = 0;
  playbackRate = 1;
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

describe('an error that waits for a clip that never ends (F5)', () => {
  const failure = { type: 'error', message: 'Cal had trouble with that. Try again.' };
  const stalled = async (options: { onTurnDone?: () => unknown } = {}) => {
    vi.useFakeTimers();
    const turn = await question(options);
    clip(turn.ws, 0, 'He is late.');
    clip(turn.ws, 1, 'He is very late.');
    return turn;
  };

  it('says the error after a bound when the player is paused by the system and nothing ends', async () => {
    const { result, ws } = await stalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(29_000); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(result.current.error).toBe(failure.message);
    expect(result.current.replying).toBe(false);
    expect(result.current.busy).toBe(false);
  });

  it('bounds a clip of a known length by what is left of it, at the speed it plays, and a margin', async () => {
    const { result, ws } = await stalled();
    const el = Player.last!;
    el.duration = 6;
    el.currentTime = 2;
    el.playbackRate = 2;
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    // Four seconds of the clip left, said at double speed: two seconds, and five more.
    act(() => { vi.advanceTimersByTime(6_900); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.error).toBe(failure.message);
  });

  it('gives each clip its own bound, from when it starts, and says the error once', async () => {
    const { result, ws } = await stalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    act(() => { vi.advanceTimersByTime(20_000); });
    act(() => Player.last!.onended?.());
    // The second clip is playing: thirty seconds from now, not from the first clip's start.
    act(() => { vi.advanceTimersByTime(29_000); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(2_000); });
    expect(result.current.error).toBe(failure.message);
    expect(result.current.words?.sentences ?? []).toEqual([]);
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(result.current.error).toBe(failure.message);
  });

  it('lets no bound cut a clip that ends in time, and arms none when nothing waits', async () => {
    const { result, ws } = await stalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    act(() => { vi.advanceTimersByTime(10_000); });
    act(() => Player.last!.onended?.());
    act(() => { vi.advanceTimersByTime(10_000); });
    act(() => Player.last!.onended?.());
    expect(result.current.error).toBe(failure.message);
    const quiet = await question();
    act(() => quiet.ws.say(failure));
    expect(quiet.result.current.error).toBe(failure.message);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('waits out a pause that is not the listener’s: a clip that ended pauses first and is no stall, and a resume within the grace goes on reading', async () => {
    const { result, ws } = await stalled();
    const el = Player.last!;
    // A long clip, so that the bound on a clip that never ends is not what this waits for.
    el.duration = 600;
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    // The end of a clip pauses the player first, with `ended` set: that is not a stall, and nothing waits for it.
    el.ended = true;
    act(() => el.onpause?.());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(result.current.error).toBeNull();
    // A call-waiting tone, Siri or a lost audio focus: paused, and then played on within the grace.
    el.ended = false;
    act(() => el.onpause?.());
    act(() => { vi.advanceTimersByTime(3_900); });
    expect(result.current.error).toBeNull();
    expect(result.current.replying).toBe(true);
    act(() => el.onplay?.());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(result.current.error).toBeNull();
    expect(result.current.replying).toBe(true);
    // Paused again, and the resume this time is `playing`, the event that follows the play once the sound is there.
    act(() => el.onpause?.());
    act(() => { vi.advanceTimersByTime(3_900); });
    act(() => el.onplaying?.());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(result.current.error).toBeNull();
    // The reading goes on to its end: both clips, and then the error.
    act(() => el.onended?.());
    expect(result.current.words?.sentences).toEqual(['He is late.', 'He is very late.']);
    act(() => el.onended?.());
    expect(result.current.error).toBe(failure.message);
  });

  it('ends the reading when the pause is not followed by a play within the grace: the error, the rest dropped, and the clip let go of', async () => {
    const { result, ws } = await stalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    const el = Player.last!;
    act(() => el.onpause?.());
    act(() => { vi.advanceTimersByTime(3_900); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.error).toBe(failure.message);
    expect(result.current.replying).toBe(false);
    expect(result.current.busy).toBe(false);
    // The second clip never played, and a late resume of the first has nothing to play and nobody listening.
    expect(el.play).toHaveBeenCalledTimes(1);
    expect(result.current.words).toBeNull();
    expect(el.pause).toHaveBeenCalled();
    expect(el.removeAttribute).toHaveBeenCalledWith('src');
    expect([el.onended, el.onerror, el.onpause, el.onplay, el.onplaying, el.onloadedmetadata]).toEqual([null, null, null, null, null, null]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('lets a paused clip end the reading after the grace when no error is waiting, so that the saved answer is not held back', async () => {
    const { result, ws } = await stalled();
    act(() => ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }));
    expect(result.current.replying).toBe(true);
    act(() => Player.last!.onpause?.());
    expect(result.current.replying).toBe(true);
    act(() => { vi.advanceTimersByTime(4_100); });
    expect(result.current.replying).toBe(false);
    expect(result.current.error).toBeNull();
    expect(result.current.words).toEqual({ sentences: ['He is late.'], replyId: 'm_1' });
    // With no error waiting nothing resets the session, so the clip is let go of here: a late resume plays nothing under what follows.
    const el = Player.last!;
    expect(el.pause).toHaveBeenCalled();
    expect(el.removeAttribute).toHaveBeenCalledWith('src');
    expect([el.onended, el.onerror, el.onpause, el.onplay, el.onplaying, el.onloadedmetadata]).toEqual([null, null, null, null, null, null]);
  });

  it('leaves no wait behind when the reading ends, or the clip ends, within the grace', async () => {
    const { ws } = await stalled();
    act(() => ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }));
    const el = Player.last!;
    const before = vi.getTimerCount();
    act(() => el.onpause?.());
    expect(vi.getTimerCount()).toBe(before + 1);
    act(() => el.onerror?.());
    expect(vi.getTimerCount()).toBeLessThanOrEqual(before);
    const other = await stalled();
    act(() => other.ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }));
    const second = Player.last!;
    const base = vi.getTimerCount();
    act(() => second.onpause?.());
    expect(vi.getTimerCount()).toBe(base + 1);
    act(() => second.onended?.());
    expect(vi.getTimerCount()).toBeLessThanOrEqual(base);
  });

  it('lets no pause end a reading that is over: stopping Cal, or the session ending, within the grace leaves nothing to fire', async () => {
    const { result, ws } = await stalled();
    const el = Player.last!;
    const before = vi.getTimerCount();
    act(() => el.onpause?.());
    expect(vi.getTimerCount()).toBe(before + 1);
    act(() => result.current.bargeIn());
    expect(vi.getTimerCount()).toBeLessThanOrEqual(before);
    act(() => { ws.say({ type: 'turnDone', outcome: 'aborted' }); vi.advanceTimersByTime(10_000); });
    expect(result.current.error).toBeNull();
    const second = await stalled();
    act(() => Player.last!.onpause?.());
    act(() => second.result.current.cancel());
    act(() => { vi.advanceTimersByTime(10_000); });
    expect(second.result.current.error).toBeNull();
    expect(second.result.current.replying).toBe(false);
  });

  it('bounds each later clip by its own length once its metadata is in, not by the flat cap a new source starts with', async () => {
    const { result, ws } = await stalled();
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    const el = Player.last!;
    act(() => { vi.advanceTimersByTime(1_000); });
    act(() => el.onended?.());
    // The second clip plays; a new source has no length yet, so the bound is the flat one until its metadata is in.
    expect(el.duration).toBeNaN();
    el.duration = 3;
    el.currentTime = 0;
    act(() => el.onloadedmetadata?.());
    // Three seconds, and five more.
    act(() => { vi.advanceTimersByTime(7_900); });
    expect(result.current.error).toBeNull();
    act(() => { vi.advanceTimersByTime(200); });
    expect(result.current.error).toBe(failure.message);
  });

  it('works out nothing from metadata when no error waits, or the reading is over', async () => {
    const { result, ws } = await stalled();
    const el = Player.last!;
    el.duration = 3;
    const before = vi.getTimerCount();
    act(() => el.onloadedmetadata?.());
    expect(vi.getTimerCount()).toBe(before);
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    act(() => result.current.bargeIn());
    const after = vi.getTimerCount();
    act(() => el.onloadedmetadata?.());
    expect(vi.getTimerCount()).toBe(after);
    act(() => { vi.advanceTimersByTime(60_000); });
    expect(result.current.error).toBe(failure.message);
  });

  it('does not hear its own pause when the listener stops Cal', async () => {
    const { result, ws } = await stalled();
    const el = Player.last!;
    act(() => result.current.bargeIn());
    expect(el.pause).toHaveBeenCalled();
    expect(el.onpause).toBeNull();
    act(() => ws.say({ type: 'turnDone', outcome: 'aborted' }));
    expect(result.current.error).toBeNull();
  });
});

describe('an error that is waiting when the listener stops Cal (F5)', () => {
  const failure = { type: 'error', message: 'Cal’s answer is saved in this conversation. Read it there.', replyId: 'm_7' };

  it('still shows the error: the turn failed, and the stop only ends the sound', async () => {
    const { result, ws } = await question({ onTurnDone: () => undefined });
    clip(ws, 0, 'He is late.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    expect(result.current.error).toBeNull();
    act(() => result.current.bargeIn());
    expect(result.current.error).toBe(failure.message);
    expect(result.current.replying).toBe(false);
    expect(result.current.words).toBeNull();
  });

  it('shows it without ending the session, so that the next press records and is sent', async () => {
    const { result, ws } = await question({ onTurnDone: () => undefined });
    clip(ws, 0, 'He is late.');
    act(() => { ws.say({ type: 'speakingEnd' }); ws.say(failure); });
    act(() => result.current.bargeIn());
    expect(result.current.error).toBe(failure.message);
    // Showing the error is not `fail`: the socket is not closed, and the microphone is not let go of by it.
    expect(ws.close).not.toHaveBeenCalled();
    expect(ws.send.mock.calls.map(([data]) => String(data))).toContain(JSON.stringify({ type: 'bargeIn' }));
    await act(async () => { await result.current.start(); });
    const next = Socket.last!;
    act(() => next.open());
    expect(result.current.recording).toBe(true);
    expect(result.current.error).toBeNull();
    act(() => { result.current.stop(); });
    expect(next.send.mock.calls.map(([data]) => (typeof data === 'string' ? (JSON.parse(data) as { type: string }).type : 'audio'))).toContain('start');
  });

  it('shows nothing when the listener stops Cal and no error was waiting, and shows it once only', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    act(() => result.current.bargeIn());
    expect(result.current.error).toBeNull();
    const failing = await question();
    clip(failing.ws, 0, 'He is late.');
    act(() => { failing.ws.say({ type: 'speakingEnd' }); failing.ws.say({ type: 'error', message: 'Cal had trouble with that. Try again.' }); });
    act(() => failing.result.current.bargeIn());
    act(() => failing.result.current.bargeIn());
    expect(failing.result.current.error).toBe('Cal had trouble with that. Try again.');
  });
});

describe('clips that do not play whole (F9)', () => {
  it('shows no words for a clip whose speech failed, whose audio never came whole', async () => {
    const { result, ws } = await question();
    clip(ws, 0, 'He is late.');
    // Clip 1 began, and the server could not finish it: no clipEnd, then the error.
    act(() => { ws.say({ type: 'clipStart', seq: 1, text: 'This sentence was never said.' }); ws.say({ type: 'speakingEnd' }); ws.say({ type: 'error', message: 'Cal had trouble with that. Try again.' }); });
    // Only the sentence that was said is there to read while the clip plays out; the failed one never is.
    expect(result.current.words?.sentences).toEqual(['He is late.']);
    expect(result.current.error).toBeNull();
    act(() => Player.last!.onended?.());
    expect(result.current.error).toBe('Cal had trouble with that. Try again.');
    expect(result.current.words).toBeNull();
  });

  it('shows the words of a clip with no audio, and goes on to the next', async () => {
    const { result, ws } = await question();
    act(() => { ws.say({ type: 'clipStart', seq: 0, text: 'A quiet sentence.' }); ws.say({ type: 'clipEnd', seq: 0 }); });
    expect(result.current.words?.sentences).toEqual(['A quiet sentence.']);
    clip(ws, 1, 'A loud one.');
    expect(result.current.words?.sentences).toEqual(['A quiet sentence.', 'A loud one.']);
    expect(result.current.replying).toBe(true);
  });

  it('keeps the words already shown when the player refuses to play a clip, and ends the reply', async () => {
    const { result, ws } = await question();
    vi.stubGlobal('Audio', class extends Player { override play = vi.fn().mockRejectedValue(new Error('NotAllowedError')); });
    await act(async () => { clip(ws, 0, 'He is late.'); });
    expect(result.current.words?.sentences).toEqual(['He is late.']);
    expect(result.current.replying).toBe(false);
    act(() => ws.say({ type: 'speakingEnd' }));
    act(() => ws.say({ type: 'turnDone', outcome: 'answered', replyId: 'm_1' }));
    expect(result.current.words).toEqual({ sentences: ['He is late.'], replyId: 'm_1' });
  });
});

describe('an error from a turn that is over (F5)', () => {
  it('does not take the reply of a later turn for its own when its saved-answer wait runs out', async () => {
    vi.useFakeTimers();
    // The chat never answers the refresh, so the error waits its 3 seconds.
    const first = await question({ onTurnDone: () => new Promise(() => undefined) });
    const { result } = first;
    act(() => first.ws.say({ type: 'error', message: 'Cal’s answer is saved in this conversation. Read it there.', replyId: 'm_7' }));
    act(() => result.current.cancel());
    // A new press, a new question, and a reply whose first clip is playing when the old wait runs out.
    await act(async () => { await result.current.start(); });
    const ws = Socket.last!;
    expect(ws).not.toBe(first.ws);
    act(() => ws.open());
    act(() => { result.current.stop(); });
    act(() => ws.say({ type: 'transcript', text: 'who is late?' }));
    act(() => ws.say({ type: 'speakingStart', mimeType: 'audio/wav' }));
    clip(ws, 0, 'He is late.');
    // The wait ends in a promise, so the timers run where its continuation can too.
    await act(async () => { await vi.advanceTimersByTimeAsync(3_100); });
    // No bound was put on the new reply by the old error: its clip plays for as long as it plays.
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(result.current.replying).toBe(true);
    // And it holds no error to show when the listener stops Cal.
    act(() => result.current.bargeIn());
    expect(result.current.error).toBeNull();
  });
});
