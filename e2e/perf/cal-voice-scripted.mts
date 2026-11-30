import { DeterministicFakeChatModel } from '../../apps/server/src/cal/fake-model';
import { FakeSttProvider, FakeTtsProvider } from '../../apps/server/src/cal/voice/fake';

/**
 * Scripted, offline stand-ins for Cal's three slow steps, so a voice turn takes a known, repeatable
 * time. They live in the test tree: the harness patches the prototypes of the server's own fakes
 * (`FakeSttProvider`, `FakeTtsProvider`, `DeterministicFakeChatModel`) in the same process, so no
 * option exists in the server only for a test. Every number below is part of the measurement
 * (cal-voice-latency.mts writes it next to the results).
 */
export interface CalVoiceScript {
  /** Speech-to-text takes this long per turn. */
  readonly sttMs: number;
  /** The model's first token arrives this long after the request. */
  readonly modelFirstTokenMs: number;
  /** The model then emits text at this rate. */
  readonly modelTokensPerSecond: number;
  /** Each text-to-speech call yields its first bytes after this long. */
  readonly ttsFirstByteMs: number;
  /** Seconds of audio per character of text. */
  readonly ttsAudioSecondsPerChar: number;
  /** Synthesis then runs this many times faster than real time. */
  readonly ttsSpeedup: number;
  /** Seconds of audio in each yielded chunk. */
  readonly ttsChunkSeconds: number;
  readonly transcript: string;
  readonly reply: string;
}

/** Three sentences, about sixty words: a spoken answer of the length a real turn gives. */
export const SCRIPTED_REPLY = [
  'That chapter opens with a quiet morning, and the narrator takes a while to introduce the household before anything much happens.',
  'Our heroine is bored and restless, which is why the first strange thing she notices pulls her so far from an ordinary afternoon.',
  'By the end of the scene she has decided to follow it, and there is no turning back.',
].join(' ');

export const DEFAULT_SCRIPT: CalVoiceScript = {
  sttMs: 600,
  modelFirstTokenMs: 300,
  modelTokensPerSecond: 30,
  ttsFirstByteMs: 200,
  ttsAudioSecondsPerChar: 1 / 15,
  ttsSpeedup: 5,
  ttsChunkSeconds: 1,
  transcript: 'Tell me about the first chapter.',
  reply: SCRIPTED_REPLY,
};

/** What the scripted steps saw, on the server's clock (epoch milliseconds, fractional). */
export interface ServerMark {
  readonly name: string;
  readonly at: number;
  readonly detail?: Record<string, number | string>;
}

type ModelStream = ReturnType<DeterministicFakeChatModel['stream']>;
type ModelFinal = Awaited<ReturnType<ModelStream['finalMessage']>>;

export const nowMs = (): number => performance.timeOrigin + performance.now();

const aborted = (signal: AbortSignal): Error => (signal.reason instanceof Error ? signal.reason : new Error('aborted'));

const sleep = (ms: number, signal?: AbortSignal): Promise<void> =>
  new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(aborted(signal));
    const timer = setTimeout(resolve, ms);
    signal?.addEventListener('abort', () => { clearTimeout(timer); reject(aborted(signal)); }, { once: true });
  });

/** Sleep until an absolute time, so a late timer does not push every later delta back. */
const sleepUntil = (at: number, signal?: AbortSignal): Promise<void> => sleep(Math.max(0, at - nowMs()), signal);

export const wordCount = (text: string): number => text.split(/\s+/).filter(Boolean).length;

/** Rough token count of one piece of text (about four characters a token), at least one. */
const tokensOf = (text: string): number => Math.max(1, Math.round(text.length / 4));

export const SAMPLE_RATE = 8000;
const BYTES_PER_SECOND = SAMPLE_RATE * 2;

/** One valid mono 16-bit WAV of `seconds`, a soft tone that swells and fades like a phrase. */
export function scriptedWav(seconds: number): Buffer {
  const samples = Math.max(1, Math.round(seconds * SAMPLE_RATE));
  const wav = Buffer.alloc(44 + samples * 2);
  wav.write('RIFF', 0);
  wav.writeUInt32LE(wav.length - 8, 4);
  wav.write('WAVEfmt ', 8);
  wav.writeUInt32LE(16, 16);
  wav.writeUInt16LE(1, 20);
  wav.writeUInt16LE(1, 22);
  wav.writeUInt32LE(SAMPLE_RATE, 24);
  wav.writeUInt32LE(BYTES_PER_SECOND, 28);
  wav.writeUInt16LE(2, 32);
  wav.writeUInt16LE(16, 34);
  wav.write('data', 36);
  wav.writeUInt32LE(samples * 2, 40);
  for (let i = 0; i < samples; i += 1) {
    const swell = 0.5 + 0.5 * Math.sin((2 * Math.PI * i) / (SAMPLE_RATE * 0.9));
    wav.writeInt16LE(Math.round(4000 * swell * Math.sin((2 * Math.PI * i * 220) / SAMPLE_RATE)), 44 + i * 2);
  }
  return wav;
}

