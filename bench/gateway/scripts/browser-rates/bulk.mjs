// Bulk actions on a selection: Trash > Select all > Restore, and Files >
// Select all > Delete. Each item is its own request, run one after another
// (useFileSelection.run), and each success invalidates the lists.
import { writeFileSync } from 'node:fs';
import { chromium, devices, initScript, networkIdle, record, sleep } from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const outDir = process.env.OUT ?? 'results';

async function bulk(browser, name, url, actionName, confirm) {
  const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { height: 900, width: 1440 } });
  await context.addInitScript(initScript);
  const page = await context.newPage();
  const t0 = Date.now();
  const rec = record(page, t0);
  const marks = {};
  await page.goto(base + url);
  await networkIdle(rec, 3500, 45_000);
  marks.loadEnd = Date.now() - t0;
  rec.state.phase = 'use';
  await page.getByRole('button', { name: /^Select / }).first().click();
  await sleep(500);
  await page.getByRole('button', { name: 'Select all' }).first().click();
  await networkIdle(rec, 2500, 120_000);
  const count = await page.getByText(/\d+ selected/).first().textContent().catch(() => '?');
  marks.selected = Date.now() - t0;
  await page.getByRole('button', { name: actionName, exact: true }).first().click();
  if (confirm) {
    await sleep(800);
    await page.getByRole('dialog').getByRole('button', { name: confirm, exact: true }).click();
  }
  await networkIdle(rec, 4000, 600_000);
  marks.useEnd = Date.now() - t0;
  const stream = (await page.evaluate(() => window.__stream)).map((s) => ({ at: s.at - t0, matched: s.matched, requested: s.requested - t0, ws: s.ws }));
  writeFileSync(`${outDir}/${name}.json`, JSON.stringify({ count, errors: [], marks, misses: [], name, rows: rec.rows, stream, url }, null, 1));
  console.log(name, count, 'requests', rec.rows.length);
  await context.close();
}

const browser = await chromium.launch();
await bulk(browser, 'bulk-trash-restore', '/files?tab=trash', 'Restore');
await bulk(browser, 'bulk-files-delete', '/files', 'Delete', 'Delete');
await browser.close();
