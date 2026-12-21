import { z } from 'zod';
import { QUESTION_TEXT_MAX } from '@/api/limits.generated';
import type { Question, QuestionPart } from '@/features/questions/types';
import { m } from '@/i18n';

// The key holds bounded lists and postfix arithmetic. Neither runtime executes author code.
type Variable = { name: string; values?: number[]; expr?: string[] };
type Spec = {
  prompt: string;
  solution: string;
  variables: Variable[];
  answers: string[][];
  correct: number;
  tolerance: number;
  percent: boolean;
};
export function variable(
  name: string,
  kind: 'range' | 'list' | 'formula',
  value: string,
  end = '',
  step = '1'
) {
  return {
    end,
    expression: kind === 'formula' ? value : '',
    kind,
    name,
    start: kind === 'range' ? value : '',
    step,
    values: kind === 'list' ? value : '',
  };
}
const identifier = /^[a-zA-Z][a-zA-Z0-9_]{0,23}$/;
const decimal = /^-?(?:\d+(?:\.\d+)?|\.\d+)$/;
const functions = ['sqrt', 'round', 'abs'];
const reserved = [...functions, 'neg'];

/** The editor's form. Its field errors cover what is typed in a row (a
 * variable's name, a range's or list's numbers) and the tolerance;
 * `calculate` still judges formulas and the examples they make. */
export const formulaDraft = z
  .object({
    answer: z.string(),
    choices: z.array(z.object({ formula: z.string() })),
    correct: z.number(),
    numeric: z.boolean(),
    percent: z.boolean(),
    prompt: z.string(),
    solution: z.string(),
    tolerance: z.string(),
    variables: z.array(
      z.object({
        end: z.string(),
        expression: z.string(),
        kind: z.enum(['range', 'list', 'formula']),
        name: z.string(),
        start: z.string(),
        step: z.string(),
        values: z.string(),
      })
    ),
  })
  .superRefine(({ numeric, tolerance, variables }, ctx) => {
    const seen = new Set<string>();
    variables.forEach(({ name, kind, start, end, step, values }, i) => {
      const fail = (key: string, message: string) =>
        ctx.addIssue({ code: 'custom', message, path: ['variables', i, key] });
      if (!identifier.test(name)) fail('name', m.calc_name_error());
      else if (reserved.includes(name))
        fail('name', m.calc_name_reserved({ name }));
      else if (seen.has(name)) fail('name', m.calc_name_taken());
      seen.add(name);
      if (kind === 'range') {
        const typed = { end, start, step };
        const bad = (['start', 'end', 'step'] as const).filter(
          (key) => !decimal.test(typed[key])
        );
        for (const key of bad) fail(key, m.calc_number_error());
        if (bad.length) return;
        if (+step <= 0) fail('step', m.calc_step_error());
        else {
          const count = Math.floor((+end - +start) / +step + 1e-9) + 1;
          // The error names From and To, and marks both (Epo 2026-12-21).
          if (count < 1 || count > 256)
            for (const key of ['start', 'end']) fail(key, m.calc_range_error());
        }
      } else if (
        kind === 'list' &&
        !values.split(',').every((x) => decimal.test(x.trim()))
      )
        fail('values', m.calc_list_error());
    });
    if (numeric && !(decimal.test(tolerance) && +tolerance >= 0))
      ctx.addIssue({
        code: 'custom',
        message: m.calc_tolerance_error(),
        path: ['tolerance'],
      });
  });
export type FormulaForm = z.input<typeof formulaDraft>;
/** The starter a new calculated question opens with, in the editor's
 * language (Epo 2026-12-21): its slots pass through the messages as text. */
