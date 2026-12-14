import type { CodingSubmission } from '@/features/questions/types';
import type { Answer } from '../grade';

// No runner here: grading and the share site's worker import this without reaching the browser runner.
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

/** A program's output as it is compared (Epo 2026-12-14): spaces, tabs and
 * carriage returns ending a line, and line breaks ending the output, do not
 * count. The server's `printed` (questions/coding.go) is the same. */
export function printed(text: string) {
  const lines = text.split('\n').map((line) => {
    let end = line.length;
    while (end > 0 && ' \t\r'.includes(line[end - 1])) end--;
    return line.slice(0, end);
  });
  while (lines.length && !lines.at(-1)) lines.pop();
  return lines.join('\n');
}

/** Whether a test's output is right: a function's return value exactly, a
 * program's as printed. A failed run (null) never is. */
export function codingPassed(
  program: boolean | undefined,
  output: string | null | undefined,
  expected: string
) {
  if (typeof output !== 'string') return false;
  return program ? printed(output) === printed(expected) : output === expected;
}
