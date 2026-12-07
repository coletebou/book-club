/**
 * Cuts a reply that is still being written into pieces that can be spoken one at a time (D354).
 *
 * Text goes in as the model produces it (`push`); a piece comes out as soon as it is certain to be
 * complete. A piece is a sentence, except the very first one, which may end at its first clause
 * break instead (a comma, semicolon, colon or dash after at least `FIRST_CLAUSE_MIN_CHARS`
 * characters), so the first sound comes sooner. The splitter never cuts after an abbreviation
 * ("Dr.", "e.g."), an initial ("J. R. R."), inside a decimal ("3.5"), or before a lowercase word,
 * and never emits fewer than `MIN_WORDS` words except from `flush`.
 *
 * Text is not held for a whole paragraph either: a line break ends a piece too (a list, lines with no
 * full stop), the full-width marks of Chinese and Japanese (。！？) and the Arabic and Devanagari ones
 * (؟ ।) end one, and a piece never grows past `MAX_PIECE_CHARS`: it is cut at the last space (or
 * Chinese comma) before that, or at the limit itself when there is none. Every cut depends only on
 * the text before it, so the pieces are the same however the text arrives in deltas.
 *
 * It drops what `textForSpeech` (pipeline.ts) drops from the finished reply: a `[[cite:ID]]`
 * marker and a `[n]` footnote, each with the space before it, even when a marker arrives split
 * across several pushes. So the pieces, joined, are the finished reply's spoken text.
 *
 * Pure: no timers, no I/O, no dependencies.
 */

/** A piece shorter than this many words waits for the next one (a "Yes." is spoken with what follows it). */
const MIN_WORDS = 3;
/** The first piece may end at a clause break once at least this many characters are written. */
const FIRST_CLAUSE_MIN_CHARS = 30;
/**
 * Written text is never held longer than this many characters without a cut (a list, a long run, text with no stop).
 * The longest sentence in the measured replies is 128 characters, so a natural sentence is rarely cut inside; and the wait
 * for a cut is the time the model takes to write this much (a second or two), not the time it takes to write a paragraph.
 */
