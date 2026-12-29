import { appendFile, mkdir } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { expect, type Frame, type Page, test } from '@playwright/test';
import * as Y from 'yjs';
import { m } from '../../../e2e/i18n';
import {
  PERF_LARGE_NOTE,
  PERF_SMALL_NOTE,
  PERF_WORKSPACE_ID,
} from '../../../src/mocks/perfSeed';

/**
 * What one connection sends the collaboration server while a person edits:
 * document updates (one SYNC message each) and awareness updates, per
 * scenario, with the peaks over 1 s windows. The mock rooms
 * (src/mocks/collaboration.ts) stand in for the server: every update a
 * participant's document emits that did not come from its room is one the
 * room provider (src/features/collaboration/roomProvider.ts) would send.
 *
 * Unthrottled, and keys are pressed on the clock, so typing runs at the
 * cadence asked for; one scenario presses keys as fast as the page takes
 * them, an upper bound of what one keystroke stream can emit.
 * Each scenario's summary is printed and appended to
 * bench/collaboration/.results/rates.jsonl.
 */

interface Sent {
  at: number;
  bytes: number;
  kind: 'awareness' | 'update';
  room: string;
}

declare global {
  interface Window {
    __rates: Sent[];
    /** The updates themselves, while a scenario keeps them. */
    __ratesKept?: Uint8Array[];
  }
}

const scriptsDir = path.dirname(fileURLToPath(import.meta.url));
const resultsDir = path.join(scriptsDir, '..', '.results');

async function save(scenario: string, summary: object) {
  console.log(scenario, JSON.stringify(summary));
  await mkdir(resultsDir, { recursive: true });
  await appendFile(
    path.join(resultsDir, 'rates.jsonl'),
    `${JSON.stringify({ scenario, ...summary })}\n`
  );
}

/**
 * The server's allowance per user as shipped (collaboration-rs/crates/server/
 * src/config.rs defaults), evaluated per scenario (`headroom`).
 */
const ALLOWANCE = {
  burstBytes: 8 * 1024 * 1024,
  burstUpdates: 1_000,
  bytesPerSecond: 2 * 1024 * 1024,
  updatesPerSecond: 200,
};

const PROSE = 'the quick brown fox jumps over the lazy dog while we measure ';

/**
 * Counts what every mock room participant sends: document updates whose
 * origin is not its room, and its awareness updates not applied from the
 * room. The dev server shares the app's module instance, so `rooms` is the
 * app's own map; new participants are picked up every 10 ms.
 */
async function installCounter(page: Page) {
  await page.evaluate(async () => {
    const path = '/src/mocks/collaboration.ts';
    const { rooms } = (await import(path)) as {
      rooms: Map<
        string,
        {
          name: string;
          participants: Set<{
            awareness?: {
              getLocalState(): unknown;
              on(
                name: 'update',
                listener: (change: unknown, origin: unknown) => void
              ): void;
            };
            document: {
              on(
                name: 'update',
                listener: (update: Uint8Array, origin: unknown) => void
              ): void;
            };
            origin: object;
          }>;
        }
      >;
    };
    const sent: Sent[] = [];
    window.__rates = sent;
    const hooked = new WeakSet<object>();
    const scan = () => {
      for (const room of rooms.values())
        for (const participant of room.participants) {
          if (hooked.has(participant)) continue;
          hooked.add(participant);
          participant.document.on('update', (update, origin) => {
            if (origin === participant.origin) return;
            window.__ratesKept?.push(update.slice());
            sent.push({
              at: performance.now(),
              bytes: update.byteLength,
              kind: 'update',
              room: room.name,
            });
          });
          const awareness = participant.awareness;
          awareness?.on('update', (_change, origin) => {
            if (origin !== 'mock-room')
              sent.push({
                at: performance.now(),
                // The y-protocols message: the state's JSON plus ids and clock.
                bytes: JSON.stringify(awareness.getLocalState()).length + 12,
                kind: 'awareness',
                room: room.name,
              });
          });
        }
    };
    scan();
    setInterval(scan, 10);
  });
}

