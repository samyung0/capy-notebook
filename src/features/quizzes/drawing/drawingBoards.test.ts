import { readFileSync } from 'node:fs';
import { expect, it, vi } from 'vitest';
import { type BoardJson, boardToJson } from '@/features/blocksuite/boardJson';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ api: { get }, isApiError: () => false }));

const { drawingImageUrl, fetchDrawingBoard, fetchDrawingPicture } =
  await import('./drawingBoards');

// A stored drawing's picture links last an hour or two, and this page's copy of
// them longer: one that no longer opens is asked for again.
it("reads a stored drawing's picture by its id, asking for its links again once they lapse", async () => {
  let links = 0;
  get.mockImplementation(() => {
    links += 1;
    return Promise.resolve({
      pictures: [{ sourceId: 'hash1', url: `https://bucket/picture-${links}` }],
    });
  });
  const fetched = vi.fn((url: string) =>
    Promise.resolve(
      url === 'https://bucket/picture-1'
        ? new Response(null, { status: 403 })
        : new Response(new Blob(['picture']))
    )
  );
  vi.stubGlobal('fetch', fetched);

  const picture = await fetchDrawingPicture('dr_1', 'hash1');
  expect(await picture?.text()).toBe('picture');
  expect(get).toHaveBeenCalledTimes(2);
  expect(await fetchDrawingPicture('dr_1', 'none')).toBeNull();
  vi.unstubAllGlobals();
});

// Its thumbnail is its picture, a link (Epo 2026-12-10); its board is read
// apart, only to open it, as board JSON from its own route (Epo 2026-12-12),
// and comes back as the document the board mounts.
it("answers a stored drawing's picture as its link and reads its board apart as JSON", async () => {
  get.mockReset();
  // The editor's first state, from the shared conversion corpus.
  const board = JSON.parse(
    readFileSync(
      new URL(
        '../../../../collaboration-rs/crates/server/fixtures/board-json/first-state.json',
        import.meta.url
      ),
      'utf8'
    )
  ) as BoardJson;
  get.mockImplementation((path: string) =>
    Promise.resolve(
      path === '/drawings/dr_2/board'
        ? board
        : { imageUrl: 'https://bucket/image', pictures: [] }
    )
  );
  const fetched = vi.fn();
  vi.stubGlobal('fetch', fetched);

  expect(await drawingImageUrl('dr_2')).toBe('https://bucket/image');
  const doc = String(await fetchDrawingBoard('dr_2'));
  expect(
    boardToJson(Uint8Array.from(atob(doc), (c) => c.charCodeAt(0)))
  ).toEqual(board);
  expect(fetched).not.toHaveBeenCalled();
  vi.unstubAllGlobals();
});

it('keeps a reference across Done and reads model bytes only when opened', async () => {
  const { pictureModel, splitPicture } = await import('@/lib/modelPicture');
  const model = '{"data":"atom"}';
  get.mockResolvedValue({
    pictures: [
      { modelUrl: 'model', sizeBytes: 300, sourceId: 'hash', url: 'still' },
    ],
  });
  const fetch = vi.fn((url: string) =>
    Promise.resolve(
      url === 'model'
        ? new Response(model)
        : new Response(new Blob(['image'], { type: 'image/png' }))
    )
  );
  vi.stubGlobal('fetch', fetch);
  try {
    const file = await fetchDrawingPicture('dr_model', 'hash');
    if (!file) throw new Error('Missing picture');
    expect(file.size).toBe(300);
    const split = await splitPicture(file);
    expect(JSON.parse(split.model)).toEqual({
      drawingId: 'dr_model',
      sourceId: 'hash',
    });
    expect(await split.still.text()).toBe('image');
    expect(fetch).toHaveBeenCalledTimes(1);
    expect(await pictureModel(file)(new AbortController().signal)).toBe(model);
    expect(fetch).toHaveBeenCalledTimes(2);
  } finally {
    vi.unstubAllGlobals();
  }
});
