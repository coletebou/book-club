import { useEffect, useRef } from 'react';
import type { ListenLevel } from './listen-level';

const LEVEL_BARS = 5;
/** The meter changes at most this often. The analyser is read every 50 ms, so in practice a write waits for every second reading: about 10 a second. */
const FRAME_MS = 66;
/** Under "reduce motion" it changes a few times a second, holding the loudest reading in between, so it never flickers. */
const REDUCED_MS = 250;

/** Which bars are lit for a level of 0 to 1. */
const litBars = (level: number): number => Math.round(Math.min(1, Math.max(0, level)) * LEVEL_BARS);

/**
 * D374: five small bars beside "Listening…" that rise with the listener's voice, so a member can see the microphone hears them.
 * It is decorative: the status line already says "Listening" (aria-hidden). It subscribes to the hook's level and writes a
 * `data-lit` attribute on its own element, only when the lit count changes: no React render per reading, no timer, nothing to stop
 * but the subscription, which goes with the component when listening ends. Its size is fixed, so the line it sits in does not grow.
 */
export function ListeningLevel({ source }: { source: ListenLevel }) {
  const ref = useRef<HTMLSpanElement>(null);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const reduced = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const every = reduced ? REDUCED_MS : FRAME_MS;
    let lastWrite = -Infinity;
    let peak = 0;
    const show = (level: number) => {
      const lit = String(litBars(level));
      if (el.dataset.lit !== lit) el.dataset.lit = lit;
    };
    show(source.value);
    return source.subscribe((level) => {
      // A reset (the end of a listening turn, or the restart after an interruption) is shown as it is: a loud reading held back by
      // the throttle must not light the bars again after it.
      if (level === 0) peak = 0;
      peak = Math.max(peak, level);
      const now = performance.now();
      if (level > 0 && now - lastWrite < every) return;
      lastWrite = now;
      show(peak);
      peak = 0;
    });
  }, [source]);
  return (
    <span ref={ref} className="cal-level" aria-hidden="true" data-lit="0" data-testid="cal-level">
      {Array.from({ length: LEVEL_BARS }, (_, i) => <i key={i} />)}
    </span>
  );
}
