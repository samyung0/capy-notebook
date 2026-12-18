import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test.use({
  hasTouch: true,
  isMobile: true,
  viewport: { height: 740, width: 360 },
});

test('account Settings shows the tabs first and each tab as a page', async ({
  page,
}) => {
  await page.goto('/settings');
  const tab = page.getByRole('tab', { name: m.settings_tab_notifications() });
  await tab.click({ timeout: 60_000 });
  await expect(
    page.getByRole('heading', { name: m.settings_tab_notifications() })
  ).toHaveCount(1);
  await expect(page).toHaveURL(/tab=notifications/);
  await expect(
    page.getByRole('switch', { name: m.settings_email_billing() })
  ).toBeVisible();

  await page.getByRole('button', { name: m.action_back() }).click();
  await expect(tab).toBeVisible();

  await page
    .getByRole('textbox', { name: m.workspace_settings_search() })
    .fill(m.settings_theme());
  await expect(page.getByRole('tab')).toHaveCount(1);
  await expect(page).toHaveURL(/q=/);
});

test('Back returns to the filtered settings list and then the underlying page', async ({
  page,
}) => {
  await page.goto('/?q=Bio');
  const menu = page.getByRole('button', { name: m.a11y_open_navigation() });
  await menu.click();
  await page
    .getByRole('link', { exact: true, name: m.profile_menu_settings() })
    .click();
  const dialog = page.getByRole('dialog', {
    exact: true,
    name: m.profile_menu_settings(),
  });
  const field = dialog.getByRole('textbox', {
    name: m.workspace_settings_search(),
  });
  await field.fill('AI');
  await expect(page).toHaveURL(/settings\?q=AI/);
  await dialog.getByRole('tab', { name: m.settings_tab_editor() }).click();
  await expect(
    page.getByRole('switch', { name: m.settings_llm_note_ai() })
  ).toBeVisible();
  await page.goBack();
  await expect(field).toHaveValue('AI');
  await page.goBack();
  await expect(page).toHaveURL(/\/\?q=Bio$/);
  await expect(menu).toBeVisible();
});
