/**
 * Where a tap on the page lands (D366): a thin strip down each side turns the page, and the whole
 * middle shows or hides the reader's bars. Both readers ask this, so a tap means the same thing in
 * an EPUB and a PDF.
 */

/** The share of the reading area's width, at each side, where a tap turns the page. */
export const TURN_ZONE = 0.2;

export type TapZone = 'prev' | 'next' | 'center';

/**
 * The zone of a tap `x` px from the reading area's left edge, the area `width` px wide (the screen
 * on a phone: its margins count, so the strips are where the thumbs are). An area with no width
 * yet turns nothing.
 */
export function tapZone(x: number, width: number): TapZone {
  if (!(width > 0)) return 'center';
  const strip = width * TURN_ZONE;
  if (x < strip) return 'prev';
  if (x > width - strip) return 'next';
  return 'center';
}
