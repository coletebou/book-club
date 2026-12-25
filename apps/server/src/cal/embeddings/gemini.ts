import { z } from 'zod';
import { type EmbedResult, type EmbeddingsProvider, RetryableEmbedError } from './provider';

/** $ per input token for Gemini embeddings (checked 2026-10-28; gemini-embedding-001 is free up to generous limits, priced beyond). */
const PRICE_PER_TOKEN = 0.15 / 1_000_000;

/**
 * For the whole request, its answer's body included. Indexing passes no signal of its own and runs one
 * job at a time, so a provider that never answered would hold up every book and shelf item behind it.
 */
const REQUEST_TIMEOUT_MS = 30_000;

const AnswerSchema = z.object({ embeddings: z.array(z.object({ values: z.array(z.number()).min(1) })) });

export class GeminiEmbeddingsProvider implements EmbeddingsProvider {
  readonly name = 'gemini';
  readonly dim = 3072;

  constructor(private readonly apiKey: string, readonly model = 'gemini-embedding-001') {}

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbedResult> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:batchEmbedContents?key=${this.apiKey}`;
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    try {
      const res = await fetch(url, {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: texts.map((t) => ({ model: `models/${this.model}`, content: { parts: [{ text: t }] } })),
        }),
      });
      if (res.status === 429 || res.status >= 500) throw new RetryableEmbedError(`Gemini embeddings: ${res.status}`);
      if (!res.ok) {
        // What it said goes in the cause, never the message: a shelf item shows its message to the whole club.
        throw new Error(`Gemini embeddings failed: ${res.status}`, { cause: new Error((await res.text()).slice(0, 500)) });
      }
      const answer = AnswerSchema.safeParse(await res.json().catch((err: unknown) => {
        if (!(err instanceof SyntaxError)) throw err;
      }));
      if (!answer.success || answer.data.embeddings.length !== texts.length) throw new Error('Gemini embeddings failed: the answer was not one vector for each text');
      const body = answer.data;
      const vectors = body.embeddings.map((e) => new Float32Array(e.values));
      const inputUnits = texts.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
      return { vectors, inputUnits, costUsd: inputUnits * PRICE_PER_TOKEN };
    } catch (err) {
      if (deadline.aborted && !signal?.aborted) throw new RetryableEmbedError(`Gemini embeddings: no answer in ${REQUEST_TIMEOUT_MS / 1000} s`, { cause: err });
      throw err;
    }
  }
}
