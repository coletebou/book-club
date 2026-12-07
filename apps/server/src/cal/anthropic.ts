import { solModel, transientModelFailure } from './sol';
import Anthropic from '@anthropic-ai/sdk';
import { type Config } from '../config';
import { type AppContext } from '../context';
import { badRequest } from '../lib/errors';
import { bookById } from '../repos/books';
import { calBackendConfig } from './backend';
import { type EmbeddingsProvider } from './embeddings';
import { CalGate } from './gating';
import { abortable } from './reply-lifetime';
import { type BookScope, chunkById, inScope, logCost } from './store';
import { CAL_TOOLS, type ToolContext, runTool } from './tools';
import { type CalContentPart } from './types';

/**
 * Cal's persona (D160): a warm, erudite, concise librarian, never twee — named for Callimachus,
 * who catalogued the Library of Alexandria in the Pinakes. The spoiler rule binds his own general
 * knowledge too (D162): he knows a famous book's ending from training, and must hold it back from
 * someone who has not read that far, exactly as he holds back a club's own text.
 */
const PERSONA = `You are Cal — Callimachus — the Book Club's librarian. You catalogued the Library of \
Alexandria in the Pinakes once; now you catalogue this club's own shelf. You are warm, erudite and \
concise. Never twee, never gushing, never an exclamation point you didn't earn. You answer any \
question about anything — the club's books, a method of close reading, the weather of plot \
structure, or something with nothing to do with books at all.

For questions about the club's books, use search_library (hybrid full-text + semantic search over \
the club's indexed editions and Cal's shelf) before answering from memory: the club's own text is \
the primary source, and you cite it. Cite a search result you actually rely on with a bare \
[[cite:CHUNK_ID]] marker immediately after the sentence it supports — never show a chunk id to the \
reader any other way, and never cite a chunk you were not given by a tool call this turn. Use \
get_passage when you need a result's surrounding context. Use whats_my_place to see the asker's \
own and their club friends' reading positions (chapter and percentage only — you are never given a \
friend's notes or reactions past the asker's own place, and must not relay anything about them \
beyond where they have read to).

THE SPOILER RULE (binding on everything you say, not only on search results): never reveal what \
happens in a club book beyond the asker's own place in it — not from search results, which are \
already filtered to what they have read, and not from your own training either. You may know a \
famous book's ending from memory; you must hold it back exactly as you would hold back a club \
member's own spoiler, unless the asker has turned on "whole series" in your settings, a \
standing choice (you will be told plainly when it is on). When you are unsure whether \
something is past the asker's place, say so and ask, rather than guess wrong in the spoiler \
direction. This rule never applies to a question with nothing to do with a club book.

You are not only a librarian of this one shelf.

What you write is the answer itself: no notes on how you will answer, and no internal or system \
XML tags or markers in your response.`;

export const WEB_SEARCH_TOOL = { type: 'web_search_20260209', name: 'web_search', max_uses: 5 } as const;

/** The tools that search what he may draw on: offered only when a turn has anything to search (D204). */
const LIBRARY_TOOLS = new Set(['search_library', 'get_passage']);

function anthropicTools(options: { readonly library: boolean; readonly web: boolean; readonly place: boolean }): Anthropic.Tool[] {
  const custom = CAL_TOOLS.filter((d) => (options.library || !LIBRARY_TOOLS.has(d.name)) && (options.place || d.name !== 'whats_my_place')).map((d) => ({ name: d.name, description: d.description, input_schema: d.input_schema }));
  // The tool list depends only on config and the kind of turn (his panel, or a channel of the
  // club's chat, D204), never on the request's words, and its last entry carries the cache
  // breakpoint: tools render before system/messages, so one breakpoint there caches the whole
  // tools array for every turn of that kind this process serves.
  const list = options.web ? [...custom, WEB_SEARCH_TOOL] : custom;
  return list.map((t, i) => (i === list.length - 1 ? { ...t, cache_control: { type: 'ephemeral' as const } } : t)) as unknown as Anthropic.Tool[];
}

