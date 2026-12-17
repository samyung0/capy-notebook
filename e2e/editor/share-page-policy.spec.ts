import { expect, type Page, test } from '@playwright/test';

// The pages the site Worker renders run under an enforced script policy
// (vite-image-policy.ts pagePolicy, workers/site/handler.ts): scripts only
// from the app and named hosts, never inline. A shared note's formulas render
// on the server and its islands hydrate, and a shared quiz or flashcard set
// hydrates whole, with nothing the policy blocks.

const NOTE = '/share/notes/nt_shared.mswSignature0000';
const SPACES = /\s+/;

/** What the enforced policy blocks on `page`; the image policy only reports. */
async function blockedOn(page: Page) {
  await page.addInitScript(() => {
    const blocked: string[] = [];
    Object.assign(window, { policyBlocked: blocked });
    document.addEventListener(
      'securitypolicyviolation',
      (event) => {
        if (event.disposition === 'enforce')
          blocked.push(
            `${event.effectiveDirective} ${event.blockedURI} ${event.sourceFile}:${event.lineNumber}:${event.columnNumber} ${event.sample}`
          );
      },
      true
    );
  });
  return () =>
    page.evaluate(
      () => (window as unknown as { policyBlocked: string[] }).policyBlocked
    );
}

const scriptSources = (policy = '') =>
  policy
    .split(';')
    .map((directive) => directive.trim().split(SPACES))
    .find(([name]) => name === 'script-src')
    ?.slice(1);

test('a shared note with formulas hydrates its islands under the script policy', async ({
  page,
}) => {
  const blocked = await blockedOn(page);
  const errors: string[] = [];
  page.on('pageerror', (error) => errors.push(error.message));
  page.on('console', (message) => {
    if (message.type() === 'error' && message.text().includes('hydrat'))
      errors.push(message.text());
  });
  const response = await page.goto(NOTE);
  const sources = scriptSources(response?.headers()['content-security-policy']);
  expect(sources).toContain("'self'");
  expect(sources).not.toContain("'unsafe-inline'");
  expect(sources).not.toContain("'unsafe-eval'");
  // Formulas are the server's static markup.
  await expect(page.locator('.ML__latex').first()).toBeVisible();
  // Islands: the diagram draws (once near the screen), the embedded quiz's
  // formula runs MathLive and the interactive block's frame runs its snippet.
  await page
    .locator('[data-island="mermaid"]')
    .first()
    .scrollIntoViewIfNeeded();
  await expect(page.locator('[data-island="mermaid"] svg').first()).toBeVisible(
    { timeout: 30_000 }
  );
  await expect(
    page.locator('[data-island="embed"] [data-math-preview] .ML__latex').first()
  ).toBeAttached({ timeout: 30_000 });
  await expect(
    page.frameLocator('[data-island="html"] iframe').locator('#snippet-ready')
  ).toBeVisible({ timeout: 30_000 });
  const outline = page.getByRole('navigation', { name: 'On this page' });
  await outline.getByRole('link', { name: 'Interactive films' }).click();
  await expect(outline.locator('[aria-current]')).toHaveText(
    'Interactive films'
  );
  const film = page.locator('[data-film-id="f_bio_film_shapes_video"]');
  await film.evaluate((el) => el.scrollIntoView({ block: 'center' }));
  await expect(film.locator('video')).toBeVisible({ timeout: 45_000 });
  await outline.getByRole('link', { name: 'Cell models' }).click();
  const picture = page.locator('[data-island="media"] img').first();
  await expect(picture).toBeVisible();
  await expect(picture).toHaveJSProperty('complete', true);
  await expect(page.locator('[data-island="figure"] svg')).toHaveCount(2);
  await expect(page.locator('[data-island="figure"]')).toHaveCount(3);
  await expect(
    page.locator('[data-island="figure"] canvas').first()
  ).toBeAttached();
  expect(errors).toEqual([]);
  expect(await blocked()).toEqual([]);
});

