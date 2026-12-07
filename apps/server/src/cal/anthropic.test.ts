import type Anthropic from '@anthropic-ai/sdk';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { closeApp, fileOf, makeEpub, makeTestApp, setupOwner, uploadBook, type Client, type TestApp } from '../../test/helpers';
import { type ChatModel, runChatTurn } from './anthropic';
import { FakeEmbeddingsProvider } from './embeddings/fake';

type FinalMessage = Pick<Anthropic.Message, 'content' | 'stop_reason' | 'usage'>;

/** A scripted stand-in for Claude: returns the next entry of `script` on each turn, in order. */
class ScriptedModel implements ChatModel {
  calls: Anthropic.MessageParam[][] = [];
  params: Parameters<ChatModel['stream']>[0][] = [];
  constructor(private readonly script: FinalMessage[]) {}
  stream(params: Parameters<ChatModel['stream']>[0]) {
    this.params.push(params);
    this.calls.push(params.messages);
    const final = this.script[this.calls.length - 1] ?? this.script[this.script.length - 1]!;
    return {
      on: (_event: 'text', listener: (delta: string) => void) => {
        for (const block of final.content) if (block.type === 'text') listener(block.text);
      },
      finalMessage: () => Promise.resolve(final),
    };
  }
}

const usage = { input_tokens: 5, output_tokens: 5 } as Anthropic.Usage;
const textOnly = (text: string): FinalMessage => ({ content: [{ type: 'text', text, citations: null }] as unknown as Anthropic.ContentBlock[], stop_reason: 'end_turn', usage });

const ch1 = '<p>' + 'alpha '.repeat(200) + '.</p>';

async function userId(c: Client): Promise<string> {
  const me = await c.json<{ user: { id: string } }>(c.get('/api/me'), 200);
  return me.user.id;
}