async function reset(page: Page) {
  await page.waitForTimeout(500);
  await page.evaluate(() => {
    window.__rates.length = 0;
  });
}

/** Waits for the scenario's updates to land, then records its summary. */
async function record(page: Page, scenario: string, extra: object = {}) {
  await page.waitForTimeout(1500);
  const sent = await page.evaluate(() => window.__rates.slice());
  const summary = {
    ...summarize(sent.filter((event) => event.kind === 'update')),
    awareness: summarize(sent.filter((event) => event.kind === 'awareness')),
    burstNeeded: burstNeeded(sent),
    ...extra,
  };
  await save(scenario, summary);
}

/**
 * Counts and bytes: the most in any 1 s (sliding), the 99th percentile of
 * consecutive 1 s windows over the scenario, the most in any 100 ms, the
 * largest message, and the shipped allowance's headroom (`headroom`).
 */
function summarize(events: Sent[]) {
  if (!events.length) return { updates: 0 };
  const sorted = [...events].sort((a, b) => a.at - b.at);
  const sliding = (span: number) => {
    let from = 0;
    let bytes = 0;
    let most = { bytes: 0, count: 0 };
    for (const [index, event] of sorted.entries()) {
      bytes += event.bytes;
      while (event.at - sorted[from].at >= span) bytes -= sorted[from++].bytes;
      most = {
        bytes: Math.max(most.bytes, bytes),
        count: Math.max(most.count, index - from + 1),
      };
    }
    return most;
  };
  const first = sorted[0].at;
  const windows = Math.floor((sorted.at(-1)!.at - first) / 1000) + 1;
  const counts = new Array<number>(windows).fill(0);
  const bytes = new Array<number>(windows).fill(0);
  for (const event of sorted) {
    const window = Math.floor((event.at - first) / 1000);
    counts[window] += 1;
    bytes[window] += event.bytes;
  }
  const p99 = (values: number[]) =>
    [...values].sort((a, b) => a - b)[Math.ceil(values.length * 0.99) - 1];
  const second = sliding(1000);
  const tenth = sliding(100);
  return {
    bytes: sorted.reduce((sum, event) => sum + event.bytes, 0),
    bytesMax1s: second.bytes,
    bytesP99of1s: p99(bytes),
    countMax100ms: tenth.count,
    countMax1s: second.count,
    countP99of1s: p99(counts),
    largestBytes: Math.max(...sorted.map((event) => event.bytes)),
    allowance: headroom(sorted),
    seconds: Math.round((sorted.at(-1)!.at - first) / 100) / 10,
    updates: sorted.length,
  };
}

/**
 * The allowance over the events. Unpaced (as the editors emit them): a
 * message is over when either bucket holds less than it costs, and is then
 * dropped; the least either bucket held before a message. Paced (as the
 * tab's socket sends them, `allowance.ts`): the longest any message waits.
 */
function headroom(events: Sent[]) {
  const a = ALLOWANCE;
  let updates = a.burstUpdates;
  let bytes = a.burstBytes;
  let last = events[0].at;
  let least = { bytes, updates };
  let over = 0;
  // The pacer's own buckets, which may go below zero.
  let pacedUpdates = a.burstUpdates;
  let pacedBytes = a.burstBytes;
  let waitMs = 0;
  for (const event of events) {
    const elapsed = (event.at - last) / 1000;
    last = event.at;
    updates = Math.min(a.burstUpdates, updates + elapsed * a.updatesPerSecond);
    bytes = Math.min(a.burstBytes, bytes + elapsed * a.bytesPerSecond);
    pacedUpdates = Math.min(
      a.burstUpdates,
      pacedUpdates + elapsed * a.updatesPerSecond
    );
    pacedBytes = Math.min(a.burstBytes, pacedBytes + elapsed * a.bytesPerSecond);
    pacedUpdates -= 1;
    pacedBytes -= event.bytes;
    waitMs = Math.max(
      waitMs,
      1000 *
        Math.max(0, -pacedUpdates / a.updatesPerSecond, -pacedBytes / a.bytesPerSecond)
    );
    least = {
      bytes: Math.min(least.bytes, bytes),
      updates: Math.min(least.updates, updates),
    };
    if (updates < 1 || bytes < event.bytes) {
      over += 1;
      continue;
    }
    updates -= 1;
    bytes -= event.bytes;
  }
  return {
    leastBytes: Math.round(least.bytes),
    leastUpdates: Math.round(least.updates * 10) / 10,
    over,
    pacedWaitMs: Math.round(waitMs),
  };
}

