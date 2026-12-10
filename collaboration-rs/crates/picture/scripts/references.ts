// Done's pictures of the picture crate's fixtures (plan §9): each board is
// opened on /dev/drawing in Chromium and its marking picture, the PNG Done
// hands the compressor, saved beside the fixture as `<name>.done.png`, which
// tests/compare.rs holds the renderer to. Tooling for a developer's machine or
// CI, never a server. Run by hand when the board's look changes on purpose:
//   pnpm --config.verify-deps-before-run=false run gen:picture-references [name…]
// The boards are the Yjs updates compare.rs builds from the fixtures
// (`PICTURE_OUT`), so both sides draw the same document. `PICTURE_BASE_URL`
// takes an MSW dev server already running (`.claude/launch.json` `msw`);
// without it one is started on PICTURE_PORT (default 5391) and stopped after.
import { type ChildProcess, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from '@playwright/test';

/** The device scale the references are taken at: a 2× screen, as a note's
 * html2canvas copy and the renderer's notes (`kinds/note`) assume. At 1× a
 * note is copied at half the picture's resolution and stretched. */
const DEVICE_SCALE = 2;
/** Wide enough that the first view shows the answer area at 100%. */
const VIEWPORT = { height: 1000, width: 1600 };
/** Pictures taken until two in a row agree: fonts and cards settle. */
const TAKES = 6;

const crate = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const fixtures = path.join(crate, 'fixtures');
const root = path.resolve(crate, '..', '..', '..');

const MIME: Record<string, string> = {
  '.gif': 'image/gif',
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

type Fixture = { images?: Record<string, string> };
type Handles = {
  __marking: () => Promise<string>;
  __mount: (options: {
    images: { held: Map<string, Blob> };
    saved: string;
  }) => void;
};

const asked = process.argv.slice(2);
const names = readdirSync(fixtures)
  .filter((file) => file.endsWith('.json'))
  .map((file) => file.slice(0, -'.json'.length))
  .filter((name) => asked.length === 0 || asked.includes(name))
  .sort();
for (const name of asked)
  if (!names.includes(name)) throw new Error(`no fixture ${name}`);

// The boards as compare.rs writes them; its comparison may fail meanwhile,
// which is why the references are being made.
const boards = mkdtempSync(path.join(tmpdir(), 'picture-boards-'));
spawnSync(
  'cargo',
  ['test', '-p', 'picture', '--test', 'compare', 'fixtures_draw_as_done'],
  {
    cwd: path.join(root, 'collaboration-rs'),
    env: { ...process.env, CARGO_INCREMENTAL: '0', PICTURE_OUT: boards },
    stdio: ['ignore', 'ignore', 'inherit'],
  }
);
for (const name of names)
  if (!existsSync(path.join(boards, `${name}.ydoc`)))
    throw new Error(`compare.rs wrote no board for ${name}`);

let server: ChildProcess | undefined;
let base = process.env.PICTURE_BASE_URL;
if (!base) {
  const port = process.env.PICTURE_PORT ?? '5391';
  base = `http://127.0.0.1:${port}`;
  server = spawn(
    process.execPath,
    [
      'node_modules/vite/bin/vite.js',
      '--host',
      '127.0.0.1',
      '--port',
      port,
      '--strictPort',
    ],
    {
      cwd: root,
      env: { ...process.env, BROWSER: 'none', VITE_USE_MSW: 'true' },
      stdio: 'ignore',
    }
  );
  const up = Date.now() + 120_000;
  for (;;) {
    const ok = await fetch(base).then(
      (response) => response.ok,
      () => false
    );
    if (ok) break;
    if (Date.now() > up) throw new Error(`no dev server at ${base}`);
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
}

const browser = await chromium.launch();
try {
  const page = await browser.newPage({
    deviceScaleFactor: DEVICE_SCALE,
    viewport: VIEWPORT,
  });
  page.on('pageerror', (error) => console.error(`page: ${error.message}`));
  for (const name of names) {
    // A fresh page with every face loaded before the board mounts: BlockSuite
    // keeps the first line height it measures for a face, the fallback's when
    // the face is still loading, and every board after would inherit it.
    await page.goto(`${base}/dev/drawing?unmounted`);
    await page.waitForFunction(() => '__mount' in window, null, {
      timeout: 180_000,
    });
    await page.evaluate(() =>
      Promise.all([...document.fonts].map((face) => face.load()))
    );
    const fixture: Fixture = JSON.parse(
      readFileSync(path.join(fixtures, `${name}.json`), 'utf8')
    );
    const images = Object.entries(fixture.images ?? {}).map(([id, file]) => {
      const type = MIME[path.extname(file)];
      if (!type) throw new Error(`${name}: ${file} is no picture type`);
      const data = readFileSync(path.join(fixtures, file)).toString('base64');
      return { data, id, type };
    });
    const saved = readFileSync(path.join(boards, `${name}.ydoc`)).toString(
      'base64'
    );
    const png = await page.evaluate(
      async ({ images, saved, takes }) => {
        const handles = window as unknown as Handles;
        const held = new Map(
          images.map(({ data, id, type }) => [
            id,
            new Blob([Uint8Array.from(atob(data), (c) => c.charCodeAt(0))], {
              type,
            }),
          ])
        );
        // Editable, as the student's board is at Done.
        handles.__mount({ images: { held }, saved });
        let last = '';
        for (let take = 0; take < takes; take++) {
          await document.fonts.ready;
          await new Promise((resolve) => setTimeout(resolve, 300));
          const picture = await handles.__marking();
          if (picture === last) return picture;
          last = picture;
        }
        throw new Error(`no two pictures in a row agree after ${takes}`);
      },
      { images, saved, takes: TAKES }
    );
    writeFileSync(
      path.join(fixtures, `${name}.done.png`),
      Buffer.from(png, 'base64')
    );
    process.stdout.write(`${name}.done.png\n`);
  }
} finally {
  await browser.close();
  server?.kill();
  rmSync(boards, { force: true, recursive: true });
}