export const garden = (): FormulaForm => ({
  answer: 'p',
  choices: ['p', 'w*h', 'w+h', '2*w+h'].map((formula) => ({ formula })),
  correct: 0,
  numeric: false,
  percent: false,
  prompt: m.calc_starter_prompt({ h: '{h}', w: '{w}' }),
  solution: m.calc_starter_solution({ h: '{h}', p: '{p}', w: '{w}' }),
  tolerance: '0',
  variables: [
    variable('w', 'range', '6', '12'),
    variable('h', 'range', '3', '5'),
    variable('p', 'formula', '2*(w+h)'),
  ],
});
const trailingZeros = /\.?0+$/;
const slot = /\{([a-zA-Z][a-zA-Z0-9_]{0,23})\}/g;
function requireValid(ok: unknown): asserts ok {
  if (!ok) throw new Error('invalid');
}
function compile(text: string, names: Set<string>) {
  const tokens =
    text.match(/\d+(?:\.\d+)?|\.\d+|[a-zA-Z][a-zA-Z0-9_]*|\S/g) ?? [];
  requireValid(tokens.length <= 100);
  let i = 0;
  const result: string[] = [];
  function expression(min: number) {
    const token = tokens[i++];
    requireValid(token);
    if (token === '-') {
      expression(3);
      result.push('neg');
    } else if (token === '(' || functions.includes(token)) {
      if (token !== '(') requireValid(tokens[i++] === '(');
      expression(0);
      requireValid(tokens[i++] === ')');
      if (token !== '(') result.push(token);
    } else {
      requireValid(decimal.test(token) || names.has(token));
      result.push(token);
    }
    while (i < tokens.length) {
      const op = tokens[i];
      const level =
        op === '+' || op === '-'
          ? 1
          : op === '*' || op === '/'
            ? 2
            : op === '^'
              ? 3
              : 0;
      if (!level || level < min) break;
      i++;
      expression(level + (op === '^' ? 0 : 1));
      result.push(op);
    }
  }
  expression(0);
  requireValid(i === tokens.length);
  return result;
}
// Reconstruct an editable expression, preserving grouping and right-associative powers.
function source(tokens: string[]) {
  const stack: { text: string; level: number }[] = [];
  function take(level: number) {
    const item = stack.pop();
    requireValid(item);
    return item.level < level ? '(' + item.text + ')' : item.text;
  }
  for (const t of tokens) {
    if (functions.includes(t))
      stack.push({ level: 5, text: t + '(' + take(0) + ')' });
    else if (t === 'neg') stack.push({ level: 3, text: '-' + take(3) });
    else if ('+-*/^'.includes(t)) {
      const level = t === '^' ? 4 : t === '/' || t === '*' ? 2 : 1;
      const b = take(level + (t === '^' ? 0 : 1));
      stack.push({ level, text: take(level + (t === '^' ? 1 : 0)) + t + b });
    } else stack.push({ level: 5, text: t });
  }
  return take(0);
}

function variableForm({ name, values, expr }: Variable) {
  if (!values) return variable(name, 'formula', source(expr ?? []));
  const step = Number((values[1] - values[0]).toFixed(9));
  if (
    values.length >= 3 &&
    step > 0 &&
    values.every((v, i) => v === Number((values[0] + i * step).toFixed(9)))
  )
    return variable(
      name,
      'range',
      String(values[0]),
      String(values.at(-1)),
      String(step)
    );
  return variable(name, 'list', values.join(', '));
}

