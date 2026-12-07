import { fastModeFor, runChatTurn } from '../anthropic';
import { calBackendConfig } from '../backend';
import { requireClubCalConsent } from '../consent';
import { DeterministicFakeChatModel } from '../fake-model';
import { embeddingsProviderFor } from '../embeddings';
import { conversationById, insertMessage, logCost, messageContent, messagesForConversation, renameConversation, settingsFor, threadTitle } from '../store';
import { type CalContentPart } from '../types';
import { type AppContext } from '../../context';
import { type Config } from '../../config';
import { bookById, bookChapters } from '../../repos/books';
import { progressFor } from '../../repos/progress';
import { chapterNameAt, formatPercent } from '@bookclub/shared';
import { elevenLabsCostPerChar } from './elevenlabs';
import { VoiceProviderError, logProviderFailure } from './errors';
import { openAiCostPerChar } from './openai';
import { narratorVoiceFor } from './narrator';
import { SpeechSplitter } from './speech-splitter';
import { CHARACTERS_HAND_OFF, NO_ROOM_HAND_OFF, TOKENS_HAND_OFF, type SpokenCut, capSpoken, spokenEndOffset, spokenTokenCap, wholeSentences, withHandOff } from './spoken-cap';
import { StreamedSpeech } from './streamed-speech';
import { transcribeAndLog } from './transcription';
import { CAL_VOICE, type ProviderIdentity, type SttProvider, type TtsProvider, type TtsVoice } from './types';

export interface VoiceTurnInput {
  readonly ctx: AppContext;
  readonly config?: Config;
  readonly stt: SttProvider;
  readonly tts: TtsProvider;
  readonly clubId: string;
  readonly userId: string;
  readonly conversationId: string;
  readonly wholeSeries: boolean;
  readonly audio: Uint8Array;
  readonly mimeType: string;
  readonly handsFree?: boolean;
  /**
   * The client asked for the reply to be spoken sentence by sentence while it is written (D354): each
   * clip is announced by `onClipStart`, its audio goes through `onAudioChunk`, and `onClipEnd` closes it.
   * Without it the whole reply is spoken in one stream after it is written, as before.
   */
  readonly streamSpeech?: boolean;
  readonly signal: AbortSignal;
  /**
   * The listener went away (the socket closed) while the turn was running: no more is spoken or sent, but the turn is not called off, so
   * the answer is still written and saved, as a typed question's is when its connection is lost (D183). Aborting `signal` is what ends a turn.
   */
  readonly listenerGone?: AbortSignal;
  readonly verifyAccess?: () => void;
  readonly onTranscript?: (text: string) => void;
  readonly onTextDelta?: (text: string) => void;
  /** Who is speaking: Cal, or the book's narrator (D223), so the client can say so and match the listener's speed. */
  readonly onSpeakingStart?: (voice: SpokenVoice) => void;
  /** `text` is what the clip is synthesised from: the words the listener is about to hear. */
  readonly onClipStart?: (seq: number, text: string) => void;
  readonly onAudioChunk: (chunk: Uint8Array) => void;
  readonly onClipEnd?: (seq: number) => void;
  readonly onSpeakingEnd?: () => void;
}

/** `[[cite:ID]]` is already turned into a `[n]` footnote by anthropic.ts's buildContent; spoken aloud that reads as noise, so it is dropped here. */
export function textForSpeech(content: readonly CalContentPart[]): string {
  return content
    .filter((p): p is Extract<CalContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text.replace(/\s*\[\d+]/g, ''))
    .join(' ')
    .trim();
}

function plainText(content: readonly CalContentPart[]): string {
  return content
    .filter((p): p is Extract<CalContentPart, { type: 'text' }> => p.type === 'text')
    .map((p) => p.text)
    .join('\n');
}

function costPerChar(provider: string): number {
  return provider === 'elevenlabs' ? elevenLabsCostPerChar() : provider === 'openai' ? openAiCostPerChar() : 0;
}

/**
 * One voice turn (D160, architecture (b)): speech-to-text, then the same brain text chat uses
 * (runChatTurn — same persona, same tools, same spoiler rule, anthropic.ts), then streaming
 * text-to-speech. Barge-in is the caller's `signal`: aborting it stops speech generation mid-
 * sentence (the ws route wires a client "bargeIn" message to this).
 */
/** What the client is told of the voice a reply is spoken in: never the voice id or its settings. */
export type SpokenVoice =
  | { readonly kind: 'cal' }
  | { readonly kind: 'narrator'; readonly narrator: string; readonly source: 'narration' | 'clone' | 'designed'; /** The player's rate for the narrator's pace (TtsVoiceSettings.rate). */ readonly rate: number };

