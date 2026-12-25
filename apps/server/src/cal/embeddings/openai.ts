import { z } from 'zod';
import { type EmbedResult, type EmbeddingsProvider, RetryableEmbedError } from './provider';

/** $ per input token, OpenAI's published embedding prices (checked 2026-10-28; cost is logged, not billed from this). */
const PRICE_PER_TOKEN: Record<string, number> = {
  'text-embedding-3-small': 0.02 / 1_000_000,
  'text-embedding-3-large': 0.13 / 1_000_000,
};

const DIMS: Record<string, number> = {
  'text-embedding-3-small': 1536,
  'text-embedding-3-large': 3072,
};

/**
 * For the whole request, its answer's body included. Indexing passes no signal of its own and runs one
 * job at a time, so a provider that never answered would hold up every book and shelf item behind it.
 * A minute, since a full batch is no small request: 64 chunks (EMBED_BATCH_SIZE) of about 500 tokens,
 * answered with megabytes of JSON at 3072 numbers a chunk, which a slow but healthy link must have time for.
 */
const REQUEST_TIMEOUT_MS = 60_000;

const AnswerSchema = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()).min(1), index: z.number() })),
  usage: z.object({ total_tokens: z.number().nullish() }).nullish(),
});

/** The words a provider's refusal uses as codes (`invalid_api_key`, `INVALID_ARGUMENT`): its prose may quote the key or the text it was sent. */
const CODES = /"([a-z]+(?:_[a-z]+)+|[A-Z]+(?:_[A-Z]+)+)"/g;

function jsonOrNothing(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

/**
 * A request that could not be completed. Its cause is the original error's name and code alone, never
 * the original itself: fetch quotes the key when no header can carry it, and a logged error's causes
 * are logged too.
 */
function requestFailure(err: unknown): Error {
  const name = err instanceof Error ? err.name : 'unknown';
  const code = (err as { cause?: { code?: unknown } }).cause?.code;
  return new Error('OpenAI embeddings failed: the request could not be completed', { cause: new Error(typeof code === 'string' ? `${name} ${code}` : name) });
}

export class OpenAiEmbeddingsProvider implements EmbeddingsProvider {
  readonly name = 'openai';
  readonly dim: number;

  constructor(private readonly apiKey: string, readonly model = 'text-embedding-3-small') {
    this.dim = DIMS[model] ?? 1536;
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbedResult> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    let text = '';
    try {
      res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, input: texts }),
      });
      if (res.status === 429 || res.status >= 500) await res.body?.cancel().catch(() => {});
      else text = await res.text();
    } catch (err) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new RetryableEmbedError(`OpenAI embeddings: no answer in ${REQUEST_TIMEOUT_MS / 1000} s`);
      throw requestFailure(err);
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableEmbedError(`OpenAI embeddings: ${res.status}`);
    if (!res.ok) {
      const codes = [...text.matchAll(CODES)].map((match) => match[1]).join(', ').slice(0, 500);
      throw new Error(`OpenAI embeddings failed: ${res.status}`, codes ? { cause: new Error(codes) } : undefined);
    }
    const answer = AnswerSchema.safeParse(jsonOrNothing(text));
    const data = answer.success ? [...answer.data.data].sort((a, b) => a.index - b.index) : [];
    // Each text's index exactly once: in order, the indexes are 0, 1, 2…
    if (!answer.success || data.length !== texts.length || data.some((d, i) => d.index !== i)) throw new Error('OpenAI embeddings failed: the answer was not one vector for each text');
    const vectors = data.map((d) => new Float32Array(d.embedding));
    const inputUnits = answer.data.usage?.total_tokens ?? texts.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
    const price = PRICE_PER_TOKEN[this.model] ?? PRICE_PER_TOKEN['text-embedding-3-small']!;
    return { vectors, inputUnits, costUsd: inputUnits * price };
  }
}
