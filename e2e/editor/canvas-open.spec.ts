import { expect, type Page, test } from '@playwright/test';
import {
  decodeFrame,
  MessageKind,
  message,
  readSync,
  SyncKind,
} from '../../src/features/collaboration/protocol';

/**
 * A first canvas open's steps at once (Epo 2026-11-30): the room joins while
 * the board script still downloads, and its join takes one round trip, step
 * 1 and presence going right behind the JOIN.
 */

type Collaboration = typeof import('../../src/mocks/collaboration');
type Shown = { __board?: { stats(): { canvas: string[] } } };

/** A workspace's first canvas, as the mocks name it. */
const CANVAS = 'cv_ws_bio_1';

/** The channel the page holds in the canvas's mock room, null while none. */
const channel = (page: Page) =>
  page.evaluate(async (canvasId) => {
    const modulePath = '/src/mocks/collaboration.ts';
    const { mockBoardChannel } = (await import(modulePath)) as Collaboration;
    try {
      return mockBoardChannel(canvasId);
    } catch {
      return null;
    }
  }, CANVAS);

test('joins the canvas room while the board script still loads, and draws once it lands', async ({
  page,
}) => {
  test.slow();
  let land = () => {};
  const landed = new Promise<void>((resolve) => {
    land = resolve;
  });
  let asked = false;
  // The page's module requests pass through MSW's service worker: the
  // context sees them.
  await page
    .context()
    .route('**/src/features/blocksuite/drawingBoard.ts*', async (route) => {
      asked = true;
      await landed;
      await route.continue();
    });
  await page.goto('/workspaces/ws_bio?view=canvas');
  await expect.poll(() => channel(page), { timeout: 20_000 }).toBe('write');
  expect(asked).toBe(true);
  expect(await page.evaluate(() => !!(window as Shown).__board)).toBe(false);
  land();
  await page.waitForFunction(() => (window as Shown).__board);
  expect(
    await page.evaluate(() => (window as Shown).__board?.stats().canvas)
  ).toEqual([]);
});

test("sends its step 1 and presence right behind the JOIN, before the room's answer", async ({
  page,
}) => {
  const frames: { channel: number; kind: number; step?: number }[] = [];
  let answer = (_joined: Uint8Array) => {};
  await page.routeWebSocket('ws://127.0.0.1:9/**', (socket) => {
    answer = (joined) => socket.send(Buffer.from(joined));
    socket.onMessage((data) => {
      if (typeof data === 'string') return;
      for (const sent of decodeFrame(new Uint8Array(data)))
        frames.push({
          channel: sent.channel,
          kind: sent.kind,
          step:
            sent.kind === MessageKind.Sync
              ? readSync(sent.payload).kind
              : undefined,
        });
    });
  });
  await page.goto('/canvas');
  await page.evaluate(async () => {
    // Yjs as the provider module imports it, so the document is its own.
    const source = await (
      await fetch('/src/features/collaboration/roomProvider.ts')
    ).text();
    const yjs = source.match(/from "([^"]*\/deps\/yjs\.js[^"]*)"/);
    if (!yjs) throw new Error('no Yjs import in the provider');
    const Y = (await import(yjs[1])) as typeof import('yjs');
    const providerPath = '/src/features/collaboration/roomProvider.ts';
    const { RoomProvider } = (await import(
      providerPath
    )) as typeof import('../../src/features/collaboration/roomProvider');
    const part = (value: object) =>
      btoa(JSON.stringify(value)).replace(/[=]+$/, '');
    const token = `${part({ alg: 'HS256' })}.${part({ clientId: 4242 })}.sig`;
    const document = new Y.Doc();
    document.getText('t').insert(0, 'kept');
    const provider = new RoomProvider({
      document,
      name: 'material:m1:schema:1',
      token: async () => token,
      url: 'ws://127.0.0.1:9/collaboration',
    });
    provider.awareness.setLocalStateField('user', { name: 'A' });
    provider.connect();
    Object.assign(window, { provider });
  });
  await expect.poll(() => frames.length).toBeGreaterThanOrEqual(3);
  const [join, step1, presence] = frames;
  expect([join.kind, step1.kind, presence.kind]).toEqual([
    MessageKind.Join,
    MessageKind.Sync,
    MessageKind.Awareness,
  ]);
  expect(step1.step).toBe(SyncKind.Step1);
  expect(new Set(frames.map((frame) => frame.channel))).toEqual(
    new Set([join.channel])
  );
  answer(message(join.channel, MessageKind.Joined, Uint8Array.of(1)));
  // No second step 1 at JOINED.
  await page.waitForTimeout(500);
  expect(
    frames.filter(
      (frame) =>
        frame.kind === MessageKind.Sync && frame.step === SyncKind.Step1
    )
  ).toHaveLength(1);
});

// A link's canvas starts its room before the list answers, but its board
// mounts only once the list holds it: the account's page, linked to a
// workspace's canvas, shows the person's own and never the workspace's.
test("the account's page never shows a workspace's canvas its link names", async ({
  page,
}) => {
  test.slow();
  await page.goto('/workspaces/ws_bio?view=canvas');
  await page.waitForFunction(() => (window as Shown).__board);
  // Each board that mounts from here on.
  await page.evaluate(() => {
    let board: unknown;
    const counted = window as unknown as { mounts: number };
    counted.mounts = 0;
    Object.defineProperty(window, '__board', {
      configurable: true,
      get: () => board,
      set: (value) => {
        if (value) counted.mounts += 1;
        board = value;
      },
    });
  });
  // Within the app: the mocks forget on a reload.
  await page.evaluate((canvasId) => {
    history.pushState({}, '', `/canvas?c=${canvasId}`);
    dispatchEvent(new PopStateEvent('popstate'));
  }, CANVAS);
  await expect(page).toHaveURL(/\/canvas\?c=cv_own_1$/);
  await page.waitForFunction(() => (window as Shown).__board);
  expect(
    await page.evaluate(() => (window as unknown as { mounts: number }).mounts)
  ).toBe(1);
});
