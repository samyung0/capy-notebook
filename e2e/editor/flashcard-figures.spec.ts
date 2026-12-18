import { expect, test } from '@playwright/test';
import { m } from '../i18n';
import { hideScenarioPanel } from './helpers';

test('a chart and a plot have separate faces and expand without flipping', async ({
  page,
}) => {
  await page.goto('/materials/dk_1');
  await hideScenarioPanel(page);
  const button = (name: string) =>
    page.getByRole('button', { exact: true, name });
  await button(m.flashcards_edit_card())
    .filter({ hasText: 'Ribosome' })
    .click();
  const insert = async (name: string) => {
    await button(m.flashcards_add_visual()).first().click();
    await page.getByRole('menuitem', { exact: true, name }).click();
  };
  await insert(m.editor_chart());
  await page
    .getByPlaceholder(m.question_ui_chart_label_placeholder())
    .fill('Cells');
  await page.getByRole('spinbutton').first().fill('8');
  await page.keyboard.press('Tab');
  await button(m.drawing_board_done()).click();
  await insert(m.editor_plot());
  await button(m.action_save()).click();
  await page.setViewportSize({ height: 740, width: 360 });
  await page.getByRole('tab', { name: m.editor_embed_preview() }).click();
  const thumbnail = page.getByRole('dialog').getByRole('button', {
    name: m.flashcards_expand({ figure: m.editor_chart() }),
  });
  await expect(
    thumbnail.locator('tspan').filter({ hasText: 'Cells' })
  ).toBeVisible();
  await expect(
    thumbnail.evaluate((button) => {
      const frame = button.getBoundingClientRect();
      const plot = button.querySelector('svg')!.getBoundingClientRect();
      return (
        plot.left >= frame.left &&
        plot.right <= frame.right &&
        plot.bottom <= frame.bottom
      );
    })
  ).resolves.toBe(true);
  await thumbnail.click();
  const chart = page.getByRole('dialog', {
    exact: true,
    name: m.editor_chart(),
  });
  await expect(
    chart.locator('tspan').filter({ hasText: 'Cells' })
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await page.getByRole('dialog').getByText('Ribosome', { exact: true }).click();
  await page
    .getByRole('dialog')
    .getByRole('button', {
      name: m.flashcards_expand({ figure: m.editor_plot() }),
    })
    .press('Enter');
  await expect(
    page
      .getByRole('dialog', { exact: true, name: m.editor_plot() })
      .locator('figure svg')
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toContainText(
    'Site of protein synthesis'
  );
  await page.getByRole('tab', { exact: true, name: m.action_edit() }).click();
  await expect(page.locator('#card-front')).toHaveValue('Ribosome');
});
