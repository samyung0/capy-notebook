// The fractal refinement bench (bench/manim/reports/2026-12-03-fractal-refine.md): headless
// Google Chrome with WebGPU against the app's dev server with mocks (VITE_USE_MSW=true).
//
//   node run.mjs <playwright module path> <base url> harness <out dir> [save|compare]
//   node run.mjs <playwright module path> <base url> app <out dir>
//
// harness: each fractal of "Live fractals" and "Live fractals 2", and a heavy step near the GPU
// cap, in Capy's own FractalLayer at 1920×1080 and at the phone's size (PHONE=w×h), dragged for
// 40 frames then let go, 3 rounds. `save` keeps each final picture as <out>/<case>.png; `compare`
// compares it with the saved one. app: the "Live fractals 2" film in the file viewer at its
// largest (a 1280×720 film canvas) and on a 360 px wide phone, each slide's slider dragged
// with the mouse for a second and let go.
//
// Per case, from probe.js: the time from the last move to the first settle-phase picture done on
// the GPU and to the final one, each settle-phase submit's GPU time (submit to its work done) and
// uniforms, storage buffers' peak, and the longest animation-frame gap while it settled.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const [pw, base, mode, out, imageMode] = process.argv.slice(2);
const PROBE = readFileSync(path.join(import.meta.dirname, 'probe.js'), 'utf8');
const SETTLE_MS = 150;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const PHONE = (process.env.PHONE ?? '646x364').split('x').map(Number);
mkdirSync(out, { recursive: true });
const log = (...a) => console.error(...a);

const { chromium } = await import(pw);
const browser = await chromium.launch({ args: ['--enable-unsafe-webgpu'], channel: 'chrome' });

/** Waits for the page's GPU work to go quiet after `t0`, then summarises it. */
async function settle(page, t0, settleMs = SETTLE_MS) {
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline) {
    const quiet = await page.evaluate(
      ([t0, settleMs]) => {
        const now = performance.now();
        const s = window.__gpu.submits;
        const last = s.at(-1);
        return now > t0 + settleMs + 500 && s.every((r) => r.done) && (!last || now - last.done > 500);
      },
      [t0, settleMs]
    );
    if (quiet) break;
    await page.waitForTimeout(100);
  }
  return page.evaluate(
    ([t0, settleMs]) => {
      const g = window.__gpu;
      const drag = g.submits.filter((r) => r.t <= t0 + settleMs - 20).at(-1);
      const after = g.submits.filter((r) => r.t > t0 + settleMs - 20);
      const last = after.at(-1);
      const from = after[0]?.t ?? t0;
      const to = last?.done ?? drag?.done ?? t0;
      const frames = g.frames.filter((t) => t >= from - 20 && t <= to + 20);
      let gap = 0;
      for (let i = 1; i < frames.length; i++) gap = Math.max(gap, frames[i] - frames[i - 1]);
      const r = (v) => Math.round(v * 10) / 10;
      return {
        batches: after.map((s) => ({ gpu: r(s.done - s.t), uniform: s.uniform })),
        drag: drag ? { gpu: r(drag.done - drag.t), uniform: drag.uniform } : null,
        final: r(to - t0),
        first: after[0] ? r(after[0].done - t0) : null,
        frameGap: r(gap),
        frames: frames.length,
        storagePeakMB: r(g.peak / 2 ** 20),
      };
    },
    [t0, settleMs]
  );
}

const median = (xs) => [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)];

