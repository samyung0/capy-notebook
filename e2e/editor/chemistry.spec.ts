import { expect, type Page, test } from '@playwright/test';
import type { MathfieldElement } from 'mathlive';
import { EDITOR_NOTE } from '../../src/mocks/editorSeed';
import { openQuestionCard } from '../helpers/quizEditor';
import { m } from '../i18n';
import { clickTextEnd, hideScenarioPanel, openEditorNote } from './helpers';

const methane = `Methane
  Capy            3D

  5  4  0  0  0  0  0  0  0  0999 V2000
    0.0000    0.0000    0.0000 C   0  0  0  0  0  0  0  0  0  0  0  0
    0.6300    0.6300    0.6300 H   0  0  0  0  0  0  0  0  0  0  0  0
   -0.6300   -0.6300    0.6300 H   0  0  0  0  0  0  0  0  0  0  0  0
    0.6300   -0.6300   -0.6300 H   0  0  0  0  0  0  0  0  0  0  0  0
   -0.6300    0.6300   -0.6300 H   0  0  0  0  0  0  0  0  0  0  0  0
  1  2  1  0  0  0  0
  1  3  1  0  0  0  0
  1  4  1  0  0  0  0
  1  5  1  0  0  0  0
M  END
`;
const panel = (page: Page) =>
  page.locator('[role=dialog]:has([data-chemical])').last();
async function previewModel(page: Page) {
  const dialog = panel(page);
  await dialog.locator('input[type=file]').setInputFiles({
    buffer: Buffer.from(methane),
    mimeType: 'chemical/x-mdl-molfile',
    name: 'methane.mol',
  });
  await expect(
    dialog.getByRole('button', { name: m.chem_3d() })
  ).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: m.chem_preview() }).click();
  await expect(dialog.locator('canvas')).toBeVisible();
  await dialog.getByRole('button', { name: m.chem_place() }).click();
}

test('a workspace model survives toolbar closure and keeps its still without WebGL', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio?view=canvas');
  await hideScenarioPanel(page);
  await page.locator('capy-misc-button').click();
  await page.locator('[data-pick="structure"]').click();
  await page.setViewportSize({ height: 760, width: 360 });
  const upload = page.waitForRequest(
    (r) => r.method() === 'PUT' && r.url().includes('/mock-bucket/')
  );
  await previewModel(page);
  expect((await upload).headers()['content-type']).toBe('image/webp');
  const open = page.getByRole('button', { exact: true, name: m.chem_view() });
  await expect(open).toBeInViewport({ ratio: 1 });
  await open.click();
  await expect(panel(page).locator('canvas')).toBeVisible();
  await panel(page).getByRole('button', { name: m.action_close() }).click();
  // 3Dmol reuses a single offscreen WebGL context across viewers.
  await page.evaluate(() => {
    WebGL2RenderingContext.prototype.isContextLost = () => true;
    Object.defineProperty(OffscreenCanvas.prototype, 'getContext', {
      value: () => null,
    });
  });
  await open.click();
  await expect(panel(page).getByRole('alert')).toHaveText(m.chem_unavailable());
  await expect(panel(page).locator('img')).toBeVisible();
});
test('a note can reopen an imported model', async ({ page }) => {
  const editor = await openEditorNote(
    page,
    EDITOR_NOTE.id,
    EDITOR_NOTE.thirdParagraph
  );
  await clickTextEnd(
    editor.getByText(EDITOR_NOTE.thirdParagraph, { exact: true })
  );
  await page.keyboard.press('Enter');
  await page.keyboard.type('/');
  await page
    .getByRole('option', { exact: true, name: m.editor_image() })
    .click();
  await editor.getByRole('button', { name: m.chem_title() }).click();
  await previewModel(page);
  await editor.getByRole('button', { name: m.chem_view() }).click();
  await expect(panel(page).locator('canvas')).toBeVisible();
});
test('an enlarged note picture opens the model and retains its still without WebGL', async ({
  page,
}) => {
  const editor = await openEditorNote(
    page,
    'mat_note_bio_feature_matrix',
    'Editor feature matrix'
  );
  await editor
    .getByText('3D molecule', { exact: true })
    .last()
    .scrollIntoViewIfNeeded();
  const image = editor.getByRole('img', { name: 'glycine.webp' });
  await image.dblclick();
  await page.evaluate(() => {
    Object.defineProperty(OffscreenCanvas.prototype, 'getContext', {
      value: () => null,
    });
  });
  await page
    .getByRole('dialog')
    .getByRole('button', { name: m.chem_view() })
    .click();
  await expect(panel(page).getByRole('alert')).toHaveText(m.chem_unavailable());
  await expect(panel(page).getByRole('img')).toHaveJSProperty(
    'naturalWidth',
    1440
  );
});
test('a quiz accepts a reaction as an ordinary picture', async ({ page }) => {
  const card = await openQuestionCard(page, '/materials/qz_2');
  await card
    .getByRole('button', {
      name: 'A cross between Aa × Aa gives what genotype ratio?',
    })
    .click();
  await card
    .getByRole('button', { name: m.question_ui_insert_figure() })
    .click();
  await page
    .getByRole('button', { exact: true, name: m.chem_structure() })
    .click();
  const dialog = panel(page);
  await dialog.getByRole('button', { name: m.chem_paste() }).click();
  await dialog.locator('textarea').fill('CCO.O=O>>CC(=O)O.O');
  await dialog.getByRole('button', { name: m.chem_preview() }).click();
  await expect(dialog.locator('img')).toBeVisible();
  await dialog.getByRole('button', { name: m.chem_place() }).click();
  const still = card.locator('img').last();
  await expect(still).toBeVisible();
  await expect(still).toHaveJSProperty('naturalWidth', 1440);
  await expect(still).toHaveJSProperty('naturalHeight', 720);
});

