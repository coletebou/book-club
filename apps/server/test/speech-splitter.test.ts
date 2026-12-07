import { describe, expect, it } from 'vitest';
import { MAX_PIECE_CHARS, SpeechSplitter } from '../src/cal/voice/speech-splitter';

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

describe('speech splitter: where a spoken piece ends (D354)', () => {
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
    { name: 'a list with no full stops ends a piece at each line', text: '- First item is here\n- Second item is here\n- Third item is here', expected: ['- First item is here', '- Second item is here', '- Third item is here'] },
    { name: 'lines with no end mark end a piece at each line', text: 'The first line goes here\nThe second line goes here\nThe third line goes here', expected: ['The first line goes here', 'The second line goes here', 'The third line goes here'] },
    { name: 'a blank line between paragraphs ends a piece', text: 'The plot opens quietly in spring\n\nThen the weather turns on them all', expected: ['The plot opens quietly in spring', 'Then the weather turns on them all'] },
    { name: 'a line of fewer than three words waits for the next one', text: 'Chapter One\nThe story opens quietly today', expected: ['Chapter One The story opens quietly today'] },
    { name: 'a heading of three words is its own piece', text: '## The Plot Twist\n\nThe chapter opens quietly.', expected: ['## The Plot Twist', 'The chapter opens quietly.'] },
    { name: 'a stop at a line end ends one piece, not two', text: 'First one is here.\nSecond one is here.\n', expected: ['First one is here.', 'Second one is here.'] },
    { name: 'Chinese ends a piece at 。 with no space after it', text: '这是第一句话。这是第二句话。这是第三句话。', expected: ['这是第一句话。', '这是第二句话。', '这是第三句话。'] },
    { name: 'full-width ！ and ？ end a piece, and a short one waits for what follows', text: '真的吗？是的！我们走吧。', expected: ['真的吗？是的！', '我们走吧。'] },
    { name: 'a closing full-width bracket stays with its sentence', text: '他说「我们回家吧。」然后他就走了。', expected: ['他说「我们回家吧。」', '然后他就走了。'] },
    { name: 'Japanese ends at 。 as well', text: '今日は天気がいいです。散歩に行きましょう。', expected: ['今日は天気がいいです。', '散歩に行きましょう。'] },
    { name: 'an Arabic question mark ends a piece', text: 'هل هذه هي الجملة الأولى؟ نعم هذه هي الجملة الثانية.', expected: ['هل هذه هي الجملة الأولى؟', 'نعم هذه هي الجملة الثانية.'] },
    { name: 'a Devanagari danda ends a piece', text: 'यह पहला वाक्य है। यह दूसरा वाक्य है।', expected: ['यह पहला वाक्य है।', 'यह दूसरा वाक्य है।'] },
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

/** The same text cut into deltas of random sizes (1 to `max`), from a fixed seed so a failure repeats. */
function randomChunks(text: string, seed: number, max: number): string[] {
  let state = seed >>> 0;
  const next = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 2 ** 32;
  };
  const out: string[] = [];
  for (let at = 0; at < text.length; ) {
    const size = 1 + Math.floor(next() * max);
    out.push(text.slice(at, at + size));
    at += size;
  }
  return out;
}

describe('speech splitter: text is never held without bound (D354)', () => {
  const words = Array.from({ length: 120 }, (_, i) => `word${i}`).join(' ');
  const cjk = '字'.repeat(500);
  const withMarkers = `${'plain words go here '.repeat(9)}[[cite:abc-12]] ${'and more words follow '.repeat(8)}[[cite:def_34]] [3] ${'the end is near '.repeat(6)}`;

  it('cuts a long run with no stop at a space, before the maximum, and gives the first piece before the flush', () => {
    const out = run([words]);
    expect(out.length).toBeGreaterThan(3);
    expect(out[0]!.at).toBe(0);
    for (const { piece } of out) {
      expect(piece.length).toBeLessThanOrEqual(MAX_PIECE_CHARS);
      expect(piece).toMatch(/^word\d+( word\d+)*$/);
    }
    expect(out.map((o) => o.piece).join(' ')).toBe(words);
  });

  it('gives a piece as soon as the buffer passes the maximum, delta by delta', () => {
    const out = run(chunked(words, 1));
    expect(out.length).toBeGreaterThan(3);
    expect(out[0]!.at).toBeGreaterThanOrEqual(MAX_PIECE_CHARS);
    expect(out[0]!.at).toBeLessThanOrEqual(MAX_PIECE_CHARS + 1);
    expect(out.slice(0, -1).every((o) => o.at >= 0)).toBe(true);
  });

  it('cuts text with no space at all at the maximum', () => {
    const out = pieces([cjk]);
    expect(out.length).toBe(Math.ceil(cjk.length / MAX_PIECE_CHARS));
    for (const piece of out) expect(piece.length).toBeLessThanOrEqual(MAX_PIECE_CHARS);
    expect(out.join('')).toBe(cjk);
  });

  it('prefers a Chinese comma to a hard cut', () => {
    const text = `${'字'.repeat(150)}，${'字'.repeat(150)}`;
    expect(pieces([text])).toEqual([`${'字'.repeat(150)}，`, '字'.repeat(150)]);
  });

  it('never splits a surrogate pair at the maximum', () => {
    const text = '𠀀'.repeat(150);
    const out = pieces([text]);
    expect(out.length).toBeGreaterThan(1);
    for (const piece of out) expect(piece).toMatch(/^(?:𠀀)+$/u);
    expect(out.join('')).toBe(text);
  });

  it('never cuts inside a citation marker, and speaks none of it', () => {
    const spoken = withMarkers.replace(/\s*\[\[cite:[A-Za-z0-9_-]+\]\]/g, '').replace(/\s*\[\d+\]/g, '').replace(/\s+/g, ' ').trim();
    const out = pieces([withMarkers]);
    expect(out.join(' ')).toBe(spoken);
    for (const piece of out) {
      expect(piece.length).toBeLessThanOrEqual(MAX_PIECE_CHARS);
      expect(piece).not.toMatch(/\[|cite/);
    }
  });

  it('puts the maximum at a marker boundary without losing or doubling a word', () => {
    for (let count = 58; count <= 72; count += 1) {
      const filler = Array.from({ length: count }, () => 'ab').join(' ');
      const text = `${filler} [[cite:abc-12]] tail words go on here.`;
      for (let size = 1; size <= 9; size += 1) {
        const out = pieces(chunked(text, size));
        expect(out.join(' '), `count ${count}, size ${size}`).toBe(`${filler} tail words go on here.`);
        for (const piece of out) expect(piece.length).toBeLessThanOrEqual(MAX_PIECE_CHARS);
      }
    }
  });

  it('gives the same pieces however the text is cut into deltas: one character at a time, and random chunks', () => {
    const inputs = [words, withMarkers, `${cjk}。${cjk}`, '- one item here\n- two items here\n\n## A Heading Here\nBody text goes on for a while, then it stops. And so on. 这是第一句话。这是第二句话。', 'Dr. Smith said: "Go home now." Then he left, quietly, and the door closed.', `${'word '.repeat(60)}\n${'more '.repeat(60)}\n\n${'end '.repeat(10)}`];
    for (const text of inputs) {
      const whole = pieces([text]);
      expect(pieces(chunked(text, 1)), 'one character at a time').toEqual(whole);
      for (let seed = 1; seed <= 40; seed += 1) expect(pieces(randomChunks(text, seed, 1 + (seed % 17))), `random chunks, seed ${seed}`).toEqual(whole);
    }
  });

  it('gives the same pieces for the table inputs in random chunks too', () => {
    const texts = ['First one is here. Second one is here. Third one is here.', 'That chapter opens with a quiet morning, and the narrator waits. Then it ends here.', 'It opens quietly [[cite:abc-12]]. It then ends here.', '- First item is here\n- Second item is here', 'Wait... and then it ended there. Next one is here.', '这是第一句话。这是第二句话。'];
    for (const text of texts) {
      const whole = pieces([text]);
      for (let seed = 1; seed <= 30; seed += 1) expect(pieces(randomChunks(text, seed, 8)), `seed ${seed}`).toEqual(whole);
    }
  });
});

describe('speech splitter: a round that stopped for want of room (D357)', () => {
  const truncated = (deltas: readonly string[]): string[] => {
    const splitter = new SpeechSplitter();
    const out = deltas.flatMap((delta) => splitter.push(delta));
    out.push(...splitter.endRoundTruncated());
    out.push(...splitter.flush());
    return out;
  };

  it('speaks the whole sentences written and drops the fragment the model was in the middle of', () => {
    expect(truncated(['First one is here. Second one is here. Third one was cu'])).toEqual(['First one is here.', 'Second one is here.']);
    expect(truncated(['First one is here. Second one is here and then it was cu'])).toEqual(['First one is here.']);
  });

  it('drops a last stop that is an abbreviation or an initial, as the whole-reply cut does, and keeps a number or a name that may end a sentence', () => {
    expect(truncated(['First one is here. Then he asked Dr.'])).toEqual(['First one is here.']);
    expect(truncated(['First one is here. Then he asked J.'])).toEqual(['First one is here.']);
    expect(truncated(['First one is here. It was version 3.'])).toEqual(['First one is here.', 'It was version 3.']);
    expect(truncated(['First one is here. Then he asked whom?'])).toEqual(['First one is here.', 'Then he asked whom?']);
  });

  it('speaks a last sentence that has its full stop but no space after it yet', () => {
    expect(truncated(['First one is here. Second one is here.'])).toEqual(['First one is here.', 'Second one is here.']);
    expect(truncated(['Yes it is. Ok.'])).toEqual(['Yes it is.', 'Ok.']);
  });

  it('drops a fragment of a marker held back, and says nothing when no sentence was finished', () => {
    expect(truncated(['First one is here. Then it was cu [[cit'])).toEqual(['First one is here.']);
    expect(truncated(['It was a dark and stormy'])).toEqual([]);
  });

  it('leaves the splitter ready for nothing more: the dropped fragment is not spoken at the flush', () => {
    const splitter = new SpeechSplitter();
    splitter.push('Whole one is here. Half of a sec');
    splitter.endRoundTruncated();
    expect(splitter.flush()).toEqual([]);
  });
});