/**
 * The voice a reply about this conversation's book is spoken in (D223): its narrator's, when the
 * book has one, the server allows it and the TTS provider can speak it; else Cal's own.
 */
export function replyVoiceFor(ctx: AppContext, tts: TtsProvider, bookId: string | null): TtsVoice {
  if (!ctx.config.CAL_NARRATOR_VOICES) return CAL_VOICE;
  const narrator = narratorVoiceFor(ctx.db, bookId);
  return narrator && tts.accepts(narrator) ? narrator : CAL_VOICE;
}

function spoken(voice: TtsVoice): SpokenVoice {
  return voice.kind === 'narrator' ? { kind: 'narrator', narrator: voice.narrator, source: voice.source, rate: voice.settings.rate } : { kind: 'cal' };
}

type VoiceTurnResult =
  | { readonly outcome: 'silent' | 'stopped' }
  /**
   * `spokenCut`: what cut the spoken reply short (D357); absent when all of it was read. The stored and shown reply is whole either way.
   * `spokenEnd`: for a cut at the character cap, the offset in the reply's first text part just after what was read, so the chat can mark where
   * the voice stopped; absent when it cannot be told.
   */
  | { readonly outcome: 'answered'; readonly replyId: string; readonly spokenCut?: SpokenCut; readonly spokenEnd?: number };

