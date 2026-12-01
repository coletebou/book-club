import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Measurement harness (row L2) for the hands-free end-of-speech detector (speech-end.ts).
 *
 * The real `watchSpeechEnd` runs over 20 spoken questions (`speech-end-fixtures/`, made by
 * `scripts/make-speech-end-fixtures.mjs` from eSpeak NG's synthetic voices: no person's voice, nothing
 * paid for), each with the room's noise before and after it. A fake clock stands in for the browser's, and
 * a stand-in analyser hands the detector the latest 512 samples at 48 kHz (10.7 ms, what a real
 * AnalyserNode returns at that rate) when it asks, so the detector's own sampling, calibration and
 * thresholds decide the turn. The answer for each run is the moment it called the turn over, set against
 * where the speech really ended, which the fixture's manifest knows exactly.
 */

const DIR = path.resolve(import.meta.dirname, 'speech-end-fixtures');
const OUT_RATE = 48_000;
const LEAD_MS = 500;
const TAIL_MS = 2500;
/** The detector asks every 50 ms; where the first ask falls against the speech is not up to the speaker. */
const PHASES_MS = [0, 10, 20, 30, 40];
const ROOM_RMS = [0.003, 0.006, 0.01];

interface Fixture {
  id: string;
  text: string;
  pausesMs: number[];
  speech: { startMs: number; endMs: number }[];
  samples: Float32Array;
}

/** G.711 mu-law to linear, the format the fixtures are stored in. */
function decodeMuLaw(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  bytes.forEach((raw, i) => {
    const b = ~raw & 0xff;
    const magnitude = (((b & 0x0f) << 3) + 0x84) << ((b >> 4) & 7);
    out[i] = (b & 0x80 ? 0x84 - magnitude : magnitude - 0x84) / 32768;
  });
  return out;
}

function loadFixtures(): Fixture[] {
  const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8')) as {
    rate: number;
    utterances: Omit<Fixture, 'samples'>[];
  };
  expect(manifest.rate).toBe(8000);
  return manifest.utterances.map((u) => {
    const file = readFileSync(path.join(DIR, `${u.id}.wav`));
    return { ...u, samples: decodeMuLaw(file.subarray(file.indexOf('data') + 8)) };
  });
}

/** A repeatable stand-in for the room: the same noise on every run and machine. */
function room(length: number, rms: number, seed: number): Float32Array {
  let state = seed >>> 0;
  const uniform = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const out = new Float32Array(length);
  for (let i = 0; i < length; i += 1) out[i] = (uniform() + uniform() + uniform() + uniform() - 2) * Math.sqrt(3) * rms;
  return out;
}

/** What the microphone would carry: quiet room, the speech, quiet room, at 48 kHz. */
function signal(fixture: Fixture, index: number, phaseMs: number, gain: number): { audio: Float32Array; speechEndMs: number } {
  const lead = LEAD_MS + phaseMs;
  const speechMs = (fixture.samples.length * 1000) / 8000;
  const audio = room(Math.round(((lead + speechMs + TAIL_MS) * OUT_RATE) / 1000), ROOM_RMS[index % ROOM_RMS.length]!, 1000 + index);
  const first = Math.round((lead * OUT_RATE) / 1000);
  const step = 8000 / OUT_RATE;
  for (let i = 0; i < fixture.samples.length * (OUT_RATE / 8000); i += 1) {
    const at = i * step;
    const j = Math.floor(at);
    const next = fixture.samples[Math.min(j + 1, fixture.samples.length - 1)]!;
    audio[first + i]! += (fixture.samples[j]! * (1 - (at - j)) + next * (at - j)) * gain;
  }
  return { audio, speechEndMs: lead + fixture.speech[fixture.speech.length - 1]!.endMs };
}

interface Run {
  fixture: string;
  phaseMs: number;
  /** When the detector called the turn over, ms from the start of the audio; null if it never did. */
  endedAtMs: number | null;
  heard: boolean;
  speechEndMs: number;
  /** Speech still to come when it ended the turn (ms of voice, pauses not counted). */
  lostSpeechMs: number;
}

