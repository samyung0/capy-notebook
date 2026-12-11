// Is the 2.7 MB PPTX engine an app-page prefetch leaves in the cache served to the frame?
// Run from the repository root.
const { chromium } = require('node:module').createRequire(`${process.cwd()}/package.json`)('@playwright/test');
const OFFICE = 'https://uat-office.capynotebook.com';
const FILES = ['/assets/pptx_view_wasm_bg-DSwFHFsL.wasm', '/assets/feedback-2IbfF3Vo.js', '/assets/LiberationSans-Regular-CqxnOoBp.ttf'];
const variants = {
  'fetch no-cors': `for (const U of L) fetch(U,{mode:'no-cors',credentials:'include'})`,
  'fetch no-cors consumed': `for (const U of L) fetch(U,{mode:'no-cors',credentials:'include'}).then(r=>r.arrayBuffer())`,
  'link prefetch': `for (const U of L){const l=document.createElement('link');l.rel='prefetch';l.href=U;document.head.append(l)}`,
  none: ``,
};
(async () => {
  const browser = await chromium.launch();
  for (const [name, code] of Object.entries(variants)) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const reqs = new Map();
    let phase = 'app';
    cdp.on('Network.requestWillBeSent', (e) => {
      const file = FILES.find((f) => e.request.url === OFFICE + f);
      if (file) reqs.set(e.requestId, { file: file.split('/').pop().slice(0, 22), phase, t0: e.timestamp });
    });
    cdp.on('Network.responseReceived', (e) => {
      const r = reqs.get(e.requestId);
      if (r) Object.assign(r, { cache: e.response.fromPrefetchCache ? 'prefetch' : e.response.fromDiskCache ? 'disk' : 'net' });
    });
    cdp.on('Network.loadingFinished', (e) => {
      const r = reqs.get(e.requestId);
      if (r) Object.assign(r, { kb: Math.round(e.encodedDataLength / 1024), ms: Math.round((e.timestamp - r.t0) * 1000) });
    });
    cdp.on('Network.loadingFailed', (e) => {
      const r = reqs.get(e.requestId);
      if (r) Object.assign(r, { failed: e.errorText });
    });
    await page.goto('https://uat.capynotebook.com/', { waitUntil: 'load' });
    await page.evaluate(`(()=>{const L=${JSON.stringify(FILES.map((f) => OFFICE + f))};${code}})()`);
    await page.waitForTimeout(8000);
    phase = 'frame';
    await page.evaluate(`(()=>{const f=document.createElement('iframe');f.src=${JSON.stringify(OFFICE + '/office-runtime.html?format=pptx&mode=view&parentOrigin=https%3A%2F%2Fuat.capynotebook.com')};document.body.append(f)})()`);
    await page.waitForTimeout(8000);
    console.log(name);
    for (const r of reqs.values()) console.log('   ', r.phase.padEnd(6), r.file.padEnd(24), r.cache, r.kb + ' KB', r.ms + ' ms', r.failed ?? '');
    await context.close();
  }
  await browser.close();
})();
