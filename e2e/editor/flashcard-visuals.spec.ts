import { expect, test } from '@playwright/test';
import { m } from '../i18n';
import { hideScenarioPanel } from './helpers';

// Epo 2026-12-18: each face holds a picture or a film; a film never plays on
// the card, its play button opens it in a dialog without flipping the card.
test('a card takes a back picture and a front film, which plays in a dialog without flipping', async ({
  page,
}) => {
  await page.goto('/materials/dk_1');
  await hideScenarioPanel(page);
  await page
    .getByRole('button', { exact: true, name: m.flashcards_edit_card() })
    .filter({ hasText: 'Ribosome' })
    .click({ timeout: 30_000 });
  const edit = page.getByRole('dialog', {
    name: new RegExp(m.flashcards_edit_card()),
  });
  const addVisual = edit.getByRole('button', {
    name: m.flashcards_add_visual(),
  });
  await expect(addVisual).toHaveCount(2);

  // The back's Add visual › Image uploads a picture to the back.
  await addVisual.nth(1).click();
  const chooser = page.waitForEvent('filechooser');
  await page
    .getByRole('menuitem', { exact: true, name: m.editor_image() })
    .click();
  await (await chooser).setFiles('e2e/fixtures/files/images/flat.png');
  await expect(addVisual).toHaveCount(1);
  await expect(
    edit.getByRole('button', { name: m.question_ui_replace() })
  ).toHaveCount(1);

  // The front's Add visual › Manim film picks one of the workspace's films.
  await addVisual.click();
  await page
    .getByRole('menuitem', { exact: true, name: m.editor_manim_film() })
    .click();
  const pick = page.getByRole('dialog', {
    exact: true,
    name: m.editor_film(),
  });
  await pick
    .getByRole('textbox', { name: m.embed_pick_search_films() })
    .fill('Area of a circle');
  await pick.getByRole('radio', { name: /Area of a circle/ }).click();
  await pick.getByRole('button', { name: m.action_insert() }).click();
  await expect(pick).toBeHidden();
  await expect(addVisual).toHaveCount(0);
  const play = edit.getByRole('button', { name: m.flashcards_play_film() });
  // The panel's still and the preview's.
  await expect(play).toHaveCount(2);
  await expect(play.first().locator('img')).toBeVisible();

  // Below 768 px the dialog switches between Edit and Preview.
  await page.setViewportSize({ height: 740, width: 360 });
  await edit.getByRole('tab', { name: m.editor_embed_preview() }).click();
  await expect(edit.locator('#card-front')).toBeHidden();
  const preview = edit.getByRole('group').filter({ hasText: 'Ribosome' });
  await expect(
    preview.getByRole('button', { name: m.flashcards_play_film() })
  ).toBeVisible();
  await preview.getByRole('button', { name: m.flashcards_play_film() }).click();
  const film = page.getByRole('dialog', {
    exact: true,
    name: 'Area of a circle.cmv',
  });
  await expect(film).toBeVisible();
  await expect(
    film.locator('[data-film-id="f_bio_film_circle"]')
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(film).toBeHidden();
  // Still the front: the play button did not flip the card.
  await expect(
    preview.getByRole('button', {
      exact: true,
      name: m.flashcards_show_answer(),
    })
  ).toHaveCount(1);
  await expect(preview).not.toContainText('Site of protein synthesis');

  // A click elsewhere on the face flips it to the answer and its picture.
  await preview.getByText('Ribosome', { exact: true }).click();
  await expect(preview).toContainText('Site of protein synthesis');
  await expect(
    preview.getByRole('button', { exact: true, name: m.flashcards_answer() })
  ).toHaveCount(1);
  await expect(preview.locator('img')).toBeVisible();
  await edit.getByRole('tab', { exact: true, name: m.action_edit() }).click();
  await expect(edit.locator('#card-front')).toHaveValue('Ribosome');
});
