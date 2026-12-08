import { expect, test } from '@playwright/test';
import { m } from '../i18n';
import { openEditorNote } from './helpers';

/* Links into an item work in the one mode an editor has (Epo 2026-11-04). */

test('a link to a question opens it in the quiz editor, its row in view', async ({
  page,
}) => {
  await page.setViewportSize({ height: 500, width: 1000 });
  await page.goto('/workspaces/ws_bio?material=qz_1');
  const rows = page.locator('[data-question-row]');
  await expect(rows.first()).toBeVisible({ timeout: 30_000 });
  const number = await rows.count();
  const last = await rows.last().getAttribute('data-question-row');
  await expect(rows.last()).not.toBeInViewport();
  await page.goto(`/workspaces/ws_bio?material=qz_1&item=${last}`);
  const row = page.locator(`[data-question-row="${last}"]`);
  await expect(row).toHaveAttribute('aria-current', 'true', {
    timeout: 30_000,
  });
  await expect(row).toBeInViewport();
  await expect(
    page.getByRole('region', { name: m.quiz_editor_question({ number }) })
  ).toBeVisible();
});

test("a note's embed answers in the note's Preview, and edits again", async ({
  page,
}) => {
  test.setTimeout(120_000);
  await openEditorNote(
    page,
    'mat_note_bio_feature_matrix',
    'Editor feature matrix'
  );
  const embed = page
    .locator('[data-note-mount="live"] .slate-material_ref')
    .first();
  // Its first card in Edit, once its rooms synced (EmbedQuizEditor).
  const card = embed.getByRole('button', {
    exact: true,
    name: m.question_ui_edit_question_number({ number: 1 }),
  });
  await embed.scrollIntoViewIfNeeded();
  await expect(card).toBeVisible({ timeout: 30_000 });
  // Above the title (Epo 2026-12-08): pressed where the reader is.
  await page
    .getByRole('button', { exact: true, name: m.editor_embed_preview() })
    .dispatchEvent('click');
  await expect(page.getByTestId('material-preview')).toBeVisible();
  const answer = page.getByRole('button', { name: /Mitochondria/ }).first();
  // Same place in the note.
  await expect(answer).toBeInViewport({ timeout: 30_000 });
  await answer.click();
  await expect(answer).toHaveAttribute('aria-pressed', 'true');
  await page
    .getByRole('button', { exact: true, name: m.action_edit() })
    .dispatchEvent('click');
  await expect(card).toBeInViewport({ timeout: 30_000 });
});
