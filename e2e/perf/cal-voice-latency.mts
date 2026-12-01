import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { type Browser, chromium } from '@playwright/test';
import { seedDemoIfEmpty } from '../../apps/server/src/cli/seed';
import { buildApp } from '../../apps/server/src/app';
import { loadConfig } from '../../apps/server/src/config';
import { DEFAULT_SCRIPT, type CalVoiceScript, type ServerMark, installScriptedCalVoice, wordCount } from './cal-voice-scripted.mts';
import { type CalVoiceProbe, type ProbeEntry, calVoiceProbe } from './cal-voice-probe.ts';

/**
 * Latency of one Cal voice turn on the real web page, headless, offline and free.
 *
 *   L1  one push-to-talk turn: from the moment the page sends `end` (t0) to the transcript, the
 *       first text, speakingStart, the first audio chunk, FIRST AUDIBLE AUDIO (the reply audio
 *       element fires `playing`), speakingEnd and turnDone.
 *   L3  the press of the talk control to the page showing "recording", over three presses in one
 *       page session, with the number of getUserMedia calls and Cal voice WebSocket opens.
 *
 * The server runs in this process from source, serving the built web app, with its speech-to-text,
 * model and text-to-speech replaced by scripted fakes (cal-voice-scripted.mts) that take a fixed
 * time. The browser is Chromium with a fake microphone that plays a recorded question, so the
 * page's own getUserMedia, MediaRecorder and audio playback run. The in-page hooks are in
 * cal-voice-probe.ts; nothing in the app carries a test hook.
 *
 * Run from the repository root, with the web app built (`pnpm --filter @bookclub/web run build`):
 *
 *   apps/server/node_modules/.bin/tsx e2e/perf/cal-voice-latency.mts apps/web/dist \
 *     --metric both --runs 12 --out <results dir> --label baseline
 *
 * Reply path (L1): --stream on|off|both (default on). "on" is the page as it ships (it asks for the reply
 * clip by clip, D354); "off" leaves `streamSpeech` out of the page's start message, so the server answers as it
 * did before; "both" runs the two interleaved, run by run, from this one build and writes both to one file.
 * --play-out waits for every clip to play to its end and reports the played length against the audio sent.
 * --real (needs BOOKCLUB_REAL_PROVIDERS=1 and the ElevenLabs and Anthropic keys in the environment, by name)
 * runs L1 against the real speech-to-text, model and text-to-speech instead of the scripted ones: it
 * spends money, so keep --runs small; the app's own cost log is written into the results.
 *
 * Options: --metric l1|l3|both (default both), --runs N (default 12), --port P (default 18200),
 * --out DIR (default e2e/reports/cal-voice-latency; results go to DIR/L1 and DIR/L3 as
 * LABEL-<UTC time>.json), --label NAME (default run), --record-ms N (how long the talk control is
 * held in L1, default 2600), --max-load N (a run that starts or ends with a one-minute load
 * average over this is voided and run again, default 16), --script '{"sttMs":300}' (override any
 * scripted latency). The browser is the one Playwright installed for this repository.
 *
 * The reply audio is a WAV, one file per text-to-speech call. If a later client plays chunks
 * as they arrive it may need a format that can be played in pieces (mp3): add it to the scripted
 * provider then, and keep the same timings.
 */
