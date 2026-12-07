import { describe, expect, it } from 'vitest';
import { tapZone } from './tap-zones';

describe('where a tap on the page lands (D366)', () => {
  it('turns the page only in the outer fifth of the screen at each side', () => {
    // A 390 px phone: a 78 px strip down each side.
    expect(tapZone(0, 390)).toBe('prev');
    expect(tapZone(77, 390)).toBe('prev');
    expect(tapZone(79, 390)).toBe('center');
    expect(tapZone(195, 390)).toBe('center');
    expect(tapZone(311, 390)).toBe('center');
    expect(tapZone(313, 390)).toBe('next');
    expect(tapZone(389, 390)).toBe('next');
  });

  it('leaves to the middle the places that turned the page before', () => {
    // Before D366 a tap turned the page in the outer 30% of the text's column: up to 120 px from
    // this phone's left edge, and from 249 px on. A thumb resting there now shows or hides the bars.
    expect(tapZone(110, 390)).toBe('center');
    expect(tapZone(260, 390)).toBe('center');
    // The same share of a computer's reading area (a 680 px column and its margins).
    expect(tapZone(200, 776)).toBe('center');
    expect(tapZone(150, 776)).toBe('prev');
    expect(tapZone(630, 776)).toBe('next');
  });

  it('turns nothing on an area that has no width yet', () => {
    expect(tapZone(0, 0)).toBe('center');
    expect(tapZone(10, Number.NaN)).toBe('center');
  });
});
