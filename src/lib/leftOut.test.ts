import { expect, it } from 'vitest';
import { m } from '@/i18n';
import { leftOutText } from './leftOut';

const limitBytes = 10 * 1024 * 1024;
const big = { assetId: 'f_1', limitBytes, questionId: 'bq_1' };
const gone = { assetId: 'f_2', questionId: 'bq_1' };

// A copy says which films were over the caller's file limit (Epo 2026-12-23);
// one that is gone goes unsaid, as its question already shows it.
it('counts the films a copy left out as too large', () => {
  expect(leftOutText([])).toBeUndefined();
  expect(leftOutText([gone])).toBeUndefined();
  expect(leftOutText([big, gone, big])).toBe(m.bank_film_left_out({ mb: 10 }));
  expect(leftOutText([big, { ...big, assetId: 'f_3' }])).toBe(
    m.bank_films_left_out({ count: 2, mb: 10 })
  );
});

// Epo 2026-12-23: "question x is removed because it contains a film over the
// size limit".
it('names the questions a copy left out and why', () => {
  const large = { ...big, question: 'Watch the wave' };
  expect(leftOutText([large, large])).toBe(
    'Question "Watch the wave" was left out: it contains a film over your 10 MB file limit.'
  );
  expect(leftOutText([large, { ...gone, question: 'Watch the wave' }])).toBe(
    'Question "Watch the wave" was left out: it contains a film over your 10 MB file limit, and a film or picture that is no longer available.'
  );
  expect(leftOutText([{ ...gone, question: '' }])).toBe(
    m.bank_question_left_out_gone({ names: `"${m.quiz_row_figure()}"` })
  );
  const others = ['b', 'c'].map((id) => ({
    ...large,
    question: id.repeat(80),
    questionId: id,
  }));
  expect(leftOutText([large, ...others, big])).toBe(
    `${m.bank_questions_left_out_large({
      count: 3,
      mb: 10,
      names: `"Watch the wave", "${'b'.repeat(60)}…", …`,
    })} ${m.bank_film_left_out({ mb: 10 })}`
  );
});
