import { expect, it } from 'vitest';
import { exampleQuestion } from '@/features/questions/questionFixtures';
import type { CodingPrompt } from '@/features/questions/types';
import {
  codingInputs,
  gradeClosedPart,
  gradeQuestions,
  learnerView,
} from './answerKeys';

it('separates the coding prompt, ordered submission inputs and graded review', () => {
  const prompt: CodingPrompt = {
    language: 'javascript',
    samples: [{ expected: 'A', input: 'a' }],
    starter: '',
    type: 'coding',
  };
  const question = exampleQuestion('uppercase', {
    ...prompt,
    hidden: [
      { expected: 'HELLO', input: 'hello' },
      { expected: '', input: '' },
    ],
  });
  const [{ id }] = question.parts;
  expect(learnerView(question).parts[0].answer).toEqual(prompt);
  expect(codingInputs([question])).toEqual({
    parts: { [id]: { inputs: ['hello', ''], language: 'javascript' } },
  });
  const { questions, awarded } = gradeQuestions([question], {
    [id]: {
      outputs: ['HELLO', null],
      source: 'function solve(s) { return s.toUpperCase() }',
    },
  });
  expect(awarded).toBe(0.5);
  const [part] = questions[0].parts;
  expect(part.answer).toEqual(prompt);
  expect(part.itemResults).toEqual([true, false]);
  expect(question.parts[0].answer).toHaveProperty('hidden');
});

it('keeps saved assignment code without a run for staff grading', () => {
  const [part] = exampleQuestion('echo', {
    hidden: [{ expected: 'B', input: 'B' }],
    language: 'python',
    samples: [{ expected: 'A', input: 'A' }],
    starter: '',
    type: 'coding',
  }).parts;
  const result = gradeClosedPart(
    part,
    { source: 'def solve(s): return s' },
    'assignment'
  );
  expect(result).toEqual({ ...part, awarded: 0, pending: true });
});
