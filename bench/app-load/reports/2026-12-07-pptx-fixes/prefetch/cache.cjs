// Does a frame asset the app page prefetches serve the Office frame from cache?
// Run from the repository root.
const { chromium } = require('node:module').createRequire(`${process.cwd()}/package.json`)('@playwright/test');
const OFFICE = 'https://uat-office.capynotebook.com';
const FILE = '/assets/feedback-2IbfF3Vo.js';
const variants = {
  'link prefetch': `const l=document.createElement('link');l.rel='prefetch';l.href=U;document.head.append(l)`,
  'link prefetch crossorigin': `const l=document.createElement('link');l.rel='prefetch';l.crossOrigin='anonymous';l.href=U;document.head.append(l)`,
  'link preload script crossorigin': `const l=document.createElement('link');l.rel='preload';l.as='script';l.crossOrigin='anonymous';l.href=U;document.head.append(l)`,
  'fetch no-cors': `fetch(U,{mode:'no-cors',credentials:'include'})`,
  'fetch cors': `fetch(U,{mode:'cors'}).catch(()=>{})`,
  'none': ``,
};
(async () => {
  const browser = await chromium.launch();
  for (const [name, code] of Object.entries(variants)) {
    const context = await browser.newContext();
    const page = await context.newPage();
    const cdp = await context.newCDPSession(page);
    await cdp.send('Network.enable');
    const seen = [];
    const ids = new Map();
    cdp.on('Network.requestWillBeSent', (e) => {
      if (e.request.url === OFFICE + FILE) ids.set(e.requestId, { frame: e.frameId, type: e.type });
    });
    cdp.on('Network.responseReceived', (e) => {
      const r = ids.get(e.requestId);
      if (r) seen.push({ ...r, status: e.response.status, disk: e.response.fromDiskCache, prefetch: e.response.fromPrefetchCache, encoded: e.response.encodedDataLength });
    });
    cdp.on('Network.loadingFinished', (e) => {
      const r = seen.find((s) => ids.get(e.requestId) && !s.bytes && ids.get(e.requestId).frame === s.frame);
      if (r) r.bytes = e.encodedDataLength;
    });
    await page.goto('https://uat.capynotebook.com/', { waitUntil: 'load' });
    const main = page.mainFrame()._guid;
    await page.evaluate(`(()=>{const U=${JSON.stringify(OFFICE + FILE)};${code}})()`);
    await page.waitForTimeout(3000);
    await page.evaluate(`(()=>{const f=document.createElement('iframe');f.src=${JSON.stringify(OFFICE + '/office-runtime.html')};document.body.append(f)})()`);
    await page.waitForTimeout(4000);
    console.log(name.padEnd(34), JSON.stringify(seen));
    await context.close();
  }
  await browser.close();
})();
