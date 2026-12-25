import { type RequestListener, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { GeminiEmbeddingsProvider } from '../src/cal/embeddings/gemini';
import { OpenAiEmbeddingsProvider } from '../src/cal/embeddings/openai';
import { type EmbeddingsProvider, RetryableEmbedError } from '../src/cal/embeddings/provider';
import { allowCal, closeApp, makeTestApp, setupOwner } from './helpers';

/*
 * The embeddings providers against a real local HTTP server that misbehaves: every request they
 * make is sent to it instead of the provider's own address. Where it never answers, the deadline
 * they ask for is cut to DEADLINE_MS, so that they give up within the test (or, with no deadline,
 * are still waiting at PATIENCE_MS).
 */
const DEADLINE_MS = 150;
const PATIENCE_MS = 2_000;

const answered: ServerResponse[] = [];
let answer: (res: ServerResponse) => void;
let requests = 0;
const listener: RequestListener = (req, res) => {
  requests++;
  answered.push(res);
  req.resume();
  req.on('end', () => answer(res));
};
let server: ReturnType<typeof createServer>;

beforeEach(async () => {
  requests = 0;
  server = createServer(listener);
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const stub = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
  const realFetch = globalThis.fetch;
  vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) =>
    realFetch(typeof input === 'string' && /^https:\/\/(api\.openai\.com|generativelanguage\.googleapis\.com)\//.test(input) ? stub : input, init));
});

/** Cuts every deadline asked for from now on to DEADLINE_MS, keeping what was asked. */
function cutDeadlines(): number[] {
  const asked: number[] = [];
  const realTimeout = AbortSignal.timeout.bind(AbortSignal);
  vi.spyOn(AbortSignal, 'timeout').mockImplementation((ms) => {
    asked.push(ms);
    return realTimeout(Math.min(ms, DEADLINE_MS));
  });
  return asked;
}

afterEach(async () => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  for (const res of answered.splice(0)) res.destroy();
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

const json = (status: number, body: unknown) => (res: ServerResponse) => void res.writeHead(status, { 'content-type': 'application/json' }).end(JSON.stringify(body));

/** What `run` failed with, or that it is still waiting after PATIENCE_MS. */
async function failureOf(run: Promise<unknown>): Promise<Error> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const waiting = new Promise<Error>((resolve) => (timer = setTimeout(() => resolve(new Error('still waiting')), PATIENCE_MS)));
  const failed = run.then(() => new Error('it succeeded'), (err: Error) => err);
  return Promise.race([failed, waiting]).finally(() => clearTimeout(timer));
}

const providers: [string, () => EmbeddingsProvider, (vectors: number[][]) => unknown][] = [
  // OpenAI may answer out of order: each vector says which text it is for.
  ['OpenAI', () => new OpenAiEmbeddingsProvider('k'), (vectors) => ({ data: vectors.map((embedding, index) => ({ embedding, index })).reverse() })],
  ['Gemini', () => new GeminiEmbeddingsProvider('k'), (vectors) => ({ embeddings: vectors.map((values) => ({ values })) })],
];

describe.each(providers)('%s embeddings when the provider misbehaves', (name, make, answerOf) => {
  it('reads an answer with one vector for each text, in the order of the texts', async () => {
    answer = json(200, answerOf([[1, 2], [3, 4]]));
    const { vectors } = await make().embed(['a', 'b']);
    expect(vectors.map((v) => [...v])).toEqual([[1, 2], [3, 4]]);
  });

  it('gives up on one that accepts the request and never answers, as worth another try', async () => {
    const deadlines = cutDeadlines();
    answer = () => {};
    const failure = await failureOf(make().embed(['a']));
    expect(failure.message).toBe(`${name} embeddings: no answer in 30 s`);
    expect(failure).toBeInstanceOf(RetryableEmbedError);
    expect(deadlines).toEqual([30_000]);
  });

  it('counts the deadline over the answer’s body too', async () => {
    cutDeadlines();
    answer = (res) => void res.writeHead(200, { 'content-type': 'application/json' }).write('{');
    expect((await failureOf(make().embed(['a']))).message).toBe(`${name} embeddings: no answer in 30 s`);
  });

  it('ends with the caller’s own reason when the caller calls it off', async () => {
    const caller = new AbortController();
    const reason = new Error('the reader left');
    answer = () => caller.abort(reason);
    expect(await failureOf(make().embed(['a'], caller.signal))).toBe(reason);
  });

  it('keeps what a refusal said out of its message, and in its cause', async () => {
    answer = json(401, { error: { message: 'Incorrect API key provided: sk-ab**yz' } });
    const failure = await failureOf(make().embed(['a']));
    expect(failure.message).toBe(`${name} embeddings failed: 401`);
    expect((failure.cause as Error).message).toContain('Incorrect API key');
  });

  it.each<[string, (res: ServerResponse) => void]>([
    ['an HTML page', (res) => void res.writeHead(200, { 'content-type': 'text/html' }).end('<!doctype html><p>Maintenance</p>')],
    ['JSON without vectors', json(200, { ok: true })],
    ['null', json(200, null)],
    ['fewer vectors than texts', json(200, answerOf([[1, 2]]))],
  ])('refuses a 200 that is %s', async (_what, misbehave) => {
    answer = misbehave;
    expect((await failureOf(make().embed(['a', 'b']))).message).toBe(`${name} embeddings failed: the answer was not one vector for each text`);
  });
});

describe('Cal’s shelf when the embeddings provider fails', () => {
  it('shows the club that indexing failed, not what the provider said about the server’s key', async () => {
    answer = json(401, { error: { message: 'Incorrect API key provided: sk-ab**yz' } });
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: 'test-only' });
    try {
      const { owner, club } = await setupOwner(app);
      await allowCal(owner);
      const upload = await owner.request({ method: 'POST', url: `/api/clubs/${club.id}/cal/shelf/upload?kind=txt&title=Guide`, headers: { 'content-type': 'text/plain' }, payload: new TextEncoder().encode('A study guide.') });
      expect(upload.statusCode).toBe(201);
      await app.settle();
      expect(requests).toBe(1);
      const shelf = (await owner.get(`/api/clubs/${club.id}/cal/shelf`)).json<{ status: string; error: string | null }[]>();
      expect(shelf.map(({ status, error }) => ({ status, error }))).toEqual([{ status: 'failed', error: 'OpenAI embeddings failed: 401' }]);
    } finally {
      await closeApp(app);
    }
  });
});
