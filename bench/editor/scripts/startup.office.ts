import { expect, type Page, test } from '@playwright/test';
import { m } from '../../../e2e/i18n';
import { PERF_WORKSPACE_ID } from '../../../src/mocks/perfSeed';

const path = (file: string) =>
  `/workspaces/${PERF_WORKSPACE_ID}?file=bio-office-${file}`;

async function open(page: Page, url: string) {
  await page.goto(url, { waitUntil: 'commit' });
  await page.waitForFunction(
    () => performance.getEntriesByName('capy:office:ready').length > 0,
    null,
    { timeout: 45_000 }
  );
  const viewer = page.locator('iframe[src*="office-runtime.html"]');
  await expect(viewer).toHaveCount(1);
  await expect(viewer).toBeVisible();
  return viewer;
}

for (const format of ['docx', 'pptx', 'xlsx']) {
  test(`Office entry keeps the ${format} browsing context`, async ({
    page,
  }) => {
    const navigations: string[] = [];
    page.on('framenavigated', (frame) => {
      if (frame.url().includes('/office-runtime.html'))
        navigations.push(frame.url());
    });
    await page.addInitScript(() => {
      if (window !== top) return;
      const start = new MutationObserver(() => {
        const frame = document.querySelector<HTMLIFrameElement>(
          'body > iframe[hidden]'
        );
        if (!frame?.src.includes('/office-runtime.html')) return;
        frame.dataset.early = 'true';
        performance.mark('test:frame-start');
        start.disconnect();
      });
      start.observe(document, { childList: true, subtree: true });
    });
    const viewer = await open(page, path(format) + '&office=' + format);
    await expect(viewer).toHaveAttribute('data-early', 'true');
    expect(navigations).toHaveLength(1);
    const counts = await page.evaluate(() => ({
      early: performance.getEntriesByName('test:frame-start')[0]?.startTime,
      opened: performance.getEntriesByName('capy:office:open')[0]?.startTime,
      loads: performance.getEntriesByName('capy:office:load-posted').length,
    }));
    expect(counts.early).toBeLessThan(counts.opened);
    expect(counts.loads).toBe(1);
  });
}

test('the standalone viewer can initialize while the app entry is still in flight', async ({
  page,
}) => {
  let resume!: () => void;
  const gate = new Promise<void>((resolve) => {
    resume = resolve;
  });
  await page.route('**/assets/main-*.js', async (route) => {
    if (route.request().frame() === page.mainFrame()) await gate;
    await route.continue();
  });
  await page.addInitScript(() => {
    window.addEventListener('message', (event) => {
      if (event.data?.type === 'initialized') performance.mark('test:greeting');
    });
  });
  await page.goto('/files/standalone-office-docx?office=docx', {
    waitUntil: 'commit',
  });
  try {
    await page.waitForFunction(
      () => performance.getEntriesByName('test:greeting').length === 1,
      null,
      { timeout: 20_000 }
    );
    await expect(page.locator('body > iframe[hidden]')).toHaveCount(1);
    expect(
      await page.evaluate(
        () => performance.getEntriesByName('capy:office:open').length
      )
    ).toBe(0);
  } finally {
    resume();
  }
  await page.waitForFunction(
    () => performance.getEntriesByName('capy:office:ready').length > 0,
    null,
    { timeout: 45_000 }
  );
  expect(
    await page.evaluate(
      () => performance.getEntriesByName('test:greeting').length
    )
  ).toBe(1);
});

test('Office entry trusts the file row over a stale format hint', async ({
  page,
}) => {
  const viewer = await open(page, path('xlsx') + '&office=pptx');
  await expect(viewer).toHaveAttribute('src', /format=xlsx/);
});

test('Office entry opens an old link with ordinary iframe mounting', async ({
  page,
}) => {
  await page.addInitScript(() =>
    Object.defineProperty(Element.prototype, 'moveBefore', { value: undefined })
  );
  await page.setViewportSize({ width: 360, height: 740 });
  const viewer = await open(page, path('docx'));
  await expect(viewer).toHaveAttribute('src', /format=docx/);
});

test('Canvas opens directly from an unhinted workbook and releases its viewer', async ({
  page,
}) => {
  const viewer = await open(page, path('xlsx'));
  await expect(viewer).toHaveAttribute('src', /format=xlsx/);
  const link = page.locator(
    '[data-workspace-file-tree] a[href*="file=bio-office-docx&"]'
  );
  await expect(link).toHaveAttribute('href', /[?&]office=docx(&|$)/);
  await page
    .getByRole('button', { exact: true, name: m.workspace_section_canvas() })
    .click();
  await expect(
    page.locator('[data-workspace-canvas] .capy-board').first()
  ).toBeVisible({ timeout: 30_000 });
  await expect(viewer).toHaveCount(0);
});

test('Office entry reuses Word pages after the layout is stored', async ({
  page,
}) => {
  const url = path('docx-long') + '&office=docx';
  await open(page, url);
  await expect
    .poll(
      () =>
        page.evaluate(async () => {
          const cache = await caches.open('capy-source-bytes');
          // keepPages writes the payload first, then settles the device budget.
          const response = await cache.match('/capy-source-cache/index.json');
          const index = (await response?.json()) as
            { entries: { key: string }[] } | undefined;
          return index?.entries.some(({ key }) => key.startsWith('pages/'));
        }),
      { timeout: 30_000 }
    )
    .toBe(true);
  await page.goto('about:blank');
  const viewer = await open(page, url);
  expect(
    await page.evaluate(
      () => performance.getEntriesByName('capy:office:kept-read').length
    )
  ).toBe(1);
  const frame = await viewer.elementHandle().then((el) => el?.contentFrame());
  expect(
    await frame?.evaluate(
      () => performance.getEntriesByName('capy:office:kept').length
    )
  ).toBe(1);
});
