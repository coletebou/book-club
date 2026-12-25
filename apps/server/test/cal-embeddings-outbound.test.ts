import { type RequestListener, type ServerResponse, createServer } from 'node:http';
import { type AddressInfo } from 'node:net';
import { inspect } from 'node:util';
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
/** The same for a shelf item, which is also uploaded, read and tried again. */
const SHELF_PATIENCE_MS = 10_000;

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

/** Everything an error carries, at every level of its causes: message, stack and any other field. */
function everythingIn(error: unknown): string {
  const said: string[] = [];
  const seen = new Set<unknown>();
  let level = error;
  while (level instanceof Error && !seen.has(level)) {
    seen.add(level);
    said.push(level.message, level.stack ?? '', inspect({ ...level }, { depth: 6 }));
    level = level.cause;
  }
  if (!(level instanceof Error)) said.push(inspect(level, { depth: 6 }));
  return said.join('\n');
}

/** A rejected key, as OpenAI words it: the message quotes part of the key, the codes say what is wrong. */
const refusal = { error: { message: 'Incorrect API key provided: sk-ab**yz', type: 'invalid_request_error', code: 'invalid_api_key' } };

const providers: [string, (key?: string) => EmbeddingsProvider, (vectors: number[][]) => unknown][] = [
  // OpenAI may answer out of order: each vector says which text it is for.
  ['OpenAI', (key = 'k') => new OpenAiEmbeddingsProvider(key), (vectors) => ({ data: vectors.map((embedding, index) => ({ embedding, index })).reverse() })],
  ['Gemini', (key = 'k') => new GeminiEmbeddingsProvider(key), (vectors) => ({ embeddings: vectors.map((values) => ({ values })) })],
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
    expect(failure.message).toBe(`${name} embeddings: no answer in 60 s`);
    expect(failure).toBeInstanceOf(RetryableEmbedError);
    expect(deadlines).toEqual([60_000]);
  });

  it('gives up on it just the same for a caller with a signal of its own that never calls it off', async () => {
    cutDeadlines();
    answer = () => {};
    const failure = await failureOf(make().embed(['a'], new AbortController().signal));
    expect(failure.message).toBe(`${name} embeddings: no answer in 60 s`);
  });

  it('counts the deadline over the answer’s body too', async () => {
    cutDeadlines();
    answer = (res) => void res.writeHead(200, { 'content-type': 'application/json' }).write('{');
    expect((await failureOf(make().embed(['a']))).message).toBe(`${name} embeddings: no answer in 60 s`);
  });

  it('ends with the caller’s own reason when the caller calls it off', async () => {
    const caller = new AbortController();
    const reason = new Error('the reader left');
    answer = () => caller.abort(reason);
    expect(await failureOf(make().embed(['a'], caller.signal))).toBe(reason);
  });

  it('says why it was refused by the provider’s codes, in its cause, and repeats none of its prose', async () => {
    answer = json(401, refusal);
    const failure = await failureOf(make().embed(['a']));
    expect(failure.message).toBe(`${name} embeddings failed: 401`);
    expect((failure.cause as Error).message).toBe('invalid_request_error, invalid_api_key');
    expect(inspect(failure)).not.toContain('sk-ab');
  });

  it('repeats nothing of a request that could not be sent, which may quote the key', async () => {
    let raw: unknown;
    vi.stubGlobal('fetch', (url: string, init: RequestInit) => {
      const error = new TypeError(`cannot send ${url} ${JSON.stringify(init.headers)}`, { cause: { code: 'ERR_FAKE' } });
      raw = error;
      return Promise.reject(error);
    });
    const failure = await failureOf(make('fake-key').embed(['a']));
    expect(failure.message).toBe(`${name} embeddings failed: the request could not be completed`);
    expect((failure.cause as Error).message).toBe('TypeError ERR_FAKE');
    // The original quotes the key, and would be found however deep it was attached.
    expect(everythingIn(new Error('outer', { cause: new Error('inner', { cause: raw }) }))).toContain('fake-key');
    expect(everythingIn(failure)).not.toContain('fake-key');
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

it('refuses OpenAI’s answer when two vectors claim the same text', async () => {
  answer = json(200, { data: [{ embedding: [1, 2], index: 0 }, { embedding: [3, 4], index: 0 }] });
  const failure = await failureOf(new OpenAiEmbeddingsProvider('k').embed(['a', 'b']));
  expect(failure.message).toBe('OpenAI embeddings failed: the answer was not one vector for each text');
});

describe('Cal’s shelf when the embeddings provider fails', () => {
  /** Upload one item with this key set: what the club is then shown of it, and what the log says of its failure. */
  async function uploadWith(key: string): Promise<{ shown: { status: string; error: string | null }[]; logged: string[] }> {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: key });
    try {
      const warn = vi.spyOn(app.ctx.log, 'warn');
      const { owner, club } = await setupOwner(app);
      await allowCal(owner);
      const upload = await owner.request({ method: 'POST', url: `/api/clubs/${club.id}/cal/shelf/upload?kind=txt&title=Guide`, headers: { 'content-type': 'text/plain' }, payload: new TextEncoder().encode('A study guide.') });
      expect(upload.statusCode).toBe(201);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([app.settle(), new Promise((resolve) => (timer = setTimeout(resolve, SHELF_PATIENCE_MS)))]).finally(() => clearTimeout(timer));
      const shelf = (await owner.get(`/api/clubs/${club.id}/cal/shelf`)).json<{ status: string; error: string | null }[]>();
      const logged = warn.mock.calls.map((call) => inspect(call, { depth: 6 })).filter((line) => line.includes('shelf indexing failed'));
      return { shown: shelf.map(({ status, error }) => ({ status, error })), logged };
    } finally {
      // A request still unanswered would keep the app from closing.
      for (const res of answered) res.destroy();
      await closeApp(app);
    }
  }

  it('shows the club that indexing failed, not what the provider said about the server’s key, and logs why', async () => {
    answer = json(401, refusal);
    const { shown, logged } = await uploadWith('test-only');
    expect(requests).toBe(1);
    expect(shown).toEqual([{ status: 'failed', error: 'OpenAI embeddings failed: 401' }]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).toContain('OpenAI embeddings failed: 401');
    expect(logged[0]).toContain('invalid_api_key');
    expect(logged[0]).not.toMatch(/sk-ab|study guide/);
  });

  it('neither shows nor logs a key that no header can carry, which fetch quotes when it refuses it', async () => {
    const { shown, logged } = await uploadWith('fake-key\nX');
    expect(requests).toBe(0);
    expect(shown).toEqual([{ status: 'failed', error: 'OpenAI embeddings failed: the request could not be completed' }]);
    expect(logged).toHaveLength(1);
    expect(logged[0]).not.toContain('fake-key');
  });

  it('indexes the item on another try when a request is never answered, instead of waiting on it', async () => {
    cutDeadlines();
    answer = (res) => {
      if (requests > 1) json(200, { data: [{ embedding: [1, 2], index: 0 }] })(res);
    };
    const { shown, logged } = await uploadWith('test-only');
    expect(shown).toEqual([{ status: 'ready', error: null }]);
    expect(requests).toBe(2);
    expect(logged).toEqual([]);
  }, 30_000);

  it('says in words that the answer held no vector for the text, and logs it', async () => {
    answer = json(200, { data: [] });
    const { shown, logged } = await uploadWith('test-only');
    expect(shown).toEqual([{ status: 'failed', error: 'OpenAI embeddings failed: the answer was not one vector for each text' }]);
    expect(logged).toHaveLength(1);
  });
});
