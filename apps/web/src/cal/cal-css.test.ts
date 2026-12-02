import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const here = path.dirname(new URL(import.meta.url).pathname);
const css = readFileSync(path.join(here, 'cal.css'), 'utf8');

/** The declarations of the rule whose selector list is exactly `selector`, or null. */
function ruleFor(selector: string): string | null {
  for (const [, selectors, body] of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
    if (selectors!.split(',').map((s) => s.trim()).includes(selector)) return body!;
  }
  return null;
}

describe('Cal panel styles', () => {
  it('keeps the recording button red under the pointer: the generic icon-button hover must not win (F7)', () => {
    // `.icon-btn:hover` (components.css) has the same specificity as `.cal-mic.is-recording` and comes later, so the hover look
    // (cream on cream, the stop icon almost invisible) took over right after a click. The hover state names the red itself.
    expect(ruleFor('.cal-mic.is-recording:hover')).toMatch(/background:\s*var\(--danger\)/);
  });

  it('lays the words being read out as the saved answer is: a flex column, so the bubble is as wide as its text and to the left (F9)', () => {
    // The bubble is a block child of the live region unless the region is a column like the list it sits in: it then spans the region's
    // width (the 92% cap) while a short answer's saved bubble shrinks to its text, and a short answer would narrow at the swap.
    expect(ruleFor('.cal-words:not(:empty)')).toMatch(/display:\s*flex/);
    expect(ruleFor('.cal-words:not(:empty)')).toMatch(/flex-direction:\s*column/);
    expect(ruleFor('.cal-msg-assistant')).toMatch(/align-self:\s*flex-start/);
  });
});
