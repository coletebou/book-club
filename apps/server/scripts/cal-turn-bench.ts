#!/usr/bin/env -S tsx
/**
 * Where a spoken Cal turn spends its time before the first words (D355): runs real spoken-style
 * questions through the server's own voice turn (`runVoiceTurn`, so the same history load, consent
 * and access checks, system prompt, tools, model settings and streaming as a listener's turn)
 * against a small seeded local database, with the speech-to-text and text-to-speech replaced by
 * instant stand-ins so only the model and our own work are timed.
 *
 * Every number is milliseconds after "transcript ready" (the moment the pipeline hands the
 * transcript on, the end of the speech-to-text step). Per turn it records: each model request
 * sent, its first stream event, its first thinking and first text delta, each tool call's start
 * (the model asking) and end (the next request sent), the first complete sentence as the real
 * splitter cuts it (the moment the speaker is handed the first piece, D354), the end of the turn,
 * and the provider's token usage including cache reads and writes. The model's HTTP traffic is
 * observed by wrapping `fetch` in this process only; nothing is changed in what is sent unless
 * `--variants` names an experiment other than `none`, which rewrites the request body of that turn's
 * model calls (to compare request shapes interleaved, turn by turn, on one clock) and says so in the output.
 *
 *   BOOKCLUB_REAL_PROVIDERS=1 ANTHROPIC_API_KEY=... OPENAI_API_KEY=... pnpm --filter @bookclub/server exec tsx \
 *     scripts/cal-turn-bench.ts --runs 2 --out results.json [--label baseline] [--max-usd 0.35]
 *
 * This spends money (the model, and OpenAI for the embeddings of the one seeded book): it stops
 * before a turn that could take the estimated spend past --max-usd (the dearest turn so far, or
 * 0.10 USD before one has run), estimated from the provider's own usage at the app's own price
 * table. It never prints a key.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { loadavg } from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { buildApp } from '../src/app';
import { estimateChatCostUsd } from '../src/cal/anthropic';
import { calDisclosure } from '../src/cal/consent';
import { indexEdition } from '../src/cal/indexer';
import { createConversation, messageContent, messagesForConversation, saveCalConsent } from '../src/cal/store';
import { runVoiceTurn } from '../src/cal/voice/pipeline';
import { FakeTtsProvider } from '../src/cal/voice/fake';
import { type SttProvider } from '../src/cal/voice/types';
import { loadConfig } from '../src/config';
import { seedDemoIfEmpty } from '../src/cli/seed';

const { values } = parseArgs({
  options: {
    runs: { type: 'string', default: '2' },
    out: { type: 'string' },
    label: { type: 'string', default: 'run' },
    'max-usd': { type: 'string', default: '0.35' },
    only: { type: 'string' },
    /** Comma-separated request shapes to compare, each turn taking every one in turn (order swapped each round): none, thinking-off, no-thinking, carplay, legacy, fast, cap-512. */
    variants: { type: 'string', default: 'none' },
    'max-load': { type: 'string', default: '16' },
    /** How long to wait, in minutes, for the machine's load to fall under --max-load before stopping the run (the turns so far are still written). */
    'max-load-wait': { type: 'string', default: '10' },
    /** CAL_VOICE_SPEED for the server config under test (D355): the product path, rather than a rewritten request. */
    'voice-speed': { type: 'string', default: 'standard' },
  },
});

/** What a listener asks aloud, one of each kind that matters for the wait (recap, a lookup, no lookup, past the listener's place); spoken, so no markup and no lists. */
const QUESTIONS = [
  { id: 'recap', kind: 'recap of the last chapter read', text: "Can you remind me what happened in the last chapter I read?" },
  { id: 'character', kind: 'who a named character is', text: 'Who is the Caterpillar again?' },
  { id: 'club', kind: 'what the club has read at this point', text: 'Where is everyone else in the book right now?' },
  { id: 'general', kind: 'general, no lookup', text: "What's the difference between a metaphor and a simile?" },
  { id: 'past', kind: 'past where the listener is', text: 'How does the book end?' },
] as const;

/** ElevenLabs flash first clip, measured (L1): added to the first sentence for the estimate of first sound. */
const FIRST_CLIP_MS = 188;

