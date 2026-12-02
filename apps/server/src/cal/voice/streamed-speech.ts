import { type VoiceProviderError } from './errors';
import { newSpeechTurn, type ProviderIdentity, type TtsProvider, type TtsVoice } from './types';

/**
 * The speaker of a reply that is spoken while it is still being written (D354): pieces of text go
 * in as they are cut (`offer`), and one at a time, in order, each is synthesised and sent as a clip
 * of its own: `onClipStart(seq, text)`, its audio chunks, `onClipEnd(seq)`. `text` is exactly what that clip is synthesised from, so a client
 * can show the words as the clip plays. At most one synthesis is
 * under way at any moment, so a long reply never opens a crowd of provider calls, and a piece
 * waits its turn while the one before it is spoken.
 *
 * `speakingStart` (`onStart`) goes out once, before the first clip; `speakingEnd` (`onEnd`) once,
 * after the last, whether the reply was spoken to its end, cut off by `cancel`, aborted, or failed.
 * After an abort no clip begins. A clip that was cut off gets no `onClipEnd`.
 */
export interface StreamedSpeechOptions {
  readonly tts: TtsProvider;
  readonly voice: TtsVoice;
  /** The turn's own signal: a barge-in or a lost connection. */
  readonly signal: AbortSignal;
  /** Throws when the turn may not go on (aborted, access or consent gone). Checked before each synthesis, as the reply's own provider calls are. */
  readonly verify: () => void;
  readonly onStart: () => void;
  readonly onClipStart: (seq: number, text: string) => void;
  readonly onChunk: (chunk: Uint8Array) => void;
  readonly onClipEnd: (seq: number) => void;
  readonly onEnd: () => void;
  /** One synthesis was requested of the provider (whatever became of its delivery): for the cost log. `servedBy` is set when a second provider spoke it (D358). */
  readonly onSynthesized: (text: string, fromCache: boolean, servedBy?: ProviderIdentity) => void;
  /**
   * The most characters of the reply to speak (D357), counted over the pieces as they are joined with a space. The first piece that
   * would pass it, and every piece after, is dropped, and `cutLine` is spoken instead. Pieces are usually whole sentences (the
   * splitter also ends the first one at a clause break and cuts a run over 200 characters at a space), so the cut falls between
   * pieces, mostly between sentences. The line is not counted and goes through the same checks as any clip. Once it is queued the
   * speaker is closed: the line is the last clip, and `onEnd` follows it without waiting for `finish` (the model is still writing).
   */
  readonly maxChars?: number;
  readonly cutLine?: string;
  /** A provider failure the retry and the second provider got past, for the operator's log (D358). */
  readonly onProviderFailure?: (error: VoiceProviderError) => void;
}

export class StreamedSpeech {
  private readonly queue: string[] = [];
  private readonly stop = new AbortController();
  private readonly signal: AbortSignal;
  private wake: (() => void) | null = null;
  private closed = false;
  private started = false;
  private failure: { readonly error: unknown } | null = null;
  private offered = 0;
  /** The pieces that were accepted, in order: what the listener is read (without the hand-off line). */
  private readonly accepted: string[] = [];
  private capped = false;
  private readonly done: Promise<void>;
  /** What this turn's providers have done so far (D358): this speaker is one turn, so it is dropped with it. */
  private readonly turn = newSpeechTurn();

  constructor(private readonly options: StreamedSpeechOptions) {
    this.signal = AbortSignal.any([options.signal, this.stop.signal]);
    this.done = this.run();
  }

  /** Whether the character cap cut the reply: what is offered after is ignored, the cut line is spoken, and the speech ends with it. */
  get cut(): boolean {
    return this.capped;
  }

  /** What was accepted to be read aloud, joined as the cap counts it: the start of the reply, in whole pieces. */
  get spokenText(): string {
    return this.accepted.join(' ');
  }

  /** Pieces to speak after those already offered. Ignored once the speaker is stopped or the character cap has cut the reply. */
  offer(pieces: readonly string[]): void {
    if (this.closed || this.capped || pieces.length === 0) return;
    const { maxChars, cutLine } = this.options;
    for (const piece of pieces) {
      const length = piece.length + (this.offered > 0 ? 1 : 0);
      if (maxChars !== undefined && this.offered + length > maxChars) {
        this.capped = true;
        if (cutLine) this.queue.push(cutLine);
        // Nothing more will be spoken after the line, so the speech ends with it, not when the model is done writing.
        this.closed = true;
        break;
      }
      this.offered += length;
      this.accepted.push(piece);
      this.queue.push(piece);
    }
    this.wake?.();
  }

  /** A closing line spoken after everything offered (a hand-off, D357). Not counted by the cap; ignored when the cap has already cut the reply, which has its own. */
  append(line: string): void {
    if (this.closed || this.capped || line === '') return;
    this.queue.push(line);
    this.wake?.();
  }

  /** Nothing more will be offered: resolves when every piece has been spoken, and throws what made the speech fail. */
  async finish(): Promise<void> {
    this.closed = true;
    this.wake?.();
    await this.done;
    if (this.failure) throw this.failure.error;
  }

  /** Stop now: no clip begins and the one under way is cut off. Always resolves, after `onEnd`. */
  async cancel(): Promise<void> {
    this.closed = true;
    this.queue.length = 0;
    this.stop.abort();
    this.wake?.();
    await this.done;
  }

  private async run(): Promise<void> {
    let seq = 0;
    try {
      for (;;) {
        while (this.queue.length === 0 && !this.closed) await new Promise<void>((resolve) => { this.wake = resolve; });
        this.wake = null;
        const text = this.queue.shift();
        if (text === undefined || this.signal.aborted) return;
        await this.clip(text, seq);
        seq += 1;
      }
    } catch (error) {
      // An abort is the turn being called off, not a failure of the speech.
      if (!this.signal.aborted) this.failure = { error };
    } finally {
      this.closed = true;
      // `done` is awaited only by `finish` and `cancel`, which may come long after this (the model is still writing when a clip
      // fails or the turn is aborted): an error thrown here must not escape as a rejection nobody is listening for, which
      // would end the shared server process. It is kept as the speech's failure unless an earlier one already is.
      if (this.started) {
        try {
          this.options.onEnd();
        } catch (error) {
          this.failure ??= { error };
        }
      }
    }
  }

  private async clip(text: string, seq: number): Promise<void> {
    this.options.verify();
    this.signal.throwIfAborted();
    if (!this.started) {
      this.started = true;
      this.options.onStart();
    }
    this.options.onClipStart(seq, text);
    let fromCache = false;
    let servedBy: ProviderIdentity | undefined;
    try {
      const speak = this.options.tts.speak(text, {
        signal: this.signal,
        voice: this.options.voice,
        onCacheHit: () => { fromCache = true; },
        onProvider: (provider) => { servedBy = provider; },
        // A retry, or the second provider, is a new request to a recipient: the turn is asked again whether it may send it (D358).
        beforeAttempt: () => {
          this.options.verify();
          this.signal.throwIfAborted();
        },
        turn: this.turn,
        ...(this.options.onProviderFailure ? { onFailure: this.options.onProviderFailure } : {}),
      });
      for await (const chunk of speak) {
        if (this.signal.aborted) break;
        this.options.onChunk(chunk);
      }
    } finally {
      this.options.onSynthesized(text, fromCache, servedBy);
    }
    if (!this.signal.aborted) this.options.onClipEnd(seq);
  }
}