/** The smallest burst, in messages, that lets every message of `events`
 * (updates and awareness, both counted) go at once at the sustained rate. */
function burstNeeded(events: Sent[]) {
  let held = 0;
  let most = 0;
  let last = 0;
  for (const { at } of [...events].sort((a, b) => a.at - b.at)) {
    held =
      Math.max(0, held - ((at - last) / 1000) * ALLOWANCE.updatesPerSecond) + 1;
    last = at;
    most = Math.max(most, held);
  }
  return Math.ceil(most);
}

async function openNote(page: Page, note: { id: string; readyText: string }) {
  await page.goto(
    `/workspaces/${PERF_WORKSPACE_ID}?material=${encodeURIComponent(note.id)}`
  );
  if (note === PERF_LARGE_NOTE)
    await page.getByTestId('heavy-material-open').click({ timeout: 180_000 });
  const editor = page.locator('[contenteditable="true"]').first();
  await expect(editor.getByText(note.readyText).first()).toBeVisible({
    timeout: 180_000,
  });
  await installCounter(page);
  await page.waitForTimeout(1500);
  return editor;
}

/** Paste through the events a real clipboard fires (paste.spec.ts). */
async function pasteInto(
  editor: ReturnType<Page['locator']>,
  data: Record<string, string>
) {
  await editor.evaluate((element, entries) => {
    const transfer = new DataTransfer();
    for (const [type, value] of Object.entries(entries))
      transfer.setData(type, value);
    const event = new ClipboardEvent('paste', {
      bubbles: true,
      cancelable: true,
      clipboardData: transfer,
    });
    element.dispatchEvent(event);
    if (!event.defaultPrevented)
      element.dispatchEvent(
        new InputEvent('beforeinput', {
          bubbles: true,
          cancelable: true,
          dataTransfer: transfer,
          inputType: 'insertFromPaste',
        })
      );
  }, data);
}

/**
 * Presses `keys` one every `every` ms on the clock, so the cadence holds
 * while each press takes a round trip (about 10 ms); 0 presses them as fast
 * as the page takes them. `press`: how one goes.
 */
async function paced(
  page: Page,
  keys: string[],
  every: number,
  press = (key: string) => page.keyboard.press(key)
) {
  const start = Date.now();
  for (const [index, key] of keys.entries()) {
    await press(key);
    const wait = start + (index + 1) * every - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  }
}

/** `count` presses of `key` every `every` ms (a held key repeats this way). */
const hold = (page: Page, key: string, count: number, every: number) =>
  paced(page, new Array<string>(count).fill(key), every);

/** Each character of `text` as a key (Space for a space). */
const keysOf = (text: string) =>
  [...text].map((character) => (character === ' ' ? 'Space' : character));

/** Prose of about `bytes`, as paragraphs of ~500 characters. */
function paragraphs(bytes: number) {
  const line = PROSE.repeat(8).slice(0, 500);
  return Array.from({ length: Math.ceil(bytes / 501) }, () => line);
}

