// Memory of "Live fractals" (the mock film with a fractal layer on each of its 4 slides) in the
// file viewer, against the app's dev server with mocks. Opens a non-film file first (the
// baseline), then the film in the same page; for each slide: plays to its end (its sliders
// show), drags each slider for a few seconds, lets it settle. Then slide 1 again with repeated
// drags, a forced collection, and the file viewer back on the non-film file.
//
// At each phase it records: macOS's memory footprint per Chrome process type, the page's JS heap,
// a ledger of WebGPU objects in each realm (the engine frame's ManimGX device; the page's own
// devices, which are the fractal layers'), the engine's WebAssembly memory, the take fed to the
// engine, the fractal canvases, and a memory-infra dump's largest allocators per process. One
// JSON line per phase to stdout; progress to stderr.
// usage: node live_fractals_memory.mjs <playwright module path> <base url> [drag seconds]
// (WIDTH=n window width in CSS pixels, SCALE=2 for a 2x screen, ROUNDS=n repeated drag rounds,
// CLEAR_MEASURES=1 clears the page's performance measures each second: React's development build
// adds one per component render, about 5,000 a second while a slider moves, and the timeline
// keeps them all, about 30 MB of the renderer per 6 s of dragging that a production build lacks)
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const [pw, base, dragArg = "3"] = process.argv.slice(2);
const DRAG_MS = Number(dragArg) * 1000;
const ROUNDS = Number(process.env.ROUNDS ?? 3);
const FILM = "f_bio_film_live_fractals";
const OTHER = "f_1"; // Cell structure.pdf
const run = promisify(execFile);
const log = (...a) => console.error(...a);

const { chromium } = await import(pw);
const browser = await chromium.launch({
  args: ["--enable-unsafe-webgpu", "--js-flags=--expose-gc"],
  channel: "chrome",
});
const context = await browser.newContext({
  deviceScaleFactor: Number(process.env.SCALE ?? 1),
  viewport: { height: 900, width: Number(process.env.WIDTH ?? 1400) },
});

