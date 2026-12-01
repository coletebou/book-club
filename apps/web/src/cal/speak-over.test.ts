import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { watchSpeakOver } from './speak-over';

/**
 * Measurement harness (row Q3) for speaking over Cal in hands-free mode (D361).
 *
 * The real `watchSpeakOver` runs over microphone signals built from `speak-over-fixtures/` (made by
 * `scripts/make-speak-over-fixtures.mjs` from eSpeak NG's synthetic voices: no person's voice, nothing paid for).
 * A run's microphone carries the room's noise (seeded), Cal's reply leaking in through a seeded room response
 * (a direct path after a delay, and 24 decaying reflections over the next 250 ms, at a leak level in dB below what
 * is played), and, in a listener run, the listener's voice from a known moment. A fake clock stands in for the
 * browser's and stand-in analysers hand the detector the 512 samples (at 48 kHz, 10.7 ms) that ended when it asks, so
 * the detector's own sampling and thresholds decide. The truth of each run (when the listener began) is known to
 * the sample. Cal's reference is what a page reads from his player, with no delay; in "flag" mode the player
 * cannot be read and only its running is known.
 *
 * Leak levels are the part this cannot know: 20 to 40 dB below what is played is what a working echo canceller
 * leaves on a laptop; the runs below go up to -8 dB, a poor one (a phone on its loudspeaker, a canceller that has
 * not converged), and the sweep goes further. No real room, speaker or voice was measured.
 */

const DIR = path.resolve(import.meta.dirname, 'speak-over-fixtures');
const RATE = 8000;
const OUT_RATE = 48_000;
/** The detector asks every 50 ms; where the first ask falls against the speech is not the speaker's to time. */
const PHASES_MS = [0, 15, 30];

interface Clip { id: string; level: number; samples: Float32Array; text: string }

function decodeMuLaw(bytes: Uint8Array): Float32Array {
  const out = new Float32Array(bytes.length);
  bytes.forEach((raw, i) => {
    const b = ~raw & 0xff;
    const magnitude = (((b & 0x0f) << 3) + 0x84) << ((b >> 4) & 7);
    out[i] = (b & 0x80 ? 0x84 - magnitude : magnitude - 0x84) / 32768;
  });
  return out;
}

function loadClips(): { cal: Clip[]; listener: Clip[] } {
  const manifest = JSON.parse(readFileSync(path.join(DIR, 'manifest.json'), 'utf8')) as {
    rate: number;
    cal: Omit<Clip, 'samples'>[];
    listener: Omit<Clip, 'samples'>[];
  };
  expect(manifest.rate).toBe(RATE);
  const load = (clip: Omit<Clip, 'samples'>): Clip => {
    const file = readFileSync(path.join(DIR, `${clip.id}.wav`));
    return { ...clip, samples: decodeMuLaw(file.subarray(file.indexOf('data') + 8)) };
  };
  return { cal: manifest.cal.map(load), listener: manifest.listener.map(load) };
}

/** A repeatable stand-in for chance: the same numbers on every run and machine. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Scenario {
  name: string;
  cal: number;
  leakDb: number;
  delayMs: number;
  roomRms: number;
  /** When Cal's reply begins, ms after the question ended (the monitor starts then). */
  calStartMs: number;
  /** The listener: which phrase, when it begins (ms after the monitor starts), and a gain on its stored level. */
  listener?: { clip: number; onsetMs: number; gain?: number; /** Move the onset on to where Cal is loud (default), or keep it. */ snap?: boolean };
  seed: number;
}

/**
 * Where a listener's voice becomes audible, ms from the start of its clip: the end of the first 50 ms whose rms is 0.03 or more.
 * eSpeak leads some words ("Stop", "Skip", "Sorry") with a fricative or a stop closure of 0.005 to 0.02 rms that lasts up to
 * 400 ms, which no detector can tell from a room; the latency below is counted from this audible onset, and the strict one
 * (the first sample over 1% of full scale) is reported beside it.
 */
function audibleLeadMs(voice: Float32Array): number {
  const w = 400;
  for (let i = 0; i + w <= voice.length; i += 40) {
    let energy = 0;
    for (let j = i; j < i + w; j += 1) energy += voice[j]! * voice[j]!;
    if (Math.sqrt(energy / w) >= 0.03) return ((i + w) * 1000) / RATE;
  }
  return 0;
}

