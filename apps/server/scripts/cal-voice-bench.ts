#!/usr/bin/env -S tsx
/**
 * Measures voice-pipeline latency for real STT/TTS providers (D167): synthesises a short reply
 * with each TTS provider (time to first audio byte, total synthesis time, for a ~40-word reply —
 * about what Cal says after a typical question), then feeds that same synthesised clip back
 * through each STT provider (time to transcript, and whether the transcript roughly matches the
 * spoken text) — a realistic round trip without needing a microphone or a pre-recorded fixture.
 *
 * Run on a development host with real keys piped through the environment, never argv:
 *
 *   cat <<'EOF' | ssh <dev-host> 'bash -s'
 *   export ELEVENLABS_API_KEY='...'
 *   export OPENAI_API_KEY='...'
 *   cd ~/book-club && pnpm --filter @bookclub/server exec tsx scripts/cal-voice-bench.ts
 *   EOF
 *
 * Prints one line per provider pair and nothing else; never logs a key.
 *
 * `--models [--out FILE]` instead times ElevenLabs' text-to-speech models on Cal's own voice and
 * settings, changing only the model (D354): `eleven_flash_v2_5` (Cal's) against `eleven_multilingual_v2`
 * (a narrator's, D223), on a sentence of about sixty characters and a reply of about a hundred and
 * eighty, three runs each, the models taking turns. It prints a table and, with --out, writes the runs.
 */
import { writeFileSync } from 'node:fs';
import { loadConfig } from '../src/config';
import { ElevenLabsSttProvider, ElevenLabsTtsProvider } from '../src/cal/voice/elevenlabs';
import { OpenAiSttProvider, OpenAiTtsProvider } from '../src/cal/voice/openai';
import { type SttProvider, type TtsProvider } from '../src/cal/voice/types';

// Cal's default voice, read from the server's own configuration so the two cannot drift apart.
const DEFAULT_VOICE_ID = loadConfig({}).ELEVENLABS_VOICE_ID;

const SAMPLE_REPLY =
  "The Caterpillar asks Alice who she is, and she admits she hardly knows any more, since she has " +
  'changed so many times that day. He seems unimpressed, and tells her to explain herself.';

interface Timing {
  readonly ttfbMs: number;
  readonly totalMs: number;
  readonly bytes: number;
}

async function timeSpeak(tts: TtsProvider, text: string): Promise<{ timing: Timing; audio: Uint8Array }> {
  const started = performance.now();
  let ttfbMs = -1;
  let bytes = 0;
  const chunks: Uint8Array[] = [];
  const controller = new AbortController();
  for await (const chunk of tts.speak(text, { signal: controller.signal })) {
    if (ttfbMs < 0) ttfbMs = performance.now() - started;
    bytes += chunk.byteLength;
    chunks.push(chunk);
  }
  const totalMs = performance.now() - started;
  const audio = new Uint8Array(bytes);
  let offset = 0;
  for (const c of chunks) {
    audio.set(c, offset);
    offset += c.byteLength;
  }
  return { timing: { ttfbMs, totalMs, bytes }, audio };
}

async function timeTranscribe(stt: SttProvider, audio: Uint8Array, mimeType: string): Promise<{ ms: number; text: string }> {
  const started = performance.now();
  const result = await stt.transcribe(audio, mimeType);
  return { ms: performance.now() - started, text: result.text };
}

