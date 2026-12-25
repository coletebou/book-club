import { CAL_VOICE_OUTCOMES, calEffortDisabledReason, inheritedCalDirectModelDisabledReason, type CalBackendChoice, type CalBackendField, type CalBackendPatch, type CalBackendStatus, type CalBackendValue, type CalVoiceErrorClass, type CalVoiceErrorStage, type CalVoiceOutcome, type CalVoiceOutcomeWindow, type CalVoiceSurface } from '@bookclub/shared';
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query';
import { useId, useState } from 'react';
import { Link } from 'react-router';
import { Field, FormError, fieldErrors } from '../components/Form';
import { useToast } from '../components/Toasts';
import { ApiError, api } from '../lib/api';
import { useSession } from '../lib/queries';

type CalBackendRead = { settings: CalBackendStatus } | { denied: ApiError };

const LABELS: Readonly<Record<string, string>> = {
  elevenlabs: 'ElevenLabs',
  openai: 'OpenAI',
  'anthropic-direct': 'Anthropic direct',
  'anthropic-gateway': 'Anthropic gateway',
  gemini: 'Google Gemini',
};

const FIELD_LABELS: Record<CalBackendField, string> = {
  stt: 'Speech to text',
  tts: 'Text to speech',
  elevenLabsVoiceId: 'ElevenLabs voice ID',
  runtime: 'Anthropic runtime',
  model: 'Cal model',
  effort: 'Effort',
  solFallback: 'Sol fallback',
  webSearch: 'Web search',
};
const auditTime = new Intl.DateTimeFormat(undefined, { dateStyle: 'medium', timeStyle: 'short' });

function labelFor(value: string | boolean): string {
  if (typeof value === 'boolean') return value ? 'On' : 'Off';
  return LABELS[value] ?? value;
}

function valueLabel(value: CalBackendValue<string | boolean>): string {
  return `${labelFor(value.value)} (${value.source === 'env' ? 'environment' : 'stored'})`;
}

function isStaleSettings(error: unknown): boolean {
  return error instanceof ApiError && error.code === 'cal_backend_changed';
}

function Picker<T extends string | boolean>({ label, effective, value, options, onChange, unavailable = [] }: {
  label: string;
  effective: CalBackendValue<string | boolean>;
  value: T | null | undefined;
  options: readonly CalBackendChoice<T>[];
  onChange: (choice: T | null) => void;
  unavailable?: readonly string[];
}) {
  const id = useId();
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <select id={id} aria-describedby={`${id}-effective`} value={value == null ? '' : String(value)} onChange={(event) => {
        const selected = options.find((option) => String(option.value) === event.target.value);
        onChange(selected?.value ?? null);
      }}>
        <option value="">Use environment default</option>
        {options.map((option) => (
          <option key={String(option.value)} value={String(option.value)} disabled={option.disabledReason !== null}>
            {labelFor(option.value)}{option.disabledReason && ` • ${option.disabledReason}`}
          </option>
        ))}
        {unavailable.map((name) => <option key={name} value={name} disabled>{name} • Not built</option>)}
      </select>
      <span className="hint" id={`${id}-effective`}>Effective: {valueLabel(effective)}</span>
    </div>
  );
}

function availableWhen<T extends string | boolean>(options: readonly CalBackendChoice<T>[], reason: string | null, onlyOn = false) {
  return options.map((option) => ({
    ...option,
    disabledReason: option.disabledReason ?? (!onlyOn || option.value === true ? reason : null),
  }));
}

