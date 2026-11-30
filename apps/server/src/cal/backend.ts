import {
  CAL_EFFORTS, CAL_MODELS, CAL_RUNTIMES, CAL_SPEECH_PROVIDERS, calEffortDisabledReason, inheritedCalDirectModelDisabledReason,
  CalBackendPatchSchema, type CalBackendAuditEntry, type CalBackendField, type CalBackendPatch, type CalBackendStatus, type CalBackendValue,
} from '@bookclub/shared';
import { z } from 'zod';
import { type Config } from '../config';
import { type AppContext } from '../context';
import { type Db } from '../db/db';
import { sha256Hex } from '../lib/crypto';
import { badRequest, conflict } from '../lib/errors';
import { calDisclosureDetails } from '../services/privacy-policy';
import { speechProviderAvailable } from './voice';

type BackendContext = Pick<AppContext, 'db' | 'config' | 'log'>;
type Runtime = NonNullable<CalBackendPatch['runtime']>;

const noKey = (key: string) => `No ${key}`;
const MODEL_FIELDS = ['model', 'effort', 'runtime'] as const;
const staleSettings = () => conflict('Cal backend settings changed. Review the current settings and try again.', 'cal_backend_changed');
const auditValue = z.object({ value: z.union([z.string(), z.boolean()]), source: z.enum(['env', 'stored']) });
const auditChange = z.object({ effectiveFrom: auditValue, effectiveTo: auditValue });
const auditFields = z.partialRecord(CalBackendPatchSchema.keyof(), auditChange);

function speechReason(config: Config, provider: NonNullable<CalBackendPatch['stt']>): string | null {
  return speechProviderAvailable(config, provider) ? null : noKey(provider === 'elevenlabs' ? 'ELEVENLABS_API_KEY' : 'OPENAI_API_KEY');
}

function hasGateway(config: Config): boolean {
  return !!config.ANTHROPIC_BASE_URL && new URL(config.ANTHROPIC_BASE_URL).hostname.replace(/\.$/, '') !== 'api.anthropic.com';
}

function directKey(config: Config): string | undefined {
  return config.CAL_ANTHROPIC_DIRECT_API_KEY ?? (hasGateway(config) ? undefined : config.ANTHROPIC_API_KEY);
}

function gatewayWebSearchReason(config: Config): string | null {
  // Mantle Messages does not run Anthropic's managed web-search tool. Private gateways
  // must be declared capable by their operator because the URL does not identify their upstream.
  if (config.ANTHROPIC_BASE_URL && /^bedrock-mantle\.[a-z0-9-]+\.(?:api\.aws|amazonaws\.com(?:\.cn)?)$/.test(new URL(config.ANTHROPIC_BASE_URL).hostname)) {
    return 'Bedrock Mantle does not support managed web search.';
  }
  return config.CAL_GATEWAY_WEB_SEARCH ? null : 'Gateway web search is not configured.';
}

function runtimeReason(config: Config, runtime: Runtime): string | null {
  if (runtime === 'anthropic-direct') {
    return directKey(config) ? null : noKey(hasGateway(config) ? 'CAL_ANTHROPIC_DIRECT_API_KEY' : 'ANTHROPIC_API_KEY');
  }
  if (!config.ANTHROPIC_BASE_URL) return noKey('ANTHROPIC_BASE_URL');
  if (!hasGateway(config)) return 'ANTHROPIC_BASE_URL points to Anthropic direct.';
  return config.ANTHROPIC_API_KEY ? null : noKey('ANTHROPIC_API_KEY');
}

function value<T>(env: T, stored: T | null | undefined, reason?: string | null): CalBackendValue<T> {
  return stored == null || reason ? { value: env, source: 'env' } : { value: stored, source: 'stored' };
}

function choices<const T extends string | boolean>(values: readonly T[], disabledReason: (value: T) => string | null) {
  return values.map((value) => ({ value, disabledReason: disabledReason(value) }));
}