/** Runs the real detector, with `overrides` standing in for the named values of speech-end-config.ts. */
async function runAll(fixtures: Fixture[], overrides: Record<string, number> = {}, gain = 1): Promise<Run[]> {
  vi.resetModules();
  vi.doMock('./speech-end-config', async (original) => ({ ...(await original<Record<string, number>>()), ...overrides }));
  const { watchSpeechEnd } = await import('./speech-end');
  const runs: Run[] = [];
  for (const [index, fixture] of fixtures.entries()) {
    for (const phaseMs of PHASES_MS) {
      const { audio, speechEndMs } = signal(fixture, index, phaseMs, gain);
      const began = performance.now();
      let ended: { at: number; heard: boolean } | null = null;
      // The analyser, as the page's stub context hands it out: the 512 samples that ended at this moment.
      feed = (samples) => {
        const end = Math.floor(((performance.now() - began) * OUT_RATE) / 1000);
        samples.fill(0);
        samples.set(audio.subarray(Math.max(0, end - 512), end), Math.max(0, 512 - end));
      };
      const stop = watchSpeechEnd({} as MediaStream, (heard) => {
        ended ??= { at: performance.now() - began, heard };
      });
      const total = (audio.length * 1000) / OUT_RATE;
      while (ended === null && performance.now() - began < total + 1000) vi.advanceTimersByTime(10);
      stop();
      const lead = LEAD_MS + phaseMs;
      const endedAt: number | null = ended === null ? null : (ended as { at: number }).at;
      runs.push({
        fixture: fixture.id,
        phaseMs,
        endedAtMs: endedAt,
        heard: ended !== null && (ended as { heard: boolean }).heard,
        speechEndMs,
        lostSpeechMs:
          endedAt === null
            ? 0
            : fixture.speech.reduce((sum, s) => sum + Math.max(0, s.endMs + lead - Math.max(s.startMs + lead, endedAt)), 0),
      });
    }
  }
  return runs;
}

let feed: (samples: Float32Array) => void = () => {};

function summarise(runs: Run[]) {
  const cut = runs.filter((r) => r.endedAtMs !== null && r.endedAtMs < r.speechEndMs);
  const whole = runs.filter((r) => r.heard && r.endedAtMs !== null && r.endedAtMs >= r.speechEndMs);
  const air = whole.map((r) => r.endedAtMs! - r.speechEndMs).sort((a, b) => a - b);
  const at = (p: number) => air[Math.min(air.length - 1, Math.floor(p * air.length))] ?? null;
  return {
    runs: runs.length,
    cutRuns: cut.length,
    cutFixtures: [...new Set(cut.map((r) => r.fixture))].sort(),
    neverEnded: runs.filter((r) => r.endedAtMs === null).length,
    lostSpeechMsMean: Math.round(runs.reduce((s, r) => s + r.lostSpeechMs, 0) / runs.length),
    deadAirMs: { n: air.length, min: air[0] ?? null, median: at(0.5), p95: at(0.95), max: air.at(-1) ?? null, mean: Math.round(air.reduce((s, v) => s + v, 0) / (air.length || 1)) },
  };
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'setTimeout', 'clearTimeout', 'performance', 'Date'] });
  vi.stubGlobal(
    'AudioContext',
    class {
      createMediaStreamSource = () => ({ connect() {} });
      createAnalyser = () => ({ fftSize: 0, getFloatTimeDomainData: (samples: Float32Array) => feed(samples) });
      resume = vi.fn().mockResolvedValue(undefined);
      close = vi.fn().mockResolvedValue(undefined);
    },
  );
});

