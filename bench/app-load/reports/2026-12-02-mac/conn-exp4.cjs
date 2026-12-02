// A credentialed CORS fetch to Clerk's host 2 s after each kind of preconnect.
const { createRequire } = require('node:module');
const need = createRequire('/Users/sam/web/capy-notebook/package.json');
const { chromium } = need('@playwright/test');
const H = 'https://clerk.uat.capynotebook.com';
(async () => {
  const browser = await chromium.launch();
  const cases = [
    ['none, include', '', 'include'],
    ['preconnect, include', `<link rel="preconnect" href="${H}">`, 'include'],
    ['preconnect crossorigin, include', `<link rel="preconnect" href="${H}" crossorigin>`, 'include'],
    ['preconnect use-credentials, include', `<link rel="preconnect" href="${H}" crossorigin="use-credentials">`, 'include'],
    ['preconnect crossorigin, omit', `<link rel="preconnect" href="${H}" crossorigin>`, 'omit'],
  ];
  for (const [label, pre, creds] of cases) {
    const ctx = await browser.newContext();
    await ctx.route('https://uat.capynotebook.com/conn-test', (route) => route.fulfill({ body: `<!doctype html><html><head>${pre}</head><body>x</body></html>`, contentType: 'text/html' }));
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    await cdp.send('Network.enable');
    const rows = [];
    cdp.on('Network.responseReceived', (e) => { if (e.response.url.startsWith(H)) rows.push(e.response); });
    await page.goto('https://uat.capynotebook.com/conn-test');
    await page.waitForTimeout(2000);
    await page.evaluate(([u, c]) => fetch(u, { credentials: c }).catch(() => {}), [`${H}/v1/environment?__clerk_api_version=2026-11-18`, creds]);
    await page.waitForTimeout(1500);
    for (const r of rows) console.log(label.padEnd(36), 'status', r.status, 'connect', r.timing ? Math.round(r.timing.connectEnd - r.timing.connectStart) : '?', 'ms dns', r.timing ? Math.round(r.timing.dnsEnd - r.timing.dnsStart) : '?');
    await ctx.close();
  }
  await browser.close();
})();
