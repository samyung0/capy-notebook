import { parseHTML } from 'linkedom';
import { act, type ReactNode } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { getLocale, m } from '@/i18n';

/* A canvas as the quiz shows it (Epo 2026-11-23): its stored picture, its
   board fetched only to open it (Epo 2026-12-10); a shared page fetches both
   through its own asset route, and a board open full screen keeps what it
   opened from while a co-editor's Done changes the block. */

getLocale();
const { document, window } = parseHTML(
  '<!doctype html><html><body></body></html>'
);
// Open canvas's tooltip asks what an element is.
Object.assign(globalThis, {
  document,
  Element: window.Element,
  HTMLElement: window.HTMLElement,
  IS_REACT_ACT_ENVIRONMENT: true,
  window,
});

vi.mock('./DrawingBoardScreen', () => ({
  default: ({ hidden, saved }: { hidden?: boolean; saved?: string }) => (
    <i data-board={hidden ? 'hidden' : 'shown'} data-saved={saved} />
  ),
}));
const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/api/client')>()),
  api: {
    get,
    post: async (_path: string, { ids }: { ids: string[] }) => ({
      assets: ids.map((assetId) =>
        ['asset_mine', 'asset_theirs'].includes(assetId)
          ? {
              assetId,
              contentType: 'application/json',
              purpose: 'board',
              readable: true,
            }
          : { assetId, readable: false }
      ),
    }),
  },
}));

const { createRoot } = await import('react-dom/client');
const { boardFromAsset } = await import('@/features/blocksuite/boardAsset');
const { toBase64 } = await import('@/features/blocksuite/base64');
const { boardFromJson } = await import('@/features/blocksuite/boardJson');
const { AssetUrlContext } = await import('@/features/materials/MediaAssetView');
const { CanvasAnswer } = await import('./CanvasAnswer');
const { CanvasField } = await import('./CanvasField');
const { CanvasView } = await import('./CanvasFrame');

const PINNED = { body: null, marks: '', short: '1', summary: '', title: '1' };

let unmount = () => {};
afterEach(() => {
  act(() => unmount());
  vi.unstubAllGlobals();
});

async function render(node: ReactNode) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host as never);
  unmount = () => root.unmount();
  await act(async () => root.render(node));
  return {
    host,
    rerender: (next: ReactNode) => act(async () => root.render(next)),
  };
}

/** Lets fetches, inflating and lazy code settle until `done` holds. */
async function until(done: () => boolean) {
  for (let i = 0; i < 50 && !done(); i++)
    await act(() => new Promise((resolve) => setTimeout(resolve, 10)));
}

const button = (host: Element, name: string) =>
  [...host.querySelectorAll('button')].find(
    (item) => item.textContent === name
  );

const openCanvas = (host: Element) =>
  host.querySelector<HTMLButtonElement>(
    `button[aria-label="${m.question_canvas_open()}"]`
  );

/** A board as the server keeps it (board JSON, Epo 2026-12-12), and the
 * saved document the board mounts from it. */
const BOARD = { blocks: { page: { 'sys:flavour': 'affine:page' } } };
const DOC = toBase64(boardFromJson(BOARD));

it('a canvas only looked at shows its picture and fetches its board on Open canvas', async () => {
  const fetcher = vi.fn(async () => Response.json(BOARD));
  vi.stubGlobal('fetch', fetcher);
  const { host } = await render(
    <AssetUrlContext.Provider value={(id) => `/p/quizzes/tok/assets/${id}`}>
      <CanvasView
        block={{
          board: 'asset_seen',
          image: 'asset_seen_picture',
          type: 'canvas',
        }}
        pinned={PINNED}
      />
    </AssetUrlContext.Provider>
  );
  expect(host.querySelector('img')?.getAttribute('src')).toBe(
    '/p/quizzes/tok/assets/asset_seen_picture'
  );
  expect(fetcher).not.toHaveBeenCalled();

  await act(async () => openCanvas(host)?.click());
  await until(() => host.querySelector('[data-board]') !== null);
  expect(fetcher).toHaveBeenCalledWith('/p/quizzes/tok/boards/asset_seen');
});

it('a checked drawing shows the picture its Done stored, its board fetched only to open it', async () => {
  get.mockImplementation(async (path: string) =>
    path === '/drawings/dr_checked/board'
      ? BOARD
      : {
          bytes: 3,
          id: 'dr_checked',
          imageUrl: 'https://bucket/picture',
          partId: 'p',
          pictures: [],
        }
  );
  const fetcher = vi.fn();
  vi.stubGlobal('fetch', fetcher);
  const { host } = await render(
    <CanvasAnswer
      canvasName=""
      disabled={false}
      onChange={() => undefined}
      partId="p"
      pinned={PINNED}
      review
      value={{ drawing: 'dr_checked' }}
    />
  );
  await until(() => host.querySelector('img') !== null);
  expect(get).toHaveBeenCalledWith('/drawings/dr_checked');
  expect(host.querySelector('img')?.getAttribute('src')).toBe(
    'https://bucket/picture'
  );
  expect(fetcher).not.toHaveBeenCalled();

  await act(async () => openCanvas(host)?.click());
  await until(() => host.querySelector('[data-board]') !== null);
  expect(get).toHaveBeenCalledWith('/drawings/dr_checked/board');
  expect(fetcher).not.toHaveBeenCalled();
  expect(host.querySelector('[data-board]')?.getAttribute('data-saved')).toBe(
    DOC
  );
  get.mockReset();
});

