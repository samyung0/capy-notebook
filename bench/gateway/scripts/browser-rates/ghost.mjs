// Debug: does ghost text fire in the MSW build once note AI is on?
import { chromium, devices, initScript, record, sleep } from './core.mjs';

const base = 'http://127.0.0.1:4630';
const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['Desktop Chrome'], viewport: { height: 900, width: 1440 } });
await context.addInitScript(initScript);
const page = await context.newPage();
page.on('console', (m) => { if (/ghost|copilot/i.test(m.text())) console.log('console', m.text()); });
const t0 = Date.now();
const rec = record(page, t0);
await page.goto(`${base}/settings?tab=llm`);
await sleep(5000);
await page.getByRole('switch').first().click();
await sleep(2500);
await page.getByRole('link', { name: 'Workspaces' }).first().click();
await sleep(3000);
await page.getByRole('link', { name: /^Biology 101/ }).first().click();
await sleep(4000);
await page.getByRole('link', { name: 'Lecture notes — the cell' }).first().click();
await sleep(8000);
console.log('me.noteAiEnabled', await page.evaluate(() => window.__findQC()?.getQueryData(['me'])?.noteAiEnabled));
const ed = page.locator('main [contenteditable="true"]').first();
console.log('editables', await page.locator('main [contenteditable="true"]').count());
await ed.click();
await page.keyboard.press('Meta+ArrowDown');
await page.keyboard.press('Enter');
for (const w of 'Cells divide by mitosis and each daughter cell gets a copy '.split(' ')) {
  await page.keyboard.type(`${w} `, { delay: 120 });
  await sleep(900);
}
await sleep(3000);
console.log('focused', await page.evaluate(() => document.activeElement?.getAttribute('contenteditable'), ));
for (const r of rec.rows.filter((r) => r.at > 20000)) console.log(r.at, r.route);
await browser.close();
