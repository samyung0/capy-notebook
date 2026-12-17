// Run this benchmark only against UAT. See bench/app-load/README.md.
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { createClerkClient } = require('@clerk/backend');
const { chromium } = require('@playwright/test');
const { parseEnv } = require('node:util');
const repo = path.resolve(__dirname, '../../..');
const app = 'https://uat.capynotebook.com';
const settings = parseEnv(
  fs.readFileSync(path.join(repo, 'deploy/.env.uat'), 'utf8')
);
const fixtures = [
  'bench/editor/fixtures/office/large-gradebook.xlsx',
  'e2e/fixtures/files/rich-content/lecture.pptx',
  'bench/editor/fixtures/office/long-handbook.docx',
];

async function ticket() {
  if (settings.UAT_TARGET_AUTHORIZED !== 'true' || settings.UAT_APP_URL !== app)
    throw Error('Check UAT authorization and URL');
  const clerk = createClerkClient({ secretKey: settings.CLERK_SECRET_KEY });
  const { data } = await clerk.users.getUserList({
    emailAddress: [settings.UAT_OWNER_EMAIL],
    limit: 2,
  });
  if (data.length !== 1) throw Error('Expected one benchmark account');
  return (
    await clerk.signInTokens.createSignInToken({
      userId: data[0].id,
      expiresInSeconds: 60,
    })
  ).token;
}

