import { afterEach, expect, it, vi } from 'vitest';

/* The board's prefetch links (Epo 2026-11-30): Vite's preload helper skips
   a file any `<link>` names by its path (`link[href="/assets/…"]`), so the
   links name each by its full URL, and a browser that does not prefetch
   gets none. */

vi.mock('@/api/auth', () => ({ USE_MSW: false }));

type Link = { href: string; rel: string };

function page(prefetches: boolean) {
  const added: Link[] = [];
  vi.stubGlobal('location', { href: 'https://app.test/canvas' });
  vi.stubGlobal('document', {
    createElement: () => ({
      href: '',
      rel: '',
      relList: {
        supports: (token: string) => prefetches && token === 'prefetch',
      },
    }),
    // As the build lists them in index.html.
    getElementById: (id: string) =>
      id === 'board-files'
        ? {
            textContent: JSON.stringify([
              'assets/drawingBoard-a.js',
              'assets/yjs-b.js',
            ]),
          }
        : null,
    head: { append: (link: Link) => added.push(link) },
  });
  return added;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("names each board file by its full URL, never by the path Vite's preload helper looks for", async () => {
  const added = page(true);
  const { prefetchBoard } = await import('./boardPrefetch');
  prefetchBoard();
  expect(added.map(({ href, rel }) => ({ href, rel }))).toEqual([
    { href: 'https://app.test/assets/drawingBoard-a.js', rel: 'prefetch' },
    { href: 'https://app.test/assets/yjs-b.js', rel: 'prefetch' },
  ]);
});

it('adds no link where the browser does not prefetch', async () => {
  const added = page(false);
  const { prefetchBoard } = await import('./boardPrefetch');
  prefetchBoard();
  expect(added).toEqual([]);
});
