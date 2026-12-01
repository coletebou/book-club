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
  return { text: (space > 0 ? text.slice(0, space) : text.slice(0, max)).trimEnd(), cut: true };
}