// Keep the remote run independent of the Mac connection. Only a single-use
// sign-in ticket and the three public test fixtures go to the test container.
async function measure(
  browser,
  { app, token, inputs, rounds, treatment },
  inspect
) {
  const experiment = !['baseline', 'links'].includes(treatment);
  const skipDeck = treatment === 'skip-deck';
  const atRow = treatment === 'docx-row';
  const ctx = await browser.newContext();
  const setup = await ctx.newPage();
  await setup.goto(app, { waitUntil: 'domcontentloaded' });
  await setup.waitForFunction(() => window.Clerk?.loaded, null, {
    timeout: 45000,
  });
  await setup.waitForTimeout(1500);
  await setup
    .evaluate(async (ticket) => {
      const c = window.Clerk;
      const a = await c.client.signIn.create({ strategy: 'ticket', ticket });
      if (a.status !== 'complete') throw Error('Test sign-in incomplete');
      await c.setActive({ session: a.createdSessionId });
    }, token)
    .catch((error) => {
      // setActive may navigate before evaluate resolves.
      if (!error.message.includes('Execution context was destroyed'))
        throw Error('Benchmark sign-in failed');
    });
  await setup.waitForTimeout(1800);
  await setup.waitForFunction(() => !!window.Clerk?.session, null, {
    timeout: 14000,
  });
  const api = (route, method, body) =>
    setup.evaluate(
      async ({ route, method, body }) => {
        const auth = await window.Clerk.session.getToken();
        const res = await fetch(route, {
          method,
          headers: {
            Authorization: 'Bearer ' + auth,
            ...(body && { 'Content-Type': 'application/json' }),
          },
          body: body && JSON.stringify(body),
        });
        if (!res.ok)
          throw Error(
            'Benchmark API ' +
              method +
              ' ' +
              res.status +
              ' ' +
              (await res.json().catch(() => ({}))).code
          );
        return res.status === 204 ? null : res.json();
      },
      { route, method, body }
    );
  const id = crypto.randomUUID();
  const w = (
    await api('/api/workspaces', 'POST', {
      name: 'Office timing probe ' + id.slice(0, 8),
    })
  ).id;
  if (!w) throw Error('No test workspace');
  const files = [],
    assets = {},
    root = '/api/workspaces/' + w;
  let release;
  const log = (x) => console.log(JSON.stringify(x));
  log({
    browser: browser.version(),
    rounds,
    experiment,
    skipDeck,
    treatment,
    freshSnapshot: true,
    at: new Date().toISOString(),
  });
  try {
    for (const { name, data } of inputs) {
      const bytes = Buffer.from(data, 'base64');
      const route = root + '/sources/uploads';
      const start = await api(route, 'POST', {
        name,
        parseMode: 'none',
        sizeBytes: bytes.length,
        batchId: id,
        batchTotal: inputs.length,
        contentType: 'application/octet-stream',
      });
      const put = await fetch(start.url, {
        method: 'PUT',
        headers: start.headers,
        body: bytes,
      });
      if (!put.ok) throw Error('Fixture PUT ' + put.status);
      const made = await api(
        route + '/' + start.uploadId + '/complete',
        'POST'
      );
      if (!made.id) throw Error('No test file');
      files.push({ name, id: made.id, fmt: name.split('.').pop() });
    }
    log({ uploaded: files.length });
    if (inspect)
      return await inspect({ browser, ctx, app, files, w, rounds, log });
    const newPage = async (hint) => {
      const c = await browser.newContext({
        storageState: await ctx.storageState(),
        viewport: { width: 1400, height: 900 },
      });
      await c.addInitScript(
        ({ hint }) => {
          performance.setResourceTimingBufferSize(5000);
          if (window !== window.top) return;
          const timer = setInterval(() => {
            if (window.Clerk?.loaded && window.Clerk?.session) {
              performance.mark('session-seen');
              clearInterval(timer);
            }
          }, 10);
          // Model a build-supplied format hint and generated asset manifest.
          if (!hint) return;
          const prefetch = (paths) => {
            for (const p of paths) {
              const url = new URL(p, 'https://uat-office.capynotebook.com');
              if (url.origin === 'https://uat-office.capynotebook.com')
                fetch(url, { mode: 'no-cors', credentials: 'include' }).catch(
                  () => {}
                );
            }
          };
          if (hint.treatment === 'docx-row') {
            // The fixture type is known. Approximate the row callback with
            // the resource completion, leaving the actual API reader intact.
            const rows = new PerformanceObserver((list) => {
              if (
                !list
                  .getEntries()
                  .some(
                    (e) =>
                      e.name === location.origin + '/api/files/' + hint.id &&
                      e.responseStatus === 200
                  )
              )
                return;
              rows.disconnect();
              performance.mark('docx-row');
              prefetch(hint.wasm);
            });
            rows.observe({ type: 'resource', buffered: true });
            return;
          }
          const m = new MutationObserver(() => {
            const tag = document.getElementById('office-prefetch');
            if (!tag?.textContent) return;
            m.disconnect();
            const manifest = JSON.parse(tag.textContent);
            // Leave the normal frame boot alone and omit speculative deck
            // assets on a DOCX or XLSX navigation in this test context.
            if (hint.treatment === 'skip-deck') {
              tag.textContent = JSON.stringify({ ...manifest, pptx: [] });
              performance.mark('skip-deck');
              return;
            }
            const wanted = hint.fmt === 'pptx' ? manifest.pptx : hint.wasm;
            performance.mark('early');
            prefetch([...manifest.boot, ...wanted]);
          });
          m.observe(document, { subtree: true, childList: true });
        },
        { hint }
      );
      const page = await c.newPage();
      const cd = await c.newCDPSession(page);
      const blobs = new Map();
      const errors = new Set();
      page.on('response', (r) => {
        if (r.status() >= 400 && r.url().startsWith(app + '/api/'))
          errors.add(r.status());
      });
      cd.on('Network.requestWillBeSent', (e) => {
        const url = new URL(e.request.url);
        if (
          e.request.method === 'GET' &&
          url.hostname.endsWith('.r2.cloudflarestorage.com')
        )
          blobs.set(e.requestId, {
            start: e.wallTime * 1000,
            clock: e.timestamp,
          });
      });
      cd.on('Network.responseReceived', (e) => {
        const blob = blobs.get(e.requestId);
        if (!blob) return;
        const t = e.response.timing;
        // The CDP message itself can arrive after the body on a busy VM.
        if (t && t.receiveHeadersStart >= 0)
          blob.firstByte =
            blob.start +
            (t.requestTime - blob.clock) * 1000 +
            t.receiveHeadersStart;
        blob.status = e.response.status;
        blob.reused = e.response.connectionReused;
        if (blob.firstByte) blob.ttfb = Math.round(blob.firstByte - blob.start);
      });
      cd.on('Network.loadingFinished', (e) => {
        const blob = blobs.get(e.requestId);
        if (!blob) return;
        blob.end = blob.start + (e.timestamp - blob.clock) * 1000;
        blob.bytes = e.encodedDataLength;
      });
      await cd.send('Network.enable');
      page.on('request', (req) => {
        const u = new URL(req.url());
        if (u.origin !== 'https://uat-office.capynotebook.com') return;
        const found =
          /\/(docx|xlsx|pptx)_view(?:er)?_wasm_bg-[\w-]+\.wasm$/.exec(
            u.pathname
          );
        if (found) assets[found[1]] = [u.pathname];
      });
      return { page, blobs, errors, c };
    };
    const collect = async (
      { page, blobs, errors },
      file,
      round,
      mode,
      t = 0
    ) => {
      await page
        .waitForFunction(
          () => performance.getEntriesByName('capy:office:ready').length > 0,
          null,
          { timeout: 60000 }
        )
        .catch(async (e) => {
          const marks = await page
            .evaluate(() =>
              performance
                .getEntriesByType('mark')
                .map((m) => m.name)
                .filter((n) => n.startsWith('capy:office:'))
            )
            .catch(() => []);
          log({ failed: file.fmt, mode, round, marks, apiErrors: [...errors] });
          throw e;
        });
      await page.waitForTimeout(800);
      const frame = page
        .frames()
        .find((f) => f.url().includes('/office-runtime.html'));
      if (!frame) throw Error('No Office frame');
      const read = ({ base, t }) => {
        const o = performance.timeOrigin,
          ms = (x) => Math.round(x + o - (base ?? o + t));
        const marks = {},
          req = {};
        for (const m of performance.getEntriesByType('mark')) {
          if (
            !/^(capy:office:|session-seen|early$|skip-deck$|docx-row$)/.test(
              m.name
            )
          )
            continue;
          const k = m.name.replace('capy:office:', '');
          marks[k] ??= ms(m.startTime);
          if (k === 'base') marks.cached = m.detail.cached;
        }
        for (const e of performance.getEntriesByType('resource')) {
          if (ms(e.startTime) < 0) continue;
          const u = new URL(e.name),
            p = u.pathname;
          const k =
            p === '/api/me'
              ? 'me'
              : p.endsWith('/links')
                ? 'link'
                : /^\/api\/files\/[^/]+$/.test(p)
                  ? 'row'
                  : /^\/api\/workspaces\/[^/]+$/.test(p)
                    ? 'workspace'
                    : p.endsWith('clerk.browser.js')
                      ? 'clerk'
                      : p.endsWith('/v1/environment')
                        ? 'environment'
                        : p.endsWith('/v1/client')
                          ? 'client'
                          : p.endsWith('.wasm')
                            ? p.split('/').pop().split('-')[0]
                            : null;
          if (k)
            req[k] ??= [ms(e.startTime), ms(e.responseEnd), e.transferSize];
        }
        const nav = performance.getEntriesByType('navigation')[0];
        return {
          origin: o,
          marks,
          req,
          html: t ? null : ms(nav.responseEnd),
          release: document
            .querySelector('meta[name="capy-release"]')
            ?.content?.slice(0, 9),
        };
      };
      const a = await page.evaluate(read, { t }),
        base = a.origin + t;
      const f = await frame.evaluate(read, { base, t: 0 });
      release ??= a.release;
      if (!release || a.release !== release || f.release !== release)
        throw Error('Deployment changed');
      const b = [...blobs.values()]
        .filter(
          (b) =>
            b.start >= base - 1 && b.end && b.end < base + a.marks.ready + 10
        )
        .sort((x, y) => y.bytes - x.bytes)[0];
      const blob = b
        ? {
            start: Math.round(b.start - base),
            firstByte: b.firstByte ? Math.round(b.firstByte - base) : null,
            end: Math.round(b.end - base),
            bytes: b.bytes,
            ttfb: b.ttfb,
            status: b.status,
            reused: b.reused,
          }
        : null;
      const start = Math.round(f.origin - base),
        first = a.marks.painted ?? a.marks.ready;
      if (
        start < 0 ||
        !a.marks.base ||
        !first ||
        !f.marks['load-received'] ||
        !f.marks['chunk:' + file.fmt + '-view:end']
      )
        throw Error('Incomplete frame');
      log({
        round,
        mode,
        fmt: file.fmt,
        release,
        first,
        html: a.html,
        app: a.marks,
        req: a.req,
        frame: start,
        runtime: f.marks,
        frameReq: f.req,
        blob,
      });
    };
    const link = async (file, round, early, warm) => {
      const { fmt } = file;
      const test = await newPage(
        early ? { fmt, treatment, id: file.id, wasm: assets[fmt] ?? [] } : null
      );
      try {
        const url = app + '/workspaces/' + w + '?file=' + file.id;
        await test.page.goto(url, { waitUntil: 'commit' });
        await collect(
          test,
          file,
          round,
          early ? (treatment === 'experiment' ? 'early' : treatment) : 'cold'
        );
        if (warm) {
          await test.page.goto('about:blank');
          await test.page.goto(url, { waitUntil: 'commit' });
          await collect(test, file, round, 'warm');
        }
      } finally {
        await test.c.close();
      }
    };
    // One unscored navigation discovers the release-specific engine path.
    if (experiment && !skipDeck)
      for (const file of files) {
        if (atRow && file.fmt !== 'docx') continue;
        const test = await newPage(null);
        try {
          await test.page.goto(app + '/workspaces/' + w + '?file=' + file.id, {
            waitUntil: 'commit',
          });
          await test.page.waitForFunction(
            () => performance.getEntriesByName('capy:office:ready').length > 0,
            null,
            { timeout: 45000 }
          );
        } finally {
          await test.c.close();
        }
        if (!assets[file.fmt] && file.fmt !== 'pptx')
          throw Error('Engine URL missing ' + file.fmt);
      }
    if (treatment === 'baseline') {
      // A settled signed-in tab isolates file delivery from application boot.
      // Only durations and byte counts leave the browser.
      const sheet = files.find((f) => f.fmt === 'xlsx');
      for (let i = 0; i < rounds; i++) {
        const result = await setup.evaluate(async (fileId) => {
          const auth = await window.Clerk.session.getToken();
          const start = performance.now();
          const res = await fetch('/api/files/' + fileId + '/links', {
            headers: { Authorization: 'Bearer ' + auth },
          });
          if (!res.ok) throw Error('Link request failed ' + res.status);
          const { url } = await res.json();
          const link = performance.now();
          const file = await fetch(url, { cache: 'no-store' });
          if (!file.ok) throw Error('File request failed ' + file.status);
          const headers = performance.now();
          const bytes = (await file.arrayBuffer()).byteLength;
          return {
            linkMs: Math.round(link - start),
            headersMs: Math.round(headers - link),
            bodyMs: Math.round(performance.now() - headers),
            bytes,
          };
        }, sheet.id);
        log({ delivery: i, ...result });
      }
      const test = await newPage(null),
        { page } = test;
      try {
        await page.goto(app + '/workspaces/' + w);
        const rail = page
          .getByRole('navigation', { name: 'Workspace' })
          .getByRole('button', { exact: true, name: 'Files' });
        await rail.waitFor();
        if ((await rail.getAttribute('aria-current')) !== 'page')
          await rail.click();
        const row = (file) =>
          page
            .locator('[data-workspace-file-tree] a')
            .filter({ hasText: file.name })
            .first();
        await row(files[0]).waitFor();
        await page.waitForTimeout(5000);
        for (let round = 0; round <= rounds; round++)
          for (const file of files) {
            const t = await row(file).evaluate((el) => {
              performance.clearMarks();
              const start = performance.now();
              el.click();
              return start;
            });
            await collect(
              test,
              file,
              round,
              round ? 'switch' : 'first-click',
              t
            );
          }
      } finally {
        await test.c.close();
      }
    }
    for (let round = 0; round < rounds; round++) {
      const i = round % files.length;
      for (const file of [...files.slice(i), ...files.slice(0, i)]) {
        if (atRow && file.fmt !== 'docx') continue;
        if (skipDeck && file.fmt === 'pptx') continue;
        if (experiment && round % 2 === 1) await link(file, round, true, false);
        await link(file, round, false, !experiment);
        if (experiment && round % 2 === 0) await link(file, round, true, false);
      }
    }
  } finally {
    await api(root, 'DELETE');
    log({ workspaceTrashed: true });
    await ctx.close();
  }
}