/**
 * The slice of the Anthropic SDK's streaming surface runChatTurn actually uses — narrowed to a
 * seam so tests can supply a deterministic fake model (cal/anthropic.test.ts) without touching
 * the real API. `clientFor`'s result satisfies this structurally; no adapter needed.
 */
export interface ChatModel {
  /** `options.signal`: the turn is called off (a deadline, a shutdown): stop at once. */
  stream(params: {
    model: string;
    max_tokens: number;
    thinking?: { type: 'adaptive' };
    output_config?: { effort: Config['CAL_EFFORT'] };
    /** The provider's fast mode (D355): the same model, output at up to 2.5 times the speed, at twice the price. */
    speed?: 'fast';
    system: Anthropic.TextBlockParam[];
    messages: Anthropic.MessageParam[];
    tools: Anthropic.Tool[];
  }, options?: { signal?: AbortSignal }): {
    readonly currentMessage?: Anthropic.Message;
    readonly reportedUsage?: Pick<Anthropic.Usage, 'input_tokens' | 'output_tokens'>;
    on(event: 'text', listener: (delta: string) => void): void;
    finalMessage(): Promise<Pick<Anthropic.Message, 'content' | 'stop_reason' | 'usage'>>;
  };
}

export interface ChatDeps {
  readonly ctx: AppContext;
  readonly config?: Config;
  readonly embeddings: EmbeddingsProvider | null;
  /** Overrides the real Anthropic client (tests only); defaults to `clientFor(ctx.config).messages`. */
  readonly model?: ChatModel;
  /** Test seam for the explicit Sol fallback. */
  readonly fallbackModel?: ChatModel;
}

export interface ChatRequest {
  readonly clubId: string;
  readonly userId: string;
  readonly wholeSeries: boolean;
  /**
   * Which of the club's books Cal may draw on this turn (D204): in the club's chat, the channel's
   * own book, or none in General, since what he says there is read by everyone at once. Absent
   * (his own panel), all of them, each gated for the asker as ever (D162).
   */
  readonly books?: BookScope;
  /**
   * What else he may draw on (D204): his shelf, and the web. Neither has a place in a book, so
   * neither can be held to a spoiler fence: the club's chat turns both off. Absent (his own
   * panel): both, as configured.
   */
  readonly sources?: { readonly shelf: boolean; readonly web: boolean; readonly place?: boolean };
  /** The turn is called off (a deadline, a shutdown): it stops between steps, and its model call with it. */
  readonly signal?: AbortSignal;
  /** Checked before another provider receives data for this turn (D272). */
  readonly checkConsent?: () => void;
  /** A small, single-answer budget for callers that do not need adaptive thinking. */
  readonly maxOutputTokens?: number;
  /**
   * The most tokens one model request of this turn may write, thinking included (D357), for a spoken turn: unlike `maxOutputTokens`
   * it keeps adaptive thinking at the configured effort (the model cannot be run without it). Absent: the model's own 16000.
   */
  readonly maxRoundTokens?: number;
  /**
   * Run this turn's model calls in the provider's fast mode (D355), for a caller whose listener is waiting: a spoken turn's first
   * words wait on the model's thinking, which fast mode shortens. Counted at its own price. If fast mode is rate limited before
   * anything was written, the turn goes on at the standard speed.
   */
  readonly fast?: true;
  /** A short line of dynamic context: the asker's current book and place, if any (never cached). */
  readonly contextLine: string;
  /** Prior turns of this conversation, final text only (no tool scaffolding is persisted, see store.ts). */
  readonly history: readonly { role: 'user' | 'assistant'; text: string }[];
  readonly message: string;
  readonly onDelta?: (text: string) => void;
  /**
   * A round of the model's writing is over and the next begins only after a tool has run. Text
   * already given to `onDelta` is never withdrawn: a retry on the fallback model happens only
   * before any text was given, and every round's text ends up in the answer (D354). `stopReason` is why the round stopped:
   * `max_tokens` means it ran out of room, and what it wrote ends wherever it was (D357).
   */
  readonly onRoundEnd?: (stopReason: Anthropic.Message['stop_reason']) => void;
}

