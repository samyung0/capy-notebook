// Run against the MSW build with vite.arrivals.config.mjs. Compare the current
// stream-open path to a control that stays connecting during the measurement.
import { chromium, networkIdle, record } from './core.mjs';

const base = 'http://127.0.0.1:14631';
const browser = await chromium.launch();

async function visit(path, delay, width) {
  const context = await browser.newContext({
    viewport: { width, height: 900 },
  });
  try {
    await context.addInitScript((wait) => {
      window.arrivals = [];
      window.__arrivalStream = (ws, signal, onOpen) =>
        new Promise((resolve) => {
          const event = { ws, opened: false };
          window.arrivals.push(event);
          const timer =
            wait === null
              ? undefined
              : setTimeout(() => {
                  event.opened = true;
                  onOpen();
                }, wait);
          signal.addEventListener(
            'abort',
            () => {
              clearTimeout(timer);
              resolve();
            },
            { once: true },
          );
        });
    }, delay);
    const page = await context.newPage();
    const errors = [];
    page.on('pageerror', (error) => errors.push(error.message));
    page.on('response', (r) => {
      if (new URL(r.url()).pathname.startsWith('/api/') && r.status() >= 400)
        errors.push(r.status() + ' ' + r.url());
    });
    const rec = record(page, Date.now());
    const counts = {};
    async function settle(ws) {
      await page.waitForFunction(
        (id) => window.arrivals.some((x) => x.ws === id),
        ws,
      );
      await networkIdle(rec, 2200, 30000);
      if (
        rec.state.inflight ||
        Date.now() - rec.state.last < 2200 ||
        !rec.rows.length
      )
        throw new Error('Incomplete trace');
      const routes = {};
      for (const row of rec.rows.splice(0)) {
        routes[row.route] = (routes[row.route] ?? 0) + 1;
      }
      counts[ws || 'home'] = routes;
    }
    const direct = path.startsWith('/workspaces/');
    await page.goto(base + (direct ? path : '/'));
    if (!direct) {
      await settle('');
      const link = page.locator('a[href^="/workspaces/' + path + '"]').first();
      await link.click({ timeout: 10000 });
      await page.waitForURL('**/workspaces/' + path + '**');
    }
    const ws = path.split('/').at(-1);
    await settle(ws);
    if (!counts[ws]['POST /api/workspaces/{id}/visit'])
      throw new Error('Workspace did not finish opening');
    const streams = await page.evaluate(() => window.arrivals);
    if (errors.length || streams.some((x) => x.opened !== (delay !== null)))
      throw new Error(JSON.stringify({ path, delay, width, errors, streams }));
    return { path, width, delay, counts, streams };
  } finally {
    await context.close();
  }
}

try {
  for (const [path, width] of [
    ['ws_calc', 1440],
    ['ws_bio', 1440],
    ['ws_phys', 1440],
    ['/workspaces/ws_calc', 1440],
    ['/workspaces/ws_calc', 360],
  ]) {
    const pair = await Promise.all(
      [null, 250].map((delay) => visit(path, delay, width)),
    );
    for (const result of pair) console.log(JSON.stringify(result));
  }
} finally {
  await browser.close();
}