// A WebGPU ledger in every realm: the engine frame's (ManimGX) and the page's (fractal layers).
await context.addInitScript(() => {
  if (!("GPUDevice" in window)) return;
  const realm = location.pathname.endsWith("/films/engine-frame.html") ? "engine" : "page";
  const BPP = {
    bgra8unorm: 4, depth24plus: 4, "depth24plus-stencil8": 4, depth32float: 4,
    "depth32float-stencil8": 8, r16float: 2, r32float: 4, r8unorm: 1, rg16float: 4,
    rg32float: 8, rgba16float: 8, rgba32float: 16, rgba8uint: 4, rgba8unorm: 4,
    "rgba8unorm-srgb": 4,
  };
  const L = {
    devices: { made: 0, destroyed: 0, lost: 0 }, live: new Map(), memory: null, nextId: 1,
    made: { buffer: 0, texture: 0 }, madeBytes: { buffer: 0, texture: 0 },
    fed: 0, feeds: 0, writeBuffer: 0, configure: [],
  };
  window.__ledger = L;
  const ids = new WeakMap();
  const gone = new FinalizationRegistry((id) => L.live.delete(id));
  const keep = (object, kind, label, bytes) => {
    const id = L.nextId++;
    ids.set(object, id);
    L.live.set(id, { bytes, kind, label });
    L.made[kind]++;
    L.madeBytes[kind] += bytes;
    gone.register(object, id);
    return object;
  };
  const deviceIds = new WeakMap();
  let nextDevice = 1;
  const requestDevice = GPUAdapter.prototype.requestDevice;
  GPUAdapter.prototype.requestDevice = async function (...args) {
    const device = await requestDevice.apply(this, args);
    deviceIds.set(device, nextDevice++);
    L.devices.made++;
    device.lost.then(() => L.devices.lost++);
    return device;
  };
  const D = GPUDevice.prototype;
  const destroyDevice = D.destroy;
  D.destroy = function () {
    L.devices.destroyed++;
    for (const [id, r] of L.live) if (r.deviceId === deviceIds.get(this)) L.live.delete(id);
    return destroyDevice.call(this);
  };
  const dims = (size) =>
    Array.isArray(size) || size[Symbol.iterator]
      ? [...size].concat([1, 1, 1]).slice(0, 3)
      : [size.width, size.height ?? 1, size.depthOrArrayLayers ?? 1];
  const createBuffer = D.createBuffer;
  D.createBuffer = function (desc) {
    const b = keep(createBuffer.call(this, desc), "buffer", desc.label || "(none)", Number(desc.size));
    L.live.get(ids.get(b)).deviceId = deviceIds.get(this);
    return b;
  };
  const createTexture = D.createTexture;
  D.createTexture = function (desc) {
    const [w, h, d] = dims(desc.size);
    let bytes = 0;
    for (let l = 0; l < (desc.mipLevelCount ?? 1); l++) bytes += Math.max(1, w >> l) * Math.max(1, h >> l) * d;
    bytes *= (BPP[desc.format] ?? 4) * (desc.sampleCount ?? 1);
    const t = keep(createTexture.call(this, desc), "texture", desc.label || `(none) ${desc.format}`, bytes);
    L.live.get(ids.get(t)).deviceId = deviceIds.get(this);
    return t;
  };
  for (const [kind, proto] of [["buffer", GPUBuffer.prototype], ["texture", GPUTexture.prototype]]) {
    const destroy = proto.destroy;
    proto.destroy = function () {
      L.live.delete(ids.get(this));
      return destroy.call(this);
    };
  }
  const writeBuffer = GPUQueue.prototype.writeBuffer;
  GPUQueue.prototype.writeBuffer = function (buffer, offset, data, dataOffset, size) {
    L.writeBuffer += size ?? data.byteLength;
    return writeBuffer.apply(this, arguments);
  };
  const configure = GPUCanvasContext.prototype.configure;
  GPUCanvasContext.prototype.configure = function (config) {
    L.configure.push({ alphaMode: config.alphaMode, format: config.format, device: deviceIds.get(config.device) });
    return configure.call(this, config);
  };
  for (const name of ["instantiate", "instantiateStreaming"]) {
    const f = WebAssembly[name];
    WebAssembly[name] = async function () {
      const result = await f.apply(this, arguments);
      const exports = (result.instance ?? result).exports;
      if (exports?.memory && (!L.memory || exports.memory.buffer.byteLength > 0)) L.memory = exports.memory;
      return result;
    };
  }
  if (realm === "engine") {
    let engine;
    Object.defineProperty(window, "engine", {
      configurable: true,
      get: () => engine,
      set: (promise) => {
        engine = promise.then((e) => {
          const feed = e.Player.prototype.feed;
          e.Player.prototype.feed = function (bytes) {
            L.fed += bytes.byteLength;
            L.feeds++;
            return feed.call(this, bytes);
          };
          return e;
        });
      },
    });
  }
  window.__ledgerNow = () => {
    const out = { buffers: 0, textures: 0, devicesAlive: new Set(), byLabel: {} };
    for (const r of L.live.values()) {
      out[r.kind === "buffer" ? "buffers" : "textures"] += r.bytes;
      if (r.deviceId) out.devicesAlive.add(r.deviceId);
      const k = `${r.kind}:${r.label}`;
      out.byLabel[k] = (out.byLabel[k] ?? 0) + r.bytes;
    }
    const top = Object.entries(out.byLabel).sort((a, b) => b[1] - a[1]).slice(0, 6)
      .map(([k, b]) => [k, +(b / 2 ** 20).toFixed(2)]);
    return {
      realm, buffers_MB: +(out.buffers / 2 ** 20).toFixed(2), textures_MB: +(out.textures / 2 ** 20).toFixed(2),
      devices: { ...L.devices }, devicesWithLiveObjects: out.devicesAlive.size, top,
      made: L.made, madeMB: { buffer: +(L.madeBytes.buffer / 2 ** 20).toFixed(1), texture: +(L.madeBytes.texture / 2 ** 20).toFixed(1) },
      wasm_MB: L.memory ? +(L.memory.buffer.byteLength / 2 ** 20).toFixed(1) : 0,
      fed_MB: +(L.fed / 2 ** 20).toFixed(2), feeds: L.feeds,
      writeBuffer_MB: +(L.writeBuffer / 2 ** 20).toFixed(2), configures: L.configure.length,
    };
  };
});

if (process.env.CLEAR_MEASURES)
  await context.addInitScript(() => {
    if (!location.pathname.endsWith("/films/engine-frame.html")) setInterval(() => performance.clearMeasures(), 1000);
  });
const cdp = await browser.newBrowserCDPSession();
const page = await context.newPage();
page.on("pageerror", (e) => log("page error:", e.message));
const pageCdp = await context.newCDPSession(page);

