import { type CalConsent, type ChatMessageView } from '@bookclub/shared';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import WebSocket from 'ws';
import { buildApp } from '../src/app';
import { DeterministicFakeChatModel } from '../src/cal/fake-model';
import { FakeEmbeddingsProvider } from '../src/cal/embeddings/fake';
import { queueIndexEdition } from '../src/cal/indexer';
import { calConsentFor, calDisclosure, upgradeCalConsent } from '../src/cal/consent';
import { saveCalConsent } from '../src/cal/store';
import { FakeSttProvider } from '../src/cal/voice/fake';
import { mergeAccounts } from '../src/services/account-merge';
import { ALICE_EPUB, ALICE_TINY_AUDIO, Client, type TestApp, allowCal, audioTracks, bookDetail, closeApp, fileFrom, joinClub, makeTestApp, openSocket, setupOwner, uploadBook } from './helpers';

const consentPath = '/api/cal/consent';

function voice(app: TestApp, client: Client, clubId: string, conversationId: string): WebSocket {
  const url = new URL(`/ws/cal/voice?clubId=${clubId}&conversationId=${conversationId}`, app.baseUrl);
  url.protocol = 'ws:';
  return new WebSocket(url, { headers: { Cookie: client.cookieHeader, Origin: app.baseUrl } });
}

