import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import { expectErrorSurface } from '../helpers/errors';
import { skipWhileFilesViewOnly } from '../helpers/filesViewOnly';
import { showPanelView } from '../helpers/panelView';
import { openWorkspaceSettings } from '../helpers/workspace';
import { m } from '../i18n';

declare global {
  interface Window {
    /** The tags of the events the host sent to Sentry (the test's client). */
    sentryTags?: Record<string, unknown>[];
  }
}

async function openWorkspace(page: Page) {
  await page.goto('/workspaces/ws_bio');
  await expect(
    page.getByRole('heading', { exact: true, name: 'Biology 101' })
  ).toBeVisible({ timeout: 30_000 });
}

async function openFile(page: Page, name: string) {
  await showPanelView(page, m.workspace_tab_files());
  await page.getByRole('link', { exact: true, name }).click();
}

for (const kind of ['text', 'csv', 'image'] as const) {
  test(`${kind} preview retries the same signed URL and recovers`, async ({
    page,
    baseURL,
  }) => {
    const url = `${baseURL}/__preview-retry/${kind}`;
    await openWorkspace(page);
    await page.evaluate(
      async ({ kind, url }) => {
        const browserPath = '/src/mocks/browser.ts';
        const mswPath = '/node_modules/msw/lib/core/index.mjs';
        const { worker } = await import(browserPath);
        const { http, HttpResponse } = await import(mswPath);
        let ready = false;
        window.addEventListener('preview-retry-enable', () => {
          ready = true;
        });
        worker.use(
          http.get(url, () => {
            performance.mark('preview-download');
            if (!ready) return new HttpResponse(null, { status: 503 });
            return new HttpResponse(
              kind === 'image'
                ? '<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" fill="green"/></svg>'
                : 'Recovered preview',
              {
                headers: {
                  'Content-Type':
                    kind === 'image' ? 'image/svg+xml' : 'text/plain',
                },
              }
            );
          }),
          http.get(`/api/files/mock-preview-${kind}/links`, () => {
            performance.mark('preview-links');
            // An unexpired link, as the gateway sends: the view takes the
            // read its route started instead of reading again.
            return HttpResponse.json({
              expiresAt: new Date(Date.now() + 60_000).toISOString(),
              url,
            });
          })
        );
      },
      { kind, url }
    );
    await openFile(
      page,
      kind === 'text'
        ? 'Edit source error.txt'
        : `Broken preview.${kind === 'image' ? 'png' : 'csv'}`
    );
    const error = await expectErrorSurface(page, 'panel', undefined, 30_000);
    await page.evaluate(() =>
      window.dispatchEvent(new Event('preview-retry-enable'))
    );
    await error
      .getByRole('button', { exact: true, name: m.error_action_retry() })
      .click();
    await expect(error).toHaveCount(0);
    if (kind === 'image') {
      await expect(
        page.getByRole('img', { exact: true, name: 'Broken preview.png' })
      ).toBeVisible();
    } else {
      await expect(
        page.getByText('Recovered preview', { exact: true })
      ).toBeVisible();
    }
    expect(
      await page.evaluate(
        () => performance.getEntriesByName('preview-download').length
      )
    ).toBeGreaterThanOrEqual(2);
    expect(
      await page.evaluate(
        () => performance.getEntriesByName('preview-links').length
      )
    ).toBe(2);
  });
}

