import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const here = path.dirname(new URL(import.meta.url).pathname);
// Comments out: a comment's commas would otherwise read as part of the next rule's selector list.
const css = readFileSync(path.join(here, 'cal.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');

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

  it('gives the panel a height of its own, so its top edge stays put through a voice turn (F18)', () => {
    // A sheet only as tall as its messages grew by 200 px (and moved its top edge by up to 100 px at 1280 and 300 px on a phone)
    // as a question, a status line and an answer came in. A height capped by the screen leaves the message list to scroll instead.
    expect(ruleFor('.cal-modal')).toMatch(/\bheight:\s*min\(600px,/);
  });

  it('lays the words being read out as the saved answer is: a flex column, so the bubble is as wide as its text and to the left (F9)', () => {
    // The bubble is a block child of the live region unless the region is a column like the list it sits in: it then spans the region's
    // width (the 92% cap) while a short answer's saved bubble shrinks to its text, and a short answer would narrow at the swap.
    expect(ruleFor('.cal-words:not(:empty)')).toMatch(/display:\s*flex/);
    expect(ruleFor('.cal-words:not(:empty)')).toMatch(/flex-direction:\s*column/);
    expect(ruleFor('.cal-msg-assistant')).toMatch(/align-self:\s*flex-start/);
  });

  it('gives the listening level a fixed box shorter than the status line, and no transition under reduced motion (F20, D374)', () => {
    // The status line sits under a fixed-height panel and must not change height when the bars come and go; the bars change by their
    // lit count only, and a member who asks for less motion gets the change without the fade.
    expect(ruleFor('.cal-level')).toMatch(/width:\s*24px/);
    expect(ruleFor('.cal-level')).toMatch(/height:\s*0\.9em/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\)\s*\{\s*\.cal-level i\s*\{[^}]*transition:\s*none/);
  });
});
