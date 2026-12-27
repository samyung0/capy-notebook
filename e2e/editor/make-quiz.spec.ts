import { expect, type Page, test } from '@playwright/test';
import { keepRunRequests, pickExtract, sentRuns } from '../helpers/makeQuiz';
import { m } from '../i18n';

// Make a quiz on the mock (one dialog from the files to the questions found, then the
// upload panel): the mock reads a paper at about a question a second and saves the quiz
// hidden from members.
const dialog = (page: Page) => page.getByRole('dialog');
const pageSheet = (page: Page, number: number) =>
  page.locator(`[role=group]:not([hidden]) [data-page-sheet="${number}"]`);

/** A two-page PDF with nothing on its pages. */
function emptyPdf() {
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Count 2 /Kids [3 0 R 4 0 R] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] >>',
  ];
  let body = '%PDF-1.4\n';
  const offsets = objects.map((object, i) => {
    const offset = body.length;
    body += `${i + 1} 0 obj\n${object}\nendobj\n`;
    return offset;
  });
  const xref = body.length;
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
  for (const offset of offsets)
    body += `${String(offset).padStart(10, '0')} 00000 n \n`;
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
  return Buffer.from(body);
}

async function pickPages(page: Page, ...numbers: number[]) {
  for (const number of numbers) await pageSheet(page, number).click();
}

// The MSW User scenarios panel floats over the footer's corner.
async function extract(page: Page) {
  await page.addStyleTag({
    content: '[data-testid=mock-scenario-panel] { display: none }',
  });
  await page.getByRole('button', { name: m.make_quiz_extract() }).click();
}

/** The questions found, confirmed: the dialog goes and the panel follows the run. */
async function confirmQuestions(page: Page) {
  await dialog(page)
    .getByRole('button', { name: m.make_quiz_make() })
    .click({ timeout: 30_000 });
  await expect(page.getByTestId('source-transfer-panel')).toBeVisible();
}

test('a paper and its mark scheme become a hidden quiz, open in its editor', async ({
  page,
}) => {
  // The whole flow over the mock's latency, and its run.
  test.slow();
  await keepRunRequests(page);
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('button', { name: m.dashboard_make_quiz() })
    .click({ timeout: 30_000 });
  await pickExtract(page);
  await expect(
    dialog(page).getByRole('button', { name: m.action_continue() })
  ).toBeDisabled();

  await dialog(page)
    .getByRole('button', { name: m.file_choose() })
    .first()
    .click();
  await page.getByRole('option', { name: /Past paper 2025 P1\.pdf/ }).click();
  // The menu stays open for more files (Epo 2026-11-12).
  await page.keyboard.press('Escape');
  await dialog(page)
    .getByRole('button', { name: m.file_choose() })
    .last()
    .click();
  await page.getByRole('option', { name: /mark scheme/ }).click();
  await page.keyboard.press('Escape');
  await dialog(page).getByRole('button', { name: m.action_continue() }).click();

  await expect(
    page.getByRole('heading', { name: m.make_quiz_pages_step_title() })
  ).toBeVisible();
  await pickPages(page, 2, 3, 4);
  await expect(
    page.getByText(m.make_quiz_pages_selected({ count: 3, max: 30 }))
  ).toBeVisible();
  // A second click skips the page again.
  await pickPages(page, 4);
  await expect(
    page.getByText(m.make_quiz_pages_selected({ count: 2, max: 30 }))
  ).toBeVisible();
  // An answer file holds the run until a page of it is picked, and counts.
  await expect(
    page.getByRole('button', { name: m.make_quiz_extract() })
  ).toBeDisabled();
  await dialog(page)
    .getByRole('button', { name: /mark scheme/ })
    .click();
  // One title for the step: the list marks the file on show.
  await expect(
    dialog(page).getByRole('button', { name: /mark scheme/ })
  ).toHaveAttribute('aria-current', 'page');
  await pickPages(page, 1);
  await expect(
    page.getByText(m.make_quiz_pages_selected({ count: 3, max: 30 }))
  ).toBeVisible();
  await expect(
    page.getByText(m.make_quiz_question_price({ price: 4 }))
  ).toBeVisible();

  await extract(page);
  await expect(
    page.getByRole('heading', { name: m.make_quiz_reading_title() })
  ).toBeVisible();
  // The PDFs' picked pages go as the browser drew them: a JPEG each.
  const [run] = await sentRuns(page);
  const sent = [...run!.paper, ...run!.answers];
  expect(sent.map(({ pages }) => pages)).toEqual([[2, 3], [1]]);
  // The mark scheme's cover says too little to count as typed.
  expect(sent.map(({ layers }) => layers)).toEqual([
    ['born_digital', 'born_digital'],
    ['blank'],
  ]);
  for (const { images, pages } of sent)
    expect(images?.map((image) => image.slice(0, 4))).toEqual(
      pages.map(() => '/9j/')
    );
  await expect(
    page.getByRole('heading', { name: m.make_quiz_found_title({ count: 12 }) })
  ).toBeVisible({ timeout: 30_000 });
  await expect(
    dialog(page).getByText(m.make_quiz_price_total({ count: 48 }))
  ).toBeVisible();
  await confirmQuestions(page);
  await page
    .getByRole('button', { name: m.make_quiz_open_quiz() })
    .click({ timeout: 60_000 });

  await expect(page).toHaveURL(/material=/, { timeout: 30_000 });
  await expect(page.getByTestId('hidden-chip')).toBeVisible();
  await expect(page.locator('[data-question-row]')).toHaveCount(12, {
    timeout: 30_000,
  });
  // Question 7 waits for its image, as a normal quiz issue.
  await page.locator('[data-question-row]').nth(6).click();
  await expect(page.getByRole('status').getByText(/Image/)).toBeVisible();
  await expect(
    page.getByRole('button', { name: m.quiz_editor_choose_image() })
  ).toBeVisible();
  // Its part (a) holds the mark scheme's answer, on the part's closed line
  // (a question of parts opens with none open from the rail, Epo 2026-11-15).
  await expect(
    page.locator('[data-question-open]').getByText('Metaphase', { exact: true })
  ).toBeVisible();
});

