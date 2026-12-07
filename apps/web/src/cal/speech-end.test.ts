import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSpeechEnd } from './speech-end';

/** A microphone whose level the test sets, behind the same analyser calls `openLevelTap` makes. */
let level = 0;
const contexts: { close: ReturnType<typeof vi.fn> }[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  level = 0;
  contexts.length = 0;
  vi.stubGlobal('AudioContext', class {
    createMediaStreamSource = () => ({ connect() {} });
    createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => samples.fill(level) });
    resume = vi.fn().mockResolvedValue(undefined);
    close = vi.fn().mockResolvedValue(undefined);
    constructor() { contexts.push(this); }
  });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const stream = {} as MediaStream;

/** A quiet room, then a voice for `talkMs`, then quiet: when does `finish` fire, and with what? */
function turn(onLevel?: (rms: number) => void) {
  const finish = vi.fn();
  const stop = watchSpeechEnd(stream, finish, undefined, undefined, onLevel);
  vi.advanceTimersByTime(400);
  level = 0.1;
  vi.advanceTimersByTime(500);
  level = 0;
  let waited = 0;
  while (!finish.mock.calls.length && waited < 3000) {
    vi.advanceTimersByTime(50);
    waited += 50;
  }
  return { finish, stop, waited };
}

describe('watchSpeechEnd level reading (D374)', () => {
  it('tells onLevel the root-mean-square of every 50 ms reading, calibration included', () => {
    const seen: number[] = [];
    const stop = watchSpeechEnd(stream, vi.fn(), undefined, undefined, (rms) => seen.push(rms));
    level = 0.01;
    vi.advanceTimersByTime(100);
    level = 0.2;
    vi.advanceTimersByTime(100);
    stop();
    expect(seen).toHaveLength(4);
    expect(seen[0]).toBeCloseTo(0.01, 6);
    expect(seen[1]).toBeCloseTo(0.01, 6);
    expect(seen[2]).toBeCloseTo(0.2, 6);
    expect(seen[3]).toBeCloseTo(0.2, 6);
  });

  it('still ends the turn when the level reader throws', () => {
    const throwing = turn(() => {
      throw new Error('meter broke');
    });
    throwing.stop();
    expect(throwing.finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(throwing.waited).toBeLessThanOrEqual(1100);
  });

  it('ends the turn at the same moment with a meter as without: reading the level changes no threshold or timing', () => {
    const without = turn();
    without.stop();
    level = 0;
    const withMeter = turn(() => undefined);
    withMeter.stop();
    expect(without.finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(withMeter.finish).toHaveBeenCalledExactlyOnceWith(true);
    expect(withMeter.waited).toBe(without.waited);
    // 1000 ms of silence after the last voiced reading, read at 50 ms: a hundred-odd milliseconds either way would be a changed threshold
    expect(without.waited).toBeGreaterThanOrEqual(950);
    expect(without.waited).toBeLessThanOrEqual(1100);
  });

  it('stops reading and lets the audio context go when stopped, with no timer left', () => {
    const onLevel = vi.fn();
    const stop = watchSpeechEnd(stream, vi.fn(), undefined, undefined, onLevel);
    vi.advanceTimersByTime(100);
    const before = onLevel.mock.calls.length;
    stop();
    expect(contexts).toHaveLength(1);
    expect(contexts[0]!.close).toHaveBeenCalledOnce();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(1000);
    expect(onLevel).toHaveBeenCalledTimes(before);
  });

  it('opens exactly one audio context for the turn, meter or not', () => {
    const stop = watchSpeechEnd(stream, vi.fn(), undefined, undefined, () => undefined);
    expect(contexts).toHaveLength(1);
    stop();
  });
});