function similarity(a: string, b: string): number {
  const words = (s: string) => new Set(s.toLowerCase().match(/[a-z']+/g) ?? []);
  const wa = words(a);
  const wb = words(b);
  const shared = [...wa].filter((w) => wb.has(w)).length;
  return wa.size === 0 ? 0 : shared / wa.size;
}

async function run(): Promise<void> {
  const elevenKey = process.env.ELEVENLABS_API_KEY;
  const openaiKey = process.env.OPENAI_API_KEY;
  // Cal's default voice (config.ts, ELEVENLABS_VOICE_ID).
  const voiceId = process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;

  const providers: { label: string; stt: SttProvider; tts: TtsProvider }[] = [];
  if (elevenKey) providers.push({ label: 'ElevenLabs', stt: new ElevenLabsSttProvider(elevenKey), tts: new ElevenLabsTtsProvider(elevenKey, voiceId) });
  if (openaiKey) providers.push({ label: 'OpenAI', stt: new OpenAiSttProvider(openaiKey), tts: new OpenAiTtsProvider(openaiKey) });

  if (providers.length === 0) {
    console.log('No voice provider keys found in the environment (ELEVENLABS_API_KEY / OPENAI_API_KEY). Nothing to measure.');
    return;
  }

  console.log(`cal-voice-bench: ${providers.length} provider(s), sample reply: ${SAMPLE_REPLY.length} chars\n`);
  for (const p of providers) {
    try {
      const { timing: ttsTiming, audio } = await timeSpeak(p.tts, SAMPLE_REPLY);
      const { ms: sttMs, text } = await timeTranscribe(p.stt, audio, p.tts.outputMimeType);
      const fidelity = Math.round(similarity(SAMPLE_REPLY, text) * 100);
      console.log(
        `${p.label.padEnd(10)} TTS ttfb=${ttsTiming.ttfbMs.toFixed(0)}ms total=${ttsTiming.totalMs.toFixed(0)}ms (${ttsTiming.bytes}B)  ` +
          `STT total=${sttMs.toFixed(0)}ms fidelity=${fidelity}%  round-trip=${(ttsTiming.ttfbMs + sttMs).toFixed(0)}ms-to-first-byte+stt`,
      );
    } catch (err) {
      console.log(`${p.label.padEnd(10)} FAILED: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
}

const MODELS = ['eleven_flash_v2_5', 'eleven_multilingual_v2'] as const;
const MODEL_TEXTS = {
  sentence: 'The narrator takes a while to introduce the whole household.',
  reply: "That chapter opens with a quiet morning, and the narrator takes a while to introduce the household. Our heroine is bored and restless, so the first strange thing pulls her away.",
} as const;
const MODEL_RUNS = 3;

const median = (values: readonly number[]): number => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)] ?? Number.NaN;

/** The same request Cal's voice makes, with only the model changed: Cal's voice, settings and seed. */
async function compareModels(outFile: string | undefined): Promise<void> {
  const key = process.env.ELEVENLABS_API_KEY;
  if (!key) {
    console.log('ELEVENLABS_API_KEY is not set. Nothing to measure.');
    return;
  }
  const voiceId = process.env.ELEVENLABS_VOICE_ID || DEFAULT_VOICE_ID;
  const withModel = (modelId: string): typeof fetch => (input, init) => {
    const body = JSON.parse(typeof init?.body === 'string' ? init.body : '{}') as Record<string, unknown>;
    return fetch(input, { ...init, body: JSON.stringify({ ...body, model_id: modelId }) });
  };
  const runs: { model: string; text: string; chars: number; run: number; ttfbMs: number; totalMs: number; bytes: number }[] = [];
  for (let run = 1; run <= MODEL_RUNS; run += 1) {
    for (const [name, text] of Object.entries(MODEL_TEXTS)) {
      // The models take turns, and swap who goes first each round, so a slow minute does not fall on one of them.
      for (const model of run % 2 === 1 ? MODELS : [...MODELS].reverse()) {
        const { timing } = await timeSpeak(new ElevenLabsTtsProvider(key, voiceId, withModel(model)), text);
        runs.push({ model, text: name, chars: text.length, run, ...timing });
      }
    }
  }
  console.log(`ElevenLabs text-to-speech models, Cal's voice, ${MODEL_RUNS} runs each (median ms; first byte / whole clip)`);
  for (const [name, text] of Object.entries(MODEL_TEXTS)) {
    for (const model of MODELS) {
      const rows = runs.filter((r) => r.model === model && r.text === name);
      console.log(`${name.padEnd(9)} ${String(text.length).padStart(3)} chars  ${model.padEnd(24)} ttfb=${median(rows.map((r) => r.ttfbMs)).toFixed(0)}ms  total=${median(rows.map((r) => r.totalMs)).toFixed(0)}ms  runs ttfb=[${rows.map((r) => r.ttfbMs.toFixed(0)).join(',')}] total=[${rows.map((r) => r.totalMs.toFixed(0)).join(',')}]`);
    }
  }
  const chars = runs.reduce((sum, r) => sum + r.chars, 0);
  console.log(`characters synthesised: ${chars}`);
  if (outFile) writeFileSync(outFile, `${JSON.stringify({ measuredAtUtc: new Date().toISOString(), voice: 'Cal default', models: MODELS, texts: MODEL_TEXTS, charsSynthesised: chars, runs }, null, 2)}\n`);
}

const args = process.argv.slice(2);
if (args.includes('--models')) await compareModels(args.includes('--out') ? args[args.indexOf('--out') + 1] : undefined);
else await run();
