import type { CalConsent } from '@bookclub/shared';
import { requireMember } from '../auth/access';
import type { AppContext } from '../context';
import { sha256Hex } from '../lib/crypto';
import { HttpError } from '../lib/errors';
import { calConsentProviders, calDisclosureDetails } from '../services/privacy-policy';
import { calEnabled } from '../services/chat-agents';
import { settingsFor } from './store';
import { calBackendConfig } from './backend';
import { speechFallbackFor, speechProviderAvailable } from './voice';

type ConsentContext = Pick<AppContext, 'config' | 'db' | 'log'>;

export function calDisclosure(config: AppContext['config']) {
  const recipients = calConsentProviders(config);
  const enabled = (calEnabled(config) || speechProviderAvailable(config, config.CAL_STT_PROVIDER)) && recipients !== null;
  const providers = enabled ? recipients ?? [] : [];
  const version = sha256Hex(JSON.stringify([3, providers, calDisclosureDetails(config)]));
  return { enabled, version, providers };
}

function legacyVersion(config: AppContext['config'], providers: string[]): string {
  return sha256Hex(JSON.stringify([
    2, providers, config.CAL_MODEL, config.ANTHROPIC_BASE_URL, config.CAL_SOL_BASE_URL,
    config.CAL_EMBEDDING_PROVIDER, config.CAL_STT_PROVIDER, config.CAL_TTS_PROVIDER, config.CAL_WEB_SEARCH,
  ]));
}

/** D272: upgrade v2 grants verifiably tied to the active disclosure. */
export function upgradeCalConsent(ctx: ConsentContext): void {
  const active = calBackendConfig(ctx);
  const current = calDisclosure(active);
  if (!current.enabled) return;
  // A version-2 grant never named a second speech provider (D358): where one is in use, the grant does not cover it, even
  // when that provider already receives something else (OpenAI for embeddings keeps the list of recipients the same).
  if (speechFallbackFor(active, 'stt') || speechFallbackFor(active, 'tts')) return;
  const baseline = calDisclosure(ctx.config);
  const env = baseline.enabled && baseline.version === current.version ? legacyVersion(ctx.config, baseline.providers) : null;
  ctx.db.exec('UPDATE cal_settings SET ai_consent_version = ? WHERE ai_consent_version IN (?, ?)', [
    current.version, legacyVersion(active, current.providers), env,
  ]);
}

/** D272: a grant is valid only for the current disclosure. */
export function calConsentFor(ctx: ConsentContext, userId: string, selected?: AppContext['config']): CalConsent {
  const config = calBackendConfig(ctx);
  const current = calDisclosure(config);
  const grant = settingsFor(ctx.db, userId).ai_consent_version;
  // A grant for newly selected recipients must not let an in-flight turn start a call to old ones.
  const sameRecipients = !selected || selected === config || calDisclosure(selected).version === current.version;
  const allowed = current.enabled && sameRecipients && grant === current.version;
  return { ...current, allowed, hasGrant: grant !== null };
}

export function clubHasCalConsent(ctx: ConsentContext, clubId: string): boolean {
  const config = calBackendConfig(ctx);
  const current = calDisclosure(config);
  return calEnabled(config) && current.enabled && !!ctx.db.get(
    `SELECT 1 FROM memberships m JOIN cal_settings s ON s.user_id = m.user_id
     JOIN clubs c ON c.id = m.club_id WHERE m.club_id = ? AND c.deleted_at IS NULL AND s.ai_consent_version = ? LIMIT 1`,
    [clubId, current.version],
  );
}

export function requireCalConsent(ctx: ConsentContext, userId: string, selected?: AppContext['config']): void {
  if (!calConsentFor(ctx, userId, selected).allowed) throw new HttpError(403, 'cal_consent_required', 'Allow AI access to use Cal.');
}

export function requireClubCalConsent(ctx: ConsentContext, clubId: string, userId: string, selected?: AppContext['config']): void {
  requireMember(ctx.db, clubId, userId);
  requireCalConsent(ctx, userId, selected);
}
