// Same question with the tags written into the served HTML (only the document
// request is fulfilled by Playwright; every other request goes to UAT).
const { createRequire } = require('node:module');
const need = createRequire('/Users/sam/web/capy-notebook/package.json');
const { chromium } = need('@playwright/test');
const fs = require('node:fs');
const env = {};
for (const line of fs.readFileSync('/Users/sam/web/capy-notebook/deploy/.env.uat', 'utf8').split('\n')) {
  const hit = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (hit) env[hit[1]] = hit[2].replace(/^(['"])(.*)\1$/, '$2');
}
const pk = env.CLERK_PUBLISHABLE_KEY;
const host = Buffer.from(pk.slice(8), 'base64').toString().replace(/\$$/, '');
const script = `<script async crossorigin="anonymous" data-clerk-js-script data-clerk-publishable-key="${pk}" src="https://${host}/npm/@clerk/clerk-js@6.48.1/dist/clerk.browser.js"></script>`;
const plain = script.replace(' crossorigin="anonymous"', '');
const variants = {
  'classic script, no crossorigin': plain,
  'classic script, no crossorigin (again)': plain,
  'script only': script,
};
(async () => {
  const html = await (await fetch('https://uat.capynotebook.com/sign-in')).text();
  const browser = await chromium.launch();
  for (const [label, tags] of Object.entries(variants)) {
    const ctx = await browser.newContext();
    await ctx.route('https://uat.capynotebook.com/sign-in', (route) =>
      route.fulfill({ body: html.replace('<meta charset="UTF-8">', `<meta charset="UTF-8">${tags}`), contentType: 'text/html' }));
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    const seen = new Map();
    cdp.on('Network.requestWillBeSent', (e) => { if (e.request.url.includes(host)) seen.set(e.requestId, { method: e.request.method, url: e.request.url.replace(/\?.*$/, '').replace(/^.*\//, '') }); });
    cdp.on('Network.responseReceived', (e) => { const row = seen.get(e.requestId); if (row) Object.assign(row, { conn: e.response.connectionId, reused: e.response.connectionReused, t: e.response.timing }); });
    await page.goto('https://uat.capynotebook.com/sign-in');
    await page.waitForFunction(() => window.Clerk?.loaded === true, null, { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(1000);
    console.log(`== ${label}`);
    for (const r of seen.values()) console.log(`   ${r.method} ${String(r.url).padEnd(20)} conn ${r.conn} reused ${r.reused} connect ${r.t ? Math.round(r.t.connectEnd - r.t.connectStart) : '?'} ms`);
    await ctx.close();
  }
  await browser.close();
})();
