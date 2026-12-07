import { describe, expect, it, vi } from 'vitest';
import { createListenLevel, meterLevel } from './listen-level';

describe('meterLevel', () => {
  it.each([
    [0, 0],
    [0.005, 0],
    [-1, 0],
    [Number.NaN, 0],
    // sqrt((0.02 - 0.005) / 0.145) and the midpoint of the range
    [0.02, 0.3216],
    [0.0775, 0.7071],
    [0.15, 1],
    [0.9, 1],
  ])('reads a root-mean-square of %s as %s', (rms, level) => {
    expect(meterLevel(rms)).toBeCloseTo(level, 3);
  });
});

describe('createListenLevel', () => {
  it('rises at once and falls by a share of itself each reading, so a gap between syllables does not flicker', () => {
    const level = createListenLevel();
    level.push(0.15);
    expect(level.value).toBe(1);
    level.push(0);
    expect(level.value).toBeCloseTo(0.7, 5);
    level.push(0);
    expect(level.value).toBeCloseTo(0.49, 5);
    level.push(0.0775);
    expect(level.value).toBeCloseTo(0.7071, 3);
  });

  it('tells every subscriber each level until it unsubscribes, and goes quiet on reset', () => {
    const level = createListenLevel();
    const first = vi.fn();
    const second = vi.fn();
    const stopFirst = level.subscribe(first);
    level.subscribe(second);
    level.push(0.15);
    stopFirst();
    level.push(0.15);
    level.reset();
    expect(first.mock.calls).toEqual([[1]]);
    expect(second.mock.calls).toEqual([[1], [1], [0]]);
    expect(level.value).toBe(0);
  });

  it('does not announce a reset that changes nothing', () => {
    const level = createListenLevel();
    const listener = vi.fn();
    level.subscribe(listener);
    level.reset();
    expect(listener).not.toHaveBeenCalled();
  });
});