export async function runVoiceTurn(input: VoiceTurnInput): Promise<VoiceTurnResult> {
  const config = input.config ?? calBackendConfig(input.ctx);
  const verifyActive = () => {
    input.signal.throwIfAborted();
    input.verifyAccess?.();
    input.signal.throwIfAborted();
    requireClubCalConsent(input.ctx, input.clubId, input.userId, config);
  };
  verifyActive();
  // A retry, or the second provider, starts a whole deadline after the check above: ask again before each (D358).
  const transcript = await transcribeAndLog(input.ctx, { clubId: input.clubId, userId: input.userId }, input.stt, input.audio, input.mimeType, { beforeAttempt: verifyActive });
  // Account for a completed transcription even when the listener interrupted the turn.
  verifyActive();
  // Continuous mode reserves the single spoken word "stop" as a command (D273).
  if (input.handsFree && /^stop[.!?]*$/i.test(transcript.trim())) return { outcome: 'stopped' };
  input.onTranscript?.(transcript);
  if (transcript.trim().length === 0) return { outcome: 'silent' };
  input.signal.throwIfAborted();

  const conversation = conversationById(input.ctx.db, input.conversationId);
  const history = conversation ? messagesForConversation(input.ctx.db, conversation.id).map((m) => ({ role: m.role, text: plainText(messageContent(m)) })) : [];
  insertMessage(input.ctx.db, { conversationId: input.conversationId, role: 'user', content: [{ type: 'text', text: transcript }], wholeSeries: input.wholeSeries });
  // A thread begun aloud is named by its first question too (D183), as a typed one is.
  if (conversation && conversation.title === '') renameConversation(input.ctx.db, conversation.id, threadTitle(transcript));

  const bookId = conversation?.book_id ?? null;
  // D354: the reply is spoken as it is written. What the model writes is never withdrawn once given (runChatTurn's `onDelta`, `onRoundEnd`).
  const splitter = input.streamSpeech ? new SpeechSplitter() : null;
  const speech = splitter ? streamedSpeech(input, bookId, verifyActive, config) : null;
  // What has been handed to the speaker, to compare with the finished reply.
  let said = '';
  /** The id of the answer once it is saved: a speech failure after that names it, so the client can show the answer before it says where it is. */
  let savedReplyId: string | undefined;
  const say = (pieces: readonly string[]) => {
    said += pieces.join(' ');
    speech?.offer(pieces);
  };
  try {
    const result = await runChatTurn(
      // The same test stand-in text chat uses (routes/cal.ts): with CAL_TEST_FAKE_MODEL, voice never calls Anthropic either.
      { ctx: input.ctx, config, embeddings: embeddingsProviderFor(config), model: config.CAL_TEST_FAKE_MODEL ? new DeterministicFakeChatModel() : undefined },
      {
        clubId: input.clubId,
        userId: input.userId,
        signal: input.signal,
        checkConsent: verifyActive,
        // D355: the listener is waiting for the first words, and the model's thinking is most of that wait. Off unless the operator turns it on.
        ...(fastModeFor(config) ? { fast: true as const } : {}),
        wholeSeries: input.wholeSeries,
        contextLine: contextLineFor(input.ctx, input.userId, bookId),
        // D357: a spoken turn's every model request is held to a size that fits speech, thinking included.
        maxRoundTokens: spokenTokenCap(config),
        history,
        message: transcript,
        onDelta: (text) => {
          input.onTextDelta?.(text);
          if (splitter) say(splitter.push(text));
        },
        onRoundEnd: (stopReason) => {
          if (!splitter) return;
          // A round that ran out of room ends mid-sentence: speak what is whole and leave the fragment unsaid (D357).
          say(stopReason === 'max_tokens' ? splitter.endRoundTruncated() : splitter.endRound());
        },
      },
    );
    verifyActive();
    const reply = insertMessage(input.ctx.db, { conversationId: input.conversationId, role: 'assistant', content: result.content, wholeSeries: input.wholeSeries, inputTokens: result.inputTokens, outputTokens: result.outputTokens });
    savedReplyId = reply.id;

    let spokenCut: SpokenCut | undefined;
    /** What was read aloud of the start of the reply, when the character cap cut it. */
    let readAloud = '';
    let starved = false;
    if (splitter && speech) {
      say(splitter.flush());
      // A model that gave its text without streaming it (the test stand-in) still has its reply spoken: whatever the deltas did not cover.
      const rest = unsaid(said, textForSpeech(result.content));
      // A reply that ran out of room ends in a fragment: only whole sentences of it are spoken (D357).
      const tail = result.truncated ? wholeSentences(rest) : rest;
      if (tail) {
        const tailSplitter = new SpeechSplitter();
        say([...tailSplitter.push(tail), ...tailSplitter.flush()]);
      }
      if (result.truncated) {
        starved = said.trim() === '';
        speech.append(starved ? NO_ROOM_HAND_OFF : TOKENS_HAND_OFF);
      }
      spokenCut = speech.cut ? 'characters' : result.truncated ? 'tokens' : undefined;
      if (speech.cut) readAloud = speech.spokenText;
      await speech.finish();
    } else {
      let text = textForSpeech(result.content);
      if (result.truncated) {
        text = wholeSentences(text);
        spokenCut = 'tokens';
      }
      const capped = capSpoken(text, config.CAL_VOICE_MAX_SPOKEN_CHARS);
      if (capped.cut) {
        text = capped.text;
        spokenCut = 'characters';
        readAloud = capped.text;
      }
      starved = spokenCut === 'tokens' && text === '';
      const line = spokenCut === 'characters' ? CHARACTERS_HAND_OFF : spokenCut === 'tokens' ? (text === '' ? NO_ROOM_HAND_OFF : TOKENS_HAND_OFF) : '';
      // Nobody is listening any more: the reply is saved above, and there is nothing to say it to.
      if (!input.listenerGone?.aborted) await speakCalReply({ ...input, signal: speechSignal(input) }, bookId, withHandOff(text, line));
    }
    if (starved) {
      // Nothing of the reply could be read: the model spent its room (thinking included) before one whole sentence. Its own case, so an operator can see it and raise the cap or lower the effort.
      input.ctx.log.warn({ conversationId: input.conversationId, spokenCut, effort: config.CAL_EFFORT, maxOutputTokens: spokenTokenCap(config) }, 'cal voice turn ran out of room before one whole sentence');
    } else if (spokenCut) {
      input.ctx.log.info({ conversationId: input.conversationId, spokenCut }, 'cal voice reply cut short for speech');
    }
    const shownText = result.content.find((part): part is Extract<CalContentPart, { type: 'text' }> => part.type === 'text')?.text ?? '';
    const spokenEnd = spokenCut === 'characters' ? spokenEndOffset(shownText, readAloud) : undefined;
    return { outcome: 'answered', replyId: reply.id, ...(spokenCut ? { spokenCut } : {}), ...(spokenEnd !== undefined ? { spokenEnd } : {}) };
  } catch (err) {
    if (savedReplyId && err instanceof VoiceProviderError) err.replyId = savedReplyId;
    throw err;
  } finally {
    // A turn that failed or was called off stops its speech too; after a finished reply this does nothing.
    await speech?.cancel();
  }
}

/**
 * What of the finished reply has not been said yet: the text after what was said, when what was said
 * is the start of it (up to spacing). Empty when all of it was said, or when the two part ways: what
 * was heard is never taken back, so nothing is added to it.
 */
function unsaid(said: string, reply: string): string {
  const squash = (text: string) => text.replace(/\s+/g, '');
  if (!squash(reply).startsWith(squash(said))) return '';
  const heard = squash(said).length;
  let seen = 0;
  let at = 0;
  while (at < reply.length && seen < heard) {
    if (!/\s/.test(reply.charAt(at))) seen += 1;
    at += 1;
  }
  return reply.slice(at);
}

