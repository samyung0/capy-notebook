// Signed-in UAT probes. Reuses the private workspace lifecycle in office-open.
const run = require('./office-open.cjs');
const { createHash } = require('node:crypto');
const mode = process.argv[2];
const profile = {
  offline: false,
  latency: 80,
  downloadThroughput: 1500000,
  uploadThroughput: 500000,
};
const origin = 'https://uat-office.capynotebook.com';

function instrument({ origin }) {
  performance.setResourceTimingBufferSize(6000);
  if (window !== top) return;
  const marks = (window.probe = { long: [], keepBytes: 0 });
  new PerformanceObserver((list) => {
    for (const e of list.getEntries())
      marks.long.push([Math.round(e.startTime), Math.round(e.duration)]);
  }).observe({ type: 'longtask', buffered: true });
  const timer = setInterval(() => {
    if (window.Clerk?.loaded && window.Clerk.session) {
      marks.session = Math.round(performance.now());
      clearInterval(timer);
    }
  }, 10);
  addEventListener('message', (e) => {
    if (e.origin !== origin) return;
    if (['keep', 'initialized', 'painted', 'ready'].includes(e.data?.type)) {
      marks[e.data.type] ??= Math.round(performance.now());
      if (e.data.type === 'keep') marks.keepBytes = e.data.pages.byteLength;
    }
  });
}

function read() {
  const marks = {};
  for (const m of performance.getEntriesByType('mark')) {
    if (!m.name.startsWith('capy:office:')) continue;
    const key = m.name.slice('capy:office:'.length);
    marks[key] ??= Math.round(m.startTime);
    if (key === 'base') marks.cached = m.detail.cached;
  }
  const resources = performance.getEntriesByType('resource');
  const links = resources
    .filter((e) => new URL(e.name).pathname.endsWith('/links'))
    .map((e) => ({
      start: Math.round(e.startTime),
      queue: Math.round(e.requestStart - e.startTime),
      wait: Math.round(e.responseStart - e.requestStart),
      receive: Math.round(e.responseEnd - e.responseStart),
      end: Math.round(e.responseEnd),
      protocol: e.nextHopProtocol,
      parallel: resources.filter(
        (other) =>
          other !== e &&
          other.startTime < e.responseEnd &&
          other.responseEnd > e.startTime
      ).length,
      parallelApi: resources.filter(
        (other) =>
          other !== e &&
          other.name.startsWith(location.origin + '/api/') &&
          other.startTime < e.responseEnd &&
          other.responseEnd > e.startTime
      ).length,
      busy: window.probe.long.reduce(
        (sum, [start, d]) =>
          sum +
          Math.max(
            0,
            Math.min(e.responseEnd, start + d) - Math.max(e.startTime, start)
          ),
        0
      ),
    }));
  const release = document
    .querySelector('meta[name="capy-release"]')
    ?.content?.slice(0, 9);
  return { release, clock: performance.timeOrigin, marks, links };
}

