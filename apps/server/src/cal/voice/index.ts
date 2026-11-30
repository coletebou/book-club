import path from 'node:path';
import { type Config } from '../../config';
import { ElevenLabsSttProvider, ElevenLabsTtsProvider } from './elevenlabs';
import { FakeSttProvider, FakeTtsProvider } from './fake';
import { OpenAiSttProvider, OpenAiTtsProvider } from './openai';
import { CachedTtsProvider } from './tts-cache';
import { type SttProvider, type TtsProvider } from './types';

export * from './types';

type SpeechProvider = Config['CAL_STT_PROVIDER'];

function speechApiKey(config: Config, provider: Exclude<SpeechProvider, 'fake'>): string | undefined {
  return provider === 'elevenlabs' ? config.ELEVENLABS_API_KEY : config.OPENAI_API_KEY;
}

export function speechProviderAvailable(config: Config, provider: SpeechProvider): boolean {
  return provider === 'fake' || !!speechApiKey(config, provider);
}

export function sttProviderFor(config: Config): SttProvider | null {
  const provider = config.CAL_STT_PROVIDER;
  if (provider === 'fake') return new FakeSttProvider();
  const key = speechApiKey(config, provider);
  if (!key) return null;
  return provider === 'elevenlabs' ? new ElevenLabsSttProvider(key) : new OpenAiSttProvider(key);
}

function uncachedTtsProviderFor(config: Config): TtsProvider | null {
  const provider = config.CAL_TTS_PROVIDER;
  if (provider === 'fake') return new FakeTtsProvider();
  const key = speechApiKey(config, provider);
  if (!key) return null;
  return provider === 'elevenlabs' ? new ElevenLabsTtsProvider(key, config.ELEVENLABS_VOICE_ID) : new OpenAiTtsProvider(key);
}

/** One provider per resolved configuration, so its cache's pruning clock is shared across turns. */
const ttsProviders = new WeakMap<Config, TtsProvider | null>();

/** The server's text-to-speech, behind the spoken-reply cache unless CAL_TTS_CACHE_MB is 0 (D223). */
export function ttsProviderFor(config: Config): TtsProvider | null {
  if (ttsProviders.has(config)) return ttsProviders.get(config)!;
  const inner = uncachedTtsProviderFor(config);
  const provider =
    inner && config.CAL_TTS_CACHE_MB > 0
      ? new CachedTtsProvider(inner, path.join(config.dataDir, 'derived', 'tts-cache'), {
          maxBytes: config.CAL_TTS_CACHE_MB * 1024 * 1024,
          maxAgeMs: config.CAL_TTS_CACHE_DAYS * 86_400_000,
          // D346: the disk key already includes the provider, so select its actual voice here.
          calVoiceId: inner instanceof OpenAiTtsProvider ? inner.voice : config.CAL_TTS_PROVIDER === 'elevenlabs' ? config.ELEVENLABS_VOICE_ID : 'fake',
        })
      : inner;
  ttsProviders.set(config, provider);
  return provider;
}
