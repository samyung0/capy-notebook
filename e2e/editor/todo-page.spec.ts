import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test('To do groups each class, and a row opens its details', async ({
  page,
}) => {
  await page.goto('/todo');
  await expect(
    page.getByRole('heading', { exact: true, name: m.nav_todo() })
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    page.getByRole('button', { name: /Biology 101/ })
  ).toHaveAttribute('aria-expanded', 'true', { timeout: 30_000 });
  // The mock's past paper waits for approval: its row's details lead there.
  await page
    .getByRole('button', { name: new RegExp(m.dashboard_approve_on()) })
    .first()
    .click();
  await page
    .getByRole('dialog')
    .getByRole('button', { name: m.todo_approve_marks() })
    .click();
  await expect(page).toHaveURL(
    (url) =>
      url.searchParams.has('assignment') &&
      url.searchParams.get('tab') === 'grading',
    { timeout: 30_000 }
  );
});

test('To do selects and clears visible ranges without shifting the table', async ({
  page,
}) => {
  await page.goto('/todo');
  const table = page.getByRole('table');
  const all = table.getByRole('checkbox', { name: m.files_select_all() });
  const checked = table
    .locator('tbody')
    .getByRole('checkbox', { checked: true });
  const box = (name: string | RegExp) => table.getByRole('checkbox', { name });
  await expect(all).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() => document.fonts.ready);
  const top = () => table.evaluate((el) => el.getBoundingClientRect().top);
  const initial = await top();
  await box('Return the lab coats').click();
  await expect(all).toHaveAttribute('aria-checked', 'mixed');
  await expect(
    page.getByRole('button', { name: m.files_clear_selection() })
  ).toBeVisible();
  expect(await top()).toBe(initial);
  await box('Photosynthesis quiz').click({ modifiers: ['Shift'] });
  await expect(checked).toHaveCount(4);
  await box('Enzymes quick check').click({ modifiers: ['Shift'] });
  await expect(checked).toHaveCount(1);
  await expect(box('Return the lab coats')).toBeChecked();
  await all.click();
  await expect(all).toBeChecked();
  await all.click();
  await expect(checked).toHaveCount(0);
  expect(await top()).toBe(initial);

  const physics = table.getByRole('button', { name: /Physics 11/ });
  await physics.click();
  await box('Tidy the shared notes').click();
  await box(/Essay: the long-term/).click({ modifiers: ['Shift'] });
  await physics.click();
  await expect(checked).toHaveCount(2);
  await expect(box(/Essay: the long-term/)).toBeChecked();
});

// Epo 2026-11-10: a row's box selects it, and the selection bar marks it done;
// a quiz is done by handing it in, so marking one by hand asks first.
test('a quiz marked done by hand asks first', async ({ page }) => {
  await page.goto('/todo');
  await page
    .getByRole('checkbox', { name: 'Photosynthesis quiz' })
    .click({ timeout: 30_000 });
  await page.getByRole('button', { name: m.assignment_mark_as_done() }).click();
  const ask = page.getByRole('dialog');
  await expect(ask).toContainText(m.todo_check_quiz_body());
  await ask.getByRole('button', { name: m.assignment_mark_as_done() }).click();
  // Done for them is done: it moves to Done, not handed in.
  await expect(
    page.getByRole('checkbox', { name: 'Photosynthesis quiz' })
  ).toHaveCount(0, { timeout: 30_000 });
  await page.getByRole('tab', { name: m.todo_tab_done() }).click();
  await expect(
    page.getByRole('row', { name: /Photosynthesis quiz/ })
  ).toContainText(m.todo_not_submitted(), { timeout: 30_000 });
});

test("a Dashboard's Recent files opens the item", async ({ page }) => {
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('link', { name: /exchange-plan.docx/ })
    .first()
    .click({ timeout: 30_000 });
  await expect(page).toHaveURL(/\/workspaces\/ws_bio\?.*file=/, {
    timeout: 30_000,
  });
});

test('a new workspace lists first', async ({ page }) => {
  await page.goto('/');
  await page
    .getByRole('button', { exact: true, name: m.action_new_workspace() })
    .click({ timeout: 30_000 });
  await page
    .getByRole('dialog')
    .locator('input')
    .first()
    .fill('Newest workspace');
  await page.keyboard.press('Enter');
  // The first card is the new workspace's. Cards are Explore's collection
  // face (Epo 2026-12-13), which titles them without a heading.
  await expect(
    page.getByRole('main').locator('a[href^="/workspaces/"]').first()
  ).toContainText('Newest workspace', { timeout: 30_000 });
});
