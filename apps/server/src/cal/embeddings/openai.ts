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
 */
const REQUEST_TIMEOUT_MS = 30_000;

const AnswerSchema = z.object({
  data: z.array(z.object({ embedding: z.array(z.number()).min(1), index: z.number() })),
  usage: z.object({ total_tokens: z.number().nullish() }).nullish(),
});

export class OpenAiEmbeddingsProvider implements EmbeddingsProvider {
  readonly name = 'openai';
  readonly dim: number;

  constructor(private readonly apiKey: string, readonly model = 'text-embedding-3-small') {
    this.dim = DIMS[model] ?? 1536;
  }

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbedResult> {
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch('https://api.openai.com/v1/embeddings', {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json', authorization: `Bearer ${this.apiKey}` },
        body: JSON.stringify({ model: this.model, input: texts }),
      });
      if (res.status === 429 || res.status >= 500) throw new RetryableEmbedError(`OpenAI embeddings: ${res.status}`);
      if (!res.ok) {
        // What it said goes in the cause, never the message: a shelf item shows its message to the whole club.
        throw new Error(`OpenAI embeddings failed: ${res.status}`, { cause: new Error((await res.text()).slice(0, 500)) });
      }
      const answer = AnswerSchema.safeParse(await res.json().catch((err: unknown) => {
        if (!(err instanceof SyntaxError)) throw err;
      }));
      if (!answer.success || answer.data.data.length !== texts.length) throw new Error('OpenAI embeddings failed: the answer was not one vector for each text');
      const body = answer.data;
      const vectors = [...body.data].sort((a, b) => a.index - b.index).map((d) => new Float32Array(d.embedding));
      const inputUnits = body.usage?.total_tokens ?? texts.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
      const price = PRICE_PER_TOKEN[this.model] ?? PRICE_PER_TOKEN['text-embedding-3-small']!;
      return { vectors, inputUnits, costUsd: inputUnits * price };
    } catch (err) {
      if (deadline.aborted && !signal?.aborted) throw new RetryableEmbedError(`OpenAI embeddings: no answer in ${REQUEST_TIMEOUT_MS / 1000} s`, { cause: err });
      throw err;
    }
  }
}
