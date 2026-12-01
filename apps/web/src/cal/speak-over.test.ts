import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SpeakOverDetector, watchSpeakOver } from './speak-over';

/**
 * Measurement harness (row Q3) for speaking over Cal in hands-free mode (D361).
 *
 * The real `watchSpeakOver` runs over microphone signals built from `speak-over-fixtures/` (made by
 * `scripts/make-speak-over-fixtures.mjs` from eSpeak NG's synthetic voices: no person's voice, nothing paid for).
 * A run's microphone carries the room's noise (seeded), Cal's reply leaking in through a seeded room response
 * (a direct path after a delay, and 24 decaying reflections over the next 250 ms, at a leak level in dB below what
 * is played), and, in a listener run, the listener's voice from a known moment. A fake clock stands in for the
 * browser's and stand-in analysers hand the detector the 4096 samples (at 48 kHz, 85 ms) that ended when it asks, so
 * the detector's own sampling and thresholds decide. The truth of each run (when the listener began) is known to
 * the sample. A reply is played as three clips on one audio element, whose `src` changes between them, as a streamed
 * reply is (D354); a `captureStream()` taken during one clip carries that clip only, and goes silent after it, as
 * Chromium's does (the review of this row proved it). Cal's reference is what a page reads from his player, with
 * no delay; in "flag" mode the player cannot be read and only its running is known.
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
  /** The clips the reply is played in, one after another with a short gap: when each is the element's source, and when it plays. */
  clips: { startMs: number; endMs: number; fromMs: number; toMs: number }[];
  /** When the listener's voice becomes audible (see `audibleLeadMs`), ms after the monitor started. */
  onsetMs: number | null;
  /** When the clip's first sample over 1% of full scale begins, which is earlier. */
  strictOnsetMs: number | null;
  totalMs: number;
}

const TAIL_MS = 600;
/** The pause between one clip ending and the next one playing (the page starts the next as the last one ends). */
const CLIP_GAP_MS = 40;

/** Where a reply of three sentences is cut into three clips: the quietest 100 ms near a third and near two thirds, as sample numbers. */
function splitPoints(cal: Float32Array): number[] {
  const quietest = (from: number, to: number) => {
    const w = RATE / 10;
    let best = from;
    let bestEnergy = Infinity;
    for (let i = Math.floor(from); i + w <= to; i += w / 4) {
      let energy = 0;
      for (let j = i; j < i + w; j += 1) energy += cal[j]! * cal[j]!;
      if (energy < bestEnergy) { bestEnergy = energy; best = i; }
    }
    return Math.round(best + w / 2);
  };
  return [0, quietest(cal.length * 0.2, cal.length * 0.47), quietest(cal.length * 0.53, cal.length * 0.8), cal.length];
}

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

  const bounds = splitPoints(cal).map((sample) => s.calStartMs + (sample * 1000) / RATE);
  const clipsMs = bounds.slice(0, -1).map((startMs, k) => ({
    startMs,
    endMs: bounds[k + 1]!,
    fromMs: startMs + (k > 0 ? CLIP_GAP_MS / 2 : 0),
    toMs: bounds[k + 1]! - (k < bounds.length - 2 ? CLIP_GAP_MS / 2 : 0),
  }));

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
  return { mic, reference, clips: clipsMs, calFromMs: s.calStartMs, calToMs: s.calStartMs + (cal.length * 1000) / RATE, onsetMs, strictOnsetMs, totalMs: (total * 1000) / RATE };
}

