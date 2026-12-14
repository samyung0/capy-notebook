import { CODING_TEXT_MAX } from '@/features/questions/codingLimits';
import type { RunResult } from './run';
import { printed } from './submission';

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

/** A program's row. An uncaught error or a non-zero exit code fails the test
 * whatever was printed (Epo 2026-12-14). Otherwise the printed text is the
 * output; past the limit it goes as it is compared, without the line ends
 * that never count. */
export function printedRow(stdout: string, failure?: string): RunResult {
  if (failure !== undefined)
    return { detail: failure, error: 'exception', output: null };
  const row = checked(stdout);
  if (row.output !== null) return row;
  const compared = checked(printed(stdout));
  return compared.output === null ? row : compared;
}