test("a phone's Back to the file list lets the picked pages finish drawing", async ({
  page,
}) => {
  test.slow();
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('button', { name: m.dashboard_make_quiz() })
    .click({ timeout: 30_000 });
  await pickExtract(page);
  for (const [box, file] of [
    ['first', /Past paper 2025 P1\.pdf/],
    ['last', /mark scheme/],
  ] as const) {
    await dialog(page)
      .getByRole('button', { name: m.file_choose() })
      [box]()
      .click();
    await page.getByRole('option', { name: file }).click();
    await page.keyboard.press('Escape');
  }
  await dialog(page).getByRole('button', { name: m.action_continue() }).click();
  // The wide step shows the first file; a phone lists them.
  await pickPages(page, 2);
  await dialog(page)
    .getByRole('button', { name: /mark scheme/ })
    .click();
  await page.setViewportSize({ height: 740, width: 360 });
  await pickPages(page, 1, 2, 3, 4);
  await dialog(page).getByRole('button', { name: m.action_back() }).click();
  await expect(pageSheet(page, 1)).toHaveCount(0);
  await expect(
    page.getByRole('button', { name: m.make_quiz_extract() })
  ).toBeEnabled({ timeout: 30_000 });
});

test("the browser's Back walks the dialog's steps", async ({ page }) => {
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('button', { name: m.dashboard_make_quiz() })
    .click({ timeout: 30_000 });
  await pickExtract(page);
  await dialog(page)
    .getByRole('button', { name: m.file_choose() })
    .first()
    .click();
  await page.getByRole('option', { name: /Past paper 2025 P1\.pdf/ }).click();
  await page.keyboard.press('Escape');
  await dialog(page).getByRole('button', { name: m.action_continue() }).click();
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await expect(page).toHaveURL(/make=pages/);
  await page.goBack();
  await expect(page).toHaveURL(/make=files/);
  await expect(
    dialog(page).getByRole('button', {
      name: m.make_quiz_remove_file({ name: 'Past paper 2025 P1.pdf' }),
    })
  ).toBeVisible();
  await page.goForward();
  await expect(pageSheet(page, 2)).toHaveAttribute('aria-pressed', 'true');
  await page.goBack();
  await page.goBack();
  await expect(dialog(page)).toHaveCount(0);
});

test('Back keeps the picks of files left in', async ({ page }) => {
  await page.goto(
    '/workspaces/ws_bio?make=pages&paper=f_paper_2025&answers=f_paper_scheme'
  );
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await page.getByRole('button', { name: m.action_back() }).click();
  await dialog(page)
    .getByRole('button', {
      name: m.make_quiz_remove_file({
        name: 'Past paper 2025 P1 mark scheme.pdf',
      }),
    })
    .click();
  await dialog(page).getByRole('button', { name: m.action_continue() }).click();
  await expect(pageSheet(page, 2)).toHaveAttribute('aria-pressed', 'true');
  await expect(
    page.getByRole('button', { name: m.make_quiz_extract() })
  ).toBeEnabled();
});