interface Built {
  mic: Float32Array;
  reference: Float32Array;
  /** Where Cal's audio plays (ms), as the player's running says. */
  calFromMs: number;
  calToMs: number;
  /** When the listener's voice becomes audible (see `audibleLeadMs`), ms after the monitor started. */
  onsetMs: number | null;
  /** When the clip's first sample over 1% of full scale begins, which is earlier. */
  strictOnsetMs: number | null;
  totalMs: number;
}

const TAIL_MS = 600;

function build(clips: ReturnType<typeof loadClips>, s: Scenario): Built {
  const cal = clips.cal[s.cal]!.samples;
  const total = Math.round(((s.calStartMs + (cal.length * 1000) / RATE + TAIL_MS) * RATE) / 1000);
  const rand = random(s.seed);
  const gauss = () => (rand() + rand() + rand() + rand() - 2) * Math.sqrt(3);
  const mic = new Float32Array(total);
  for (let i = 0; i < total; i += 1) mic[i] = gauss() * s.roomRms;
  const reference = new Float32Array(total);
  const start = Math.round((s.calStartMs * RATE) / 1000);
  reference.set(cal, start);

  // The room: a direct path after the delay, then 24 reflections that fall away over 250 ms, scaled so the room
  // returns the level asked for (the energy gain of the response is the leak squared).
  const taps: { at: number; gain: number }[] = [{ at: Math.round((s.delayMs * RATE) / 1000), gain: 1 }];
  for (let k = 0; k < 24; k += 1) {
    const at = Math.round(((s.delayMs + 5 + rand() * 250) * RATE) / 1000);
    taps.push({ at, gain: (rand() < 0.5 ? -1 : 1) * 0.6 * Math.exp((-3 * (at / RATE - s.delayMs / 1000)) / 0.25) });
  }
  const norm = Math.sqrt(taps.reduce((sum, t) => sum + t.gain * t.gain, 0));
  const leak = 10 ** (s.leakDb / 20) / norm;
  for (const t of taps) for (let i = 0; i < cal.length && start + i + t.at < total; i += 1) mic[start + i + t.at]! += cal[i]! * t.gain * leak;

  let onsetMs: number | null = null;
  let strictOnsetMs: number | null = null;
  if (s.listener) {
    const voice = clips.listener[s.listener.clip]!.samples;
    let at = s.listener.onsetMs;
    // Where Cal is loud: each of his next three 100 ms is at least 0.07 rms (his speech runs near 0.15, with gaps between words).
    const loud = (ms: number) =>
      [0, 100, 200].every((offset) => {
        const part = reference.subarray(Math.round(((ms + offset) * RATE) / 1000), Math.round(((ms + offset + 100) * RATE) / 1000));
        return part.length > 0 && Math.sqrt(part.reduce((sum, x) => sum + x * x, 0) / part.length) >= 0.07;
      });
    if (s.listener.snap !== false) while (!loud(at) && at < s.calStartMs + (cal.length * 1000) / RATE - 600) at += 10;
    const lead = audibleLeadMs(voice);
    const from = Math.round(((at - lead) * RATE) / 1000);
    s.listener.onsetMs = at;
    strictOnsetMs = at - lead;
    for (let i = 0; i < voice.length && from + i < total; i += 1) mic[from + i]! += voice[i]! * (s.listener.gain ?? 1);
    onsetMs = s.listener.onsetMs;
  }
  return { mic, reference, calFromMs: s.calStartMs, calToMs: s.calStartMs + (cal.length * 1000) / RATE, onsetMs, strictOnsetMs, totalMs: (total * 1000) / RATE };
}

/** The samples at 48 kHz that ended at `ms`, from an 8 kHz signal, as many as `into` holds. */
function window512(signal: Float32Array, ms: number, into: Float32Array): void {
  const end = Math.floor((ms * OUT_RATE) / 1000);
  const n = into.length;
  for (let i = 0; i < n; i += 1) {
    const at = ((end - n + i) * RATE) / OUT_RATE;
    if (at < 0 || at >= signal.length - 1) { into[i] = 0; continue; }
    const j = Math.floor(at);
    into[i] = signal[j]! * (1 - (at - j)) + signal[j + 1]! * (at - j);
  }
}