/** The samples at 48 kHz that ended at `ms`, from an 8 kHz signal, as many as `into` holds. */
function windowAt(signal: Float32Array, ms: number, into: Float32Array): void {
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
    if (signal) windowAt(signal, rig.clock(), samples);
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

/**
 * Runs the real watcher over a built scenario. `reference: false` is a player the page cannot read. Otherwise the player has
 * `captureStream`, and each call returns a stream that carries the clip that is the source now and nothing after it.
 */
function run(built: Built, phaseMs: number, reference: boolean): Result {
  const micStream = {};
  rig = { feeds: new Map([[micStream, built.mic]]), clock: () => performance.now() - began + phaseMs };
  /** The clip that is the element's source now: the last one whose turn has come. */
  const sourceNow = () => built.clips.reduce((found, clip, k) => (rig.clock() >= clip.startMs ? k : found), -1);
  const playing = () => built.clips.some((clip) => rig.clock() >= clip.fromMs && rig.clock() < clip.toMs);
  const player = {
    get paused() { return !playing(); },
    get currentSrc() { const k = sourceNow(); return k < 0 ? '' : `blob:clip-${k}`; },
    ended: false,
    ...(reference ? {
      captureStream: () => {
        const clip = built.clips[Math.max(0, sourceNow())]!;
        const stream = { getAudioTracks: () => [{ readyState: 'live' }] };
        const carried = new Float32Array(built.reference.length);
        const from = Math.round((clip.startMs * RATE) / 1000);
        const to = Math.round((clip.endMs * RATE) / 1000);
        carried.set(built.reference.subarray(from, to), from);
        rig.feeds.set(stream, carried);
        return stream;
      },
    } : {}),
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
    windowAt(built.mic, ms, frame);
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

describe('the reading of what Cal plays follows the source of the element (review of row Q3)', () => {
  const LEVEL = 0.2;
  const steady = (seconds: number, level: number) => new Float32Array(RATE * seconds).fill(level);
  afterEach(() => { vi.restoreAllMocks(); });

  /** An element whose source changes between clips, and a `captureStream` that gives each call a stream of that call's clip alone. */
  function rigWithClips(tracksFor: (call: number) => { readyState: string }[]) {
    const micStream = {};
    rig = { feeds: new Map([[micStream, steady(30, 0)]]), clock: () => performance.now() };
    let calls = 0;
    const live: object[] = [];
    const player = {
      paused: false,
      ended: false,
      currentSrc: 'blob:clip-0',
      captureStream: () => {
        calls += 1;
        const stream = { getAudioTracks: () => tracksFor(calls) };
        // A stream taken for a clip carries that clip's sound; it is silent once the element has gone on to another source.
        const mine = player.currentSrc;
        live.push(stream);
        rig.feeds.set(stream, steady(30, LEVEL));
        const feed = rig.feeds.get(stream)!;
        const silenceWhenGone = setInterval(() => { if (player.currentSrc !== mine) { feed.fill(0); clearInterval(silenceWhenGone); } }, 5);
        return stream;
      },
    };
    // The spy calls through: it only records what the watcher asked the rule at each read.
    const spy = vi.spyOn(SpeakOverDetector.prototype, 'step');
    const steps = { get all() { return spy.mock.calls.map(([, , reference, playing]) => ({ reference, playing })); } };
    const watcher = watchSpeakOver(micStream as MediaStream, () => [player as unknown as HTMLMediaElement], () => {});
    return { player, watcher, steps, calls: () => calls };
  }

  it('reads Cal again after the element goes on to the next clip, with a new tap for each source', () => {
    const { player, watcher, steps, calls } = rigWithClips(() => [{ readyState: 'live' }]);
    const lastRead = () => steps.all.at(-1)!.reference;
    vi.advanceTimersByTime(1000);
    expect(calls()).toBe(1);
    expect(lastRead()).toBeGreaterThan(0.15);
    player.currentSrc = 'blob:clip-1';
    vi.advanceTimersByTime(1000);
    expect(calls()).toBe(2);
    expect(lastRead()).toBeGreaterThan(0.15);
    player.currentSrc = 'blob:clip-2';
    vi.advanceTimersByTime(1000);
    expect(calls()).toBe(3);
    expect(lastRead()).toBeGreaterThan(0.15);
    // No read in the whole run was a dead zero while Cal played.
    expect(steps.all.filter((step) => step.playing && step.reference === 0)).toEqual([]);
    watcher.stop();
  });

  it('does not read a new tap as quiet while it fills: for that moment the reference is unknown (flag mode), never zero', () => {
    const { player, watcher, steps } = rigWithClips(() => [{ readyState: 'live' }]);
    vi.advanceTimersByTime(1000);
    const before = steps.all.length;
    player.currentSrc = 'blob:clip-1';
    vi.advanceTimersByTime(300);
    const after = steps.all.slice(before);
    expect(after[0]!.reference).toBeNull();
    expect(after.at(-1)!.reference).toBeGreaterThan(0.15);
    expect(after.every((step) => step.reference === null || step.reference > 0.15)).toBe(true);
    watcher.stop();
  });

  it('is in flag mode while the new source has no live audio track, and reads it once it has one', () => {
    // The second source gives a stream with no track (or only an ended one) for its first three asks.
    const { player, watcher, steps, calls } = rigWithClips((call) => (call >= 2 && call <= 4 ? (call === 3 ? [{ readyState: 'ended' }] : []) : [{ readyState: 'live' }]));
    vi.advanceTimersByTime(1000);
    player.currentSrc = 'blob:clip-1';
    const before = steps.all.length;
    vi.advanceTimersByTime(150);
    expect(steps.all.slice(before).every((step) => step.reference === null)).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(calls()).toBeGreaterThanOrEqual(5);
    expect(steps.all.at(-1)!.reference).toBeGreaterThan(0.15);
    watcher.stop();
  });
});