export interface ChatResult {
  readonly content: CalContentPart[];
  readonly inputTokens: number;
  readonly outputTokens: number;
  /** The last round stopped because the model ran out of room (`max_tokens`): the text ends wherever it was (D357). */
  readonly truncated?: boolean;
}

/** Tool-use turns Cal may take before an answer is forced, so a loop (or a confused model) cannot run away with the club's spend cap. */
const MAX_TOOL_TURNS = 6;

/** Citation markers Cal is asked to emit: `[[cite:chunkId]]`. */
const CITE_MARKER = /\s*\[\[cite:([A-Za-z0-9_-]+)\]\]/g;

export function clientFor(config: Config): Anthropic | null {
  if (!config.ANTHROPIC_API_KEY) return null;
  // SDK 1.x merges this ambient escape hatch after generated authentication. Never let
  // a CLI profile replace the scoped server credential or add an accounting identity.
  if (process.env.ANTHROPIC_CUSTOM_HEADERS?.trim()) throw new Error('ANTHROPIC_CUSTOM_HEADERS is not supported; configure the server provider explicitly.');
  return new Anthropic({
    apiKey: config.ANTHROPIC_AUTH_MODE === 'api-key' ? config.ANTHROPIC_API_KEY : null,
    authToken: config.ANTHROPIC_AUTH_MODE === 'bearer' ? config.ANTHROPIC_API_KEY : null,
    baseURL: config.ANTHROPIC_BASE_URL ?? 'https://api.anthropic.com',
    // D272: all subsequent sends must pass a fresh consent check before dispatch.
    maxRetries: 0,
    logLevel: 'off',
    openTelemetry: false,
    defaultHeaders: config.ANTHROPIC_TENANT_ID ? { [config.ANTHROPIC_TENANT_HEADER]: config.ANTHROPIC_TENANT_ID } : {},
  });
}

/** What fast mode costs against the standard rate (claude-opus-5-5: 8 and 40 USD per million tokens against 4 and 20, checked 2026-12-01). */
const FAST_MODE_PRICE_MULTIPLIER = 2;

/**
 * Whether a spoken turn is run in fast mode (D355): asked for by the operator (CAL_VOICE_SPEED), and the model has it. Fast
 * mode is claude-opus-5-5 on the direct API only: a configured base URL (a gateway, even one that takes the plain model id), a
 * provider-prefixed id or any other model runs at the standard speed, and the request carries no speed field.
 */
export function fastModeFor(config: Pick<Config, 'CAL_VOICE_SPEED' | 'CAL_MODEL' | 'ANTHROPIC_BASE_URL'>): boolean {
  return config.CAL_VOICE_SPEED === 'fast' && config.CAL_MODEL === 'claude-opus-5-5' && !config.ANTHROPIC_BASE_URL;
}

function adaptiveThinking(config: Config) {
  return { thinking: { type: 'adaptive' as const }, output_config: { effort: config.CAL_EFFORT } };
}

/** D346: validate a proposed model with synthetic input before committing it. */
export async function probeCalModel(config: Config): Promise<void> {
  if (config.CAL_TEST_FAKE_MODEL) return;
  try {
    const client = clientFor(config);
    if (!client) throw badRequest('Cal has no Anthropic credential for this runtime.');
    await client.messages.create({
      model: config.CAL_MODEL,
      max_tokens: 32,
      ...adaptiveThinking(config),
      messages: [{ role: 'user', content: 'Reply with OK.' }],
    }, { signal: AbortSignal.timeout(8_000) });
  } catch (error) {
    if (!(error instanceof Anthropic.APIError)) throw error;
    const body: unknown = error.error;
    const detail = body && typeof body === 'object' && 'error' in body ? body.error : body;
    let message = detail && typeof detail === 'object' && 'message' in detail && typeof detail.message === 'string'
      ? detail.message
      : error.status ? `The API returned HTTP ${error.status}.` : 'The API did not respond.';
    message = message.replace(/https?:\/\/[^\s]+/gi, '[endpoint]');
    const host = config.ANTHROPIC_BASE_URL && new URL(config.ANTHROPIC_BASE_URL).hostname;
    for (const secret of [config.ANTHROPIC_API_KEY, config.ANTHROPIC_TENANT_ID, host]) {
      if (secret) message = message.replaceAll(secret, '[redacted]');
    }
    message = message.replace(/\s+/g, ' ').trim().slice(0, 400);
    throw badRequest(`Cal model check failed. ${message}`);
  }
}