describe('runChatTurn', () => {
  let t: TestApp;
  beforeEach(async () => {
    t = await makeTestApp({ CAL_EMBEDDING_PROVIDER: 'fake', ANTHROPIC_API_KEY: 'test-key-unused-with-model-override', CAL_MODEL: 'anthropic.claude-opus-5-5' });
  });
  afterEach(() => closeApp(t));

  it('returns Claude’s text when no tool is used', async () => {
    const { owner, club } = await setupOwner(t);
    const model = new ScriptedModel([textOnly('Hello there.')]);
    const result = await runChatTurn(
      { ctx: t.ctx, embeddings: null, model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi' },
    );
    expect(result.content).toEqual([{ type: 'text', text: 'Hello there.' }]);
    expect(model.params[0]).toMatchObject({ model: 'anthropic.claude-opus-5-5', max_tokens: 16_000, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    const costs = t.ctx.db.all<{ cost_usd: number }>('SELECT cost_usd FROM cal_cost_log WHERE club_id = ?', [club.id]);
    expect(costs).toHaveLength(1);
    expect(costs[0]?.cost_usd).toBeCloseTo(0.00012, 8);
  });

  it('caps a request’s output, thinking included, when the caller asks, and keeps adaptive thinking at the configured effort (D357)', async () => {
    const { owner, club } = await setupOwner(t);
    const ask = async (extra: { maxRoundTokens?: number; maxOutputTokens?: number }) => {
      const model = new ScriptedModel([textOnly('Hello there.')]);
      await runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', ...extra },
      );
      return model.params[0]!;
    };
    expect(await ask({ maxRoundTokens: 2048 })).toMatchObject({ max_tokens: 2048, thinking: { type: 'adaptive' }, output_config: { effort: 'low' } });
    // Text chat sets none: the model's own default stays.
    expect(await ask({})).toMatchObject({ max_tokens: 16_000, thinking: { type: 'adaptive' } });
    // The small single-answer budget (CarPlay, D168's route) is a different thing and still drops thinking.
    const small = await ask({ maxOutputTokens: 512 });
    expect(small).toMatchObject({ max_tokens: 512 });
    expect(small).not.toHaveProperty('thinking');
  });

  it('says when a reply stopped for want of room, and tells the round end why (D357)', async () => {
    const { owner, club } = await setupOwner(t);
    const run = async (stop: Anthropic.Message['stop_reason'], text: string) => {
      const reasons: unknown[] = [];
      const final: FinalMessage = { ...textOnly(text), stop_reason: stop };
      const result = await runChatTurn(
        { ctx: t.ctx, embeddings: null, model: new ScriptedModel([final]) },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', onRoundEnd: (reason) => reasons.push(reason) },
      );
      return { result, reasons };
    };
    const cut = await run('max_tokens', 'It was a dark and stormy');
    expect(cut.result.truncated).toBe(true);
    expect(cut.reasons).toEqual(['max_tokens']);
    // The text it did write is kept as it is: only what is spoken is cut short, never what is stored.
    expect(cut.result.content).toEqual([{ type: 'text', text: 'It was a dark and stormy' }]);
    const whole = await run('end_turn', 'Hello there.');
    expect(whole.result.truncated).toBeFalsy();
    expect(whole.reasons).toEqual(['end_turn']);
  });

  it('does not send an empty earlier reply back to the model, so a turn that ran out of room before any text cannot break the thread (D357)', async () => {
    const { owner, club } = await setupOwner(t);
    const thinkingOnly: FinalMessage = {
      content: [{ type: 'thinking', thinking: 'Let me think about chapter one at length.', signature: 'sig' }] as unknown as Anthropic.ContentBlock[],
      stop_reason: 'max_tokens',
      usage,
    };
    const first = await runChatTurn(
      { ctx: t.ctx, embeddings: null, model: new ScriptedModel([thinkingOnly]) },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'Tell me about chapter one.' },
    );
    // The starved turn stores a reply with no words in it.
    expect(first.truncated).toBe(true);
    expect(first.content).toEqual([{ type: 'text', text: '' }]);

    // The next turn replays the thread the way the routes build it, empty reply included.
    const second = new ScriptedModel([textOnly('Chapter one opens at the harbour.')]);
    await runChatTurn(
      { ctx: t.ctx, embeddings: null, model: second },
      {
        clubId: club.id,
        userId: await userId(owner),
        wholeSeries: false,
        contextLine: '',
        history: [
          { role: 'user', text: 'Tell me about chapter one.' },
          { role: 'assistant', text: '' },
          { role: 'user', text: 'Tell me about chapter one.' },
          { role: 'assistant', text: '   ' },
        ],
        message: 'Try again.',
      },
    );
    const sent = second.params[0]!.messages;
    // No message with nothing in it (the provider refuses one that is not last), and nothing else lost.
    expect(sent.filter((m) => (typeof m.content === 'string' ? m.content.trim() === '' : m.content.length === 0))).toEqual([]);
    expect(sent).toEqual([
      { role: 'user', content: 'Tell me about chapter one.' },
      { role: 'user', content: 'Tell me about chapter one.' },
      { role: 'user', content: 'Try again.' },
    ]);
  });

  it('counts a cancelled provider stream that emitted part of its answer', async () => {
    const { owner, club } = await setupOwner(t);
    const controller = new AbortController();
    const model: ChatModel = {
      stream: () => ({
        on: (_event, listener) => listener('The answer began here.'),
        async finalMessage() {
          controller.abort();
          throw controller.signal.reason;
        },
      }),
    };
    await expect(runChatTurn(
      { ctx: t.ctx, embeddings: null, model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', signal: controller.signal },
    )).rejects.toMatchObject({ name: 'AbortError' });
    const cost = t.ctx.db.get<{ input_units: number; output_units: number; cost_usd: number }>(
      'SELECT input_units, output_units, cost_usd FROM cal_cost_log WHERE club_id = ?', [club.id],
    );
    expect(cost?.input_units).toBeGreaterThan(0);
    expect(cost?.output_units).toBe(6);
    expect(cost?.cost_usd).toBeGreaterThan(0);
  });

  it('runs a tool call, then answers with a citation built from the tool result', async () => {
    const { owner, club } = await setupOwner(t);
    const file = fileOf('book.epub', makeEpub([ch1], { title: 'Alice Clone', author: 'Test' }), 'main', 'application/epub+zip');
    const result = await uploadBook(owner, club.id, 'epub', [file], { title: 'Alice Clone', author: 'Test' });
    await t.settle();
    const edition = t.ctx.db.get<{ id: string }>('SELECT id FROM editions WHERE book_id = ?', [result.bookId])!.id;
    await owner.post(`/api/books/${result.bookId}/progress/read-up-to`, { editionId: edition, locator: { kind: 'epub', section: 0, offset: 9999 } });
    const chunk = t.ctx.db.get<{ id: string }>('SELECT id FROM cal_chunks WHERE book_id = ?', [result.bookId])!;

    const model = new ScriptedModel([
      {
        content: [{ type: 'tool_use', id: 'call-1', name: 'search_library', input: { query: 'alpha' } }] as unknown as Anthropic.ContentBlock[],
        stop_reason: 'tool_use',
        usage,
      },
      textOnly(`There it is. [[cite:${chunk.id}]]`),
    ]);
    const chat = await runChatTurn(
      { ctx: t.ctx, embeddings: new FakeEmbeddingsProvider(), model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'tell me about alpha' },
    );
    const text = chat.content.find((c) => c.type === 'text');
    const citations = chat.content.filter((c) => c.type === 'citation');
    expect(text).toMatchObject({ text: 'There it is. [1]' });
    expect(citations).toHaveLength(1);
    expect(citations[0]).toMatchObject({ chunkId: chunk.id, bookId: result.bookId });
  });

  it('drops a citation marker naming a chunk that was never offered this turn (a guessed or stale id)', async () => {
    const { owner, club } = await setupOwner(t);
    const model = new ScriptedModel([textOnly('Spoiler-proof answer. [[cite:not-a-real-chunk]]')]);
    const chat = await runChatTurn(
      { ctx: t.ctx, embeddings: null, model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi' },
    );
    expect(chat.content).toHaveLength(1);
    expect(chat.content[0]).toMatchObject({ type: 'text', text: 'Spoiler-proof answer.' });
  });

  it('asks for the provider’s fast mode only when the caller does, and counts a fast turn at twice the price (D355)', async () => {
    const { owner, club } = await setupOwner(t);
    const ask = async (fast?: true) => {
      const model = new ScriptedModel([textOnly('Hello there.')]);
      await runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', ...(fast ? { fast } : {}) },
      );
      return model.params[0]!;
    };
    expect(await ask()).not.toHaveProperty('speed');
    expect(await ask(true)).toMatchObject({ speed: 'fast', thinking: { type: 'adaptive' }, output_config: { effort: 'low' }, max_tokens: 16_000 });
    const costs = t.ctx.db.all<{ cost_usd: number; provider: string }>('SELECT cost_usd, provider FROM cal_cost_log WHERE club_id = ? ORDER BY rowid', [club.id]);
    expect(costs.map((c) => c.cost_usd)).toEqual([expect.closeTo(0.00012, 8), expect.closeTo(0.00024, 8)]);
    // A row that was billed at fast mode's price says so, so that an admin can tell it later.
    expect(costs.map((c) => c.provider)).toEqual(['anthropic', 'anthropic-fast']);
  });

  it('counts a fast request at the standard price when the response says it was served at the standard speed', async () => {
    const { owner, club } = await setupOwner(t);
    const served = (speed: 'standard' | 'fast' | null): FinalMessage => ({ ...textOnly('Hello there.'), usage: { ...usage, speed } });
    for (const speed of ['standard', 'fast', null] as const) {
      await runChatTurn(
        { ctx: t.ctx, embeddings: null, model: new ScriptedModel([served(speed)]) },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true },
      );
    }
    const costs = t.ctx.db.all<{ cost_usd: number; provider: string }>('SELECT cost_usd, provider FROM cal_cost_log WHERE club_id = ? ORDER BY rowid', [club.id]);
    // Served standard: the standard price. Served fast, or not said (as asked): twice the price.
    expect(costs.map((c) => c.cost_usd)).toEqual([expect.closeTo(0.00012, 8), expect.closeTo(0.00024, 8), expect.closeTo(0.00024, 8)]);
    expect(costs.map((c) => c.provider)).toEqual(['anthropic', 'anthropic-fast', 'anthropic-fast']);
  });

  it('goes on at the standard speed when fast mode is rate limited before anything was written, and counts that at the standard price (D355)', async () => {
    const { owner, club } = await setupOwner(t);
    const params: Parameters<ChatModel['stream']>[0][] = [];
    const model: ChatModel = {
      stream: (p) => {
        params.push(p);
        const limited = params.length === 1;
        return {
          on: (_event, listener) => { if (!limited) listener('Hello there.'); },
          finalMessage: () => (limited ? Promise.reject(Object.assign(new Error('rate limited'), { status: 429 })) : Promise.resolve(textOnly('Hello there.'))),
        };
      },
    };
    const result = await runChatTurn(
      { ctx: t.ctx, embeddings: null, model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true },
    );
    expect(result.content).toEqual([{ type: 'text', text: 'Hello there.' }]);
    expect(params.map((p) => p.speed)).toEqual(['fast', undefined]);
    const cost = t.ctx.db.get<{ cost_usd: number }>('SELECT cost_usd FROM cal_cost_log WHERE club_id = ?', [club.id]);
    expect(cost?.cost_usd).toBeCloseTo(0.00012, 8);
  });

  describe('a rate limit on a fast request (D355)', () => {
    const rateLimited = () => Object.assign(new Error('rate limited'), { status: 429 });
    const toolRound = (text: string): FinalMessage => ({
      content: [
        ...(text ? [{ type: 'text', text, citations: null }] : []),
        { type: 'tool_use', id: 'call-1', name: 'whats_my_place', input: {} },
      ] as unknown as Anthropic.ContentBlock[],
      stop_reason: 'tool_use',
      usage,
    });
    /** A model that answers each request from `script`: a message, or a 429 (after `words` of text were streamed, if any). */
    const scripted = (script: ({ message: FinalMessage } | { limited: true; words?: string })[]) => {
      const requests: Parameters<ChatModel['stream']>[0][] = [];
      const model: ChatModel = {
        stream: (params) => {
          requests.push(params);
          const step = script[requests.length - 1] ?? script[script.length - 1]!;
          return {
            on: (_event, listener) => {
              if ('limited' in step) { if (step.words) listener(step.words); return; }
              for (const block of step.message.content) if (block.type === 'text') listener(block.text);
            },
            finalMessage: () => ('limited' in step ? Promise.reject(rateLimited()) : Promise.resolve(step.message)),
          };
        },
      };
      return { model, requests };
    };

    it('says it again at the standard speed when nothing was written yet, and counts that request at the standard price', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([{ limited: true }, { message: textOnly('Hello there.') }]);
      const spoken: string[] = [];
      const result = await runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true, onDelta: (d) => spoken.push(d) },
      );
      expect(result.content).toEqual([{ type: 'text', text: 'Hello there.' }]);
      expect(requests.map((p) => p.speed)).toEqual(['fast', undefined]);
      expect(spoken).toEqual(['Hello there.']);
      const cost = t.ctx.db.get<{ cost_usd: number }>('SELECT cost_usd FROM cal_cost_log WHERE club_id = ?', [club.id]);
      expect(cost?.cost_usd).toBeCloseTo(0.00012, 8);
    });

    it('does the same on a later round after the model wrote text before a tool call, without repeating any text or tool call', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([
        { message: toolRound('Let me check.') },
        { limited: true },
        { message: textOnly('You are at the start.') },
      ]);
      const spoken: string[] = [];
      let rounds = 0;
      const result = await runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'where am i', fast: true, onDelta: (d) => spoken.push(d), onRoundEnd: () => { rounds++; } },
      );
      // Round 1 at fast speed, round 2 refused and said again once at the standard speed.
      expect(requests.map((p) => p.speed)).toEqual(['fast', 'fast', undefined]);
      expect(spoken).toEqual(['Let me check.', 'You are at the start.']);
      expect(rounds).toBe(2);
      expect(result.content).toEqual([{ type: 'text', text: 'Let me check.\nYou are at the start.' }]);
      // The tool ran once: the retried request carries the same single tool result as the one that was refused.
      const toolResults = (params: (typeof requests)[number]) => params.messages.flatMap((m) => (Array.isArray(m.content) ? m.content.filter((b) => b.type === 'tool_result') : []));
      expect(toolResults(requests[1]!)).toHaveLength(1);
      expect(toolResults(requests[2]!)).toEqual(toolResults(requests[1]!));
      expect(requests[2]!.messages).toEqual(requests[1]!.messages);
      // Round 1 at twice the price, round 2 (the refused request cost nothing: no tokens were reported) at the standard price.
      const cost = t.ctx.db.get<{ cost_usd: number }>('SELECT cost_usd FROM cal_cost_log WHERE club_id = ?', [club.id]);
      expect(cost?.cost_usd).toBeCloseTo(0.00024 + 0.00012, 8);
    });

    it('does not hide a rate limit that came after words of the same request were streamed', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([{ limited: true, words: 'Hello' }]);
      const spoken: string[] = [];
      await expect(runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true, onDelta: (d) => spoken.push(d) },
      )).rejects.toMatchObject({ status: 429 });
      expect(requests).toHaveLength(1);
      expect(spoken).toEqual(['Hello']);
    });

    it('does not hide a rate limit on a later round that came after words of that round were streamed', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([{ message: toolRound('') }, { limited: true, words: 'Found it' }]);
      await expect(runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true },
      )).rejects.toMatchObject({ status: 429 });
      expect(requests).toHaveLength(2);
    });

    it('says it again at most once: a second refusal at the standard speed ends the turn', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([{ limited: true }]);
      await expect(runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi', fast: true },
      )).rejects.toMatchObject({ status: 429 });
      expect(requests.map((p) => p.speed)).toEqual(['fast', undefined]);
    });

    it('never retries a rate limit on a request that was not asking for fast mode', async () => {
      const { owner, club } = await setupOwner(t);
      const { model, requests } = scripted([{ limited: true }]);
      await expect(runChatTurn(
        { ctx: t.ctx, embeddings: null, model },
        { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'hi' },
      )).rejects.toMatchObject({ status: 429 });
      expect(requests).toHaveLength(1);
    });
  });

  it('stops after MAX_TOOL_TURNS even if the model keeps asking for tools', async () => {
    const { owner, club } = await setupOwner(t);
    const loopingToolUse: FinalMessage = {
      content: [{ type: 'tool_use', id: 'call-x', name: 'whats_my_place', input: {} }] as unknown as Anthropic.ContentBlock[],
      stop_reason: 'tool_use',
      usage,
    };
    const model = new ScriptedModel(Array.from({ length: 10 }, () => loopingToolUse));
    const chat = await runChatTurn(
      { ctx: t.ctx, embeddings: null, model },
      { clubId: club.id, userId: await userId(owner), wholeSeries: false, contextLine: '', history: [], message: 'loop' },
    );
    expect(model.calls.length).toBe(6);
    expect(model.params.every((params) => params.output_config?.effort === 'low' && params.thinking?.type === 'adaptive')).toBe(true);
    expect(chat.content[0]).toMatchObject({ type: 'text' });
  });
});
