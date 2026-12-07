import { z } from 'zod';

export const CAL_SPEECH_PROVIDERS = ['elevenlabs', 'openai'] as const;
export const CAL_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5'] as const;
export const CAL_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export const CAL_RUNTIMES = ['anthropic-direct', 'anthropic-gateway'] as const;

/** Only offer effort overrides for models whose Messages API capabilities are known. */
export function calEffortDisabledReason(model: string, effort: (typeof CAL_EFFORTS)[number]): string | null {
  const name = model.replace(/^anthropic\./, '').replace(/-\d{8}(?:-v\d+:\d+)?$/, '');
  if ([...CAL_MODELS, 'claude-opus-5', 'claude-opus-4-8', 'claude-opus-4-7', 'claude-sonnet-5'].some((supported) => name === supported)) return null;
  if (name === 'claude-sonnet-4-6' || name === 'claude-opus-4-6') return effort === 'xhigh' ? 'The selected model does not support xhigh effort.' : null;
  return 'Choose a supported Cal model to change effort.';
}

export function inheritedCalDirectModelDisabledReason(model: string): string | null {
  return calEffortDisabledReason(model, 'low') ? 'Choose a compatible Cal model to use Anthropic direct.' : null;
}

/** Missing fields are unchanged; null removes that field's override. Credentials stay in server config. */
export const CalBackendPatchSchema = z.strictObject({
  stt: z.enum(CAL_SPEECH_PROVIDERS).nullable(),
  tts: z.enum(CAL_SPEECH_PROVIDERS).nullable(),
  elevenLabsVoiceId: z.string().regex(/^[A-Za-z0-9_-]{1,128}$/, 'Enter an ElevenLabs voice ID.').nullable(),
  model: z.enum(CAL_MODELS).nullable(),
  effort: z.enum(CAL_EFFORTS).nullable(),
  runtime: z.enum(CAL_RUNTIMES).nullable(),
  solFallback: z.boolean().nullable(),
  webSearch: z.boolean().nullable(),
}).partial();

export type CalBackendPatch = z.infer<typeof CalBackendPatchSchema>;
export type CalBackendField = keyof CalBackendPatch;
export type CalBackendChoice<T extends string | boolean> = { readonly value: T; readonly disabledReason: string | null };
export type CalBackendValue<T> = { readonly value: T; readonly source: 'stored' | 'env' };
export type CalBackendOptions = {
  readonly [K in Exclude<CalBackendField, 'elevenLabsVoiceId'>]: readonly CalBackendChoice<NonNullable<CalBackendPatch[K]>>[];
};
export interface CalBackendAuditEntry {
  readonly id: number;
  readonly actor: string;
  readonly changedAt: string;
  readonly changes: readonly {
    readonly field: CalBackendField;
    readonly from: CalBackendValue<string | boolean>;
    readonly to: CalBackendValue<string | boolean>;
  }[];
}
export interface CalBackendStatus {
  readonly revision: string;
  readonly effective: { readonly [K in CalBackendField]: CalBackendValue<K extends 'solFallback' | 'webSearch' ? boolean : string> };
  readonly defaults: CalBackendStatus['effective'];
  readonly stored: CalBackendPatch;
  readonly options: CalBackendOptions;
  readonly elevenLabsVoiceDisabledReason: string | null;
  readonly gatewayWebSearchDisabledReason: string | null;
  readonly unavailableVoiceBackends: readonly string[];
  readonly embedding: CalBackendValue<string>;
  readonly audit: readonly CalBackendAuditEntry[];
}