const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    metric: { type: 'string', default: 'both' },
    runs: { type: 'string', default: '12' },
    port: { type: 'string', default: '18200' },
    out: { type: 'string' },
    label: { type: 'string', default: 'run' },
    'record-ms': { type: 'string', default: '2600' },
    'l3-record-ms': { type: 'string', default: '800' },
    'max-load': { type: 'string', default: '16' },
    stream: { type: 'string', default: 'on' },
    'play-out': { type: 'boolean', default: false },
    real: { type: 'boolean', default: false },
    script: { type: 'string' },
  },
});
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const dist = positionals[0];
if (!dist || !['l1', 'l3', 'both'].includes(values.metric ?? '')) throw new Error('Expected a built web directory and --metric l1|l3|both');
if (!['on', 'off', 'both'].includes(values.stream ?? '')) throw new Error('--stream is on, off or both');
type ReplyMode = 'stream' | 'legacy';
const replyModes: ReplyMode[] = values.stream === 'both' ? ['stream', 'legacy'] : [values.stream === 'off' ? 'legacy' : 'stream'];
const playOut = values['play-out'] === true;
const real = values.real === true;
if (real && (process.env.BOOKCLUB_REAL_PROVIDERS !== '1' || !process.env.ELEVENLABS_API_KEY || !process.env.ANTHROPIC_API_KEY || values.metric !== 'l1')) {
  throw new Error('--real needs --metric l1, BOOKCLUB_REAL_PROVIDERS=1 and the ELEVENLABS_API_KEY and ANTHROPIC_API_KEY environment variables');
}
const runsWanted = Number(values.runs);
const maxLoad = Number(values['max-load']);
const recordMs = Number(values['record-ms']);
const l3RecordMs = Number(values['l3-record-ms']);
const outDir = path.resolve(values.out ?? path.join(ROOT, 'e2e/reports/cal-voice-latency'));
const script: CalVoiceScript = { ...DEFAULT_SCRIPT, ...(values.script ? (JSON.parse(values.script) as Partial<CalVoiceScript>) : {}) };
const MICROPHONE = path.join(ROOT, 'e2e/perf/fixtures/cal-question.wav');

const load1 = (): number => Number(readFileSync('/proc/loadavg', 'utf8').split(' ')[0]);
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();

interface Load { readonly before: number; readonly after: number; readonly peak: number }
interface Stats { readonly n: number; readonly min: number; readonly p50: number; readonly p95: number; readonly max: number; readonly mean: number }

/** Percentiles by linear interpolation between closest ranks (the usual "type 7"). */
function summarize(values: readonly number[]): Stats | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const at = (q: number) => {
    const position = (sorted.length - 1) * q;
    const low = Math.floor(position);
    const high = Math.ceil(position);
    const lower = sorted.at(low) ?? 0;
    return lower + ((sorted.at(high) ?? 0) - lower) * (position - low);
  };
  const round = (n: number) => Math.round(n * 10) / 10;
  return { n: sorted.length, min: round(sorted.at(0) ?? 0), p50: round(at(0.5)), p95: round(at(0.95)), max: round(sorted.at(-1) ?? 0), mean: round(sorted.reduce((a, b) => a + b, 0) / sorted.length) };
}

function summarizeBy<T>(rows: readonly T[], pick: (row: T) => Record<string, number | null | undefined>): Record<string, Stats | null> {
  const keys = new Set(rows.flatMap((row) => Object.keys(pick(row))));
  return Object.fromEntries([...keys].map((key) => [key, summarize(rows.map((row) => pick(row)[key]).filter((v): v is number => typeof v === 'number'))]));
}

/** The first entry named `name` at or after `from` (a log index), as a time. */
const firstAt = (log: readonly ProbeEntry[], name: string, from = 0): number | null => log.slice(from).find((e) => e.k === name)?.t ?? null;
const rel = (t: number | null, origin: number): number | null => (t === null ? null : Math.round((t - origin) * 10) / 10);

/** Seconds from the first clip beginning to play to the last one ending, or null when either never happened. */
function playedWall(clips: readonly { playingAt: number | null; endedAt: number | null }[]): number | null {
  const first = clips.at(0)?.playingAt;
  const last = clips.at(-1)?.endedAt;
  return typeof first === 'number' && typeof last === 'number' ? Math.round(last - first) / 1000 : null;
}

/** Milliseconds between a clip ending and the next one playing; NaN when either did not happen. */
function gapBetween(endedAt: number | null | undefined, nextPlayingAt: number | null): number {
  return typeof endedAt === 'number' && typeof nextPlayingAt === 'number' ? Math.round((nextPlayingAt - endedAt) * 10) / 10 : Number.NaN;
}