test('cancelling the questions found goes back to the picks', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio?make=pages&paper=f_paper_2025');
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await extract(page);
  await expect(
    page.getByRole('heading', { name: m.make_quiz_found_title({ count: 12 }) })
  ).toBeVisible({ timeout: 30_000 });
  await dialog(page).getByRole('button', { name: m.action_cancel() }).click();
  await expect(pageSheet(page, 2)).toHaveAttribute('aria-pressed', 'true', {
    timeout: 30_000,
  });
});

test('credits short of the questions found offer the ones they afford', async ({
  page,
}) => {
  await page.addInitScript(() =>
    localStorage.setItem('capy:mock-quiz-credits', '21')
  );
  await page.goto('/workspaces/ws_bio?make=pages&paper=f_paper_2025');
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await extract(page);
  await expect(
    dialog(page).getByText(m.make_quiz_enough({ count: 5 }))
  ).toBeVisible({ timeout: 30_000 });
  await dialog(page)
    .getByRole('button', { name: m.make_quiz_make_count({ count: 5 }) })
    .click();
  await expect(page.getByTestId('source-transfer-panel')).toBeVisible();
});

test('an answer file that failed to read is named, and the run goes on', async ({
  page,
}) => {
  await page.goto(
    '/workspaces/ws_bio?make=pages&paper=f_paper_2025&answers=f_scheme_unread'
  );
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await extract(page);
  await expect(
    dialog(page).getByText(
      m.make_quiz_found_unread({ names: 'Unreadable mark scheme.pdf' })
    )
  ).toBeVisible({ timeout: 30_000 });
});

test('an edit on the page reaches the question list', async ({ page }) => {
  await page.goto('/workspaces/ws_bio?make=pages&paper=f_paper_2025');
  await pageSheet(page, 2).click({ timeout: 30_000 });
  await extract(page);
  await confirmQuestions(page);
  await page
    .getByRole('button', { name: m.make_quiz_open_quiz() })
    .click({ timeout: 60_000 });
  await expect(page.locator('[data-question-row]')).toHaveCount(12, {
    timeout: 40_000,
  });
  await page.locator('[data-question-row]').nth(1).click();
  await page
    .getByRole('region', { name: m.quiz_editor_question({ number: 2 }) })
    .getByRole('button', { name: /State the function/ })
    .click();
  await page.keyboard.type(' Name it.');
  // The rail holds numbers; its outline lists each question's text (Canvas's
  // rail, Epo 2026-11-15).
  await page.getByRole('button', { name: m.quiz_editor_navigator() }).click();
  // The outline, not the hidden quiz's tip, which is a dialog too.
  const outline = page
    .getByRole('dialog')
    .filter({ hasText: m.quiz_editor_questions({ count: 12 }) });
  await expect(outline.getByRole('button').nth(1)).toContainText('Name it.');
});

test('a failed run says so in the panel and goes back to the pages', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio?make=pages&paper=f_paper_fails');
  await pageSheet(page, 1).click({ timeout: 30_000 });
  await extract(page);
  await confirmQuestions(page);
  await page
    .getByRole('button', { name: m.make_quiz_try_again() })
    .click({ timeout: 30_000 });
  await expect(pageSheet(page, 1)).toBeVisible({ timeout: 30_000 });
});

test('a run takes at most 30 pages', async ({ page }) => {
  await page.goto('/workspaces/ws_bio?make=pages&paper=f_paper_long');
  await expect(pageSheet(page, 60)).toBeAttached({ timeout: 30_000 });
  await pickPages(page, ...Array.from({ length: 30 }, (_, i) => i + 1));
  await expect(page.getByText(m.make_quiz_at_cap())).toBeVisible();
  await pageSheet(page, 31).click({ force: true });
  await expect(pageSheet(page, 31)).toHaveAttribute('aria-pressed', 'false');
});

