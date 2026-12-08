// The question canvas picture service (Epo 2026-12-08, Q3 A): a quiz or bank
// question's board, drawn by the app's own picture code in a headless Chromium,
// so a canvas an MCP agent drew gets the picture Done in the quiz editor makes.
//
// POST /render takes the board's saved document (a Yjs v1 update, the raw
// bytes) and answers the picture (WebP, JPEG or PNG, at most 300 KiB, as
// `toImage` makes it). A board the page refuses is 422 with its reason; a
// render that fails or overruns RENDER_MS is 503 and the page is loaded again.
// More than QUEUE_MAX boards waiting is 503 at once, and a board whose caller
// left before its turn is not drawn. GET /health answers while the page is
// loaded.
//
// One browser, one page, one render at a time: the server's calls queue. The
// page (src/boardRender/main.ts, built into PAGE_DIR) is served to the browser
// from this process on loopback, and every other request the page makes is
// refused, so a board reaches nothing outside the container.

import { readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { extname, join, normalize } from 'node:path';
import { chromium } from 'playwright-core';

const PORT = 8095;
const PAGE_DIR = process.env.BOARD_RENDER_PAGE_DIR ?? '/srv/board-render/page';
/** The question board's saved document is at most 400 KiB (DRAWING_BOARD_MAX);
 * this is the body cap with room to spare. */
const BODY_MAX = 1 << 20;
/** How long one render may take before it is given up. */
const RENDER_MS = 20_000;
/** Boards waiting for their turn past which a new one is turned away: each
 * takes up to RENDER_MS, and the gateway gives up after 45 s. */
const QUEUE_MAX = 4;
/** Renders before the page is loaded afresh, which keeps what a long-lived page
 * might hold on to in check. */
const PAGE_RENDERS = 200;
/** The screen the board mounts on; the picture is the answer area at 1568 px
 * wide whatever its size. */
const VIEWPORT = { height: 1000, width: 1600 };

const TYPES = {
  '.css': 'text/css',
  '.html': 'text/html',
  '.js': 'text/javascript',
  '.json': 'application/json',
  '.svg': 'image/svg+xml',
  '.ttf': 'font/ttf',
  '.wasm': 'application/wasm',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
};

function log(level, message, fields = {}) {
  process.stdout.write(
    `${JSON.stringify({ level, message, service: 'board-render', time: new Date().toISOString(), ...fields })}\n`
  );
}

/** The built page's files on loopback, for the browser alone. */
function servePage() {
  const files = createServer(async (req, res) => {
    let path;
    try {
      path = normalize(
        decodeURIComponent(new URL(req.url, 'http://page').pathname)
      );
    } catch {
      return res.writeHead(400).end();
    }
    if (path.includes('..')) return res.writeHead(400).end();
    try {
      const body = await readFile(
        join(PAGE_DIR, path === '/' ? 'board-render.html' : path)
      );
      res.writeHead(200, {
        'Content-Type': TYPES[extname(path)] ?? 'application/octet-stream',
      });
      res.end(body);
    } catch {
      res.writeHead(404).end();
    }
  });
  return new Promise((resolve) => {
    files.listen(0, '127.0.0.1', () =>
      resolve(`http://127.0.0.1:${files.address().port}`)
    );
  });
}

const origin = await servePage();
let browser;
let context;
let page;
let renders = 0;

/** Closes the page and its context; the next render opens them afresh. */
async function closePage() {
  page = undefined;
  await context?.close().catch(() => undefined);
  context = undefined;
}

/** A fresh page, the browser launched again if it went. */
async function openPage() {
  await closePage();
  if (!browser?.isConnected()) {
    browser = await chromium.launch({
      args: ['--disable-gpu', '--disable-dev-shm-usage'],
    });
    browser.on('disconnected', () => log('warn', 'browser left'));
  }
  context = await browser.newContext({
    deviceScaleFactor: 1,
    viewport: VIEWPORT,
  });
  await context.route('**/*', (route) => {
    const url = route.request().url();
    if (url.startsWith(`${origin}/`)) return route.continue();
    log('warn', 'refused a request', { url: url.slice(0, 200) });
    return route.abort();
  });
  const opened = await context.newPage();
  opened.on('crash', () => log('warn', 'page crashed'));
  opened.on('pageerror', (error) =>
    log('warn', 'page error', { error: error.message })
  );
  await opened.goto(`${origin}/board-render.html`);
  await opened.waitForFunction(
    () => typeof window.capyRenderBoard === 'function'
  );
  page = opened;
  renders = 0;
}

/** Renders one board on the page; a board the page refuses is its reason
 * (`refused`). Any other failure is the page's: it is closed and thrown. */
async function render(board) {
  if (!page || page.isClosed() || renders >= PAGE_RENDERS) await openPage();
  renders += 1;
  let timer;
  const overrun = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`render overran ${RENDER_MS} ms`)),
      RENDER_MS
    );
  });
  try {
    const drawn = await Promise.race([
      page.evaluate(async (saved) => {
        try {
          return { picture: await window.capyRenderBoard(saved) };
        } catch (error) {
          const message =
            error instanceof Error ? error.message : String(error);
          return error?.name === 'BoardRefused'
            ? { refused: message }
            : { failed: message };
        }
      }, board.toString('base64')),
      overrun,
    ]);
    if (drawn.failed) throw new Error(drawn.failed);
    return drawn;
  } catch (error) {
    // The page is in an unknown state: the next render loads it afresh.
    await closePage();
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/** One task at a time, in the order asked. */
let queue = Promise.resolve();
let waiting = 0;
const enqueue = (task) => {
  const turn = queue.then(task);
  queue = turn.catch(() => undefined);
  return turn;
};

/** Loads the page again after a failure, so health answers without traffic. */
const reload = () =>
  enqueue(openPage).catch((error) =>
    log('error', 'page did not load', { error: error.message })
  );

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > BODY_MAX) {
        reject(Object.assign(new Error('board too large'), { status: 413 }));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

const json = (res, status, body) =>
  res
    .writeHead(status, { 'Content-Type': 'application/json' })
    .end(JSON.stringify(body));

createServer(async (req, res) => {
  if (req.method === 'GET' && req.url === '/health')
    return page ? json(res, 200, { ok: true }) : json(res, 503, { ok: false });
  if (req.method !== 'POST' || req.url !== '/render')
    return json(res, 404, { message: 'not found' });
  const started = Date.now();
  let board;
  try {
    board = await readBody(req);
  } catch (error) {
    return json(res, error.status ?? 400, { message: error.message });
  }
  if (board.length === 0) return json(res, 400, { message: 'no board' });
  if (waiting >= QUEUE_MAX) {
    log('warn', 'busy', { waiting });
    return json(res, 503, { message: 'busy' });
  }
  // The gateway gives up on a long wait: its board is not drawn then.
  let gone = false;
  res.on('close', () => {
    gone = !res.writableEnded;
  });
  waiting += 1;
  try {
    const drawn = await enqueue(() => {
      waiting -= 1;
      return gone ? { gone: true } : render(board);
    });
    if (drawn.gone) {
      log('info', 'caller left', { bytes: board.length });
      return;
    }
    if (drawn.refused) {
      log('info', 'board refused', {
        bytes: board.length,
        reason: drawn.refused,
      });
      return json(res, 422, { message: drawn.refused });
    }
    const picture = Buffer.from(drawn.picture.data, 'base64');
    log('info', 'board rendered', {
      bytes: board.length,
      ms: Date.now() - started,
      picture: picture.length,
      type: drawn.picture.type,
    });
    res.writeHead(200, {
      'Content-Length': picture.length,
      'Content-Type': drawn.picture.type,
    });
    res.end(picture);
  } catch (error) {
    log('error', 'render failed', {
      error: error.message,
      ms: Date.now() - started,
    });
    json(res, 503, { message: 'the picture could not be made' });
    reload();
  }
}).listen(PORT, () => {
  log('info', 'listening', { port: PORT });
  // The page loads ahead of the first call, in the queue so no render opens a
  // second one meanwhile; a failure here is tried again by the first render.
  reload();
});
