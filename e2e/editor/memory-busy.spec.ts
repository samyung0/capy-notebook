import { expect, test } from '@playwright/test';
import { m } from '../i18n';

const NOTE = 'mat_e2e_editor';

// todo-collab-memory.md (decision 9 A): a note whose room would load past the
// collaboration service's memory share opens editable on its saved copy at
// once, under a neutral "Server busy" whose tooltip says where the edits are,
// with no join-failure strip; the join retries by itself, and once the room
// has room the typing reaches it and is saved.
test('a note refused for memory edits on its saved copy under Server busy', async ({
  page,
}) => {
  await page.addInitScript(
    (id) =>
      sessionStorage.setItem(
        'capy.mock.collaboration.busy',
        JSON.stringify([id])
      ),
    NOTE
  );
  await page.goto(`/workspaces/ws_bio?material=${NOTE}`);
  const editor = page.locator(
    '[data-slate-editor="true"][contenteditable="true"]'
  );
  const status = page.getByTestId('editor-save-state');
  await expect(editor).toBeVisible({ timeout: 30_000 });
  await expect(status).toHaveAttribute('data-save-state', 'busy', {
    timeout: 10_000,
  });
  await status.focus();
  const tooltip = page.locator('[data-slot="tooltip-content"][data-open]');
  await expect(
    tooltip.getByText(m.editor_status_busy_tooltip(), { exact: true })
  ).toBeVisible();
  await status.press('Tab');
  await expect(page.getByText(m.editor_collab_unavailable())).toHaveCount(0);

  await editor.click();
  await page.keyboard.press('End');
  await page.keyboard.type(' typed while busy');
  await expect(status).toHaveAttribute('data-save-state', 'busy');

  await page.evaluate(async (id) => {
    const path = '/src/mocks/collaboration.ts';
    const mock = (await import(
      path
    )) as typeof import('../../src/mocks/collaboration');
    mock.setMockCollaborationBusy(id, false);
  }, NOTE);
  // The next rejoin on the backoff (at most 30 s) joins.
  await expect(status).toHaveAttribute('data-save-state', 'saved', {
    timeout: 45_000,
  });
  await expect(editor).toContainText('typed while busy');
  const roomText = await page.evaluate(async (id) => {
    const path = '/src/mocks/collaboration.ts';
    const mock = (await import(
      path
    )) as typeof import('../../src/mocks/collaboration');
    return mock.mockNoteRoomText(id);
  }, NOTE);
  expect(roomText).toContain('typed while busy');
});
