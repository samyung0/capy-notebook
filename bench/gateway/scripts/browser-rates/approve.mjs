// Staff marking at speed: the Grading tab's Approve on each AI-marked answer
// in turn, one every few seconds, as a teacher clearing a paper does.
import { writeFileSync } from 'node:fs';
import { chromium, devices, initScript, networkIdle, record, sleep } from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const outDir = process.env.OUT ?? 'results';
const url = process.env.URL ?? '/workspaces/ws_bio/assignments?assignment=as_paper';
const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { height: 900, width: 1440 } });
await context.addInitScript(initScript);
const page = await context.newPage();
const t0 = Date.now();
const rec = record(page, t0);
const marks = {};
const misses = [];
await page.goto(base + url);
await networkIdle(rec, 3500, 45_000);
marks.loadEnd = Date.now() - t0;
rec.state.phase = 'use';
await page.getByRole('tab', { name: 'Grading' }).first().click().catch(() => misses.push('grading tab'));
await sleep(4000);
let approved = 0;
const end = Date.now() + 60_000;
while (Date.now() < end) {
  // Award each marking point, then save the grade (Approve on an AI-marked
  // answer, "Grade n of m" on one waiting for a person); either moves on.
  // The next answer waiting: a member not graded yet, else the next question.
  const next = page.getByRole('button', { name: /Not graded$/ }).first();
  if (await next.count()) await next.evaluate((b) => b.click());
  else {
    const q = page.getByRole('button', { name: /^Q\d+ · \d+ marks?AI marked/ }).nth(approved % 2);
    if (await q.count()) await q.evaluate((b) => b.click());
    await sleep(1500);
    const member = page.getByRole('button', { name: /(Not graded|AI marked|\d+ \/ \d+)$/ }).nth(approved % 5);
    if (await member.count()) await member.evaluate((b) => b.click());
  }
  await sleep(1500);
  const fields = page.locator('main input[type="text"], main input:not([type])');
  const count = await fields.count();
  for (let i = 0; i < count; i++) {
    const field = fields.nth(i);
    const label = (await field.getAttribute('aria-label').catch(() => '')) ?? '';
    if (!label || /comment|search/i.test(label)) continue;
    await field.click({ timeout: 1000 }).catch(() => undefined);
    await page.keyboard.press('Meta+A');
    await page.keyboard.type(String(approved % 2));
    await page.keyboard.press('Tab');
    await sleep(300);
  }
  const button = page.getByRole('button', { name: /^(Approve|Grade \d+ of \d+)$/ }).first();
  try {
    // The mock's scenario panel covers the button's corner: click it in-page.
    await button.waitFor({ timeout: 5000 });
    if (await button.isDisabled()) throw new Error('disabled');
    await button.evaluate((b) => b.click());
    approved++;
  } catch {
    misses.push(`approve ${approved}`);
    break;
  }
  await sleep(1500);
}
await networkIdle(rec, 2500, 20_000);
marks.useEnd = Date.now() - t0;
const stream = (await page.evaluate(() => window.__stream)).map((s) => ({ at: s.at - t0, matched: s.matched, requested: s.requested - t0, ws: s.ws }));
writeFileSync(`${outDir}/approve.json`, JSON.stringify({ approved, errors: [], marks, misses, name: 'approve', rows: rec.rows, stream, url }, null, 1));
console.log('approve', approved, 'requests', rec.rows.length, misses.join('; '));
await page.screenshot({ path: 'approve.png' });
await browser.close();
