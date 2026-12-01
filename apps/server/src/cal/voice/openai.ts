import { ProviderCall, DEFAULT_STT_TIMEOUT_MS, DEFAULT_TTS_TIMEOUT_MS, defaultFetch, statusFailure, streamedWithin } from './provider-call';
import { type SpeakOptions, type SttOptions, type SttProvider, type SttResult, type TtsProvider, type TtsVoice } from './types';

type Fetch = typeof fetch;

/** USD per minute of audio sent to gpt-transcribe (D280), checked 2026-11-28. */
const STT_PRICE_PER_MINUTE = 0.0045;
/** $ per 1M characters synthesised (tts-1), checked 2026-10-28. */
const TTS_PRICE_PER_1M_CHARS = 15;

export class OpenAiSttProvider implements SttProvider {
  readonly name = 'openai';
  readonly model = 'gpt-transcribe';
  readonly estimatedCostUsdPerMinute = STT_PRICE_PER_MINUTE;

  private readonly fetchImpl: Fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    options: { readonly fetchImpl?: Fetch; readonly timeoutMs?: number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_STT_TIMEOUT_MS;
  }

  async transcribe(audio: Uint8Array, mimeType: string, options?: SttOptions): Promise<SttResult> {
    const form = new FormData();
    form.append('model', this.model);
    form.append('file', new Blob([audio], { type: mimeType }), `audio.${extFor(mimeType)}`);
    const call = new ProviderCall('stt', 'OpenAI STT', this.timeoutMs, options?.signal);
    try {
      const body = await call.within(async () => {
        const res = await this.fetchImpl('https://api.openai.com/v1/audio/transcriptions', { method: 'POST', headers: { authorization: `Bearer ${this.apiKey}` }, body: form, signal: call.signal });
        if (!res.ok) throw statusFailure('stt', 'OpenAI STT', res.status, await res.text());
        return (await res.json()) as { text: string };
      }, options?.timeoutMs);
      const minutes = (options?.durationSeconds ?? audio.byteLength / 16_000) / 60;
      return { text: body.text, costUsd: minutes * this.estimatedCostUsdPerMinute };
    } finally {
      call.dispose();
    }
  }
}

export class OpenAiTtsProvider implements TtsProvider {
  readonly name = 'openai';
  readonly model = 'tts-1';
  readonly outputMimeType = 'audio/mpeg';

  private readonly fetchImpl: Fetch;
  private readonly timeoutMs: number;

  constructor(
    private readonly apiKey: string,
    readonly voice = 'alloy',
    options: { readonly fetchImpl?: Fetch; readonly timeoutMs?: number } = {},
  ) {
    this.fetchImpl = options.fetchImpl ?? defaultFetch;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_TTS_TIMEOUT_MS;
  }

  /** OpenAI has no narrator voices: a narrator's ElevenLabs voice is not one it can speak (D223). */
  accepts(voice: TtsVoice): boolean {
    return voice.kind === 'cal';
  }

  async *speak(text: string, { signal, firstAudioTimeoutMs }: SpeakOptions): AsyncIterable<Uint8Array> {
    const call = new ProviderCall('tts', 'OpenAI TTS', this.timeoutMs, signal);
    try {
      yield* streamedWithin(
        call,
        async () => {
          const answer = await this.fetchImpl('https://api.openai.com/v1/audio/speech', {
            method: 'POST',
            signal: call.signal,
            headers: { authorization: `Bearer ${this.apiKey}`, 'content-type': 'application/json' },
            body: JSON.stringify({ model: this.model, voice: this.voice, input: text, response_format: 'mp3' }),
          });
          if (!answer.ok || !answer.body) throw statusFailure('tts', 'OpenAI TTS', answer.status, answer.ok ? '' : await answer.text());
          return answer.body;
        },
        firstAudioTimeoutMs,
      );
    } finally {
      call.dispose();
    }
  }
}

export function openAiCostPerChar(): number {
  return TTS_PRICE_PER_1M_CHARS / 1_000_000;
}

function extFor(mimeType: string): string {
  if (mimeType.includes('webm')) return 'webm';
  if (mimeType.includes('wav')) return 'wav';
  if (mimeType.includes('mp4') || mimeType.includes('m4a')) return 'm4a';
  if (mimeType.includes('ogg')) return 'ogg';
  return 'mp3';
}