interface Rig { feeds: Map<object, Float32Array>; clock: () => number }
let rig: Rig;

class FakeAnalyser {
  fftSize = 0;
  source: object | null = null;
  getFloatTimeDomainData(samples: Float32Array) {
    const signal = this.source ? rig.feeds.get(this.source) : undefined;
    if (signal) window512(signal, rig.clock(), samples);
    else samples.fill(0);
  }
}
class FakeContext {
  createAnalyser = () => new FakeAnalyser();
  createMediaStreamSource = (stream: object) => ({ connect(analyser: FakeAnalyser) { analyser.source = stream; } });
  resume = vi.fn().mockResolvedValue(undefined);
  close = vi.fn().mockResolvedValue(undefined);
}

interface Result {
  /** ms after the monitor started that speech was called, or null. */
  firedAtMs: number | null;
  latencyMs: number | null;
  /** The same, counted from the clip's first sample over 1% of full scale. */
  strictLatencyMs: number | null;
  onsetMs: number | null;
}

/** Runs the real watcher over a built scenario. `reference: false` is a player the page cannot read. */
function run(built: Built, phaseMs: number, reference: boolean): Result {
  const micStream = {};
  const refStream = { getAudioTracks: () => [{}] };
  rig = { feeds: new Map([[micStream, built.mic], [refStream, built.reference]]), clock: () => performance.now() - began + phaseMs };
  const player = {
    get paused() { return !(rig.clock() >= built.calFromMs && rig.clock() < built.calToMs); },
    ended: false,
    ...(reference ? { captureStream: () => refStream } : {}),
  } as unknown as HTMLMediaElement;
  const began = performance.now();
  let firedAt: number | null = null;
  const watcher = watchSpeakOver(micStream as MediaStream, () => [player], () => { firedAt ??= rig.clock(); });
  while (firedAt === null && rig.clock() < built.totalMs) vi.advanceTimersByTime(10);
  watcher.stop();
  return { firedAtMs: firedAt, latencyMs: firedAt === null || built.onsetMs === null ? null : firedAt - built.onsetMs, strictLatencyMs: firedAt === null || built.strictOnsetMs === null ? null : firedAt - built.strictOnsetMs, onsetMs: built.onsetMs };
}

/** The rule a plain detector would use here: the shipped hands-free speech test (D273), a sustained level, with no idea what Cal is playing. */
function naive(built: Built, phaseMs: number): number | null {
  const frame = new Float32Array(512); // the shipped detector's own window (D273)
  let run = 0;
  for (let ms = phaseMs + 350; ms < built.totalMs; ms += 50) {
    window512(built.mic, ms, frame);
    let energy = 0;
    for (const sample of frame) energy += sample * sample;
    run = Math.sqrt(energy / 512) > 0.035 ? run + 1 : 0;
    if (run >= 3) return ms;
  }
  return null;
}

const ECHO_LEAK_DB = [-8, -10, -12, -14, -16, -18, -20, -22, -24, -26];
const DELAYS_MS = [40, 60, 80, 100, 120, 50, 70, 90, 110, 30];
const ROOM_RMS = [0.003, 0.006, 0.01];
/** Pairs of listener phrase and how far into Cal's reply it begins; the quieter voices are set against the milder leaks. */
const OVER = [
  { clip: 8, onset: 1200 }, // loud, over a poor canceller
  { clip: 4, onset: 2200 },
  { clip: 2, onset: 3100 },
  { clip: 9, onset: 4000 },
  { clip: 0, onset: 1800 },
  { clip: 3, onset: 2600 },
  { clip: 7, onset: 3500 },
  { clip: 5, onset: 4400 },
  { clip: 1, onset: 2000 }, // "Stop", 384 ms long
  { clip: 6, onset: 3300 }, // the quietest voice, over the mildest leak
];