test('note: typing, held keys, undo, paste', async ({ page }) => {
  const editor = await openNote(page, PERF_SMALL_NOTE);
  await editor.getByText(PERF_SMALL_NOTE.readyText).first().click();
  await page.keyboard.press('End');
  await page.keyboard.press('Enter');

  await reset(page);
  // A fast typist's burst: 15 keys per second.
  await paced(page, keysOf(PROSE.repeat(5).slice(0, 300)), 66);
  await record(page, 'note typing 15/s');

  await reset(page);
  // Key repeat: Windows' fastest (about 30/s) and macOS's fastest (15 ms).
  await hold(page, 'a', 300, 30);
  await record(page, 'note held key 33/s');
  await reset(page);
  await hold(page, 'b', 300, 15);
  await record(page, 'note held key 66/s');
  await reset(page);
  await hold(page, 'Backspace', 300, 15);
  await record(page, 'note held Backspace 66/s');
  await reset(page);
  await hold(page, 'Enter', 100, 15);
  await record(page, 'note held Enter 66/s');

  await reset(page);
  await paced(page, keysOf(PROSE.repeat(5).slice(0, 300)), 0);
  await record(page, 'note typing as fast as the editor takes');

  await reset(page);
  await hold(page, 'ControlOrMeta+z', 200, 15);
  await record(page, 'note held undo 66/s');
  await reset(page);
  await hold(page, 'ControlOrMeta+Shift+z', 200, 15);
  await record(page, 'note held redo 66/s');

  await page.keyboard.press('ControlOrMeta+End');
  await reset(page);
  const html = paragraphs(300_000)
    .map((line, index) =>
      index % 10 === 0
        ? `<h2>${line.slice(0, 60)}</h2>`
        : `<p><b>${line.slice(0, 40)}</b>${line.slice(40)}</p>`
    )
    .join('');
  await pasteInto(editor, { 'text/html': html, 'text/plain': 'x' });
  await record(page, 'note paste 300 KB HTML', { pastedBytes: html.length });

  await page.keyboard.press('ControlOrMeta+End');
  await reset(page);
  const text = paragraphs(1_500_000).join('\n');
  await pasteInto(editor, { 'text/plain': text });
  await record(page, 'note paste 1.5 MB text', { pastedBytes: text.length });
});