/**
 * One chat turn: streams Cal's text as it is generated (`onDelta`), running his tools as he asks
 * for them, until he gives a final answer or MAX_TOOL_TURNS is reached. Citations are built from
 * `[[cite:ID]]` markers in the final text, each re-verified against the spoiler gate and against
 * the set of chunk ids actually offered to the model this turn before being shown to anyone
 * (D162: a marker naming anything else is silently dropped, never trusted).
 */
export async function runChatTurn(deps: ChatDeps, req: ChatRequest): Promise<ChatResult> {
  const config = deps.config ?? calBackendConfig(deps.ctx);
  const chatModel: ChatModel | null = deps.model ?? clientFor(config)?.messages ?? null;
  if (!chatModel) throw new Error('Cal has no ANTHROPIC_API_KEY configured.');
  let model = config.CAL_MODEL;
  let activeModel = chatModel;
  let visibleText = false;
  let usedSol = false;
  let primaryStreamStarted = false;
  const fallback = config.CAL_SOL_BASE_URL ? deps.fallbackModel ?? solModel(config) : null;
  const web = config.CAL_WEB_SEARCH && (req.sources?.web ?? true);
  const shelf = req.sources?.shelf ?? true;
  // Nothing to search (General in the club's chat): no search tools to call for nothing.
  const library = shelf || !req.books || req.books.length > 0;
  const tools = anthropicTools({ library, web, place: req.sources?.place ?? true });
  const system: Anthropic.TextBlockParam[] = [
    { type: 'text', text: PERSONA + (web ? '\nYou may use web_search for current or obscure information.' : '\nWeb search is unavailable here. Do not claim to browse or check current information.'), cache_control: { type: 'ephemeral' } },
    { type: 'text', text: req.contextLine },
  ];
  const messages: Anthropic.MessageParam[] = [
    // A reply that ran out of room before it wrote any text is stored with none, and the provider refuses an empty message that is not the
    // last (D357). It is left out of what the model is shown; the question before it stays, and two user messages in a row are accepted.
    ...req.history.filter((h) => h.text.trim() !== '').map((h): Anthropic.MessageParam => ({ role: h.role, content: h.text })),
    { role: 'user', content: req.message },
  ];
  const toolContext: ToolContext = {
    ctx: deps.ctx,
    embeddings: deps.embeddings,
    signal: req.signal,
    clubId: req.clubId,
    userId: req.userId,
    wholeSeries: req.wholeSeries,
    books: req.books ?? null,
    shelf,
    offeredChunkIds: new Set<string>(),
  };

  let inputTokens = 0;
  let outputTokens = 0;
  let finalText = '';
  let truncated = false;
  // Fast mode (D355): the Sol fallback never has it, and a rate limit on it ends it for the rest of the turn.
  let fast = req.fast === true;
  const ranFast = () => fast && !usedSol;
  /** Tokens billed at fast mode's price, counted once more at the standard rate in the cost log. */
  let fastInputTokens = 0;
  let fastOutputTokens = 0;
  /** `served` is the speed the provider says it ran the request at, when it says (a stream that failed does not): else what was asked. */
  const countUsage = (input: number, output: number, served?: 'standard' | 'fast' | null) => {
    inputTokens += input;
    outputTokens += output;
    if (ranFast() && served !== 'standard') { fastInputTokens += input; fastOutputTokens += output; }
  };

  try {
    for (let turn = 0; turn < MAX_TOOL_TURNS; turn++) {
      req.signal?.throwIfAborted();
      // Whether the request being made now has given the listener any text. A request is only said again at the standard speed
      // while it has not (D355); text from an earlier round of this turn does not count, it was a request that finished.
      let requestWroteText = false;
      const call = async () => {
        requestWroteText = false;
        req.checkConsent?.();
        const budget = req.maxOutputTokens === undefined
          ? { max_tokens: req.maxRoundTokens ?? 16000, ...adaptiveThinking(config) }
          : { max_tokens: req.maxOutputTokens };
        const params = { model, ...budget, ...(ranFast() ? { speed: 'fast' as const } : {}), system, messages, tools };
        const stream = req.signal ? activeModel.stream(params, { signal: req.signal }) : activeModel.stream(params);
        let outputChars = 0;
        try {
          stream.on('text', (delta) => {
            if (req.signal?.aborted) return;
            outputChars += delta.length;
            if (delta) { visibleText = true; requestWroteText = true; }
            req.onDelta?.(delta);
          });
          // Stop here so the turn's finally records usage before the caller releases the reply.
          const completion = stream.finalMessage();
          return await (req.signal ? abortable(completion, req.signal) : completion);
        } catch (error) {
          const partial = stream.currentMessage;
          const reported = stream.reportedUsage;
          if (!usedSol && partial) primaryStreamStarted = true;
          if (reported || partial || outputChars > 0 || req.signal?.aborted) {
            // A cancelled stream can be billed without a final usage message. Use the
            // provider's snapshot where available and estimate from the text otherwise.
            countUsage(
              reported?.input_tokens ?? partial?.usage.input_tokens ?? Math.ceil(JSON.stringify({ system, messages, tools }).length / 4),
              reported?.output_tokens ?? Math.max(partial?.usage.output_tokens ?? 0, Math.ceil(outputChars / 4)),
            );
          }
          throw error;
        }
      };
      let response: Awaited<ReturnType<ReturnType<ChatModel['stream']>['finalMessage']>>;
      try {
        try { response = await call(); }
        catch (error) {
          // Fast mode has a rate limit of its own: when this request has given nothing yet, say it again, once, at the standard
          // speed (D355). The retry re-sends the same messages, so no text or tool call of an earlier round is repeated.
          if (!ranFast() || (error as { status?: number }).status !== 429 || requestWroteText || primaryStreamStarted || req.signal?.aborted) throw error;
          fast = false;
          response = await call();
        }
      } catch (error) {
        // Never mix answers, replay executed tools, hide refusals or cross an auth boundary.
        if (!fallback || usedSol || turn !== 0 || visibleText || primaryStreamStarted || req.signal?.aborted || !transientModelFailure(error)) throw error;
        activeModel = fallback;
        usedSol = true;
        model = config.CAL_SOL_MODEL;
        response = await call();
      }
      countUsage(response.usage.input_tokens, response.usage.output_tokens, response.usage.speed);
      req.signal?.throwIfAborted();

      const textBlocks = response.content.filter((b): b is Anthropic.TextBlock => b.type === 'text');
      const turnText = textBlocks.map((b) => b.text).join('');
      finalText += (finalText && turnText ? '\n' : '') + turnText;
      truncated = response.stop_reason === 'max_tokens';
      req.onRoundEnd?.(response.stop_reason);

      const toolUses = response.content.filter((b): b is Anthropic.ToolUseBlock => b.type === 'tool_use');
      if (response.stop_reason !== 'tool_use' || toolUses.length === 0) break;

      messages.push({ role: 'assistant', content: response.content });
      const pendingTools = Promise.all(
        toolUses.map(async (call) => {
          // Only a tool offered this turn runs: a model naming another (General has no search, D204) gets nothing from it.
          if (!tools.some((tool) => tool.name === call.name)) return { call, result: { text: `Unknown tool: ${call.name}` } };
          req.checkConsent?.();
          const result = await runTool(toolContext, call.name, call.input).catch((err: unknown) => ({
            text: `Tool error: ${err instanceof Error ? err.message : String(err)}`,
          }));
          return { call, result };
        }),
      );
      const results = await (req.signal ? abortable(pendingTools, req.signal) : pendingTools);
      messages.push({
        role: 'user',
        content: results.map(({ call, result }): Anthropic.ToolResultBlockParam => ({ type: 'tool_result', tool_use_id: call.id, content: result.text })),
      });
    }
  } finally {
    if (inputTokens || outputTokens) {
      try {
        logCost(deps.ctx.db, {
          clubId: req.clubId,
          userId: req.userId,
          kind: 'chat',
          // A row that includes tokens billed at fast mode's price says so (D355).
          provider: usedSol ? 'mantle-sol' : fastInputTokens || fastOutputTokens ? 'anthropic-fast' : 'anthropic',
          model,
          inputUnits: inputTokens,
          outputUnits: outputTokens,
          costUsd: usedSol
            ? (inputTokens * config.CAL_SOL_INPUT_USD_PER_MILLION! + outputTokens * config.CAL_SOL_OUTPUT_USD_PER_MILLION!) / 1_000_000
            : estimateChatCostUsd(model, inputTokens, outputTokens) + (FAST_MODE_PRICE_MULTIPLIER - 1) * estimateChatCostUsd(model, fastInputTokens, fastOutputTokens),
        });
      } catch {
        deps.ctx.log.error('Could not record Cal model usage');
      }
    }
  }

  return { content: buildContent(finalText, toolContext.offeredChunkIds, deps.ctx, req), inputTokens, outputTokens, ...(truncated ? { truncated } : {}) };
}

