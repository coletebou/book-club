import { z } from 'zod';
import { AudioLocatorSchema } from '../timeline/locator-schemas';
import { IdSchema } from './schemas';

export const CarCalQuestionSchema = z.enum(['recap', 'scene', 'club']);
export type CarCalQuestion = z.infer<typeof CarCalQuestionSchema>;

export const CarCalBodySchema = z.object({
  question: CarCalQuestionSchema,
  editionId: IdSchema,
  locator: AudioLocatorSchema,
  /** Updated clients only need the audio. Without this flag, preserve the original reply. */
  audioOnly: z.literal(true).optional(),
});
export type CarCalBody = z.infer<typeof CarCalBodySchema>;

// Siri supplies the speech and receives only a short dialog (D348).
export const SIRI_CAL_QUESTION_MAX = 400;
export const SIRI_CAL_ANSWER_MAX = 400;
export const SiriCalBodySchema = z.object({
  delivery: z.literal('siri'),
  questionText: z.string().trim().min(1).max(SIRI_CAL_QUESTION_MAX),
  editionId: IdSchema,
  locator: AudioLocatorSchema,
});
export const SiriCalReplySchema = z.object({ answer: z.string().min(1).max(SIRI_CAL_ANSWER_MAX) });
export type SiriCalReply = z.infer<typeof SiriCalReplySchema>;
export const CarSpokenBodySchema = z.union([CarCalBodySchema.extend({ delivery: z.undefined().optional() }), SiriCalBodySchema]);

/** The maximum size of the spoken answer before base64 encoding. */
export const CAR_CAL_AUDIO_MAX_BYTES = 1024 * 1024;

export const CarCalReplySchema = z.object({
  answer: z.string().min(1).max(2400).optional(),
  mimeType: z.enum(['audio/mpeg', 'audio/wav']),
  audioBase64: z.string().min(4).max(4 * Math.ceil(CAR_CAL_AUDIO_MAX_BYTES / 3)).regex(/^[A-Za-z0-9+/]+={0,2}$/),
});
export type CarCalReply = z.infer<typeof CarCalReplySchema>;