test('an uploaded paper is read first, and saved to Files hidden from members', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('button', { name: m.dashboard_make_quiz() })
    .click({ timeout: 30_000 });
  await pickExtract(page);
  // The question paper's Upload a file, the first field's.
  const chooser = page.waitForEvent('filechooser');
  await dialog(page)
    .getByRole('button', { name: m.make_quiz_upload_file() })
    .first()
    .click();
  await (await chooser).setFiles({
    buffer: emptyPdf(),
    mimeType: 'application/pdf',
    name: 'new paper.pdf',
  });
  // The upload closes the dialog by itself: the panel follows it until the pages
  // can open.
  await expect(dialog(page)).toHaveCount(0, { timeout: 30_000 });
  // One row at a time: the upload's while it reads, then the quiz's.
  const panel = page.getByTestId('source-transfer-panel');
  await expect(panel.getByText('new paper.pdf')).toBeVisible();
  await expect(panel.locator('[data-quiz-wait]')).toHaveCount(0);
  const choose = panel.getByRole('button', {
    name: m.make_quiz_make_action(),
  });
  await expect(choose).toBeVisible({ timeout: 30_000 });
  await expect(panel.locator('[data-transfer-status]')).toHaveCount(0);
  await choose.click();
  await expect(pageSheet(page, 1)).toBeVisible({ timeout: 30_000 });
  const saved = await page.evaluate(async () => {
    const files = await (await fetch('/api/workspaces/ws_bio/files')).json();
    return files.find((row: { name: string }) => row.name === 'new paper.pdf');
  });
  expect(saved).toMatchObject({ hidden: true, topicId: null });
});

test('a reload finds the waiting files, and Make quiz names one that never finished sending', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'capy.quiz.waits',
      JSON.stringify({
        owner: null,
        state: {
          waits: [
            {
              announced: true,
              answers: [],
              id: 'read',
              paper: [{ fileId: 'f_paper_2025', key: 'a', name: 'read.pdf' }],
              title: 'All read',
              workspaceId: 'ws_bio',
            },
            {
              announced: false,
              answers: [
                { fileId: 'f_paper_scheme', key: 'b', name: 'scheme.pdf' },
              ],
              id: 'lost',
              paper: [{ key: 'c', name: 'lost.pdf' }],
              title: 'Cut short',
              workspaceId: 'ws_bio',
            },
          ],
        },
      })
    );
  });
  await page.goto('/workspaces/ws_bio');
  // Both waits are through: the one that lost a file goes on with the file it read.
  const waits = page
    .getByTestId('source-transfer-panel')
    .locator('[data-quiz-wait=ready]');
  await expect(waits).toHaveCount(2, { timeout: 30_000 });
  const lost = m.source_import_file_error({
    name: 'lost.pdf',
    reason: m.source_transfer_not_added(),
  });
  await expect(waits.filter({ hasText: 'All read' })).not.toContainText(lost);
  const short = waits.filter({ hasText: 'Cut short' });
  await expect(short).toContainText(lost);
  await short.getByRole('button', { name: m.make_quiz_make_action() }).click();
  // Back on the files with the one still good, and the lost one named.
  await expect(page).toHaveURL(/make=files/);
  await expect(dialog(page).getByText(/mark scheme/)).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    dialog(page).getByText(
      m.make_quiz_some_files_failed({
        names: `lost.pdf (${m.source_transfer_not_added()})`,
      })
    )
  ).toBeVisible();
  await expect(
    dialog(page).getByRole('button', { name: m.action_continue() })
  ).toBeDisabled();
  await expect(waits).toHaveCount(1);
});

test('a reload finds the runs the panel follows, and forgets one the server no longer has', async ({
  page,
}) => {
  await page.addInitScript(() => {
    localStorage.setItem(
      'capy.quiz.runs',
      JSON.stringify({
        owner: null,
        state: {
          runs: [
            {
              answers: [],
              id: 'ex_alive',
              paper: ['p'],
              workspaceId: 'ws_bio',
            },
            { answers: [], id: 'ex_gone', paper: ['p'], workspaceId: 'ws_bio' },
          ],
        },
      })
    );
    // The mock's runs live in the page, so this one stands in for the server's.
    const real = window.fetch;
    window.fetch = (input, init) =>
      String(input instanceof Request ? input.url : input).endsWith(
        '/api/extractions/ex_alive'
      )
        ? Promise.resolve(
            Response.json({
              answered: 0,
              confirmed: 12,
              createdAt: '2026-11-05T10:00:00Z',
              id: 'ex_alive',
              recorded: 8,
              status: 'running',
              title: 'Still copying',
              workspaceId: 'ws_bio',
            })
          )
        : real(input, init);
  });
  await page.goto('/workspaces/ws_bio');
  const panel = page.getByTestId('source-transfer-panel');
  await expect(panel.getByText('Still copying')).toBeVisible({
    timeout: 30_000,
  });
  await expect(
    panel.getByText(m.make_quiz_panel_copying({ count: 8, total: 12 }))
  ).toBeVisible();
  await expect(
    panel.getByText(m.make_quiz_panel_heading({ count: 1, done: 0 }))
  ).toBeVisible({ timeout: 30_000 });
  await expect
    .poll(() => page.evaluate(() => localStorage.getItem('capy.quiz.runs')))
    .not.toContain('ex_gone');
});

