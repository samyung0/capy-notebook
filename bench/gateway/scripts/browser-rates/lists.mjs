// Prints mock list contents through the page's MSW, for picking ids.
import { chromium, devices, sleep } from './core.mjs';

const base = process.env.BASE ?? 'http://127.0.0.1:4630';
const browser = await chromium.launch();
const context = await browser.newContext({ ...devices['Desktop Chrome'] });
const page = await context.newPage();
await page.goto(`${base}/todo`);
await sleep(4000);
const paths = process.argv.slice(2);
for (const p of paths) {
  const out = await page.evaluate(async (p) => {
    const r = await fetch(p);
    return { status: r.status, text: (await r.text()).slice(0, 4000) };
  }, p);
  console.log('===', p, out.status);
  console.log(out.text);
}
await browser.close();
