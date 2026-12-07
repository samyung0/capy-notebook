// A cold, signed-out load of a public page: screencast frames, requests,
// and the navigation's timings. node gslides.cjs <url> <out.json> <frames dir> [runs]
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
// Run from the repository root.
const need = createRequire(`${process.cwd()}/package.json`);
const { chromium } = need('@playwright/test');
const [url, outFile, framesDir, runsArg] = process.argv.slice(2);
(async () => {
  const browser = await chromium.launch();
  const out = { runs: [], url };
  for (let i = 0; i < Number(runsArg ?? 1); i++) {
    const ctx = await browser.newContext({ locale: 'en-US', viewport: { height: 900, width: 1400 } });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    const frames = [];
    cdp.on('Page.screencastFrame', async (f) => { frames.push({ data: f.data, t: f.metadata.timestamp * 1000 }); await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {}); });
    await cdp.send('Page.startScreencast', { everyNthFrame: 1, format: 'jpeg', maxHeight: 450, maxWidth: 700, quality: 55 });
    await page.addInitScript(() => { try { performance.setResourceTimingBufferSize(5000); } catch {} });
    await page.goto(url, { waitUntil: 'commit' });
    const t0 = await page.evaluate(() => performance.timeOrigin);
    await page.waitForLoadState('load', { timeout: 60000 }).catch(() => {});
    await page.waitForTimeout(6000);
    await cdp.send('Page.stopScreencast').catch(() => {});
    const data = await page.evaluate(() => {
      const nav = performance.getEntriesByType('navigation')[0];
      return {
        nav: { dcl: Math.round(nav.domContentLoadedEventEnd), htmlEnd: Math.round(nav.responseEnd), load: Math.round(nav.loadEventEnd), protocol: nav.nextHopProtocol, transfer: nav.transferSize, ttfb: Math.round(nav.responseStart) },
        paints: performance.getEntriesByType('paint').map((p) => [p.name, Math.round(p.startTime)]),
        resources: performance.getEntriesByType('resource').map((e) => ({ end: Math.round(e.responseEnd), host: new URL(e.name).host, init: e.initiatorType, proto: e.nextHopProtocol, start: Math.round(e.startTime), transfer: e.transferSize, dec: e.decodedBodySize, url: e.name.replace(/\?.*$/, '').slice(0, 160) })),
        title: document.title,
      };
    });
    const dir = path.join(framesDir, `run-${i + 1}`);
    fs.mkdirSync(dir, { recursive: true });
    for (const f of frames) fs.writeFileSync(path.join(dir, `${String(Math.round(f.t - t0)).padStart(6, '0')}.jpg`), Buffer.from(f.data, 'base64'));
    out.runs.push({ ...data, frames: frames.map((f) => Math.round(f.t - t0)) });
    const kb = Math.round(data.resources.reduce((s, r) => s + r.transfer, 0) / 1024) + Math.round(data.nav.transfer / 1024);
    console.log('run', i + 1, data.title.slice(0, 40), 'ttfb', data.nav.ttfb, 'dcl', data.nav.dcl, 'load', data.nav.load, data.nav.protocol, 'requests', data.resources.length, 'KB', kb, 'frames', frames.length);
    await ctx.close();
  }
  fs.writeFileSync(outFile, JSON.stringify(out));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
