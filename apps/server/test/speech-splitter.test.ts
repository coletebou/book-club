import { describe, expect, it } from 'vitest';
import { SpeechSplitter } from '../src/cal/voice/speech-splitter';

/** Every piece the splitter gives for these deltas, with the delta it came out on (-1 for `flush`). */
function run(deltas: readonly string[]): { piece: string; at: number }[] {
  const splitter = new SpeechSplitter();
  const out: { piece: string; at: number }[] = [];
  deltas.forEach((delta, at) => splitter.push(delta).forEach((piece) => out.push({ piece, at })));
  splitter.flush().forEach((piece) => out.push({ piece, at: -1 }));
  return out;
}

const pieces = (deltas: readonly string[]): string[] => run(deltas).map((p) => p.piece);

/** The same text cut into deltas of `size` characters, as a model's tokens might arrive. */
const chunked = (text: string, size: number): string[] => Array.from({ length: Math.ceil(text.length / size) }, (_, i) => text.slice(i * size, (i + 1) * size));

describe('speech splitter: where a spoken piece ends (D347)', () => {
  const table: { name: string; text: string; expected: string[] }[] = [
    { name: 'a sentence at a time', text: 'First one is here. Second one is here. Third one is here.', expected: ['First one is here.', 'Second one is here.', 'Third one is here.'] },
    { name: 'questions and exclamations end a piece, a lone one waits for what follows', text: 'Really? Yes it is so! Good.', expected: ['Really? Yes it is so!', 'Good.'] },
    { name: 'not after Dr. or Mr.', text: 'Dr. Smith went to see Mr. Jones about it. He agreed.', expected: ['Dr. Smith went to see Mr. Jones about it.', 'He agreed.'] },
    { name: 'not after e.g. or i.e.', text: 'Fruit e.g. apples is fine to eat. Dessert i.e. cake is better.', expected: ['Fruit e.g. apples is fine to eat.', 'Dessert i.e. cake is better.'] },
    { name: 'not after an initial', text: 'J. R. R. Tolkien wrote it long ago. It is good.', expected: ['J. R. R. Tolkien wrote it long ago.', 'It is good.'] },
    { name: 'not inside a decimal or a thousands separator', text: 'It costs 3.5 dollars today. The total is 1,000,000,000 dollars in all.', expected: ['It costs 3.5 dollars today.', 'The total is 1,000,000,000 dollars in all.'] },
    { name: 'not before a lower-case word, as after an ellipsis', text: 'Wait... and then it ended there. Next one is here.', expected: ['Wait... and then it ended there.', 'Next one is here.'] },
    { name: 'a closing quote stays with its sentence', text: 'She said "go home now." Then she left.', expected: ['She said "go home now."', 'Then she left.'] },
    { name: 'the first piece may end at its first clause break, once thirty characters are written', text: 'That chapter opens with a quiet morning, and the narrator waits. Then it ends here.', expected: ['That chapter opens with a quiet morning,', 'and the narrator waits.', 'Then it ends here.'] },
    { name: 'a dash is a clause break too', text: 'The household is introduced slowly — and nothing happens for a while. Then it does.', expected: ['The household is introduced slowly —', 'and nothing happens for a while.', 'Then it does.'] },
    { name: 'a clause break before thirty characters is not one', text: 'Well, it is true. And so on and so on.', expected: ['Well, it is true.', 'And so on and so on.'] },
    { name: 'a comma inside a number is not a clause break', text: 'The total is 1,000,000,000 dollars and more here. Ok.', expected: ['The total is 1,000,000,000 dollars and more here.', 'Ok.'] },
    { name: 'only the first piece is cut at a clause', text: 'One short sentence is here. Another long sentence appears here, with a comma after thirty characters, and more.', expected: ['One short sentence is here.', 'Another long sentence appears here, with a comma after thirty characters, and more.'] },
    { name: 'a sentence ending before the clause break wins', text: 'That is all there is to it. But then, as the day went on, more came.', expected: ['That is all there is to it.', 'But then, as the day went on, more came.'] },
    { name: 'a citation marker and its space are not spoken', text: 'It opens quietly [[cite:abc-12]]. It then ends here.', expected: ['It opens quietly.', 'It then ends here.'] },
    { name: 'a footnote number and its space are not spoken', text: 'He said so again [1]. Then more words follow here [12].', expected: ['He said so again.', 'Then more words follow here.'] },
    { name: 'brackets that are not markers are spoken', text: 'The list [a] and [x1] and [[note]] stays as it is.', expected: ['The list [a] and [x1] and [[note]] stays as it is.'] },
    { name: 'a marker with a character an id cannot have is spoken as written', text: 'Odd one [[cite:a b]] stays here.', expected: ['Odd one [[cite:a b]] stays here.'] },
    { name: 'text with no end mark is spoken at the flush', text: 'No end mark at all here', expected: ['No end mark at all here'] },
    { name: 'a short remainder is spoken at the flush', text: 'First one is here. Ok', expected: ['First one is here.', 'Ok'] },
    { name: 'line breaks between rounds read as a space', text: 'Let me check the shelf.\nHere is the answer now.', expected: ['Let me check the shelf.', 'Here is the answer now.'] },
    { name: 'marks with nothing to say are dropped', text: '...', expected: [] },
    { name: 'nothing', text: '', expected: [] },
  ];

  it.each(table)('$name', ({ text, expected }) => {
    expect(pieces([text])).toEqual(expected);
  });

  it.each(table)('gives the same pieces at every delta size: $name', ({ text, expected }) => {
    for (let size = 1; size <= 12; size += 1) expect(pieces(chunked(text, size)), `delta size ${size}`).toEqual(expected);
  });

  it('holds a marker split across deltas until it is whole', () => {
    expect(pieces(['It opens quietly', ' [[ci', 'te:abc', '-12]', ']. It ends here now.'])).toEqual(['It opens quietly.', 'It ends here now.']);
    expect(pieces(['Value [', 'b] is ok here'])).toEqual(['Value [b] is ok here']);
    // "Value." is one word, so it is spoken with the sentence after it.
    expect(pieces(['Value [1', ']. And so it goes on.'])).toEqual(['Value. And so it goes on.']);
  });

  it('gives a piece on the delta that makes it certain, not later', () => {
    // The stop after "here" could still become "here.x" until the next word starts.
    expect(run(['First ', 'one ', 'is ', 'here. ', 'Second ', 'one ', 'is ', 'here.'])).toEqual([
      { piece: 'First one is here.', at: 4 },
      { piece: 'Second one is here.', at: -1 },
    ]);
    // A decimal split across deltas is not a sentence end.
    expect(run(['It costs 3.', '5 dollars today. Next', ' one here.'])).toEqual([
      { piece: 'It costs 3.5 dollars today.', at: 1 },
      { piece: 'Next one here.', at: -1 },
    ]);
    // A question mark waits for whatever follows it, as a space may still be followed by a marker, but needs no word to judge by.
    expect(run(['Is it true? ', 'Y', 'es.'])[0]).toEqual({ piece: 'Is it true?', at: 1 });
  });

  it('speaks what a round wrote when it ends, keeps the next round apart, and holds a very short one back', () => {
    const splitter = new SpeechSplitter();
    expect(splitter.push('Let me check the shelf.')).toEqual([]);
    expect(splitter.endRound()).toEqual(['Let me check the shelf.']);
    expect(splitter.push('Here is the answer now.')).toEqual([]);
    expect(splitter.endRound()).toEqual(['Here is the answer now.']);

    const short = new SpeechSplitter();
    short.push('Hmm');
    expect(short.endRound()).toEqual([]);
    short.push('here is more text now.');
    expect(short.flush()).toEqual(['Hmm here is more text now.']);

    const open = new SpeechSplitter();
    open.push('Let me look at the shelf');
    expect(open.endRound()).toEqual(['Let me look at the shelf']);
  });

  it('does not wait for a half marker at the end of a round', () => {
    const splitter = new SpeechSplitter();
    splitter.push('Let me check the shelf [[cit');
    expect(splitter.endRound()).toEqual(['Let me check the shelf [[cit']);
  });

  it('says what the finished reply says: dropped markers aside, the pieces joined are its text', () => {
    const reply = 'That chapter opens with a quiet morning [[cite:c1]], and the narrator waits. Dr. Who is 3.5 years old [2]. Is it so? It is.';
    const spoken = 'That chapter opens with a quiet morning, and the narrator waits. Dr. Who is 3.5 years old. Is it so? It is.';
    for (let size = 1; size <= 20; size += 1) expect(pieces(chunked(reply, size)).join(' '), `delta size ${size}`).toBe(spoken);
  });
});