async function open(test, file, variant, round, dwell) {
  const { page, url, requests, log } = test;
  requests.length = 0;
  await page.goto(url, { waitUntil: 'commit' });
  await page.waitForFunction(
    () => window.probe?.ready || window.probe?.failure,
    null,
    { timeout: 45000 }
  );
  if (await page.evaluate(() => !!window.probe.failure))
    throw Error(
      'Viewer failed ' + (await page.evaluate(() => window.probe.failure))
    );
  if (dwell === 'keep') {
    await page
      .waitForFunction(() => window.probe.keep, null, { timeout: 8000 })
      .catch(() => {});
    await page
      .waitForFunction(
        async () => {
          const c = await caches.open('capy-source-bytes');
          return (await c.keys()).some((x) =>
            x.url.includes('/capy-source-cache/pages/')
          );
        },
        null,
        { timeout: 3000 }
      )
      .catch(() => {});
  } else await page.waitForTimeout(800);
  if (variant === 'trace' && file.fmt === 'xlsx') {
    await page.waitForTimeout(2200);
    await page.evaluate(async (id) => {
      const start = performance.now();
      const token = await window.Clerk.session.getToken();
      window.probe.tokenMs = Math.round(performance.now() - start);
      const res = await fetch('/api/files/' + id + '/links', {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!res.ok) throw Error('Settled link ' + res.status);
      await res.arrayBuffer();
      window.probe.settledEnd = Math.round(performance.now());
    }, file.id);
  }
  const frame = page
    .frames()
    .find((f) => f.url().startsWith(origin + '/office-runtime.html'));
  if (!frame) throw Error('No frame');
  const a = await page.evaluate(read);
  if (a.links.length === 0 || requests.some((r) => r.status !== 200))
    throw Error('Unsuccessful file link');
  const f = await frame.evaluate(read);
  if (!a.release || a.release !== f.release) throw Error('Mixed releases');
  const app = await page.evaluate(async () => {
    const { long, ...probe } = window.probe;
    const c = await caches.open('capy-source-bytes');

    const first = probe.painted ?? probe.ready;
    const groups = {};
    const canvas = document.querySelector('#canvas-files');
    const board = new Set(
      canvas
        ? Object.values(JSON.parse(canvas.textContent))
            .flat()
            .map((x) => new URL(x, location.origin).pathname)
        : []
    );
    const assets = JSON.parse(
      document.querySelector('#office-prefetch').textContent
    );
    const deck = new Set(assets.pptx);
    const prefetch = new Set(
      [...document.querySelectorAll('link[rel=prefetch]')].map((l) => l.href)
    );
    for (const e of performance.getEntriesByType('resource')) {
      if (e.startTime > first) continue;
      const u = new URL(e.name);
      const kind =
        board.has(u.pathname) && prefetch.has(e.name)
          ? 'canvas'
          : u.hostname === 'uat-office.capynotebook.com'
            ? deck.has(u.pathname)
              ? 'deck'
              : 'boot'
            : u.hostname.includes('posthog') ||
                /\/(ingest|analytics|ph)\//.test(u.pathname)
              ? 'analytics'
              : u.pathname.startsWith('/api/')
                ? 'api'
                : u.pathname.endsWith('.js')
                  ? 'js'
                  : 'other';
      const g = (groups[kind] ??= {
        n: 0,
        bytes: 0,
        start: Math.round(e.startTime),
      });
      g.n++;
      g.bytes += e.transferSize;
    }
    probe.nav = Math.round(
      performance.getEntriesByType('navigation')[0].responseEnd
    );
    const frame = document.querySelector('iframe[src*="office-runtime"]');
    probe.size = [frame?.clientWidth, frame?.clientHeight];
    probe.groups = groups;
    return {
      ...probe,
      checked: Math.round(performance.now()),
      pages: (await c.keys()).filter((x) =>
        x.url.includes('/capy-source-cache/pages/')
      ).length,
      longMs: long.reduce(
        (total, [start, d]) => total + (start < probe.ready ? d : 0),
        0
      ),
    };
  });
  if (variant === 'priority' && !app.priorityRequested)
    throw Error('Priority treatment did not run');
  if (variant === 'canvas' && !app.delayedCanvas)
    throw Error('Canvas treatment did not run');
  const first = app.painted ?? app.ready;
  if (
    (mode === 'controlled' || mode === 'focus') &&
    (app.size[0] !== 970 || app.size[1] !== 805)
  )
    throw Error('Frame size changed ' + app.size);
  const startFrame = Math.round(f.clock - a.clock);
  const runtime = Object.fromEntries(
    Object.entries(f.marks).map(([k, v]) => [k, v + startFrame])
  );
  log({
    variant,
    round,
    fmt: file.fmt,
    dwell,
    release: a.release,
    first,
    app,
    marks: a.marks,
    frame: startFrame,
    runtime,
    links: a.links,
    requests: [...requests],
  });
}

async function context({ browser, ctx, app, w, log }, file, variant) {
  const c = await browser.newContext({
    storageState: await ctx.storageState(),
    viewport: { width: 1400, height: 900 },
  });
  const url = app + '/workspaces/' + w + '?file=' + file.id;
  await c.addInitScript(instrument, { origin });
  if (mode === 'focus')
    await c.addInitScript(focusChange, { variant, id: file.id });
  if (variant === 'lean' || variant === 'metadata')
    await c.addInitScript(minimal, { origin, file, w, variant });
  if (variant === 'defer') await c.addInitScript(deferIdle);
  const page = await c.newPage();
  const requests = [];
  const cd = await c.newCDPSession(page);
  await cd.send('Network.enable');
  if (mode === 'controlled' || mode === 'focus')
    await cd.send('Network.emulateNetworkConditions', profile);
  if (mode !== 'trace') await prepare(cd, app, variant);
  let priority;
  cd.on('Network.requestWillBeSent', ({ request }) => {
    if (request.url === app + '/api/files/' + file.id + '/links')
      priority = request.initialPriority;
  });
  cd.on('Network.responseReceived', ({ response: r }) => {
    if (r.url !== app + '/api/files/' + file.id + '/links') return;
    const t = r.timing;
    const id = Object.entries(r.headers).find(
      ([k]) => k.toLowerCase() === 'x-request-id'
    )?.[1];
    requests.push({
      priority,
      key: id
        ? createHash('sha256').update(id).digest('hex').slice(0, 16)
        : null,
      status: r.status,
      reused: r.connectionReused,
      protocol: r.protocol,
      send: t ? Math.round(t.sendStart) : null,
      head: t ? Math.round(t.receiveHeadersStart) : null,
    });
  });
  return { page, c, url, requests, log };
}

async function trace(env) {
  for (let i = 0; i < env.rounds; i++) {
    for (const file of env.files) {
      if (file.fmt === 'pptx' && i > 0) continue;
      const test = await context(env, file, 'trace');
      try {
        await open(
          test,
          file,
          'trace',
          i,
          file.fmt === 'docx' && i > 0 ? 'keep' : 'short'
        );
        if (file.fmt === 'docx') {
          await test.page.goto('about:blank');
          await open(test, file, 'warm', i, 'short');
        }
      } finally {
        await test.c.close();
      }
    }
  }
}

// Benchmark only. The normal HTML supplies the production Clerk script,
// security headers and asset origins. Only this test's own three files can
// enter the read-only prototype. The gateway authorizes every API read.
function minimal({ origin, file, w, variant }) {
  if (window !== top) return;
  const mark = (key, detail) =>
    performance.mark('capy:office:' + key, { detail });
  const whenBody = new Promise((resolve) => {
    if (document.body) resolve();
    else addEventListener('DOMContentLoaded', resolve, { once: true });
  });
  async function load() {
    const frame = document.createElement('iframe');
    frame.width = 970;
    frame.height = 805;
    frame.setAttribute('sandbox', 'allow-same-origin allow-scripts');
    const src = new URL('/office-runtime.html', origin);
    src.search = new URLSearchParams({
      parentOrigin: location.origin,
      format: file.fmt,
      mode: 'view',
    });
    frame.src = src.href;
    const initialized = new Promise((resolve) => {
      addEventListener('message', (e) => {
        if (e.origin !== origin || e.source !== frame.contentWindow) return;
        if (e.data?.type === 'initialized') resolve(e.data.version);
        if (e.data?.type === 'error') window.probe.failure = 'viewer';
      });
    });
    if (variant === 'lean') whenBody.then(() => document.body.append(frame));
    while (!window.Clerk?.load) await new Promise((r) => setTimeout(r, 5));
    await window.Clerk.load({
      prefetchUI: false,
      signInUrl: '/sign-in',
      signUpUrl: '/sign-up',
    });
    const session = window.Clerk.session;
    if (!session) throw Error('session');
    const token = await session.getToken();
    if (!token) throw Error('token');
    const read = async (path) => {
      const res = await fetch('/api/' + path, {
        headers: { Authorization: 'Bearer ' + token },
      });
      if (!res.ok) throw Error('api-' + res.status);
      return res.json();
    };
    mark('open');
    const path = 'files/' + file.id;
    const [links, row] = await Promise.all([
      read(path + '/links').then((v) => {
        mark('links');
        return v;
      }),
      read(path),
    ]);
    if (
      row.id !== file.id ||
      row.name !== file.name ||
      row.workspaceId !== w ||
      !row.hasBytes
    )
      throw Error('row');
    if (variant === 'metadata') document.body.append(frame);
    const data = await fetch(links.url);
    if (!data.ok) throw Error('storage');
    const bytes = await data.arrayBuffer();
    mark('base', { cached: false });
    const version = await initialized;
    if (version !== 17 || session !== window.Clerk.session)
      throw Error('changed');
    frame.contentWindow.postMessage(
      {
        version,
        type: 'load',
        format: file.fmt,
        mode: 'view',
        fileName: file.name,
        revision: 1,
        canEdit: false,
        bytes,
      },
      origin,
      [bytes]
    );
    mark('load-posted');
  }
  load().catch((e) => {
    window.probe.failure = /^(session|token|api-\d+|row|storage|changed)$/.test(
      e.message
    )
      ? e.message
      : 'load';
  });
}

function deferIdle() {
  if (window !== top) return;
  const idle = window.requestIdleCallback.bind(window);
  const cancel = window.cancelIdleCallback.bind(window);
  const pending = new Map();
  let count = 0;
  window.requestIdleCallback = (fn, opts) => {
    if (window.probe?.painted || window.probe?.ready) return idle(fn, opts);
    pending.set(--count, [fn, opts]);
    return count;
  };
  window.cancelIdleCallback = (id) => {
    if (!pending.delete(id)) cancel(id);
  };
  const timer = setInterval(() => {
    if (!window.probe?.painted && !window.probe?.ready) return;
    clearInterval(timer);
    window.probe.delayed = pending.size;
    for (const args of pending.values()) idle(...args);
    pending.clear();
  }, 20);
}

async function prepare(cd, app, variant) {
  // Pause only the top-level HTML response in all arms. Keep normal
  // Chromium network and HTTP cache behavior for every subresource.
  await cd.send('Fetch.enable', {
    patterns: [
      {
        urlPattern: app + '/workspaces/*',
        resourceType: 'Document',
        requestStage: 'Response',
      },
    ],
  });
  cd.on(
    'Fetch.requestPaused',
    async ({ requestId, responseStatusCode, responseHeaders }) => {
      if (responseStatusCode !== 200)
        return cd.send('Fetch.continueRequest', { requestId });
      const body = await cd.send('Fetch.getResponseBody', { requestId });
      let html = body.base64Encoded
        ? Buffer.from(body.body, 'base64').toString()
        : body.body;
      if (variant === 'lean' || variant === 'metadata') {
        html = html
          .replace(/<script type="module"[^>]*><\/script>/g, '')
          .replace(/<link rel="modulepreload"[^>]*>/g, '');
      }
      await cd.send('Fetch.fulfillRequest', {
        requestId,
        responseCode: 200,
        responseHeaders: responseHeaders.filter(
          (h) => !/^content-(length|encoding)$/i.test(h.name)
        ),
        body: Buffer.from(html).toString('base64'),
      });
    }
  );
}

async function compare(env) {
  const variants = ['stock', 'defer', 'lean', 'metadata'];
  env.log({
    variants,
    network: mode === 'controlled' || mode === 'focus' ? profile : null,
  });
  for (let round = 0; round < env.rounds; round++) {
    for (let j = 0; j < env.files.length; j++) {
      const file = env.files[(j + round) % env.files.length];
      for (let i = 0; i < variants.length; i++) {
        const variant = variants[(i + round + j) % variants.length];
        const test = await context(env, file, variant);
        try {
          await open(test, file, variant, round, 'short');
        } finally {
          await test.c.close();
        }
      }
    }
  }
}

// Hold only link elements emitted by canvasPrefetch.ts. All other idle work
// stays on its normal schedule, including speculative deck assets.
function focusChange({ variant, id }) {
  if (window !== top) return;
  if (variant === 'priority') {
    const fetch = window.fetch.bind(window);
    window.fetch = (input, init) => {
      const url = new URL(
        input instanceof Request ? input.url : input,
        location.href
      );
      if (url.href === location.origin + '/api/files/' + id + '/links') {
        window.probe.priorityRequested = true;
        return fetch(input, { ...init, priority: 'high' });
      }
      return fetch(input, init);
    };
    return;
  }
  if (variant !== 'canvas') return;
  const append = Element.prototype.append;
  const pending = [];
  let files;
  Element.prototype.append = function (...nodes) {
    const link = nodes[0];
    if (
      this === document.head &&
      nodes.length === 1 &&
      link instanceof HTMLLinkElement &&
      link.rel === 'prefetch'
    ) {
      const tag = document.querySelector('#canvas-files');
      if (tag) {
        files ??= new Set(
          Object.values(JSON.parse(tag.textContent))
            .flat()
            .map((x) => new URL(x, location.origin).href)
        );
        if (files.has(link.href)) {
          pending.push(link);
          return;
        }
      }
    }
    return append.apply(this, nodes);
  };
  const timer = setInterval(() => {
    if (!window.probe?.ready) return;
    clearInterval(timer);
    Element.prototype.append = append;
    window.probe.delayedCanvas = pending.length;
    for (const link of pending) document.head.append(link);
  }, 10);
}

async function focus(env) {
  const variants = ['stock', 'canvas', 'priority'];
  env.log({ variants, network: profile });
  const sheet = env.files.find((f) => f.fmt === 'xlsx');
  const word = env.files.find((f) => f.fmt === 'docx');
  for (let round = 0; round < env.rounds; round++) {
    for (let i = 0; i < variants.length; i++) {
      const variant = variants[(round + i) % variants.length];
      const test = await context(env, sheet, variant);
      try {
        await open(test, sheet, variant, round, 'short');
      } finally {
        await test.c.close();
      }
    }
    const test = await context(env, word, 'stock');
    try {
      await open(test, word, 'stock', round, 'keep');
      await test.page.goto('about:blank');
      await open(test, word, 'warm', round, 'short');
    } finally {
      await test.c.close();
    }
  }
}
run(mode === 'trace' ? trace : mode === 'focus' ? focus : compare).catch(
  (e) => {
    console.error(e.message.split('\n')[0].slice(0, 120));
    process.exitCode = 1;
  }
);
