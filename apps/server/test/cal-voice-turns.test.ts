import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { CAL_TEXT_TURN_DEADLINE_MS } from '../src/cal/reply-lifetime';
import { FakeSttProvider, FakeTtsProvider } from '../src/cal/voice/fake';
import { pauseFakeCalReply } from './cal-test-support';
import { type Client, type TestApp, allowCal, closeApp, joinClub, makeTestApp, setupOwner } from './helpers';

interface VoiceEvent {
  readonly type: string;
  readonly outcome?: string;
  readonly replyId?: string;
  readonly text?: string;
}

function nextEvents(socket: WebSocket, final: (event: VoiceEvent) => boolean): Promise<VoiceEvent[]> {
  return new Promise((resolve, reject) => {
    const events: VoiceEvent[] = [];
    const close = (code: number, reason: Buffer) => {
      detach();
      reject(new Error(`Closed ${code} ${reason.toString()}`));
    };
    const message = (data: WebSocket.RawData, binary: boolean) => {
      const event = binary ? { type: 'audio' } : JSON.parse(Buffer.isBuffer(data) ? data.toString() : Buffer.from(data as ArrayBuffer).toString()) as VoiceEvent;
      events.push(event);
      if (final(event)) {
        detach();
        resolve(events);
      }
    };
    const detach = () => {
      socket.off('message', message);
      socket.off('close', close);
    };
    socket.on('message', message);
    socket.once('close', close);
  });
}

function sendTurn(socket: WebSocket, { handsFree = true, silent = false, streamSpeech = false } = {}) {
  socket.send(JSON.stringify({ type: 'start', mimeType: 'audio/mp4', handsFree, ...(streamSpeech ? { streamSpeech } : {}) }));
  if (!silent) socket.send(Buffer.from('test recording'));
  socket.send(JSON.stringify({ type: 'end' }));
}

function pauseTranscription(text: string) {
  let entered!: () => void;
  const transcribing = new Promise<void>((resolve) => { entered = resolve; });
  let complete!: () => void;
  const pending = new Promise<void>((resolve) => { complete = resolve; });
  vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockImplementationOnce(async () => {
    entered();
    await pending;
    return { text, costUsd: 0 };
  });
  return { transcribing, complete };
}