test('Office retry recovers from both link and parser failures', async ({
  page,
  baseURL,
}) => {
  const url = `${baseURL}/__preview-retry/workbook`;
  await openWorkspace(page);
  await page.evaluate(
    async ({ url, workbook }) => {
      const browserPath = '/src/mocks/browser.ts';
      const mswPath = '/node_modules/msw/lib/core/index.mjs';
      const { worker } = await import(browserPath);
      const { http, HttpResponse } = await import(mswPath);
      let stage = 0;
      window.addEventListener('office-retry-stage', (event) => {
        stage = (event as CustomEvent<number>).detail;
      });
      worker.use(
        http.get(url, () => {
          performance.mark('office-download');
          return new HttpResponse(
            stage === 1 ? 'Invalid workbook bytes' : new Uint8Array(workbook)
          );
        }),
        http.get('/api/files/mock-preview-xlsx/links', () =>
          stage === 0
            ? HttpResponse.json(
                { detail: 'Links unavailable' },
                { status: 503 }
              )
            : // No SHA-256: the device copy is never read or kept.
              HttpResponse.json({
                expiresAt: new Date(Date.now() + 60_000).toISOString(),
                url,
              })
        )
      );
    },
    { url, workbook: [...readFileSync('e2e/fixtures/files/basic/grades.xlsx')] }
  );
  await openFile(page, 'Office session error.xlsx');
  const error = await expectErrorSurface(page, 'panel', 'sheet', 30_000);
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('office-retry-stage', { detail: 1 }))
  );
  await error
    .getByRole('button', { exact: true, name: m.error_action_retry() })
    .click();
  await expect
    .poll(() =>
      page.evaluate(
        () => performance.getEntriesByName('office-download').length
      )
    )
    .toBe(1);
  await expect(error).toBeVisible({ timeout: 30_000 });
  await page.evaluate(() =>
    window.dispatchEvent(new CustomEvent('office-retry-stage', { detail: 2 }))
  );
  await error
    .getByRole('button', { exact: true, name: m.error_action_retry() })
    .click();
  // The workbook opened: its sheet tabs and the drawn sheet.
  const frame = page.frameLocator('iframe[src*="office-runtime"]');
  await expect(frame.getByRole('tab').first()).toBeVisible({ timeout: 30_000 });
  await expect(frame.locator('canvas').first()).toBeVisible();
  await expect(error).toHaveCount(0);
  expect(
    await page.evaluate(
      () => performance.getEntriesByName('office-download').length
    )
  ).toBe(2);
});

test('workspace statistics and indexing share a recoverable inline error', async ({
  page,
}) => {
  await openWorkspace(page);
  await page.evaluate(async () => {
    const browserPath = '/src/mocks/browser.ts';
    const mswPath = '/node_modules/msw/lib/core/index.mjs';
    const { worker } = await import(browserPath);
    const { http, HttpResponse } = await import(mswPath);
    worker.use(
      http.get('/api/workspaces/ws_bio/stats', () =>
        HttpResponse.json({ detail: 'Statistics unavailable' }, { status: 503 })
      )
    );
  });
  await openWorkspaceSettings(page);
  const settings = page.getByRole('dialog', { name: m.workspace_settings() });
  await settings
    .getByRole('tab', { exact: true, name: m.workspace_stats_title() })
    .click();
  // A dialog shows the inline error, never the page one (Epo 2026-10-19).
  const error = await expectErrorSurface(page, 'inline', undefined, 30_000);
  await settings
    .getByRole('tab', { exact: true, name: m.workspace_indexing() })
    .click();
  await expect(error).toBeVisible();
  // The error replaces the whole tab, as on Statistics.
  await expect(
    settings.getByRole('switch', { name: m.workspace_auto_process() })
  ).toHaveCount(0);
  await page.evaluate(async () => {
    const browserPath = '/src/mocks/browser.ts';
    const { worker } = await import(browserPath);
    worker.resetHandlers();
  });
  await error
    .getByRole('button', { exact: true, name: m.error_action_retry() })
    .click();
  await expect(error).toHaveCount(0);
  await settings
    .getByRole('tab', { exact: true, name: m.workspace_stats_title() })
    .click();
  await expect(
    settings.getByText(m.stats_average_score(), { exact: true })
  ).toBeVisible();
});

test('User scenarios opens errors in the actual workspace', async ({
  page,
}) => {
  await openWorkspace(page);
  const panel = page.getByTestId('mock-scenario-panel');
  await panel.locator('summary').click();
  await panel
    .getByRole('button', { exact: true, name: 'Broken preview.txt' })
    .click();
  await expect(page).toHaveURL(
    /\/workspaces\/ws_bio\?file=mock-preview-text-load(&view=\w+)?$/
  );
  await expect(page.getByRole('dialog')).toHaveCount(0);
  const error = await expectErrorSurface(page, 'panel', 'text', 30_000);
  const retry = error.getByRole('button', {
    exact: true,
    name: m.error_action_retry(),
  });
  await expect(retry).toHaveAttribute('data-variant', 'ghost-hover');
  await expect(retry.locator(':scope > svg')).toBeVisible();
});

