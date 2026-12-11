import { readFileSync } from 'node:fs';
import { expect, type Page, test } from '@playwright/test';
import * as Y from 'yjs';

/**
 * Boards the collaboration server's agent writer made for MCP edits
 * (`collaboration-rs/crates/server/fixtures/agent-boards.json`, Epo
 * 2026-12-05): each opens in the real editor as BlockSuite's own writes do,
 * every element and card loaded and drawn, with no page error (an element
 * missing a default BlockSuite's renderer reads throws in its frame).
 */

const { boards } = JSON.parse(
  readFileSync(
    new URL(
      '../../collaboration-rs/crates/server/fixtures/agent-boards.json',
      import.meta.url
    ),
    'utf8'
  )
) as { boards: { name: string; state: string }[] };

/** A canvas of the mock user's own: its room starts from the seeded state. */
const CANVAS = 'cv_own_1';
const ROOM_KEY = `capy.mock.board.material:${CANVAS}:schema:1`;

type Shown = { __board?: { stats(): { blocks: string[]; canvas: string[] } } };

/** The element types and surface-level flavours a saved board holds. */
function held(state: string) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, Buffer.from(state, 'base64'));
  const blocks = [...doc.getMap<Y.Map<unknown>>('blocks').values()];
  const surface = blocks.find(
    (block) => block.get('sys:flavour') === 'affine:surface'
  );
  if (!surface) throw new Error('The agent board has no surface');
  const elements = (surface.get('prop:elements') as Y.Map<unknown>).get(
    'value'
  ) as Y.Map<Y.Map<unknown>>;
  const surfaceIds = new Set(
    (surface.get('sys:children') as Y.Array<string>).toArray()
  );
  return {
    blocks: blocks
      .filter((block) => surfaceIds.has(block.get('sys:id') as string))
      .map((block) => block.get('sys:flavour') as string)
      .sort(),
    canvas: [...elements.values()].map((el) => el.get('type') as string).sort(),
  };
}

const stats = (page: Page) =>
  page.evaluate(() => (window as Shown).__board?.stats() ?? null);

for (const { name, state } of boards) {
  test(`opens the agent board ${name} in the editor`, async ({ page }) => {
    test.slow();
    const errors: string[] = [];
    page.on('pageerror', (error) => errors.push(error.message));
    await page.addInitScript(
      ([key, saved]) => {
        if (!sessionStorage.getItem(key))
          sessionStorage.setItem(
            key,
            JSON.stringify({ state: saved, version: 1 })
          );
      },
      [ROOM_KEY, state]
    );
    await page.goto(`/canvas?c=${CANVAS}`);
    await page.waitForFunction(() => (window as Shown).__board, undefined, {
      timeout: 30_000,
    });
    const expected = held(state);
    await expect
      .poll(async () => (await stats(page))?.canvas.slice().sort())
      .toEqual(expected.canvas);
    // Zoom to fit, so the renderer draws every element, and let it paint.
    await page.keyboard.press('Shift+1');
    await page.evaluate(
      () =>
        new Promise((done) =>
          requestAnimationFrame(() => requestAnimationFrame(done))
        )
    );
    await page.waitForTimeout(500);
    const shown = await stats(page);
    for (const flavour of expected.blocks)
      expect(shown?.blocks).toContain(flavour);
    expect(errors).toEqual([]);
  });
}
