import { expect, test } from '@playwright/test';
import { m } from '../i18n';

test('a book opens its day, a class filters the shelf and History opens for that class', async ({
  page,
}) => {
  await page.goto('/learning');
  const shelf = page.getByRole('region', { name: m.learning_activity() });
  const physics = shelf.getByRole('button', { name: /Physics 11/ });
  await physics.click({ timeout: 60_000 });
  await expect(physics).toHaveAttribute('aria-pressed', 'true');
  await expect(shelf).toContainText(m.learning_week_many({ count: 4 }));
  await shelf
    .getByRole('button', {
      name: new RegExp(m.learning_week_many({ count: 2 })),
    })
    .click();
  await expect(page.getByText(`${m.history_revision()} × 2`)).toBeVisible();
  await page
    .getByRole('link', { name: /Physics 11/ })
    .first()
    .click();
  await expect(page).toHaveURL(/workspace=ws_phys/);
  await expect(
    page.getByText('Momentum', { exact: true }).first()
  ).toBeVisible();
});

test('suggested topics have questions and browser Back returns to Study', async ({
  page,
}) => {
  await page.goto('/learning');
  const shelf = page.getByRole('region', { name: m.learning_activity() });
  await expect(shelf).toBeVisible({ timeout: 60_000 });
  for (const [topic, count] of [
    ['Preterite and imperfect', 3],
    ['Techniques of integration', 10],
    ['Reaction mechanisms', 3],
  ] as const) {
    await page.getByText(topic, { exact: true }).click();
    const dialog = page.getByRole('dialog', {
      name: m.practice_session_title({ topic }),
    });
    // The mocked questions take a few calls to load (Epo 2026-12-20).
    await expect(
      dialog.getByRole('button', { exact: true, name: m.review_start() })
    ).toBeEnabled({ timeout: 15_000 });
    await expect(dialog.getByRole('listitem')).toHaveCount(count);
    await page.goBack();
    await expect(shelf).toBeVisible();
    await expect(page).toHaveURL(/\/learning$/);
  }
});

test('workspace Study opens suggested practice and topic details separately', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_chem/study/practice');
  const topic = 'Reaction mechanisms';
  await page
    .getByRole('button', { name: m.practice_start() })
    .click({ timeout: 60_000 });
  await expect(page.getByText(m.learning_suggested())).toBeVisible();
  await page.getByRole('menuitem', { name: /^Reaction mechanisms .+/ }).click();
  await expect(page).toHaveURL(/reviewMode=/);
  const dialog = page.getByRole('dialog', {
    name: m.practice_session_title({ topic }),
  });
  await expect(
    dialog.getByRole('button', { exact: true, name: m.review_start() })
  ).toBeEnabled();
  await page.goBack();
  await expect(dialog).toBeHidden();
  await page.getByRole('button', { name: /^Reaction mechanisms/ }).click();
  await expect(page).toHaveURL(/topic=tp_demo_mechanisms/);
  await expect(
    page.getByRole('button', { name: /Substitution reactions/ })
  ).toBeVisible();
  await expect(
    page.getByRole('heading', { name: m.topic_files() })
  ).toBeVisible();
});

test('Start practice uses existing questions for the whole workspace or a topic', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_chem/study/practice');
  const start = page.getByRole('button', { name: m.practice_start() });
  await start.click({ timeout: 60_000 });
  await page
    .getByRole('menuitem', { name: m.practice_whole_workspace() })
    .click();
  const dialog = page.getByRole('dialog', {
    name: m.dashboard_workspace_review(),
  });
  await expect(dialog.getByRole('listitem')).toHaveCount(3);
  await page.goBack();
  await start.click();
  const topic = 'Reaction mechanisms';
  await page.getByRole('menuitem', { exact: true, name: topic }).click();
  const session = page.getByRole('dialog', {
    name: m.practice_session_title({ topic }),
  });
  await session
    .getByRole('button', { exact: true, name: m.review_start() })
    .click();
  await expect(page.getByText(m.practice_end(), { exact: true })).toBeVisible();
});