function resolve(env: Config, stored: CalBackendPatch) {
  const defaultRuntime: Runtime = hasGateway(env) ? 'anthropic-gateway' : 'anthropic-direct';
  const incompatibleModel = defaultRuntime === 'anthropic-gateway' && stored.runtime === 'anthropic-direct' && !stored.model
    ? inheritedCalDirectModelDisabledReason(env.CAL_MODEL)
    : null;
  const runtime = value(defaultRuntime, stored.runtime, stored.runtime && (runtimeReason(env, stored.runtime) ?? incompatibleModel));
  const gateway = runtime.value === 'anthropic-gateway';
  const noModel = runtimeReason(env, runtime.value);
  const model = value(env.CAL_MODEL, stored.model, noModel);
  const effort = value(env.CAL_EFFORT, stored.effort, noModel ?? (stored.effort ? calEffortDisabledReason(model.value, stored.effort) : null));
  const noSol = !env.CAL_SOL_BASE_URL || !gateway;
  const solFallback = value(!noSol, stored.solFallback, stored.solFallback && noSol ? 'Unavailable' : null);
  const noWeb = gateway && gatewayWebSearchReason(env);
  const webSearch = value(!noWeb && !solFallback.value && env.CAL_WEB_SEARCH, stored.webSearch, stored.webSearch && (noModel || noWeb || solFallback.value) ? 'Unavailable' : null);
  const stt = value(env.CAL_STT_PROVIDER, stored.stt, stored.stt && speechReason(env, stored.stt));
  const tts = value(env.CAL_TTS_PROVIDER, stored.tts, stored.tts && speechReason(env, stored.tts));
  const elevenLabsVoiceId = value(env.ELEVENLABS_VOICE_ID, stored.elevenLabsVoiceId, speechReason(env, 'elevenlabs'));
  // Use the gateway's existing model ID convention. Direct never receives a gateway credential,
  // tenant header, or provider-prefixed model ID when an administrator switches to it.
  const modelId = model.source === 'stored' && gateway && env.CAL_MODEL.startsWith('anthropic.')
    ? `anthropic.${model.value}`
    : !gateway && (runtime.source === 'stored' || env.CAL_ANTHROPIC_DIRECT_API_KEY) ? model.value.replace(/^anthropic\./, '') : model.value;
  const config: Config = {
    ...env,
    ANTHROPIC_API_KEY: gateway ? env.ANTHROPIC_API_KEY : directKey(env),
    ANTHROPIC_BASE_URL: gateway ? env.ANTHROPIC_BASE_URL : undefined,
    ANTHROPIC_AUTH_MODE: gateway || (!hasGateway(env) && !env.CAL_ANTHROPIC_DIRECT_API_KEY) ? env.ANTHROPIC_AUTH_MODE : 'api-key',
    ANTHROPIC_TENANT_ID: gateway ? env.ANTHROPIC_TENANT_ID : undefined,
    CAL_SOL_BASE_URL: solFallback.value ? env.CAL_SOL_BASE_URL : undefined,
    CAL_MODEL: modelId,
    CAL_EFFORT: effort.value,
    CAL_WEB_SEARCH: webSearch.value,
    CAL_STT_PROVIDER: stt.value,
    CAL_TTS_PROVIDER: tts.value,
    ELEVENLABS_VOICE_ID: elevenLabsVoiceId.value,
  };
  return {
    config,
    effective: { stt, tts, elevenLabsVoiceId, model: { ...model, value: modelId }, effort, runtime, solFallback, webSearch } satisfies CalBackendStatus['effective'],
  };
}

function encodedOverrides(db: Db): string {
  return db.get<{ overrides: string }>('SELECT overrides FROM cal_backend_settings WHERE singleton = 1')?.overrides ?? '{}';
}

function parseOverrides(encoded: string, log: BackendContext['log']): CalBackendPatch {
  let decoded: unknown;
  try { decoded = JSON.parse(encoded); } catch { /* Invalid JSON has no usable overrides. */ }
  const parsed = CalBackendPatchSchema.safeParse(decoded);
  if (parsed.success) return parsed.data;
  log.warn('Ignoring invalid stored Cal backend settings. Using environment defaults.');
  return {};
}

// Read the singleton for each request or turn. Keep a single resolved snapshot per database so
// unchanged settings reuse the TTS provider and its cache pruning clock.
type BackendSnapshot = ReturnType<typeof resolve> & { stored: CalBackendPatch };
const backendSnapshots = new WeakMap<Db, { env: Config; encoded: string; backend: BackendSnapshot }>();

