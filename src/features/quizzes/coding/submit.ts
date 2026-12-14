import type {
  CodingPrompt,
  CodingSubmission,
} from '@/features/questions/types';
import type { Answer, Answers } from '../grade';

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

type TestInputs = {
  parts: Record<
    string,
    { language: CodingPrompt['language']; inputs: string[] }
  >;
};

// Fetch inputs only for an explicit check. Edits and draft saves never execute code.
export async function withCodingOutputs(
  answers: Answers,
  load: () => Promise<TestInputs>
): Promise<Answers> {
  const entries = Object.entries(answers).filter(
    (entry): entry is [string, CodingSubmission] =>
      isCodingSubmission(entry[1]) && !!entry[1].source.trim()
  );
  if (!entries.length) return answers;
  const [{ parts }, { runCode }] = await Promise.all([load(), import('./run')]);
  const checked = { ...answers };
  for (const [id, { source }] of entries) {
    const { language, inputs } = parts[id];
    const rows = await runCode(language, source, inputs);
    checked[id] = { outputs: rows.map((row) => row.output), source };
  }
  return checked;
}

// After an assignment's submit locked the code: run each waiting part on its
// hidden inputs. A part whose runner fails is left out and waits for staff.
export async function codingOutputs(
  answers: Answers,
  load: () => Promise<TestInputs>
): Promise<Record<string, (string | null)[]>> {
  const [{ parts }, { runCode }] = await Promise.all([load(), import('./run')]);
  const outputs: Record<string, (string | null)[]> = {};
  for (const [id, { language, inputs }] of Object.entries(parts)) {
    const answer = answers[id];
    if (!isCodingSubmission(answer)) continue;
    try {
      const rows = await runCode(language, answer.source, inputs);
      outputs[id] = rows.map((row) => row.output);
    } catch {
      // No outputs for this part.
    }
  }
  return outputs;
}
