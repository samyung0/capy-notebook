// A film in the app's own file viewer: how long from opening it to its first picture, and what
// playing it costs a frame. Chrome with WebGPU; film_probe.js records in the page.
//
//   node --env-file=deploy/.env.uat film_bench.mjs uat <runs> <seconds> <film.cmv>…
//     signs in as UAT's owner test account, uploads each film to the fixture workspace, opens
//     it <runs> times from the open workspace, plays it, and moves it to the trash
//   node film_bench.mjs preview <preview folder> <runs> <seconds> <film.cmv>…
//     the standalone build of the player (README: scripts/preview, or an installed
//     cmv-manimgx's cmv_manimgx/preview), served here with the films: no account, no network,
//     so its open times are the machine's own and the playback columns are what to read.
//     SLOW=<KB a second> sends the films at that rate, as a slow link would
//
// Prints one JSON line a film and run: open (ms after the open: the read link, the film's
// bytes, the engine, the first picture) and play (drawn frames a second against the film's,
// each draw's main-thread ms, the gaps between draws). HEADED=1 shows the window.
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { createRequire } from "node:module";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, "../../../..");
const need = createRequire(path.join(root, "package.json"));
const { chromium } = need("@playwright/test");

const [target, ...rest] = process.argv.slice(2);
const uat = target === "uat";
const folder = uat ? null : path.resolve(rest.shift() ?? "");
const runs = Number(rest.shift());
const seconds = Number(rest.shift());
const films = rest;
if (!(["uat", "preview"].includes(target) && runs > 0 && seconds > 0 && films.length))
  throw new Error("usage: film_bench.mjs uat|preview [<preview folder>] <runs> <seconds> <film.cmv>…");

// SLOW=<KB a second>: the films come at that rate (the preview target)
const SLOW = Number(process.env.SLOW ?? 0);
// the preview build and the films (/f/<n>.cmv), on a free port
const TYPES = { ".css": "text/css", ".html": "text/html", ".js": "text/javascript", ".wasm": "application/wasm" };
const server = uat
  ? null
  : createServer((request, response) => {
      const route = decodeURIComponent(new URL(request.url, "http://x").pathname);
      const film = route.match(/^\/f\/(\d+)\.cmv$/);
      const file = film ? films[Number(film[1])] : path.join(folder, route === "/" ? "index.html" : route);
      if (!(file && (film || file.startsWith(folder)) && existsSync(file))) {
        response.writeHead(404).end();
        return;
      }
      const bytes = readFileSync(file);
      response.writeHead(200, {
        "Content-Length": bytes.length,
        "Content-Type": TYPES[path.extname(file)] ?? "application/octet-stream",
      });
      if (!(film && SLOW)) {
        response.end(bytes);
        return;
      }
      // a slow link: the first byte after 300 ms, then SLOW KB a second in 50 ms pieces
      const piece = Math.max(1, Math.round(SLOW * 50));
      let at = 0;
      const send = () => {
        if (response.destroyed) return;
        response.write(bytes.subarray(at, at + piece));
        at += piece;
        if (at < bytes.length) setTimeout(send, 50);
        else response.end();
      };
      setTimeout(send, 300);
    });
if (server) await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const base = uat ? "https://uat.capynotebook.com" : `http://127.0.0.1:${server.address().port}`;

/** A film's header: its form, size, frame rate and length. */
function header(file) {
  const bytes = readFileSync(file);
  if (bytes.subarray(0, 4).toString() !== "CMV0") throw new Error(`${file} is not a film`);
  const meta = JSON.parse(bytes.subarray(8, 8 + bytes.readUInt32LE(4)).toString());
  return { bytes, meta };
}