function backendFor({ config: env, db, log }: BackendContext) {
  const encoded = encodedOverrides(db);
  const prior = backendSnapshots.get(db);
  if (prior?.encoded === encoded && prior.env === env) return prior;
  const stored = parseOverrides(encoded, log);
  const backend = { ...resolve(env, stored), stored };
  const snapshot = { env, encoded, backend };
  backendSnapshots.set(db, snapshot);
  return snapshot;
}

function revisionFor({ encoded, env, backend }: ReturnType<typeof backendFor>, defaults = resolve(env, {})): string {
  return sha256Hex(JSON.stringify([
    encoded, backend.effective, calDisclosureDetails(backend.config), defaults.effective, calDisclosureDetails(defaults.config),
  ]));
}

/** D346: take one resolved snapshot per provider operation; sensitive values stay server-side. */
export function calBackendConfig(ctx: BackendContext): Config {
  return backendFor(ctx).backend.config;
}

function recentAudit(db: Db): CalBackendAuditEntry[] {
  const rows = db.all<{ id: number; actor: string; changed_at: string; changes: string }>(
    `SELECT a.id, COALESCE(u.display_name, a.actor_user_id) AS actor, a.changed_at, a.changes
     FROM cal_backend_audit a LEFT JOIN users u ON u.id = a.actor_user_id ORDER BY a.id DESC LIMIT 10`,
  );
  return rows.map(({ id, actor, changed_at, changes }) => {
    const parsed = auditFields.safeParse(JSON.parse(changes));
    return {
      id, actor, changedAt: changed_at,
      changes: parsed.success ? Object.entries(parsed.data).map(([field, change]) => ({
        field: field as CalBackendField, from: change.effectiveFrom, to: change.effectiveTo,
      })) : [],
    };
  });
}

export function calBackendStatus(ctx: BackendContext): CalBackendStatus {
  const env = ctx.config;
  const snapshot = backendFor(ctx);
  const { effective, stored } = snapshot.backend;
  const defaults = resolve(env, {});
  const noSpeech = (provider: NonNullable<CalBackendPatch['stt']>) => speechReason(env, provider);
  const noModel = CAL_RUNTIMES.every((runtime) => runtimeReason(env, runtime)) ? runtimeReason(env, effective.runtime.value) : null;
  return {
    revision: revisionFor(snapshot, defaults),
    effective,
    defaults: defaults.effective,
    stored,
    options: {
      stt: choices(CAL_SPEECH_PROVIDERS, noSpeech),
      tts: choices(CAL_SPEECH_PROVIDERS, noSpeech),
      model: choices(CAL_MODELS, () => noModel),
      effort: choices(CAL_EFFORTS, () => noModel),
      runtime: choices(CAL_RUNTIMES, (runtime) => runtimeReason(env, runtime)),
      solFallback: choices([false, true], (on) => on && !env.CAL_SOL_BASE_URL ? noKey('CAL_SOL_BASE_URL') : null),
      webSearch: choices([false, true], (on) => on ? noModel : null),
    },
    elevenLabsVoiceDisabledReason: noSpeech('elevenlabs'),
    gatewayWebSearchDisabledReason: gatewayWebSearchReason(env),
    unavailableVoiceBackends: ['Grok voice', 'ChatGPT Realtime', 'Badland voice gateway', 'Lux OpenClaw voice gateway'],
    embedding: value(env.CAL_EMBEDDING_PROVIDER, null),
    audit: recentAudit(ctx.db),
  };
}

