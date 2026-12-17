import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test('Flat and Capy share Files text, Edit details controls and live corner changes', async ({
  page,
}) => {
  await page.setViewportSize({ height: 820, width: 1380 });
  await page.goto('/workspaces/ws_bio?material=mat_note_1');
  // Exercise the same live update as a change synced from another device.
  const sync = (style: 'flat' | 'capy', radius: 'normal' | 'pill') =>
    page.evaluate(
      async ({ style, radius }) => {
        const path = '/src/theme/customizationEvents.ts';
        const { emitSyncedCustomization } = await import(path);
        emitSyncedCustomization({
          pageFrame: null,
          radius,
          style,
          theme: 'latte',
        });
      },
      { radius, style }
    );
  const dialog = page.getByRole('dialog');
  const banner = dialog.getByRole('button', { name: m.item_banner_change() });
  const save = dialog.getByRole('button', {
    exact: true,
    name: m.action_save(),
  });

  async function check(style: 'capy' | 'flat') {
    const files = page.locator('[data-workspace-left-panel]');
    await expect(files).toBeVisible({ timeout: 30_000 });
    await sync(style, 'normal');
    await expect(page.locator('html')).toHaveAttribute('data-style', style);
    const fileSize = await files.evaluate(
      (el) => getComputedStyle(el).fontSize
    );
    // The editable note replaces its initial painted preview.
    await expect(
      page.locator('[contenteditable="true"]').first()
    ).toContainText('Self-check', { timeout: 30_000 });
    await page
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
    await sync(style, 'pill');
    await expect(banner).toHaveCSS('border-radius', '12px');
    await expect(save).toHaveCSS('border-radius', '14px');
    await sync(style, 'normal');
    await expect(banner).toHaveCSS('border-radius', '8px');
    return { accent, fileSize, title };
  }
  const flat = await check('flat');
  await page.keyboard.press('Escape');
  await expect(dialog).toBeHidden();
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
  await expect(access).toBeVisible({ timeout: 30_000 });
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

test('workspace cards fit the available width from phone to desktop', async ({
  page,
}) => {
  await page.goto('/');
  const cards = page.locator('a[href^="/workspaces/"]');
  await expect(cards.first()).toBeVisible({ timeout: 30_000 });
  for (const [width, columns] of [
    [360, 1],
    [580, 2],
    [900, 3],
    [1440, 4],
  ] as const) {
    await page.setViewportSize({ height: 820, width });
    await expect
      .poll(() =>
        cards.evaluateAll((links) => {
          const first = links[0].getBoundingClientRect();
          return links.filter(
            (link) => Math.abs(link.getBoundingClientRect().top - first.top) < 1
          ).length;
        })
      )
      .toBe(columns);
    const box = await cards.first().boundingBox();
    expect(box?.width).toBeLessThanOrEqual(360);
  }
});

test('Settings and the Theme drawer share style and frame picks across pages', async ({
  page,
}) => {
  await page.setViewportSize({ height: 900, width: 1380 });
  await page.goto('/settings?tab=customizations');
  const root = page.locator('html');
  const settings = page.getByRole('dialog');
  const button = (name: string) =>
    settings.getByRole('button', { exact: true, name });
  await button('Flat').click();
  await expect(root).toHaveAttribute('data-style', 'flat');
  await button(m.page_frame_pattern_mesh()).click();
  await button(m.page_frame_preset_dawn()).click();
  await expect(button(m.page_frame_frost_left())).toHaveAttribute(
    'aria-pressed',
    'true'
  );
  await button(m.page_frame_frost_center()).click();
  await button(m.page_frame_frost_right()).click();
  await expect(button(m.page_frame_frost_center())).toHaveAttribute(
    'aria-pressed',
    'true'
  );

  // The bank has a sidebar, a questions panel and a topics panel.
  await page.goto('/qb/practice?theme=open');
  const drawer = page.locator('[data-slot="drawer-content"]');
  await expect(
    drawer.getByRole('button', { exact: true, name: 'Flat' })
  ).toHaveAttribute('aria-pressed', 'true');
  await expect(
    drawer.getByRole('button', { name: m.page_frame_preset_dawn() })
  ).toHaveAttribute('aria-pressed', 'true');
  const panels = page.locator('.page-frame [data-frosted]:visible');
  await expect(panels).toHaveCount(3);
  await expect(panels.nth(1)).toHaveCSS(
    'background-color',
    'rgba(255, 255, 255, 0.6)'
  );
  await drawer
    .getByRole('button', { name: m.page_frame_frost_right() })
    .click();
  await expect(panels).toHaveCount(2);
  await drawer.getByRole('button', { exact: true, name: 'Capy' }).click();
  await expect(root).toHaveAttribute('data-style', 'capy');
  await drawer
    .getByRole('button', { exact: true, name: m.page_frame_pattern_none() })
    .click();
  await expect(panels).toHaveCount(0);
  await drawer
    .getByRole('button', { exact: true, name: m.page_frame_pattern_arc() })
    .click();
  await expect(panels).toHaveCount(2);
});

test('quiz settings save a new name and banner together from Files', async ({
  page,
}) => {
  const reads: string[] = [];
  page.on('request', (request) => {
    if (
      request.method() === 'GET' &&
      new URL(request.url()).pathname === '/api/materials/qz_1'
    )
      reads.push(request.url());
  });
  await page.goto('/files?kind=quiz');
  const card = page
    .locator('[data-item]')
    .filter({ hasText: 'Cell biology basics' });
  await card.hover();
  await card.getByRole('button', { name: m.a11y_open_menu() }).click();
  await page
    .getByRole('menuitem', { exact: true, name: m.profile_menu_settings() })
    .click();
  const settings = page.getByRole('dialog', { name: m.quiz_settings() });
  await expect(settings).toContainText('cell biology');
  expect(reads).toEqual([]);
  await settings.getByRole('textbox').first().fill('Cell transport');
  await settings.getByRole('button', { name: m.item_banner_change() }).click();
  const picker = page.getByRole('dialog', { name: m.cover_choose() });
  await picker.getByRole('button', { name: m.cover_style_abstract() }).click();
  await picker.getByRole('button', { name: m.cover_tiles() }).click();
  await picker.getByRole('button', { name: m.cover_use() }).click();
  await settings.getByRole('button', { name: m.action_save() }).click();
  await expect(
    page
      .locator('[data-item] [data-art="tiles"]')
      .filter({ hasText: 'Cell transport' })
  ).toBeVisible();
});

test('the flashcard grid and editor preview show the illustrated front before practice', async ({
  page,
}) => {
  await page.goto('/materials/dk_1');
  const tile = page
    .getByRole('button', { exact: true, name: m.flashcards_edit_card() })
    .filter({ hasText: 'Nucleus' });
  await expect(tile).toBeVisible({ timeout: 30_000 });
  const practice = page
    .locator('[data-item-actions]')
    .getByRole('button', { name: m.action_practice() });
  await expect(practice).toHaveCSS('font-weight', '600');
  await expect(practice.locator('svg')).toHaveCSS('translate', '0px -1px');
  await expect(tile).not.toContainText('Stores DNA');
  await expect(tile.locator('img')).toBeVisible();
  await tile.click();
  const dialog = page.getByRole('dialog');
  const front = dialog.getByRole('button', {
    name: m.flashcards_show_answer(),
  });
  await expect(front.locator('img')).toBeVisible();
  await front.click();
  await expect(
    dialog.getByRole('button', { exact: true, name: m.flashcards_answer() })
  ).toContainText('Stores DNA');
  await dialog
    .locator('input[type=file]')
    .setInputFiles('e2e/fixtures/files/images/flat.png');
  await expect(front.locator('img')).toBeVisible();
  await expect(dialog.locator('img')).toHaveCount(2);
});

test('film controls keep the selected slide and playback speed in the phone layout', async ({
  page,
}) => {
  await page.setViewportSize({ height: 850, width: 1440 });
  await page.goto('/files/f_bio_film_shapes_video');
  const button = (name: string) =>
    page.getByRole('button', { exact: true, name });
  const timeline = page.getByRole('slider');
  await expect(timeline).toBeVisible({ timeout: 30_000 });
  await button(m.film_next()).click();
  await button(m.film_pause()).click();
  await expect(page.locator('aside [aria-current="step"]')).toContainText(
    'Along a curve'
  );
  await button(m.film_speed()).click();
  await page.getByText('1.25×', { exact: true }).click();
  await page.setViewportSize({ height: 760, width: 360 });
  await expect(button(m.film_slides())).toHaveText('2/7');
  await expect(button(m.film_speed())).toHaveText('1.25×');
  await timeline.click();
  await expect(timeline).toHaveAttribute('aria-valuenow', '50');
  await button(m.film_previous_slide()).click();
  await expect(button(m.film_slides())).toHaveText('1/7');
  await expect(button(m.film_full_screen())).toBeInViewport();
});

test('film embed settings preview and save a bar-free video without removing the file controls', async ({
  page,
}) => {
  await page.setViewportSize({ height: 760, width: 360 });
  await page.goto('/files/f_bio_film_shapes_video');
  const button = (name: string) =>
    page.getByRole('button', { exact: true, name });
  const more = button(m.film_more());
  const open = async () => {
    await more.click();
    await page.getByRole('menuitem', { name: m.film_embed_settings() }).click();
  };
  await expect(more).toBeVisible({ timeout: 30_000 });
  await open();
  const hide = page.getByRole('switch', { name: m.film_hide_controls() });
  await hide.click();
  await expect(page.getByRole('slider')).toHaveCount(0);
  const video = page.getByRole('application').locator('video');
  await video.click();
  await expect
    .poll(() => video.evaluate((v) => v.currentTime))
    .toBeGreaterThan(0);
  await video.click();
  await expect(video).toHaveJSProperty('paused', true);
  await button(m.action_save()).click();
  await expect(button(m.film_full_screen())).toBeInViewport();
  await open();
  await expect(hide).toBeChecked();
});

test('note film keeps its own size and display settings in Preview', async ({
  page,
}) => {
  await page.setViewportSize({ height: 850, width: 1280 });
  await page.goto('/workspaces/ws_bio?material=mat_note_1');
  const editor = page
    .locator('[data-slate-editor="true"][contenteditable="true"]')
    .first();
  const videoFrame =
    '[class~="group/media"]:has([data-film-id="f_bio_film_shapes_video"])';
  await expect(editor.locator('[data-film-id]')).toHaveCount(3, {
    timeout: 30_000,
  });
  const film = editor.locator(videoFrame);
  await film.scrollIntoViewIfNeeded();
  await expect(film.locator('video')).toBeVisible({ timeout: 30_000 });
  const handle = film.locator('[data-media-resize-handle="right"]');
  const initial = await film.evaluate((e) => e.clientWidth);
  await handle.hover();
  const box = await handle.boundingBox();
  if (!box) throw new Error('Missing resize handle');
  await page.mouse.down();
  // Drag past the minimum. The saved whole percentage must also fit the bar.
  await page.mouse.move(box.x - initial / 2, box.y + box.height / 2, {
    steps: 6,
  });
  await page.mouse.up();
  const width = await film.evaluate((e) => e.style.width);
  const parent = await film.evaluate((e) => e.parentElement!.clientWidth);
  expect(width).toBe(String(Math.ceil(28_800 / parent)) + '%');
  expect(await film.evaluate((e) => e.clientWidth)).toBeLessThan(initial - 80);
  await film.hover();
  await film.getByRole('button', { name: m.film_embed_settings() }).click();
  const hide = page.getByRole('switch', { name: m.film_hide_controls() });
  await hide.click();
  await expect(hide).toBeChecked();
  await page
    .getByRole('button', { exact: true, name: m.action_reset() })
    .click();
  await expect(hide).not.toBeChecked();
  await hide.click();
  await page.keyboard.press('Escape');
  await page
    .getByRole('button', { exact: true, name: m.editor_embed_preview() })
    .click();
  const resized = page.getByTestId('material-preview').locator(videoFrame);
  await resized.scrollIntoViewIfNeeded();
  await expect(resized.locator('video')).toBeVisible({ timeout: 30_000 });
  expect(await resized.evaluate((e) => e.style.width)).toBe(width);
  await expect(
    resized.getByRole('button', { name: m.film_full_screen() })
  ).toHaveCount(0);
});

test('film picker keeps the search and selection between thumbnails and list', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio?material=mat_note_1');
  const editor = page
    .locator('[data-slate-editor="true"][contenteditable="true"]')
    .first();
  const film = editor.locator(
    '[class~="group/media"]:has([data-film-id="f_bio_film_trefoil"])'
  );
  await film.hover({ timeout: 30_000 });
  await film.getByRole('button', { name: m.editor_film_replace() }).click();
  const dialog = page.getByRole('dialog');
  const search = dialog.getByRole('textbox', {
    name: m.embed_pick_search_films(),
  });
  const grid = dialog.getByRole('button', { name: m.list_view_grid() });
  await expect(grid).toHaveAttribute('aria-pressed', 'true');
  await search.fill('Menger');
  const result = dialog.getByRole('radio', { name: /Menger slice/ });
  await expect(result.locator('img')).toHaveJSProperty('naturalWidth', 480);
  await result.click();
  await dialog.getByRole('button', { name: m.list_view_list() }).click();
  await expect(search).toHaveValue('Menger');
  await expect(result).toBeChecked();
  await page.setViewportSize({ height: 760, width: 360 });
  await grid.click();
  await expect(result).toBeInViewport();
  await dialog.getByRole('button', { name: m.action_insert() }).click();
  await expect(
    editor.locator('[data-film-id="f_bio_film_menger"]')
  ).toBeVisible();
});

test('account settings stay over the page and preserve its history', async ({
  page,
}) => {
  await page.goto('/notifications');
  const open = page.getByRole('link', {
    exact: true,
    name: m.notifications_settings(),
  });
  await expect(open).toHaveAttribute('href', '/settings?tab=notifications');
  await open.click();
  const dialog = page.getByRole('dialog');
  await expect(
    dialog.getByRole('switch', { name: m.settings_email_billing() })
  ).toBeVisible();
  await expect(
    page.locator('main a[href="/settings?tab=notifications"]')
  ).toBeAttached();
  await dialog.getByRole('tab', { name: m.settings_tab_editor() }).click();
  await expect(page).toHaveURL(/\/settings\?tab=editor$/);
  const suggestions = dialog.getByRole('switch', {
    name: m.settings_llm_note_ai(),
  });
  await suggestions.click();
  await expect(suggestions).toBeChecked();
  await page.goBack();
  await expect(page).toHaveURL(/\/notifications$/);
  await expect(open).toBeVisible();
  await page.goForward();
  await expect(suggestions).toBeChecked();
  await dialog.getByRole('button', { name: m.action_close() }).click();
  await expect(page).toHaveURL(/\/notifications$/);
  await page.goto('/settings?tab=editor');
  await expect(suggestions).toBeVisible();
});
