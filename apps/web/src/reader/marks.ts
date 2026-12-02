/**
 * One mark on a line of text (D373). What is drawn over a page of the EPUB, each as a box in the
 * section's coordinates: the band behind the sentence the narrator is reading (or the mark of where
 * you stopped), and the hairline under the words of a friend's note.
 */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly width: number;
}

export interface Band extends Box {
  readonly height: number;
}

/**
 * The notes' underlines that are not under a band: one that lies along the foot of a band's line
 * and under its words is left out for as long as the band is there, and one beside the band on the
 * same line, or on another line, stays. An underline is drawn 2 px above the foot of its line.
 */
export function underlinesClearOf<U extends Box>(underlines: readonly U[], bands: readonly Band[]): readonly U[] {
  if (bands.length === 0) return underlines;
  return underlines.filter((u) => !bands.some((b) => u.top > b.top && u.top <= b.top + b.height + 2 && u.left < b.left + b.width && u.left + u.width > b.left));
}
