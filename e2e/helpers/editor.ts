import { expect, type Locator, type Page, test } from '@playwright/test';
import { m } from '../i18n';

/**
 * Inner expect budget for a lazy editor/preview mount. Must stay below the
 * test timeout: if they are equal, Playwright closes the page first and the
 * failure reads as "browser has been closed" instead of "never went live."
 */
function mountTimeout(): number {
  return Math.floor(test.info().timeout * (2 / 3));
}

/**
 * Interactive Plate is a lazy chunk the dev server transforms on demand, so a
 * resolved navigation says nothing about whether the editor has mounted. The
 * budget covers that transform; the default expect timeout does not once
 * several workers open the editor at once.
 *
 * Syncing and Saved both mean the editor is live (it joined with nothing to
 * store as Saved). Pending checkpoints do not block editing; tests of
 * durability must wait for Saved after their edit's Syncing.
 */
export async function expectEditorLive(page: Page): Promise<void> {
  await expect(page.getByTestId('editor-save-state')).toHaveAttribute(
    'data-save-state',
    /^(syncing|saved)$/,
    { timeout: mountTimeout() }
  );
}

/**
 * Put the caret after the last character of a text element. Clicking the text
 * often lands mid-word, and End only moves the native caret, which Slate reads
 * through a throttled selectionchange listener: a re-render in between (TOC,
 * mention menu) restores the click's caret and typing lands mid-word.
 */
export async function clickTextEnd(text: Locator) {
  const box = (await text.boundingBox())!;
  await text.click({ position: { x: box.width - 1, y: box.height / 2 } });
}

/**
 * An image asks for its link only as it nears the note's scroll area
 * (MediaAssetView, Epo 2026-12-01), so a test that needs one far down the note
 * passes every figure on the way.
 */
export async function bringUpEditorImages(editor: Locator) {
  const figures = editor.locator('figure');
  const count = await figures.count();
  for (let index = 0; index < count; index += 1)
    await figures.nth(index).scrollIntoViewIfNeeded();
}

/** A note's Edit opens with its toolbar as this browser last left it,
 * hidden at first (Q461); the Tools toggle shows it when hidden. */
export async function showNoteToolbar(page: Page): Promise<void> {
  const show = page.getByRole('button', {
    exact: true,
    name: m.editor_toolbar_show(),
  });
  const hide = page.getByRole('button', {
    exact: true,
    name: m.editor_toolbar_hide(),
  });
  await expect(show.or(hide)).toBeVisible();
  if (await show.isVisible()) await show.click();
  await expect(
    page.getByRole('toolbar', { name: m.editor_doc_formatting() })
  ).toBeVisible();
}

/**
 * Static Plate preview is a lazy chunk. Wait for the preview root to mount
 * (chunk loaded + document parsed), then assert text inside it — not "this
 * string appears somewhere within N seconds."
 */
export async function expectStaticPreview(
  page: Page,
  text: string
): Promise<void> {
  const preview = page.getByTestId('material-preview');
  await expect(preview).toBeVisible({ timeout: mountTimeout() });
  await expect(preview.getByText(text)).toBeVisible();
}

export function allBlocksMenu(page: Page): Locator {
  return page.locator('[data-all-blocks-menu]');
}

export async function openAllBlocks(page: Page): Promise<Locator> {
  await page
    .getByRole('button', { exact: true, name: m.editor_all_blocks() })
    .click();
  const menu = allBlocksMenu(page);
  await menu.waitFor({ state: 'visible' });
  return menu;
}

export async function chooseAllBlocksEntry(
  page: Page,
  name: string
): Promise<void> {
  const menu = await openAllBlocks(page);
  await menu.getByRole('button', { exact: true, name }).click();
}