function l1Milestones(log: readonly ProbeEntry[], marks: readonly ServerMark[]) {
  const endIndex = log.findIndex((e) => e.k === 'ws.send.end');
  if (endIndex < 0) throw new Error('The page never sent end');
  const t0 = log.at(endIndex)?.t ?? 0;
  const after = log.slice(endIndex);
  // The reply's audio only: the voice hook plays it from an object URL, so a sound the page makes for another reason is not counted.
  const replyAudio = (name: string) => after.filter((e) => e.k === name && e.d?.src === 'blob:');
  const playing = replyAudio('media.playing').at(0);
  // The "one moment" cue (D355): the probe tags its element `cue`. When it began to play, and when it was cut (or ended).
  const cueEvents = (name: string) => after.filter((e) => e.k === name && e.d?.src === 'cue');
  const cuePlaying = cueEvents('media.playing').at(0);
  const cueStopped = [...cueEvents('media.pause'), ...cueEvents('media.ended')].sort((a, b) => a.t - b.t).at(0);
  // The cue is faded out under the reply's first clip (D355): when its volume first dropped, and the level it had been brought to by then.
  const cueQuieter = cueEvents('media.volumechange').find((e) => typeof e.d?.volume === 'number' && e.d.volume < 1);
  const audible = playing?.t ?? null;
  const stop = log.slice(0, endIndex).reverse().find((e) => e.k === 'stopClick');
  const done = after.find((e) => e.k === 'ws.turnDone');
  const chunks = after.filter((e) => e.k === 'ws.audio');
  const clipEnds = after.filter((e) => e.k === 'ws.clipEnd');
  const clipStarts = after.filter((e) => e.k === 'ws.clipStart');
  // What each clip did in the page: when it was whole, when it began to play and when it ended, and how long it is.
  const plays = replyAudio('media.playing');
  const ends = replyAudio('media.ended');
  const clips = (clipEnds.length > 0 ? clipEnds : after.filter((e) => e.k === 'ws.speakingEnd')).map((e, i) => ({
    seq: i,
    wholeAt: rel(e.t, t0),
    playingAt: rel(plays.at(i)?.t ?? null, t0),
    endedAt: rel(ends.at(i)?.t ?? null, t0),
    seconds: typeof plays.at(i)?.d?.duration === 'number' ? Number(plays.at(i)?.d?.duration) : null,
  }));
  const at = (name: string) => marks.find((m) => m.name === name)?.at ?? null;
  const toneDone = marks.filter((m) => m.name === 'tts.done');
  const firstPiece = marks.find((m) => m.name === 'tts.call')?.at ?? null;
  const modelStart = at('model.start');
  const sttDone = at('stt.done');
  const sttStart = at('stt.start');
  const sttMs = sttDone !== null && sttStart !== null ? sttDone - sttStart : null;
  const toFirstPiece = firstPiece !== null && modelStart !== null ? firstPiece - modelStart : null;
  const firstAudibleMs = rel(audible, t0);
  // STT time + the time to the model's first spoken piece + 400 ms (the L1 target), from the same turn's own marks.
  const targetMs = sttMs !== null && toFirstPiece !== null ? Math.round((sttMs + toFirstPiece + 400) * 10) / 10 : null;
  return {
    milestonesMs: {
      transcript: rel(firstAt(after, 'ws.transcript'), t0),
      firstTextDelta: rel(firstAt(after, 'ws.textDelta'), t0),
      speakingStart: rel(firstAt(after, 'ws.speakingStart'), t0),
      firstClipStart: rel(clipStarts.at(0)?.t ?? null, t0),
      firstAudioChunk: rel(firstAt(after, 'ws.audio'), t0),
      firstClipEnd: rel(clipEnds.at(0)?.t ?? null, t0),
      firstAudible: firstAudibleMs,
      waitCuePlaying: rel(cuePlaying?.t ?? null, t0),
      waitCueFadeStarted: rel(cueQuieter?.t ?? null, t0),
      waitCueStopped: rel(cueStopped?.t ?? null, t0),
      lastClipEnd: rel(clipEnds.at(-1)?.t ?? null, t0),
      speakingEnd: rel(firstAt(after, 'ws.speakingEnd'), t0),
      turnDone: rel(done?.t ?? null, t0),
    },
    target: { sttMs: sttMs === null ? null : Math.round(sttMs * 10) / 10, modelStartToFirstPieceMs: toFirstPiece === null ? null : Math.round(toFirstPiece * 10) / 10, targetFirstAudibleMs: targetMs, firstAudibleMinusTargetMs: targetMs !== null && firstAudibleMs !== null ? Math.round((firstAudibleMs - targetMs) * 10) / 10 : null },
    extra: {
      outcome: done?.d?.outcome ?? null,
      firstAudibleSource: playing?.k ?? null,
      /** From the stop click to the page sending `end`: the recorder flush and the place saved before a turn. */
      stopClickToEndMs: stop ? rel(t0, stop.t) : null,
      textDeltas: after.filter((e) => e.k === 'ws.textDelta').length,
      audioChunks: chunks.length,
      audioBytes: chunks.reduce((sum, e) => sum + Number(e.d?.bytes ?? 0), 0),
      /** The length of the first piece of audio the page played (the whole reply, or its first clip). */
      replyAudioSeconds: playing?.d?.duration ?? null,
      clipCount: clipEnds.length,
      clips,
      /** Seconds of audio the server made (its synthesis marks) and, when the reply was played out, seconds the page played. */
      sentAudioSeconds: Math.round(toneDone.reduce((sum, m) => sum + Number(m.detail?.audioSeconds ?? 0), 0) * 1000) / 1000,
      /** Seconds of audio in the clips that played to their end (from each clip's own length), and the time the page took to play them, first start to last end. */
      playedAudioSeconds: clips.some((c) => c.endedAt !== null) ? Math.round(clips.filter((c) => c.endedAt !== null).reduce((sum, c) => sum + (c.seconds ?? 0), 0) * 1000) / 1000 : null,
      playedWallSeconds: playedWall(clips),
      /** The longest silence between one clip ending and the next beginning to play. */
      maxGapBetweenClipsMs: clips.length > 1 ? Math.max(...clips.slice(1).map((c, i) => gapBetween(clips[i]?.endedAt, c.playingAt))) : null,
      playingEvents: plays.length,
      endedEvents: ends.length,
      pageErrors: after.filter((e) => e.k === 'ws.error' || e.k === 'media.error').map((e) => e.k),
      /** Sounds the page made that were not the reply (not counted as audible). */
      otherSounds: after.filter((e) => (e.k === 'media.playing' && e.d?.src !== 'blob:' && e.d?.src !== 'cue') || e.k === 'webaudio.start').length,
    },
    serverMsAfterT0: marks.map((m) => ({ name: m.name, ms: rel(m.at, t0), ...(m.detail ? { detail: m.detail } : {}) })),
  };
}

