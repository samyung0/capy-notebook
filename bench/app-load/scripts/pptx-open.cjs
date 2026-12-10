// Cold PPTX opens on UAT in View: what the page and the Office frame show,
// and when. Each run is a fresh browser context (empty HTTP cache and
// IndexedDB) carrying a signed-in state saved once; a CDP screencast records
// every frame the page paints (--frames keeps them as JPEGs named by ms).
//
//   node bench/app-load/scripts/pptx-open.cjs --offset=-90400 --ws <id> \
//     --file <id> --name lecture.pptx --mode click|deep --runs 3 \
//     --out result.json [--frames dir] [--extra-fetch <url>]
//
// click: the workspace's Files page loads and settles, then the file's row is
// clicked (t0 = the click). deep: the file's own address is loaded
// (/workspaces/<ws>?file=<id>, t0 = the navigation). Every time is ms from
// t0 on the epoch clock both realms share (performance.timeOrigin + now):
// the app page's and the frame's `capy:office:*` marks (src/lib/officeMarks.ts),
// their requests, and each change of what the loaders show (`vis`: the boot
// loader, PaneLoading and its message, the stage's skeleton, the frame's
// viewer, its slide strip and painted canvas). pptx-stages.mjs reads them.
//
// Reads CLERK_SECRET_KEY and UAT_OWNER_EMAIL from deploy/.env.uat of the main
// checkout (CAPY_ENV_UAT overrides the path) and prints neither; the file must
// be one that account can open. --offset corrects the machine clock as in
// probe.cjs.
//
// --extra-fetch adds one file to the deck's prefetch: the page fetches it as
// the prefetch fetches (credentialed, no-cors) the moment the prefetch asks
// for the viewer's engine. It replays an older list against the deployed one
// on the same connection (2026-12-07-pptx-fixes.md, "After the fix").
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const repo = path.resolve(__dirname, '../../..');
const need = createRequire(path.join(repo, 'package.json'));
const { chromium } = need('@playwright/test');
const { createClerkClient } = need('@clerk/backend');
const env = {};
const envFile =
  process.env.CAPY_ENV_UAT ??
  path.join(repo.replace(/\/\.claude\/worktrees\/[^/]+$/, ''), 'deploy/.env.uat');
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const hit = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (hit) env[hit[1]] = hit[2].replace(/^(['"])(.*)\1$/, '$2');
}
const APP = 'https://uat.capynotebook.com';
const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
async function signIn(page) {
  const { data: users } = await clerk.users.getUserList({ emailAddress: [env.UAT_OWNER_EMAIL], limit: 2 });
  if (users.length !== 1) throw new Error(`expected one Clerk user, found ${users.length}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.goto(`${APP}/`).catch(() => {});
    await page.waitForFunction(() => window.Clerk?.loaded === true, null, { timeout: 60000 });
    await page.waitForTimeout(1500);
    const ticket = await clerk.signInTokens.createSignInToken({ expiresInSeconds: 60, userId: users[0].id });
    await page.evaluate(async (token) => {
      if (window.Clerk.session) return;
      const a = await window.Clerk.client.signIn.create({ strategy: 'ticket', ticket: token });
      if (a.status === 'complete') await window.Clerk.setActive({ session: a.createdSessionId });
    }, ticket.token).catch(() => {});
    await page.waitForTimeout(2500);
    if (await page.evaluate(() => Boolean(window.Clerk?.session)).catch(() => false)) return;
  }
  throw new Error('sign-in did not take');
}
const { parseArgs } = require('node:util');
const { values: a } = parseArgs({ options: {
  offset: { default: '0', type: 'string' }, ws: { type: 'string' }, file: { type: 'string' }, name: { type: 'string' },
  mode: { default: 'deep', type: 'string' }, runs: { default: '3', type: 'string' }, out: { type: 'string' }, frames: { type: 'string' },
  'extra-fetch': { type: 'string' },
} });
const offset = Number(a.offset);
function EXTRA_FETCH({ app, url }) {
  if (location.host !== app) return;
  const real = window.fetch.bind(window);
  let done = false;
  window.fetch = (input, init) => {
    const asked = String(input instanceof Request ? input.url : input);
    if (!done && /pptx_view_wasm_bg/.test(asked) && init?.mode === 'no-cors') {
      done = true;
      real(url, init).catch(() => {});
    }
    return real(input, init);
  };
}
const SKEW_FIX = `(() => { const Real = Date; const off = ${offset};
  class D extends Real { constructor(...x) { if (x.length === 0) super(Real.now() + off); else super(...x); } static now() { return Real.now() + off; } }
  globalThis.Date = D; })();`;
// In every frame: each change of what the loaders show, at epoch time.
const VIS = `(() => {
  const now = () => performance.timeOrigin + performance.now();
  try { performance.setResourceTimingBufferSize(5000); } catch {}
  window.__vis = [];
  let last = '';
  const state = () => {
    const q = (s) => document.querySelector(s);
    const parts = [];
    if (q('.boot-loader')) parts.push('boot-loader');
    const pane = q('.pane-loading');
    if (pane) parts.push('pane-loading:' + (pane.textContent || '').trim());
    const skel = q('div:has(> iframe) > .animate-pulse');
    if (skel) parts.push('stage-skeleton');
    if (q('iframe')) parts.push('iframe');
    if (q('.office-editor-host')) parts.push('host');
    if (q('.pptx-viewer')) parts.push('viewer');
    if (q('.pptx-viewer-strip')) parts.push('strip');
    if (q('.pptx-viewer-canvas canvas')) parts.push('canvas');
    if (q('.pptx-viewer-canvas canvas[width]')) parts.push('canvas-painted');
    return parts.join(' ');
  };
  const check = () => { const s = state(); if (s !== last) { last = s; window.__vis.push([now(), s]); } };
  const watch = () => { check(); new MutationObserver(check).observe(document.documentElement, { attributes: true, childList: true, subtree: true }); };
  if (document.documentElement) watch(); else addEventListener('DOMContentLoaded', watch);
})();`;
const READ = () => ({
  marks: performance.getEntriesByType('mark').filter((m) => m.name.startsWith('capy:office:')).map((m) => [m.name.slice(12), performance.timeOrigin + m.startTime, m.detail ?? null]),
  origin: performance.timeOrigin,
  resources: performance.getEntriesByType('resource').map((e) => ({ end: performance.timeOrigin + e.responseEnd, enc: e.encodedBodySize, dec: e.decodedBodySize, transfer: e.transferSize, start: performance.timeOrigin + e.startTime, url: e.name.replace(/\?.*$/, '') })),
  url: location.href,
  vis: window.__vis ?? [],
});
(async () => {
  const browser = await chromium.launch();
  const setupCtx = await browser.newContext();
  if (offset) await setupCtx.addInitScript(SKEW_FIX);
  const setup = await setupCtx.newPage();
  await signIn(setup);
  const state = await setupCtx.storageState();
  const out = { at: new Date(Date.now() + offset).toISOString(), file: a.file, mode: a.mode, name: a.name, runs: [] };
  for (let i = 0; i < Number(a.runs); i++) {
    const ctx = await browser.newContext({ storageState: state, viewport: { height: 900, width: 1400 } });
    if (offset) await ctx.addInitScript(SKEW_FIX);
    await ctx.addInitScript(VIS);
    if (a['extra-fetch']) await ctx.addInitScript(EXTRA_FETCH, { app: new URL(APP).host, url: a['extra-fetch'] });
    const page = await ctx.newPage();
    const cdp = await ctx.newCDPSession(page);
    const frames = [];
    cdp.on('Page.screencastFrame', async (f) => {
      frames.push({ data: f.data, t: f.metadata.timestamp * 1000 });
      await cdp.send('Page.screencastFrameAck', { sessionId: f.sessionId }).catch(() => {});
    });
    const fileUrl = `${APP}/workspaces/${a.ws}?file=${a.file}`;
    let t0;
    if (a.mode === 'click') {
      await page.goto(`${APP}/workspaces/${a.ws}`);
      const filesRail = page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { exact: true, name: 'Files' });
      await filesRail.waitFor({ timeout: 60000 });
      if ((await filesRail.getAttribute('aria-current')) !== 'page') await filesRail.click();
      const row = page.locator('[data-workspace-file-tree]').getByText(a.name, { exact: true }).first();
      await row.waitFor({ timeout: 60000 });
      await page.waitForTimeout(3000); // the page settles: its own reads and prefetches
      await cdp.send('Page.startScreencast', { everyNthFrame: 1, format: 'jpeg', maxHeight: 450, maxWidth: 700, quality: 55 });
      await page.waitForTimeout(300);
      t0 = await row.evaluate((el) => { const t = performance.timeOrigin + performance.now(); el.click(); return t; });
    } else {
      await cdp.send('Page.startScreencast', { everyNthFrame: 1, format: 'jpeg', maxHeight: 450, maxWidth: 700, quality: 55 });
      const nav = page.goto(fileUrl, { waitUntil: 'commit' });
      await nav;
      t0 = await page.evaluate(() => performance.timeOrigin);
    }
    // Until the slide is painted (the host's `ready` mark), then 1.5 s more.
    const ok = await page.waitForFunction(() => performance.getEntriesByName('capy:office:ready').length > 0, null, { polling: 100, timeout: 90000 }).then(() => true, () => false);
    await page.waitForTimeout(1500);
    await cdp.send('Page.stopScreencast').catch(() => {});
    const runtimeFrame = page.frames().find((f) => f !== page.mainFrame() && /office|runtime/.test(f.url()));
    const app = await page.evaluate(READ);
    const frame = runtimeFrame ? await runtimeFrame.evaluate(READ).catch((e) => ({ error: String(e) })) : null;
    const rel = (t) => Math.round(t - t0);
    const run = {
      app: { marks: app.marks.map(([n, t, d]) => [n, rel(t), d]), vis: app.vis.map(([t, s]) => [rel(t), s]), resources: app.resources.filter((r) => r.end >= t0 - 1).map((r) => ({ ...r, end: rel(r.end), start: rel(r.start) })) },
      frame: frame && !frame.error ? { marks: frame.marks.map(([n, t, d]) => [n, rel(t), d]), origin: rel(frame.origin), resources: frame.resources.map((r) => ({ ...r, end: rel(r.end), start: rel(r.start) })), url: frame.url.replace(/\?.*$/, ''), vis: frame.vis.map(([t, s]) => [rel(t), s]) } : frame,
      frames: frames.map((f) => rel(f.t)),
      ok,
      release: await page.evaluate(() => document.querySelector('meta[name="capy-release"]')?.content?.slice(0, 9)),
    };
    if (a.frames) {
      const dir = path.join(a.frames, `${a.mode}-${path.basename(a.name, '.pptx')}-${i + 1}`);
      fs.mkdirSync(dir, { recursive: true });
      for (const f of frames) fs.writeFileSync(path.join(dir, `${String(rel(f.t)).padStart(6, '0')}.jpg`), Buffer.from(f.data, 'base64'));
    }
    out.runs.push(run);
    const ready = run.app.marks.find(([n]) => n === 'ready');
    console.log(a.mode, a.name, i + 1, 'ok', ok, 'ready', ready?.[1], 'frames', frames.length, run.release);
    await ctx.close();
  }
  fs.writeFileSync(a.out, JSON.stringify(out));
  await browser.close();
})().catch((e) => { console.error(e); process.exit(1); });