async function run(inspect) {
  const [mode, roundsText, host, container] = process.argv.slice(2);
  const rounds = Number(roundsText);
  if (
    (inspect
      ? !['trace', 'entry', 'controlled', 'focus'].includes(mode) || !!host
      : !['baseline', 'links', 'experiment', 'skip-deck', 'docx-row'].includes(
          mode
        )) ||
    !Number.isInteger(rounds) ||
    rounds < 1 ||
    rounds > 6
  )
    throw Error(
      inspect
        ? 'Use trace, entry, controlled or focus and 1–6 local rounds'
        : 'Use baseline, links, experiment, skip-deck or docx-row and 1–6 rounds'
    );
  if (
    (host || container) &&
    (host !== (process.env.UAT_APP_HOST || 'root@159.195.250.206') ||
      !/^[\w.@-]+$/.test(host) ||
      host.startsWith('-') ||
      !/^capy-office-bench-[a-z0-9-]+$/.test(container))
  )
    throw Error('Check SSH target and container');
  const inputs = fixtures.map((f) => ({
    name: path.basename(f),
    data: fs.readFileSync(path.join(repo, f), 'base64'),
  }));
  const args = {
    app,
    token: await ticket(),
    inputs,
    rounds,
    treatment: mode,
  };
  if (!host) {
    const browser = await chromium.launch();
    try {
      await measure(browser, args, inspect);
    } finally {
      await browser.close();
    }
    return;
  }
  const remote = spawn(
    'ssh',
    [
      '-o',
      'BatchMode=yes',
      '-o',
      'IdentitiesOnly=yes',
      '-o',
      'StrictHostKeyChecking=yes',
      '-i',
      path.join(process.env.HOME, '.ssh/id_ed25519_capy_uat'),
      host,
      'docker',
      'exec',
      '-i',
      container,
      'node',
      '-',
    ],
    { stdio: ['pipe', 'inherit', 'inherit'] }
  );
  const exit = new Promise((resolve, reject) => {
    remote.on('exit', resolve);
    remote.on('error', reject);
    remote.stdin.on('error', reject);
  });
  remote.stdin.end(
    measure.toString() +
      '\n' +
      'require("playwright-core").chromium.launch().then(async b=>{try{await measure(b,' +
      JSON.stringify(args) +
      ')}finally{await b.close()}}).catch(e=>{console.error(e.message.split("\\n")[0].slice(0,100));process.exitCode=1})'
  );
  if ((await exit) !== 0) throw Error('Remote probe failed');
}
module.exports = run;
if (require.main === module)
  run().catch((e) => {
    console.error(e.message.split('\n')[0].slice(0, 120));
    process.exitCode = 1;
  });