function pressToRecording(log: readonly ProbeEntry[]) {
  const press = log.find((e) => e.k === 'press');
  if (!press) throw new Error('The page never saw a press');
  const at = (name: string, from = press.t) => log.find((e) => e.k === name && e.t >= from)?.t ?? null;
  const recording = at('ui.recording')!;
  const create = log.find((e) => e.k === 'fetch.start' && e.d?.method === 'POST' && String(e.d.path).endsWith('/cal/conversations') && e.t >= press.t);
  const created = log.find((e) => e.k === 'fetch.end' && e.d?.method === 'POST' && String(e.d.path).endsWith('/cal/conversations') && e.t >= press.t);
  const gumCall = at('gum.call');
  const gumDone = at('gum.resolved');
  const wsNew = at('ws.construct');
  const wsOpen = at('ws.open');
  return {
    pressToRecordingMs: rel(recording, press.t),
    stepsMs: {
      conversationCreate: create && created ? rel(created.t, create.t) : null,
      pressToGetUserMediaCall: rel(gumCall, press.t),
      getUserMedia: gumCall !== null && gumDone !== null ? rel(gumDone, gumCall) : null,
      getUserMediaToSocketConstruct: gumDone !== null && wsNew !== null ? rel(wsNew, gumDone) : null,
      socketOpen: wsNew !== null && wsOpen !== null ? rel(wsOpen, wsNew) : null,
      socketOpenToRecordingShown: wsOpen !== null ? rel(recording, wsOpen) : null,
    },
    getUserMediaCalls: log.filter((e) => e.k === 'gum.call').length,
    socketOpens: log.filter((e) => e.k === 'ws.construct').length,
  };
}