export function readForm(raw: string): FormulaForm {
  const spec: Spec = JSON.parse(raw);
  const choices = spec.answers.map((tokens) => ({ formula: source(tokens) }));
  const correct = spec.correct ?? 0;
  const numeric = choices.length === 1;
  return {
    answer: choices[correct].formula,
    choices: numeric ? [...choices, { formula: '' }] : choices,
    correct,
    numeric,
    percent: spec.percent,
    prompt: spec.prompt,
    solution: spec.solution,
    tolerance: String(spec.tolerance),
    variables: spec.variables.map(variableForm),
  };
}
function parse(form: FormulaForm): Spec {
  const names = new Set<string>();
  const variables = form.variables.map(
    ({ name, kind, start, end, step, expression, values }): Variable => {
      requireValid(
        identifier.test(name) && !names.has(name) && !reserved.includes(name)
      );
      const v: Variable = { name };
      if (kind === 'range') {
        requireValid(
          [start, end, step].every((x) => decimal.test(x)) && +step > 0
        );
        const count = Math.floor((+end - +start) / +step + 1e-9) + 1;
        requireValid(count >= 1 && count <= 256);
        v.values = Array.from({ length: count }, (_, i) =>
          Number((+start + i * +step).toFixed(9))
        );
      } else if (kind === 'list') {
        const list = values.split(',').map((x) => x.trim());
        requireValid(list.every((x) => decimal.test(x)));
        v.values = list.map(Number);
      } else v.expr = compile(expression, names);
      names.add(name);
      return v;
    }
  );
  const answers = form.numeric
    ? [compile(form.answer, names)]
    : form.choices.map((c) => compile(c.formula, names));
  const correct = form.numeric ? 0 : form.correct;
  requireValid(correct >= 0 && correct < answers.length);
  const tolerance = form.numeric ? Number(form.tolerance) : 0;
  requireValid(
    form.prompt.trim() &&
      variables.length <= 12 &&
      answers.length <= 6 &&
      (form.numeric || answers.length >= 2) &&
      Number.isFinite(tolerance) &&
      tolerance >= 0 &&
      tolerance <= 1e12 &&
      (!form.numeric || decimal.test(form.tolerance))
  );
  return {
    answers,
    correct,
    percent: form.numeric && form.percent,
    prompt: form.prompt,
    solution: form.solution,
    tolerance,
    variables,
  };
}
function evaluate(tokens: string[], env: Map<string, number>) {
  const stack: number[] = [];
  for (const token of tokens) {
    const x = () => stack.pop() ?? Number.NaN;
    if (decimal.test(token)) stack.push(Number(token));
    else if (env.has(token)) stack.push(env.get(token) ?? Number.NaN);
    else if (token === 'neg') stack.push(-x());
    else if (token === 'abs') stack.push(Math.abs(x()));
    else if (token === 'sqrt') stack.push(Math.sqrt(x()));
    else if (token === 'round') {
      const a = x();
      stack.push(Math.sign(a) * Math.round(Math.abs(a)));
    } else {
      const b = x(),
        a = x();
      stack.push(
        token === '+'
          ? a + b
          : token === '-'
            ? a - b
            : token === '*'
              ? a * b
              : token === '/'
                ? a / b
                : token === '^'
                  ? a ** b
                  : Number.NaN
      );
    }
    if (!Number.isFinite(stack.at(-1))) return Number.NaN;
  }
  return stack.length === 1 ? stack[0] : Number.NaN;
}
function pool(spec: Spec) {
  let total = 1;
  for (const { values } of spec.variables)
    if (values) {
      requireValid(
        values.length &&
          new Set(values).size === values.length &&
          values.every((x) => Math.abs(x) <= 1e9)
      );
      total *= values.length;
    }
  requireValid(total >= 2 && total <= 256);
  const rows: Row[] = [];
  const prompts = new Set<string>();
  for (let index = 0; index < total; index++) {
    let n = index;
    const env = new Map<string, number>();
    for (const { name, values, expr } of spec.variables) {
      const value = values
        ? values[n % values.length]
        : evaluate(expr ?? [], env);
      if (values) n = Math.floor(n / values.length);
      env.set(name, value);
    }
    const format = (x: number) =>
      Number(x.toFixed(9)) === 0
        ? '0'
        : x.toFixed(9).replace(trailingZeros, '');
    const fill = (s: string) =>
      s.replace(slot, (match, name) =>
        env.has(name) ? format(env.get(name) ?? Number.NaN) : match
      );
    const answers = spec.answers.map((tokens) => evaluate(tokens, env));
    if (![...env.values(), ...answers].every((x) => Math.abs(x) <= 1e12))
      continue;
    const options = answers.map(format);
    if (new Set(options).size !== options.length) continue;
    const prompt = fill(spec.prompt),
      solution = fill(spec.solution);
    requireValid(
      prompt.length <= QUESTION_TEXT_MAX &&
        solution.length <= QUESTION_TEXT_MAX &&
        !prompts.has(prompt)
    );
    prompts.add(prompt);
    const correct = spec.correct;
    const answer: QuestionPart['answer'] =
      options.length === 1
        ? {
            accepted: options,
            tolerance: spec.percent
              ? (Math.abs(Number(options[0])) * spec.tolerance) / 100
              : spec.tolerance,
            type: 'short',
          }
        : { correct: [correct], options, shuffle: true, type: 'mcq' };
    rows.push({ answer, prompt, solution });
  }
  return { rows, total };
}
type Row = {
  answer: QuestionPart['answer'];
  prompt: string;
  solution: string;
};
function materialize(
  question: Question,
  row: Row,
  calculation?: string
): Question {
  const part = question.parts[0];
  return {
    ...question,
    parts: [
      {
        answer:
          calculation && row.answer.type === 'short'
            ? { accepted: row.answer.accepted, type: 'short' }
            : row.answer,
        blocks: [{ text: row.prompt, type: 'text' }],
        id: part.id,
        marks: part.marks,
        solution: row.solution.trim()
          ? [{ text: row.solution, type: 'text' }]
          : [],
        ...(calculation ? { calculation } : {}),
      },
    ],
  };
}
export function calculate(form: FormulaForm) {
  const spec = parse(form);
  const raw = JSON.stringify(spec);
  requireValid(new TextEncoder().encode(raw).length <= 4096);
  const { total, rows } = pool(spec);
  requireValid(rows.length >= 2);
  return { apply: (q: Question) => materialize(q, rows[0], raw), rows, total };
}
export function mockVariant(q: Question, version: number) {
  const raw = q.parts[0]?.calculation;
  if (!raw) return q;
  const { rows } = pool(JSON.parse(raw));
  return materialize(q, rows[version % rows.length]);
}
const firstExamples = new WeakMap<Question, Question | null>();
/** A stored calculated question as learners first meet it: the part is the
 * template's first example, as Go's reads compute it (Epo 2026-12-21). The
 * bank's cards, rows and viewers' dialog draw it; the editor keeps the
 * template. Null when this cannot compute the template: the bank shows the
 * calculated form's error then, never the stored example (Epo 2026-12-21,
 * "Show the error"). */
export function firstExample(question: Question): Question | null {
  if (!question.parts[0]?.calculation) return question;
  if (!firstExamples.has(question)) {
    let shown: Question | null;
    try {
      shown = mockVariant(question, 0);
    } catch {
      shown = null;
    }
    firstExamples.set(question, shown);
  }
  return firstExamples.get(question) ?? null;
}