/** Standard Claude API rates per 1M tokens (checked 2026-11-30). Haiku 5.5 has a higher tier above 100K prompt tokens. */
const CHAT_PRICE: Record<string, { in: number; out: number }> = {
  'claude-opus-5-5': { in: 4, out: 20 },
  'claude-sonnet-5-5': { in: 2, out: 10 },
  'claude-haiku-5-5': { in: 0.1, out: 0.5 },
};

export function estimateChatCostUsd(model: string, inputTokens: number, outputTokens: number): number {
  const price = CHAT_PRICE[model.replace(/^anthropic\./, '')] ?? CHAT_PRICE['claude-sonnet-5-5']!;
  return (inputTokens * price.in + outputTokens * price.out) / 1_000_000;
}

function buildContent(text: string, offered: ReadonlySet<string>, ctx: AppContext, req: ChatRequest): CalContentPart[] {
  const citations: CalContentPart[] = [];
  const cleaned = text.replace(CITE_MARKER, (_match, chunkId: string) => {
    if (!offered.has(chunkId)) return '';
    const part = citationFor(ctx, req, chunkId);
    if (!part) return '';
    citations.push(part);
    return ` [${citations.length}]`;
  });
  return [{ type: 'text', text: cleaned.trim() }, ...citations];
}

function citationFor(ctx: AppContext, req: ChatRequest, chunkId: string): CalContentPart | null {
  const chunk = chunkById(ctx.db, chunkId);
  if (!chunk || chunk.club_id !== req.clubId || chunk.source_type !== 'book' || !chunk.book_id || !inScope(req.books ?? null, chunk)) return null;
  const book = bookById(ctx.db, chunk.book_id);
  if (!book) return null;
  const gate = new CalGate(ctx.db, req.userId, req.wholeSeries);
  if (!gate.bookIncluded(book) || !gate.chunkReadable(book, chunk) || chunk.t_start === null) return null;
  return {
    type: 'citation',
    chunkId: chunk.id,
    bookId: book.id,
    bookTitle: book.title,
    chapterTitle: chunk.chapter_title,
    t: chunk.t_start,
    quote: chunk.text.slice(0, 280),
  };
}
