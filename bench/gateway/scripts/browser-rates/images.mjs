// A note with 150 images (PERF_IMAGE_NOTE, seeded by a VITE_LOAD_TEST_SEED
// build): its image resolves at open, then while the reader scrolls to the end
// in about SCROLL_S seconds, and whether every image showed.
import { writeFileSync } from 'node:fs';
import { chromium, devices, initScript, networkIdle, peak, record, sleep } from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4631';
const outDir = process.env.OUT ?? 'results';
const scrollS = Number(process.env.SCROLL_S ?? 30);
const mode = process.env.MODE ?? 'edit';
const url = `/workspaces/ws_bio?material=mat_perf_images&mode=${mode}`;

const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { height: 900, width: 1440 } });
await context.addInitScript(initScript);
const page = await context.newPage();
const t0 = Date.now();
const rec = record(page, t0);
await page.goto(base + url);
await page.getByText('Figure 1 shows').first().waitFor({ timeout: 60_000 });
await networkIdle(rec, 3500, 60_000);
const marks = { loadEnd: Date.now() - t0 };
const resolves = (phase) =>
  rec.rows.filter((r) => r.route.endsWith('/resolve') && (!phase || r.phase === phase)).length;
const openResolves = resolves();
rec.state.phase = 'use';
// Wheel over the note until its end is on screen, at a pace that reaches it in
// about scrollS seconds, no step past one screen of the note (a reader's
// wheel, not a drag of the scroll bar, which skips what it passes). The
// note's own scroll area is the tallest one, and it grows as images show, so
// each step aims at what is left and the scroll can take longer than scrollS.
const vp = page.viewportSize();
await page.mouse.move(vp.width * 0.55, vp.height * 0.55);
const steps = Math.max(1, Math.round(scrollS / 0.25));
const where = () =>
  page.evaluate(() => {
    const boxes = [...document.querySelectorAll('main *')].filter(
      (el) => el.scrollHeight > el.clientHeight + 200 && /(auto|scroll)/.test(getComputedStyle(el).overflowY)
    );
    const box = boxes.sort((a, b) => b.scrollHeight - a.scrollHeight)[0];
    return box
      ? { left: box.scrollHeight - box.clientHeight - box.scrollTop, screen: box.clientHeight }
      : { left: 0, screen: 0 };
  });
marks.scrollStart = Date.now() - t0;
for (let i = 0; i < 2000; i++) {
  const { left, screen } = await where();
  if (left <= 0) break;
  await page.mouse.wheel(0, Math.min(screen, Math.ceil(left / Math.max(1, steps - i)) + 20));
  await sleep(250);
}
marks.scrollEnd = Date.now() - t0;
await networkIdle(rec, 3000, 30_000);
marks.useEnd = Date.now() - t0;
const shown = await page.evaluate(
  () => [...document.querySelectorAll('main figure img')].filter((img) => img.complete && img.naturalWidth > 0).length
);
const counted = rec.rows.filter((r) => r.class !== 'exempt').map((r) => r.at);
const totals = {
  openResolves,
  peak60: peak(counted).count,
  requests: counted.length,
  scrollResolves: resolves('use'),
  scrolledS: Math.round((marks.scrollEnd - marks.scrollStart) / 1000),
  shown,
  totalResolves: resolves(),
};
writeFileSync(`${outDir}/images-${mode}-${scrollS}s.json`, JSON.stringify({ errors: [], marks, misses: [], name: `images-${mode}`, rows: rec.rows, stream: [], totals, url }, null, 1));
console.log(JSON.stringify(totals));
await browser.close();