const scenarios = {
  echo: ECHO_LEAK_DB.map((leakDb, i): Scenario => ({
    name: `echo ${i + 1}`, cal: i, leakDb, delayMs: DELAYS_MS[i]!, roomRms: ROOM_RMS[i % 3]!, calStartMs: 1500 + (i % 4) * 500, seed: 100 + i,
  })),
  over: OVER.map((o, i): Scenario => {
    const calStartMs = 1500 + (i % 4) * 500;
    return {
      name: `over ${i + 1}`, cal: i, leakDb: ECHO_LEAK_DB[i]!, delayMs: DELAYS_MS[i]!, roomRms: ROOM_RMS[i % 3]!, calStartMs, seed: 200 + i,
      listener: { clip: o.clip, onsetMs: calStartMs + o.onset },
    };
  }),
  /** The listener speaks while Cal is still being written: nothing is playing yet. */
  wait: [0, 1].map((i): Scenario => ({
    name: `wait ${i + 1}`, cal: i, leakDb: -20, delayMs: 60, roomRms: 0.006, calStartMs: 4000, seed: 300 + i,
    listener: { clip: [3, 7][i]!, onsetMs: 1200 + i * 400, snap: false },
  })),
};

beforeEach(() => {
  vi.useFakeTimers();
  vi.stubGlobal('AudioContext', FakeContext);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('speaking over Cal (row Q3)', { timeout: 60_000 }, () => {
  const clips = loadClips();
  const report: Record<string, unknown> = {};

  it('keeps the fixtures honest: the listener begins while Cal is loud, and Cal has been playing long enough to be heard over', () => {
    for (const s of scenarios.over) {
      const built = build(clips, s);
      const from = Math.floor((built.onsetMs! * RATE) / 1000);
      const cal = built.reference.subarray(from, from + (RATE * 3) / 10);
      const rms = Math.sqrt(cal.reduce((sum, x) => sum + x * x, 0) / cal.length);
      expect(rms, s.name).toBeGreaterThan(0.07);
      expect(built.onsetMs! - built.calFromMs, s.name).toBeGreaterThanOrEqual(1200);
    }
    // The leak the room response makes is the level asked for, within a decibel and a half, against Cal's own rms.
    const s = scenarios.echo[4]!;
    const quiet = build(clips, { ...s, roomRms: 0 });
    const level = (x: Float32Array) => Math.sqrt(x.reduce((sum, v) => sum + v * v, 0) / x.length);
    const from = Math.floor((s.calStartMs * RATE) / 1000);
    const to = Math.floor((quiet.calToMs * RATE) / 1000);
    const db = 20 * Math.log10(level(quiet.mic.subarray(from, to)) / level(quiet.reference.subarray(from, to)));
    expect(Math.abs(db - s.leakDb)).toBeLessThan(1.5);
  });

  it.each([
    ['with the reference', true],
    ['with only whether the player runs', false],
  ])('stays silent through 10 replies of Cal leaking into the microphone at -8 to -26 dB, %s', (_label, reference) => {
    const rows = scenarios.echo.flatMap((s) => PHASES_MS.map((phase) => ({ s, phase, result: run(build(clips, s), phase, reference) })));
    report[`echo ${reference ? 'reference' : 'flag'}`] = rows.map((r) => ({ run: r.s.name, leakDb: r.s.leakDb, phase: r.phase, firedAtMs: r.result.firedAtMs }));
    expect(rows.filter((r) => r.result.firedAtMs !== null).map((r) => `${r.s.name} @${r.phase}: ${r.result.firedAtMs}`)).toEqual([]);
  });

  const over = (reference: boolean) => {
    const rows = scenarios.over.flatMap((s) => PHASES_MS.map((phase) => ({ s, phase, result: run(build(clips, s), phase, reference) })));
    report[`over ${reference ? 'reference' : 'flag'}`] = rows.map((r) => ({ run: r.s.name, leakDb: r.s.leakDb, phase: r.phase, onsetMs: r.result.onsetMs, firedAtMs: r.result.firedAtMs, latencyMs: r.result.latencyMs, strictLatencyMs: r.result.strictLatencyMs }));
    return rows.filter((r) => r.result.latencyMs === null || r.result.latencyMs > 300 || r.result.latencyMs < 0);
  };

  it('hears the listener within 300 ms of the voice becoming audible in 10 of 10 runs over Cal, with the reference', () => {
    expect(over(true).map((r) => `${r.s.name} @${r.phase}: ${r.result.latencyMs}`)).toEqual([]);
  });

  it('hears most of them when the page cannot read what Cal plays, and misses the ones a poor canceller leaves no room for', () => {
    // Measured: runs 1 and 2 (leaks of -8 and -10 dB, voices of 0.16 and 0.14 rms) are not heard at all in two or three of three phases,
    // and run 7 (the quietest voice, 0.05 rms) is heard 405 ms late in one. A voice over a leak that loud is the same level as the leak.
    const missed = over(false);
    expect([...new Set(missed.map((r) => r.s.name))].sort()).toEqual(['over 1', 'over 2', 'over 7']);
    expect(missed.filter((r) => !['over 1', 'over 2'].includes(r.s.name) && r.result.latencyMs === null)).toEqual([]);
  });

  it('hears a listener who speaks while the reply is still being written, with nothing playing', () => {
    const rows = scenarios.wait.flatMap((s) => PHASES_MS.map((phase) => run(build(clips, s), phase, true)));
    report.wait = rows;
    expect(rows.filter((r) => r.latencyMs === null || r.latencyMs < 0 || r.latencyMs > 300).map((r) => JSON.stringify(r))).toEqual([]);
  });

  it('would be fooled by the same leaks without the rule: a plain level test calls most of them a listener', () => {
    const fooled = scenarios.echo.filter((s) => naive(build(clips, s), 0) !== null);
    report.naive = { echoRunsCalledAListener: fooled.map((s) => s.name) };
    expect(fooled.length).toBeGreaterThanOrEqual(3);
  });

  it('stops looking once it has heard, and does nothing more', () => {
    const s = scenarios.over[0]!;
    const built = build(clips, s);
    const micStream = {};
    rig = { feeds: new Map([[micStream, built.mic]]), clock: () => performance.now() - began };
    const player = { paused: false, ended: false } as unknown as HTMLMediaElement;
    const began = performance.now();
    const heard = vi.fn();
    const watcher = watchSpeakOver(micStream as MediaStream, () => [player], heard);
    vi.advanceTimersByTime(built.totalMs);
    watcher.stop();
    expect(heard).toHaveBeenCalledOnce();
  });

  it.runIf(process.env.SPEAK_OVER_REPORT)('writes the sweep to SPEAK_OVER_REPORT', () => {
    const sweep: unknown[] = [];
    for (const leakDb of [-6, -8, -10, -14, -20, -30, -40]) {
      for (const reference of [true, false]) {
        const echoFired: string[] = [];
        for (const [i] of clips.cal.entries()) {
          const s: Scenario = { name: `sweep echo ${i}`, cal: i, leakDb, delayMs: DELAYS_MS[i]!, roomRms: ROOM_RMS[i % 3]!, calStartMs: 1500, seed: 400 + i };
          if (run(build(clips, s), 0, reference).firedAtMs !== null) echoFired.push(s.name);
        }
        const heard: Record<string, { heard: number; of: number; medianMs: number | null }> = {};
        for (const scale of [0.5, 1, 1.5]) {
          const latencies: number[] = [];
          let of = 0;
          for (const [i, c] of clips.listener.entries()) {
            if (c.text === 'Stop') continue;
            const calIndex = i % clips.cal.length;
            const s: Scenario = { name: `sweep over ${i}`, cal: calIndex, leakDb, delayMs: DELAYS_MS[i]!, roomRms: ROOM_RMS[i % 3]!, calStartMs: 1500, seed: 500 + i, listener: { clip: i, onsetMs: 1500 + 1500 + (i % 3) * 700, gain: scale } };
            of += 1;
            const r = run(build(clips, s), 0, reference);
            if (r.latencyMs !== null && r.latencyMs >= 0 && r.latencyMs <= 300) latencies.push(r.latencyMs);
          }
          latencies.sort((a, b) => a - b);
          heard[`x${scale}`] = { heard: latencies.length, of, medianMs: latencies.length ? latencies[Math.floor(latencies.length / 2)]! : null };
        }
        sweep.push({ leakDb, reference, echoRunsFooled: echoFired.length, echoOf: clips.cal.length, listenerByLevel: heard });
      }
    }
    writeFileSync(process.env.SPEAK_OVER_REPORT!, `${JSON.stringify({ report, sweep }, null, 1)}\n`);
  }, 300_000);
});