test('a toast that opens other files replaces the dialog already open', async ({
  page,
}) => {
  await page.addInitScript(() => {
    if (sessionStorage.getItem('seeded')) return;
    sessionStorage.setItem('seeded', '1');
    localStorage.setItem(
      'capy.quiz.waits',
      JSON.stringify({
        owner: null,
        state: {
          waits: [
            {
              announced: false,
              answers: [],
              id: 'read',
              paper: [{ fileId: 'f_paper_2024', key: 'a', name: 'other.pdf' }],
              title: 'Other paper',
              workspaceId: 'ws_bio',
            },
          ],
        },
      })
    );
  });
  await page.goto('/workspaces/ws_bio?make=files&paper=f_paper_2025');
  await expect(dialog(page).getByText(/2025/).first()).toBeVisible({
    timeout: 30_000,
  });
  await page
    .locator('[data-toast] button', { hasText: m.make_quiz_make_action() })
    .click({ timeout: 30_000 });
  await expect(page).toHaveURL(/make=pages&paper=f_paper_2024/);
  await expect(dialog(page).getByRole('group', { name: /2024/ })).toBeVisible({
    timeout: 30_000,
  });
  await expect(dialog(page).getByText(/2025/)).toHaveCount(0);
});

for (const [name, width, height] of [
  ['a laptop', 1280, 720],
  ['a phone', 360, 740],
] as const) {
  test(`the file menus keep their last file on the screen on ${name}`, async ({
    page,
  }) => {
    await page.setViewportSize({ height, width });
    await page.goto('/workspaces/ws_bio?make=files');
    await page.addStyleTag({
      content: '[data-testid=mock-scenario-panel] { display: none }',
    });
    await pickExtract(page);
    await dialog(page)
      .getByRole('button', { name: m.file_choose() })
      .first()
      .click({ timeout: 30_000 });
    await page.getByRole('option').last().click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('option')).toHaveCount(0);
    await dialog(page)
      .getByRole('button', { name: m.file_choose() })
      .last()
      .click();
    await page.getByRole('option').last().click();
    await page.keyboard.press('Escape');
    await expect(page.getByRole('option')).toHaveCount(0);
  });
}

test('several question files share the 30 pages, and the list divides them from the answers', async ({
  page,
}) => {
  await page.goto(
    '/workspaces/ws_bio?make=pages&paper=f_paper_2025%2Cf_paper_2024&answers=f_paper_scheme'
  );
  const list = dialog(page).getByRole('navigation');
  await expect(list.getByText(m.make_quiz_section_questions())).toBeVisible({
    timeout: 30_000,
  });
  await expect(list.getByText(m.make_quiz_section_answers())).toBeVisible();
  await pageSheet(page, 1).click();
  await list.getByRole('button', { name: /Past paper 2024/ }).click();
  await pageSheet(page, 1).click();
  await expect(
    page.getByText(m.make_quiz_pages_selected({ count: 2, max: 30 }))
  ).toBeVisible();
});

// A popover is portaled out of its dialog, whose scroll lock would cancel the wheel.
test('the file menu scrolls with the wheel, names only a read file and greys out one still being read', async ({
  page,
}) => {
  await page.goto('/workspaces/ws_bio');
  await page
    .getByRole('button', { name: m.dashboard_make_quiz() })
    .first()
    .click({ timeout: 60_000 });
  await pickExtract(page);
  await dialog(page).getByText(m.file_choose()).first().click();
  const list = page.locator(
    '[data-radix-popper-content-wrapper] .overflow-y-auto'
  );
  await expect(list.getByRole('option').first()).toBeVisible();
  // A file read names only itself; one still being read is greyed out and
  // says so (Epo 2026-11-12), so picking it can't close the dialog.
  await expect(
    list
      .getByRole('option', { disabled: false })
      .getByText(m.make_quiz_reading_pages())
  ).toHaveCount(0);
  await expect(
    list.getByRole('option', { name: /Biology notes - pending/ })
  ).toBeDisabled();

  await list.hover();
  await page.mouse.wheel(0, 240);
  await expect
    .poll(() => list.evaluate((element) => element.scrollTop))
    .toBeGreaterThan(0);
});