test('note: select all and delete in the near-limit note', async ({ page }) => {
  test.setTimeout(900_000);
  const editor = await openNote(page, PERF_LARGE_NOTE);
  await editor.getByText(PERF_LARGE_NOTE.readyText).first().click();
  await reset(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('Delete');
  await page.waitForTimeout(5000);
  await record(page, 'near-limit note select all, Delete');
});

/**
 * What a reconnect replays: the editor applies its stored drafts before it
 * joins, so its step 2 (or a draft sweep's send) carries the session's
 * updates merged into one, which is what this merges.
 */
test('note: a session replayed as one update (drafts)', async ({ page }) => {
  const editor = await openNote(page, PERF_SMALL_NOTE);
  await editor.getByText(PERF_SMALL_NOTE.readyText).first().click();
  await page.keyboard.press('End');
  await page.evaluate(() => {
    window.__ratesKept = [];
  });
  await page.keyboard.press('Enter');
  await page.keyboard.type(PROSE.repeat(10).slice(0, 600), { delay: 20 });
  await pasteInto(editor, { 'text/plain': paragraphs(500_000).join('\n') });
  await page.waitForTimeout(3000);
  const kept = await page.evaluate(() =>
    (window.__ratesKept ?? []).map((update) => {
      let binary = '';
      for (let at = 0; at < update.length; at += 0x8000)
        binary += String.fromCharCode(...update.subarray(at, at + 0x8000));
      return btoa(binary);
    })
  );
  const updates = kept.map((row) => new Uint8Array(Buffer.from(row, 'base64')));
  await save('note session of 600 keys + 500 KB paste, replayed', {
    mergedBytes: Y.mergeUpdates(updates).byteLength,
    updateBytes: updates.reduce((sum, update) => sum + update.byteLength, 0),
    updates: updates.length,
  });
});

// ------------------------------------------------------------------ Canvas

/** What the board's root element holds, as far as the bench uses it. */
type BoardRoot = HTMLElement & {
  gfx: {
    layer: { blocks: unknown[]; canvasElements: unknown[] };
    selection: { selectedElements: unknown[] };
    surface: { addElement(props: object): string };
    viewport: { setViewport(zoom: number, center: [number, number]): void };
  };
  std: { store: { transact(work: () => void): void } };
};

/** Between pointer moves: a 120 Hz screen or pen. */
const MOVE_MS = 8;
/** Shapes on the board the group scenarios select, 25 a row. */
const SHAPES = 200;

/** A press at the first point, a move to each next one on the clock, and a
 * release. Points are fractions of the board. */
async function draw(page: Page, points: [number, number][]) {
  const box = await page.locator('affine-edgeless-root').boundingBox();
  if (!box) throw new Error('No board');
  const move = ([x, y]: [number, number]) =>
    page.mouse.move(box.x + box.width * x, box.y + box.height * y);
  await move(points[0]);
  await page.mouse.down();
  const start = Date.now();
  for (const [index, point] of points.slice(1).entries()) {
    await move(point);
    const wait = start + (index + 1) * MOVE_MS - Date.now();
    if (wait > 0) await page.waitForTimeout(wait);
  }
  await page.mouse.up();
}

/** `count` points from `from` to `to`, waving by `wave`. */
const along = (
  from: [number, number],
  to: [number, number],
  count: number,
  wave = 0
) =>
  Array.from({ length: count + 1 }, (_, index): [number, number] => [
    from[0] + ((to[0] - from[0]) * index) / count,
    from[1] + ((to[1] - from[1]) * index) / count + Math.sin(index / 3) * wave,
  ]);

async function openCanvas(page: Page) {
  await page.goto('/workspaces/ws_bio?view=canvas');
  await page.waitForFunction(() => '__board' in window && window.__board, null, {
    timeout: 180_000,
  });
  // The dev scenario panel sits over the toolbar's right end.
  await page.addStyleTag({
    content: '[data-testid="mock-scenario-panel"] { display: none; }',
  });
  await installCounter(page);
  await page.waitForTimeout(1500);
  return page.locator('affine-edgeless-root');
}

test('canvas: pen, eraser, a group moved, pasted and deleted', async ({
  page,
}) => {
  const root = await openCanvas(page);
  const tool = (name: 'default' | 'eraser' | 'pen') =>
    page.locator(`edgeless-${name}-tool-button`).first().click();
  const count = () =>
    root.evaluate(({ gfx }: BoardRoot) => gfx.layer.canvasElements.length);

  await tool('pen');
  await reset(page);
  // Handwriting: short strokes one after another.
  for (let index = 0; index < 40; index++) {
    const x = 0.2 + (index % 20) * 0.03;
    const y = index < 20 ? 0.3 : 0.45;
    await draw(page, along([x, y], [x + 0.02, y + 0.06], 12, 0.01));
  }
  await record(page, 'canvas handwriting, 40 short strokes');
  await reset(page);
  await draw(page, along([0.15, 0.6], [0.85, 0.6], 600, 0.08));
  await record(page, 'canvas one 5 s stroke');
  await reset(page);
  await tool('eraser');
  await draw(page, along([0.15, 0.33], [0.85, 0.33], 120));
  await draw(page, along([0.85, 0.48], [0.15, 0.48], 120));
  await record(page, 'canvas erasing across 40 strokes');
  await reset(page);
  await hold(page, 'ControlOrMeta+z', 60, 15);
  await record(page, 'canvas held undo 66/s');

  await tool('default');
  await root.evaluate((element: BoardRoot, shapes) => {
    const { gfx, std } = element;
    std.store.transact(() => {
      for (let index = 0; index < shapes; index++)
        gfx.surface.addElement({
          filled: true,
          shapeType: 'rect',
          type: 'shape',
          xywh: JSON.stringify([
            (index % 25) * 40,
            Math.floor(index / 25) * 30,
            30,
            20,
          ]),
        });
    });
    // A shape's middle at the board's middle, where the drag takes hold.
    gfx.viewport.setViewport(0.6, [495, 10 + Math.floor(shapes / 50) * 30]);
  }, SHAPES);
  await page.waitForTimeout(500);
  await root.click({ position: { x: 5, y: 200 } });
  await page.keyboard.press('ControlOrMeta+a');
  const selected = () =>
    root.evaluate(({ gfx }: BoardRoot) => gfx.selection.selectedElements.length);
  expect(await selected()).toBeGreaterThanOrEqual(SHAPES);

  await reset(page);
  // Down again and again and let go once, as a held key is: the board sends
  // the move after its release.
  await paced(page, new Array<string>(30).fill('ArrowRight'), 15, (key) =>
    page.keyboard.down(key)
  );
  await page.keyboard.up('ArrowRight');
  await record(page, `canvas held arrow, ${SHAPES} shapes`);
  await reset(page);
  for (let press = 0; press < 10; press++) {
    await page.keyboard.press('ArrowRight');
    await page.waitForTimeout(300);
  }
  await record(page, `canvas 10 arrow taps, 3 a second, ${SHAPES} shapes`);
  await reset(page);
  await draw(page, along([0.5, 0.5], [0.6, 0.6], 250, 0.02));
  await record(page, `canvas dragging ${SHAPES} shapes for 2 s`);
  expect(await selected()).toBeGreaterThanOrEqual(SHAPES);

  const before = await count();
  await page.keyboard.press('ControlOrMeta+c');
  await page.waitForTimeout(1000);
  await reset(page);
  await page.keyboard.press('ControlOrMeta+v');
  await page.waitForTimeout(5000);
  await record(page, `canvas pasting ${SHAPES} shapes`, {
    added: (await count()) - before,
  });
  await page.keyboard.press('ControlOrMeta+a');
  await reset(page);
  await page.keyboard.press('Delete');
  await page.waitForTimeout(2000);
  await record(page, 'canvas select all, Delete', { left: await count() });
  await reset(page);
  await hold(page, 'ControlOrMeta+z', 60, 15);
  await page.waitForTimeout(2000);
  await record(page, 'canvas held undo over all of it', { back: await count() });
});

// ------------------------------------------------------------------ Office

const OFFICE = [
  { format: 'docx', id: 'bio-office-docx' },
  { format: 'xlsx', id: 'bio-office-xlsx' },
  { format: 'pptx', id: 'bio-office-pptx' },
] as const;

function runtimeFrame(page: Page): Frame {
  const frame = page.frames().find((f) => f.url().includes('office-runtime'));
  if (!frame) throw new Error('No Office runtime frame');
  return frame;
}

async function openOffice(page: Page, id: string) {
  await page.goto(`/workspaces/${PERF_WORKSPACE_ID}`);
  await page
    .getByRole('tab', { exact: true, name: m.workspace_tab_files() })
    .click();
  await page
    .locator(`[data-workspace-file-tree] a:is([href$="file=${id}"], [href*="file=${id}&"])`)
    .click();
  await expect(
    page.frameLocator('iframe[src*="office-runtime"]').locator('canvas').first()
  ).toBeVisible({ timeout: 120_000 });
  const mode = page.getByRole('button', { name: m.material_mode() });
  await expect(mode).toBeEnabled({ timeout: 60_000 });
  await mode.click();
  // The ribbon's tabs arrive with the editor's replica.
  await expect(page.getByTestId('office-tab-edit')).toBeVisible({
    timeout: 120_000,
  });
  await page.waitForTimeout(5000);
  await installCounter(page);
  return runtimeFrame(page);
}

/** A caret in the first page's body, the first sheet's B2, or the first
 * slide's title (runtime.office.ts placeCaret). */
async function placeCaret(page: Page, frame: Frame, format: string) {
  if (format === 'docx') {
    // A point over body text (the pages show a text cursor there), then the
    // editor's input takes the caret (biology-office.spec.ts).
    const box = await frame
      .locator('canvas[data-page-index="0"]')
      .boundingBox();
    if (!box) throw new Error('First page is not laid out');
    const pages = frame.locator('.canvas-pages');
    for (let y = 150; y < box.height; y += 20) {
      await page.mouse.move(box.x + box.width / 3, box.y + y);
      const cursor = await pages.evaluate(
        (node) => getComputedStyle(node).cursor
      );
      if (cursor !== 'text') continue;
      await page.mouse.click(box.x + box.width / 3, box.y + y);
      break;
    }
    const input = frame.getByTestId('yrs-input');
    await expect(input).toHaveAttribute('data-pointer-placement', 'ready');
    await input.press('End');
  } else if (format === 'xlsx') {
    const box = await frame
      .locator('[data-testid="xlsx-scroll"]')
      .boundingBox();
    if (!box) throw new Error('Grid is not laid out');
    await page.mouse.click(box.x + 300, box.y + 120);
  } else {
    const canvas = frame.getByTestId('pptx-slide-canvas');
    const box = await canvas.boundingBox();
    if (!box) throw new Error('Slide is not laid out');
    await canvas.click({
      clickCount: 2,
      position: { x: box.width * 0.5, y: box.height * 0.456 },
    });
    await expect(frame.getByTestId('pptx-text-input')).toBeFocused();
    await page.keyboard.press('ControlOrMeta+End');
  }
}

/** A photo larger than any plan's image cap, which the editor shrinks
 * (e2e/editor/office-images.spec.ts). */
function photo(page: Page) {
  return page.evaluate(async () => {
    const [width, height] = [4000, 3000];
    const canvas = new OffscreenCanvas(width, height);
    const context = canvas.getContext('2d')!;
    const image = context.createImageData(width, height);
    let seed = 2_463_534_242;
    for (let at = 0; at < image.data.length; at += 4) {
      seed ^= seed << 13;
      seed ^= seed >>> 17;
      seed ^= seed << 5;
      const noise = ((seed >>> 0) / 4_294_967_296 - 0.5) * 50;
      const x = (at / 4) % width;
      const y = Math.floor(at / 4 / width);
      image.data[at] = (x * 255) / width + noise;
      image.data[at + 1] = (y * 255) / height + noise;
      image.data[at + 2] = 128 + noise;
      image.data[at + 3] = 255;
    }
    context.putImageData(image, 0, 0);
    const blob = await canvas.convertToBlob({
      quality: 0.95,
      type: 'image/jpeg',
    });
    const bytes = new Uint8Array(await blob.arrayBuffer());
    let binary = '';
    for (let i = 0; i < bytes.length; i += 0x8000)
      binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    return btoa(binary);
  });
}

for (const { format, id } of OFFICE)
  test(`${format}: typing, held keys, paste`, async ({ context, page }) => {
    const frame = await openOffice(page, id);
    for (const origin of [
      new URL(page.url()).origin,
      new URL(frame.url()).origin,
    ])
      await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
        origin,
      });
    await placeCaret(page, frame, format);

    await reset(page);
    if (format === 'xlsx') {
      // A number and Enter, the way a column is filled in by hand.
      await paced(
        page,
        Array.from({ length: 150 }, (_, index) =>
          index % 3 === 2 ? 'Enter' : String(index % 10)
        ),
        66
      );
    } else await paced(page, keysOf(PROSE.repeat(3).slice(0, 150)), 66);
    await record(page, `${format} typing 15/s`);

    await reset(page);
    if (format === 'xlsx') await hold(page, 'Enter', 150, 15);
    else await hold(page, 'a', 150, 15);
    await record(
      page,
      `${format} held ${format === 'xlsx' ? 'Enter' : 'key'} 66/s`
    );

    if (format !== 'xlsx') {
      await reset(page);
      await hold(page, 'Backspace', 150, 15);
      await record(page, `${format} held Backspace 66/s`);
      await reset(page);
      await hold(page, 'ControlOrMeta+z', 100, 15);
      await record(page, `${format} held undo 66/s`);
    }

    // The clipboard: 1,000 rows of 8 cells for a sheet, ~200 KB of prose
    // otherwise.
    const clip =
      format === 'xlsx'
        ? Array.from({ length: 1000 }, (_, row) =>
            Array.from({ length: 8 }, (_, col) =>
              String((row * 7 + col) % 97)
            ).join('\t')
          ).join('\n')
        : paragraphs(200_000).join('\n');
    await frame.evaluate((value) => navigator.clipboard.writeText(value), clip);
    await reset(page);
    await page.keyboard.press('ControlOrMeta+v');
    await page.waitForTimeout(10_000);
    await record(
      page,
      `${format} paste ${format === 'xlsx' ? '8,000 cells' : '200 KB text'}`,
      {
        pastedBytes: clip.length,
      }
    );

    if (format === 'xlsx') {
      // Clearing what the paste selected.
      await reset(page);
      await page.keyboard.press('Delete');
      await page.waitForTimeout(5000);
      await record(page, 'xlsx Delete 8,000 cells');
    } else {
      await page.keyboard.press('Escape');
      await reset(page);
      await page.getByTestId('office-tab-insert').click();
      const chooser = page.waitForEvent('filechooser');
      await page
        .frameLocator('iframe[src*="office-runtime"]')
        .locator(
          `.office-ribbon [data-command="${format === 'docx' ? 'insert-image' : 'insert.image'}"]`
        )
        .click();
      await (await chooser).setFiles({
        buffer: Buffer.from(await photo(page), 'base64'),
        mimeType: 'image/jpeg',
        name: 'photo.jpg',
      });
      await page.waitForTimeout(15_000);
      await record(page, `${format} insert a photo (Free cap, 2 MiB)`);
    }
  });

