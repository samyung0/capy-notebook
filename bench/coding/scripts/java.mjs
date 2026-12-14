import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { gzipSync } from 'node:zlib';
import { chromium, webkit } from '@playwright/test';
import { probes, solution } from '../fixtures/probes.mjs';

const file = (name) => readFileSync(new URL(name, import.meta.url), 'utf8');
const java = process.argv[2] ?? 'teavm';
const manifest = JSON.parse(file('../fixtures/assets.json'))[java];
assert(['teavm', 'ristretto'].includes(java), 'Choose teavm or ristretto');

// Cache public playground assets locally. Only the pinned bytes can run.
mkdirSync('tmp/java-lab', { recursive: true });
const assets = new Map([['', '<!doctype html>']]);
let raw = 0,
  compressed = 0;
for (const [name, [url, hash]] of Object.entries(manifest)) {
  const path = 'tmp/java-lab/' + new URL(url).pathname.split('/').pop();
  let body;
  if (existsSync(path)) body = readFileSync(path);
  else {
    const response = await fetch(url);
    if (!response.ok) throw new Error(url + ' ' + response.status);
    body = Buffer.from(await response.arrayBuffer());
  }
  assert.equal(createHash('sha256').update(body).digest('hex'), hash, url);
  if (!existsSync(path)) writeFileSync(path, body);
  assets.set(name, body);
  raw += body.length;
  compressed += gzipSync(body).length;
}
console.log({ java, raw, compressed });
if (java === 'teavm') {
  assets.set('java-page.js', file('java-page.js'));
  assets.set('java-worker.js', file('java-worker.js'));
}

async function tea(page, strict = false) {
  await page.addScriptTag({ url: '/java-page.js' });
  const driver = file('../fixtures/Driver.java');
  const source = file('../fixtures/Solution.java');
  const run = (source, inputs) =>
    page.evaluate((request) => window.testJava(request), {
      source,
      driver,
      inputs,
    });
  const inputs = Array.from({ length: 20 }, (_, i) => i + ' ' + (i + 3));
  for (const edit of [false, true]) {
    const program = edit ? source.replace('a + b', 'a - b') : source;
    const { rows, ...stats } = await run(program, inputs);
    if (strict) {
      console.log(stats);
      return;
    }
    assert(rows, JSON.stringify(stats));
    for (const [i, row] of rows.entries()) {
      assert.equal(row.result, 'S' + (edit ? -3 : 2 * i + 3));
      assert.equal(row.log, `Adding ${i} and ${i + 3}\n`);
    }
    console.log(edit ? 'edit' : 'cold', rows.length, JSON.stringify(stats));
  }
  for (const [label, body, values, expected] of probes) {
    const { rows, diagnostics, failure, timeout } = await run(
      solution(body),
      values
    );
    const actual = rows?.map((row) =>
      row.timeout ? 'timeout' : (row.result ?? row.failure)
    );
    const match =
      label === 'Type error'
        ? diagnostics?.[0]?.includes(expected[0])
        : expected.every((item, i) => actual?.[i] === item);
    console.log(
      label,
      match ? 'ok' : 'differs',
      JSON.stringify(actual ?? diagnostics ?? failure ?? timeout).slice(0, 190)
    );
  }
}

async function ristretto(page) {
  const runtime = Object.keys(manifest).filter((name) => name !== 'worker.js');
  const source = file('../fixtures/Main.java');
  await page.evaluate(
    async ({ runtime, source }) => {
      const assets = await Promise.all(
        runtime.map(async (name) => [
          name,
          new Uint8Array(await (await fetch(name)).arrayBuffer()),
        ])
      );
      const start = performance.now();
      const target = new Worker('./worker.js', { type: 'module' });
      const elapsed = () => Math.round(performance.now() - start);
      for (const id of [1, 2]) {
        const ok = await new Promise((resolve) => {
          const timer = setTimeout(() => {
            console.log('timeout', elapsed());
            resolve(false);
          }, 60_000);
          target.onmessage = ({ data }) => {
            console.log(elapsed(), JSON.stringify(data).slice(0, 200));
            if (['error', 'done'].includes(data.type)) {
              clearTimeout(timer);
              resolve(data.type === 'done');
            }
          };
          target.onerror = (event) => {
            console.log(event.message);
            clearTimeout(timer);
            resolve(false);
          };
          const request = {
            id,
            action: 'run',
            className: 'Main',
            source: source.replace('2 3', '2 ' + (id + 2)),
            javaVersion: 17,
            language: 'java',
          };
          target.postMessage({
            request,
            assets: id === 1 ? assets : undefined,
          });
        });
        if (!ok) break;
      }
      target.terminate();
    },
    { runtime, source }
  );
}

for (const engine of [chromium, webkit]) {
  const browser = await engine.launch();
  try {
    console.log(engine.name(), browser.version());
    const page = await browser.newPage();
    page.on('console', (msg) => console.log(msg.text().slice(0, 220)));
    let strict = java === 'ristretto';
    await page.route('**/*', (route) => {
      const name = route.request().url().replace('https://lab.invalid/', '');
      const body = assets.get(name);
      if (!body) return route.abort();
      return route.fulfill({
        body,
        contentType: !name
          ? 'text/html'
          : name.endsWith('.js')
            ? 'application/javascript'
            : name.endsWith('.wasm')
              ? 'application/wasm'
              : 'application/octet-stream',
        headers: strict
          ? {
              'Content-Security-Policy':
                "script-src 'self' 'wasm-unsafe-eval'; worker-src 'self'",
            }
          : {},
      });
    });
    await page.goto('https://lab.invalid/');
    if (java === 'teavm') {
      await tea(page);
      strict = true;
      await page.reload();
      console.log('strict worker policy');
      await tea(page, true);
    } else await ristretto(page);
  } finally {
    await browser.close();
  }
}
