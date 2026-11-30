import { USE_MSW } from '@/api/auth';

let fetched = false;

/** Fetches the drawing board's script files (about 3.4 MB, 0.8 MB over the
 * wire) into the browser's cache once per page load, so a first canvas open
 * finds them there (Epo 2026-11-30, "Yes, with prefetch"). The signed-in
 * shell calls it once idle. `<link rel="prefetch">` fetches at the lowest
 * priority and evaluates nothing: the board's own import runs the code when
 * a board mounts (useCanvasBoard). The build lists the files in index.html
 * (`#board-files`, vite-board-files.ts); the dev server lists none. None
 * under MSW or in the benches' builds, whose measures would include it.
 *
 * Vite's preload helper skips a file a `<link>` on the page already names
 * by its path, so the links name each file by its full URL: a board opened
 * before they finished still preloads its files at full priority. A browser
 * that does not prefetch (Safari) gets no links at all. */
export function prefetchBoard() {
  if (fetched || USE_MSW || import.meta.env.VITE_BENCH_ROUTES === 'true')
    return;
  fetched = true;
  const listed = document.getElementById('board-files')?.textContent;
  if (!listed) return;
  if (!document.createElement('link').relList.supports('prefetch')) return;
  for (const file of JSON.parse(listed) as string[]) {
    const link = document.createElement('link');
    link.rel = 'prefetch';
    link.href = new URL(
      `${import.meta.env.BASE_URL}${file}`,
      location.href
    ).href;
    document.head.append(link);
  }
}