const UNIT = { B: 2 ** -20, KB: 2 ** -10, MB: 1, GB: 1024 };
async function footprint() {
  const procs = (await cdp.send("SystemInfo.getProcessInfo")).processInfo;
  let out = "";
  try {
    out = (await run("footprint", procs.flatMap((p) => ["-p", String(p.id)]), { maxBuffer: 1 << 24 })).stdout;
  } catch (e) {
    out = e.stdout ?? "";
  }
  const now = {};
  for (const line of out.split("\n")) {
    const head = line.match(/\[(\d+)\]:.*Footprint: ([\d.]+) (\w+)/);
    if (head) now[Number(head[1])] = Number(head[2]) * UNIT[head[3]];
  }
  const byType = {};
  for (const p of procs) byType[p.type] = Math.round((byType[p.type] ?? 0) + (now[p.id] ?? 0));
  // the tracing service is the memory-infra dumps' own: left out of the total
  const total = Object.entries(byType).filter(([k]) => !k.startsWith("tracing")).reduce((a, [, b]) => a + b, 0);
  return { total, ...byType };
}

// memory-infra: the allocators that matter here, per process (exact keys), and every Dawn device
const KEEP = new Set([
  "gpu/angle", "gpu/dawn", "gpu/shared_images", "gpu/transfer_memory", "ioaccelerator", "malloc",
  "shared_memory", "skia", "blink_gc", "canvas", "cc/tile_memory", "gpu/mapped_memory", "v8",
  "partition_alloc/partitions/array_buffer", "partition_alloc/partitions/buffer", "web_cache",
]);
async function dump() {
  const events = [];
  const onData = ({ value }) => events.push(...value);
  cdp.on("Tracing.dataCollected", onData);
  const done = new Promise((resolve) => cdp.once("Tracing.tracingComplete", resolve));
  await cdp.send("Tracing.start", {
    traceConfig: { includedCategories: ["disabled-by-default-memory-infra"], memoryDumpConfig: { triggers: [] }, recordMode: "recordAsMuchAsPossible" },
    transferMode: "ReportEvents",
  });
  await cdp.send("Tracing.requestMemoryDump", { levelOfDetail: "detailed" });
  await cdp.send("Tracing.end");
  await done;
  cdp.off("Tracing.dataCollected", onData);
  const names = {};
  for (const e of events) if (e.ph === "M" && e.name === "process_name") names[e.pid] = e.args.name;
  const out = {};
  for (const e of events.filter((x) => x.ph === "v" && x.args?.dumps)) {
    const name = names[e.pid] ?? String(e.pid);
    if (!/GPU|Renderer/i.test(name)) continue;
    const rows = {};
    for (const [key, a] of Object.entries(e.args.dumps.allocators ?? {})) {
      const device = /^gpu\/dawn\/device_[^/]+$/.test(key);
      if (!(KEEP.has(key) || device) || !a.attrs?.size) continue;
      const mb = Number.parseInt(a.attrs.size.value, 16) / 2 ** 20;
      if (mb >= 0.5 || device) rows[key] = +mb.toFixed(device ? 2 : 1);
    }
    if (Object.keys(rows).length) out[`${name} ${e.pid}`] = rows;
  }
  return out;
}

async function state() {
  const { usedSize } = await pageCdp.send("Runtime.getHeapUsage");
  const engineFrame = page.frames().find((f) => f.url().includes("/films/engine-frame.html"));
  const engine = engineFrame ? await engineFrame.evaluate(() => window.__ledgerNow?.()).catch(() => null) : null;
  const pageLedger = await page.evaluate(() => window.__ledgerNow?.());
  const canvases = await page.evaluate(() =>
    [...document.querySelectorAll("canvas")].map((c) => ({ w: c.width, h: c.height, shown: c.style.display !== "none" && c.isConnected }))
  );
  const measures = await page.evaluate(() => performance.getEntriesByType("measure").length);
  return { js_heap_MB: +(usedSize / 2 ** 20).toFixed(1), measures, engine, page: pageLedger, canvases, engineFrames: page.frames().filter((f) => f.url().includes("engine-frame")).length };
}

const records = [];
async function record(phase, extra = {}, withDump = true) {
  const r = { phase, t: +(performance.now() / 1000).toFixed(1), footprint_MB: await footprint(), ...(await state()), ...extra };
  if (withDump) r.dump = await dump();
  records.push(r);
  console.log(JSON.stringify(r));
  log(`${phase}: total ${r.footprint_MB.total} MB, gpu ${r.footprint_MB.GPU} MB, renderer ${r.footprint_MB.renderer} MB, js ${r.js_heap_MB} MB, wasm ${r.engine?.wasm_MB ?? "-"} MB, engine gpu ${r.engine ? (r.engine.buffers_MB + r.engine.textures_MB).toFixed(1) : "-"} MB, page devices ${JSON.stringify(r.page?.devices)}`);
  return r;
}

const open = (id) =>
  page.evaluate((id) => {
    history.pushState({}, "", `/workspaces/ws_bio?file=${id}`);
    dispatchEvent(new PopStateEvent("popstate"));
  }, id);
