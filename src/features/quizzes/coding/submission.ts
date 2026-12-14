import type { CodingSubmission } from '@/features/questions/types';
import type { Answer } from '../grade';

// Types only: grading and the share site's worker import this without reaching the browser runner.
export function isCodingSubmission(
  value: Answer | undefined
): value is CodingSubmission {
  return (
    !!value &&
    typeof value === 'object' &&
    'source' in value &&
    typeof value.source === 'string'
  );
}
