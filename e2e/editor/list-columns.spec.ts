import { expect, test } from '@playwright/test';
import { m } from '../i18n';

for (const path of ['/files', '/question-banks']) {
  test(`${path} list resizes Name and keeps the other widths`, async ({
    page,
  }) => {
    await page.goto(path);
    if (path === '/files') {
      await page.getByRole('button', { name: m.list_view_list() }).click();
    }
    const table = page.getByRole('table');
    const row = table.locator('tbody tr').first();
    await expect(row).toBeVisible();
    await expect(row).toHaveCSS('height', '36px');
    await page.evaluate(() => document.fonts.ready);
    const widths = () =>
      table
        .locator('th')
        .evaluateAll((cells) =>
          cells.map((cell) => cell.getBoundingClientRect().width)
        );
    const initial = await widths();
    const handle = table.getByRole('button', {
      name: m.table_resize_column({ column: m.list_col_name() }),
    });
    await handle.press('ArrowRight');
    await expect
      .poll(widths)
      .toEqual(initial.map((w, i) => expect.closeTo(i === 0 ? w + 12 : w, 0)));
    await expect(table.locator('..')).toHaveAttribute('data-overflow-end', '');
    await handle.press('Enter');
    await expect.poll(widths).toEqual(initial);
    await page.setViewportSize({ height: 740, width: 360 });
    await expect(page.locator('[data-item]').first()).toBeVisible();
    await expect(table).toHaveCount(0);
  });
}
