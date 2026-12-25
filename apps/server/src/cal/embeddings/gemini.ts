import { z } from 'zod';
import { type EmbedResult, type EmbeddingsProvider, RetryableEmbedError } from './provider';

/** $ per input token for Gemini embeddings (checked 2026-10-28; gemini-embedding-001 is free up to generous limits, priced beyond). */
const PRICE_PER_TOKEN = 0.15 / 1_000_000;

/**
 * For the whole request, its answer's body included. Indexing passes no signal of its own and runs one
 * job at a time, so a provider that never answered would hold up every book and shelf item behind it.
 * A minute, since a full batch is no small request: 64 chunks (EMBED_BATCH_SIZE) of about 500 tokens,
 * answered with megabytes of JSON at 3072 numbers a chunk, which a slow but healthy link must have time for.
 */
const REQUEST_TIMEOUT_MS = 60_000;

const AnswerSchema = z.object({ embeddings: z.array(z.object({ values: z.array(z.number()).min(1) })) });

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
  return new Error('Gemini embeddings failed: the request could not be completed', { cause: new Error(typeof code === 'string' ? `${name} ${code}` : name) });
}

export class GeminiEmbeddingsProvider implements EmbeddingsProvider {
  readonly name = 'gemini';
  readonly dim = 3072;

  constructor(private readonly apiKey: string, readonly model = 'gemini-embedding-001') {}

  async embed(texts: readonly string[], signal?: AbortSignal): Promise<EmbedResult> {
    const url = `https://generativelanguage.googleapis.com/v1beta/models/${this.model}:batchEmbedContents?key=${this.apiKey}`;
    const deadline = AbortSignal.timeout(REQUEST_TIMEOUT_MS);
    let res: Response;
    let text = '';
    try {
      res = await fetch(url, {
        method: 'POST',
        signal: signal ? AbortSignal.any([signal, deadline]) : deadline,
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          requests: texts.map((t) => ({ model: `models/${this.model}`, content: { parts: [{ text: t }] } })),
        }),
      });
      if (res.status === 429 || res.status >= 500) await res.body?.cancel().catch(() => {});
      else text = await res.text();
    } catch (err) {
      signal?.throwIfAborted();
      if (deadline.aborted) throw new RetryableEmbedError(`Gemini embeddings: no answer in ${REQUEST_TIMEOUT_MS / 1000} s`);
      throw requestFailure(err);
    }
    if (res.status === 429 || res.status >= 500) throw new RetryableEmbedError(`Gemini embeddings: ${res.status}`);
    if (!res.ok) {
      const codes = [...text.matchAll(CODES)].map((match) => match[1]).join(', ').slice(0, 500);
      throw new Error(`Gemini embeddings failed: ${res.status}`, codes ? { cause: new Error(codes) } : undefined);
    }
    const answer = AnswerSchema.safeParse(jsonOrNothing(text));
    if (!answer.success || answer.data.embeddings.length !== texts.length) throw new Error('Gemini embeddings failed: the answer was not one vector for each text');
    const vectors = answer.data.embeddings.map((e) => new Float32Array(e.values));
    const inputUnits = texts.reduce((s, t) => s + Math.ceil(t.length / 4), 0);
    return { vectors, inputUnits, costUsd: inputUnits * PRICE_PER_TOKEN };
  }
}
