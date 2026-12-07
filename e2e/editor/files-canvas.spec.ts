import { expect, test } from '@playwright/test';
import { m } from '../i18n';

// Files › Canvas (Epo 2026-12-07): the caller's canvases and their marked
// practice drawings in one list, the Filter's Kind picking either.
test('Files › Canvas lists canvases with the drawings, and Kind picks one', async ({
  page,
}) => {
  // The account Canvas page makes a first canvas for a person with none; the
  // mock keeps it only in this page, so Files opens from the sidebar.
  await page.goto('/canvas');
  await expect(page).toHaveURL(/[?&]c=/, { timeout: 60_000 });
  await page
    .getByRole('navigation', { name: m.a11y_main_navigation() })
    .getByRole('link', { name: m.nav_files() })
    .click();
  await page.getByRole('tab', { name: m.files_tab_canvas() }).click();

  const canvas = page.getByRole('link', { name: m.canvas_first_title() });
  const drawing = page.getByText('Genetics check-in');
  await expect(canvas).toBeVisible();
  await expect(drawing).toBeVisible();
  // A drawing names its question beside its quiz.
  await expect(page.getByText(/Q11 · /)).toBeVisible();

  await page.getByRole('button', { name: m.workspaces_filter() }).click();
  await page.getByRole('button', { name: m.files_canvas_canvases() }).click();
  await expect(page).toHaveURL(/kind=canvas/);
  await expect(drawing).toHaveCount(0);
  await page.keyboard.press('Escape');
  await canvas.click();
  await expect(page).toHaveURL(/\/canvas\?c=/);
});
