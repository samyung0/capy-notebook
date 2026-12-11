// Cold page loads of the signed-in app on UAT: each run is a fresh browser
// context (empty HTTP cache) that carries a signed-in state saved once, loads
// one page by its address and records when each request started and ended,
// when the first page drew and when the page could be used; --warm loads it
// again in the same context, everything cached. With --trace a
// Chrome trace of each run gives the main thread's script compile and run
// time per file.
//
//   node bench/app-load/scripts/probe.cjs --offset=-80000 --runs 3 \
//     --pages canvas,todo [--trace] [--warm] [--simulate clerk,routes \
//     --routes-from earlier.json] --out result.json
//
// --offset corrects the machine clock in the page (ms; `sntp time.apple.com`
// prints the correction, pass it with its sign): a clock off by more than Clerk's token
// leeway makes Clerk refetch its token before almost every call. --origin
// replaces https://uat.capynotebook.com, --resolve maps its host to a local
// server (Chrome's --host-resolver-rules, certificate errors ignored), so a
// local build can be loaded under the app's own address and Clerk instance
// (serve-local.mjs); --throttle <latency ms>,<download kbit/s> then applies
// Chrome's network emulation to every request.
//
// Reads CLERK_SECRET_KEY and UAT_OWNER_EMAIL from deploy/.env.uat of the main
// checkout (CAPY_ENV_UAT overrides the path) and prints neither. The canvas
// page creates an empty canvas per run and trashes it afterwards.
// Never route requests through Playwright (context.route): it turns off the
// HTTP cache and changes request timing.
const fs = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const { parseArgs } = require('node:util');

const repo = path.resolve(__dirname, '../../..');
const need = createRequire(path.join(repo, 'package.json'));
const { chromium } = need('@playwright/test');
const { createClerkClient } = need('@clerk/backend');

const { values: args } = parseArgs({
  options: {
    offset: { default: '0', type: 'string' },
    origin: { default: 'https://uat.capynotebook.com', type: 'string' },
    out: { type: 'string' },
    pages: { default: 'canvas,todo', type: 'string' },
    resolve: { type: 'string' },
    'clerk-js': { default: '6.48.1', type: 'string' },
    'routes-from': { type: 'string' },
    runs: { default: '3', type: 'string' },
    simulate: { default: '', type: 'string' },
    throttle: { type: 'string' },
    trace: { default: false, type: 'boolean' },
    'trace-dir': { type: 'string' },
    warm: { default: false, type: 'boolean' },
  },
});
if (!args.out) throw new Error('--out names the result file');

const envFile =
  process.env.CAPY_ENV_UAT ??
  path.join(repo.replace(/\/\.claude\/worktrees\/[^/]+$/, ''), 'deploy/.env.uat');
