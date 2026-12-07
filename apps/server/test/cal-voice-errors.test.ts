import { afterEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { FakeSttProvider } from '../src/cal/voice/fake';
import { type Client, type TestApp, allowCal, closeApp, makeTestApp, setupOwner } from './helpers';

/**
 * What the listener is told when the voice path fails (D358), through the real providers, the real retry and
 * fallback and the real route, with a network that answers from a script: no request leaves this machine.
 */

interface Event {
  readonly type: string;
  readonly message?: string;
  readonly text?: string;
  readonly mimeType?: string;
  readonly outcome?: string;
  readonly replyId?: string;
}

const VOICE_DOWN = "Cal's voice service isn't answering right now. Try again in a moment, or type your question.";
const NOT_UNDERSTOOD = "Cal couldn't make out that recording. Check your microphone, then try again.";
const TOO_LONG = 'That recording was too long for Cal to transcribe. Keep it shorter and try again.';
const NOT_SPOKEN = "Cal's answer is saved in this conversation, but the voice service couldn't read all of it aloud. Read it there, or try again in a moment.";
const GENERIC = 'Cal had trouble with that. Try again.';

const ELEVENLABS_STT = 'https://api.elevenlabs.io/v1/speech-to-text';
const OPENAI_STT = 'https://api.openai.com/v1/audio/transcriptions';
const OPENAI_TTS = 'https://api.openai.com/v1/audio/speech';
const isElevenLabsTts = (url: string) => url.startsWith('https://api.elevenlabs.io/v1/text-to-speech/');
const status = (code: number) => new Response('scripted failure', { status: code });
const mp3 = () => new Response(Uint8Array.from([0xff, 0xfb, 0x90, 0x00]), { status: 200, headers: { 'content-type': 'audio/mpeg' } });

describe('what the listener is told when the voice path fails (D358)', () => {
  let app: TestApp;
  let owner: Client;
  let clubId: string;
  let conversationId: string;
  const sockets: WebSocket[] = [];
  /** The addresses the providers asked for, in order. */
  let asked: string[];

  async function start(env: Record<string, string>, answer: (url: string) => Response) {
    app = await makeTestApp({
      ANTHROPIC_API_KEY: 'test-key', CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_RATE_LIMIT_PER_MINUTE: '1000',
      ELEVENLABS_API_KEY: 'el-test', OPENAI_API_KEY: 'sk-test', ...env,
    });
    ({ owner, club: { id: clubId } } = await setupOwner(app));
    await allowCal(owner);
    conversationId = (await owner.json<{ id: string }>(owner.post(`/api/clubs/${clubId}/cal/conversations`, {}), 201)).id;
    const realFetch = globalThis.fetch;
    asked = [];
    vi.stubGlobal('fetch', (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      const url = input instanceof Request ? input.url : String(input);
      if (url.startsWith(`${app.baseUrl}/`)) return realFetch(input, init);
      asked.push(url);
      return Promise.resolve(answer(url));
    });
  }

  /** One push-to-talk turn: everything the server sends until the turn is done or fails. */
  async function turn(streamSpeech = false, endsWithClose = false): Promise<{ events: Event[]; audio: number }> {
    const socket = new WebSocket(`${app.baseUrl.replace(/^http/, 'ws')}/ws/cal/voice?clubId=${clubId}&conversationId=${conversationId}`, { headers: { cookie: owner.cookieHeader, origin: app.baseUrl } });
    sockets.push(socket);
    const events: Event[] = [];
    let audio = 0;
    const finished = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timed out; saw ${events.map((e) => e.type).join(' ')}`)), 8000);
      socket.on('message', (data: Buffer, isBinary: boolean) => {
        if (isBinary) {
          audio += data.byteLength;
          return;
        }
        const event = JSON.parse(data.toString()) as Event;
        events.push(event);
        if (event.type === 'turnDone' || event.type === 'error') {
          clearTimeout(timer);
          resolve();
        }
      });
      // A member whose consent is gone is cut off without a word (the socket closes), which is how such a turn ends.
      if (endsWithClose) socket.on('close', () => { clearTimeout(timer); resolve(); });
    });
    await new Promise<void>((resolve, reject) => { socket.once('open', resolve); socket.once('error', reject); });
    socket.send(JSON.stringify({ type: 'start', mimeType: 'audio/webm', ...(streamSpeech ? { streamSpeech: true } : {}) }));
    socket.send(Buffer.from('pretend speech'));
    socket.send(JSON.stringify({ type: 'end' }));
    await finished;
    return { events, audio };
  }

  const roles = async () => (await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${conversationId}`), 200)).messages.map((m) => m.role);
  /** The id of the assistant message saved in the conversation (the last one), or undefined when there is none. */
  const savedReplyId = async () => (await owner.json<{ messages: { id: string; role: string }[] }>(owner.get(`/api/cal/conversations/${conversationId}`), 200)).messages.filter((m) => m.role === 'assistant').at(-1)?.id;
  const costs = () => app.ctx.db.all<{ kind: string; provider: string; cost_usd: number }>('SELECT kind, provider, cost_usd FROM cal_cost_log ORDER BY rowid');

  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await closeApp(app);
  });

  describe('hearing the listener', () => {
    const stt = { CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'fake' };

    it('says the voice service is down, after one more try, when it keeps answering 503', async () => {
      await start(stt, () => status(503));
      const { events } = await turn();
      expect(events).toEqual([{ type: 'error', message: VOICE_DOWN }]);
      expect(asked).toEqual([ELEVENLABS_STT, ELEVENLABS_STT]);
      expect(await roles()).toEqual([]);
    });

    it('says the voice service is down at once when its key is refused: asking again would change nothing', async () => {
      await start(stt, () => status(401));
      expect((await turn()).events).toEqual([{ type: 'error', message: VOICE_DOWN }]);
      expect(asked).toEqual([ELEVENLABS_STT]);
    });

    it('says the recording could not be made out when the provider refuses it as invalid, and does not ask again', async () => {
      await start(stt, () => status(422));
      expect((await turn()).events).toEqual([{ type: 'error', message: NOT_UNDERSTOOD }]);
      expect(asked).toEqual([ELEVENLABS_STT]);
    });

    it('says the recording was too long when the provider refuses its size', async () => {
      await start(stt, () => status(413));
      expect((await turn()).events).toEqual([{ type: 'error', message: TOO_LONG }]);
    });

    it('keeps the old words for a failure that is not the voice service\'s', async () => {
      await start({ CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake' }, () => status(500));
      vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockRejectedValueOnce(new Error('something else broke'));
      expect((await turn()).events).toEqual([{ type: 'error', message: GENERIC }]);
    });

    it('turns to the second provider when the first is down, answers, and logs the cost against the one that charged', async () => {
      await start({ ...stt, CAL_STT_FALLBACK_PROVIDER: 'openai' }, (url) => (url === OPENAI_STT ? Response.json({ text: 'Tell me about chapter one.' }) : status(503)));
      const { events } = await turn();
      expect(events[0]).toEqual({ type: 'transcript', text: 'Tell me about chapter one.' });
      expect(events.at(-1)).toMatchObject({ type: 'turnDone', outcome: 'answered' });
      expect(asked).toEqual([ELEVENLABS_STT, ELEVENLABS_STT, OPENAI_STT]);
      expect(costs().filter((c) => c.kind === 'voice_stt').map((c) => c.provider)).toEqual(['openai']);
      expect(await roles()).toEqual(['user', 'assistant']);
    });
  });

  describe('a turn that is no longer allowed, and what the operator sees (D358 review)', () => {
    const stt = { CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'fake' };
    const withdrawConsent = () => app.ctx.db.exec('UPDATE cal_settings SET ai_consent_version = NULL');

    it('does not ask the voice service again when consent is withdrawn between the tries', async () => {
      let first = true;
      await start(stt, () => {
        if (first) withdrawConsent();
        first = false;
        return status(503);
      });
      expect((await turn(false, true)).events).toEqual([]);
      expect(asked).toEqual([ELEVENLABS_STT]);
    });

    it('does not send the recording to the second provider when consent is withdrawn after the first one fails', async () => {
      await start({ ...stt, CAL_STT_FALLBACK_PROVIDER: 'openai' }, (url) => {
        if (url === ELEVENLABS_STT) withdrawConsent();
        return url === OPENAI_STT ? Response.json({ text: 'never asked' }) : status(401);
      });
      expect((await turn(false, true)).events).toEqual([]);
      expect(asked).toEqual([ELEVENLABS_STT]);
    });

    it('logs a line for the operator when a provider refuses its key, with nothing of what was sent or answered', async () => {
      await start({ ...stt, CAL_STT_FALLBACK_PROVIDER: 'openai' }, (url) => (url === OPENAI_STT ? Response.json({ text: 'Tell me about chapter one.' }) : status(401)));
      const warn = vi.spyOn(app.ctx.log, 'warn');
      await turn();
      const lines = warn.mock.calls.map((call) => JSON.stringify(call));
      const refused = lines.filter((line) => line.includes('ElevenLabs STT'));
      expect(refused).toHaveLength(1);
      expect(refused[0]).toContain('"status":401');
      expect(refused[0]).toMatch(/refused/);
      // The provider's answer ("scripted failure") and the words that were said stay out of it.
      expect(lines.join('\n')).not.toContain('scripted failure');
      expect(lines.join('\n')).not.toContain('pretend speech');
    });
  });

  describe('speaking the answer', () => {
    const tts = { CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'elevenlabs', CAL_TTS_CACHE_MB: '0' };

    it('says the answer is saved and the voice could not read it, and keeps the answer', async () => {
      await start(tts, () => status(503));
      const { events, audio } = await turn();
      // The error names the saved answer (U2 F4), so a client that shows the chat can bring it in before it says where it is.
      const replyId = await savedReplyId();
      expect(replyId).toBeTruthy();
      expect(events.at(-1)).toEqual({ type: 'error', message: NOT_SPOKEN, replyId });
      expect(audio).toBe(0);
      expect(asked.filter(isElevenLabsTts)).toHaveLength(2);
      expect(await roles()).toEqual(['user', 'assistant']);
    });

    it('names the saved answer when a later sentence of a streamed reply cannot be spoken, too', async () => {
      await start(tts, () => status(503));
      const { events } = await turn(true);
      expect(events.at(-1)).toEqual({ type: 'error', message: NOT_SPOKEN, replyId: await savedReplyId() });
    });

    it('names no answer when the failure came before one was saved', async () => {
      await start({ CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'fake' }, () => status(503));
      const { events } = await turn();
      expect(events.at(-1)).toEqual({ type: 'error', message: VOICE_DOWN });
    });

    it('speaks it with the second provider when the first is down, tells the client the format, and logs the second one\'s price', async () => {
      await start({ ...tts, CAL_TTS_FALLBACK_PROVIDER: 'openai' }, (url) => (url === OPENAI_TTS ? mp3() : status(503)));
      const { events, audio } = await turn();
      expect(events.find((e) => e.type === 'speakingStart')).toMatchObject({ mimeType: 'audio/mpeg' });
      expect(events.at(-1)).toMatchObject({ type: 'turnDone', outcome: 'answered' });
      expect(audio).toBe(4);
      const spoken = costs().filter((c) => c.kind === 'voice_tts');
      expect(spoken).toHaveLength(1);
      expect(spoken[0]!.provider).toBe('openai');
      expect(spoken[0]!.cost_usd).toBeGreaterThan(0);
      expect(spoken[0]!.cost_usd).toBeLessThan(0.01);
    });

    it('speaks sentence by sentence with the second provider too, each sentence its own clip', async () => {
      await start({ ...tts, CAL_TTS_FALLBACK_PROVIDER: 'openai' }, (url) => (url === OPENAI_TTS ? mp3() : status(500)));
      const { events, audio } = await turn(true);
      const types = events.map((e) => e.type);
      expect(types).toContain('clipStart');
      expect(types.filter((t) => t === 'clipStart')).toHaveLength(types.filter((t) => t === 'clipEnd').length);
      expect(events.at(-1)).toMatchObject({ type: 'turnDone', outcome: 'answered' });
      expect(audio).toBeGreaterThan(0);
      expect(new Set(costs().filter((c) => c.kind === 'voice_tts').map((c) => c.provider))).toEqual(new Set(['openai']));
    });
  });
});