test('a chemical equation stays editable in the note formula field', async ({
  page,
}) => {
  const editor = await openEditorNote(
    page,
    'mat_note_bio_feature_matrix',
    'Editor feature matrix'
  );
  await editor
    .getByRole('button', { exact: true, name: m.editor_equation() })
    .last()
    .dblclick();
  await editor
    .getByRole('button', { name: m.question_ui_formula_menu() })
    .click();
  await page.getByText(m.chem_equation(), { exact: true }).last().click();
  const dialog = panel(page);
  await dialog.locator('textarea').fill('2H2O2(aq) ->[MnO2] 2H2O(l) + O2(g) ^');
  await dialog.getByRole('button', { name: m.chem_preview() }).click();
  await dialog.getByRole('button', { name: m.chem_place() }).click();
  await expect
    .poll(() =>
      editor
        .locator('math-field:not([read-only])')
        .evaluate((field: MathfieldElement) => field.value)
    )
    .toContain('Mn');
});

test('a flashcard fetches its model only on Open 3D', async ({ page }) => {
  const fetched: string[] = [];
  page.on('request', (r) => {
    if (r.url().includes('/mock-model/')) fetched.push(r.url());
  });
  await page.goto('/materials/dk_1');
  await page
    .getByRole('button', { exact: true, name: m.flashcards_edit_card() })
    .filter({ hasText: 'Ribosome' })
    .click();
  const edit = page.getByRole('dialog', { name: m.flashcards_edit_card() });
  await edit
    .getByRole('button', { name: m.flashcards_add_visual() })
    .first()
    .click();
  await page.getByRole('menuitem', { name: m.chem_structure() }).click();
  await previewModel(page);
  await expect(edit.locator('img').first()).toBeVisible();
  const open = edit.getByRole('button', { name: m.chem_view() }).first();
  await expect(open).toBeVisible();
  expect(fetched).toHaveLength(0);
  await open.click();
  await expect(panel(page).locator('canvas')).toBeVisible();
  expect(fetched).toHaveLength(1);
});