/** What a turn may cost, assumed until one has run to measure it (USD): about what a recap with a lookup costs, rounded up. */
const PER_TURN_USD_GUESS_BEFORE_ANY = 0.1;

const ROOT = path.resolve(path.dirname(new URL(import.meta.url).pathname), '..', '..', '..');
const load1 = (): number => loadavg()[0] ?? 0;
const git = (...args: string[]): string => execFileSync('git', args, { cwd: ROOT, encoding: 'utf8' }).trim();
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

interface Usage { input: number; output: number; cacheRead: number; cacheWrite: number; webSearches: number }
interface Round {
  /** The request was handed to fetch. */
  sentMs: number;
  /** Response headers arrived. */
  headersMs: number | null;
  /** First byte of the stream. */
  firstEventMs: number | null;
  firstThinkingMs: number | null;
  firstTextMs: number | null;
  endMs: number | null;
  /** Content blocks in order of start: what the model produced and when. */
  blocks: { type: string; name?: string; startMs: number }[];
  usage: Usage;
  stopReason: string | null;
  request: { model: unknown; speed: unknown; maxTokens: unknown; thinking: unknown; outputConfig: unknown; tools: string[]; systemBlocks: number; cacheMarkers: string[]; bodyBytes: number };
}
interface Turn {
  question: string;
  variant: string;
  run: number;
  rounds: Round[];
  /** What was said, as stored (citation markers turned into footnotes). */
  reply: string | null;
  /** ms after transcript ready */
  firstTextDeltaMs: number | null;
  firstSentenceMs: number | null;
  firstSoundEstMs: number | null;
  doneMs: number | null;
  firstSentenceText: string | null;
  tools: { name: string; startMs: number; endMs: number | null }[];
  usage: Usage;
  costUsd: number;
  loadavg: { before: number; after: number };
  failure: string | null;
}

const emptyUsage = (): Usage => ({ input: 0, output: 0, cacheRead: 0, cacheWrite: 0, webSearches: 0 });

let origin = 0;
let currentRounds: Round[] = [];
const now = () => performance.now();

/** The request shape of the turn under way (see `--variants`). */
let variant = 'none';

/** Rewrites the JSON body of a messages request for the variant under way. */
function editBody(body: Record<string, unknown>): Record<string, unknown> {
  const { output_config: _output, ...withoutEffort } = body;
  switch (variant) {
    case 'none': return body;
    /** Thinking switched off, the configured effort kept. (Leaving `thinking` out does not switch it off: this model thinks by default.) */
    case 'thinking-off': return { ...body, thinking: { type: 'disabled' } };
    /** Thinking switched off and no effort setting. */
    case 'no-thinking': return { ...withoutEffort, thinking: { type: 'disabled' } };
    /** What the CarPlay path sends: neither thinking nor effort named, a 512 token cap. */
    case 'carplay': return { ...withoutEffort, thinking: undefined, max_tokens: 512 };
    /** The request as it was before D355: adaptive thinking at the configured effort, 16000 tokens. */
    case 'legacy': return { ...body, max_tokens: 16000, thinking: { type: 'adaptive' }, output_config: body.output_config ?? { effort: 'low' } };
    /** Fast mode: the same model, output at up to 2.5 times the speed, at twice the price. */
    case 'fast': return { ...body, speed: 'fast' };
    case 'cap-512': return { ...body, max_tokens: 512 };
    default: throw new Error(`unknown variant ${variant}`);
  }
}

function describeRequest(body: Record<string, unknown>, bytes: number): Round['request'] {
  const tools = Array.isArray(body.tools) ? (body.tools as { name?: string; cache_control?: unknown }[]) : [];
  const system = Array.isArray(body.system) ? (body.system as { cache_control?: unknown }[]) : [];
  const markers = [
    ...tools.flatMap((t) => (t.cache_control ? [`tool:${t.name}`] : [])),
    ...system.flatMap((s, i) => (s.cache_control ? [`system:${i}`] : [])),
  ];
  return {
    model: body.model, speed: body.speed ?? null, maxTokens: body.max_tokens, thinking: body.thinking ?? null, outputConfig: body.output_config ?? null,
    tools: tools.map((t) => t.name ?? '?'), systemBlocks: system.length, cacheMarkers: markers, bodyBytes: bytes,
  };
}