function validatePatch(env: Config, next: CalBackendPatch, patch: CalBackendPatch, effective: ReturnType<typeof resolve>['effective']): void {
  const modelReason = runtimeReason(env, effective.runtime.value);
  const fields: Partial<Record<CalBackendField, string | null>> = {};
  if (patch.stt) fields.stt = speechReason(env, patch.stt);
  if (patch.tts) fields.tts = speechReason(env, patch.tts);
  if (patch.elevenLabsVoiceId) fields.elevenLabsVoiceId = speechReason(env, 'elevenlabs');
  if (patch.runtime) fields.runtime = runtimeReason(env, patch.runtime);
  if (next.runtime === 'anthropic-direct' && hasGateway(env) && !next.model && ('runtime' in patch || 'model' in patch)) {
    fields.model = inheritedCalDirectModelDisabledReason(env.CAL_MODEL);
  }
  if (patch.model) fields.model = modelReason;
  if (patch.effort) fields.effort = modelReason ?? calEffortDisabledReason(effective.model.value, patch.effort);
  const gateway = effective.runtime.value === 'anthropic-gateway';
  const webReason = modelReason ?? (gateway ? gatewayWebSearchReason(env) : null);
  if (patch.webSearch === true) fields.webSearch = webReason;
  if (patch.solFallback === true && !env.CAL_SOL_BASE_URL) fields.solFallback = noKey('CAL_SOL_BASE_URL');
  if (env.CAL_SOL_BASE_URL && next.solFallback === true && !gateway && (patch.solFallback === true || 'runtime' in patch)) {
    fields.solFallback ??= 'Sol fallback requires the Anthropic gateway.';
  }
  if (effective.solFallback.value && !webReason && (next.webSearch ?? env.CAL_WEB_SEARCH) && ('solFallback' in patch || 'runtime' in patch || 'webSearch' in patch)) {
    fields.webSearch ??= 'Turn off web search to use Sol fallback.';
  }
  const errors = Object.fromEntries(Object.entries(fields).filter((entry): entry is [string, string] => entry[1] !== null));
  const first = Object.values(errors)[0];
  if (first) throw badRequest(first, errors);
}

function proposedBackend(ctx: BackendContext, patch: CalBackendPatch, ifMatch: string | undefined) {
  const snapshot = backendFor(ctx);
  if (ifMatch !== undefined && ifMatch !== `"${revisionFor(snapshot)}"`) throw staleSettings();
  const { backend: before, encoded } = snapshot;
  const next = { ...before.stored, ...patch };
  const after = resolve(ctx.config, next);
  validatePatch(ctx.config, next, patch, after.effective);
  return { before, after, next, encoded };
}

export function previewCalBackend(ctx: BackendContext, patch: CalBackendPatch, ifMatch: string | undefined): Config {
  return proposedBackend(ctx, patch, ifMatch).after.config;
}

/** Probe outside the transaction, then commit both the settings and their audit together. */
export async function updateCalBackend(
  ctx: BackendContext, actor: string, patch: CalBackendPatch, probeModel: (config: Config) => Promise<void>,
  ifMatch?: string,
): Promise<CalBackendStatus> {
  const { before, after, next, encoded: original } = proposedBackend(ctx, patch, ifMatch);
  const fields = Object.keys(after.effective) as CalBackendField[];
  const changes = Object.fromEntries(fields.flatMap((key) => {
    const from = before.stored[key] ?? null;
    const to = next[key] ?? null;
    const effectiveFrom = before.effective[key];
    const effectiveTo = after.effective[key];
    if (from === to && effectiveFrom.value === effectiveTo.value && effectiveFrom.source === effectiveTo.source) return [];
    return [[key, { from, to, effectiveFrom, effectiveTo }]];
  }));
  if (MODEL_FIELDS.some((key) => before.effective[key].value !== after.effective[key].value)) {
    await probeModel(after.config);
  }
  if (!Object.keys(changes).length) return calBackendStatus(ctx);
  ctx.db.tx(() => {
    if (encodedOverrides(ctx.db) !== original) throw staleSettings();
    const encoded = JSON.stringify(Object.fromEntries(Object.entries(next).filter(([, value]) => value != null)));
    ctx.db.exec('INSERT INTO cal_backend_settings (singleton, overrides) VALUES (1, ?) ON CONFLICT(singleton) DO UPDATE SET overrides = excluded.overrides', [encoded]);
    ctx.db.exec('INSERT INTO cal_backend_audit (actor_user_id, changed_at, changes) VALUES (?, ?, ?)', [actor, new Date().toISOString(), JSON.stringify(changes)]);
  });
  return calBackendStatus(ctx);
}