const env = {};
for (const line of fs.readFileSync(envFile, 'utf8').split('\n')) {
  const hit = /^([A-Z0-9_]+)=(.*)$/.exec(line);
  if (hit) env[hit[1]] = hit[2].replace(/^(['"])(.*)\1$/, '$2');
}
const APP = args.origin;
const clerk = createClerkClient({ secretKey: env.CLERK_SECRET_KEY });
const offset = Number(args.offset);

const SKEW_FIX = `(() => {
  const Real = Date; const off = ${offset};
  class D extends Real { constructor(...a) { if (a.length === 0) super(Real.now() + off); else super(...a); }
    static now() { return Real.now() + off; } }
  globalThis.Date = D;
})();`;

// --simulate clerk,preconnect,routes: candidate changes imitated in UAT's
// page, to measure them before building them. `clerk`: Clerk's script tag,
// pinned to --clerk-js, added as the document's head appears, as index.html
// would carry it; @clerk/react finds a `data-clerk-js-script` tag and waits
// for it instead of adding its own. `preconnect` (with `clerk`): a
// credentialed preconnect to Clerk's host beside it (Clerk's host drops an
// unused connection within ~0.5 s, so it never helped). `classic` (with
// `clerk`): the tag without crossorigin. `routes`: the page's chunks requested as soon as
// the entry has run (DOMContentLoaded), as `router.loadRouteChunk` at boot
// would, instead of once Clerk has loaded: the files a cold run of the same
// deploy fetched before the page was usable (--routes-from, a probe result),
// less the entry; the canvas files the build lists (`#canvas-files`) stay
// prefetches, as the app requests them. `anonymous`: the page's own early
// Clerk tag (index.html's) made anonymous again, as it was before the
// classic tag (2026-12-07), to compare both on one deploy.
const simulate = new Set(args.simulate.split(',').filter(Boolean));
const fapiHost = Buffer.from(env.CLERK_PUBLISHABLE_KEY.slice(8), 'base64').toString().replace(/\$$/, '');
const CLERK_EARLY = `(() => {
  const add = () => {
    const s = document.createElement('script');
    s.async = true;
    // classic: no crossorigin, so the script is fetched with credentials on
    // the connection Clerk's API calls then reuse; @clerk/react's own tag is
    // anonymous, which puts them on a second connection.
    if (!${simulate.has('classic')}) s.crossOrigin = 'anonymous';
    s.src = 'https://${fapiHost}/npm/@clerk/clerk-js@${args['clerk-js']}/dist/clerk.browser.js';
    s.setAttribute('data-clerk-js-script', '');
    s.setAttribute('data-clerk-publishable-key', ${JSON.stringify(env.CLERK_PUBLISHABLE_KEY)});
    document.head.append(s);
    // The script's connection is anonymous (crossorigin); Clerk's API calls
    // send credentials, so they need a connection of their own.
    if (${simulate.has('preconnect')}) {
      const l = document.createElement('link');
      l.rel = 'preconnect';
      l.href = 'https://${fapiHost}';
      document.head.append(l);
    }
  };
  new MutationObserver((_, obs) => { if (document.head) { obs.disconnect(); add(); } })
    .observe(document, { childList: true, subtree: true });
})();`;
const ANONYMOUS_CLERK = `(() => {
  const append = Element.prototype.append;
  Element.prototype.append = function (...nodes) {
    for (const n of nodes)
      if (n instanceof HTMLScriptElement && n.hasAttribute('data-clerk-js-script')) n.crossOrigin = 'anonymous';
    return append.apply(this, nodes);
  };
})();`;
function routeFiles(page) {
  if (!args['routes-from']) throw new Error('--simulate routes needs --routes-from');
  const run = JSON.parse(fs.readFileSync(args['routes-from'], 'utf8')).runs.find((r) => r.page === page);
  const entry = new Set(run.entryFiles);
  return [...new Set(run.requests
    .filter((r) => r.path.startsWith('/assets/') && !entry.has(r.path) && /\.(js|css)$/.test(r.path) && r.start < (run.marks.usable ?? Infinity))
    .map((r) => r.path))];
}
const ROUTES_EARLY = (files) => `(() => {
  addEventListener('DOMContentLoaded', () => {
    const listed = JSON.parse(document.getElementById('canvas-files')?.textContent || '{}');
    const prefetched = new Set([...(listed.board || []), ...(listed.pages || [])].map((f) => '/' + f));
    for (const file of ${JSON.stringify(files)}) {
      const link = document.createElement('link');
      if (prefetched.has(file)) link.rel = 'prefetch';
      else {
        link.rel = file.endsWith('.css') ? 'preload' : 'modulepreload';
        if (file.endsWith('.css')) link.as = 'style';
        link.crossOrigin = '';
      }
      link.href = prefetched.has(file) ? location.origin + file : file;
      document.head.append(link);
    }
  }, { once: true });
})();`;

// Marks, in the page's own clock: the boot loader leaving #root (the first
// page drew), and the page usable: the board's root for the canvas, the To do
// list's rows (no loading list left) for /todo.
const MARKS = `(() => {
  // A canvas load makes ~250 requests, the default buffer's size: later
  // entries (/api/me among them) would be dropped.
  performance.setResourceTimingBufferSize(5000);
  window.__marks = {};
  const done = () => window.__marks.firstPage && window.__marks.usable;
  const check = () => {
    const now = performance.now();
    const root = document.getElementById('root');
    if (!window.__marks.firstPage && root && !root.querySelector('.boot-loader') && root.childElementCount > 0)
      window.__marks.firstPage = now;
    if (!window.__marks.usable) {
      if (location.pathname === '/canvas' && document.querySelector('affine-edgeless-root'))
        window.__marks.usable = now;
      if (location.pathname === '/todo' && document.querySelector('main h1') &&
          !document.querySelector('main [role="status"]'))
        window.__marks.usable = now;
    }
    return done();
  };
  const watch = () => {
    const obs = new MutationObserver(() => { if (check()) obs.disconnect(); });
    obs.observe(document.documentElement, { childList: true, subtree: true });
  };
  if (document.documentElement) watch(); else addEventListener('DOMContentLoaded', watch);
  window.__longTasks = [];
  try {
    new PerformanceObserver((list) => {
      for (const e of list.getEntries()) window.__longTasks.push([Math.round(e.startTime), Math.round(e.duration)]);
    }).observe({ buffered: true, type: 'longtask' });
  } catch {}
})();`;

async function signIn(page, email) {
  const { data: users } = await clerk.users.getUserList({ emailAddress: [email], limit: 2 });
  if (users.length !== 1) throw new Error(`expected one Clerk user, found ${users.length}`);
  for (let attempt = 0; attempt < 4; attempt++) {
    await page.goto(`${APP}/`).catch(() => {});
    await page.waitForFunction(() => window.Clerk?.loaded === true, null, { timeout: 60000 });
    await page.waitForTimeout(1500);
    const ticket = await clerk.signInTokens.createSignInToken({ expiresInSeconds: 60, userId: users[0].id });
    await page
      .evaluate(async (token) => {
        if (window.Clerk.session) return;
        const a = await window.Clerk.client.signIn.create({ strategy: 'ticket', ticket: token });
        if (a.status === 'complete') await window.Clerk.setActive({ session: a.createdSessionId });
      }, ticket.token)
      .catch(() => {});
    await page.waitForTimeout(2500);
    if (await page.evaluate(() => Boolean(window.Clerk?.session)).catch(() => false)) return;
  }
  throw new Error('sign-in did not take');
}

const call = (page, method, url, body) =>
  page.evaluate(
    async ({ method, url, body }) => {
      const token = await window.Clerk.session.getToken();
      const r = await fetch(url, {
        body: body ? JSON.stringify(body) : undefined,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        method,
      });
      return { status: r.status, text: await r.text() };
    },
    { method, url, body }
  );

// What a run's requests and marks say, relative to the navigation's start.
function readRun() {
  const r = (t) => (t == null ? null : Math.round(t));
  const short = (u) => u.replace(/^https:\/\/[^/]+/, '').replace(/\?.*$/, '');
  const nav = performance.getEntriesByType('navigation')[0];
  const rows = performance.getEntriesByType('resource').map((e) => ({
    decoded: e.decodedBodySize,
    encoded: e.encodedBodySize,
    end: r(e.responseEnd),
    host: new URL(e.name).host,
    initiator: e.initiatorType,
    path: short(e.name),
    priority: e.fetchPriority ?? null,
    renderBlocking: e.renderBlockingStatus,
    reqStart: r(e.requestStart),
    resStart: r(e.responseStart),
    start: r(e.startTime),
    transfer: e.transferSize,
  }));
  return {
    longTasks: window.__longTasks,
    marks: Object.fromEntries(Object.entries(window.__marks).map(([k, v]) => [k, r(v)])),
    nav: {
      dcl: r(nav.domContentLoadedEventEnd),
      htmlEnd: r(nav.responseEnd),
      load: r(nav.loadEventEnd),
      transfer: nav.transferSize,
      ttfb: r(nav.responseStart),
    },
    requests: rows,
    signedIn: Boolean(window.Clerk?.session),
  };
}

// The files index.html names: the entry script, its modulepreloads and
// stylesheets (the page adds more modulepreload links as routes load).
const entryFilesOf = (html) =>
  [...html.matchAll(/<(?:script type="module"[^>]*src|link rel="(?:modulepreload|stylesheet)"[^>]*href)="(\/assets\/[^"]+)"/g)].map(
    (m) => m[1]
  );

// Main-thread time per script file from a Chrome trace: compiling and running
// it (top-level evaluation and the calls it makes until the task ends), plus
// the main thread's busy time before a mark.
function scriptTime(traceBuffer, navStartTs) {
  const events = JSON.parse(traceBuffer.toString()).traceEvents;
  const main = events.find((e) => e.name === 'thread_name' && e.args?.name === 'CrRendererMain');
  const onMain = events.filter((e) => main && e.pid === main.pid && e.tid === main.tid && e.ph === 'X');
  const nav = events.find((e) => e.name === 'navigationStart' && e.pid === main?.pid);
  const t0 = nav?.ts ?? navStartTs ?? 0;
  const perFile = {};
  const add = (url, key, dur) => {
    if (!url) return;
    const file = url.replace(/^https:\/\/[^/]+/, '').replace(/\?.*$/, '');
    perFile[file] ??= { compile: 0, run: 0 };
    perFile[file][key] += dur / 1000;
  };
  const busy = [];
  for (const e of onMain) {
    const url = e.args?.data?.url || e.args?.fileName || e.args?.data?.scriptName;
    if (e.name === 'v8.compile' || e.name === 'v8.compileModule' || e.name === 'V8.CompileCode') add(url, 'compile', e.dur);
    if (e.name === 'EvaluateScript' || e.name === 'v8.evaluateModule' || e.name === 'FunctionCall') add(url, 'run', e.dur);
    if (e.name === 'RunTask' && e.dur > 0) busy.push([(e.ts - t0) / 1000, e.dur / 1000]);
  }
  const files = Object.entries(perFile)
    .map(([file, t]) => ({ compile: Math.round(t.compile), file, run: Math.round(t.run) }))
    .sort((a, b) => b.compile + b.run - (a.compile + a.run));
  return { busy, files };
}

async function openOnce(browser, state, page, setupPage, trace) {
  let canvas;
  let url = `${APP}/todo`;
  if (page === 'canvas') {
    const r = await call(setupPage, 'POST', `${APP}/api/canvases`, { title: 'app-load probe' });
    if (r.status >= 300) throw new Error(`create ${r.status} ${r.text.slice(0, 200)}`);
    canvas = JSON.parse(r.text).id;
    url = `${APP}/canvas?c=${canvas}`;
  }
  const ctx = await browser.newContext({ ignoreHTTPSErrors: Boolean(args.resolve), storageState: state, viewport: { height: 900, width: 1400 } });
  if (offset) await ctx.addInitScript(SKEW_FIX);
  await ctx.addInitScript(MARKS);
  if (simulate.has('clerk')) await ctx.addInitScript(CLERK_EARLY);
  if (simulate.has('anonymous')) await ctx.addInitScript(ANONYMOUS_CLERK);
  if (simulate.has('routes')) await ctx.addInitScript(ROUTES_EARLY(routeFiles(page)));
  const tab = await ctx.newPage();
  if (args.throttle) {
    // --throttle <latency ms>,<download kbit/s>: Chrome's own network
    // emulation, on every request of the page (local A/B runs).
    const [latency, kbps] = args.throttle.split(',').map(Number);
    const cdp = await ctx.newCDPSession(tab);
    await cdp.send('Network.emulateNetworkConditions', {
      downloadThroughput: (kbps * 1000) / 8,
      latency,
      offline: false,
      uploadThroughput: (kbps * 1000) / 16,
    });
  }
  if (trace)
    await browser.startTracing(tab, {
      categories: ['devtools.timeline', 'disabled-by-default-devtools.timeline', 'v8', 'v8.execute', 'blink.user_timing', 'loading'],
    });
  // Playwright's own timing of the other hosts' requests (Clerk, Sentry):
  // their Resource Timing hides everything but start and end without a
  // Timing-Allow-Origin header.
  const foreign = [];
  const appHost = new URL(APP).host;
  tab.on('requestfinished', (request) => {
    const host = new URL(request.url()).host;
    if (host === appHost || request.url().startsWith('blob:')) return;
    foreign.push({ t: request.timing(), url: request.url().replace(/\?.*$/, '') });
  });
  const wallStart = Date.now();
  const response = await tab.goto(url, { waitUntil: 'commit' });
  await tab
    .waitForFunction(() => window.__marks?.usable && window.__marks?.firstPage, null, { polling: 100, timeout: 60000 })
    .catch(() => {});
  // Late reads the page fires on its own (the event stream, idle prefetches).
  await tab.waitForTimeout(2000);
  const run = await tab.evaluate(readRun);
  run.entryFiles = entryFilesOf(await response.text());
  // Relative to the navigation, as the page's own entries are: connection
  // setup (dns, connect, tls), request sent, first byte, last byte.
  const origin = await tab.evaluate(() => performance.timeOrigin);
  const rel = (t, at) => (at < 0 ? null : Math.round(t.startTime + at - origin));
  run.foreign = foreign.map(({ t, url: u }) => ({
    connectEnd: rel(t, t.connectEnd),
    connectStart: rel(t, t.connectStart),
    end: rel(t, t.responseEnd),
    firstByte: rel(t, t.responseStart),
    sent: rel(t, t.requestStart),
    start: Math.round(t.startTime - origin),
    url: u,
  }));
  if (trace) {
    const buffer = await browser.stopTracing();
    // --trace-dir keeps each raw trace (for DevTools' Performance panel).
    if (args['trace-dir']) fs.writeFileSync(path.join(args['trace-dir'], `${page}-${wallStart}.json`), buffer);
    run.trace = scriptTime(buffer);
    const usable = run.marks.usable ?? Infinity;
    run.trace.busyBeforeUsable = Math.round(run.trace.busy.filter(([at]) => at < usable).reduce((a, [, d]) => a + d, 0));
    run.trace.busy = undefined;
  }
  run.page = page;
  run.wallMs = Date.now() - wallStart;
  // --warm: the same address again in the same context, everything cached.
  if (args.warm) {
    await tab.goto(url, { waitUntil: 'commit' });
    await tab
      .waitForFunction(() => window.__marks?.usable && window.__marks?.firstPage, null, { polling: 100, timeout: 60000 })
      .catch(() => {});
    await tab.waitForTimeout(2000);
    run.warm = await tab.evaluate(readRun);
    run.warm.entryFiles = run.entryFiles;
  }
  await ctx.close();
  if (canvas) {
    const d = await call(setupPage, 'DELETE', `${APP}/api/materials/${canvas}`);
    run.trashed = { id: canvas, status: d.status };
  }
  return run;
}

(async () => {
  const launch = args.resolve
    ? { args: [`--host-resolver-rules=MAP ${new URL(APP).host} ${args.resolve}`, '--ignore-certificate-errors'] }
    : {};
  const browser = await chromium.launch(launch);
  const out = { at: new Date(Date.now() + offset).toISOString(), origin: APP, runs: [], simulate: [...simulate] };
  try {
    const setup = await browser.newContext({ ignoreHTTPSErrors: Boolean(args.resolve), viewport: { height: 900, width: 1400 } });
    if (offset) await setup.addInitScript(SKEW_FIX);
    const sp = await setup.newPage();
    await signIn(sp, env.UAT_OWNER_EMAIL);
    // A killed run leaves its canvas: trash any left before measuring.
    if (args.pages.includes('canvas')) {
      const list = await call(sp, 'GET', `${APP}/api/canvases?limit=100`);
      for (const { id } of JSON.parse(list.text).items.filter((c) => c.title === 'app-load probe')) {
        const d = await call(sp, 'DELETE', `${APP}/api/materials/${id}`);
        console.log('trashed a leftover probe canvas', id, d.status);
      }
    }
    const state = await setup.storageState();
    for (let n = 0; n < Number(args.runs); n++)
      for (const page of args.pages.split(',')) {
        const run = await openOnce(browser, state, page, sp, args.trace);
        out.runs.push(run);
        console.log(page, n, JSON.stringify({ marks: run.marks, nav: run.nav, signedIn: run.signedIn }));
      }
    await setup.close();
  } finally {
    await browser.close();
    fs.writeFileSync(args.out, JSON.stringify(out, null, 1));
  }
})().catch((e) => {
  console.error(e);
  process.exit(1);
});