const quantile = (sorted, q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
const round = (x, digits = 1) => (x === undefined ? undefined : Number(x.toFixed(digits)));
function spread(values) {
  const sorted = [...values].sort((a, b) => a - b);
  return { p50: round(quantile(sorted, 0.5)), p95: round(quantile(sorted, 0.95)), max: round(sorted.at(-1)) };
}

const browser = await chromium.launch({
  args: ["--enable-unsafe-webgpu", "--autoplay-policy=no-user-gesture-required"],
  channel: "chrome",
  headless: !process.env.HEADED,
});
const context = await browser.newContext({ viewport: { height: 900, width: 1400 } });
await context.addInitScript({ path: path.join(here, "film_probe.js") });
const page = await context.newPage();

if (process.env.DEBUG) {
  page.on("pageerror", (error) => console.error("page error:", error.message.slice(0, 400)));
  page.on("console", (message) => message.type() === "error" && console.error("console:", message.text().slice(0, 400)));
}
// every request's start, first answer and end, in epoch ms
const requests = [];
page.on("request", (request) => requests.push({ request, start: Date.now(), url: request.url() }));
page.on("response", (response) => {
  const row = requests.find((r) => r.request === response.request());
  if (row) row.answered = Date.now();
});
page.on("requestfinished", (request) => {
  const row = requests.find((r) => r.request === request);
  if (row) row.end = Date.now();
});

/** Calls UAT's API from the app's page, as the signed-in account. */
const api = (method, route, body) =>
  page.evaluate(
    async ({ body, method, route }) => {
      const token = await window.Clerk.session.getToken();
      const response = await fetch(route, {
        body: body && JSON.stringify(body),
        headers: { Authorization: `Bearer ${token}`, ...(body && { "Content-Type": "application/json" }) },
        method,
      });
      const text = await response.text();
      if (!response.ok) throw new Error(`${method} ${route}: ${response.status} ${text.slice(0, 300)}`);
      return text ? JSON.parse(text) : null;
    },
    { body, method, route }
  );

let workspace;
if (uat) {
  const { createClerkClient } = need("@clerk/backend");
  const clerk = createClerkClient({ secretKey: process.env.CLERK_SECRET_KEY });
  const { data: users } = await clerk.users.getUserList({ emailAddress: [process.env.UAT_OWNER_EMAIL], limit: 2 });
  if (users.length !== 1) throw new Error(`expected one owner test account, found ${users.length}`);
  workspace = process.env.UAT_FIXTURE_WORKSPACE_ID;
  await page.goto(base);
  await page.waitForFunction(() => window.Clerk?.loaded === true);
  // the app's own redirect to /sign-in lands first, or it takes the page from under the ticket
  await page.waitForTimeout(1500);
  const ticket = await clerk.signInTokens.createSignInToken({ expiresInSeconds: 60, userId: users[0].id });
  await page.evaluate(async (token) => {
    const attempt = await window.Clerk.client.signIn.create({ strategy: "ticket", ticket: token });
    if (attempt.status !== "complete") throw new Error(`sign-in ended ${attempt.status}`);
    await window.Clerk.setActive({ session: attempt.createdSessionId });
  }, ticket.token);
  await page.goto(`${base}/workspaces/${workspace}`);
  await page.waitForFunction(() => Boolean(window.Clerk?.session));
  await page.locator("main").waitFor();
  await page.waitForTimeout(3000);
}

/** Puts a film where the app can open it; answers its id and the address its bytes come from. */
async function place(file, bytes, index) {
  const name = `bench ${Date.now()} ${path.basename(file)}`;
  if (!uat) return { id: String(index), match: (address) => address.endsWith(`/f/${index}.cmv`) };
  const uploads = `/api/workspaces/${workspace}/sources/uploads`;
  const start = await api("POST", uploads, {
    batchId: `bench-${Date.now()}`, batchTotal: 1, contentType: "application/octet-stream",
    kind: "film", name, sizeBytes: bytes.length,
  });
  await page.evaluate(
    async ({ base64, headers, url }) => {
      const body = Uint8Array.from(atob(base64), (c) => c.charCodeAt(0));
      const response = await fetch(url, { body, headers, method: "PUT" });
      if (!response.ok) throw new Error(`the bucket answered ${response.status}`);
    },
    { base64: bytes.toString("base64"), headers: start.headers ?? {}, url: start.url }
  );
  const made = await api("POST", `${uploads}/${start.uploadId}/complete`);
  return { id: made.id, match: (address) => /\.r2\.cloudflarestorage\.com|backblazeb2\.com/.test(address) };
}

async function run(film, meta, placed) {
  let opened;
  if (uat) {
    // back to the workspace with nothing open, the probe empty
    await page.evaluate((workspace) => {
      history.pushState({}, "", `/workspaces/${workspace}`);
      dispatchEvent(new PopStateEvent("popstate"));
    }, workspace);
    await page.waitForTimeout(4000); // an earlier film's player has gone
    await page.evaluate(() => Object.assign(window.__film, { draws: [], frames: [], marks: {}, on: false }));
    requests.length = 0;
    opened = Date.now();
    await page.evaluate(
      ({ id, workspace }) => {
        history.pushState({}, "", `/workspaces/${workspace}?file=${id}`);
        dispatchEvent(new PopStateEvent("popstate"));
      },
      { id: placed.id, workspace }
    );
  } else {
    await page.goto("about:blank"); // the film before lets its GPU memory go
    requests.length = 0;
    opened = Date.now();
    await page.goto(`${base}/?film=/f/${placed.id}.cmv&name=${encodeURIComponent(path.basename(film))}`);
  }
  const drawn = meta.form === "drawn";
  const mark = drawn ? "firstDraw" : "videoReady";
  await page
    .waitForFunction((mark) => window.__film.marks[mark], mark, { timeout: Number(process.env.WAIT ?? 180_000) })
    .catch(async (error) => {
      if (process.env.SHOT) await page.screenshot({ path: process.env.SHOT });
      throw error;
    });
  const marks = await page.evaluate(() => window.__film.marks);
  const after = (t) => (t === undefined ? undefined : t - opened);
  const find = (test) => requests.find((r) => test(r.url));
  const links = find((u) => u.includes(`/files/${placed.id}/links`));
  const bytes = find(placed.match);
  const engine = requests.filter((r) => /\/vendor\/manimgx\/|\/films\/engine-frame/.test(r.url));
  if (process.env.DEBUG)
    for (const r of requests)
      console.error(`${String(after(r.start)).padStart(6)} ${String(after(r.end) ?? "").padStart(6)}  ${r.request.method()} ${new URL(r.url).host}${new URL(r.url).pathname.slice(0, 70)}`);
  const open = {
    link_ms: after(links?.end),
    bytes_start_ms: after(bytes?.start),
    bytes_first_ms: after(bytes?.answered),
    bytes_end_ms: after(bytes?.end),
    engine_start_ms: engine.length ? after(Math.min(...engine.map((r) => r.start))) : undefined,
    engine_end_ms: engine.length ? after(Math.max(...engine.map((r) => r.end ?? r.start))) : undefined,
    first_picture_ms: round(after(marks[mark]), 0),
  };

  // play it
  const length = meta.frames / meta.fps;
  const played = Math.min(seconds, Math.max(1, length - 1.5));
  await page.waitForTimeout(500);
  if (drawn) await page.locator("[role=application]").first().press("k");
  else await page.locator("video").evaluate((v) => { v.muted = true; return v.play(); });
  const quality = () =>
    drawn ? null : page.locator("video").evaluate((v) => v.getVideoPlaybackQuality().toJSON?.() ?? {
      droppedVideoFrames: v.getVideoPlaybackQuality().droppedVideoFrames,
      totalVideoFrames: v.getVideoPlaybackQuality().totalVideoFrames,
    });
  const before = await quality();
  await page.evaluate(() => { window.__film.on = true; });
  await page.waitForTimeout(played * 1000);
  const probe = await page.evaluate(() => {
    window.__film.on = false;
    return { draws: window.__film.draws, frames: window.__film.frames };
  });
  const end = await quality();

  const gaps = (times) => times.slice(1).map((t, i) => t - times[i]);
  const frameGaps = gaps(probe.frames);
  const play = { seconds: round(played), page_fps: round(1000 / (frameGaps.reduce((a, b) => a + b, 0) / frameGaps.length)) };
  if (drawn) {
    const starts = probe.draws.map(([start]) => start);
    const drawGaps = gaps(starts);
    const due = 1000 / meta.fps;
    Object.assign(play, {
      film_fps: meta.fps,
      drawn_fps: round((starts.length - 1) / ((starts.at(-1) - starts[0]) / 1000)),
      draw_ms: spread(probe.draws.map(([, ms]) => ms)),
      // a draw longer than a 60 Hz frame
      draws_over_17ms: probe.draws.filter(([, ms]) => ms > 16.7).length,
      gap_ms: spread(drawGaps),
      longest_gap_at_s: round((starts[drawGaps.indexOf(Math.max(...drawGaps))] - starts[0]) / 1000),
      // a draw that came a frame or more late, and a visible stall
      late: drawGaps.filter((g) => g > due * 1.5).length,
      over_50ms: drawGaps.filter((g) => g > 50).length,
      draws: starts.length,
    });
  } else {
    const shown = end.totalVideoFrames - before.totalVideoFrames;
    const dropped = end.droppedVideoFrames - before.droppedVideoFrames;
    Object.assign(play, { film_fps: meta.fps, shown_fps: round((shown - dropped) / played), dropped });
  }
  console.log(JSON.stringify({
    film: path.basename(film), form: meta.form, size: `${meta.width}x${meta.height}`,
    MB: round(readFileSync(film).length / 1e6, 2), target, open, play,
  }));
}

try {
  for (const [index, film] of films.entries()) {
    const { bytes, meta } = header(film);
    const placed = await place(film, bytes, index);
    try {
      for (let i = 0; i < runs; i++) await run(film, meta, placed);
    } finally {
      if (uat) await api("DELETE", `/api/files/${placed.id}`);
    }
  }
} finally {
  await browser.close();
  server?.close();
}