afterEach(() => {
  vi.doUnmock('./speech-end-config');
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('the fixtures', () => {
  it('are 20 spoken questions whose pauses run from 300 to 900 ms, and the manifest matches the audio', () => {
    const fixtures = loadFixtures();
    expect(fixtures).toHaveLength(20);
    const pauses = fixtures.flatMap((f) => f.pausesMs);
    expect(Math.min(...pauses)).toBe(300);
    expect(Math.max(...pauses)).toBe(900);
    expect(fixtures.filter((f) => f.pausesMs.length === 0)).toHaveLength(4);
    for (const f of fixtures) {
      const last = f.speech.at(-1)!;
      expect(Math.abs(last.endMs - (f.samples.length * 1000) / 8000)).toBeLessThanOrEqual(1);
      f.speech.slice(1).forEach((s, i) => expect(s.startMs - f.speech[i]!.endMs).toBe(f.pausesMs[i]));
      let loud = 0;
      for (const s of f.samples) loud = Math.max(loud, Math.abs(s));
      expect(loud).toBeGreaterThan(0.1);
    }
  });
});

describe('the detector as shipped (1000 ms of quiet ends a turn)', () => {
  it('ends a steady voice about a second after it stops, and waits out an 800 ms pause', async () => {
    // A control that does not depend on speech: 2 s of steady voice, 0.8 s of nothing, 1 s of steady voice.
    const control: Fixture = {
      id: 'control',
      text: '',
      pausesMs: [800],
      speech: [{ startMs: 0, endMs: 2000 }, { startMs: 2800, endMs: 3800 }],
      samples: Float32Array.from([...room(16_000, 0.15, 7), ...new Float32Array(6400), ...room(8000, 0.15, 8)]),
    };
    const runs = await runAll([control]);
    const air = runs.map((r) => r.endedAtMs! - r.speechEndMs);
    expect(runs.every((r) => r.heard)).toBe(true);
    for (const a of air) {
      expect(a).toBeGreaterThan(950);
      expect(a).toBeLessThanOrEqual(1050);
    }
  });

  it('cuts a question short when quiet lasts longer than it waits, and a shorter wait cuts more of them', async () => {
    const fixtures = loadFixtures();
    const shipped = summarise(await runAll(fixtures));
    // Measured: 51 of the 100 runs end before the speech does, even though no pause is over 900 ms, because
    // the detector only counts 150 ms of unbroken loud samples as voice (see the L2 report).
    expect(shipped.cutRuns).toBeLessThanOrEqual(51);
    expect(shipped.deadAirMs.max).toBeLessThanOrEqual(1050);

    const sooner = await runAll(fixtures, { END_SILENCE_MS: 600 });
    expect(summarise(sooner).cutRuns).toBeGreaterThan(shipped.cutRuns);
    // A pause of 700 ms or more is longer than 600 ms plus a sampling step, so whatever the detector makes of
    // the voice, the turn is over before the person has finished: every run of those fixtures is cut.
    const long = new Set(fixtures.filter((f) => Math.max(...f.pausesMs, 0) >= 700).map((f) => f.id));
    expect(long.size).toBe(6);
    for (const r of sooner.filter((r) => long.has(r.fixture))) expect(r.endedAtMs!).toBeLessThan(r.speechEndMs);
  });
});

describe.skipIf(!process.env.SPEECH_END_REPORT)('the report', () => {
  it('sweeps the quiet that ends a turn, at three voice levels, and writes the numbers', async () => {
    const fixtures = loadFixtures();
    const sweep: Record<string, Record<string, unknown>> = {};
    for (const gain of [1, 0.6, 1.5]) {
      sweep[`level x${gain}`] = {};
      for (const ms of [1000, 900, 800, 700, 600, 500, 400]) {
        const runs = await runAll(fixtures, { END_SILENCE_MS: ms }, gain);
        const perFixture = fixtures.map((f) => {
          const own = runs.filter((r) => r.fixture === f.id);
          return {
            id: f.id,
            longestPauseMs: Math.max(0, ...f.pausesMs),
            cut: own.filter((r) => r.endedAtMs !== null && r.endedAtMs < r.speechEndMs).length,
            never: own.filter((r) => r.endedAtMs === null).length,
            deadAirMs: own.map((r) => (r.endedAtMs === null ? null : r.endedAtMs - r.speechEndMs)),
          };
        });
        sweep[`level x${gain}`]![String(ms)] = { ...summarise(runs), perFixture };
      }
    }
    writeFileSync(process.env.SPEECH_END_REPORT!, `${JSON.stringify({ trialsPerCell: fixtures.length * PHASES_MS.length, phasesMs: PHASES_MS, sweep }, null, 1)}\n`);
  }, 300_000);
});
