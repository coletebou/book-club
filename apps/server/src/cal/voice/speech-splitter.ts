/**
 * Cuts a reply that is still being written into pieces that can be spoken one at a time (D347).
 *
 * Text goes in as the model produces it (`push`); a piece comes out as soon as it is certain to be
 * complete. A piece is a sentence, except the very first one, which may end at its first clause
 * break instead (a comma, semicolon, colon or dash after at least `FIRST_CLAUSE_MIN_CHARS`
 * characters), so the first sound comes sooner. The splitter never cuts after an abbreviation
 * ("Dr.", "e.g."), an initial ("J. R. R."), inside a decimal ("3.5"), or before a lowercase word,
 * and never emits fewer than `MIN_WORDS` words except from `flush`.
 *
 * It drops what `textForSpeech` (pipeline.ts) drops from the finished reply: a `[[cite:ID]]`
 * marker and a `[n]` footnote, each with the space before it, even when a marker arrives split
 * across several pushes. So the pieces, joined, are the finished reply's spoken text.
 *
 * Pure: no timers, no I/O, no dependencies.
 */

/** A piece shorter than this many words waits for the next one (a "Yes." is spoken with what follows it). */
export const MIN_WORDS = 3;
/** The first piece may end at a clause break once at least this many characters are written. */
export const FIRST_CLAUSE_MIN_CHARS = 30;

/** Abbreviations whose full stop does not end a sentence (lower case, without the stop). */
const ABBREVIATIONS = new Set([
  'mr', 'mrs', 'ms', 'mx', 'dr', 'prof', 'rev', 'hon', 'gen', 'col', 'capt', 'cmdr', 'lt', 'sgt', 'sr', 'jr',
  'st', 'mt', 'ft', 'vs', 'cf', 'fig', 'approx', 'ch', 'vol', 'pp', 'ca',
]);

/** A complete marker or footnote, with the whitespace before it: the same two things `textForSpeech` drops. */
const DROPPED = /\s*(?:\[\[cite:[A-Za-z0-9_-]+\]\]|\[\d+\])/g;
/** The end of the text that may still turn into a marker or footnote once more arrives: held back, not yet spoken. */
const MAYBE_DROPPED = /\s*(?:\[(?:\[(?:c(?:i(?:t(?:e(?::[A-Za-z0-9_-]*\]?)?)?)?)?)?)?|\[\d*)?$/;
/** A sentence end: its marks, what closes after them, then whitespace or the end of the text. */
const SENTENCE_END = /([.!?…]+)(["'”’)\]]*)(\s+|$)/g;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;

function wordsIn(text: string): number {
  return text.split(/\s+/).filter((word) => LETTER_OR_DIGIT.test(word)).length;
}

const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim();

export class SpeechSplitter {
  /** Text not yet checked for a marker: it may end in the start of one. */
  private pending = '';
  /** Clean text not yet emitted. */
  private buffer = '';
  private emitted = false;

  /** Feed the next piece of the reply; returns the pieces that are now complete, in order. */
  push(text: string): string[] {
    this.pending += text;
    this.pending = this.pending.replace(DROPPED, '');
    const held = MAYBE_DROPPED.exec(this.pending)?.[0].length ?? 0;
    this.buffer += this.pending.slice(0, this.pending.length - held);
    this.pending = this.pending.slice(this.pending.length - held);
    return this.take(false);
  }

  /**
   * The model has finished a round of writing and will say more only after something else (a tool
   * runs): speak what is written now if it is a few words, and keep the next round's words apart.
   */
  endRound(): string[] {
    this.settlePending();
    const out = wordsIn(this.buffer) >= MIN_WORDS ? this.take(true) : this.take(false);
    if (this.buffer !== '' && !/\s$/.test(this.buffer)) this.buffer += ' ';
    return out;
  }

  /** The reply is complete: whatever remains, however short. */
  flush(): string[] {
    this.settlePending();
    return this.take(true);
  }

  /** At a round's or the reply's end, held-back text is what it is: a half marker is not one. */
  private settlePending(): void {
    this.buffer += this.pending;
    this.pending = '';
  }

  private take(atEnd: boolean): string[] {
    const out: string[] = [];
    for (;;) {
      const cut = this.nextCut(atEnd);
      if (cut < 0) break;
      const piece = tidy(this.buffer.slice(0, cut));
      this.buffer = this.buffer.slice(cut);
      if (!LETTER_OR_DIGIT.test(piece)) continue;
      out.push(piece);
      this.emitted = true;
    }
    if (atEnd) {
      const rest = tidy(this.buffer);
      this.buffer = '';
      if (LETTER_OR_DIGIT.test(rest)) {
        out.push(rest);
        this.emitted = true;
      }
    }
    return out;
  }

  /** Where the next piece ends in the buffer (an index just past it), or -1 when it is not yet certain. */
  private nextCut(atEnd: boolean): number {
    const sentence = this.sentenceEnd(atEnd);
    if (this.emitted) return sentence;
    const clause = this.clauseBreak();
    return clause >= 0 && (sentence < 0 || clause < sentence) ? clause : sentence;
  }

  private sentenceEnd(atEnd: boolean): number {
    const text = this.buffer;
    SENTENCE_END.lastIndex = 0;
    for (let match = SENTENCE_END.exec(text); match; match = SENTENCE_END.exec(text)) {
      const end = match.index + match[0].length;
      const strong = match[1]!.includes('!') || match[1]!.includes('?');
      // Whitespace must follow, or the reply must be over: at the end of what has arrived a stop may still become "3.5".
      if (match[3] === '' && !atEnd) return -1;
      // A full stop also needs the next word, to tell "Dr. Who" and "etc. and" from a sentence end.
      const next = text.slice(end).trimStart().charAt(0);
      if (!strong && next === '' && !atEnd) return -1;
      if (wordsIn(text.slice(0, end)) < MIN_WORDS) continue;
      if (!strong && !this.endsSentence(text.slice(0, match.index), next)) continue;
      return end;
    }
    return -1;
  }

  /** A full stop (or ellipsis) ends a sentence unless an abbreviation, an initial or a lower-case word says otherwise. */
  private endsSentence(before: string, next: string): boolean {
    if (next !== '' && /\p{Ll}/u.test(next)) return false;
    const word = /(\S+)$/.exec(before)?.[1]?.replace(/^["'“‘([]+/, '') ?? '';
    if (ABBREVIATIONS.has(word.toLowerCase())) return false;
    if (/^[A-Za-z]$/.test(word)) return false;
    if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(word)) return false;
    return true;
  }

  /** The first clause break at least FIRST_CLAUSE_MIN_CHARS in, as an index just past it, or -1. */
  private clauseBreak(): number {
    const text = this.buffer;
    for (let i = FIRST_CLAUSE_MIN_CHARS - 1; i < text.length; i += 1) {
      const c = text.charAt(i);
      let end = -1;
      if ((c === ',' || c === ';' || c === ':') && /\s/.test(text.charAt(i + 1))) end = i + 1;
      else if (c === '—' || c === '–') end = i + 1;
      else if (c === '-' && text.charAt(i - 1) === ' ' && text.charAt(i + 1) === ' ') end = i + 1;
      if (end < 0) continue;
      if (text.slice(0, end).trim().length >= FIRST_CLAUSE_MIN_CHARS && wordsIn(text.slice(0, end)) >= MIN_WORDS) return end;
    }
    return -1;
  }
}
