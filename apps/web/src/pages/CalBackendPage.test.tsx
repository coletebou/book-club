import { type CalBackendStatus, type CalVoiceOutcomeReport } from '@bookclub/shared';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router';
import { afterEach, expect, it, vi } from 'vitest';
import * as apiModule from '../lib/api';
import CalBackendPage from './CalBackendPage';

vi.mock('../lib/api', async (importOriginal) => {
  const actual = await importOriginal<typeof apiModule>();
  return { ...actual, api: { ...actual.api, calBackend: vi.fn(), calVoiceOutcomes: vi.fn(), previewCalBackend: vi.fn(), updateCalBackend: vi.fn() } };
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
  revision: 'original',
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
  audit: [],
};

const noTurns = { days: 7, total: 0, outcomes: { answered: 0, silent: 0, stopped: 0, interrupted: 0, failed: 0 }, failures: [], spokenCut: { tokens: 0, characters: 0 } } as const;
const emptyReport: CalVoiceOutcomeReport = { retentionDays: 90, windows: [noTurns, { ...noTurns, days: 30 }] };

function openPage(status: CalBackendStatus, voice: CalVoiceOutcomeReport | Error = emptyReport) {
  vi.mocked(apiModule.api.calBackend).mockResolvedValue(status);
  if (voice instanceof Error) vi.mocked(apiModule.api.calVoiceOutcomes).mockRejectedValue(voice);
  else vi.mocked(apiModule.api.calVoiceOutcomes).mockResolvedValue(voice);
  vi.mocked(apiModule.api.previewCalBackend).mockReset().mockResolvedValue({ requiresConsent: false });
  const queryClient = new QueryClient();
  render(<QueryClientProvider client={queryClient}><MemoryRouter><CalBackendPage /></MemoryRouter></QueryClientProvider>);
  return queryClient;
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
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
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
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
});

it('keeps unsaved settings during a background read and keeps the confirmed save when that read finishes', async () => {
  const queryClient = openPage(fixture);
  const source = await screen.findByRole('combobox', { name: 'Text to speech' });
  fireEvent.change(source, { target: { value: 'elevenlabs' } });
  const save = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  let finishRead!: (value: CalBackendStatus) => void;
  const oldStatus = new Promise<CalBackendStatus>((resolve) => { finishRead = resolve; });
  let started!: () => void;
  const startedRead = new Promise<void>((resolve) => { started = resolve; });
  vi.mocked(apiModule.api.calBackend).mockImplementationOnce(() => {
    started();
    return oldStatus;
  });
  const updated: CalBackendStatus = {
    ...fixture,
    revision: 'after-save',
    stored: { ...fixture.stored, tts: 'elevenlabs' },
    effective: { ...fixture.effective, tts: { value: 'elevenlabs', source: 'stored' } },
  };
  vi.mocked(apiModule.api.updateCalBackend).mockResolvedValueOnce(updated);
  let refresh!: Promise<void>;
  await act(async () => {
    refresh = queryClient.refetchQueries({ type: 'all' });
    await startedRead;
  });
  try {
    expect(screen.getByRole('combobox', { name: 'Text to speech' })).toBe(source);
    expect(save.hasAttribute('disabled')).toBe(false);
    fireEvent.click(save);
    await waitFor(() => {
      expect(vi.mocked(apiModule.api.updateCalBackend).mock.calls.at(-1)).toEqual([{ tts: 'elevenlabs' }, 'original']);
      expect(screen.getAllByText('Effective: ElevenLabs (stored)')).toHaveLength(2);
    });
  } finally {
    await act(async () => {
      finishRead(fixture);
      await refresh;
    });
  }
  expect(screen.getAllByText('Effective: ElevenLabs (stored)')).toHaveLength(2);
});

