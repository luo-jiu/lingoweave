import { z } from 'zod';

const deckId = z.string().min(1).max(180);
const count = z.number().int().nonnegative();
export const miniExampleControlSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('start'), deckId }),
  z.strictObject({ action: z.literal('stop') }),
]);
export type MiniExampleControl = z.infer<typeof miniExampleControlSchema>;
export const miniExampleProgressSchema = z.strictObject({
  status: z.enum(['running', 'stopped', 'completed', 'incomplete']),
  deckId,
  vocabularyRevision: count,
  level: z.enum(['A1', 'A2', 'B1', 'B2', 'C1', 'C2']),
  model: z.string().min(1),
  effort: z.string().min(1),
  words: count,
  studiedWords: count,
  sentencesReady: count,
  sentencesTotal: count,
  audioReady: count,
  audioTotal: count,
  failedBatches: count,
  failedAudio: count,
  message: z.string().nullable(),
});
export type MiniExampleProgress = z.infer<typeof miniExampleProgressSchema>;
