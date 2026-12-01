import { describe, expect, it } from 'vitest';
import { CHARACTERS_HAND_OFF, NO_ROOM_HAND_OFF, TOKENS_HAND_OFF, capSpoken, spokenEndOffset, spokenTokenCap, withHandOff, wholeSentences } from '../src/cal/voice/spoken-cap';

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

  it('does not split a surrogate pair when a long run with no space has to be cut', () => {
    const emoji = '\u{1F600}'.repeat(50);
    for (let max = 21; max <= 24; max += 1) {
      const cut = capSpoken(emoji, max);
      expect(cut.cut).toBe(true);
      expect(cut.text.length).toBeLessThanOrEqual(max);
      // Every character is a whole emoji: no lone half of a pair.
      expect(cut.text).toMatch(/^(?:\u{1F600})+$/u);
    }
  });
});

describe('withHandOff', () => {
  it('puts a space between whole sentences and the line', () => {
    expect(withHandOff('One is here.', 'The rest is in the chat.')).toBe('One is here. The rest is in the chat.');
    expect(withHandOff('Is it so?', 'The rest is in the chat.')).toBe('Is it so? The rest is in the chat.');
  });

  it('closes a fragment that has no stop before the line, instead of running it into the line', () => {
    expect(withHandOff('one very long run of words', 'The rest is in the chat.')).toBe('one very long run of words. The rest is in the chat.');
    expect(withHandOff('words, and more words,', 'The rest is in the chat.')).toBe('words, and more words. The rest is in the chat.');
  });

  it('is the line alone when nothing was read', () => {
    expect(withHandOff('', 'The rest is in the chat.')).toBe('The rest is in the chat.');
    expect(withHandOff('Reply.', '')).toBe('Reply.');
  });
});

describe('the token cap of one spoken request (D357)', () => {
  const efforts = ['low', 'medium', 'high', 'xhigh', 'max'] as const;

  it('is 2048 at effort low, the case that was measured, and grows with the effort up to the model default', () => {
    const caps = efforts.map((CAL_EFFORT) => spokenTokenCap({ CAL_EFFORT, CAL_VOICE_MAX_OUTPUT_TOKENS: undefined }));
    expect(caps).toEqual([2048, 4096, 8192, 12288, 16000]);
    expect(Math.max(...caps)).toBeLessThanOrEqual(16000);
  });

  it('is always what the operator set when they set it, at any effort', () => {
    for (const CAL_EFFORT of efforts) expect(spokenTokenCap({ CAL_EFFORT, CAL_VOICE_MAX_OUTPUT_TOKENS: 1024 })).toBe(1024);
    expect(spokenTokenCap({ CAL_EFFORT: 'max', CAL_VOICE_MAX_OUTPUT_TOKENS: 2048 })).toBe(2048);
  });
});

describe('the hand-off lines', () => {
  it('are plain, short, and say what happened', () => {
    for (const line of [CHARACTERS_HAND_OFF, TOKENS_HAND_OFF, NO_ROOM_HAND_OFF]) {
      expect(line.length).toBeLessThan(100);
      expect(line).not.toMatch(/[—–[\]]/);
      expect(line).toMatch(/[.?!]$/);
    }
    expect(CHARACTERS_HAND_OFF).toMatch(/chat/);
  });
});

/** Where the voice stopped in the reply the chat shows: the client marks it there (U2 F11). */
describe('spokenEndOffset', () => {
  const shown = 'First, it is here. Second, it is there [1]. Third, it is gone. Fourth is last.';

  it('is the offset just past the last character that was read', () => {
    const at = spokenEndOffset(shown, 'First, it is here. Second, it is there.');
    expect(at).toBeDefined();
    // The footnote the speech drops belongs to the sentence it follows: the mark goes after it.
    expect(shown.slice(0, at)).toBe('First, it is here. Second, it is there [1].');
    expect(spokenEndOffset(shown, 'First, it is here.')).toBe('First, it is here.'.length);
  });

  it('does not mind spacing, and counts what the speaker was given as the start of the reply', () => {
    expect(spokenEndOffset('One two.\n\nThree four.', 'One two. Three four.')).toBe('One two.\n\nThree four.'.length);
  });

  it('is undefined when what was read is not the start of the text shown, or nothing was read', () => {
    expect(spokenEndOffset(shown, 'Second, it is there.')).toBeUndefined();
    expect(spokenEndOffset(shown, '')).toBeUndefined();
    expect(spokenEndOffset('Short.', 'Short. And more than there is.')).toBeUndefined();
  });
});
