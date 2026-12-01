import { type Config } from '../../config';
import { FULL_WIDTH_END, SENTENCE_END, endsSentence } from './speech-splitter';

/**
 * The upper bound on one spoken turn (D357): where a reply is cut when it is too long to read aloud
 * (`CAL_VOICE_MAX_SPOKEN_CHARS`) or the model ran out of room to write it (`CAL_VOICE_MAX_OUTPUT_TOKENS`),
 * and the one short line that says so. Only what is spoken is cut: the reply that is stored and shown
 * in the chat is whole. Pure: no I/O.
 */

/** Which of the two bounds cut a spoken reply short, as the turn's outcome reports it. */
export type SpokenCut = 'characters' | 'tokens';

/** Said after a reply that was cut at the character cap. */
export const CHARACTERS_HAND_OFF = 'That is as much as I will read aloud. The rest is in the chat.';
/** Said after a reply that stopped for want of room, when some of it was spoken. */
export const TOKENS_HAND_OFF = 'I had to stop there. Ask me to go on and I will.';
/** Said when the model ran out of room before it had written one whole sentence. */
export const NO_ROOM_HAND_OFF = 'I ran out of room before I could answer. Please ask again, perhaps more briefly.';

/** The token cap at effort low, the one effort measured (the largest request of 18 was 681, so this is three times that). */
const LOW_EFFORT_TOKEN_CAP = 2048;
/** The model's own limit on one request, which no cap here may pass. */
const MODEL_TOKEN_LIMIT = 16000;
/** How many times the low-effort cap each effort gets: more effort is more thinking, and thinking is written inside the same limit. */
const EFFORT_TOKEN_FACTOR: Record<Config['CAL_EFFORT'], number> = { low: 1, medium: 2, high: 4, xhigh: 6, max: 8 };

/**
 * The most tokens one model request of a spoken turn may write (D357), thinking included. What the operator set
 * (`CAL_VOICE_MAX_OUTPUT_TOKENS`) wins at every effort. Otherwise it follows the effort the turn runs at: 2048 at low,
 * the measured case, then 2, 4, 6 and 8 times that, and never more than the model's own 16000. Only low was measured; the
 * larger ones are a stated rule, not a measurement.
 */
export function spokenTokenCap(config: Pick<Config, 'CAL_EFFORT' | 'CAL_VOICE_MAX_OUTPUT_TOKENS'>): number {
  return config.CAL_VOICE_MAX_OUTPUT_TOKENS ?? Math.min(MODEL_TOKEN_LIMIT, LOW_EFFORT_TOKEN_CAP * EFFORT_TOKEN_FACTOR[config.CAL_EFFORT]);
}

/** Where each whole sentence of `text` ends (an index just past its stop, or its closing quote), in order. The same rules the splitter cuts by: no cut after "Dr.", an initial or inside "3.5". */
function sentenceEnds(text: string): number[] {
  const ends = new Set<number>();
  const stops = new RegExp(SENTENCE_END.source, SENTENCE_END.flags);
  for (let match = stops.exec(text); match; match = stops.exec(text)) {
    const end = match.index + match[1]!.length + match[2]!.length;
    const next = text.slice(match.index + match[0].length).trimStart().charAt(0);
    if (/[!?؟।]/.test(match[1]!) || endsSentence(text.slice(0, match.index), next)) ends.add(end);
  }
  const wide = new RegExp(FULL_WIDTH_END.source, FULL_WIDTH_END.flags);
  for (let match = wide.exec(text); match; match = wide.exec(text)) ends.add(match.index + match[0].length);
  for (let at = text.indexOf('\n'); at >= 0; at = text.indexOf('\n', at + 1)) if (text.slice(0, at).trim() !== '') ends.add(at);
  return [...ends].sort((a, b) => a - b);
}

/** `text` up to its last whole sentence: a trailing fragment is dropped, whole text is returned as it is, and text with no whole sentence gives ''. */
export function wholeSentences(text: string): string {
  const trimmed = text.trim();
  const last = sentenceEnds(trimmed).at(-1);
  if (last === undefined) return '';
  return trimmed.slice(last).trim() === '' ? trimmed : trimmed.slice(0, last).trim();
}

/**
 * `text` held to `max` characters: whole sentences up to the last one that fits. A first sentence longer than the cap is cut at the
 * last word that fits, because there is no whole sentence to give.
 */
export function capSpoken(text: string, max: number): { readonly text: string; readonly cut: boolean } {
  if (text.length <= max) return { text, cut: false };
  const fits = sentenceEnds(text).filter((end) => end <= max).at(-1);
  if (fits !== undefined) return { text: text.slice(0, fits).trim(), cut: true };
  const space = text.lastIndexOf(' ', max);
  if (space > 0) return { text: text.slice(0, space).trimEnd(), cut: true };
  // No space to cut at: not between the two halves of a surrogate pair either.
  const high = /[\uD800-\uDBFF]/.test(text.charAt(max - 1));
  return { text: text.slice(0, high ? max - 1 : max).trimEnd(), cut: true };
}

/** `text` followed by the hand-off `line`: a fragment that was cut with no stop is closed with one first, so the line is not run into it. */
export function withHandOff(text: string, line: string): string {
  const body = text.trim();
  if (line === '') return body;
  if (body === '') return line;
  const closed = /[.!?…؟।。！？｡]["'”’)\]」』）〕】》]*$/u.test(body) ? body : `${body.replace(/[\s,;:\-–—、，；：]+$/u, '')}.`;
  return `${closed} ${line}`;
}

/**
 * Where the voice stopped in the text the chat shows: the offset just past the last character of `spoken` (what was read aloud, whole
 * sentences of the start of the reply) in `shown` (the reply as stored). Spacing is not compared, and a footnote marker like " [1]",
 * which the speech drops (`textForSpeech`), is skipped, and one that follows the last word read goes with it. Undefined when `spoken`
 * is not the start of `shown` or nothing was read, so the chat then shows no mark rather than a wrong one.
 */
export function spokenEndOffset(shown: string, spoken: string): number | undefined {
  const want = spoken.replace(/\s+/g, '');
  if (want === '') return undefined;
  const footnote = /^\s*\[\d+]/;
  let matched = 0;
  let at = 0;
  while (at < shown.length) {
    const marker = footnote.exec(shown.slice(at));
    if (marker && matched < want.length) {
      at += marker[0].length;
      continue;
    }
    const char = shown.charAt(at);
    if (/\s/.test(char)) {
      at += 1;
      continue;
    }
    if (matched === want.length) return at;
    if (char !== want.charAt(matched)) return undefined;
    matched += 1;
    at += 1;
    if (matched === want.length) {
      // A footnote that follows the last word read is part of that sentence.
      let end = at;
      for (let tail = footnote.exec(shown.slice(end)); tail; tail = footnote.exec(shown.slice(end))) end += tail[0].length;
      return end;
    }
  }
  return matched === want.length ? at : undefined;
}