test('a narrow shared note can navigate its outline and flip embedded cards', async ({
  page,
}) => {
  await page.setViewportSize({ height: 780, width: 360 });
  await page.goto(NOTE);
  await expect(page.getByRole('link', { name: 'Sign in' })).toBeInViewport();
  const theme = page.locator('[data-public-theme-toggle]');
  await theme.hover();
  await expect(theme).not.toHaveCSS('background-color', 'rgba(0, 0, 0, 0)');
  await theme.click();
  await expect(page.locator('html')).toHaveAttribute('data-theme', 'mocha');
  const outline = page.getByRole('navigation', { name: 'On this page' });
  const toggle = outline.getByRole('button');
  const links = outline.locator('#reader-links');
  await expect(links).toHaveJSProperty('inert', true);
  await toggle.press('Enter');
  await expect(toggle).toHaveAttribute('aria-expanded', 'true');
  await expect(links).toHaveJSProperty('inert', false);
  await outline.getByRole('link', { name: 'Organelle overview' }).click();
  await expect(toggle).toHaveAttribute('aria-expanded', 'false');
  await expect(links).toHaveCSS('height', '0px');
  await expect(
    page.getByRole('heading', { name: 'Organelle overview' })
  ).toBeInViewport();
  const cards = page
    .locator('[data-island="embed"] [data-content-surface="flashcards"]')
    .first();
  await cards
    .getByRole('button', { name: 'Show answer' })
    .click({ timeout: 30_000 });
  await expect(
    cards.getByText('Stores DNA and controls the cell')
  ).toBeVisible();
});

// Each kind loads its own page code; the quiz's first question has a formula.
for (const { kind, math, path } of [
  { kind: 'quiz', math: true, path: '/share/quizzes/qz_shared' },
  { kind: 'flashcard set', math: false, path: '/share/flashcards/dk_shared' },
])
  test(`a shared ${kind} hydrates under the script policy`, async ({
    page,
  }) => {
    const blocked = await blockedOn(page);
    await page.goto(`${path}.mswSignature0000`);
    await expect(page.locator('html')).toHaveAttribute('data-hydrated', '', {
      timeout: 30_000,
    });
    // MathLive draws the quiz's formulas.
    if (math) {
      const nav = page.getByRole('navigation', { name: 'On this page' });
      await page.setViewportSize({ height: 800, width: 800 });
      await nav.getByRole('button').click();
      await nav.locator('a[href="#question-6"]').click();
      const question = page.locator('#question-6');
      await expect(question).toBeInViewport();
      const paper = await page
        .locator('.reader')
        .evaluate((el) => getComputedStyle(el).backgroundColor);
      await expect(
        question.locator('[data-matching-grid] .sticky').first()
      ).toHaveCSS('background-color', paper);
      await page.setViewportSize({ height: 800, width: 1280 });
      await expect(nav.getByRole('link').first()).toBeVisible();
      await expect(nav.locator('[aria-current]')).toHaveAttribute(
        'href',
        '#question-6'
      );
      await expect(
        page.locator('[data-math-preview] .ML__latex').first()
      ).toBeAttached();
    }
    expect(await blocked()).toEqual([]);
  });

test('a workspace summary runs its page script under the script policy', async ({
  page,
}) => {
  const blocked = await blockedOn(page);
  await page.goto('/w/ws_bio.WsDtCIGPdoZOSZL0');
  // The page script points the file icons at the sprite.
  await expect(
    page.locator('use[data-file-icon][href]').first()
  ).toBeAttached();
  const preview = page.locator('.summary-thumb img').first();
  await expect(preview).toBeVisible();
  await preview.evaluate((image: HTMLImageElement) => image.decode());
  await page.getByRole('button', { name: 'Expand all topics' }).click();
  await expect(page.getByText('Osmosis notes.txt')).toBeVisible();
  await page.getByRole('button', { name: 'Collapse all topics' }).click();
  await expect(page.getByText('Osmosis notes.txt')).toBeHidden();
  await page.locator('summary').filter({ hasText: 'Cell structure' }).click();
  const cellTopic = page
    .locator('details')
    .filter({ hasText: 'Cell structure.pdf' });
  await expect(cellTopic.getByText('Lecture notes — the cell')).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Quizzes' })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Flashcards' })).toBeVisible();
  // Analytics loads after first paint.
  await page.waitForLoadState('networkidle');
  expect(await blocked()).toEqual([]);
});
