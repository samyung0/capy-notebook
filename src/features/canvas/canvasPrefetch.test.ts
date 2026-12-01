import { afterEach, expect, it, vi } from 'vitest';

/* The canvas's prefetch links (Epo 2026-11-30): Vite's preload helper skips
   a file any `<link>` names by its path (`link[href="/assets/…"]`), so the
   links name each by its full URL, and a browser that does not prefetch
   gets none. A Canvas link's hover fetches the board's files; the idle shell
   the canvas pages' own as well. */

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
      id === 'canvas-files'
        ? {
            textContent: JSON.stringify({
              board: ['assets/drawingBoard-a.js', 'assets/drawingBoard-b.css'],
              pages: ['assets/Canvas-c.js'],
            }),
          }
        : null,
    head: { append: (link: Link) => added.push(link) },
  });
  return added;
}

const hrefs = (added: Link[]) => added.map(({ href }) => href);

afterEach(() => {
  vi.unstubAllGlobals();
  vi.resetModules();
});

it("names each board file by its full URL, never by the path Vite's preload helper looks for", async () => {
  const added = page(true);
  const { prefetchBoard } = await import('./canvasPrefetch');
  prefetchBoard();
  expect(added.map(({ href, rel }) => ({ href, rel }))).toEqual([
    { href: 'https://app.test/assets/drawingBoard-a.js', rel: 'prefetch' },
    { href: 'https://app.test/assets/drawingBoard-b.css', rel: 'prefetch' },
  ]);
});

it("adds the canvas pages' files once idle, each file once", async () => {
  const added = page(true);
  const { prefetchBoard, prefetchCanvas } = await import('./canvasPrefetch');
  prefetchBoard();
  prefetchCanvas();
  prefetchCanvas();
  expect(hrefs(added)).toEqual([
    'https://app.test/assets/drawingBoard-a.js',
    'https://app.test/assets/drawingBoard-b.css',
    'https://app.test/assets/Canvas-c.js',
  ]);
});

it('adds no link where the browser does not prefetch', async () => {
  const added = page(false);
  const { prefetchCanvas } = await import('./canvasPrefetch');
  prefetchCanvas();
  expect(added).toEqual([]);
});