test('Analysis filters missed questions and opens the question for practice', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_calc/study/summary');
  await page
    .getByRole('tab', { name: m.study_analysis() })
    .click({ timeout: 60_000 });
  await expect(page).toHaveURL(/study\/analysis$/);
  const integration = page.getByRole('button', {
    name: /^Techniques of integration/,
  });
  await integration.click();
  await expect(integration).toHaveAttribute('aria-pressed', 'true');
  await page
    .getByRole('button', { exact: true, name: m.workspaces_filter() })
    .click();
  const popover = page.getByRole('dialog');
  await popover
    .getByRole('button', { name: m.analysis_wrong_min({ count: 2 }) })
    .click();
  await page.keyboard.press('Escape');
  await expect(
    page.getByText(m.practice_questions({ count: 3 }), { exact: true })
  ).toBeVisible();
  await page.getByRole('button', { name: /The integral of a sum/ }).click();
  await expect(
    page.getByRole('dialog', { name: new RegExp(m.member_frequently_wrong()) })
  ).toBeVisible();
});

test('a full topic trail links its files, open attempts and completed results', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_calc/study/summary');
  const topic = page.getByRole('button', {
    name: /^Techniques of integration/,
  });
  await expect(topic.locator('svg')).toHaveAttribute('viewBox', '0 0 810 336', {
    timeout: 60_000,
  });
  await expect(topic).toContainText(m.review_items({ count: 12 }));
  const recent = page.getByRole('region', { name: m.member_recent_activity() });
  const links = recent.getByRole('link');
  await expect(links.nth(1)).toHaveAttribute('href', /quizzes\/qz_3\/attempt/);
  await expect(links.nth(2)).toHaveAttribute('href', /flashcards\/dk_2/);
  await expect(links.nth(3)).toHaveAttribute(
    'href',
    /quizzes\/qz_series\/attempt/
  );
  await topic.click();
  await expect(page.locator('svg[viewBox="0 0 1620 336"]')).toBeVisible();
  await expect(
    page.getByRole('button', { name: /Integration techniques/ })
  ).toContainText('6 / 17');
  await expect(
    page.getByRole('button', { name: /Series tests/ })
  ).toContainText(m.topic_quiz_from({ topic: 'Sequences & series' }));
  await expect(
    page.getByRole('link', { name: /Integration rules/ }).last()
  ).toHaveAttribute('href', /flashcards\/attempts\/fa_integration/);
  const results = page.getByRole('link', { name: /Integration techniques/ });
  await expect(results).toHaveCount(2);
  const latest = results.first();
  await expect(latest.locator('.bg-solid-success')).toHaveCount(1);
  await expect(latest.locator('.bg-solid-error')).toHaveCount(2);
  await expect(latest.locator('[aria-hidden] > span')).toHaveCount(15);
  await page.getByRole('button', { name: m.action_see_all() }).click();
  await expect(results).toHaveCount(3);
  await expect(results.last()).toHaveAttribute(
    'href',
    /quizzes\/attempts\/at_integration_6/
  );
  await page.getByRole('button', { name: m.practice_start() }).click();
  await expect(
    page.getByRole('dialog', {
      name: m.practice_session_title({ topic: 'Techniques of integration' }),
    })
  ).toBeVisible();
});

