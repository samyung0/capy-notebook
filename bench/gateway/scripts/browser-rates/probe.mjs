// Loads one URL, prints its /api/* requests and the page's interactive
// elements, and saves a screenshot: for finding selectors.
import { writeFileSync } from 'node:fs';
import { chromium, devices, initScript, networkIdle, record } from './core.mjs';

const [, , path, out = 'probe'] = process.argv;
const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const browser = await chromium.launch();
const context = await browser.newContext({
  ...devices['Desktop Chrome'],
  viewport: { height: 900, width: 1440 },
});
await context.addInitScript(initScript);
const page = await context.newPage();
page.on('pageerror', (e) => console.log('pageerror', e.message.slice(0, 200)));
const t0 = Date.now();
const rec = record(page, t0);
await page.goto(base + path);
await networkIdle(rec, 3500, 45_000);
for (const r of rec.rows) console.log(r.at, r.route, r.url.slice(0, 120));
console.log('stream', JSON.stringify((await page.evaluate(() => window.__stream)).map((s) => ({ ...s, at: s.at - t0, requested: s.requested - t0 }))));
await page.screenshot({ path: `${out}.png` });
const snap = await page.locator('body').ariaSnapshot();
writeFileSync(`${out}.aria.txt`, snap);
console.log('aria lines', snap.split('\n').length);
await browser.close();
