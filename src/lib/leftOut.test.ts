import { expect, it } from 'vitest';
import { m } from '@/i18n';
import { leftOutText, questionsLeftOut } from './leftOut';

const limitBytes = 10 * 1024 * 1024;
const big = {
  assetId: 'f_1',
  limitBytes,
  name: 'Wave.cmv',
  questionId: 'bq_1',
};
const gone = { assetId: 'f_2', questionId: 'bq_1' };

// A copy names what was over the caller's file limit (Epo 2026-12-23, "leaves
// it out and names it"); one gone from a question it copied goes unsaid, as the
// question already shows it, and one gone from a paste is said.
it('names the files a copy left out as too large', () => {
  expect(leftOutText([])).toBeUndefined();
  expect(leftOutText([gone])).toBeUndefined();
  expect(leftOutText([big, gone, big])).toBe(
    'Wave.cmv was left out. It is over your 10 MB file limit.'
  );
  const map = {
    ...big,
    assetId: 'asset_1',
    limitBytes: 2 * 1024 * 1024,
    name: 'map.png',
  };
  expect(
    leftOutText([big, { ...big, assetId: 'f_3', name: 'Tide.cmv' }, map])
  ).toBe(
    `${m.copy_files_left_out({ mb: 10, names: 'Wave.cmv and Tide.cmv' })} ${m.copy_file_left_out({ mb: 2, names: 'map.png' })}`
  );
  expect(leftOutText([{ ...gone, questionId: '' }])).toBe(
    m.paste_gone_left_out()
  );
});

// Epo 2026-12-23: "simply say question x, y, z cannot be copied (some
// questions may not have text at all)".
it('names the questions a copy left out by number, and why', () => {
  const large = { ...big, number: 4 };
  expect(leftOutText([large, large])).toBe(
    'Question 4 was left out. Question 4 contains a film over your 10 MB file limit.'
  );
  const other = { ...gone, number: 2, questionId: 'bq_2' };
  expect(leftOutText([large, other, big])).toBe(
    `Questions 2 and 4 were left out. ${m.bank_question_film_large({
      mb: 10,
      numbers: '4',
    })} ${m.bank_question_film_gone({ numbers: '2' })} ${m.copy_file_left_out({ mb: 10, names: 'Wave.cmv' })}`
  );
  expect(questionsLeftOut([large, { ...gone, number: 4 }])).toEqual({
    count: 1,
    numbers: '4',
    reasons: [m.bank_question_film_both({ mb: 10, numbers: '4' })],
  });
  expect(
    questionsLeftOut([
      { ...large, assetId: 'asset_1' },
      { ...gone, number: 4 },
    ])?.reasons
  ).toEqual([
    m.bank_question_file_large({ mb: 10, numbers: '4' }),
    m.bank_question_film_gone({ numbers: '4' }),
  ]);
  const many = Array.from({ length: 13 }, (_, i) => ({
    ...gone,
    number: 13 - i,
  }));
  expect(questionsLeftOut(many)?.numbers).toBe(
    '1, 2, 3, 4, 5, 6, 7, 8, 9, 10, and 3 more'
  );
  expect(questionsLeftOut([big, gone])).toBeNull();
});
