// Coming back to the tab: what a refocus refetches after a short absence
// (measured), and what it would after more than five minutes away (every
// active query whose refetchOnWindowFocus is on, read from the cache).
import { chromium, devices, initScript, networkIdle, record, sleep } from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const pages = ['/workspaces/ws_bio?view=files', '/workspaces/ws_bio?material=mat_note_bio_transport', '/learning', '/todo', '/files'];
const browser = await chromium.launch();
for (const path of pages) {
  const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { height: 900, width: 1440 } });
  await context.addInitScript(initScript);
  const page = await context.newPage();
  const t0 = Date.now();
  const rec = record(page, t0);
  await page.goto(base + path);
  await networkIdle(rec, 3500, 45_000);
  await sleep(16_000); // past To do's 15 s
  const before = rec.rows.length;
  await page.evaluate(() => window.__refocus());
  await sleep(2000);
  await networkIdle(rec, 2500, 20_000);
  const short = rec.rows.slice(before).map((r) => r.route);
  const long = await page.evaluate(() => {
    const qc = window.__findQC();
    return qc
      .getQueryCache()
      .findAll({ type: 'active' })
      .filter((q) =>
        q.observers.some((o) => {
          const v = o.options.refetchOnWindowFocus ?? qc.getDefaultOptions().queries?.refetchOnWindowFocus;
          return typeof v === 'function' ? v(q) : v === true || v === 'always';
        })
      )
      .map((q) => q.queryHash);
  });
  console.log(path, '| short absence:', short.length, short.join(', '), '| over 5 min:', long.length, long.join(' '));
  await context.close();
}
await browser.close();
