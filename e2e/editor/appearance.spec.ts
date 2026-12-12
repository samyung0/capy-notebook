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

test('the note outline keeps its width on press and jumps to the heading', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio?material=mat_note_1');
  const editor = page.locator('[contenteditable="true"]').first();
  const entry = editor
    .getByRole('navigation', { name: m.toc_title() })
    .getByRole('button', { name: 'Self-check' });
  await expect(entry).toBeVisible({ timeout: 30_000 });
  await expect(entry).toHaveCSS('font-weight', '400');
  await expect(
    editor.locator('strong').filter({ hasText: /^cell$/ })
  ).toHaveCSS('font-weight', '600');
  await entry.hover();
  await page.mouse.down();
  await expect(entry).toHaveCSS('scale', '1');
  await page.mouse.up();
  await expect(
    editor.getByRole('heading', { name: 'Self-check' })
  ).toBeInViewport();
});

test('Flat Members keeps the sharing rows close to the heading and each other', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('capy.style', 'flat'));
  await page.goto('/workspaces/ws_bio/members');
  const sharing = page.getByRole('region', { name: m.workspace_sharing() });
  const visibility = sharing.getByText(m.share_visibility(), { exact: true });
  const access = sharing.getByText(m.share_anyone_with_access(), {
    exact: true,
  });
  await expect(access).toBeVisible();
  const titleEnd = await page
    .getByRole('heading', { level: 1 })
    .evaluate((el) => el.getBoundingClientRect().bottom);
  const hintEnd = await sharing
    .getByText(m.share_link_hint())
    .evaluate((el) => el.getBoundingClientRect().bottom);
  expect(
    (await visibility.evaluate((el) => el.getBoundingClientRect().top)) -
      titleEnd
  ).toBeCloseTo(20, 0);
  expect(
    (await access.evaluate((el) => el.getBoundingClientRect().top)) - hintEnd
  ).toBeCloseTo(16, 0);
});

test('a select keeps focus after mouse selection and shows its ring on keyboard return', async ({
  page,
}) => {
  await page.addInitScript(() => localStorage.setItem('capy.style', 'flat'));
  await page.goto('/workspaces/ws_bio/members');
  const visibility = page.getByRole('combobox', { name: m.share_visibility() });
  const current = page.getByRole('option', { name: m.share_link() });
  await visibility.click();
  await current.click();
  await expect(visibility).toBeFocused();
  await expect(visibility).toHaveCSS('border-color', 'rgba(0, 0, 0, 0)');
  await expect(visibility).not.toHaveCSS('box-shadow', /0px 0px 0px [23]px/);

  await page.keyboard.press('Tab');
  await expect(
    page.getByRole('combobox', { name: m.share_anyone_with_access() })
  ).toBeFocused();
  await page.keyboard.press('Shift+Tab');
  await expect(visibility).toHaveCSS('box-shadow', /0px 0px 0px 3px/);
  await visibility.click();
  await expect(current).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(visibility).toBeFocused();
  await expect(visibility).toHaveCSS('box-shadow', /0px 0px 0px 3px/);
});

test('the account menu shows its focus outline according to how it closed', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio/members');
  const avatar = page.getByRole('button', { name: m.workspace_account_menu() });
  const menu = page.getByRole('menu');
  await avatar.click();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(avatar).toBeFocused();
  await expect(avatar).toHaveCSS('box-shadow', /0px 0px 0px 2px/);

  await page.keyboard.press('Enter');
  await expect(menu).toBeVisible();
  // The modal menu consumes this outside click.
  await page.mouse.click(400, 40);
  await expect(avatar).toBeFocused();
  await expect(avatar).toHaveCSS('outline-style', 'none');
  await expect(avatar).not.toHaveCSS('box-shadow', /0px 0px 0px 2px/);
});