/**
 * Patch the server's fakes to follow `script`; returns the marks they recorded and a function that
 * restores the originals. The text-to-speech patch is per `speak` call, so a reply spoken a
 * sentence at a time pays its first-byte time once per sentence, as a real provider does.
 */
export function installScriptedCalVoice(script: CalVoiceScript = DEFAULT_SCRIPT): { readonly marks: ServerMark[]; reset(): void; use(change: Partial<CalVoiceScript>): void; restore(): void } {
  const live: { -readonly [K in keyof CalVoiceScript]: CalVoiceScript[K] } = { ...script };
  const marks: ServerMark[] = [];
  const mark = (name: string, detail?: Record<string, number | string>) => { marks.push(detail ? { name, at: nowMs(), detail } : { name, at: nowMs() }); };
  // Saved and put back as they were: the originals are called on their own instances, never through these references.
  const originals = {
    // oxlint-disable-next-line typescript/unbound-method -- restored onto the same prototype, never called loose
    transcribe: FakeSttProvider.prototype.transcribe,
    // oxlint-disable-next-line typescript/unbound-method -- restored onto the same prototype, never called loose
    speak: FakeTtsProvider.prototype.speak,
    // oxlint-disable-next-line typescript/unbound-method -- restored onto the same prototype, never called loose
    stream: DeterministicFakeChatModel.prototype.stream,
  };
  let ttsCalls = 0;

  FakeSttProvider.prototype.transcribe = async function transcribe() {
    mark('stt.start');
    await sleep(live.sttMs);
    mark('stt.done');
    return { text: live.transcript, costUsd: 0 };
  };

  FakeTtsProvider.prototype.speak = async function* speak(text, options) {
    const call = ttsCalls++;
    mark('tts.call', { call, chars: text.length });
    const audioSeconds = text.length * live.ttsAudioSecondsPerChar;
    const wav = scriptedWav(audioSeconds);
    const chunkBytes = Math.max(2, Math.round(live.ttsChunkSeconds * BYTES_PER_SECOND) & ~1);
    const startedAt = nowMs();
    await sleep(live.ttsFirstByteMs, options.signal).catch(() => undefined);
    let sent = 0;
    for (let offset = 0; offset < wav.length && !options.signal.aborted; offset += chunkBytes) {
      const chunk = wav.subarray(offset, Math.min(wav.length, offset + chunkBytes));
      if (offset === 0) mark('tts.firstByte', { call });
      yield chunk;
      sent += chunk.length;
      // Synthesis runs `ttsSpeedup` times faster than the audio plays: this chunk's seconds of sound take 1/speedup of that to make.
      const due = startedAt + live.ttsFirstByteMs + ((sent / BYTES_PER_SECOND) / live.ttsSpeedup) * 1000;
      await sleepUntil(due, options.signal).catch(() => undefined);
    }
    mark('tts.done', { call, bytes: sent, audioSeconds: Number(audioSeconds.toFixed(3)) });
  };

  DeterministicFakeChatModel.prototype.stream = function stream(_params: Parameters<DeterministicFakeChatModel['stream']>[0], options?: { signal?: AbortSignal }): ModelStream {
    mark('model.start');
    const listeners: ((delta: string) => void)[] = [];
    const signal = options?.signal;
    const words = live.reply.split(/(?<=\s)/);
    const final = (async () => {
      const startedAt = nowMs();
      await sleepUntil(startedAt + live.modelFirstTokenMs, signal);
      let tokens = 0;
      for (const [index, word] of words.entries()) {
        // A word's tokens take their share of a second; the first word goes out at the first-token time.
        if (index > 0) await sleepUntil(startedAt + live.modelFirstTokenMs + (tokens / live.modelTokensPerSecond) * 1000, signal);
        if (index === 0) mark('model.firstDelta');
        listeners.forEach((listener) => listener(word));
        tokens += tokensOf(word);
      }
      // The last word's own tokens take their time too, so the whole reply lasts first-token time plus tokens / rate.
      await sleepUntil(startedAt + live.modelFirstTokenMs + (tokens / live.modelTokensPerSecond) * 1000, signal);
      mark('model.done', { tokens });
      return {
        content: [{ type: 'text', text: live.reply, citations: null }] as unknown as ModelFinal['content'],
        stop_reason: 'end_turn' as const,
        usage: { input_tokens: 10, output_tokens: tokens } as ModelFinal['usage'],
      };
    })();
    // A turn called off rejects the final message; nothing else waits on it, so keep that from being an unhandled rejection.
    final.catch(() => undefined);
    return { on: (_event: 'text', listener: (delta: string) => void) => { listeners.push(listener); }, finalMessage: () => final };
  };

  return {
    marks,
    reset: () => { marks.length = 0; ttsCalls = 0; },
    /** Change the script for the turns that follow (the harness shortens the reply for a measurement that does not depend on it). */
    use: (change) => { Object.assign(live, change); },
    restore: () => {
      FakeSttProvider.prototype.transcribe = originals.transcribe;
      FakeTtsProvider.prototype.speak = originals.speak;
      DeterministicFakeChatModel.prototype.stream = originals.stream;
    },
  };
}
