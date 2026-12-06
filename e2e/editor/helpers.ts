import { expect, type Locator, type Page } from '@playwright/test';
import { EDITOR_WORKSPACE_ID } from '../../src/mocks/editorSeed';
import { showNoteToolbar } from '../helpers/editor';
import { m } from '../i18n';

export async function openEditorNote(
  page: Page,
  materialId: string,
  readyText: string
): Promise<Locator> {
  await page.goto(
    `/workspaces/${EDITOR_WORKSPACE_ID}?material=${encodeURIComponent(materialId)}`
  );
  const editor = page.locator('[contenteditable="true"]').first();
  await expect(editor).toBeVisible({ timeout: 30_000 });
  await expect(editor.getByText(readyText).first()).toBeVisible({
    timeout: 30_000,
  });
  await showNoteToolbar(page);
  return editor;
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

/**
 * Takes the mock scenario panel off the page. It floats at the bottom right,
 * over the centre since the right panel went (Epo 2026-11-04), and covers what a
 * test may click there.
 */
export async function hideScenarioPanel(page: Page) {
  await page
    .getByTestId('mock-scenario-panel')
    .evaluate((panel: HTMLElement) => {
      panel.hidden = true;
    });
}

export { clickTextEnd } from '../helpers/editor';

/** Select one rendered text line and wait for Slate's range to update. */
export async function selectEditorLine(page: Page, line: Locator) {
  const text = await line.innerText();
  await line.scrollIntoViewIfNeeded();
  const bounds = (await line.boundingBox())!;
  const centerY = bounds.y + bounds.height / 2;
  await page.mouse.move(bounds.x + bounds.width - 1, centerY);
  await page.mouse.down();
  await page.mouse.move(bounds.x + 1, centerY, { steps: 8 });
  // A loaded browser can leave the drag's last step out of the native range,
  // so hold the button and nudge the pointer at the line start until it
  // covers the line.
  let nudge = 0;
  await expect
    .poll(async () => {
      const selected = await page.evaluate(() =>
        window.getSelection()?.toString()
      );
      if (selected !== text)
        await page.mouse.move(bounds.x + 1 + (nudge++ % 2), centerY);
      return selected;
    })
    .toBe(text);
  await page.mouse.up();
  await expect(
    page.getByRole('toolbar', { name: m.editor_selection_actions() })
  ).toBeVisible();
}

/** Hover a block and return its (gutter) drag handle button. */
export async function hoverBlockHandle(
  page: Page,
  blockText: string
): Promise<Locator> {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.getByText(blockText, { exact: true }).hover();
  // Nested blocks all match, so the innermost wrapper is the one that owns the
  // hovered text.
  const handle = page
    .locator('[data-slot="block-wrapper"]')
    .filter({ hasText: blockText })
    .last()
    .getByRole('button', { exact: true, name: m.editor_drag_block() });
  await expect(handle).toBeVisible();
  return handle;
}

/** Right-click a block and wait for the block context menu. */
export async function openBlockContextMenu(
  page: Page,
  blockText: string
): Promise<Locator> {
  const editor = page.locator('[contenteditable="true"]').first();
  await editor.getByText(blockText, { exact: true }).click({ button: 'right' });
  const menu = page.locator('[data-slot="context-menu-content"]');
  await expect(menu).toBeVisible();
  return menu;
}

/**
 * Call the same MSW-backed API used by the editor from inside the browser.
 * Node's Playwright request context bypasses the service worker, so journey
 * setup must stay in-page to mutate the deterministic editor fixture state.
 */
export async function editorApi<T>(
  page: Page,
  path: string,
  options: { method?: string; body?: unknown } = {}
): Promise<{ status: number; body: T }> {
  return page.evaluate(
    async ({ requestPath, method, body }) => {
      const response = await fetch(requestPath, {
        body: body === undefined ? undefined : JSON.stringify(body),
        headers:
          body === undefined
            ? undefined
            : { 'Content-Type': 'application/json' },
        method,
      });
      const text = await response.text();
      return {
        body: (text ? JSON.parse(text) : null) as T,
        status: response.status,
      };
    },
    { body: options.body, method: options.method ?? 'GET', requestPath: path }
  );
}
