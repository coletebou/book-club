import { describe, expect, it } from 'vitest';
import { CHARACTERS_HAND_OFF, NO_ROOM_HAND_OFF, TOKENS_HAND_OFF, capSpoken, wholeSentences } from '../src/cal/voice/spoken-cap';

/** Where a spoken reply is cut when it is too long to read aloud, or ran out of room to be written (D357). */
describe('wholeSentences', () => {
  it('keeps text that ends at a sentence end, and drops a trailing fragment', () => {
    expect(wholeSentences('One is here. Two is here.')).toBe('One is here. Two is here.');
    expect(wholeSentences('One is here. Two is here and then it was cut o')).toBe('One is here.');
    expect(wholeSentences('Is it so? Yes! And then it was cu')).toBe('Is it so? Yes!');
  });

  it('keeps a closing quote or bracket with the sentence it closes', () => {
    expect(wholeSentences('She said "go home now." Then she')).toBe('She said "go home now."');
  });

  it('does not cut after an abbreviation or inside a decimal', () => {
    expect(wholeSentences('Dr. Smith paid 3.5 dollars for it. Then he left for')).toBe('Dr. Smith paid 3.5 dollars for it.');
  });

  it('gives nothing when no sentence is complete, and never changes text that is whole', () => {
    expect(wholeSentences('It was a dark and stormy')).toBe('');
    expect(wholeSentences('')).toBe('');
    expect(wholeSentences('Ends with an ellipsis…')).toBe('Ends with an ellipsis…');
    expect(wholeSentences('完全な文です。途中で')).toBe('完全な文です。');
  });
});

describe('capSpoken', () => {
  const sentence = (n: number) => `Sentence number ${n} of the reply is this one.`;
  const reply = [1, 2, 3, 4, 5, 6].map(sentence).join(' ');

  it('leaves a reply that fits exactly as it is', () => {
    expect(capSpoken(reply, reply.length)).toEqual({ text: reply, cut: false });
    expect(capSpoken(reply, 5000)).toEqual({ text: reply, cut: false });
  });

  it('cuts a longer one after the last whole sentence that fits', () => {
    const cut = capSpoken(reply, sentence(1).length * 3 + 5);
    expect(cut.cut).toBe(true);
    expect(cut.text).toBe([1, 2, 3].map(sentence).join(' '));
    expect(cut.text.length).toBeLessThanOrEqual(sentence(1).length * 3 + 5);
  });

  it('never gives more than the cap', () => {
    for (let max = 60; max < reply.length; max += 13) {
      const cut = capSpoken(reply, max);
      expect(cut.text.length).toBeLessThanOrEqual(max);
      expect(cut.cut).toBe(true);
    }
  });

  it('cuts one sentence that is longer than the cap at a word, not in the middle of one', () => {
    const long = `${'word '.repeat(100)}end.`;
    const cut = capSpoken(long, 52);
    expect(cut.cut).toBe(true);
    expect(cut.text.length).toBeLessThanOrEqual(52);
    expect(cut.text).toMatch(/word$/);
  });
});

describe('the hand-off lines', () => {
  it('are plain, short, and say what happened', () => {
    for (const line of [CHARACTERS_HAND_OFF, TOKENS_HAND_OFF, NO_ROOM_HAND_OFF]) {
      expect(line.length).toBeLessThan(100);
      expect(line).not.toMatch(/[—–\[\]]/);
      expect(line).toMatch(/[.?!]$/);
    }
    expect(CHARACTERS_HAND_OFF).toMatch(/chat/);
  });
});