describe('account consent for Cal', () => {
  it('makes an account with the earlier disclosure read and accept the current terms', async () => {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true' });
    try {
      const { owner } = await setupOwner(app);
      const { user } = await owner.json<{ user: { id: string } }>(owner.get('/api/session'), 200);
      const c = app.ctx.config;
      const oldVersion = createHash('sha256').update(JSON.stringify([
        1, [], c.CAL_MODEL, c.ANTHROPIC_BASE_URL, c.CAL_SOL_BASE_URL,
        c.CAL_EMBEDDING_PROVIDER, c.CAL_STT_PROVIDER, c.CAL_TTS_PROVIDER, c.CAL_WEB_SEARCH,
      ])).digest('hex');
      saveCalConsent(app.ctx.db, user.id, oldVersion);
      const current = await owner.json<CalConsent>(owner.get(consentPath), 200);
      expect(current).toMatchObject({ hasGrant: true, allowed: false });
      expect(current.version).not.toBe(oldVersion);
      expect((await owner.put(consentPath, { allow: true, version: oldVersion })).statusCode).toBe(409);
      expect(await owner.json<CalConsent>(owner.put(consentPath, { allow: true, version: current.version }), 200)).toMatchObject({ allowed: true });
    } finally {
      await closeApp(app);
    }
  });

  it('upgrades a matching v2 grant at boot and keeps it across a path change on the same gateway', async () => {
    const originalUrl = 'https://gateway.example.invalid/anthropic';
    const fixture = await makeTestApp({
      ANTHROPIC_API_KEY: 'test-only', ANTHROPIC_BASE_URL: originalUrl,
      CAL_MODEL: 'claude-opus-5-5', CAL_EMBEDDING_PROVIDER: 'fake', CAL_WEB_SEARCH: 'true',
      PRIVACY_POLICY: JSON.stringify({ endpoints: { cal: 'Example Gateway' } }),
    });
    try {
      const { owner, club } = await setupOwner(fixture);
      const peer = await joinClub(fixture, club, 'Peer');
      const config = fixture.ctx.config;
      const legacy = (model: string) => createHash('sha256').update(JSON.stringify([
        2, ['Example Gateway', 'Anthropic'], model, originalUrl, undefined,
        'fake', config.CAL_STT_PROVIDER, config.CAL_TTS_PROVIDER, true,
      ])).digest('hex');
      const grants = [[owner, legacy('claude-opus-5-5')], [peer, legacy('claude-sonnet-5-5')]] as const;
      for (const [member, version] of grants) {
        const { user } = await member.json<{ user: { id: string } }>(member.get('/api/session'), 200);
        saveCalConsent(fixture.ctx.db, user.id, version);
      }
      fixture.ctx.db.exec('INSERT INTO cal_backend_settings (singleton, overrides) VALUES (1, ?)', [
        JSON.stringify({ model: 'claude-sonnet-5-5' }),
      ]);
      const consentOnBoot = async (url: string) => {
        const started = await buildApp({ config: { ...config, ANTHROPIC_BASE_URL: url }, logger: false, background: false });
        try {
          const baseUrl = await started.app.listen({ host: '127.0.0.1', port: 0 });
          return await Promise.all(grants.map(([member]) => {
            const client = new Client(baseUrl);
            for (const [name, cookie] of member.cookies) client.cookies.set(name, cookie);
            return client.json<CalConsent>(client.get(consentPath), 200);
          }));
        } finally {
          await started.close();
        }
      };
      const reallow = { allowed: false, hasGrant: true };
      expect(await consentOnBoot('https://other.example.invalid/anthropic')).toMatchObject([reallow, reallow]);
      const [migratedEnv, migratedStored] = await consentOnBoot(originalUrl);
      expect(migratedEnv).toMatchObject({ allowed: true, hasGrant: true });
      expect(migratedStored).toMatchObject({ allowed: true, version: migratedEnv?.version });
      expect(migratedEnv?.version).not.toBe(grants[0][1]);
      expect(migratedStored?.version).not.toBe(grants[1][1]);
      expect(await consentOnBoot('https://gateway.example.invalid/proxy')).toEqual([migratedEnv, migratedStored]);
      expect(await consentOnBoot('https://other.example.invalid/proxy')).toMatchObject([reallow, reallow]);
    } finally {
      await closeApp(fixture);
    }
  });

  it('does not carry a v2 grant over to a disclosure that names a second speech provider the grant never covered', async () => {
    const env = { ANTHROPIC_API_KEY: 'test-only', CAL_EMBEDDING_PROVIDER: 'openai', OPENAI_API_KEY: 'sk-test', ELEVENLABS_API_KEY: 'el-test', CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'fake' };
    const fixture = await makeTestApp(env);
    try {
      const { owner } = await setupOwner(fixture);
      const { user } = await owner.json<{ user: { id: string } }>(owner.get('/api/session'), 200);
      const config = fixture.ctx.config;
      // OpenAI already receives book text for embeddings, so naming it as the speech backup leaves the list of recipients unchanged.
      const grantTo = (c: typeof config) => createHash('sha256').update(JSON.stringify([
        2, calDisclosure(c).providers, c.CAL_MODEL, c.ANTHROPIC_BASE_URL, c.CAL_SOL_BASE_URL,
        c.CAL_EMBEDDING_PROVIDER, c.CAL_STT_PROVIDER, c.CAL_TTS_PROVIDER, c.CAL_WEB_SEARCH,
      ])).digest('hex');
      const named = { ...config, CAL_STT_FALLBACK_PROVIDER: 'openai' as const };
      expect(calDisclosure(named).providers).toEqual(calDisclosure(config).providers);
      const version = () => fixture.ctx.db.get<{ ai_consent_version: string | null }>('SELECT ai_consent_version FROM cal_settings WHERE user_id = ?', [user.id])?.ai_consent_version;

      // Control: the same grant is carried over while no second provider is named.
      saveCalConsent(fixture.ctx.db, user.id, grantTo(config));
      upgradeCalConsent({ ...fixture.ctx, config });
      expect(version()).toBe(calDisclosure(config).version);

      // A grant made before a second provider was named does not cover it.
      saveCalConsent(fixture.ctx.db, user.id, grantTo(config));
      upgradeCalConsent({ ...fixture.ctx, config: named });
      expect(version()).toBe(grantTo(config));
      expect(calConsentFor({ ...fixture.ctx, config: named }, user.id).allowed).toBe(false);
    } finally {
      await closeApp(fixture);
    }
  });

  it('sends visible chat history only from members with a current grant', async () => {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true' });
    const model = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
    try {
      const { owner, club } = await setupOwner(app);
      const shared = await joinClub(app, club, 'Shared');
      const privateMember = await joinClub(app, club, 'Private');
      const revoked = await joinClub(app, club, 'Revoked');
      await Promise.all([allowCal(owner), allowCal(shared), allowCal(revoked)]);
      const route = `/api/clubs/${club.id}/chat`;
      expect((await shared.post(route, { text: 'Shared parcel of words' })).statusCode).toBe(201);
      expect((await privateMember.post(route, { text: 'Private parcel of words' })).statusCode).toBe(201);
      expect((await revoked.post(route, { text: 'Revoked parcel of words' })).statusCode).toBe(201);
      expect((await revoked.put(consentPath, { allow: false })).statusCode).toBe(200);
      expect((await owner.post(route, { text: '@Cal What did people say?' })).statusCode).toBe(201);
      await app.settle();
      const sent = JSON.stringify(model.mock.calls.map(([request]) => request.messages));
      expect(sent).toContain('Shared parcel of words');
      expect(sent).not.toMatch(/Private parcel|Revoked parcel/);
    } finally {
      model.mockRestore();
      await closeApp(app);
    }
  });

  it('keeps a local book index without sending embeddings for a club with no active grant', async () => {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake' });
    const provider = vi.spyOn(FakeEmbeddingsProvider.prototype, 'embed');
    try {
      const { owner, club } = await setupOwner(app);
      const member = await joinClub(app, club, 'Member');
      const { bookId } = await uploadBook(owner, club.id, 'epub', [fileFrom(ALICE_EPUB, 'main', 'application/epub+zip')], { title: 'Alice' });
      await app.settle();
      const editionId = (await bookDetail(owner, bookId)).editions[0]!.id;
      expect(app.ctx.db.get('SELECT 1 FROM cal_chunks WHERE edition_id = ? LIMIT 1', [editionId])).toBeDefined();
      expect(provider).not.toHaveBeenCalled();
      await allowCal(member);
      queueIndexEdition(app.ctx, editionId);
      await app.settle();
      expect(provider).toHaveBeenCalled();
      provider.mockClear();
      expect((await member.put(consentPath, { allow: false })).statusCode).toBe(200);
      queueIndexEdition(app.ctx, editionId);
      await app.settle();
      expect(provider).not.toHaveBeenCalled();
    } finally {
      provider.mockRestore();
      await closeApp(app);
    }
  });
  it('names the configured AI recipients before the account has opted in', async () => {
    const app = await makeTestApp({
      ANTHROPIC_API_KEY: 'test-only',
      OPENAI_API_KEY: 'test-only',
      ELEVENLABS_API_KEY: 'test-only',
    });
    try {
      const { owner } = await setupOwner(app);
      const response = await owner.get(consentPath);
      expect(response.statusCode).toBe(200);
      expect(response.headers['cache-control']).toBe('private, no-store');
      expect(response.json<CalConsent>()).toMatchObject({
        allowed: false,
        providers: ['Anthropic', 'OpenAI', 'ElevenLabs'],
      });
    } finally {
      await closeApp(app);
    }
  });

  it.each([false, true])('requires the public names of custom gateways before granting consent (named %s)', async (named) => {
    const app = await makeTestApp({
      ANTHROPIC_API_KEY: 'test-only',
      ANTHROPIC_BASE_URL: 'https://gateway.example.invalid/anthropic',
      ANTHROPIC_AUTH_MODE: 'bearer',
      ANTHROPIC_TENANT_ID: 'test',
      CAL_SOL_BASE_URL: 'https://gateway.example.invalid/openai',
      CAL_SOL_INPUT_USD_PER_MILLION: '6',
      CAL_SOL_OUTPUT_USD_PER_MILLION: '20',
      CAL_WEB_SEARCH: 'false',
      ...(named ? { PRIVACY_POLICY: JSON.stringify({ endpoints: { cal: 'Example Gateway', calFallback: 'Example Gateway' } }) } : {}),
    });
    try {
      const { owner } = await setupOwner(app);
      const status = await owner.json<CalConsent>(owner.get(consentPath), 200);
      expect(status.enabled).toBe(named);
      expect(status.providers).toEqual(named ? ['Example Gateway', 'Anthropic', 'OpenAI'] : []);
      expect((await owner.put(consentPath, { allow: true, version: status.version })).statusCode).toBe(named ? 200 : 404);
    } finally {
      await closeApp(app);
    }
  });

  it('refuses unconsented text, voice and car requests, then honors Allow and revoke per account', async () => {
    const app = await makeTestApp({
      ANTHROPIC_API_KEY: 'fake',
      CAL_TEST_FAKE_MODEL: 'true',
      CAL_EMBEDDING_PROVIDER: 'fake',
      CAL_STT_PROVIDER: 'fake',
      CAL_TTS_PROVIDER: 'fake',
    });
    try {
      const { owner, club } = await setupOwner(app);
      const friend = await joinClub(app, club, 'Friend');
      const check = (client: Client) => client.json<CalConsent>(client.get(consentPath), 200);
      const spoken = (client: Client) => client.json<{ enabled: boolean }>(client.get('/api/cal/spoken/status'), 200);
      const conversationPath = `/api/clubs/${club.id}/cal/conversations`;
      const { bookId } = await uploadBook(owner, club.id, 'audio', audioTracks(ALICE_TINY_AUDIO), { title: 'Alice' });
      await app.settle();
      const editionId = (await bookDetail(owner, bookId)).editions[0]!.id;
      const carPath = `/api/books/${bookId}/cal/spoken`;
      const carBody = { question: 'recap', editionId, locator: { kind: 'audio', track: 0, ms: 1 } };
      const testCode = (result: Awaited<ReturnType<Client['post']>>, code: string) => {
        expect(result.statusCode).toBe(403);
        expect(result.json<{ error: { code: string } }>().error.code).toBe(code);
      };

      const before = await check(owner);
      expect(before).toMatchObject({ enabled: true, allowed: false });
      expect(await spoken(owner)).toEqual({ enabled: false });
      testCode(await owner.post(conversationPath, {}), 'cal_consent_required');
      testCode(await owner.post(carPath, carBody), 'cal_consent_required');
      expect((await owner.put(consentPath, { allow: true, version: '0'.repeat(64) })).statusCode).toBe(409);
      const allowed = await owner.json<CalConsent>(owner.put(consentPath, { allow: true, version: before.version }), 200);
      expect(allowed.allowed).toBe(true);
      expect((await check(friend)).allowed).toBe(false);
      expect(await spoken(owner)).toEqual({ enabled: true });
      expect(await spoken(friend)).toEqual({ enabled: false });
      const created = await owner.json<{ id: string }>(owner.post(conversationPath, {}), 201);
      const messages = `/api/cal/conversations/${created.id}/messages`;
      const answer = await owner.post(messages, { text: 'Tell me something about Alice.' });
      expect(answer.statusCode).toBe(200);
      expect(answer.headers['content-type']).toContain('text/event-stream');

      const voiceSocket = voice(app, owner, club.id, created.id);
      await once(voiceSocket, 'open');
      const voiceClosed = once(voiceSocket, 'close');
      expect((await owner.json<CalConsent>(owner.put(consentPath, { allow: false }), 200)).allowed).toBe(false);
      expect((await check(owner)).allowed).toBe(false);
      expect(await spoken(owner)).toEqual({ enabled: false });
      testCode(await owner.post(messages, { text: 'This must not be sent.' }), 'cal_consent_required');
      testCode(await owner.post(carPath, carBody), 'cal_consent_required');
      voiceSocket.send(JSON.stringify({ type: 'end' }));
      expect((await voiceClosed)[0]).toBe(4003);
      const rejected = voice(app, owner, club.id, created.id);
      expect((await once(rejected, 'close'))[0]).toBe(4003);
    } finally {
      await closeApp(app);
    }
  });

  it('keeps @Cal chat local until the account has allowed AI access', async () => {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true', CAL_EMBEDDING_PROVIDER: 'fake' });
    try {
      const { owner, club } = await setupOwner(app);
      const socket = await openSocket(app, owner);
      try {
        const route = `/api/clubs/${club.id}/chat`;
        const first = await owner.json<ChatMessageView>(owner.post(route, { text: '@Cal Can you answer this?' }), 201);
        const notice = await socket.next('chat:notice', (message) => message.messageId === first.id);
        expect(notice.calConsentRequired).toBe(true);
        await app.settle();
        const thread = await owner.json<{ replies: ChatMessageView[] }>(owner.get(`/api/chat/${first.id}/thread`), 200);
        expect(thread.replies).toEqual([]);
        const { version } = await owner.json<CalConsent>(owner.get(consentPath), 200);
        await owner.json(owner.put(consentPath, { allow: true, version }), 200);
        const second = await owner.json<ChatMessageView>(owner.post(route, { text: '@Cal Can you answer now?' }), 201);
        await app.settle();
        const answered = await owner.json<{ replies: ChatMessageView[] }>(owner.get(`/api/chat/${second.id}/thread`), 200);
        expect(answered.replies.some((message) => message.author.agent === 'cal')).toBe(true);
      } finally {
        await socket.close();
      }
    } finally {
      await closeApp(app);
    }
  });

  it('does not send a transcript to the model when consent was revoked during transcription', async () => {
    const app = await makeTestApp({ ANTHROPIC_API_KEY: 'fake', CAL_TEST_FAKE_MODEL: 'true', CAL_STT_PROVIDER: 'fake', CAL_TTS_PROVIDER: 'fake' });
    let transcriptionStarted!: () => void;
    let finishTranscript!: (reply: { text: string; costUsd: number }) => void;
    const reachedStt = new Promise<void>((resolve) => { transcriptionStarted = resolve; });
    const transcript = new Promise<{ text: string; costUsd: number }>((resolve) => { finishTranscript = resolve; });
    const stt = vi.spyOn(FakeSttProvider.prototype, 'transcribe').mockImplementation(() => {
      transcriptionStarted();
      return transcript;
    });
    const model = vi.spyOn(DeterministicFakeChatModel.prototype, 'stream');
    try {
      const { owner, club } = await setupOwner(app);
      await allowCal(owner);
      const thread = await owner.json<{ id: string }>(owner.post(`/api/clubs/${club.id}/cal/conversations`, {}), 201);
      const socket = voice(app, owner, club.id, thread.id);
      try {
        await once(socket, 'open');
        socket.send(JSON.stringify({ type: 'start', mimeType: 'audio/webm' }));
        socket.send(Buffer.from('a demo recording'));
        socket.send(JSON.stringify({ type: 'end' }));
        await reachedStt;
        expect((await owner.put(consentPath, { allow: false })).statusCode).toBe(200);
        const closed = once(socket, 'close');
        finishTranscript({ text: 'The earlier recording must stay here.', costUsd: 0 });
        expect((await closed)[0]).toBe(4003);
        expect(model).not.toHaveBeenCalled();
      } finally {
        socket.close();
      }
    } finally {
      finishTranscript({ text: '', costUsd: 0 });
      model.mockRestore();
      stt.mockRestore();
      await closeApp(app);
    }
  });

  it('moves ordinary settings without granting the losing account’s AI access to the kept account', async () => {
    const app = await makeTestApp({ CAL_TEST_FAKE_MODEL: 'true' });
    try {
      const { owner, club } = await setupOwner(app);
      const other = await joinClub(app, club, 'Other account');
      await allowCal(other);
      expect((await other.put('/api/cal/settings', { wholeSeries: true })).statusCode).toBe(200);
      await mergeAccounts({
        db: app.ctx.db,
        dbFile: app.ctx.storage.dbFile,
        loserId: (await other.json<{ user: { id: string } }>(other.get('/api/session'), 200)).user.id,
        survivorId: (await owner.json<{ user: { id: string } }>(owner.get('/api/session'), 200)).user.id,
        reason: 'Test account merge',
        apply: true,
        backupDir: path.join(app.dir, 'backups'),
      });
      expect(await owner.json(owner.get('/api/cal/settings'), 200)).toEqual({ wholeSeries: true });
      expect(await owner.json<CalConsent>(owner.get(consentPath), 200)).toMatchObject({ allowed: false, hasGrant: false });
    } finally {
      await closeApp(app);
    }
  });
});
