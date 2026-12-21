import { expect, test } from '@playwright/test';
import { openQuestionCard } from '../helpers/quizEditor';
import { m } from '../i18n';

test('a teacher edits a choice with the variable picker and changes the key', async ({
  page,
}) => {
  const card = await openQuestionCard(page, '/materials/qz_calculated');
  await expect(
    card.getByText(m.calc_count({ count: 20, skipped: 1 }))
  ).toBeVisible();
  const option = card.getByLabel(m.calc_input({ letter: 'B' }));
  await option.fill('w+');
  await card.getByRole('button', { name: m.calc_insert() }).nth(2).click();
  await page.getByRole('button', { exact: true, name: 'p' }).click();
  await expect(option).toHaveValue('w+p');
  await card.getByText('B', { exact: true }).first().click();
  await expect(
    card.getByRole('listitem').filter({ hasText: 'B.' })
  ).toContainText('24');
  await page.locator('[data-question-row]').nth(1).click();
  await page.locator('[data-question-row]').first().click();
  await expect(card.getByLabel(m.calc_correct({ letter: 'B' }))).toBeChecked();
  await expect(card.getByLabel(m.calc_input({ letter: 'B' }))).toHaveValue(
    'w+p'
  );
});

test('calculated practice keeps a variant until a new run', async ({
  page,
}) => {
  await page.goto('/quizzes/qz_calculated/attempt');
  const button = (name: string) =>
    page.getByRole('button', { exact: true, name });
  await expect(page.locator('[data-question-id]').first()).toContainText(
    '10 m by 3 m',
    { timeout: 30_000 }
  );
  await button(m.quiz_show_answer()).click();
  await expect(
    page.getByRole('region', { name: m.question_ui_correct_answer() })
  ).toContainText('26');
  await page.reload();
  await expect(page.locator('[data-question-id]').first()).toContainText(
    '10 m by 3 m'
  );
  await page.getByText('26', { exact: true }).first().click();
  await button(m.question_ui_check()).click();
  await button(m.action_next()).click();
  await page.locator('input:visible').first().fill('5.04');
  await button(m.question_ui_check()).click();
  await expect(
    page.getByText(
      m.quiz_study_progress({ awarded: 2, checked: 2, marks: 2, total: 2 })
    )
  ).toBeVisible();
  await button(m.quiz_redo()).click();
  await expect(page.locator('[data-question-id]').first()).toContainText(
    '11 m by 3 m'
  );
});
