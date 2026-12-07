import { describe, expect, it } from 'vitest';
import { underlinesClearOf } from './marks';

describe('one mark on a line of text (D373)', () => {
  // Three lines of a page, 31 px apart, the text 323 px wide. A friend's note runs through all
  // three; each line's underline is drawn 2 px above its foot.
  const line = (n: number) => ({ top: 100 + n * 31, height: 26 });
  const underline = (n: number, left = 0, width = 323) => ({ key: `u${n}:${left}`, left, top: line(n).top + line(n).height - 2, width });

  it('draws every underline while nothing is being read', () => {
    const all = [underline(0), underline(1), underline(2)];
    expect(underlinesClearOf(all, [])).toBe(all);
  });

  it('leaves out the underline under the sentence the narrator is reading, and keeps the lines around it', () => {
    // The narrator's sentence is the whole second line.
    const band = { left: 0, top: line(1).top, width: 323, height: line(1).height };
    expect(underlinesClearOf([underline(0), underline(1), underline(2)], [band]).map((u) => u.key)).toEqual(['u0:0', 'u2:0']);
  });

  it('keeps a note’s underline beside the band on the same line', () => {
    // The sentence ends half-way along the line; another note is under the words after it.
    const band = { left: 0, top: line(1).top, width: 150, height: line(1).height };
    expect(underlinesClearOf([underline(1, 0, 140), underline(1, 160, 163)], [band]).map((u) => u.key)).toEqual(['u1:160']);
  });

  it('leaves out an underline under any of a sentence’s lines, and under the mark of where you stopped too', () => {
    const narrated = [0, 1].map((n) => ({ left: 0, top: line(n).top, width: 323, height: line(n).height }));
    const stopped = { left: 40, top: line(2).top, width: 120, height: line(2).height };
    expect(underlinesClearOf([underline(0), underline(1), underline(2)], [...narrated, stopped])).toEqual([]);
  });
});