async function harness() {
  const films = {
    built: '/src/mocks/fixtures/films/live_fractals.cmv',
    iterate: '/src/mocks/fixtures/films/live_fractals_2.cmv',
  };
  const cases = [
    ...['julia', 'mandelbrot', 'newton', 'field'].map((name, index) => ({ film: films.built, index, name })),
    ...['ship', 'multicorn', 'phoenix', 'nova'].map((name, index) => ({ film: films.iterate, index, name })),
    { film: films.iterate, heavy: true, index: 2, name: 'heavy' },
    { film: films.iterate, heavy: true, index: 2, name: 'heavy-still', still: true },
  ];
  const only = process.env.ONLY?.split(',');
  const results = [];
  for (const pixels of [[1920, 1080], PHONE]) {
    const page = await browser.newPage({ viewport: { height: Math.max(400, pixels[1]), width: Math.max(400, pixels[0]) } });
    page.on('pageerror', (e) => log('page error:', e.message));
    await page.addInitScript(PROBE);
    await page.goto(`${base}/bench/manim/scripts/fractal-refine/index.html`);
    await page.waitForFunction(() => 'bench' in window, null, { timeout: 120_000 });
    for (const c of cases.filter((x) => !only || only.includes(x.name))) {
      const rounds = [];
      for (let k = 0; k < ROUNDS; k++) {
        await page.evaluate(() => {
          window.__gpu.submits = [];
          window.__gpu.peak = window.__gpu.storage;
        });
        // a still draw (as after a resize) comes without a drag: all its batches count
        const { t0 } = await page.evaluate((c) => window.bench.run({ ...c, drag: c.still ? 0 : 40 }), { ...c, pixels });
        rounds.push(await settle(page, t0, c.still ? 0 : SETTLE_MS));
      }
      const name = `${c.name}-${pixels.join('x')}`;
      const pick = rounds.find((x) => x.final === median(rounds.map((y) => y.final)));
      const row = { name, pixels, rounds: rounds.map((x) => ({ final: x.final, first: x.first })), ...pick };
      const file = path.join(out, `${name}.png`);
      if (imageMode) {
        await page.evaluate(() => {
          window.__gpu.submits = [];
        });
        const { t0 } = await page.evaluate((c) => window.bench.run({ ...c, drag: c.still ? 0 : 40, grab: true }), { ...c, pixels });
        await settle(page, t0, c.still ? 0 : SETTLE_MS);
      }
      if (imageMode === 'save') {
        const url = await page.evaluate(() => window.bench.image());
        writeFileSync(file, Buffer.from(url.split(',')[1], 'base64'));
      } else if (imageMode === 'compare') {
        const other = `data:image/png;base64,${readFileSync(file).toString('base64')}`;
        row.compare = await page.evaluate((o) => window.bench.compare(o), other);
      }
      results.push(row);
      log(JSON.stringify({ ...row, batches: row.batches.length }));
    }
    await page.close();
  }
  return results;
}

async function app() {
  const results = [];
  const views = [
    { dpr: 1, height: 1500, name: 'largest', width: 2496 },
    { dpr: 3, height: 780, name: 'phone', width: 360 },
  ];
  for (const view of views) {
    const context = await browser.newContext({
      deviceScaleFactor: view.dpr,
      viewport: { height: view.height, width: view.width },
    });
    await context.addInitScript(PROBE);
    const page = await context.newPage();
    page.on('pageerror', (e) => log('page error:', e.message));
    await page.goto(`${base}/files/f_bio_film_live_fractals_2`);
    await page.locator('[role=application]').waitFor({ timeout: 120_000 });
    for (let slide = 0; slide < 4; slide++) {
      if (slide) {
        await page.locator('[role=application]').press('ArrowRight');
        await page.waitForTimeout(500);
      }
      for (let i = 0; i < 60 && !(await page.locator('input[type=range]').count()); i++) {
        // a phone keeps the sliders behind a button
        const show = page.getByRole('button', { name: 'Show sliders' });
        if (await show.count()) await show.click();
        await page.waitForTimeout(500);
      }
      await page.waitForTimeout(2500);
      const input = page.locator('input[type=range]').first();
      await input.scrollIntoViewIfNeeded();
      const box = await input.boundingBox();
      const y = box.y + box.height / 2;
      const x0 = box.x + 8;
      const x1 = box.x + box.width - 8;
      await page.evaluate(() => {
        window.__gpu.submits = [];
        window.__gpu.peak = window.__gpu.storage;
      });
      await page.mouse.move(x0 + 0.3 * (x1 - x0), y);
      await page.mouse.down();
      for (let k = 0; k < 60; k++) {
        await page.mouse.move(x0 + (x1 - x0) * (0.3 + 0.2 * Math.sin(k / 8)), y);
        await page.waitForTimeout(16);
      }
      await page.mouse.up();
      await page.waitForTimeout(50);
      const t0 = await page.evaluate(() => window.__gpu.input);
      const row = { name: `${view.name} slide ${slide + 1}`, ...(await settle(page, t0)) };
      row.pixels = row.drag?.uniform?.slice(0, 2) ?? null;
      results.push(row);
      log(JSON.stringify({ ...row, batches: row.batches.length }));
    }
    await context.close();
  }
  return results;
}

const results = mode === 'app' ? await app() : await harness();
writeFileSync(path.join(out, `${mode}.json`), JSON.stringify(results, null, 1));
await browser.close();