it('keeps edits after a transient read failure and hides settings when access is denied', async () => {
  const queryClient = openPage(fixture);
  const source = await screen.findByRole('combobox', { name: 'Text to speech' });
  fireEvent.change(source, { target: { value: 'elevenlabs' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false));

  vi.mocked(apiModule.api.calBackend).mockRejectedValueOnce(new apiModule.ApiError(503, 'unavailable', 'Cal backend temporarily unavailable.'));
  await act(() => queryClient.refetchQueries({ type: 'all' }));
  expect((await screen.findByRole('alert')).textContent).toBe('Cal backend temporarily unavailable.');
  expect(screen.getByRole('combobox', { name: 'Text to speech' })).toBe(source);
  expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false);

  vi.mocked(apiModule.api.calBackend).mockRejectedValueOnce(new apiModule.ApiError(403, 'forbidden', 'Instance administrator access is required.'));
  await act(() => queryClient.refetchQueries({ type: 'all' }));
  await waitFor(() => expect(screen.queryByRole('button', { name: 'Save' })).toBeNull());
  expect(screen.getByRole('alert').textContent).toBe('Instance administrator access is required.');

  vi.mocked(apiModule.api.calBackend).mockRejectedValueOnce(new apiModule.ApiError(503, 'unavailable', 'Cal backend temporarily unavailable.'));
  await act(async () => {
    await queryClient.refetchQueries({ type: 'all' });
    // Let Query notify its observers before checking which status is visible.
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
  expect(screen.queryByRole('button', { name: 'Save' })).toBeNull();
  expect(screen.getByRole('alert').textContent).toBe('Instance administrator access is required.');

  await act(() => queryClient.refetchQueries({ type: 'all' }));
  expect(await screen.findByRole('button', { name: 'Save' })).toBeTruthy();
});

it('warns before saving disclosure changes and shows the previous audit entry', async () => {
  openPage({
    ...fixture,
    audit: [{
      id: 2, actor: 'Cal operator', changedAt: '2026-11-30T20:01:00.000Z',
      changes: [{ field: 'effort', from: env('low'), to: { value: 'high', source: 'stored' } }],
    }],
  });
  const warning = /Members will need to re-allow AI access/;
  expect(await screen.findByText('Cal operator')).toBeTruthy();
  expect(screen.getByText('Effort · low (environment) → high (stored)')).toBeTruthy();
  expect(document.querySelector('time')?.dateTime).toBe('2026-11-30T20:01:00.000Z');
  vi.mocked(apiModule.api.previewCalBackend).mockResolvedValueOnce({ requiresConsent: true });
  fireEvent.change(screen.getByRole('combobox', { name: 'Web search' }), { target: { value: 'false' } });
  expect(await screen.findByText(warning)).toBeTruthy();
  expect(vi.mocked(apiModule.api.previewCalBackend).mock.calls.at(-1)?.[0]).toEqual({ webSearch: false });
  fireEvent.change(screen.getByRole('combobox', { name: 'Web search' }), { target: { value: '' } });
  fireEvent.change(screen.getByRole('combobox', { name: 'Cal model' }), { target: { value: 'claude-opus-5-5' } });
  await waitFor(() => expect(screen.getByRole('button', { name: 'Save' }).hasAttribute('disabled')).toBe(false));
  expect(screen.queryByText(warning)).toBeNull();
});

it('keeps edits after a stale save and previews them against the refreshed settings revision', async () => {
  openPage(fixture);
  vi.mocked(apiModule.api.previewCalBackend).mockImplementation(async (_edits, revision) => ({
    requiresConsent: revision === 'newer',
  }));
  vi.mocked(apiModule.api.updateCalBackend).mockRejectedValueOnce(new apiModule.ApiError(409, 'cal_backend_changed', 'Review the current settings.'));
  const search = await screen.findByRole<HTMLSelectElement>('combobox', { name: 'Web search' });
  fireEvent.change(search, { target: { value: 'false' } });
  const save = screen.getByRole('button', { name: 'Save' });
  await waitFor(() => expect(save.hasAttribute('disabled')).toBe(false));
  vi.mocked(apiModule.api.calBackend).mockResolvedValueOnce({ ...fixture, revision: 'newer' });
  fireEvent.click(save);
  expect(await screen.findByText('Members will need to re-allow AI access after this change.')).toBeTruthy();
  expect(search.value).toBe('false');
  expect(vi.mocked(apiModule.api.previewCalBackend).mock.calls.at(-1)?.slice(0, 2)).toEqual([{ webSearch: false }, 'newer']);
});

it('shows how voice turns ended over the last 7 and 30 days, with each failure by where, what and which provider', async () => {
  openPage(fixture, {
    retentionDays: 90,
    windows: [
      {
        days: 7, total: 40, outcomes: { answered: 30, silent: 4, stopped: 1, interrupted: 2, failed: 3 },
        failures: [
          { surface: 'turn', stage: 'stt', errorClass: 'upstream_5xx', provider: 'elevenlabs', count: 2 },
          { surface: 'turn', stage: 'other', errorClass: 'timeout', provider: null, count: 1 },
        ],
        spokenCut: { tokens: 1, characters: 3 },
      },
      { days: 30, total: 200, outcomes: { answered: 180, silent: 10, stopped: 2, interrupted: 3, failed: 5 }, failures: [{ surface: 'dictation', stage: 'stt', errorClass: 'refused', provider: 'openai', count: 5 }], spokenCut: { tokens: 0, characters: 0 } },
    ],
  });
  const week = within(await screen.findByTestId('voice-outcomes-7'));
  expect(week.getByText('40 turns · 7.5% failed')).toBeTruthy();
  expect(week.getByText('Answered: 30')).toBeTruthy();
  expect(week.getByText('Interrupted: 2')).toBeTruthy();
  expect(week.getByText('Failed: 3')).toBeTruthy();
  expect(week.getByText(/3 at the length cap, 1 for want of room/)).toBeTruthy();
  const rows = week.getAllByRole('row').map((row) => within(row).queryAllByRole('cell').map((cell) => cell.textContent));
  expect(rows.slice(1)).toEqual([
    ['Voice turn', 'Speech to text', 'Provider error (5xx)', 'ElevenLabs', '2'],
    ['Voice turn', 'Model or other', 'Timed out', '—', '1'],
  ]);
  const month = within(screen.getByTestId('voice-outcomes-30'));
  expect(month.getByText('200 turns · 2.5% failed')).toBeTruthy();
  expect(month.getByText('Refused (key, quota or budget)')).toBeTruthy();
  expect(screen.getByText(/no member, club, conversation or words are kept.*to the hour.*removed after 90 days/)).toBeTruthy();
  expect(screen.getByText(/counted from the start of a turn: what it refuses before one/)).toBeTruthy();
});

it('says so when no voice turn was recorded, and keeps the settings when the counts cannot be read', async () => {
  openPage(fixture);
  expect((await screen.findAllByText('No voice turns recorded.')).length).toBe(2);
  cleanup();
  openPage(fixture, new Error('down'));
  expect(await screen.findByText('Voice outcomes could not be loaded.')).toBeTruthy();
  expect(screen.getByRole('combobox', { name: 'Speech to text' })).toBeTruthy();
});
