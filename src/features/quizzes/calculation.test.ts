import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import * as Y from 'yjs';
import { blankQuestion } from '@/features/questions/types';
import { validateQuestion } from '@/features/questions/validation';
import { m } from '@/i18n';
import {
  calculate,
  formulaDraft,
  garden,
  mockVariant,
  readForm,
  variable,
} from './calculation';
import { readLearnerQuestions, readQuestions, seedQuiz } from './liveQuiz';

it('skips the ambiguous 6 by 3 garden and keeps one version throughout a try', () => {
  const { rows, total, apply } = calculate(garden());
  expect(total).toBe(21);
  expect(rows).toHaveLength(20);
  const q = apply(blankQuestion());
  const example = mockVariant(q, 3);
  expect(example.parts[0]).toMatchObject({
    answer: { correct: [0], options: ['26', '30', '13', '23'], type: 'mcq' },
    solution: [{ text: 'Add the four sides. $2(10+3)=26$ m.' }],
  });
  expect(mockVariant(q, 23)).toEqual(example);
  expect(mockVariant(q, 4)).not.toEqual(example);
});
it('keeps calculations in the editor key and round trips the generated question', () => {
  const content = new Y.Doc(),
    keys = new Y.Doc();
  const q = calculate(garden()).apply(blankQuestion());
  seedQuiz(content, keys, [q]);
  const [saved] = readQuestions(content, keys);
  expect(validateQuestion(saved)).toEqual(q);
  const raw = saved.parts[0].calculation;
  expect(raw).toBeTruthy();
  expect(calculate(readForm(raw ?? '')).apply(q)).toEqual(q);
  expect(JSON.stringify(readLearnerQuestions(content))).not.toContain(
    'calculation'
  );
});
it('calculates roots, powers, decimals, lists, percentage tolerance and rounded explanations', () => {
  const form = {
    ...garden(),
    answer: 'z',
    numeric: true,
    percent: true,
    prompt: 'Triangle {x} by {y}',
    solution: '{x} and {y} yield {z}',
    tolerance: '2',
    variables: [
      variable('x', 'range', '3', '4', '0.5'),
      variable('y', 'list', '4, 6'),
      variable('z', 'formula', 'sqrt(x^2+y^2)'),
    ],
  };
  const { rows, apply } = calculate(form);
  expect(rows).toHaveLength(6);
  expect(rows[0].answer).toEqual({
    accepted: ['5'],
    tolerance: 0.1,
    type: 'short',
  });
  const q = apply(blankQuestion());
  expect(calculate(readForm(q.parts[0].calculation ?? '')).apply(q)).toEqual(q);
  const { rows: rounded } = calculate({ ...form, answer: 'round(-abs(z))' });
  expect(rounded[0].answer).toMatchObject({ accepted: ['-5'] });
});
it('refuses excessive, invalid or indistinguishable pools', () => {
  for (const answer of ['window.alert(1)', 'x/0', 'unknown', 'w*h', 'w+'])
    expect(() =>
      calculate({
        ...garden(),
        choices: [{ formula: answer }, ...garden().choices.slice(1)],
      })
    ).toThrow();
  expect(() =>
    calculate({
      ...garden(),
      variables: [
        variable('w', 'range', '1', '1000'),
        ...garden().variables.slice(1),
      ],
    })
  ).toThrow();
  expect(() => calculate({ ...garden(), prompt: 'Only {w}' })).toThrow();
});
// Go and the editor pick and print the same examples (Epo 2026-12-21): the
// fixture is read by server/internal/questions/calculation_test.go too.
it('picks and prints the shared examples as Go does', () => {
  const { templates } = JSON.parse(
    readFileSync(
      new URL(
        '../../../server/internal/questions/testdata/calculations/examples.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as {
    templates: {
      calculation: string;
      examples: {
        prompt: string;
        solution: string;
        options: string[];
        tolerance?: number;
      }[];
    }[];
  };
  for (const { calculation, examples } of templates) {
    const question = blankQuestion();
    const q = {
      ...question,
      parts: [{ ...question.parts[0], calculation }],
    };
    examples.forEach((want, i) => {
      const part = mockVariant(q, i).parts[0];
      const answer = part.answer;
      expect({
        options:
          answer.type === 'mcq'
            ? answer.options
            : answer.type === 'short'
              ? answer.accepted
              : [],
        prompt: part.blocks[0]?.type === 'text' ? part.blocks[0].text : '',
        solution:
          part.solution[0]?.type === 'text' ? part.solution[0].text : '',
        ...(answer.type === 'short' && answer.tolerance !== undefined
          ? { tolerance: answer.tolerance }
          : {}),
      }).toEqual(want);
    });
    expect(mockVariant(q, examples.length)).toEqual(mockVariant(q, 0));
  }
});

it('marks the typed field that is wrong', () => {
  const { error } = formulaDraft.safeParse({
    ...garden(),
    numeric: true,
    tolerance: '-1',
    variables: [
      variable('w', 'range', '6', '2'),
      variable('w', 'list', '1, x'),
      variable('sqrt', 'range', '1', '3', '0'),
      variable('2h', 'formula', 'w'),
    ],
  });
  expect(
    error?.issues.map(({ message, path }) => [path.join('.'), message])
  ).toEqual([
    ['variables.0.start', m.calc_range_error()],
    ['variables.0.end', m.calc_range_error()],
    ['variables.1.name', m.calc_name_taken()],
    ['variables.1.values', m.calc_list_error()],
    ['variables.2.name', m.calc_name_reserved({ name: 'sqrt' })],
    ['variables.2.step', m.calc_step_error()],
    ['variables.3.name', m.calc_name_error()],
    ['tolerance', m.calc_tolerance_error()],
  ]);
  expect(formulaDraft.safeParse(garden()).success).toBe(true);
});
