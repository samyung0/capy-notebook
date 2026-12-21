import { expect, test } from '@playwright/test';
import { EDITOR_NOTE } from '../../src/mocks/editorSeed';
import { expectEditorLive, showNoteToolbar } from '../helpers/editor';
import { m } from '../i18n';
import { openEditorNote } from './helpers';

test('editor settings keep drafts until Apply, persist the width and keep margin clicks editable', async ({
  page,
}) => {
  // A wide window leaves a margin beside the Half width note.
  await page.setViewportSize({ height: 1000, width: 2560 });
  const editor = await openEditorNote(
    page,
    EDITOR_NOTE.id,
    EDITOR_NOTE.firstParagraph
  );
  const settings = page.getByRole('button', {
    exact: true,
    name: m.editor_prefs_settings(),
  });
  const dialog = page.getByRole('dialog', { name: m.editor_prefs_title() });
  const displaySize = dialog.getByRole('combobox', {
    name: m.editor_prefs_display_size(),
  });
  const chooseWidth = async (width: string) => {
    await displaySize.click();
    await page.getByRole('option', { exact: true, name: width }).click();
  };
  // The room takes over from the pane-wide painted banner. Only the text
  // column follows the width preference.
  const scroll = page.locator('[data-note-scroll]').filter({ has: editor });
  const paneWidth = await scroll.evaluate((node) => node.clientWidth);
  expect(paneWidth).toBeGreaterThan(1280);
  const banner = scroll.locator('[data-item-banner]');
  await expect(banner).toHaveCSS('width', `${paneWidth}px`);
  const outer = (await editor.boundingBox())!;
  const paragraph = editor.getByText(EDITOR_NOTE.firstParagraph, {
    exact: true,
  });
  await paragraph.click();
  const line = (await paragraph.boundingBox())!;
  await page.keyboard.press('End');
  await page.keyboard.type(' margin undo probe');
  await page.mouse.click(outer.x + 10, line.y + line.height / 2);
  await expect(editor).toBeFocused();
  await page.keyboard.press('ControlOrMeta+z');
  await expect(editor).not.toContainText('margin undo probe');

  await settings.click();
  await chooseWidth(m.editor_prefs_full_width());
  await dialog
    .getByRole('button', { exact: true, name: m.action_cancel() })
    .click();
  await settings.click();
  await expect(displaySize).toHaveAttribute('data-width', 'half');
  await chooseWidth(m.editor_prefs_full_width());
  await dialog
    .getByRole('tab', { exact: true, name: m.editor_prefs_commands() })
    .click();
  await expect(
    dialog.getByRole('switch', { name: m.editor_prefs_decorations() })
  ).toBeVisible();
  await dialog
    .getByRole('tab', { exact: true, name: m.settings_tab_general() })
    .click();
  await expect(displaySize).toHaveAttribute('data-width', 'full');
  await dialog
    .getByRole('button', { exact: true, name: m.action_apply() })
    .click();
  await expect(dialog).toHaveCount(0);
  await expect(banner).toHaveCSS('width', `${paneWidth}px`);
  await page.reload();
  await expectEditorLive(page);
  await showNoteToolbar(page);
  await settings.click();
  await expect(displaySize).toHaveAttribute('data-width', 'full');
});

// Q461: the note toolbar's shown state is this device's: shown once, a
// reload opens it shown; hidden again, a reload opens it hidden.
test('the note toolbar opens as this browser last left it', async ({
  page,
}) => {
  // Three cold editor mounts (the open and two reloads) take about 15 s each
  // on a loaded CI runner, past the default 60 s.
  test.setTimeout(120_000);
  await openEditorNote(page, EDITOR_NOTE.id, EDITOR_NOTE.firstParagraph);
  const toolbar = page.getByRole('toolbar', {
    name: m.editor_doc_formatting(),
  });
  await page.reload();
  await expectEditorLive(page);
  await expect(toolbar).toBeVisible();
  await page
    .getByRole('button', { exact: true, name: m.editor_toolbar_hide() })
    .click();
  await expect(toolbar).toBeHidden();
  await page.reload();
  await expectEditorLive(page);
  await expect(
    page.getByRole('button', { exact: true, name: m.editor_toolbar_show() })
  ).toBeVisible();
  await expect(toolbar).toBeHidden();
});

test('Note font follows the note into Preview and a phone reopen', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('capy.noteFont', 'system')
  );
  await page.setViewportSize({ height: 900, width: 1280 });
  const editor = await openEditorNote(
    page,
    EDITOR_NOTE.id,
    EDITOR_NOTE.firstParagraph
  );
  await expect(editor).toHaveCSS('font-family', /Google Sans Flex/);
  await page
    .getByRole('button', { exact: true, name: m.editor_prefs_settings() })
    .click();
  const dialog = page.getByRole('dialog', { name: m.editor_prefs_title() });
  await dialog
    .getByRole('combobox', { name: m.editor_prefs_note_font() })
    .click();
  await page
    .getByRole('option', { exact: true, name: m.editor_prefs_font_fustat() })
    .click();
  const saved = page.waitForRequest(
    (request) =>
      request.method() === 'PATCH' &&
      request.url().endsWith(`/api/materials/${EDITOR_NOTE.id}/metadata`)
  );
  await dialog
    .getByRole('button', { exact: true, name: m.action_apply() })
    .click();
  expect((await saved).postDataJSON()).toEqual({ noteFont: 'fustat' });
  await expect(editor).toHaveCSS('font-family', /Fustat/);
  await page
    .getByRole('button', { exact: true, name: m.editor_embed_preview() })
    .click();
  await expect(
    page.getByTestId('material-preview').locator('.note-editor').first()
  ).toHaveCSS('font-family', /Fustat/);
  await page.setViewportSize({ height: 800, width: 360 });
  await page.reload();
  await expectEditorLive(page);
  await expect(editor).toHaveCSS('font-family', /Fustat/);
  await expect(page.locator('[data-note-heading] textarea').first()).toHaveCSS(
    'font-family',
    /Fustat/
  );
});
