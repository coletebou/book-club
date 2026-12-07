import { act, render } from '@testing-library/react';
import { Profiler } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ListeningLevel } from './ListeningLevel';
import { createListenLevel } from './listen-level';

let clock = 0;
beforeEach(() => {
  clock = 1000;
  vi.spyOn(performance, 'now').mockImplementation(() => clock);
});
afterEach(() => vi.restoreAllMocks());

const reduceMotion = (reduce: boolean) =>
  vi.stubGlobal('matchMedia', (query: string) => ({ matches: reduce && query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {} }));
afterEach(() => vi.unstubAllGlobals());

const lit = (container: HTMLElement) => container.querySelector('[data-testid="cal-level"]')!.getAttribute('data-lit');

describe('ListeningLevel', () => {
  it('is five bars hidden from screen readers, which already hear "Listening" from the status line', () => {
    const { container } = render(<ListeningLevel source={createListenLevel()} />);
    const meter = container.querySelector('[data-testid="cal-level"]')!;
    expect(meter.getAttribute('aria-hidden')).toBe('true');
    expect(meter.querySelectorAll('i')).toHaveLength(5);
    expect(meter.textContent).toBe('');
    expect(lit(container)).toBe('0');
  });

  it('lights bars as the voice rises and lets them down as it falls', () => {
    const source = createListenLevel();
    const { container } = render(<ListeningLevel source={source} />);
    const readings: string[] = [];
    for (const rms of [0.0025, 0.02, 0.0775, 0.15, 0, 0, 0, 0, 0, 0]) {
      clock += 100;
      act(() => source.push(rms));
      readings.push(lit(container)!);
    }
    // 0.0025 is silence; 0.02 reads 0.32 (two bars of five); 0.0775 reads 0.71 (four); 0.15 is full; then 0.7 of the last each reading (0.7, 0.49, 0.34, 0.24, 0.17, 0.12 of five bars, rounded)
    expect(readings).toEqual(['0', '2', '4', '5', '4', '2', '2', '1', '1', '1']);
  });

  it('starts at the level the source already has, as when it is mounted a moment into a turn', () => {
    const source = createListenLevel();
    source.push(0.15);
    const { container } = render(<ListeningLevel source={source} />);
    expect(lit(container)).toBe('5');
  });

  it('changes at most every 66 ms (about 10 a second on 50 ms readings), keeping the loudest reading of the ones it skipped', () => {
    const source = createListenLevel();
    const { container } = render(<ListeningLevel source={source} />);
    clock += 100;
    act(() => source.push(0.02)); // written: two bars
    expect(lit(container)).toBe('2');
    clock += 20;
    act(() => source.push(0.15)); // too soon: held
    expect(lit(container)).toBe('2');
    clock += 20;
    act(() => source.push(0));
    expect(lit(container)).toBe('2');
    clock += 30; // 70 ms since the write: the held peak shows
    act(() => source.push(0));
    expect(lit(container)).toBe('5');
  });

  it('goes dark on a reset even when a loud reading was held back by the throttle', () => {
    const source = createListenLevel();
    const { container } = render(<ListeningLevel source={source} />);
    clock += 100;
    act(() => source.push(0.02)); // written: two bars
    clock += 20;
    act(() => source.push(0.15)); // too soon: held as the peak
    expect(lit(container)).toBe('2');
    clock += 20;
    act(() => source.reset());
    expect(source.value).toBe(0);
    expect(lit(container)).toBe('0');
  });

  it('under reduced motion changes only a few times a second, and never animates', () => {
    reduceMotion(true);
    const source = createListenLevel();
    const { container } = render(<ListeningLevel source={source} />);
    clock += 300;
    act(() => source.push(0.02));
    const shown: string[] = [];
    for (let i = 0; i < 4; i++) {
      clock += 50;
      act(() => source.push(i === 1 ? 0.15 : 0.02));
      shown.push(lit(container)!);
    }
    // no write for 200 ms, then the loudest of them
    expect(shown).toEqual(['2', '2', '2', '2']);
    clock += 60;
    act(() => source.push(0.02));
    expect(lit(container)).toBe('5');
  });

  it('does not render again for a reading: it writes its own attribute', () => {
    const source = createListenLevel();
    const renders = vi.fn();
    render(<Profiler id="meter" onRender={renders}><ListeningLevel source={source} /></Profiler>);
    const first = renders.mock.calls.length;
    for (let i = 0; i < 40; i++) {
      clock += 50;
      act(() => source.push(i % 2 ? 0.15 : 0.02));
    }
    expect(renders).toHaveBeenCalledTimes(first);
  });

  it('stops listening to the source when it goes away', () => {
    const source = createListenLevel();
    const listeners = new Set<(level: number) => void>();
    const subscribe = vi.spyOn(source, 'subscribe').mockImplementation((listener) => {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    });
    const { unmount } = render(<ListeningLevel source={source} />);
    expect(listeners.size).toBe(1);
    unmount();
    expect(listeners.size).toBe(0);
    subscribe.mockRestore();
  });
});