/** The speaker of a reply spoken while it is written (D354): the same voice choice, cost log and consent check as `speakCalReply`, per clip. */
function streamedSpeech(input: VoiceTurnInput, bookId: string | null, verify: () => void, config: Config): StreamedSpeech {
  const voice = replyVoiceFor(input.ctx, input.tts, bookId);
  return new StreamedSpeech({
    tts: input.tts,
    voice,
    signal: speechSignal(input),
    verify,
    onStart: () => input.onSpeakingStart?.(spoken(voice)),
    onClipStart: (seq, text) => input.onClipStart?.(seq, text),
    onChunk: input.onAudioChunk,
    onClipEnd: (seq) => input.onClipEnd?.(seq),
    onEnd: () => input.onSpeakingEnd?.(),
    onSynthesized: (text, fromCache, servedBy) => logSpeechCost(input, voice, text, fromCache, servedBy),
    maxChars: config.CAL_VOICE_MAX_SPOKEN_CHARS,
    cutLine: CHARACTERS_HAND_OFF,
    onProviderFailure: (error) => logProviderFailure(input.ctx.log, error),
  });
}

/** What ends the speech: the turn being called off, or the listener having gone (which ends the speech and nothing else). */
function speechSignal(input: Pick<VoiceTurnInput, 'signal' | 'listenerGone'>): AbortSignal {
  return input.listenerGone ? AbortSignal.any([input.signal, input.listenerGone]) : input.signal;
}

/** What a synthesis cost, logged once per request to the provider; a cache hit (D223) was already counted when it was first spoken. */
function logSpeechCost(input: Pick<VoiceTurnInput, 'ctx' | 'tts' | 'clubId' | 'userId'>, voice: TtsVoice, text: string, fromCache: boolean, servedBy?: ProviderIdentity): void {
  // A second provider that spoke when the first could not (D358) is the one that charged, at its own price.
  const speaker = servedBy ?? input.tts;
  const costUsd = fromCache ? 0 : text.length * costPerChar(speaker.name);
  logCost(input.ctx.db, { clubId: input.clubId, userId: input.userId, kind: 'voice_tts', provider: speaker.name, model: voice.kind === 'narrator' ? voice.settings.modelId : speaker.model, inputUnits: text.length, outputUnits: 0, costUsd });
}

/** Spoken replies share narrator selection, caching and cost accounting across transports. */
export async function speakCalReply(
  input: Pick<VoiceTurnInput, 'ctx' | 'tts' | 'clubId' | 'userId' | 'signal' | 'verifyAccess' | 'onSpeakingStart' | 'onAudioChunk' | 'onSpeakingEnd'>,
  bookId: string | null,
  speech: string,
): Promise<void> {
  if (speech.length === 0 || input.signal.aborted) return;
  requireClubCalConsent(input.ctx, input.clubId, input.userId);
  const voice = replyVoiceFor(input.ctx, input.tts, bookId);
  input.onSpeakingStart?.(spoken(voice));
  let cached = false;
  let servedBy: ProviderIdentity | undefined;
  try {
    const speak = input.tts.speak(speech, {
      signal: input.signal,
      voice,
      onCacheHit: () => (cached = true),
      onProvider: (provider) => (servedBy = provider),
      // A retry, or the second provider, is a new request to a recipient: ask again whether the turn may send it (D358).
      beforeAttempt: () => {
        input.signal.throwIfAborted();
        input.verifyAccess?.();
        requireClubCalConsent(input.ctx, input.clubId, input.userId);
      },
      onFailure: (error) => logProviderFailure(input.ctx.log, error),
    });
    for await (const chunk of speak) {
      if (input.signal.aborted) break;
      input.onAudioChunk(chunk);
    }
  } finally {
    // Count a synthesis requested from the provider even if delivery was cancelled.
    logSpeechCost(input, voice, speech, cached, servedBy);
    input.onSpeakingEnd?.();
  }
}

function contextLineFor(ctx: AppContext, userId: string, bookId: string | null): string {
  if (!bookId) return "This conversation isn't tied to one of the club's books.";
  const book = bookById(ctx.db, bookId);
  if (!book) return "This conversation isn't tied to one of the club's books.";
  const progress = progressFor(ctx.db, userId, bookId);
  const place = progress ? (chapterNameAt(bookChapters(book), progress.t) ?? `before ${formatPercent(progress.t)}`) : 'the asker has not started it';
  const settings = settingsFor(ctx.db, userId);
  const wholeNote = settings.whole_series === 1 ? ' The asker has turned on "Cal may use the whole series" as a standing setting.' : '';
  return `This conversation is about "${book.title}". The asker's own place in it: ${place}.${wholeNote} You are speaking aloud: keep sentences short and natural to listen to.`;
}
