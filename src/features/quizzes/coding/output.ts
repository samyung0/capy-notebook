import { CODING_TEXT_MAX } from '@/features/questions/codingLimits';
import type { RunResult } from './run';

// The display is for samples only. An invalid return must still submit
// null, even when its printed form matches the expected string.
export const PREVIEW_LIMIT = 4096;
export function checked(output: unknown, preview?: unknown): RunResult {
  if (
    typeof output === 'string' &&
    output.length <= 2 * CODING_TEXT_MAX &&
    Array.from(output).length <= CODING_TEXT_MAX &&
    !output.includes('\0')
  )
    return { output };
  const text =
    typeof output === 'string'
      ? JSON.stringify(output.slice(0, 2 * PREVIEW_LIMIT + 1))
      : preview;
  const chars =
    typeof text === 'string'
      ? Array.from(text.slice(0, 2 * PREVIEW_LIMIT + 1))
      : [];
  const detail =
    chars.length > PREVIEW_LIMIT
      ? chars.slice(0, PREVIEW_LIMIT).join('') + '…'
      : chars.join('');
  return { detail, error: 'invalid', output: null };
}
