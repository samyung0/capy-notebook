import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test('a book opens its day, a class filters the shelf and History opens for that class', async ({
  page,
}) => {
  await page.goto('/learning');
  const shelf = page.getByRole('region', { name: m.learning_activity() });
  const physics = shelf.getByRole('button', { name: /Physics 11/ });
  await physics.click({ timeout: 60_000 });
  await expect(physics).toHaveAttribute('aria-pressed', 'true');
  await expect(shelf).toContainText(m.learning_week_many({ count: 4 }));
  await shelf
    .getByRole('button', {
      name: new RegExp(m.learning_week_many({ count: 2 })),
    })
    .click();
  await expect(page.getByText(`${m.history_revision()} × 2`)).toBeVisible();
  await page
    .getByRole('link', { name: /Physics 11/ })
    .first()
    .click();
  await expect(page).toHaveURL(/workspace=ws_phys/);
  await expect(
    page.getByText('Momentum', { exact: true }).first()
  ).toBeVisible();
});

test('suggested topics have questions and browser Back returns to Study', async ({
  page,
}) => {
  await page.goto('/learning');
  const shelf = page.getByRole('region', { name: m.learning_activity() });
  await expect(shelf).toBeVisible({ timeout: 60_000 });
  for (const [topic, count] of [
    ['Preterite and imperfect', 3],
    ['Techniques of integration', 10],
    ['Reaction mechanisms', 3],
  ] as const) {
    await page.getByText(topic, { exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: m.practice_session_title({ topic }),
    });
    await expect(
      dialog.getByRole('button', { exact: true, name: m.review_start() })
    ).toBeEnabled();
    await expect(dialog.getByRole('listitem')).toHaveCount(count);
    await page.goBack();
    await expect(shelf).toBeVisible();
    await expect(page).toHaveURL(/\/learning$/);
  }
});

test('workspace Study opens suggested practice and topic details separately', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_chem/study/practice');
  const topic = 'Reaction mechanisms';
  const suggestion = page
    .getByRole('button')
    .filter({ has: page.getByText(m.practice_practise(), { exact: true }) })
    .filter({ hasText: topic });
  await suggestion.click({ timeout: 60_000 });
  const dialog = page.getByRole('dialog', {
    name: m.practice_session_title({ topic }),
  });
  await expect(
    dialog.getByRole('button', { exact: true, name: m.review_start() })
  ).toBeEnabled();
  await page.goBack();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: /^Reaction mechanisms/ }).click();
  await expect(page).toHaveURL(/topic=tp_demo_mechanisms/);
  await expect(
    page
      .getByText('A nucleophile donates an electron pair.', { exact: true })
      .first()
  ).toBeVisible();
});

test('Start practice uses existing questions for the whole workspace or a topic', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_chem/study/practice');
  const start = page.getByRole('button', { name: m.practice_start() });
  await start.click({ timeout: 60_000 });
  await page
    .getByRole('menuitem', { name: m.practice_whole_workspace() })
    .click();
  const dialog = page.getByRole('dialog', {
    name: m.dashboard_workspace_review(),
  });
  await expect(dialog.getByRole('listitem')).toHaveCount(3);
  await page.goBack();
  await start.click();
  const topic = 'Reaction mechanisms';
  await page.getByRole('menuitem', { name: topic }).click();
  const session = page.getByRole('dialog', {
    name: m.practice_session_title({ topic }),
  });
  await session
    .getByRole('button', { exact: true, name: m.review_start() })
    .click();
  await expect(page.getByText(m.practice_end(), { exact: true })).toBeVisible();
});

test('Analysis filters missed questions and opens the question for practice', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_calc/study/summary');
  await page
    .getByRole('tab', { name: m.study_analysis() })
    .click({ timeout: 60_000 });
  await expect(page).toHaveURL(/study\/analysis$/);
  const integration = page.getByRole('button', {
    name: /^Techniques of integration/,
  });
  await integration.click();
  await expect(integration).toHaveAttribute('aria-pressed', 'true');
  await page
    .getByRole('checkbox', { name: new RegExp(m.analysis_repeated()) })
    .click();
  await expect(
    page.getByText(m.practice_questions({ count: 3 }), { exact: true })
  ).toBeVisible();
  await page.getByRole('button', { name: /The integral of a sum/ }).click();
  await expect(
    page.getByRole('dialog', { name: new RegExp(m.member_frequently_wrong()) })
  ).toBeVisible();
});
