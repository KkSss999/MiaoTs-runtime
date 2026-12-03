import { z } from 'zod';
import manifest from '../../fixtures/jev-study/manifest.json';
import analysis from '../../fixtures/jev-study/validated-analysis.json';
import usage from '../../fixtures/jev-study/usage-ledger.json';
import { buildJevStudyResult } from './jev-study-result';

/** The model selects a host-owned study; it cannot supply files, figures, or a result document. */
export const PresentResultRequestSchema = z
  .object({
    builder: z.literal('jev-study'),
    input: z.object({ studyId: z.literal('synthetic-study') }).strict(),
  })
  .strict();
export type PresentResultRequest = z.infer<typeof PresentResultRequestSchema>;

export function buildPresentResult(request: unknown) {
  const input = PresentResultRequestSchema.parse(request);
  if (input.input.studyId !== manifest.studyId) throw new Error('INLINE_RESULT_STUDY_NOT_FOUND');
  // Bundled, privacy-reduced records are serialized deterministically and archived as sources.
  const json = (value: unknown) => JSON.stringify(value, null, 2) + '\n';
  return buildJevStudyResult({
    manifest: json(manifest),
    analysis: json(analysis),
    usage: json(usage),
  });
}
