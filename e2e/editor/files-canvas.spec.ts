import { expect, test } from '@playwright/test';
import { m } from '../i18n';

// Files › Canvas (Epo 2026-12-07, B): the caller's canvases, and the marked
// practice drawings behind the tab's switch.
test('Files › Canvas lists canvases, and its switch shows the drawings', async ({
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

  const shows = page.getByRole('group', { name: m.files_canvas_shows() });
  await expect(
    shows.getByRole('button', { name: m.files_canvas_canvases() })
  ).toHaveAttribute('aria-pressed', 'true');
  const canvas = page.getByRole('link', { name: m.canvas_first_title() });
  await expect(canvas).toBeVisible();

  await shows.getByRole('button', { name: m.files_canvas_drawings() }).click();
  await expect(page.getByText('Genetics check-in')).toBeVisible();
  await expect(canvas).toHaveCount(0);

  await shows.getByRole('button', { name: m.files_canvas_canvases() }).click();
  await canvas.click();
  await expect(page).toHaveURL(/\/canvas\?c=/);
});