describe('Cal voice turns', () => {
  let app: TestApp;
  let owner: Client;
  let club: Awaited<ReturnType<typeof setupOwner>>['club'];
  const sockets: WebSocket[] = [];

  beforeEach(async () => {
    app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake' });
    ({ owner, club } = await setupOwner(app));
  });
  afterEach(async () => {
    for (const socket of sockets.splice(0)) socket.terminate();
    vi.restoreAllMocks();
    await closeApp(app);
  });

  const open = async (member: Client) => {
    await allowCal(member);
    const url = `/api/clubs/${club.id}/cal/conversations`;
    const { id } = await member.json<{ id: string }>(member.post(url, {}), 201);
    const socketUrl = `${app.baseUrl.replace(/^http/, 'ws')}/ws/cal/voice?clubId=${club.id}&conversationId=${id}`;
    const socket = new WebSocket(socketUrl, { headers: { cookie: member.cookieHeader, origin: app.baseUrl } });
    sockets.push(socket);
    await new Promise<void>((resolve, reject) => {
      socket.once('open', resolve);
      socket.once('error', reject);
    });
    return { socket, id };
  };

  it('ends a silent turn, answers a question, then takes a follow-up on the same connection', async () => {
    const { socket, id } = await open(owner);
    const silent = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket, { silent: true });
    expect(await silent).toEqual([{ type: 'turnDone', outcome: 'silent' }]);
    expect(app.ctx.db.all('SELECT id FROM cal_cost_log')).toHaveLength(0);

    const replyIds: (string | undefined)[] = [];
    for (let i = 0; i < 2; i += 1) {
      const turn = nextEvents(socket, (e) => e.type === 'turnDone');
      sendTurn(socket);
      const events = await turn;
      expect(events[0]).toEqual({ type: 'transcript', text: 'Tell me about chapter one.' });
      expect(events.find((e) => e.type === 'audio')).toBeDefined();
      replyIds.push(events.at(-1)?.replyId);
      expect(events.slice(-2)).toEqual([{ type: 'speakingEnd' }, { type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown) }]);
    }
    const detail = await owner.json<{ messages: { id: string; role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    expect(replyIds).toEqual(detail.messages.filter((m) => m.role === 'assistant').map((m) => m.id));
  });

  it('keeps typed and spoken questions in reply order within one conversation', async () => {
    const { socket, id } = await open(owner);
    const messages = `/api/cal/conversations/${id}/messages`;
    const { started, release } = pauseFakeCalReply();
    const disconnect = new AbortController();
    const first = fetch(app.baseUrl + messages, {
      method: 'POST',
      headers: { 'content-type': 'application/json', cookie: owner.cookieHeader, origin: app.baseUrl },
      body: JSON.stringify({ text: 'When should we meet?' }),
      signal: disconnect.signal,
    }).then((response) => response.text()).catch((error: unknown) => error);
    try {
      await started;
      disconnect.abort();
      expect(await first).toMatchObject({ name: 'AbortError' });
      const refused = nextEvents(socket, (e) => e.type === 'error' || e.type === 'turnDone');
      sendTurn(socket, { handsFree: false });
      expect(await refused).toEqual([{ type: 'error', message: 'Cal is still answering in this chat. Try again shortly.' }]);
    } finally {
      disconnect.abort();
      release();
    }
    const historyRoles = async () => {
      const detail = await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
      return detail.messages.map((message) => message.role);
    };
    await expect.poll(historyRoles).toEqual(['user', 'assistant']);

    const { transcribing, complete } = pauseTranscription('Where should we meet?');
    const second = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket, { handsFree: false });
    try {
      await transcribing;
      expect((await owner.post(messages, { text: 'Is the meeting still on?' })).statusCode).toBe(409);
    } finally {
      complete();
      await second;
    }

    expect(await historyRoles()).toEqual(['user', 'assistant', 'user', 'assistant']);
  });

  it('reports a pending reply in an empty conversation as an unsaved chat', async () => {
    const { socket, id } = await open(owner);
    const { transcribing, complete } = pauseTranscription('When should we meet?');
    const first = nextEvents(socket, (event) => event.type === 'turnDone');
    sendTurn(socket, { handsFree: false });
    try {
      await transcribing;
      const refused = await owner.post(`/api/cal/conversations/${id}/messages`, { text: 'Where should we meet?' });
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: { code: 'cal_empty_reply_pending' } });
      expect(await owner.json(owner.get(`/api/clubs/${club.id}/cal/conversations`), 200)).toEqual([]);
    } finally {
      complete();
      expect((await first).at(-1)).toEqual({ type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown) });
    }
  });

  it.each([true, false])('finishes the eighth answer and refuses a ninth on a hands-free socket (later hands-free flags: %s)', async (handsFree) => {
    const stt = vi.spyOn(FakeSttProvider.prototype, 'transcribe');
    const { socket } = await open(owner);
    for (let n = 1; n <= 8; n += 1) {
      const answer = nextEvents(socket, (e) => e.type === 'turnDone');
      sendTurn(socket, { handsFree: n === 1 || handsFree });
      expect((await answer).at(-1)).toEqual({ type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown), ...(n === 8 ? { limitReached: true } : {}) });
    }
    const closed = new Promise<number>((resolve) => socket.once('close', resolve));
    sendTurn(socket, { handsFree });
    expect(await closed).toBe(4010);
    expect(stt).toHaveBeenCalledTimes(8);
  });

  it('ends a hands-free socket after ten minutes even when it is idle', async () => {
    const { socket } = await open(owner);
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const silent = nextEvents(socket, (e) => e.type === 'turnDone');
      sendTurn(socket, { silent: true });
      expect((await silent).at(-1)).toEqual({ type: 'turnDone', outcome: 'silent' });
      await vi.advanceTimersByTimeAsync(599_999);
      expect(socket.readyState).toBe(WebSocket.OPEN);
      const closed = new Promise<number>((resolve) => socket.once('close', resolve));
      await vi.advanceTimersByTimeAsync(1);
      expect(await closed).toBe(4010);
      expect(app.ctx.db.all('SELECT id FROM cal_cost_log')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('recognizes a spoken stop only in hands-free mode and does not save it as a question', async () => {
    vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockResolvedValue({ text: ' Stop! ', costUsd: 0 });
    const { socket, id } = await open(owner);
    const stop = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket);
    expect(await stop).toEqual([{ type: 'turnDone', outcome: 'stopped' }]);
    const detail = await owner.json<{ messages: unknown[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages).toEqual([]);
    expect(app.ctx.db.all("SELECT kind FROM cal_cost_log WHERE kind = 'voice_stt'")).toHaveLength(1);

    const question = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket, { handsFree: false });
    const events = await question;
    expect(events.at(-1)).toEqual({ type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown) });
    expect(events.find((e) => e.type === 'transcript')).toMatchObject({ text: ' Stop! ' });
  });

  it('acknowledges interruption and saves no question from the interrupted transcription', async () => {
    const { transcribing, complete } = pauseTranscription('This question has been interrupted.');
    const { socket, id } = await open(owner);
    sendTurn(socket);
    await transcribing;
    const stopped = nextEvents(socket, (e) => e.type === 'turnDone');
    socket.send(JSON.stringify({ type: 'bargeIn' }));
    expect(await stopped).toEqual([{ type: 'turnDone', outcome: 'aborted' }]);
    complete();

    const next = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket);
    const events = await next;
    expect(events.filter((e) => e.type === 'transcript')).toEqual([{ type: 'transcript', text: 'Tell me about chapter one.' }]);
    const detail = await owner.json<{ messages: { role: string }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
    expect(detail.messages.map((m) => m.role)).toEqual(['user', 'assistant']);
    expect(app.ctx.db.all("SELECT kind FROM cal_cost_log WHERE kind = 'voice_stt'")).toHaveLength(2);
  });

  it('closes the spoken reply before announcing interruption to a legacy client', async () => {
    vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* (_text, { signal }) {
      yield new Uint8Array([1]);
      if (!signal.aborted) await new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }));
    });
    const { socket } = await open(owner);
    const before = nextEvents(socket, (e) => e.type === 'speakingStart');
    sendTurn(socket, { handsFree: false });
    await before;

    const after = nextEvents(socket, (e) => e.type === 'turnDone');
    socket.send(JSON.stringify({ type: 'bargeIn' }));
    expect((await after).slice(-2)).toEqual([{ type: 'speakingEnd' }, { type: 'turnDone', outcome: 'aborted' }]);
  });

  it('does not persist or answer a question transcribed after the member has been removed', async () => {
    const member = await joinClub(app, club, 'June');
    const { transcribing, complete } = pauseTranscription('This came back after removal.');
    const { socket, id } = await open(member);
    sendTurn(socket);
    await transcribing;
    const { user } = await member.json<{ user: { id: string } }>(member.get('/api/me'), 200);
    expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
    const closed = new Promise<number>((resolve) => socket.once('close', resolve));
    complete();
    expect(await closed).toBe(4003);
    expect(app.ctx.db.all('SELECT role FROM cal_messages WHERE conversation_id = ?', [id])).toHaveLength(0);
    expect(app.ctx.db.all('SELECT kind FROM cal_cost_log')).toEqual([{ kind: 'voice_stt' }]);
  });

  it('refuses a new turn on a connection whose session signed out', async () => {
    const { socket } = await open(owner);
    const answered = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket);
    expect((await answered).at(-1)).toEqual({ type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown) });
    expect((await owner.post('/api/auth/signout')).statusCode).toBe(204);
    const closed = new Promise<number>((resolve) => socket.once('close', resolve));
    sendTurn(socket);
    expect(await closed).toBe(4001);
    expect(app.ctx.db.all("SELECT kind FROM cal_cost_log WHERE kind = 'voice_stt'")).toHaveLength(1);
  });

  it('rechecks membership before accepting another turn on an open connection', async () => {
    const member = await joinClub(app, club, 'Bea');
    const { socket } = await open(member);
    const answered = nextEvents(socket, (e) => e.type === 'turnDone');
    sendTurn(socket);
    expect((await answered).at(-1)).toEqual({ type: 'turnDone', outcome: 'answered', replyId: (expect.any(String) as unknown) });
    const { user } = await member.json<{ user: { id: string } }>(member.get('/api/me'), 200);
    expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
    const closed = new Promise<number>((resolve) => socket.once('close', resolve));
    sendTurn(socket);
    expect(await closed).toBe(4003);
    expect(app.ctx.db.all("SELECT kind FROM cal_cost_log WHERE kind = 'voice_stt'")).toHaveLength(1);
  });

  describe('a turn whose client went away (U2 F12)', () => {
    const roles = (id: string) => () => app.ctx.db.all<{ role: string }>('SELECT role FROM cal_messages WHERE conversation_id = ? ORDER BY rowid', [id]).map((m) => m.role);
    const settle = () => new Promise<void>((resolve) => setTimeout(resolve, 150));

    it.each([false, true])('finishes and saves the answer, as a typed question\'s does, and speaks none of it (streamed speech: %s)', async (streamSpeech) => {
      const speak = vi.spyOn(FakeTtsProvider.prototype, 'speak');
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false, streamSpeech });
      await started;
      socket.terminate();
      await settle();
      expect(roles(id)()).toEqual(['user']);
      release();
      await expect.poll(roles(id)).toEqual(['user', 'assistant']);
      // Nobody is listening: no speech was asked for, and the saved answer is whole.
      expect(speak).not.toHaveBeenCalled();
      const detail = await owner.json<{ messages: { role: string; content: { type: string; text?: string }[] }[] }>(owner.get(`/api/cal/conversations/${id}`), 200);
      expect(detail.messages.at(-1)!.content.find((part) => part.type === 'text')?.text).toBeTruthy();
    });

    it('does not finish it for a member removed in the meantime', async () => {
      const member = await joinClub(app, club, 'Cleo');
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(member);
      sendTurn(socket, { handsFree: false });
      await started;
      socket.terminate();
      await settle();
      const { user } = await member.json<{ user: { id: string } }>(member.get('/api/me'), 200);
      expect((await owner.delete(`/api/clubs/${club.id}/members/${user.id}`)).statusCode).toBe(204);
      release();
      await settle();
      expect(roles(id)()).toEqual(['user']);
    });

    /** The server's own end of the connection, which is what a failing network or a closing browser ends. */
    const serverSideSocket = () => {
      const [server] = [...app.app.websocketServer.clients];
      return server!;
    };
    const deadlines = (timeout: { mock: { calls: unknown[][] } }) => timeout.mock.calls.map(([ms]) => ms as number).filter((ms) => ms > CAL_TEXT_TURN_DEADLINE_MS - 120_000 && ms <= CAL_TEXT_TURN_DEADLINE_MS);

    it('hands the departed turn to the server\'s agents, so a stopping server waits for it', async () => {
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      expect(app.ctx.agents.pending).toBe(1);
      socket.terminate();
      await settle();
      expect(app.ctx.agents.pending).toBe(1);
      let idle = false;
      void app.ctx.agents.idle().then(() => { idle = true; });
      await settle();
      expect(idle).toBe(false);
      release();
      await expect.poll(roles(id)).toEqual(['user', 'assistant']);
      await expect.poll(() => idle).toBe(true);
      expect(app.ctx.agents.pending).toBe(0);
    });

    it('stops at the server\'s shutdown, and the server waits for it to unwind', async () => {
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      socket.terminate();
      await settle();
      expect(app.ctx.agents.pending).toBe(1);
      app.ctx.agents.stop();
      release();
      await app.ctx.agents.idle();
      expect(app.ctx.agents.pending).toBe(0);
      await settle();
      expect(roles(id)()).toEqual(['user']);
    });

    it('stops a turn whose client leaves after the server was already told to stop', async () => {
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      app.ctx.agents.stop();
      socket.terminate();
      await settle();
      release();
      await app.ctx.agents.idle();
      await settle();
      expect(roles(id)()).toEqual(['user']);
    });

    it('counts one failed connection once: an error and then a close add one deadline, not two', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      const server = serverSideSocket();
      server.emit('error', new Error('connection reset'));
      server.emit('close');
      socket.terminate();
      await settle();
      expect(deadlines(timeout)).toHaveLength(1);
      release();
      await expect.poll(roles(id)).toEqual(['user', 'assistant']);
    });

    it('counts the deadline from the start of the turn, as the text chat does, not from the close', async () => {
      const timeout = vi.spyOn(AbortSignal, 'timeout');
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      const now = Date.now();
      vi.spyOn(Date, 'now').mockReturnValue(now + 90_000);
      socket.terminate();
      await settle();
      const [ms] = deadlines(timeout);
      expect(ms).toBeLessThanOrEqual(CAL_TEXT_TURN_DEADLINE_MS - 89_000);
      expect(ms).toBeGreaterThan(CAL_TEXT_TURN_DEADLINE_MS - 91_000);
      vi.mocked(Date.now).mockRestore();
      release();
      await expect.poll(roles(id)).toEqual(['user', 'assistant']);
    });

    it('does not log a failure for a whole-reply turn whose client left while its speech was being made', async () => {
      const logged = vi.spyOn(app.ctx.log, 'error');
      let speaking!: () => void;
      const inSpeech = new Promise<void>((resolve) => { speaking = resolve; });
      vi.spyOn(FakeTtsProvider.prototype, 'speak').mockImplementationOnce(async function* (_text, options) {
        speaking();
        await new Promise<void>((_resolve, reject) => options.signal?.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError'))));
        yield new Uint8Array(0);
      });
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false, streamSpeech: false });
      await inSpeech;
      socket.terminate();
      await app.ctx.agents.idle();
      expect(roles(id)()).toEqual(['user', 'assistant']);
      expect(logged).not.toHaveBeenCalledWith(expect.anything(), 'cal voice turn failed');
    });

    it('still stops at a barge-in: only a client that went away lets the turn run on', async () => {
      const { started, release } = pauseFakeCalReply();
      const { socket, id } = await open(owner);
      sendTurn(socket, { handsFree: false });
      await started;
      const stopped = nextEvents(socket, (e) => e.type === 'turnDone');
      socket.send(JSON.stringify({ type: 'bargeIn' }));
      expect((await stopped).at(-1)).toEqual({ type: 'turnDone', outcome: 'aborted' });
      release();
      await settle();
      expect(roles(id)()).toEqual(['user']);
    });
  });
});