test('User scenarios opens seeded material errors in the workspace and survives reload', async ({
  page,
}) => {
  // Three materials and a reload: 44 s on a usual CI machine, past 60 s on a slow one.
  test.slow();
  await openWorkspace(page);
  const panel = page.getByTestId('mock-scenario-panel');
  // An editor's diagram opens in the split editor, which marks the blamed line
  // and shows no message (Epo 2026-10-09, 2026-11-04).
  const blamedLine = page.locator('.cm-error-line');
  for (const [label, id, shown] of [
    [
      'Material load error',
      'mock-material-load',
      page.getByText(m.error_file_title(), { exact: true }),
    ],
    [
      'Unreadable material',
      'mock-material-unreadable',
      page.getByText(m.material_decode_title(), { exact: true }),
    ],
    ['Broken diagram', 'mock-material-diagram', blamedLine],
  ] as const) {
    await panel.locator('summary').click();
    await panel.getByRole('button', { exact: true, name: label }).click();
    await expect(page).toHaveURL(
      new RegExp(`/workspaces/ws_bio\\?material=${id}(&view=\\w+)?$`)
    );
    await expect(page.getByRole('dialog')).toHaveCount(0);
    await expect(shown).toBeVisible({ timeout: 30_000 });
  }
  await page.reload();
  await expect(blamedLine).toHaveText('  A[Unclosed node', { timeout: 30_000 });
});

test('PDF annotation load toast shows before the PDF loads', async ({
  page,
  context,
}) => {
  let releasePdf: () => void;
  const pdfReady = new Promise<void>((resolve) => {
    releasePdf = resolve;
  });
  await context.route(
    'https://raw.githubusercontent.com/mozilla/pdf.js/**',
    async (route) => {
      await pdfReady;
      await route.fulfill({
        contentType: 'application/pdf',
        headers: { 'access-control-allow-origin': '*' },
        path: 'e2e/fixtures/files/basic/digital.pdf',
      });
    }
  );
  await openWorkspace(page);
  const panel = page.getByTestId('mock-scenario-panel');
  await panel.locator('summary').click();
  await panel
    .getByRole('button', { exact: true, name: 'Annotation load error.pdf' })
    .click();
  await expect(panel).toHaveAttribute('data-scenario-status', 'ready');
  const canvas = page.locator('[data-page="1"] canvas');
  const toast = page.locator('[data-toast]').filter({
    hasText: m.pdf_annotations_failed(),
  });
  await expect(toast).toHaveCount(1, { timeout: 15_000 });
  await expect(canvas).toHaveCount(0);
  releasePdf!();
  await expect(canvas).toBeVisible();
  // The toast is the one alert: no strip on the PDF repeats it.
  await expect(
    page.getByRole('alert').filter({
      hasText: m.pdf_annotations_failed(),
    })
  ).toHaveCount(1);
  await expect(
    page.getByRole('button', { exact: true, name: m.pdf_pen() })
  ).toBeDisabled();
});

// Q710 C: an XLSX face that fails to download keeps the sheet drawing with the
// browser's font and shows nothing; the family reaches the host, which reports
// it to Sentry (reportOfficeFontFailure).
for (const mode of ['view', 'edit'] as const) {
  test(`an XLSX face that fails to load in ${mode} reaches Sentry`, async ({
    page,
  }) => {
    if (mode === 'edit') skipWhileFilesViewOnly();
    // The faces fail once the test's Sentry client listens: e2e has no DSN.
    let listen: () => void;
    const listening = new Promise<void>((resolve) => {
      listen = resolve;
    });
    await page.context().route('**/*.ttf.zst', async (route) => {
      await listening;
      await route.abort();
    });
    await page.goto(
      `/workspaces/ws_bio?file=bio-office-xlsx${mode === 'edit' ? '&mode=edit' : ''}`
    );
    await page.evaluate(async () => {
      const sentryPath = '/node_modules/@sentry/react/build/esm/index.js';
      const Sentry = await import(sentryPath);
      window.sentryTags = [];
      // Sentry keeps its client on a global per SDK version, so the app's
      // captureException reaches this one; it keeps the tags and sends nothing.
      Sentry.init({
        beforeSend: (event: { tags?: Record<string, unknown> }) => {
          window.sentryTags?.push(event.tags ?? {});
          return null;
        },
        defaultIntegrations: false,
        dsn: 'https://e2e@sentry.invalid/1',
        sendClientReports: false,
      });
    });
    listen!();
    const frame = page.frameLocator('iframe[src*="office-runtime"]');
    await expect(frame.locator('canvas').first()).toBeVisible({
      timeout: 60_000,
    });
    // course-guide.xlsx is set in Arial.
    await expect
      .poll(() => page.evaluate(() => window.sentryTags), {
        timeout: 30_000,
      })
      .toContainEqual({ component: 'office-font', family: 'Arial' });
    await expect(frame.locator('canvas').first()).toBeVisible();
  });
}