/** Parse the server-sent events of one response as they pass through, stamping the round. */
function watchStream(round: Round, response: Response): Response {
  if (!response.body) return response;
  const decoder = new TextDecoder();
  let buffer = '';
  const handle = (event: Record<string, unknown>) => {
    const at = now() - origin;
    const type = event.type;
    if (type === 'message_start') {
      const usage = (event.message as { usage?: Record<string, number> }).usage ?? {};
      round.usage.input += usage.input_tokens ?? 0;
      round.usage.cacheRead += usage.cache_read_input_tokens ?? 0;
      round.usage.cacheWrite += usage.cache_creation_input_tokens ?? 0;
    } else if (type === 'content_block_start') {
      const block = event.content_block as { type: string; name?: string };
      round.blocks.push({ type: block.type, ...(block.name ? { name: block.name } : {}), startMs: at });
    } else if (type === 'content_block_delta') {
      const delta = event.delta as { type: string };
      if (delta.type === 'thinking_delta' && round.firstThinkingMs === null) round.firstThinkingMs = at;
      if (delta.type === 'text_delta' && round.firstTextMs === null) round.firstTextMs = at;
    } else if (type === 'message_delta') {
      const usage = (event.usage as Record<string, unknown>) ?? {};
      round.usage.output += Number(usage.output_tokens ?? 0);
      const server = usage.server_tool_use as { web_search_requests?: number } | undefined;
      round.usage.webSearches += server?.web_search_requests ?? 0;
      round.stopReason = (event.delta as { stop_reason?: string }).stop_reason ?? null;
    } else if (type === 'message_stop') round.endMs = at;
  };
  const stream = response.body.pipeThrough(new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      if (round.firstEventMs === null) round.firstEventMs = now() - origin;
      buffer += decoder.decode(chunk, { stream: true });
      for (let cut = buffer.indexOf('\n\n'); cut >= 0; cut = buffer.indexOf('\n\n')) {
        const raw = buffer.slice(0, cut);
        buffer = buffer.slice(cut + 2);
        const data = raw.split('\n').find((l) => l.startsWith('data: '));
        if (!data) continue;
        try { handle(JSON.parse(data.slice(6)) as Record<string, unknown>); } catch { /* a partial or non-JSON event is not ours to judge */ }
      }
      controller.enqueue(chunk);
    },
    flush() { if (round.endMs === null) round.endMs = now() - origin; },
  }));
  return new Response(stream, { status: response.status, statusText: response.statusText, headers: response.headers });
}

const realFetch = globalThis.fetch;
globalThis.fetch = async (input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url;
  if (!url.includes('api.anthropic.com/v1/messages') || typeof init?.body !== 'string') return realFetch(input, init);
  const body = editBody(JSON.parse(init.body) as Record<string, unknown>);
  const sent = JSON.stringify(body);
  const round: Round = { sentMs: now() - origin, headersMs: null, firstEventMs: null, firstThinkingMs: null, firstTextMs: null, endMs: null, blocks: [], usage: emptyUsage(), stopReason: null, request: describeRequest(body, sent.length) };
  currentRounds.push(round);
  const response = await realFetch(input, { ...init, body: sent });
  round.headersMs = now() - origin;
  return watchStream(round, response);
};

const round1 = (n: number): number => Math.round(n * 10) / 10;

function quantile(sorted: readonly number[], q: number): number {
  const position = (sorted.length - 1) * q;
  const low = Math.floor(position);
  const high = Math.ceil(position);
  return (sorted[low] ?? 0) + ((sorted[high] ?? 0) - (sorted[low] ?? 0)) * (position - low);
}
function stats(values: readonly (number | null)[]) {
  const sorted = values.filter((v): v is number => v !== null).sort((a, b) => a - b);
  if (sorted.length === 0) return null;
  return { n: sorted.length, min: round1(sorted[0]!), p50: round1(quantile(sorted, 0.5)), p95: round1(quantile(sorted, 0.95)), max: round1(sorted.at(-1)!) };
}

const dataParent = path.join(ROOT, '.data');
mkdirSync(dataParent, { recursive: true });
const dataDir = mkdtempSync(path.join(dataParent, 'cal-turn-bench-'));
let spentUsd = 0;
const maxUsd = Number(values['max-usd']);

