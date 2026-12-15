import type { Completion } from '@codemirror/autocomplete';
import type { Diagnostic } from '@codemirror/lint';
import type { CodingPrompt } from '@/features/questions/types';

export type Query = {
  id: number;
  language: Exclude<CodingPrompt['language'], 'java'>;
  /** A whole program: JavaScript and TypeScript get the Node layer's types. */
  program?: boolean;
  source: string;
  position?: number;
};
export type Analysis = { options?: Completion[]; diagnostics?: Diagnostic[] };

const signatures = {
  javascript: /^function +solve *\( *[\w$]+ *\)/m,
  python: /^def +solve *\( *\w+ *\)/m,
};

// Teach the analyzer the string input of an unannotated solve function.
// The extra text exists only in this copy. Map both directions so inline
// statements and subsequent diagnostics still point at the student's code.
export function analyze(
  { source, position, language }: Query,
  check: (text: string, position?: number) => Analysis
): Analysis {
  if (language === 'typescript') return check(source, position);
  const js = language === 'javascript';
  const match = signatures[language].exec(source);
  if (!match) return check(source, position);
  const insert = js ? '/** @type {string} */' : ': str';
  const at =
    match.index + (js ? match[0].indexOf('(') + 1 : match[0].lastIndexOf(')'));
  const text = source.slice(0, at) + insert + source.slice(at);
  const result = check(
    text,
    position !== undefined && position > at
      ? position + insert.length
      : position
  );
  const original = (offset: number) =>
    offset <= at ? offset : Math.max(at, offset - insert.length);
  for (const diag of result.diagnostics ?? []) {
    diag.from = original(diag.from);
    diag.to = original(diag.to);
  }
  return result;
}