test('History grows one column independently of sorting and resets to fit', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_calc/study/history');
  const table = page.getByRole('table');
  const date = table.getByRole('columnheader', { name: m.quiz_col_date() });
  const name = table.getByRole('columnheader', { name: m.list_col_name() });
  const divider = date.getByRole('button', {
    name: m.table_resize_column({ column: m.quiz_col_date() }),
  });
  await expect(divider).toBeVisible({ timeout: 60_000 });
  await page.evaluate(() => document.fonts.ready);
  const widths = () =>
    table
      .locator('thead th')
      .evaluateAll((cells) =>
        cells.map((cell) => cell.getBoundingClientRect().width)
      );
  const initial = await widths();
  await expect(table.locator('tbody tr').first()).toHaveCSS('height', '36px');
  const handle = await divider.boundingBox();
  if (!handle) throw new Error('Missing column divider');
  const x = Math.round(handle.x + handle.width / 2);
  const y = handle.y + handle.height / 2;
  await page.mouse.move(x, y);
  await page.mouse.down();
  await page.mouse.move(x + 32, y, { steps: 4 });
  await page.mouse.up();
  // The browser distributes fractional pixels when moving to a fixed layout.
  const shifted = (delta: number) =>
    initial.map((width, i) => {
      if (i === 0) return expect.closeTo(width + delta, 0);
      return expect.closeTo(width, 0);
    });
  await expect.poll(widths).toEqual(shifted(32));
  await expect(table.locator('..')).toHaveAttribute('data-overflow-end', '');
  await expect(date).toHaveAttribute('aria-sort', 'descending');
  await divider.press('ArrowLeft');
  await expect.poll(widths).toEqual(shifted(20));
  await name
    .getByRole('button', { exact: true, name: m.list_col_name() })
    .click();
  await expect(name).toHaveAttribute('aria-sort', 'ascending');
  await expect.poll(widths).toEqual(shifted(20));
  await page.reload();
  await expect(divider).toBeVisible({ timeout: 60_000 });
  await expect.poll(widths).toEqual(shifted(20));
  const resized = await divider.boundingBox();
  if (!resized) throw new Error('Missing resized divider');
  await page.mouse.move(resized.x + resized.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(0, y);
  await page.mouse.up();
  await expect.poll(widths).toEqual(shifted(72 - initial[0]));
  await divider.dblclick();
  await expect.poll(widths).toEqual(shifted(0));
  await page.reload();
  await expect(table).toBeVisible({ timeout: 60_000 });
  await expect(table).not.toHaveAttribute('data-sized', 'true');

  await page.setViewportSize({ height: 740, width: 360 });
  const scroller = table.locator('..');
  await expect(scroller).toHaveAttribute('data-overflow-end', '');
  await scroller.evaluate((box) => {
    box.scrollLeft = box.scrollWidth;
  });
  await expect(scroller).toHaveAttribute('data-overflow-start', '');
  await expect(
    table.getByRole('columnheader', { name: m.history_col_status() })
  ).toBeInViewport({ ratio: 0.99 });
});

test('History keeps the header visible while scrolling down and across', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'capy.pageFrame',
      JSON.stringify({ frosted: ['center'], pattern: 'mesh' })
    );
  });
  await page.setViewportSize({ height: 540, width: 1280 });
  await page.goto('/learning?tab=history');
  const table = page.getByRole('table');
  const name = table.getByRole('columnheader', { name: m.list_col_name() });
  const first = table.locator('tbody tr').first();
  await expect(first).toBeVisible({ timeout: 60_000 });
  const header = table.locator('thead');
  await expect(header).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await expect(header).toHaveCSS('backdrop-filter', /blur/);
  const longName = table
    .getByRole('row')
    .filter({ hasText: 'GeneticsCheckIn_' });
  await expect(longName).toBeVisible();
  await expect(longName).toHaveCSS('height', '49px');
  await expect
    .poll(() =>
      table.evaluate(
        (el) => el.clientWidth <= (el.parentElement?.clientWidth ?? 0)
      )
    )
    .toBe(true);
  await page.setViewportSize({ height: 540, width: 360 });
  await first.hover({ position: { x: 10, y: 10 } });
  await page.mouse.wheel(0, 360);
  await expect(first).not.toBeInViewport();
  await expect(table.locator('tbody')).toHaveCSS('clip-path', /inset/);
  await table.locator('..').evaluate((box) => {
    box.scrollLeft = box.scrollWidth;
  });
  const status = table.getByRole('columnheader', {
    name: m.history_col_status(),
  });
  await expect(status).toBeInViewport({ ratio: 0.99 });
  await table.locator('..').evaluate((box) => {
    box.scrollLeft = 200;
  });
  await name
    .getByRole('button', { exact: true, name: m.list_col_name() })
    .click();
  await expect(name).toHaveAttribute('aria-sort', 'ascending');
});