// Review nit 9: a stored drawing whose links can't be fetched, or that was kept
// without a picture, says it can't be shown instead of an empty frame.
it("a checked drawing whose picture can't be had says so", async () => {
  get.mockRejectedValueOnce(new Error('offline'));
  const answer = (drawing: string) => (
    <CanvasAnswer
      canvasName=""
      disabled={false}
      onChange={() => undefined}
      partId="p"
      pinned={PINNED}
      review
      value={{ drawing }}
    />
  );
  const unreadable = (host: Element) =>
    host.textContent?.includes(m.drawing_answer_unreadable()) ?? false;
  const { host, rerender } = await render(answer('dr_offline'));
  await until(() => unreadable(host));
  expect(unreadable(host)).toBe(true);
  expect(host.querySelector('img')).toBeNull();

  get.mockResolvedValueOnce({
    bytes: 3,
    id: 'dr_bare',
    partId: 'p',
    pictures: [],
  });
  await rerender(answer('dr_bare'));
  await until(() => get.mock.calls.length > 0 && unreadable(host));
  expect(get).toHaveBeenLastCalledWith('/drawings/dr_bare');
  expect(unreadable(host)).toBe(true);
});

it("a shared page fetches a canvas part's board through its board route, and says when it cannot", async () => {
  const fetcher = vi.fn(async (url: string) =>
    url.endsWith('/boards/asset_here')
      ? Response.json(BOARD)
      : new Response(null, { status: 404 })
  );
  vi.stubGlobal('fetch', fetcher);
  const page = (board: string) => (
    <AssetUrlContext.Provider value={(id) => `/p/quizzes/tok/assets/${id}`}>
      <CanvasAnswer
        canvas={{ board, image: 'asset_picture', type: 'canvas' }}
        canvasName="q:part:p"
        disabled={false}
        onChange={() => undefined}
        partId="p"
        pinned={PINNED}
        review={false}
        value={null}
      />
    </AssetUrlContext.Provider>
  );
  const { host, rerender } = await render(page('asset_here'));
  const answer = () => button(host, m.question_canvas_answer());
  await until(() => answer()?.disabled === false);
  expect(fetcher).toHaveBeenCalledWith('/p/quizzes/tok/boards/asset_here');
  expect(answer()?.disabled).toBe(false);

  await rerender(page('asset_lost'));
  const unsupported = m.material_unsupported_block();
  await until(() => host.textContent?.includes(unsupported) ?? false);
  expect(host.textContent).toContain(unsupported);
  expect(answer()).toBeUndefined();
});

it("an open canvas board keeps the canvas it opened from when a co-editor's Done replaces it", async () => {
  get.mockResolvedValueOnce(BOARD).mockResolvedValueOnce({
    blocks: { page: { 'prop:title': 'changed', 'sys:flavour': 'affine:page' } },
  });
  const field = (board: string) => (
    <CanvasField
      block={{ board, image: `${board}_picture`, type: 'canvas' }}
      hint={m.question_canvas_hint_teacher()}
      onChange={() => undefined}
      pinned={PINNED}
      upload={() => Promise.reject(new Error('no upload'))}
    />
  );
  const { host, rerender } = await render(field('asset_mine'));
  const edit = () => button(host, m.question_canvas_edit());
  await until(() => edit()?.disabled === false);
  await act(async () => edit()?.click());
  const board = () => host.querySelector('[data-board]');
  await until(() => board() !== null);
  expect(board()?.getAttribute('data-saved')).toBe(DOC);

  await rerender(field('asset_theirs'));
  await until(() =>
    get.mock.calls.some(([url]) => url === '/editor-assets/asset_theirs/board')
  );
  expect(get).toHaveBeenCalledWith('/editor-assets/asset_theirs/board');
  expect(board()?.getAttribute('data-board')).toBe('shown');
  expect(board()?.getAttribute('data-saved')).toBe(DOC);
});

// Review nit 12: Edit canvas fetches the board; until it is here the button
// shows the board's spinner and takes no second press.
it('Edit canvas shows the spinner while its board is on its way', async () => {
  let arrive: (response: Response) => void = () => undefined;
  vi.stubGlobal(
    'fetch',
    vi.fn(
      () =>
        new Promise<Response>((resolve) => {
          arrive = resolve;
        })
    )
  );
  const { host } = await render(
    <AssetUrlContext.Provider value={(id) => `/p/quizzes/tok/assets/${id}`}>
      <CanvasField
        block={{
          board: 'asset_slow',
          image: 'asset_slow_picture',
          type: 'canvas',
        }}
        onChange={() => undefined}
        pinned={PINNED}
        upload={() => Promise.reject(new Error('no upload'))}
      />
    </AssetUrlContext.Provider>
  );
  const edit = () => button(host, m.question_canvas_edit());
  expect(edit()?.querySelector('[role="status"]')).toBeNull();
  await act(async () => edit()?.click());
  expect(edit()?.disabled).toBe(true);
  expect(edit()?.querySelector('[role="status"]')).not.toBeNull();

  await act(async () => arrive(Response.json(BOARD)));
  await until(() => host.querySelector('[data-board]') !== null);
  expect(edit()?.disabled).toBe(false);
  expect(edit()?.querySelector('[role="status"]')).toBeNull();
});

it('shares concurrent board reads only for the same public route', async () => {
  const fetcher = vi.fn(async () => Response.json(BOARD));
  vi.stubGlobal('fetch', fetcher);
  const board = (share: string) =>
    boardFromAsset('asset_shared', `/p/quizzes/${share}/assets/asset_shared`);
  await Promise.all([board('one'), board('one'), board('two')]);
  expect(fetcher).toHaveBeenCalledTimes(2);
  await board('one');
  expect(fetcher).toHaveBeenCalledTimes(3);
  await expect(boardFromAsset('asset_shared')).rejects.toThrow('not readable');
});