/** A DOCX paste sends updates in a burst: how many, for a few sizes and
 * shapes of clipboard text. */
/**
 * A DOCX paste sends updates in a burst: how many, for a few sizes and
 * shapes of clipboard text; then undo and redo of the largest, Replace All
 * over it, and select all with bold.
 */
test('docx: paste sizes, undo, redo, replace all, select all and format', async ({
  context,
  page,
}) => {
  test.setTimeout(900_000);
  const frame = await openOffice(page, 'bio-office-docx');
  for (const origin of [
    new URL(page.url()).origin,
    new URL(frame.url()).origin,
  ])
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], {
      origin,
    });
  await placeCaret(page, frame, 'docx');
  const settle = (bytes: number) =>
    page.waitForTimeout(bytes > 100_000 ? 30_000 : 10_000);
  const lines = Array.from({ length: 2500 }, (_, i) => `line ${i} ok`).join('\n');
  for (const [label, clip] of [
    ['one 2 KB paragraph', PROSE.repeat(40).slice(0, 2000)],
    ['50 KB in 100 paragraphs', paragraphs(50_000).join('\n')],
    ['31 KB in 2,500 short lines', lines],
  ] as const) {
    await frame.evaluate((value) => navigator.clipboard.writeText(value), clip);
    await reset(page);
    await page.keyboard.press('ControlOrMeta+v');
    await settle(clip.length);
    await record(page, `docx paste ${label}`, { pastedBytes: clip.length });
  }
  // The 2,500-line paste undone and redone.
  await reset(page);
  await page.keyboard.press('ControlOrMeta+z');
  await settle(0);
  await record(page, 'docx undo the 2,500-line paste');
  await reset(page);
  await page.keyboard.press('ControlOrMeta+y');
  await settle(0);
  await record(page, 'docx redo the 2,500-line paste');
  // Replace All: "line" in each of the 2,500 lines.
  await page.keyboard.press('ControlOrMeta+h');
  const dialog = frame.getByTestId('find-replace-dialog');
  await expect(dialog).toBeVisible();
  await dialog.getByLabel('Find text').fill('line');
  await dialog.getByLabel('Replace text').fill('row');
  await reset(page);
  await dialog.getByRole('button', { exact: true, name: 'Replace All' }).click();
  await settle(0);
  await record(page, 'docx Replace All over 2,500 lines');
  await page.keyboard.press('Escape');
  await placeCaret(page, frame, 'docx');
  await reset(page);
  await page.keyboard.press('ControlOrMeta+a');
  await page.keyboard.press('ControlOrMeta+b');
  await settle(0);
  await record(page, 'docx select all and bold');
  await placeCaret(page, frame, 'docx');
  await page.keyboard.press('ControlOrMeta+End');
  const big = paragraphs(1_000_000).join('\n');
  await frame.evaluate((value) => navigator.clipboard.writeText(value), big);
  await reset(page);
  await page.keyboard.press('ControlOrMeta+v');
  await settle(big.length);
  await record(page, 'docx paste 1 MB in 2,000 paragraphs', {
    pastedBytes: big.length,
  });
});
