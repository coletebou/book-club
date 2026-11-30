import { type CalBackendStatus } from '@bookclub/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import * as apiModule from '../lib/api';
import CalBackendPage from './CalBackendPage';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof apiModule>();
  return { ...actual, api: { ...actual.api, calBackend: vi.fn(), updateCalBackend: vi.fn() } };
});

vi.mock('../lib/queries', () => ({ useSession: () => ({ data: { user: { id: 'admin-fixture' } } }) }));
afterEach(cleanup);

const env = <T,>(value: T) => ({ value, source: 'env' as const });
const effective = {
  stt: env('elevenlabs'), tts: env('elevenlabs'), elevenLabsVoiceId: env('Voice123'),
  model: env('claude-sonnet-4-6'), effort: env('low'), runtime: env('anthropic-direct'),
  solFallback: env(false), webSearch: env(true),
};
const fixture: CalBackendStatus = {
  effective: { ...effective, stt: { value: 'elevenlabs', source: 'stored' } }, defaults: effective,
  stored: { stt: 'elevenlabs', solFallback: true },
  options: {
    stt: [{ value: 'openai', disabledReason: 'No OPENAI_API_KEY' }, { value: 'elevenlabs', disabledReason: null }],
    tts: [{ value: 'openai', disabledReason: 'No OPENAI_API_KEY' }, { value: 'elevenlabs', disabledReason: null }],
    runtime: [{ value: 'anthropic-direct', disabledReason: null }, { value: 'anthropic-gateway', disabledReason: 'No ANTHROPIC_BASE_URL' }],
    model: [{ value: 'claude-opus-5-5', disabledReason: null }],
    effort: [{ value: 'low', disabledReason: null }, { value: 'xhigh', disabledReason: null }],
    solFallback: [{ value: false, disabledReason: null }, { value: true, disabledReason: 'No CAL_SOL_BASE_URL' }],
    webSearch: [{ value: false, disabledReason: null }, { value: true, disabledReason: null }],
  },
  elevenLabsVoiceDisabledReason: null,
  gatewayWebSearchDisabledReason: 'Gateway web search is not configured.',
  unavailableVoiceBackends: ['Grok voice', 'ChatGPT Realtime', 'Badland voice gateway', 'Lux OpenClaw voice gateway'],
  embedding: env('gemini'),
};

function openPage(status: CalBackendStatus) {
  vi.mocked(apiModule.api.calBackend).mockResolvedValue(status);
  const queryClient = new QueryClient();
  render(<QueryClientProvider client={queryClient}><MemoryRouter><CalBackendPage /></MemoryRouter></QueryClientProvider>);
}

it('explains unavailable credentials and unbuilt providers and shows configured choices and sources', async () => {
  openPage(fixture);
  const speech = within(await screen.findByRole('combobox', { name: 'Speech to text' }));
  expect(speech.getByRole('option', { name: 'ElevenLabs' }).hasAttribute('disabled')).toBe(false);
  expect(speech.getByRole('option', { name: /OpenAI.*No OPENAI_API_KEY/ }).hasAttribute('disabled')).toBe(true);
  for (const name of ['Grok voice', 'ChatGPT Realtime', 'Badland voice gateway', 'Lux OpenClaw voice gateway']) {
    expect(speech.getByRole('option', { name: new RegExp(`${name}.*Not built`) }).hasAttribute('disabled')).toBe(true);
  }
  const runtime = within(screen.getByRole('combobox', { name: 'Anthropic runtime' }));
  expect(runtime.getByRole('option', { name: /Anthropic gateway.*No ANTHROPIC_BASE_URL/ }).hasAttribute('disabled')).toBe(true);
  expect(screen.getByText('Effective: ElevenLabs (stored)')).toBeTruthy();
  expect(screen.getByText(/Embedding provider: Google Gemini.*reindex/)).toBeTruthy();
  expect(screen.queryByRole('combobox', { name: /embedding/i })).toBeNull();
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save.hasAttribute('disabled')).toBe(true);
  const effort = within(screen.getByRole('combobox', { name: 'Effort' }));
  expect(effort.getByRole('option', { name: /xhigh.*does not support/ }).hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByRole('combobox', { name: 'Cal model' }), { target: { value: 'claude-opus-5-5' } });
  expect(effort.getByRole('option', { name: 'xhigh' }).hasAttribute('disabled')).toBe(false);
  // The saved Sol choice is inactive after its URL was removed. It must not block other edits.
  expect(save.hasAttribute('disabled')).toBe(false);
});

it('lets the admin choose a public model when the requested direct runtime is the only one with a key', async () => {
  const gateway = { ...effective, runtime: env('anthropic-gateway'), model: env('private-model-alias') };
  openPage({
    ...fixture,
    effective: gateway,
    defaults: gateway,
    stored: {},
    options: {
      ...fixture.options,
      runtime: [{ value: 'anthropic-direct', disabledReason: null }, { value: 'anthropic-gateway', disabledReason: 'No ANTHROPIC_API_KEY' }],
    },
  });
  const runtime = await screen.findByRole('combobox', { name: 'Anthropic runtime' });
  fireEvent.change(runtime, { target: { value: 'anthropic-direct' } });
  const save = screen.getByRole('button', { name: 'Save' });
  expect(save.hasAttribute('disabled')).toBe(true);
  expect(screen.getByRole('alert').textContent).toBe('Choose a compatible Cal model to use Anthropic direct.');
  const model = screen.getByRole('combobox', { name: 'Cal model' });
  expect(within(model).getByRole('option', { name: 'claude-opus-5-5' }).hasAttribute('disabled')).toBe(false);
  fireEvent.change(model, { target: { value: 'claude-opus-5-5' } });
  expect(save.hasAttribute('disabled')).toBe(false);
});