function CalBackendForm({ status, viewerId, onSaved, onStale }: {
  status: CalBackendStatus; viewerId: string | undefined; onSaved: (status: CalBackendStatus) => Promise<void>; onStale: () => Promise<unknown>;
}) {
  const [edits, setEdits] = useState<CalBackendPatch>({});
  const toast = useToast();
  const save = useMutation({
    mutationFn: (edits: CalBackendPatch) => api.updateCalBackend(edits, status.revision),
    onError: async (error) => {
      if (isStaleSettings(error)) await onStale();
    },
    onSuccess: async (next) => {
      await onSaved(next);
      setEdits({});
      toast.show('Cal backend saved.');
    },
  });
  const selection = { ...status.stored, ...edits };
  const change = <K extends CalBackendField>(key: K, choice: CalBackendPatch[K]) => setEdits((before) => ({ ...before, [key]: choice }));
  const dirty = Object.keys(edits).some((key) => (selection[key as CalBackendField] ?? null) !== (status.stored[key as CalBackendField] ?? null));
  const { effective, defaults, options } = status;
  const requestedRuntime = options.runtime.find((option) => option.value === selection.runtime);
  const directModelConflict = requestedRuntime?.value === 'anthropic-direct' && defaults.runtime.value === 'anthropic-gateway' && !selection.model
    ? inheritedCalDirectModelDisabledReason(defaults.model.value)
    : null;
  const runtime = requestedRuntime?.disabledReason === null && !directModelConflict ? requestedRuntime.value : defaults.runtime.value;
  const gateway = runtime === 'anthropic-gateway';
  const runtimeDisabled = options.runtime.find((option) => option.value === runtime)?.disabledReason ?? null;
  const modelRuntimeDisabled = requestedRuntime?.disabledReason === null ? null : runtimeDisabled;
  const model = selection.model ?? defaults.model.value;
  const efforts = availableWhen(options.effort, runtimeDisabled).map((option) => ({
    ...option,
    disabledReason: option.disabledReason ?? calEffortDisabledReason(model, option.value),
  }));
  const solConfigured = options.solFallback.some((option) => option.value && option.disabledReason === null);
  const solOn = gateway && solConfigured && (selection.solFallback ?? defaults.solFallback.value);
  const webUnavailable = runtimeDisabled ?? (gateway ? status.gatewayWebSearchDisabledReason : null);
  const changingRuntimeOrSol = 'runtime' in edits || 'solFallback' in edits;
  const runtimeConflict = ('runtime' in edits || 'model' in edits) ? directModelConflict : null;
  const routingConflict = solConfigured && !gateway && selection.solFallback === true && changingRuntimeOrSol
    ? 'Turn off Sol fallback to use Anthropic direct.'
    : solOn && !webUnavailable && (selection.webSearch ?? defaults.webSearch.value) && (changingRuntimeOrSol || 'webSearch' in edits)
      ? 'Turn off web search to use Sol fallback.' : null;
  const conflict = runtimeConflict ?? routingConflict;
  const checkDisclosure = dirty && !conflict && Object.keys(edits).some((key) => key !== 'effort' && key !== 'elevenLabsVoiceId');
  const preview = useQuery({
    queryKey: ['admin-cal-backend-preview', viewerId, status.revision, edits],
    queryFn: ({ signal }) => api.previewCalBackend(edits, status.revision, signal),
    enabled: checkDisclosure,
    networkMode: 'always',
    gcTime: 0,
    retry: false,
  });
  const awaitingDisclosure = checkDisclosure && (preview.isPending || preview.isError);
  return (
    <form className="card form" onSubmit={(event) => {
      event.preventDefault();
      if (dirty && !conflict && !save.isPending && !awaitingDisclosure) save.mutate(edits);
    }}>
      <FormError error={save.error} />
      <fieldset className="form" disabled={save.isPending}>
        <legend>Speech</legend>
        <Picker label="Speech to text" effective={effective.stt} value={selection.stt} options={options.stt} unavailable={status.unavailableVoiceBackends} onChange={(v) => change('stt', v)} />
        <Picker label="Text to speech" effective={effective.tts} value={selection.tts} options={options.tts} unavailable={status.unavailableVoiceBackends} onChange={(v) => change('tts', v)} />
        <Field label="ElevenLabs voice ID" value={selection.elevenLabsVoiceId ?? ''} disabled={status.elevenLabsVoiceDisabledReason !== null}
          placeholder={defaults.elevenLabsVoiceId.value} maxLength={128} autoComplete="off" autoCapitalize="none" spellCheck={false}
          onChange={(event) => change('elevenLabsVoiceId', event.target.value.trim() || null)}
          error={fieldErrors(save.error).elevenLabsVoiceId}
          hint={[`Effective: ${valueLabel(effective.elevenLabsVoiceId)}`, status.elevenLabsVoiceDisabledReason].filter(Boolean).join(' · ')} />
      </fieldset>
      <fieldset className="form" disabled={save.isPending}>
        <legend>Model</legend>
        <Picker label="Anthropic runtime" effective={effective.runtime} value={selection.runtime} options={options.runtime} onChange={(v) => change('runtime', v)} />
        <Picker label="Cal model" effective={effective.model} value={selection.model} options={availableWhen(options.model, modelRuntimeDisabled)} onChange={(v) => change('model', v)} />
        <Picker label="Effort" effective={effective.effort} value={selection.effort} options={efforts} onChange={(v) => change('effort', v)} />
        <Picker label="Sol fallback" effective={effective.solFallback} value={selection.solFallback} options={availableWhen(options.solFallback, gateway ? runtimeDisabled : 'Requires the Anthropic gateway', true)} onChange={(v) => change('solFallback', v)} />
        <Picker label="Web search" effective={effective.webSearch} value={selection.webSearch} options={availableWhen(options.webSearch, webUnavailable ?? (solOn ? 'Requires Sol fallback to be off' : null), true)} onChange={(v) => change('webSearch', v)} />
      </fieldset>
      <p className="muted small">Embedding provider: {labelFor(status.embedding.value)} (environment). Changing it requires a reindex.</p>
      {conflict && <p className="form-error" role="alert">{conflict}</p>}
      {checkDisclosure && preview.isPending && <p role="status">Checking whether AI access needs to be allowed again…</p>}
      {checkDisclosure && preview.data?.requiresConsent && <p role="status">Members will need to re-allow AI access after this change.</p>}
      {checkDisclosure && preview.isError && <div>
        <FormError error={preview.error} />
        <button className="btn" type="button" onClick={() => void (isStaleSettings(preview.error) ? onStale() : preview.refetch())}>Retry check</button>
      </div>}
      <button className="btn" type="submit" disabled={!dirty || !!conflict || save.isPending || awaitingDisclosure}>Save</button>
    </form>
  );
}