const gc = async () => {
  for (let i = 0; i < 2; i++) {
    for (const f of page.frames()) await f.evaluate(() => globalThis.gc?.()).catch(() => undefined);
    await page.waitForTimeout(1500);
  }
};

// Drags one slider's thumb back and forth across its track, a move every 8 ms, sampling the
// footprint about twice a second without blocking the moves; ends with a sample and a dump
// while the thumb is still held.
async function drag(index, label) {
  const input = page.locator("input[type=range]").nth(index);
  const box = await input.boundingBox();
  const min = Number(await input.getAttribute("min"));
  const max = Number(await input.getAttribute("max"));
  const value = Number(await input.inputValue());
  const y = box.y + box.height / 2;
  const x0 = box.x + 8;
  const x1 = box.x + box.width - 8;
  const start = x0 + ((value - min) / (max - min)) * (x1 - x0);
  await page.mouse.move(start, y);
  await page.mouse.down();
  const peaks = [];
  let sampling = true;
  const sampler = (async () => {
    while (sampling) {
      peaks.push(await footprint());
      await new Promise((r) => setTimeout(r, 400));
    }
  })();
  const t0 = Date.now();
  let moves = 0;
  while (Date.now() - t0 < DRAG_MS) {
    const phase = ((Date.now() - t0) / 1500) * Math.PI;
    await page.mouse.move(x0 + (x1 - x0) * (0.5 - 0.5 * Math.cos(phase)), y);
    moves++;
    await page.waitForTimeout(8);
  }
  sampling = false;
  await sampler;
  const peak = {};
  for (const p of peaks) for (const [k, v] of Object.entries(p)) peak[k] = Math.max(peak[k] ?? 0, v);
  const r = await record(`drag ${label}`, { moves, samples: peaks.length, peak_during_MB: peak });
  await page.mouse.up();
  return r;
}

async function playSlideToEnd(n) {
  for (let i = 0; i < 40; i++) {
    if (await page.locator("input[type=range]").count()) return;
    await page.waitForTimeout(500);
  }
  throw new Error(`slide ${n}: no sliders`);
}

// Baseline: the file viewer on a non-film file.
await page.goto(`${base}/workspaces/ws_bio?file=${OTHER}`);
await page.waitForTimeout(10_000);
await record("baseline: PDF open");
await gc();
await record("baseline: PDF open, collected");

// The film, in the same page.
await open(FILM);
const app = page.locator("[role=application]");
await app.waitFor({ timeout: 60_000 });
await page.waitForTimeout(3000);
await record("film loaded, not played");
await app.press("k");
const SLIDES = ["Julia set", "Mandelbrot zoom", "Newton basins", "Colour field"];
for (let s = 0; s < SLIDES.length; s++) {
  await playSlideToEnd(s);
  await page.waitForTimeout(2000);
  await record(`${s + 1} ${SLIDES[s]}: settled, sliders shown`);
  const count = await page.locator("input[type=range]").count();
  for (let k = 0; k < count; k++) {
    const label = await page.locator("input[type=range]").nth(k).evaluate((el) => el.closest("label")?.querySelector("span")?.textContent.trim());
    await drag(k, `${s + 1} ${SLIDES[s]}: slider ${label}`);
  }
  await page.waitForTimeout(3000);
  await record(`${s + 1} ${SLIDES[s]}: settled after drags`);
  await page.screenshot({ path: `bench/manim/.results/fractals/slide-${s + 1}.png` }).catch(() => undefined);
  if (s < SLIDES.length - 1) await page.getByRole("button", { exact: true, name: "Next" }).click();
}
await gc();
await record("after 4 slides, collected");

// Repeated drags: back to slide 1, played to its end, every slider dragged ROUNDS times.
// the slides list's first row plays slide 1 (a k here would pause it)
await page.getByText("Julia set", { exact: true }).first().click();
await page.waitForTimeout(4000);
if (!(await page.locator("input[type=range]").count())) await app.press("k");
await playSlideToEnd(0);
await page.waitForTimeout(2000);
await record("slide 1 again: settled");
for (let round = 1; round <= ROUNDS; round++) {
  const count = await page.locator("input[type=range]").count();
  for (let k = 0; k < count; k++) await drag(k, `slide 1 round ${round}: slider ${k + 1}`);
  await page.waitForTimeout(3000);
  await record(`slide 1 round ${round}: settled`, {}, round === ROUNDS);
}
await gc();
await record("slide 1 rounds, collected");

// The viewer back on the PDF: what the film gives back.
await open(OTHER);
await page.waitForTimeout(8000);
await gc();
await record("PDF again, film closed, collected");
await browser.close();
