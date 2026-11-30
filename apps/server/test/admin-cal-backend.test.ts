import { readFileSync } from 'node:fs';
import path from 'node:path';
import { type CalBackendStatus } from '@bookclub/shared';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { calBackendConfig } from '../src/cal/backend';
import { ttsProviderFor } from '../src/cal/voice';
import { hashPassword } from '../src/lib/crypto';
import { createLocalUser } from '../src/repos/users';
import { FIXTURES, type TestApp, allowCal, closeApp, makeTestApp, setupOwner, signIn, PASSWORD } from './helpers';

const ADMIN_ID = 'admin-fixture';
const ENDPOINT = '/api/admin/cal-backend';
const STATUS = '/api/admin/cal-backend/status';
const GATEWAY_KEY = 'test-scoped-gateway-key';
const DIRECT_KEY = 'test-separate-direct-key';

describe('instance Cal backend', () => {
  let app: TestApp | undefined;

  afterEach(async () => {
    vi.unstubAllGlobals();
    if (app) await closeApp(app);
    app = undefined;
  });

  async function fixture(env: Record<string, string> = {}) {
    const t = await makeTestApp({ BOOKCLUB_INSTANCE_ADMIN_USER_IDS: ` other-id, ${ADMIN_ID} , `, CAL_EMBEDDING_PROVIDER: 'fake', ...env });
    app = t;
    const { owner, club } = await setupOwner(t);
    createLocalUser(t.ctx.db, {
      id: ADMIN_ID,
      displayName: 'Cal operator',
      email: 'cal-operator@example.com',
      passwordHash: await hashPassword(PASSWORD),
    });
    const admin = await signIn(t, 'cal-operator@example.com');
    return { t, admin, owner, club };
  }

  it('only lets the configured signed-in account read and update settings', async () => {
    const { t, admin, owner } = await fixture();
    const signedOut = t.client();
    for (const [client, denied] of [[signedOut, 401], [owner, 403]] as const) {
      expect((await client.post(STATUS, {})).statusCode).toBe(denied);
      expect((await client.request({ method: 'PATCH', url: ENDPOINT, payload: { solFallback: false } })).statusCode).toBe(denied);
      expect((await client.request({ method: 'PATCH', url: ENDPOINT, payload: '{not json', headers: { 'content-type': 'application/json' } })).statusCode).toBe(denied);
      expect((await client.request({ method: 'PATCH', url: ENDPOINT, payload: { solFallback: false }, headers: { 'x-bookclub-user': ADMIN_ID } })).statusCode).not.toBe(200);
      expect(await client.json(client.get('/api/session'), 200)).not.toHaveProperty('instanceAdmin');
    }
    expect(await admin.json(admin.get('/api/session'), 200)).toMatchObject({ instanceAdmin: true });
    expect((await admin.post(STATUS, {})).headers['cache-control']).toBe('private, no-store');
    expect(t.ctx.db.all('SELECT * FROM cal_backend_audit')).toEqual([]);
  });

  it('reports unavailable options and rejects unconfigured choices and non-editable fields', async () => {
    const { t, admin } = await fixture();
    const view = await admin.json<CalBackendStatus>(admin.post(STATUS, {}), 200);
    expect(view.options.runtime).toEqual([
      { value: 'anthropic-direct', disabledReason: 'No ANTHROPIC_API_KEY' },
      { value: 'anthropic-gateway', disabledReason: 'No ANTHROPIC_BASE_URL' },
    ]);
    expect(view.options.stt).toContainEqual({ value: 'openai', disabledReason: 'No OPENAI_API_KEY' });
    expect(view.embedding).toEqual({ value: 'fake', source: 'env' });
    for (const payload of [{ stt: 'openai' }, { runtime: 'anthropic-gateway' }, { solFallback: true }, { embedding: 'openai' }, { tts: 'grok-voice' }, { elevenLabsVoiceId: '../other' }]) {
      expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload })).statusCode).toBe(400);
    }
    expect(t.ctx.db.all('SELECT * FROM cal_backend_settings')).toEqual([]);
    expect(t.ctx.db.all('SELECT * FROM cal_backend_audit')).toEqual([]);
  });

  it('uses the switched runtime, model, effort and web tools on the next live typed request', async () => {
    const { t, admin, owner, club } = await fixture({
      ANTHROPIC_API_KEY: GATEWAY_KEY, ANTHROPIC_BASE_URL: 'https://gateway.test/anthropic',
      ANTHROPIC_AUTH_MODE: 'bearer', ANTHROPIC_TENANT_ID: 'book-club', CAL_MODEL: 'anthropic.claude-opus-5-5',
      CAL_ANTHROPIC_DIRECT_API_KEY: DIRECT_KEY,
      CAL_GATEWAY_WEB_SEARCH: 'true',
      PRIVACY_POLICY: JSON.stringify({ endpoints: { cal: 'Test gateway' } }),
    });
    const originFetch = fetch;
    const sent: { url: string; auth: string | null; key: string | null; tenant: string | null; model: string; effort: string; web: boolean }[] = [];
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => {
      const request = new Request(input, init);
      if (new URL(request.url).origin === t.baseUrl) return originFetch(input, init);
      if (!['https://gateway.test/anthropic/v1/messages', 'https://api.anthropic.com/v1/messages'].includes(request.url)) throw new Error('Unexpected upstream request');
      const params = await request.json() as { model: string; output_config: { effort: string }; tools: { name: string }[] };
      sent.push({
        url: request.url, auth: request.headers.get('authorization'), key: request.headers.get('x-api-key'), tenant: request.headers.get('x-gateway-tenant'),
        model: params.model, effort: params.output_config.effort, web: params.tools.some((tool) => tool.name === 'web_search'),
      });
      const events = [
        { type: 'message_start', message: { id: 'm_test', type: 'message', role: 'assistant', model: params.model, content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 3, output_tokens: 0 } } },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: 'Hello.' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 2 } },
        { type: 'message_stop' },
      ];
      return new Response(events.map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } });
    });
    await allowCal(owner);
    const thread = await owner.json<{ id: string }>(owner.post(`/api/clubs/${club.id}/cal/conversations`, {}), 201);
    const ask = () => owner.post(`/api/cal/conversations/${thread.id}/messages`, { text: 'Hello Cal' });
    expect((await ask()).body).toContain('event: done');

    const patch = { runtime: 'anthropic-direct', model: 'claude-sonnet-5-5', effort: 'high', webSearch: false };
    const changed = await admin.request({ method: 'PATCH', url: ENDPOINT, payload: patch });
    expect(changed.statusCode).toBe(200);
    expect(changed.json<CalBackendStatus>().effective).toMatchObject({
      runtime: { value: 'anthropic-direct', source: 'stored' },
      model: { value: 'claude-sonnet-5-5', source: 'stored' },
      webSearch: { value: false, source: 'stored' },
    });
    for (const privateValue of [GATEWAY_KEY, DIRECT_KEY, 'https://gateway.test/anthropic']) expect(changed.body).not.toContain(privateValue);
    expect((await ask()).statusCode).toBe(403);
    expect(sent).toHaveLength(1);
    await allowCal(owner);
    expect((await ask()).body).toContain('event: done');
    expect(sent).toEqual([
      { url: 'https://gateway.test/anthropic/v1/messages', auth: `Bearer ${GATEWAY_KEY}`, key: null, tenant: 'book-club', model: 'anthropic.claude-opus-5-5', effort: 'low', web: true },
      // SDK 1.x presents a direct API key as a bearer credential too.
      { url: 'https://api.anthropic.com/v1/messages', auth: `Bearer ${DIRECT_KEY}`, key: null, tenant: null, model: 'claude-sonnet-5-5', effort: 'high', web: false },
    ]);

    expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload: patch })).statusCode).toBe(200);
    const audit = t.ctx.db.all<{ actor_user_id: string; changed_at: string; changes: string }>('SELECT actor_user_id, changed_at, changes FROM cal_backend_audit');
    expect(audit).toHaveLength(1);
    expect(audit[0]!.actor_user_id).toBe(ADMIN_ID);
    expect(audit[0]!.changed_at).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    expect(JSON.parse(audit[0]!.changes)).toMatchObject({
      webSearch: { from: null, to: false, effectiveFrom: { value: true, source: 'env' }, effectiveTo: { value: false, source: 'stored' } },
      runtime: { from: null, to: 'anthropic-direct' },
    });
  });

  it('switches dictation and isolates cached speech across providers and ElevenLabs voices', async () => {
    const { t, admin, owner, club } = await fixture({
      CAL_TEST_FAKE_MODEL: 'true', ELEVENLABS_API_KEY: 'test-elevenlabs', OPENAI_API_KEY: 'test-openai',
      CAL_STT_PROVIDER: 'elevenlabs', CAL_TTS_PROVIDER: 'elevenlabs', ELEVENLABS_VOICE_ID: 'voice-one',
    });
    const originFetch = fetch;
    const synthesized: string[] = [];
    vi.stubGlobal('fetch', async (input: Parameters<typeof fetch>[0], init: RequestInit | undefined) => {
      const request = new Request(input, init);
      const url = new URL(request.url);
      if (url.origin === t.baseUrl) return originFetch(input, init);
      if (url.pathname === '/v1/speech-to-text') return Response.json({ text: 'From ElevenLabs' });
      if (url.pathname === '/v1/audio/transcriptions') return Response.json({ text: 'From OpenAI' });
      if (url.pathname === '/v1/audio/speech' || url.pathname.startsWith('/v1/text-to-speech/')) {
        synthesized.push(url.pathname);
        return new Response(url.pathname);
      }
      throw new Error('Unexpected upstream request');
    });
    const dictate = () => {
      const audio = new FormData();
      audio.set('file', new Blob([readFileSync(path.join(FIXTURES, 'audio/voice-tone.wav'))], { type: 'audio/wav' }), 'voice.wav');
      return fetch(`${t.baseUrl}/api/clubs/${club.id}/dictation`, { method: 'POST', headers: { cookie: owner.cookieHeader, origin: t.baseUrl }, body: audio });
    };
    const speak = async () => {
      const chunks: Uint8Array[] = [];
      const tts = ttsProviderFor(calBackendConfig(t.ctx));
      if (!tts) throw new Error('TTS is not configured in the fixture');
      for await (const chunk of tts.speak('Same text', { signal: new AbortController().signal })) chunks.push(chunk);
      return Buffer.concat(chunks).toString();
    };
    await allowCal(owner);
    const initial = await dictate();
    expect(initial.status).toBe(200);
    expect(await initial.json()).toEqual({ text: 'From ElevenLabs' });
    expect(await speak()).toBe('/v1/text-to-speech/voice-one/stream');
    expect(await speak()).toBe('/v1/text-to-speech/voice-one/stream');
    expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload: { elevenLabsVoiceId: 'voice-two' } })).statusCode).toBe(200);
    expect(await speak()).toBe('/v1/text-to-speech/voice-two/stream');
    expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload: { stt: 'openai', tts: 'openai' } })).statusCode).toBe(200);
    // The route refuses the old grant before it starts reading multipart bytes.
    expect((await owner.post(`/api/clubs/${club.id}/dictation`, {})).statusCode).toBe(403);
    await allowCal(owner);
    const switched = await dictate();
    expect(switched.status).toBe(200);
    expect(await switched.json()).toEqual({ text: 'From OpenAI' });
    expect(await speak()).toBe('/v1/audio/speech');
    const restored = await admin.json<CalBackendStatus>(admin.request({ method: 'PATCH', url: ENDPOINT, payload: { stt: null, tts: null, elevenLabsVoiceId: null } }), 200);
    expect(restored.effective.tts).toEqual({ value: 'elevenlabs', source: 'env' });
    expect(await speak()).toBe('/v1/text-to-speech/voice-one/stream');
    expect(synthesized).toEqual(['/v1/text-to-speech/voice-one/stream', '/v1/text-to-speech/voice-two/stream', '/v1/audio/speech']);
  });

  it('requires an enabled scoped gateway and no web search for Sol fallback', async () => {
    const { admin } = await fixture({
      ANTHROPIC_API_KEY: GATEWAY_KEY, ANTHROPIC_BASE_URL: 'https://gateway.test/anthropic', ANTHROPIC_AUTH_MODE: 'bearer',
      ANTHROPIC_TENANT_ID: 'book-club', CAL_ANTHROPIC_DIRECT_API_KEY: DIRECT_KEY,
      CAL_SOL_BASE_URL: 'https://gateway.test/openai', CAL_SOL_INPUT_USD_PER_MILLION: '6', CAL_SOL_OUTPUT_USD_PER_MILLION: '20', CAL_WEB_SEARCH: 'false',
      CAL_GATEWAY_WEB_SEARCH: 'true',
    });
    const patch = (payload: unknown) => admin.request({ method: 'PATCH', url: ENDPOINT, payload });
    expect((await patch({ webSearch: true })).statusCode).toBe(400);
    expect((await patch({ runtime: 'anthropic-direct', solFallback: true })).statusCode).toBe(400);
    const enabled = await admin.json<CalBackendStatus>(patch({ solFallback: false, webSearch: true }), 200);
    expect(enabled.effective).toMatchObject({ solFallback: { value: false, source: 'stored' }, webSearch: { value: true, source: 'stored' } });
    const reset = await admin.json<CalBackendStatus>(patch({ solFallback: null, webSearch: null }), 200);
    expect(reset.effective).toMatchObject({ solFallback: { value: true, source: 'env' }, webSearch: { value: false, source: 'env' } });
  });

  it('keeps the dedicated direct key when the gateway URL is removed and validates model effort', async () => {
    const { t, admin } = await fixture({ ANTHROPIC_API_KEY: GATEWAY_KEY, CAL_ANTHROPIC_DIRECT_API_KEY: DIRECT_KEY, CAL_MODEL: 'claude-sonnet-4-6' });
    expect(calBackendConfig(t.ctx).ANTHROPIC_API_KEY).toBe(DIRECT_KEY);
    const patch = (payload: unknown) => admin.request({ method: 'PATCH', url: ENDPOINT, payload });
    expect((await patch({ effort: 'xhigh' })).statusCode).toBe(400);
    const allowed = await admin.json<CalBackendStatus>(patch({ model: 'claude-haiku-5-5', effort: 'xhigh' }), 200);
    expect(allowed.effective.effort).toEqual({ value: 'xhigh', source: 'stored' });
    const reset = await admin.json<CalBackendStatus>(patch({ model: null }), 200);
    expect(reset.effective.effort).toEqual({ value: 'low', source: 'env' });
  });

  it('requires a supported model before switching a gateway-specific alias to direct', async () => {
    const { t, admin } = await fixture({
      ANTHROPIC_API_KEY: GATEWAY_KEY, ANTHROPIC_BASE_URL: 'https://gateway.test/anthropic',
      CAL_ANTHROPIC_DIRECT_API_KEY: DIRECT_KEY, CAL_MODEL: 'private-model-alias',
    });
    const patch = (payload: unknown) => admin.request({ method: 'PATCH', url: ENDPOINT, payload });
    expect((await patch({ runtime: 'anthropic-direct' })).statusCode).toBe(400);
    expect(calBackendConfig(t.ctx).ANTHROPIC_BASE_URL).toBe('https://gateway.test/anthropic');
    const direct = await admin.json<CalBackendStatus>(patch({ runtime: 'anthropic-direct', model: 'claude-haiku-5-5' }), 200);
    expect(direct.effective.model.value).toBe('claude-haiku-5-5');
    expect((await patch({ model: null })).statusCode).toBe(400);
    const gateway = await admin.json<CalBackendStatus>(patch({ runtime: null, model: null }), 200);
    expect(gateway.effective.model.value).toBe('private-model-alias');
  });

  it('keeps direct web search on by default for an explicit public Anthropic URL', async () => {
    const { t, admin } = await fixture({ ANTHROPIC_API_KEY: DIRECT_KEY, ANTHROPIC_BASE_URL: 'https://api.anthropic.com' });
    const status = await admin.json<CalBackendStatus>(admin.post(STATUS, {}), 200);
    expect(status.effective).toMatchObject({ runtime: { value: 'anthropic-direct', source: 'env' }, webSearch: { value: true, source: 'env' } });
    expect(calBackendConfig(t.ctx).ANTHROPIC_API_KEY).toBe(DIRECT_KEY);
    expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload: { webSearch: true } })).statusCode).toBe(200);
  });

  it.each([
    ['https://unverified-gateway.test/anthropic', 'false', 'Gateway web search is not configured.'],
    ['https://bedrock-mantle.us-east-1.api.aws/anthropic', 'true', 'Bedrock Mantle does not support managed web search.'],
  ])('does not send managed web search to an unsupported gateway at %s', async (url, capable, reason) => {
    const { t, admin } = await fixture({ ANTHROPIC_API_KEY: GATEWAY_KEY, ANTHROPIC_BASE_URL: url, CAL_GATEWAY_WEB_SEARCH: capable });
    const status = await admin.json<CalBackendStatus>(admin.post(STATUS, {}), 200);
    expect(status.gatewayWebSearchDisabledReason).toBe(reason);
    expect(calBackendConfig(t.ctx).CAL_WEB_SEARCH).toBe(false);
    expect((await admin.request({ method: 'PATCH', url: ENDPOINT, payload: { webSearch: true } })).statusCode).toBe(400);
  });
});