function CalBackendAudit({ audit }: { audit: CalBackendStatus['audit'] }) {
  return (
    <section className="card stack">
      <h2>Recent changes</h2>
      {audit.length === 0 ? <p className="muted">No changes saved yet.</p> : <ol className="stack">
        {audit.map(({ id, actor, changedAt, changes }) => (
          <li key={id}>
            <strong>{actor}</strong> · <time dateTime={changedAt}>{auditTime.format(new Date(changedAt))}</time>
            <ul>{changes.map(({ field, from, to }) => (
              <li key={field}>{FIELD_LABELS[field]} · {valueLabel(from)} → {valueLabel(to)}</li>
            ))}</ul>
          </li>
        ))}
      </ol>}
    </section>
  );
}

const OUTCOME_LABELS: Record<CalVoiceOutcome, string> = { answered: 'Answered', silent: 'Silent', stopped: 'Stopped', interrupted: 'Interrupted', failed: 'Failed' };
const SURFACE_LABELS: Record<CalVoiceSurface, string> = { turn: 'Voice turn', dictation: 'Dictation', car: 'Spoken answer' };
const STAGE_LABELS: Record<CalVoiceErrorStage, string> = { stt: 'Speech to text', tts: 'Text to speech', other: 'Model or other' };
const CLASS_LABELS: Record<CalVoiceErrorClass, string> = {
  timeout: 'Timed out', unreachable: 'Unreachable', refused: 'Refused (key, quota or budget)', rate_limited: 'Rate limited', upstream_5xx: 'Provider error (5xx)',
  rejected: 'Request rejected (4xx)', unclear: 'Recording not understood', too_long: 'Recording too long', unknown: 'Unknown',
};

