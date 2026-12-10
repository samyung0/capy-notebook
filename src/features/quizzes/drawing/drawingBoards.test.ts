import { expect, it, vi } from 'vitest';

const get = vi.hoisted(() => vi.fn());
vi.mock('@/api/client', () => ({ api: { get }, isApiError: () => false }));

const { drawingImageUrl, fetchDrawingBoard, fetchDrawingPicture } =
  await import('./drawingBoards');

// A stored drawing's picture links last an hour or two, and this page's copy of
// them longer: one that no longer opens is asked for again.
it("reads a stored drawing's picture by its id, asking for its links again once they lapse", async () => {
  const gz = await new Response(
    new Blob(['board']).stream().pipeThrough(new CompressionStream('gzip'))
  ).arrayBuffer();
  let links = 0;
  get.mockImplementation(() => {
    links += 1;
    return Promise.resolve({
      boardUrl: 'https://bucket/board',
      pictures: [{ sourceId: 'hash1', url: `https://bucket/picture-${links}` }],
    });
  });
  const fetched = vi.fn((url: string) =>
    Promise.resolve(
      url === 'https://bucket/board'
        ? new Response(gz)
        : url === 'https://bucket/picture-1'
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

// Its thumbnail is its picture, a link (Epo 2026-12-10); its board is
// fetched apart, only to open it, through the same links.
it("answers a stored drawing's picture as its link and fetches its board apart, asking for lapsed links again", async () => {
  get.mockClear();
  const gz = await new Response(
    new Blob(['board']).stream().pipeThrough(new CompressionStream('gzip'))
  ).arrayBuffer();
  let links = 0;
  get.mockImplementation(() => {
    links += 1;
    return Promise.resolve({
      boardUrl: `https://bucket/board-${links}`,
      imageUrl: 'https://bucket/image',
      pictures: [],
    });
  });
  const fetched = vi.fn((url: string) =>
    Promise.resolve(
      url === 'https://bucket/board-1'
        ? new Response(null, { status: 403 })
        : new Response(gz)
    )
  );
  vi.stubGlobal('fetch', fetched);

  expect(await drawingImageUrl('dr_2')).toBe('https://bucket/image');
  expect(fetched).not.toHaveBeenCalled();
  expect(atob(String(await fetchDrawingBoard('dr_2')))).toBe('board');
  expect(get).toHaveBeenCalledTimes(2);
  vi.unstubAllGlobals();
});
