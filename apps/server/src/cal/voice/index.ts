import path from 'node:path';
import { type Config } from '../../config';
import { ElevenLabsSttProvider, ElevenLabsTtsProvider } from './elevenlabs';
import { FakeSttProvider, FakeTtsProvider } from './fake';
import { OpenAiSttProvider, OpenAiTtsProvider } from './openai';
import { ResilientSttProvider, ResilientTtsProvider } from './resilient';
import { CachedTtsProvider } from './tts-cache';
import { type SttProvider, type TtsProvider } from './types';

export * from './types';

type SpeechProvider = Config['CAL_STT_PROVIDER'];
type RealProvider = Exclude<SpeechProvider, 'fake'>;

function speechApiKey(config: Config, provider: RealProvider): string | undefined {
  return provider === 'elevenlabs' ? config.ELEVENLABS_API_KEY : config.OPENAI_API_KEY;
}

export function speechProviderAvailable(config: Config, provider: SpeechProvider): boolean {
  return provider === 'fake' || !!speechApiKey(config, provider);
}

/**
 * The second provider of a stage (D358), when there is one: the operator named it, it is a real provider other
 * than the first, and it has a key. The privacy policy and the consent members give are written from this too, so what
 * is told matches what is sent.
 */
export function speechFallbackFor(config: Config, stage: 'stt' | 'tts'): RealProvider | null {
  const first = stage === 'stt' ? config.CAL_STT_PROVIDER : config.CAL_TTS_PROVIDER;
  const named = stage === 'stt' ? config.CAL_STT_FALLBACK_PROVIDER : config.CAL_TTS_FALLBACK_PROVIDER;
  if (first === 'fake' || named === 'none' || named === first || !speechApiKey(config, named)) return null;
  return named;
}

function sttFor(config: Config, provider: SpeechProvider): SttProvider | null {
  if (provider === 'fake') return new FakeSttProvider();
  const key = speechApiKey(config, provider);
  if (!key) return null;
  const timeoutMs = config.CAL_STT_TIMEOUT_SECONDS * 1000;
  return provider === 'elevenlabs' ? new ElevenLabsSttProvider(key, { timeoutMs }) : new OpenAiSttProvider(key, { timeoutMs });
}

/** Speech-to-text: the configured provider, asked once more after a failure worth it, then the named second provider (D358). */
export function sttProviderFor(config: Config): SttProvider | null {
  const first = sttFor(config, config.CAL_STT_PROVIDER);
  if (!first || config.CAL_STT_PROVIDER === 'fake') return first;
  const second = speechFallbackFor(config, 'stt');
  return new ResilientSttProvider(first, second ? sttFor(config, second) : null, { budgetMs: config.CAL_STT_TIMEOUT_SECONDS * 1000 });
}

/** One provider's text-to-speech, behind the spoken-reply cache unless CAL_TTS_CACHE_MB is 0 (D223). Each provider keeps its own copies: the key names the provider. */
function ttsFor(config: Config, provider: SpeechProvider): TtsProvider | null {
  let inner: TtsProvider;
  if (provider === 'fake') inner = new FakeTtsProvider();
  else {
    const key = speechApiKey(config, provider);
    if (!key) return null;
    const timeoutMs = config.CAL_TTS_TIMEOUT_SECONDS * 1000;
    inner = provider === 'elevenlabs' ? new ElevenLabsTtsProvider(key, config.ELEVENLABS_VOICE_ID, undefined, timeoutMs) : new OpenAiTtsProvider(key, undefined, { timeoutMs });
  }
  if (config.CAL_TTS_CACHE_MB <= 0) return inner;
  return new CachedTtsProvider(inner, path.join(config.dataDir, 'derived', 'tts-cache'), {
    maxBytes: config.CAL_TTS_CACHE_MB * 1024 * 1024,
    maxAgeMs: config.CAL_TTS_CACHE_DAYS * 86_400_000,
    // D346: the disk key already includes the provider, so select its actual voice here.
    calVoiceId: inner instanceof OpenAiTtsProvider ? inner.voice : provider === 'elevenlabs' ? config.ELEVENLABS_VOICE_ID : 'fake',
  });
}

/** One provider per resolved configuration, so its cache's pruning clock is shared across turns. */
const ttsProviders = new WeakMap<Config, TtsProvider | null>();

/** The server's text-to-speech, behind the spoken-reply cache unless CAL_TTS_CACHE_MB is 0 (D223). */
export function ttsProviderFor(config: Config): TtsProvider | null {
  if (ttsProviders.has(config)) return ttsProviders.get(config)!;
  const first = ttsFor(config, config.CAL_TTS_PROVIDER);
  const second = speechFallbackFor(config, 'tts');
  // The fake provider never fails, so it is left bare; the real ones are asked again and backed up (D358).
  const provider = first && config.CAL_TTS_PROVIDER !== 'fake' ? new ResilientTtsProvider(first, second ? ttsFor(config, second) : null, { budgetMs: config.CAL_TTS_TIMEOUT_SECONDS * 1000 }) : first;
  ttsProviders.set(config, provider);
  return provider;
}