export const MAX_PIECE_CHARS = 200;
/** A line or a Chinese or Japanese sentence of fewer words than `MIN_WORDS` is long enough when it has this many ideographs or kana. */
const MIN_CJK_CHARS = 5;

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
export const SENTENCE_END = /([.!?…؟।]+)(["'”’)\]]*)(\s+|$)/g;
/** A full-width sentence end (Chinese, Japanese), which needs no space after it, with what closes after it. */
export const FULL_WIDTH_END = /[。！？｡]+[」』）〕】》"'”’)\]]*/g;
/** Marks after which a piece that has grown too long may be cut when there is no space to cut at. */
const SOFT_BREAKS = new Set(['，', '、', '；', '：', '､']);
/** Text that ends on a sentence's end mark, with what closes after it. */
const ENDS_WHOLE = /[.!?…؟।。！？｡]+["'”’)\]」』）〕】》]*$/;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const CJK_CHAR = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]/gu;

function wordsIn(text: string): number {
  return text.split(/\s+/).filter((word) => LETTER_OR_DIGIT.test(word)).length;
}

/** Enough to be a piece of its own: a few words, or a few ideographs (Chinese and Japanese have no spaces to count words by). */
function substantial(text: string): boolean {
  return wordsIn(text) >= MIN_WORDS || (text.match(CJK_CHAR)?.length ?? 0) >= MIN_CJK_CHARS;
}

const tidy = (text: string): string => text.replace(/\s+/g, ' ').trim();

/** A full stop (or ellipsis) ends a sentence unless an abbreviation, an initial or a lower-case word says otherwise. */
export function endsSentence(before: string, next: string): boolean {
  if (next !== '' && /\p{Ll}/u.test(next)) return false;
  const word = /(\S+)$/.exec(before)?.[1]?.replace(/^["'“‘([]+/, '') ?? '';
  if (ABBREVIATIONS.has(word.toLowerCase())) return false;
  if (/^[A-Za-z]$/.test(word)) return false;
  if (/^(?:[A-Za-z]\.)+[A-Za-z]$/.test(word)) return false;
  return true;
}

/** Whether `text` ends on the end of a sentence: a mark that ends one, and for a full stop, one an abbreviation or an initial does not claim. */
function endsWhole(text: string): boolean {
  const match = ENDS_WHOLE.exec(text);
  if (!match) return false;
  if (/[!?؟।。！？｡]/.test(match[0])) return true;
  return endsSentence(text.slice(0, match.index), '');
}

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
    const out = substantial(this.buffer) ? this.take(true) : this.take(false);
    if (this.buffer !== '' && !/\s$/.test(this.buffer)) this.buffer += ' ';
    return out;
  }

  /**
   * A round that ended because the model ran out of room (D357): what it wrote is spoken up to its last whole sentence, and
   * the fragment it was in the middle of is dropped, so the listener is not left hanging on half a sentence. A last sentence
   * that has its stop but no space after it yet is whole, unless the stop is an abbreviation's or an initial's ("Dr.", "J."): the
   * same rule the whole-reply cut (`wholeSentences`) applies, so both paths say the same thing. Nothing is left in the splitter
   * for `flush`.
   */
  endRoundTruncated(): string[] {
    this.settlePending();
    const out = this.take(false);
    if (endsWhole(this.buffer.trimEnd())) out.push(...this.take(true));
    this.buffer = '';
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
    // The earliest of the ends there are. Each looks only at the text before its own end, which is what keeps the pieces the same
    // however the text arrives; an end that is not yet certain (the buffer stops right at it) is reported as none.
    const cuts = [this.sentenceEnd(atEnd), this.fullWidthEnd(atEnd), this.lineEnd(), this.tooLong()];
    if (!this.emitted) cuts.push(this.clauseBreak());
    let cut = -1;
    for (const at of cuts) if (at >= 0 && (cut < 0 || at < cut)) cut = at;
    return cut;
  }

  /** The first line break after enough text for a piece, or -1. A list item or a line with no full stop is spoken as it ends. */
  private lineEnd(): number {
    const text = this.buffer;
    for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) if (substantial(text.slice(0, at))) return at;
    return -1;
  }

  /** The first 。！？ (with what closes after it) that ends enough text for a piece, or -1. It waits for the character after it, which may still be a closing quote. */
  private fullWidthEnd(atEnd: boolean): number {
    const text = this.buffer;
    FULL_WIDTH_END.lastIndex = 0;
    for (let match = FULL_WIDTH_END.exec(text); match; match = FULL_WIDTH_END.exec(text)) {
      const end = match.index + match[0].length;
      if (end === text.length && !atEnd) return -1;
      if (substantial(text.slice(0, end))) return end;
    }
    return -1;
  }

  /**
   * Where to cut text that has run past `MAX_PIECE_CHARS` without any end: just before the last space within the
   * limit, else just after the last Chinese comma within it, else at the limit (not between the halves of a surrogate
   * pair). The buffer never holds a citation marker, whole or begun (`push` keeps those in `pending`, with the
   * space before it), so a cut cannot fall inside one, and it is the same cut whenever it is made.
   */
  private tooLong(): number {
    const text = this.buffer;
    if (text.length <= MAX_PIECE_CHARS) return -1;
    for (let cut = MAX_PIECE_CHARS; cut > 0; cut -= 1) if (/\s/.test(text.charAt(cut)) || SOFT_BREAKS.has(text.charAt(cut - 1))) return cut;
    const high = text.charCodeAt(MAX_PIECE_CHARS - 1);
    return high >= 0xd800 && high <= 0xdbff ? MAX_PIECE_CHARS - 1 : MAX_PIECE_CHARS;
  }

  private sentenceEnd(atEnd: boolean): number {
    const text = this.buffer;
    SENTENCE_END.lastIndex = 0;
    for (let match = SENTENCE_END.exec(text); match; match = SENTENCE_END.exec(text)) {
      const end = match.index + match[0].length;
      const strong = /[!?؟।]/.test(match[1]!);
      // Whitespace must follow, or the reply must be over: at the end of what has arrived a stop may still become "3.5".
      if (match[3] === '' && !atEnd) return -1;
      // A full stop also needs the next word, to tell "Dr. Who" and "etc. and" from a sentence end.
      const next = text.slice(end).trimStart().charAt(0);
      if (!strong && next === '' && !atEnd) return -1;
      if (!substantial(text.slice(0, end))) continue;
      if (!strong && !endsSentence(text.slice(0, match.index), next)) continue;
      return end;
    }
    return -1;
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