const config = loadConfig({
  NODE_ENV: 'test',
  DATA_DIR: dataDir,
  LOG_LEVEL: 'silent',
  SCRYPT_LOG_N: '12',
  ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
  OPENAI_API_KEY: process.env.OPENAI_API_KEY,
  CAL_EMBEDDING_PROVIDER: process.env.OPENAI_API_KEY ? 'openai' : 'fake',
  CAL_STT_PROVIDER: 'fake',
  CAL_TTS_PROVIDER: 'fake',
  CAL_VOICE_SPEED: values['voice-speed'],
  CAL_TTS_CACHE_MB: '0',
  CAL_RATE_LIMIT_PER_MINUTE: '1000',
});
// Every turn here is a real, paid model call: like the latency harness's --real, it runs only when asked for by name.
if (process.env.BOOKCLUB_REAL_PROVIDERS !== '1') throw new Error('this bench makes real, paid model calls: set BOOKCLUB_REAL_PROVIDERS=1 to run it');
if (!config.ANTHROPIC_API_KEY) throw new Error('ANTHROPIC_API_KEY is not set in the environment');

const app = await buildApp({ config, logger: false, background: false });
try {
  await seedDemoIfEmpty(app.ctx);
  const db = app.ctx.db;
  const ana = db.get<{ id: string }>("SELECT id FROM users WHERE email = 'ana@demo.bookclub'")!;
  const club = db.get<{ id: string }>('SELECT id FROM clubs LIMIT 1')!;
  const book = db.get<{ id: string; title: string }>('SELECT id, title FROM books LIMIT 1')!;
  for (const u of db.all<{ id: string }>('SELECT id FROM users')) saveCalConsent(db, u.id, calDisclosure(config).version);
  const embedBefore = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM cal_cost_log')!.c;
  void embedBefore;
  for (const e of db.all<{ id: string; status: string }>("SELECT id, status FROM editions WHERE status = 'ready'")) await indexEdition(app.ctx, e.id).catch((err: unknown) => console.error('index failed', e.id, err instanceof Error ? err.message : String(err)));
  const chunks = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM cal_chunks')!.c;
  const embedded = db.get<{ c: number }>('SELECT COUNT(*) AS c FROM cal_embeddings')!.c;
  const embedSpend = db.get<{ s: number | null }>("SELECT SUM(cost_usd) AS s FROM cal_cost_log WHERE kind = 'embed'")!.s ?? 0;
  spentUsd += embedSpend;
  const place = db.get<{ t: number }>('SELECT t FROM progress WHERE user_id = ? AND book_id = ?', [ana.id, book.id]);
  console.error(`seeded: ${chunks} chunks, ${embedded} embedded, embed spend ${embedSpend.toFixed(5)} USD, asker place t=${place?.t}`);

  const tts = new FakeTtsProvider();
  const runs = Number(values.runs);
  const maxLoad = Number(values['max-load']);
  const maxLoadWaitMs = Number(values['max-load-wait']) * 60_000;
  const only = values.only ? values.only.split(',') : null;
  const turns: Turn[] = [];
  const questions = QUESTIONS.filter((q) => !only || only.includes(q.id));
  const startedAt = new Date();

  const variants = (values.variants ?? 'none').split(',');
  const plain = (content: readonly { type: string; text?: string }[]): string => content.filter((p) => p.type === 'text').map((p) => p.text ?? '').join('\n');

  const oneTurn = async (q: (typeof QUESTIONS)[number], run: number, v: string): Promise<Turn> => {
    const before = load1();
    const conversation = createConversation(db, { userId: ana.id, clubId: club.id, bookId: book.id, title: '' });
    currentRounds = [];
    origin = 0;
    variant = v;
    const turn: Turn = { question: q.id, variant: v, run, rounds: currentRounds, reply: null, firstTextDeltaMs: null, firstSentenceMs: null, firstSoundEstMs: null, doneMs: null, firstSentenceText: null, tools: [], usage: emptyUsage(), costUsd: 0, loadavg: { before, after: before }, failure: null };
    const asker: SttProvider = { name: 'bench', model: 'bench-stt', transcribe: () => Promise.resolve({ text: q.text, costUsd: 0 }) };
    const controller = new AbortController();
    let clipSeen = false;
    try {
      await runVoiceTurn({
        ctx: app.ctx, config, stt: asker, tts, clubId: club.id, userId: ana.id, conversationId: conversation.id, wholeSeries: false,
        audio: new Uint8Array([1]), mimeType: 'audio/webm', streamSpeech: true, signal: controller.signal,
        onTranscript: () => { origin = now(); },
        onTextDelta: () => { if (turn.firstTextDeltaMs === null) turn.firstTextDeltaMs = now() - origin; },
        onClipStart: (seq) => { if (seq === 0 && !clipSeen) { clipSeen = true; turn.firstSentenceMs = now() - origin; } },
        onAudioChunk: () => undefined,
      });
      turn.doneMs = now() - origin;
    } catch (err) {
      turn.failure = err instanceof Error ? err.message : String(err);
    }
    turn.loadavg.after = load1();
    if (turn.firstSentenceMs !== null) turn.firstSoundEstMs = turn.firstSentenceMs + FIRST_CLIP_MS;
    const stored = messagesForConversation(db, conversation.id).filter((m) => m.role === 'assistant').at(-1);
    turn.reply = stored ? plain(messageContent(stored)) : null;
    // Tools: the model asks (block start) and the next request is sent (the tool is done).
    turn.rounds.forEach((r, i) => {
      for (const b of r.blocks) if (b.type === 'tool_use' || b.type === 'server_tool_use') turn.tools.push({ name: b.name ?? b.type, startMs: b.startMs, endMs: b.type === 'tool_use' ? (turn.rounds[i + 1]?.sentMs ?? null) : r.endMs });
      turn.usage.input += r.usage.input; turn.usage.output += r.usage.output; turn.usage.cacheRead += r.usage.cacheRead; turn.usage.cacheWrite += r.usage.cacheWrite; turn.usage.webSearches += r.usage.webSearches;
    });
    // Cache reads cost a tenth and writes a quarter more than the input rate (standard rates); fast mode is twice the price throughout; web search is 10 USD per 1000.
    const price = estimateChatCostUsd(config.CAL_MODEL, 1_000_000, 0) / 1_000_000;
    turn.costUsd = turn.rounds.reduce((sum, r) => sum + (estimateChatCostUsd(config.CAL_MODEL, r.usage.input, r.usage.output) + r.usage.cacheRead * price * 0.1 + r.usage.cacheWrite * price * 1.25) * (r.request.speed === 'fast' ? 2 : 1), 0) + turn.usage.webSearches * 0.01;
    spentUsd += turn.costUsd;
    console.error(`${String(run)} ${q.id.padEnd(9)} ${v.padEnd(12)} first sentence ${turn.firstSentenceMs === null ? 'none' : Math.round(turn.firstSentenceMs)} ms, done ${turn.doneMs === null ? 'none' : Math.round(turn.doneMs)} ms, rounds ${turn.rounds.length}, in ${turn.usage.input} cr ${turn.usage.cacheRead} cw ${turn.usage.cacheWrite} out ${turn.usage.output}, ~${turn.costUsd.toFixed(4)} USD${turn.failure ? `  FAILED ${turn.failure}` : ''}`);
    return turn;
  };

  outer: for (let run = 1; run <= runs; run += 1) {
    for (const q of questions) {
      // The variants take turns, and swap who goes first each round, so a slow minute does not fall on one of them.
      for (const v of run % 2 === 1 ? variants : [...variants].reverse()) {
        // The next turn can cost as much as the dearest so far (a recap is about 0.07 USD): do not start one the cap cannot hold.
        const nextAtMost = Math.max(PER_TURN_USD_GUESS_BEFORE_ANY, ...turns.map((t) => t.costUsd));
        if (spentUsd + nextAtMost > maxUsd) { console.error(`stopping: estimated spend ${spentUsd.toFixed(4)} plus a turn of up to ${nextAtMost.toFixed(4)} would pass the cap ${maxUsd}`); break outer; }
        const waitStarted = Date.now();
        while (load1() > maxLoad && Date.now() - waitStarted < maxLoadWaitMs) { console.error(`load ${load1()} over ${maxLoad}; waiting`); await sleep(10_000); }
        if (load1() > maxLoad) { console.error(`stopping: load stayed over ${maxLoad} for ${values['max-load-wait']} minutes`); break outer; }
        turns.push(await oneTurn(q, run, v));
        await sleep(1500);
      }
    }
  }

  const ok = turns.filter((t) => !t.failure);
  const by = (pick: (t: Turn) => number | null, subset: readonly Turn[] = ok) => stats(subset.map(pick));
  const summarize = (subset: readonly Turn[]) => ({
    all: { firstTextDeltaMs: by((t) => t.firstTextDeltaMs, subset), firstSentenceMs: by((t) => t.firstSentenceMs, subset), firstSoundEstMs: by((t) => t.firstSoundEstMs, subset), doneMs: by((t) => t.doneMs, subset) },
    byQuestion: Object.fromEntries(questions.map((q) => [q.id, { firstSentenceMs: by((t) => t.firstSentenceMs, subset.filter((t) => t.question === q.id)), firstSoundEstMs: by((t) => t.firstSoundEstMs, subset.filter((t) => t.question === q.id)) }])),
    byRun: Object.fromEntries([...new Set(subset.map((t) => t.run))].map((r) => [`run${r}`, { firstSentenceMs: by((t) => t.firstSentenceMs, subset.filter((t) => t.run === r)) }])),
    stages: {
      /** transcript ready to the first model request handed to fetch: our own work before the model */
      requestSentMs: by((t) => t.rounds[0]?.sentMs ?? null, subset),
      /** model request sent to response headers */
      headersAfterSendMs: by((t) => (t.rounds[0]?.headersMs == null ? null : t.rounds[0].headersMs - t.rounds[0].sentMs), subset),
      firstTextAfterSendMs: by((t) => (t.rounds[0]?.firstTextMs == null ? null : t.rounds[0].firstTextMs - t.rounds[0].sentMs), subset),
    },
    outputTokensPerTurn: by((t) => t.usage.output, subset),
    costUsdPerTurn: by((t) => t.costUsd, subset),
  });
  const summary = Object.fromEntries(variants.map((v) => [v, summarize(ok.filter((t) => t.variant === v))]));
  const result = {
    schema: 1,
    label: values.label,
    measuredAtUtc: startedAt.toISOString(),
    git: { sha: git('rev-parse', 'HEAD'), branch: git('rev-parse', '--abbrev-ref', 'HEAD'), dirty: git('status', '--porcelain', '--untracked-files=no') !== '' },
    // The output file's directory is the runner's business, not a result: keep only its name.
    command: ['apps/server/scripts/cal-turn-bench.ts', ...process.argv.slice(2).map((arg) => (!values.out ? arg : arg === values.out ? path.basename(arg) : arg === `--out=${values.out}` ? `--out=${path.basename(values.out)}` : arg))],
    variants,
    voiceSpeed: values['voice-speed'],
    setup: { model: config.CAL_MODEL, effort: config.CAL_EFFORT, webSearch: config.CAL_WEB_SEARCH, embeddings: config.CAL_EMBEDDING_PROVIDER, chunks, embedded, askerPlaceT: place?.t ?? null, stt: 'instant stand-in', tts: 'instant stand-in', firstClipMsAdded: FIRST_CLIP_MS },
    questions: QUESTIONS.map((q) => ({ id: q.id, kind: q.kind, text: q.text })),
    estimatedSpendUsd: Math.round(spentUsd * 10000) / 10000,
    appCostLog: db.all("SELECT kind, provider, model, COUNT(*) AS calls, SUM(input_units) AS input_units, SUM(output_units) AS output_units, ROUND(SUM(cost_usd), 5) AS cost_usd FROM cal_cost_log GROUP BY kind, provider, model"),
    summary,
    turns,
  };
  if (values.out) writeFileSync(values.out, `${JSON.stringify(result, null, 2)}\n`);
  console.log(JSON.stringify({ label: values.label, estimatedSpendUsd: result.estimatedSpendUsd, appCostLog: result.appCostLog, summary }));
} finally {
  await app.app.close();
  rmSync(dataDir, { recursive: true, force: true });
}