// The probe is serialised into the page. A bundler's name-keeping helper is not defined there, so it is.
const PROBE_SOURCE = `var __name = (f) => f; (${calVoiceProbe.toString()})();`;

mkdirSync(outDir, { recursive: true });
// Under the repository's ignored .data, never the system temporary directory.
mkdirSync(path.join(ROOT, '.data'), { recursive: true });
const dataDir = mkdtempSync(path.join(ROOT, '.data', 'cal-voice-latency-'));
// A real run speaks to the real providers: nothing is scripted, and the server's own marks do not exist.
const server = real ? { marks: [] as ServerMark[], reset: () => undefined, use: () => undefined, restore: () => undefined } : installScriptedCalVoice(script);
let app: Awaited<ReturnType<typeof buildApp>> | undefined;
let browser: Browser | undefined;
try {
  const config = loadConfig({
    NODE_ENV: 'test',
    DATA_DIR: dataDir,
    LOG_LEVEL: 'silent',
    SCRYPT_LOG_N: '12',
    CLUBS_OWNED_MAX: '1000',
    WEB_DIST: path.resolve(dist),
    CAL_EMBEDDING_PROVIDER: 'fake',
    ...(real
      ? { ELEVENLABS_API_KEY: process.env.ELEVENLABS_API_KEY, ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY, CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'elevenlabs', CAL_WEB_SEARCH: 'false' }
      : { CAL_TEST_FAKE_MODEL: 'true', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake' }),
    // A cached reply would be instant the second time; the harness measures the first.
    CAL_TTS_CACHE_MB: '0',
    // Dozens of turns in a few minutes are one person's worth of load for a harness, not for the limiter.
    CAL_RATE_LIMIT_PER_MINUTE: '1000',
  });
  app = await buildApp({ config, logger: false, background: false });
  const baseUrl = await app.app.listen({ host: '127.0.0.1', port: Number(values.port) });
  await seedDemoIfEmpty(app.ctx);
  process.env.BOOKCLUB_URL = baseUrl;
  // The e2e helpers read BOOKCLUB_URL when they load, so they load after the server is up.
  const { allowCal, browserAs, makeClub } = await import('../helpers/api');
  const club = await makeClub([]);
  await allowCal(club.owner);

  browser = await chromium.launch({
    headless: true,
    args: ['--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', `--use-file-for-fake-audio-capture=${MICROPHONE}`],
  });
  const version = browser.version();
  const startedAt = new Date();
  const stamp = startedAt.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');

  /** A fresh browser context signed in as the club owner, with the probe, on the club page with Cal's panel open. */
  const openCal = async (mode: ReplyMode = 'stream') => {
    const context = await browserAs(browser!, club.owner, { baseURL: baseUrl, permissions: ['microphone'], serviceWorkers: 'block', viewport: { width: 1280, height: 860 } });
    if (mode === 'legacy') await context.addInitScript('window.__calNoStream = true;');
    await context.addInitScript(PROBE_SOURCE);
    const page = await context.newPage();
    await page.goto(`/clubs/${club.id}`);
    await page.getByTestId('cal-launcher').click();
    await page.getByRole('button', { name: 'Talk to Cal', exact: true }).waitFor();
    return { context, page };
  };
  const logLength = async (page: Awaited<ReturnType<typeof openCal>>['page']): Promise<number> => page.evaluate<number>('window.__calLat.log.length');
  const logOf = async (page: Awaited<ReturnType<typeof openCal>>['page']): Promise<ProbeEntry[]> => page.evaluate<ProbeEntry[]>('window.__calLat.log');
  const waitSettled = async (page: Awaited<ReturnType<typeof openCal>>['page'], since: number, untilEnded: boolean) => {
    // A function, not a string: the page's content security policy forbids evaluating one.
    await page.waitForFunction(({ from, ended }) => (window as unknown as { __calLat: CalVoiceProbe }).__calLat.settled(from, ended), { from: since, ended: untilEnded }, { timeout: 90_000, polling: 25 });
  };
  /** One press, hold, stop and full reply. Returns the page's log from before the press. */
  const turn = async (page: Awaited<ReturnType<typeof openCal>>['page'], holdMs: number, untilEnded: boolean): Promise<ProbeEntry[]> => {
    const since = await logLength(page);
    server.reset();
    try {
      await page.getByRole('button', { name: 'Talk to Cal', exact: true }).click();
      await page.getByRole('button', { name: 'Stop talking to Cal', exact: true }).waitFor({ timeout: 15_000 });
      await sleep(holdMs);
      await page.getByRole('button', { name: 'Stop talking to Cal', exact: true }).click();
      await waitSettled(page, since, untilEnded);
    } catch (error) {
      // A turn that did not finish is a finding, not noise: say what the page showed and did.
      const everything = await logOf(page);
      const seen = everything.map((e, i) => `${i === since ? '>>> turn began here\n' : ''}${Math.round(e.t) % 100000} ${e.k}${e.d ? ` ${JSON.stringify(e.d)}` : ''}`);
      const shown = await page.getByRole('dialog').innerText().catch(() => '(no dialog)');
      throw new Error(`A voice turn did not finish: ${String(error)}\npage log:\n${seen.join('\n')}\ndialog:\n${shown}`, { cause: error });
    }
    return (await logOf(page)).slice(since);
  };

  /**
   * Run `measure` until `count` runs finished with the machine calm; a run that did not is kept apart as voided. The one-minute load
   * average is read before the run and after it, and sampled every half second during it (it cannot see a short burst, so the peak is
   * kept too): a run with any of them over the limit is voided.
   */
  async function collect<T>(measure: () => Promise<T>, count = runsWanted): Promise<{ runs: (T & { loadavg: Load })[]; voided: { loadavg: Load; reason: string }[] }> {
    const runs: (T & { loadavg: Load })[] = [];
    const voided: { loadavg: Load; reason: string }[] = [];
    while (runs.length < count) {
      if (voided.length > Math.max(count, 4) * 3) throw new Error('Too many voided runs: the machine is too busy to measure');
      while (load1() > maxLoad) {
        console.error(`load ${load1()} is over ${maxLoad}; waiting`);
        await sleep(10_000);
      }
      const before = load1();
      let peak = before;
      const sampler = setInterval(() => { peak = Math.max(peak, load1()); }, 500);
      let result: T;
      try {
        result = await measure();
      } finally {
        clearInterval(sampler);
      }
      const after = load1();
      const loadavg = { before, after, peak: Math.max(peak, after) };
      if (before > maxLoad || after > maxLoad || loadavg.peak > maxLoad) {
        voided.push({ loadavg, reason: `load over ${maxLoad}` });
        continue;
      }
      runs.push({ ...result, loadavg });
    }
    return { runs, voided };
  }

  const header = (metric: string) => ({
    schema: 1,
    metric,
    label: values.label,
    startedAtUtc: startedAt.toISOString(),
    git: { sha: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain', '--untracked-files=no') !== '' },
    command: ['e2e/perf/cal-voice-latency.mts', ...process.argv.slice(2)],
    browser: { name: 'chromium', version, headless: true, fakeMicrophone: 'e2e/perf/fixtures/cal-question.wav' },
    machine: { cpus: Number(execFileSync('nproc', { encoding: 'utf8' })), loadavgAtStart: load1(), maxLoad },
    script: real ? 'none: real providers (--real)' : { ...script, replyWords: wordCount(script.reply), replyChars: script.reply.length },
    percentiles: 'linear interpolation between closest ranks; milliseconds',
  });
  const write = (metric: 'L1' | 'L3', body: object, name: string = values.label ?? 'run') => {
    const dir = path.join(outDir, metric);
    mkdirSync(dir, { recursive: true });
    const file = path.join(dir, `${name}-${stamp}.json`);
    writeFileSync(file, `${JSON.stringify(body, null, 2)}\n`);
    process.stdout.write(`wrote ${file}\n`);
  };

  if (values.metric === 'l1' || values.metric === 'both') {
    // Run by run, the modes take turns (and swap who goes first each round), so a drift in the machine hits both alike.
    type L1Run = ReturnType<typeof l1Milestones> & { mode: ReplyMode; loadavg: Load; /** Which round of the interleave this run was (from 0), and when it began, so the order of the runs can be read from the file. */ round: number; startedAtUtc: string };
    const results = Object.fromEntries(replyModes.map((m) => [m, { runs: [] as L1Run[], voided: [] as { loadavg: Load; reason: string }[] }])) as Record<ReplyMode, { runs: L1Run[]; voided: { loadavg: Load; reason: string }[] }>;
    for (let round = 0; round < runsWanted; round += 1) {
      for (const mode of round % 2 === 0 ? replyModes : [...replyModes].reverse()) {
        const { runs, voided } = await collect(async () => {
          const startedAtUtc = new Date().toISOString();
          const { context, page } = await openCal(mode);
          try {
            // Unless --play-out, the page is thrown away after this turn, so the reply need not play out: audible is the last milestone that matters.
            const log = await turn(page, recordMs, playOut);
            return { mode, round, startedAtUtc, ...l1Milestones(log, [...server.marks]) };
          } finally {
            await context.close();
          }
        }, 1);
        results[mode].runs.push(...runs);
        results[mode].voided.push(...voided);
      }
    }
    const summaryOf = (runs: L1Run[]) => ({
      milestonesMs: summarizeBy(runs, (r) => r.milestonesMs),
      firstAudibleMinusTargetMs: summarize(runs.map((r) => r.target.firstAudibleMinusTargetMs).filter((v): v is number => v !== null)),
      targetFirstAudibleMs: summarize(runs.map((r) => r.target.targetFirstAudibleMs).filter((v): v is number => v !== null)),
      stopClickToEndMs: summarize(runs.map((r) => r.extra.stopClickToEndMs).filter((v): v is number => v !== null)),
      clipCount: summarize(runs.map((r) => r.extra.clipCount)),
      sentAudioSeconds: summarize(runs.map((r) => r.extra.sentAudioSeconds)),
      playedAudioSeconds: summarize(runs.map((r) => r.extra.playedAudioSeconds).filter((v): v is number => v !== null)),
      playedWallSeconds: summarize(runs.map((r) => r.extra.playedWallSeconds).filter((v): v is number => v !== null)),
      maxGapBetweenClipsMs: summarize(runs.map((r) => r.extra.maxGapBetweenClipsMs).filter((v): v is number => v !== null && Number.isFinite(v))),
    });
    // A run that did not answer, saw a page error or never became audible says nothing about latency: it is counted, kept apart, and left out of every statistic.
    let failedTotal = 0;
    const modes = Object.fromEntries(replyModes.map((m) => {
      const { runs, voided } = results[m];
      const isFailed = (r: L1Run) => r.extra.outcome !== 'answered' || r.extra.pageErrors.length > 0 || r.milestonesMs.firstAudible === null || (playOut && (r.extra.endedEvents < Math.max(1, r.extra.clipCount) || r.extra.playedAudioSeconds === null));
      const failed = runs.filter(isFailed);
      const succeeded = runs.filter((r) => !isFailed(r));
      failedTotal += failed.length;
      return [m, { runsRequested: runsWanted, succeededRuns: succeeded.length, failedRuns: failed.length, runs: succeeded, failed, voided, summary: summaryOf(succeeded) }];
    }));
    const p50 = (m: ReplyMode) => (modes[m] as { summary: ReturnType<typeof summaryOf> } | undefined)?.summary.milestonesMs.firstAudible?.p50;
    const comparison = replyModes.length === 2 && p50('stream') && p50('legacy') ? { firstAudibleP50Ms: { legacy: p50('legacy'), stream: p50('stream') }, firstAudibleP50Speedup: Math.round((p50('legacy')! / p50('stream')!) * 100) / 100 } : undefined;
    const label = `${values.label}${values.stream === 'both' ? '' : `-${replyModes[0]}`}`;
    // What the app itself logged for the turns (a real run only: the scripted providers cost nothing).
    const spend = real ? app?.ctx.db.all('SELECT kind, provider, model, COUNT(*) AS calls, SUM(input_units) AS input_units, SUM(output_units) AS output_units, ROUND(SUM(cost_usd), 5) AS cost_usd FROM cal_cost_log GROUP BY kind, provider, model') : undefined;
    write('L1', { ...header('L1 push-to-talk turn, milliseconds after t0 (the page sent end)'), real, replyModes, interleaved: replyModes.length === 2, playedOut: playOut, runsRequested: runsWanted, failedRuns: failedTotal, comparison, ...(spend ? { spend } : {}), modes }, label);
    process.stdout.write(`${JSON.stringify({ comparison, failedRuns: failedTotal, ...Object.fromEntries(replyModes.map((m) => [m, (modes[m] as { summary: unknown }).summary])) }, null, 1)}\n`);
    if (failedTotal > 0) {
      process.stderr.write(`${failedTotal} L1 run(s) failed and are left out of the statistics\n`);
      process.exitCode = 1;
    }
  }

  if (values.metric === 'l3' || values.metric === 'both') {
    // Pressing the control does not depend on the reply, and three replies per session would take most of a minute each to play out.
    const l3Script: Partial<CalVoiceScript> = { reply: script.reply.split(/(?<=[.!?])\s+/).at(0) ?? script.reply };
    server.use(l3Script);
    const { runs, voided } = await collect(async () => {
      const { context, page } = await openCal();
      try {
        const presses = [];
        for (let i = 0; i < 3; i += 1) {
          const log = await turn(page, l3RecordMs, true);
          presses.push({ press: i + 1, ...pressToRecording(log) });
        }
        const all = await logOf(page);
        return {
          presses,
          sessionGetUserMediaCalls: all.filter((e) => e.k === 'gum.call').length,
          sessionSocketOpens: all.filter((e) => e.k === 'ws.construct').length,
        };
      } finally {
        await context.close();
      }
    });
    const allPresses = runs.flatMap((r) => r.presses);
    const summary = {
      pressToRecordingMs: { all: summarize(allPresses.map((p) => p.pressToRecordingMs).filter((v): v is number => v !== null)), ...Object.fromEntries([1, 2, 3].map((n) => [`press${n}`, summarize(allPresses.filter((p) => p.press === n).map((p) => p.pressToRecordingMs).filter((v): v is number => v !== null))])) },
      stepsMs: summarizeBy(allPresses, (p) => p.stepsMs),
      sessionGetUserMediaCalls: summarize(runs.map((r) => r.sessionGetUserMediaCalls)),
      sessionSocketOpens: summarize(runs.map((r) => r.sessionSocketOpens)),
    };
    write('L3', { ...header('L3 press of the talk control to the recording state, three presses per page session'), l3ScriptOverride: l3Script, runsRequested: runsWanted, pressesPerSession: 3, runs, voided, summary });
    process.stdout.write(`${JSON.stringify(summary, null, 1)}\n`);
  }
} finally {
  await browser?.close().catch(() => undefined);
  server.restore();
  await app?.close().catch(() => undefined);
  rmSync(dataDir, { recursive: true, force: true });
}