function VoiceWindow({ data }: { data: CalVoiceOutcomeWindow }) {
  const { days, total, outcomes, failures, spokenCut } = data;
  const failureRate = total === 0 ? null : Math.round((outcomes.failed / total) * 1000) / 10;
  return (
    <div className="stack" data-testid={`voice-outcomes-${days}`}>
      <h3>Last {days} days</h3>
      {total === 0 ? <p className="muted">No voice turns recorded.</p> : <>
        <p>{total} {total === 1 ? 'turn' : 'turns'} · {failureRate}% failed</p>
        <ul>{CAL_VOICE_OUTCOMES.map((outcome) => <li key={outcome}>{OUTCOME_LABELS[outcome]}: {outcomes[outcome]}</li>)}</ul>
        {(spokenCut.tokens > 0 || spokenCut.characters > 0) && <p className="muted small">Spoken replies cut short: {spokenCut.characters} at the length cap, {spokenCut.tokens} for want of room.</p>}
        {failures.length > 0 && <table>
          <thead><tr><th>Where</th><th>Failed at</th><th>What</th><th>Provider</th><th>Count</th></tr></thead>
          <tbody>{failures.map((f) => (
            <tr key={`${f.surface}-${f.stage}-${f.errorClass}-${f.provider ?? ''}`}>
              <td>{SURFACE_LABELS[f.surface]}</td><td>{STAGE_LABELS[f.stage]}</td><td>{CLASS_LABELS[f.errorClass]}</td><td>{f.provider ? labelFor(f.provider) : '—'}</td><td>{f.count}</td>
            </tr>
          ))}</tbody>
        </table>}
      </>}
    </div>
  );
}

/** How Cal's voice turns ended (D360): counts only, kept 90 days, so an error rate can be read after a deploy has replaced the logs. */
function CalVoiceOutcomes({ viewerId }: { viewerId: string | undefined }) {
  const report = useQuery({
    queryKey: ['admin-cal-voice-outcomes', viewerId],
    queryFn: ({ signal }) => api.calVoiceOutcomes(signal),
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
    gcTime: 0,
    retry: false,
  });
  return (
    <section className="card stack">
      <h2>Voice turns</h2>
      {report.isPending ? <p role="status">Loading voice outcomes…</p> : report.isError || !report.data ? <p className="muted" role="status">Voice outcomes could not be loaded.</p> : <>
        {report.data.windows.map((data) => <VoiceWindow key={data.days} data={data} />)}
        <p className="muted small">Counts only: no member, club, conversation or words are kept, and the time only to the hour. Rows are removed after {report.data.retentionDays} days.</p>
        <p className="muted small">Dictation and spoken answers are counted wherever the request ends. The voice socket is counted from the start of a turn: what it refuses before one (a rate limit, the monthly budget, a reply still pending) is not.</p>
      </>}
    </section>
  );
}

export default function CalBackendPage() {
  const session = useSession();
  const queryClient = useQueryClient();
  const viewerId = session.data?.user?.id;
  const queryKey = ['admin-cal-backend', viewerId] as const;
  const backend = useQuery({
    queryKey,
    queryFn: async ({ signal }): Promise<CalBackendRead> => {
      try {
        return { settings: await api.calBackend(signal) };
      } catch (error) {
        if (error instanceof ApiError && (error.status === 401 || error.status === 403 || error.code === 'session_changed')) {
          // Replace the last authorized settings so a later network error cannot reveal them.
          return { denied: error };
        }
        throw error;
      }
    },
    refetchOnMount: 'always',
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
    networkMode: 'always',
    gcTime: 0,
    retry: false,
  });
  const applySaved = async (next: CalBackendStatus) => {
    // A status request started before the save can still contain the old overrides.
    await queryClient.cancelQueries({ queryKey, exact: true });
    queryClient.setQueryData(queryKey, (read: CalBackendRead | undefined): CalBackendRead | undefined =>
      read && 'settings' in read ? { settings: next } : read);
  };
  return (
    <div className="stack-lg settings">
      <Link to="/settings">Settings</Link>
      <h1>Cal backend</h1>
      {backend.isPending || !backend.isFetchedAfterMount ? <p role="status">Loading Cal backend…</p> : !backend.data || 'denied' in backend.data ? (
        <FormError error={backend.data?.denied ?? backend.error} />
      ) : (
        <>
          <FormError error={backend.error} />
          <CalBackendForm status={backend.data.settings} viewerId={viewerId} onSaved={applySaved} onStale={backend.refetch} />
          <CalBackendAudit audit={backend.data.settings.audit} />
          <CalVoiceOutcomes viewerId={viewerId} />
        </>
      )}
    </div>
  );
}
