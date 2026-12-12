import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test('Flat and Capy share Files text, Edit details controls and live corner changes', async ({
  page,
}) => {
  await page.setViewportSize({ height: 820, width: 1380 });
  await page.goto('/artifacts/2026-12-12-flat-preview/index.html');
  const app = page.frameLocator('#app');
  const dialog = app.getByRole('dialog');
  const banner = dialog.getByRole('button', { name: m.item_banner_choose() });
  const save = dialog.getByRole('button', {
    exact: true,
    name: m.action_save(),
  });

  async function check(style: 'capy' | 'flat') {
    await expect(app.locator('html')).toHaveAttribute('data-style', style);
    const files = app.locator('[data-workspace-left-panel]');
    await expect(files).toBeVisible({ timeout: 30_000 });
    const fileSize = await files.evaluate(
      (el) => getComputedStyle(el).fontSize
    );
    // The editable note replaces its initial painted preview.
    await expect(app.locator('[contenteditable="true"]').first()).toContainText(
      'Self-check',
      { timeout: 30_000 }
    );
    await app
      .getByRole('button', { name: m.item_details_edit() })
      .first()
      .click();
    await expect(banner).toHaveCSS('border-radius', '8px');
    await expect(save).toHaveCSS('border-radius', '10px');
    const accent = await save.evaluate(
      (el) => getComputedStyle(el).backgroundColor
    );
    const title = await dialog
      .getByRole('heading')
      .first()
      .evaluate((el) => {
        const css = getComputedStyle(el);
        return [css.fontSize, css.fontWeight];
      });
    await page.getByRole('button', { name: 'Pill' }).click();
    await expect(banner).toHaveCSS('border-radius', '12px');
    await expect(save).toHaveCSS('border-radius', '14px');
    await page.getByRole('button', { name: 'Normal' }).click();
    await expect(banner).toHaveCSS('border-radius', '8px');
    return { accent, fileSize, title };
  }
  const flat = await check('flat');
  await page.getByLabel('Style').selectOption('capy');
  expect(await check('capy')).toEqual(flat);
});
